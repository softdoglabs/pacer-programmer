// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Soft Dog Labs, LLC

import { CURRENT_PRESET_INDEX, ControlId, SwitchMessageType, presetIndexToLabel } from "../protocol/constants";
import type { PacerConfig, Preset } from "../protocol/types";
import type { EntryTarget, MachineState, MachineTransition, StateMachine } from "./model";
import { presetStates } from "./states";
import { presetEntrants } from "./returns";
import { isPlainStepping, presetTransitions, type TransitionEdge, type TransitionGraph } from "./transitions";

/*
 * Reading a state machine back out of the presets it compiled to. Nothing else is stored, so this
 * is the only thing standing between a design and oblivion — and the reason the compiler may only
 * emit shapes that land here intact.
 *
 * A group of presets that behave alike is a state (see `presetStates`). Its copies differ only in
 * where their jumps lead, and reading those against what enters each copy is reading the state: a
 * switch that leads every copy to the same state is an ordinary transition, one that leads each copy
 * back to the preset that entered it is a return, and anything in between is a table of where it
 * leads from each way in (`byEntry`).
 */

/** One place where the presets say something the model has no way to express. */
export interface RecoveryNote {
  presetIndex: number;
  message: string;
}

export interface RecoveredMachine extends StateMachine {
  /** Which presets each state came from, so a compile can be compared against what's on the device. */
  members: Partial<Record<string, number[]>>;
  /**
   * The presets that lead into each preset — its ways in — leaving out edges that go back to
   * whatever entered the preset they leave, which are returns arriving rather than entrances.
   */
  waysIn: Partial<Record<number, number[]>>;
  notes: RecoveryNote[];
}

/** Everything in a preset's controls except its navigation steps, which belong to transitions. */
function bodyOf(preset: Preset): Preset["controls"] {
  const body: Preset["controls"] = {};
  for (const [controlId, control] of Object.entries(preset.controls)) {
    if (!control) continue;
    const steps: typeof control.steps = {};
    for (const [n, step] of Object.entries(control.steps)) {
      if (!step) continue;
      if (step.msgType === SwitchMessageType.PresetSelect || step.msgType === SwitchMessageType.PresetIncDec) continue;
      steps[Number(n)] = step;
    }
    body[Number(controlId)] = { controlMode: control.controlMode, steps, led: { ...control.led } };
  }
  return body;
}

export function recoverMachine(config: PacerConfig): RecoveredMachine {
  /*
   * The Current slot is left out. It's the device's working copy of whatever preset is loaded —
   * a duplicate of one of the others, not a place you can be sent to — so counting it makes a
   * state look like it has an extra copy whose jumps disagree with the rest.
   */
  const groups = presetStates(config)
    .map((g) => {
      const members = g.members.filter((m) => m !== CURRENT_PRESET_INDEX);
      /*
       * And it doesn't get a say in the name either. A state is named only when all its presets
       * agree, and the working copy lags behind the slot it copies until the next send — so
       * renaming the loaded preset left its state with two names and therefore none.
       */
      const names = members.map((m) => config.presets[m]?.name);
      const name = names.every((n) => n === names[0]) ? names[0] : undefined;
      return { members, ...(name !== undefined ? { name } : {}) };
    })
    .filter((g) => g.members.length > 0);
  const graph = presetTransitions(config);

  /*
   * A state per group, identified by its name — the only identity a dump can carry. A device
   * that wasn't compiled from a machine can repeat one, though: this owner's A1 and A4 are both
   * "PRGM1". Two states sharing an id merge wherever ids are keys, so a node ends up showing
   * another state's routes. Where a name repeats, every state that bears it is qualified by the
   * slot it starts at, rather than the second one alone, so the ids don't depend on order.
   */
  const nameCounts = new Map<string, number>();
  for (const group of groups) {
    const name = group.name?.trim();
    if (name) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  const stateOf = new Map<number, string>();
  const ids = groups.map((group) => {
    const name = group.name?.trim();
    const slot = presetIndexToLabel(group.members[0]!);
    const id = !name ? slot : (nameCounts.get(name) ?? 0) > 1 ? `${name} (${slot})` : name;
    for (const member of group.members) stateOf.set(member, id);
    return id;
  });

  /*
   * Nested returns are read from the inside out. A looper whose tuner returns to it has each looper
   * copy entered twice — once from its origin, once by its tuner copy coming back — so the looper's
   * own way back can't be seen until the tuner's is known: an edge that goes back to whatever
   * entered its preset isn't a way into the preset it lands on. So the reading repeats, setting
   * aside each round's way-back edges, until nothing more is learned. A design nested N deep
   * settles in N rounds; the bound only guards against a configuration that oscillates.
   */
  const readInsideOut = (settled: ReadonlySet<TransitionEdge>, entering: ReadonlySet<TransitionEdge>) => {
    let back = new Set(settled);
    let reading = readStates(config, graph, groups, ids, stateOf, back, entering);
    for (let round = 0; round < groups.length && reading.back.size + settled.size !== back.size; round++) {
      back = new Set([...reading.back, ...settled]);
      reading = readStates(config, graph, groups, ids, stateOf, back, entering);
    }
    return { ...reading, back };
  };

  /*
   * Whether a reading is one the presets could be: every state's copies agree on where each switch
   * leads from each way in, and the reading starts somewhere. A copy of a state that depends on the way in exists
   * because something entered it, and that something was entered in turn, back to a state that
   * doesn't depend on the way in. A reading where copies only enter one another, round in a circle,
   * agrees with itself and describes nothing a design could have built.
   */
  const rooted = (r: Reading & { back: Set<TransitionEdge> }) => {
    const depends = new Set(
      r.states.filter((st) => st.transitions.some((t) => t.to.kind !== "state")).map((st) => st.id),
    );
    const reached = new Set(groups.flatMap((g, i) => (depends.has(ids[i]!) ? [] : g.members)));
    const ways = new Map(groups.flatMap((g) => g.members).map((m) => [m, presetEntrants(config, m, graph, r.back)]));
    for (let grew = true; grew;) {
      grew = false;
      for (const [m, w] of ways) {
        if (!reached.has(m) && w.some((e) => reached.has(e))) {
          reached.add(m);
          grew = true;
        }
      }
    }
    return [...ways].every(([m, w]) => w.length === 0 || reached.has(m));
  };
  const agrees = (r: Reading & { back: Set<TransitionEdge> }) => r.disagreeing.length === 0 && rooted(r);

  /*
   * Read inside out, a jump back to the one preset that entered its own is going back when it leaves a
   * copy, and a plain jump when it leaves a state of one preset, which has one destination per
   * switch either way. Both are only the likelier reading of the same preset, and either can leave
   * the copies of a state unable to agree:
   *
   * - A tuner of one preset, entered only from a looper copy and leading back to it, read as "the
   *   tuner goes to the looper" is a second way into that copy — so the copy looks entered from the
   *   tuner, while the copy the tuner really enters from elsewhere says something different from
   *   the same way in. Read as going back, it's an arrival, and the copies agree.
   * - A copy whose switch enters a state, landing on the very copy that entered it (it behaves just
   *   like the one that would be entered, so they're one preset), reads as going back, and so stops
   *   counting as a way in.
   *
   * Which to read the other way can't be settled one jump at a time: two tuners each entered only
   * from the same looper copy can't both be going back to it, or nothing would enter it at all. So
   * when the likelier reading disagrees, readings are tried with the fewest jumps read the other way
   * first, in a fixed order, and the first that agrees is the one: one configuration, one reading.
   * The candidates are the jumps back to a preset that enters the one they leave. The right reading
   * has never needed more than two of them turned (in a sweep of the round-trip properties), and
   * the search gives up, leaving the notes, well before it could take long: about 70 ms for a
   * full device that can't be read, once per configuration.
   */
  let reading = readInsideOut(new Set(), new Set());
  if (!agrees(reading)) {
    const base = reading;
    const singles = new Set(groups.filter((g) => g.members.length === 1).map((g) => g.members[0]!));
    const flippable = groups
      .flatMap((g) => g.members)
      .sort((a, b) => a - b)
      .flatMap((p) => graph.from[p] ?? [])
      .filter((e) => {
        const to = targetIndexOf(e);
        return to !== undefined && e.trigger.kind === "press" && presetEntrants(config, e.from, graph).includes(to);
      })
      // A one-preset state's jump reads as a jump unless turned to going back; a copy's, back to a
      // preset that entered it, reads as going back unless turned to entering.
      .filter((e) => !singles.has(e.from) || !base.back.has(e));
    /*
     * A one-preset state goes back to a preset or it doesn't, so its jumps there turn together. A
     * copy's are separate: one switch can go back to the copy that entered while another enters
     * the state again, landing on that same copy.
     */
    const candidates: TransitionEdge[][] = [];
    for (const e of flippable) {
      const together = singles.has(e.from)
        ? candidates.find(
            (c) => singles.has(c[0]!.from) && c[0]!.from === e.from && targetIndexOf(c[0]!) === targetIndexOf(e),
          )
        : undefined;
      if (together) together.push(e);
      else candidates.push([e]);
    }
    let tries = 0;
    found: for (let size = 1; size <= Math.min(candidates.length, MAX_FLIPS); size++) {
      for (const picked of combinations(candidates, size)) {
        if (++tries > MAX_READINGS_TRIED) break found;
        const chosen = picked.flat();
        const goingBack = new Set(chosen.filter((e) => singles.has(e.from)));
        const tried = readInsideOut(goingBack, new Set(chosen.filter((e) => !singles.has(e.from))));
        // Going back means arriving where you came from: that preset alone enters the one it leaves,
        // and something else still enters it.
        const arrives = (e: TransitionEdge) => {
          const ways = presetEntrants(config, e.from, graph, tried.back);
          const into = presetEntrants(config, targetIndexOf(e)!, graph, tried.back);
          return ways.length > 0 && ways.every((w) => w === targetIndexOf(e)) && into.length > 0;
        };
        if (agrees(tried) && [...goingBack].every(arrives)) {
          reading = tried;
          break found;
        }
      }
    }
  }

  const members: RecoveredMachine["members"] = {};
  groups.forEach((group, i) => (members[ids[i]!] = group.members));
  const waysIn: RecoveredMachine["waysIn"] = {};
  for (const group of groups) {
    for (const m of group.members) waysIn[m] = presetEntrants(config, m, graph, reading.back);
  }
  return { states: reading.states, members, waysIn, notes: reading.notes };
}

interface Reading {
  states: MachineState[];
  notes: RecoveryNote[];
  /** Edges that go back to whatever entered the preset they leave: not ways into where they land. */
  back: Set<TransitionEdge>;
  /** Groups (by position) whose copies lead to different places from the same way in. */
  disagreeing: number[];
}

function readStates(
  config: PacerConfig,
  graph: TransitionGraph,
  groups: { members: number[]; name?: string }[],
  ids: string[],
  stateOf: Map<number, string>,
  backSoFar: ReadonlySet<TransitionEdge>,
  /** Jumps to read as entering where they land, even though they go back to the preset that entered. */
  entering: ReadonlySet<TransitionEdge>,
): Reading {
  const notes: RecoveryNote[] = [];
  const back = new Set<TransitionEdge>();
  const disagreeing: number[] = [];
  const entrants = (m: number) => presetEntrants(config, m, graph, backSoFar);
  const copiesOf = new Map(groups.map((g, i) => [ids[i]!, g.members.length]));
  // States of one preset read as going back somewhere (see `recoverMachine`).
  const returning = new Set(
    groups.flatMap((g, i) =>
      g.members.length === 1 && (graph.from[g.members[0]!] ?? []).some((e) => backSoFar.has(e)) ? [ids[i]!] : [],
    ),
  );

  const states: MachineState[] = groups.map((group, i) => {
    const id = ids[i]!;
    const first = config.presets[group.members[0]!]!;
    const transitions: MachineTransition[] = [];

    // Transitions are keyed by which control and step carries them, so the copies can be compared.
    const slots = new Set<string>();
    for (const member of group.members) {
      for (const edge of graph.from[member] ?? []) slots.add(`${edge.controlId}:${edge.stepNumber}`);
    }

    for (const slot of [...slots].sort()) {
      const [controlId, stepNumber] = slot.split(":").map(Number) as [number, number];
      const perMember = group.members.map((member) => ({
        member,
        edge: (graph.from[member] ?? []).find((e) => e.controlId === controlId && e.stepNumber === stepNumber),
      }));

      if (perMember.some((p) => !p.edge)) {
        notes.push({
          presetIndex: perMember.find((p) => !p.edge)!.member,
          message: `${presetIndexToLabel(perMember.find((p) => !p.edge)!.member)} is missing a jump its state has elsewhere.`,
        });
        continue;
      }

      const targets = perMember.map((p) => targetIndexOf(p.edge!));
      /*
       * A reload, or a jump to the firmware's Track/Transport presets. Those are real and
       * intentional — the factory set puts them on A and B of every preset — they're just not
       * places in this model, which describes a configuration's own states. Passing over them is
       * correct; noting them would bury the genuine problems in 50 lines of noise.
       */
      if (targets.some((t) => t === undefined)) continue;

      /*
       * A transition says which switch leads where, not on which press. A jump on a switch in
       * Sequence mode fires only on its turn, and on External step select only when another switch
       * picks it, so it's read as the route it is — it does lead there — and the reader is told
       * what that leaves out.
       */
      const sometimes = perMember.find((p) => p.edge!.trigger.kind !== "press");
      if (sometimes) {
        const mode = sometimes.edge!.trigger.kind === "sequencePosition" ? "Sequence" : "External step select";
        notes.push({
          presetIndex: sometimes.member,
          message: `${presetIndexToLabel(sometimes.member)}'s switch ${marking(controlId)} jumps only on some presses (it's in ${mode} mode), and the map can't show which press.`,
        });
      }

      /*
       * A copy's jump back to the one preset that entered it is an arrival there, not a way in —
       * whatever else the switch turns out to read as. Marked before the readings below, since a
       * switch that reads as a plain jump still goes back from this copy.
       */
      if (group.members.length > 1) {
        for (const [k, { member, edge }] of perMember.entries()) {
          const ways = entrants(member);
          if (ways.length > 0 && ways.every((e) => e === targets[k]) && !entering.has(edge!)) back.add(edge!);
        }
      }

      // Worth being able to put aside when reading a map: it's what C and D do on every preset.
      const stepping = perMember.every((p) => isPlainStepping(config, p.edge!));
      const targetStates = new Set(targets.map((t) => stateOf.get(t!)));
      const fixed = (to: string | undefined) => {
        if (to !== undefined) {
          transitions.push({
            controlId,
            stepNumber,
            to: { kind: "state", id: to },
            ...(stepping ? { viaStepping: true } : {}),
          });
        }
      };

      /*
       * With one copy, a switch leads to one place, whatever entered it. "Goes back to whatever
       * entered it" and "goes to A1" are then the same preset, and nothing in the dump says which was
       * meant — so it reads as the jump it literally is. A second copy is what settles it, or the
       * copies of another state that can't agree otherwise (see `recoverMachine`).
       */
      if (group.members.length === 1) {
        if (backSoFar.has(perMember[0]!.edge!)) transitions.push({ controlId, stepNumber, to: { kind: "return" } });
        else fixed([...targetStates][0]);
        continue;
      }
      /*
       * Copies of a state sit in different slots, so their neighbor walks lead to different
       * presets — B6 from one, D4 from another. That's where a copy happens to live, not something
       * the state does, so there's nothing to draw and nothing wrong.
       */
      if (stepping) {
        if (targetStates.size === 1) fixed([...targetStates][0]);
        continue;
      }

      /*
       * Every copy leading to one state of one preset is an ordinary jump, even where that preset
       * is also the way into a copy: LOOPR's B going to MAIN0 is "always MAIN0", not "back, when
       * entered from MAIN0". A state of several copies is different — "to MAIN" doesn't say which
       * copy — so a jump to one is only fixed when it doesn't go back to the copy that entered. So
       * is a state of one preset that goes back itself: "to TUNER" enters it afresh, to go back
       * somewhere new, where going back to it returns to the TUNER that was already on its way.
       */
      const onlyTarget = targetStates.size === 1 ? [...targetStates][0] : undefined;
      if (onlyTarget !== undefined && (copiesOf.get(onlyTarget) ?? 0) === 1 && !returning.has(onlyTarget)) {
        fixed(onlyTarget);
        continue;
      }

      /*
       * Where the switch leads from each way in. A copy entered from MAIN0 that leads to MAIN0 goes
       * back; one entered from MAIN3 that leads to MAIN0 goes to MAIN0. The copies of a state differ
       * only in these rows, so reading them is reading the state.
       */
      const rows = new Map<string, EntryTarget>();
      let disagree = false;
      for (const [k, { member, edge }] of perMember.entries()) {
        const t = targets[k]!;
        const ways = entrants(member);
        for (const e of ways) {
          const from = stateOf.get(e);
          if (from === undefined) continue;
          const to: EntryTarget =
            t === e && !entering.has(edge!) ? { kind: "return" } : { kind: "state", id: stateOf.get(t)! };
          const was = rows.get(from);
          if (was && JSON.stringify(was) !== JSON.stringify(to)) disagree = true;
          rows.set(from, to);
        }
      }
      if (disagree) {
        disagreeing.push(i);
        notes.push({
          presetIndex: group.members[0]!,
          message: `The copies of "${id}" lead to different places from the same way in, which no state can mean.`,
        });
        continue;
      }

      const routes = [...rows.entries()].map(([from, to]) => ({ from, to }));
      if (routes.length === 0 || routes.every((r) => r.to.kind === "state")) {
        // Every way in leads the same place (or nothing enters any copy): an ordinary jump.
        const to = new Set(routes.map((r) => (r.to.kind === "state" ? r.to.id : "")));
        if (routes.length > 0 ? to.size === 1 : targetStates.size === 1) {
          fixed(routes.length > 0 ? [...to][0] : [...targetStates][0]);
          continue;
        }
      }
      if (routes.every((r) => r.to.kind === "return")) {
        transitions.push({ controlId, stepNumber, to: { kind: "return" } });
        continue;
      }
      transitions.push({
        controlId,
        stepNumber,
        to: { kind: "byEntry", routes: routes.sort((a, b) => a.from.localeCompare(b.from)) },
      });
    }

    return { id, ...(group.name !== undefined ? { name: group.name } : {}), body: bodyOf(first), transitions };
  });

  return { states, notes, back, disagreeing };
}

/**
 * How many jumps a reading may take the less likely way, and how many readings to try, before giving
 * up. Measured on the round-trip properties: two jumps and 230 readings at most, across 1150
 * searches that found the reading.
 */
const MAX_FLIPS = 3;
const MAX_READINGS_TRIED = 500;

/** Every way to choose `size` of `items`, in order. */
function* combinations<T>(items: readonly T[], size: number, from = 0): Generator<T[]> {
  if (size === 0) {
    yield [];
    return;
  }
  for (let i = from; i <= items.length - size; i++) {
    for (const rest of combinations(items, size - 1, i + 1)) yield [items[i]!, ...rest];
  }
}

function targetIndexOf(edge: TransitionEdge): number | undefined {
  return edge.target.kind === "preset" ? edge.target.index : undefined;
}

/** A control by the marking printed on the hardware: "A", "1", "FS1". */
function marking(controlId: number): string {
  const name = Object.entries(ControlId).find(([, id]) => id === controlId)?.[0] ?? `0x${controlId.toString(16)}`;
  return name.replace(/^Stompswitch/, "").replace(/^Footswitch/, "FS");
}
