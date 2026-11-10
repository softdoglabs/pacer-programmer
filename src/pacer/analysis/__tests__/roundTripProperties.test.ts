// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Soft Dog Labs, LLC

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { compileMachine } from "../../../test/compileMachine";
import { editRoute, entrantStates, planRoute, slotChoices, unsettledPresets, type RouteChange } from "../../authoring";
import { loadFactoryDefaults } from "../../factoryDefaults";
import {
  ControlId,
  FIRST_USER_PRESET_INDEX,
  LAST_USER_PRESET_INDEX,
  SwitchMessageType,
} from "../../protocol/constants";
import type { PacerConfig } from "../../protocol/types";
import { machineOf } from "../machineOf";
import type { MachineState, MachineTarget, StateMachine } from "../model";
import { recoverMachine } from "../recover";

/*
 * The invariant the design rests on, tried on designs nobody wrote by hand: whatever can be authored
 * must be recoverable. `roundTrip.test.ts` holds the cases worked out on purpose; this generates them.
 *
 * The compiler already recovers its own output and refuses what doesn't read back, so "if it
 * compiles, it recovers" would prove little. What's tested is the other half: that nothing
 * well-formed is refused, and that the editor's route edits on any such design either work or are
 * refused for a reason the design itself gives. A refusal outside those reasons is recovery or
 * `realize` failing to read back something it should — a bug, with the design that shows it.
 *
 * And that whatever comes out has one reading: no notes, and writing the reading back changes
 * nothing (`unsettledPresets`). A design can be drawn more than one way for the same presets; the
 * reading is the one the map draws, so it has to be exactly them.
 *
 * The seed is fixed so a failure reproduces. Look further with PROPERTY_SEED and PROPERTY_RUNS.
 */
const RUNS = {
  seed: Number(process.env.PROPERTY_SEED ?? 20261030),
  numRuns: Number(process.env.PROPERTY_RUNS ?? 300),
};

const ROUTE_SWITCHES = [ControlId.StompswitchA, ControlId.StompswitchB, ControlId.StompswitchC, ControlId.StompswitchD];
const name = (i: number) => `S${i}`;

/** Each state sends its own note on switch 1, so no two are alike apart from where they lead. */
function state(i: number, transitions: MachineState["transitions"]): MachineState {
  return {
    id: name(i),
    name: name(i),
    body: {
      [ControlId.Stompswitch1]: {
        steps: { 1: { channel: 0, msgType: SwitchMessageType.Note, data: [60 + i, 127, 0], active: true } },
        led: {},
      },
    },
    transitions,
  };
}

/**
 * A design of two to six states. Each switch A-D on each state leads nowhere, to another state, or
 * back; some returns then become tables, a row per state that enters by a fixed route, each row back
 * or somewhere else.
 */
const designs: fc.Arbitrary<StateMachine> = fc.integer({ min: 2, max: 6 }).chain((n) =>
  fc
    .tuple(
      fc.array(
        fc.array(
          fc.oneof(
            { weight: 3, arbitrary: fc.constant<"none">("none") },
            { weight: 3, arbitrary: fc.integer({ min: 0, max: n - 2 }) },
            { weight: 1, arbitrary: fc.constant<"return">("return") },
          ),
          { minLength: ROUTE_SWITCHES.length, maxLength: ROUTE_SWITCHES.length },
        ),
        { minLength: n, maxLength: n },
      ),
      fc.array(fc.boolean(), { minLength: n * ROUTE_SWITCHES.length, maxLength: n * ROUTE_SWITCHES.length }),
      fc.array(fc.integer({ min: -1, max: n - 1 }), { minLength: n * n, maxLength: n * n }),
    )
    .map(([choices, tables, rows]) => {
      // Targets skip the state itself: a route can't lead where it leaves from.
      const target = (i: number, j: number) => (j >= i ? j + 1 : j);
      const fixed = choices.map((switches, i) =>
        switches.flatMap((c, k) => {
          if (c === "none") return [];
          const to: MachineTarget = c === "return" ? { kind: "return" } : { kind: "state", id: name(target(i, c)) };
          return [{ controlId: ROUTE_SWITCHES[k]!, stepNumber: 1, to }];
        }),
      );
      const enters = (i: number) =>
        fixed.flatMap((ts, from) =>
          from !== i && ts.some((t) => t.to.kind === "state" && t.to.id === name(i)) ? [name(from)] : [],
        );
      return {
        states: fixed.map((ts, i) =>
          state(
            i,
            ts.map((t, k) => {
              const ways = enters(i);
              if (t.to.kind !== "return" || !tables[i * ROUTE_SWITCHES.length + k] || ways.length === 0) return t;
              const routes = ways.map((from, w) => {
                const r = rows[(i * n + w) % rows.length]!;
                return {
                  from,
                  to: r < 0 || r === i ? { kind: "return" as const } : { kind: "state" as const, id: name(r) },
                };
              });
              return { ...t, to: { kind: "byEntry" as const, routes } };
            }),
          ),
        ),
      };
    }),
);

/**
 * Refusals the design itself explains: too big for the device, a return nothing reaches, or a table
 * missing a row (tables get rows for the states that enter by a fixed route, but a row can lead into
 * a state too, making another way in).
 */
const LEGITIMATE_COMPILE_REFUSAL =
  /more than the Pacer's|nothing enters it|at least one state that doesn't return|doesn't say where it leads when entered from/;

const names = (machine: StateMachine) => machine.states.map((s) => s.name).sort();

describe("the round trip, on generated designs", () => {
  it("compiles every well-formed design, and reads it back", () => {
    fc.assert(
      fc.property(designs, (design) => {
        const compiled = compileMachine(design);
        if (!compiled.ok) {
          expect(compiled.error).toMatch(LEGITIMATE_COMPILE_REFUSAL);
          return;
        }
        const recovered = recoverMachine(compiled.config);
        expect(recovered.notes).toEqual([]);
        // One reading, and it's exactly these presets: writing it back changes nothing.
        expect(unsettledPresets(compiled.config)).toEqual([]);
        // Every state that has a preset comes back, under its own name and no other.
        const placed = new Set(compiled.slots.map((s) => s.stateId));
        expect(names(recovered)).toEqual(
          design.states
            .filter((s) => placed.has(s.id))
            .map((s) => s.name)
            .sort(),
        );
      }),
      RUNS,
    );
  });
});

/**
 * A route edit to try: from which state, on which switch, to where. A table has a row per state
 * that enters, each back (-1) or to another state, picked from `rows` in turn.
 */
interface Edit {
  from: number;
  switchIndex: number;
  to: { kind: "state"; n: number } | { kind: "return" } | { kind: "table"; rows: number[] };
}
const edits: fc.Arbitrary<Edit> = fc.record({
  from: fc.nat(),
  switchIndex: fc.integer({ min: 0, max: ROUTE_SWITCHES.length - 1 }),
  to: fc.oneof(
    fc.nat().map((n) => ({ kind: "state" as const, n })),
    fc.constant({ kind: "return" as const }),
    fc
      .array(fc.integer({ min: -1, max: 5 }), { minLength: 1, maxLength: 6 })
      .map((rows) => ({ kind: "table" as const, rows })),
  ),
});

/** Refusals the edit itself explains. Anything else is the editor failing on a design it should handle. */
const LEGITIMATE_EDIT_REFUSAL =
  /more than the Pacer's|can't lead to the state it leaves|Nothing enters .*nowhere for that switch to go back|leave nothing entering .*nowhere to go back/;

/** The factory presets, copied into every slot a design left empty: a device with nothing spare. */
function filled(config: PacerConfig): PacerConfig {
  const factory = loadFactoryDefaults();
  let full: PacerConfig = { presets: { ...config.presets }, globalFields: factory.globalFields };
  for (let i = FIRST_USER_PRESET_INDEX; i <= LAST_USER_PRESET_INDEX; i++) {
    if (full.presets[i]) continue;
    full = { ...full, presets: { ...full.presets, [i]: { ...factory.presets[i]!, index: i } } };
  }
  return full;
}

/** Tries one edit and checks what came of it. Returns the configuration to carry on from. */
function tryEdit(config: PacerConfig, edit: Edit, fullDevice: boolean): PacerConfig {
  const machine = machineOf(config);
  const ours = machine.states.filter((s) => /^S\d$/.test(s.name ?? ""));
  if (ours.length < 2) return config;
  const from = ours[edit.from % ours.length]!;
  const others = ours.filter((s) => s !== from);
  const pick = (n: number) => others[n % others.length]!.id;
  const rows = edit.to.kind === "table" ? edit.to.rows : [];
  const to: MachineTarget =
    edit.to.kind === "return"
      ? { kind: "return" }
      : edit.to.kind === "state"
        ? { kind: "state", id: pick(edit.to.n) }
        : {
            kind: "byEntry",
            routes: entrantStates(machine, from.id).map((w, k) => {
              const r = rows[k % rows.length]!;
              return { from: w, to: r < 0 ? { kind: "return" as const } : { kind: "state" as const, id: pick(r) } };
            }),
          };
  return tryChange(
    config,
    { fromStateId: from.id, controlId: ROUTE_SWITCHES[edit.switchIndex]!, stepNumber: 1, to },
    fullDevice,
  );
}

/** Tries one route change the way the dialog would, and checks what came of it. */
function tryChange(config: PacerConfig, change: RouteChange, fullDevice: boolean): PacerConfig {
  const machine = machineOf(config);
  const { to } = change;
  if (!to) throw new Error("only routes, not taking them away");
  const from = machine.states.find((s) => s.id === change.fromStateId)!;

  const plan = planRoute(config, change);
  if (!plan.ok) {
    expect(plan.error).toMatch(LEGITIMATE_EDIT_REFUSAL);
    return config;
  }
  // Somewhere for each new copy: empty presets, or on a full device, ones that may be cleared.
  const leadsTo =
    to.kind === "state"
      ? [to.id]
      : to.kind === "byEntry"
        ? to.routes.flatMap((r) => (r.to.kind === "state" ? [r.to.id] : []))
        : [];
  const choices = slotChoices(config, machine, [from.id, ...leadsTo]);
  const spare = fullDevice ? choices.clearable : choices.empty.filter((p) => !plan.freed.includes(p));
  if (plan.needs.length > spare.length) return config; // doesn't fit: the dialog would say so
  const into = spare.slice(0, plan.needs.length);
  const result = editRoute(config, change, into, fullDevice ? { clearing: into } : {});
  if (!result.ok) {
    expect(result.error).toMatch(LEGITIMATE_EDIT_REFUSAL);
    return config;
  }

  // Nothing unreadable that wasn't before, one reading, and the state that was edited is still there.
  const before = new Set(machine.notes.map((n) => n.message));
  expect(machineOf(result.config).notes.filter((n) => !before.has(n.message))).toEqual([]);
  expect(unsettledPresets(result.config)).toEqual([]);
  expect(machineOf(result.config).states.some((s) => s.name === from.name)).toBe(true);
  return result.config;
}

describe("route edits, on generated designs", () => {
  it.each([
    ["with empty presets to spare", false],
    ["on a full device, clearing presets to make room", true],
  ])("either work or say why, %s", (_, fullDevice) => {
    fc.assert(
      fc.property(designs, fc.array(edits, { minLength: 1, maxLength: 4 }), (design, steps) => {
        const compiled = compileMachine(design);
        if (!compiled.ok) return;
        // Each edit starts from where the last left it, so they build on one another.
        let config = fullDevice ? filled(compiled.config) : compiled.config;
        for (const step of steps) config = tryEdit(config, step, fullDevice);
      }),
      RUNS,
    );
  });
});

/**
 * A design written compactly, a line per state: "A:S1 B:back C:{S1:back,S2:S1}" — a switch to a
 * state, back, or a table by way in. The states are S0, S1, … in order.
 */
function written(lines: string[]): StateMachine {
  const target = (text: string): MachineTarget => {
    if (text === "back") return { kind: "return" };
    if (!text.startsWith("{")) return { kind: "state", id: text };
    const routes = text
      .slice(1, -1)
      .split(",")
      .map((row) => {
        const [from, to] = row.split(":") as [string, string];
        return { from, to: to === "back" ? { kind: "return" as const } : { kind: "state" as const, id: to } };
      });
    return { kind: "byEntry", routes };
  };
  return {
    states: lines.map((line, i) =>
      state(
        i,
        line
          .split(" ")
          .filter(Boolean)
          .map((t) => {
            const at = t.indexOf(":");
            return {
              controlId: ROUTE_SWITCHES["ABCD".indexOf(t.slice(0, at))]!,
              stepNumber: 1,
              to: target(t.slice(at + 1)),
            };
          }),
      ),
    ),
  };
}

const route = (from: string, marking: string, to: string): RouteChange => ({
  fromStateId: from,
  controlId: ROUTE_SWITCHES["ABCD".indexOf(marking)]!,
  stepNumber: 1,
  to: written([`${marking}:${to}`]).states[0]!.transitions[0]!.to,
});

describe("what the properties found", () => {
  function designed(design: string[]): PacerConfig {
    const compiled = compileMachine(written(design));
    if (!compiled.ok) throw new Error(compiled.error);
    return compiled.config;
  }

  /** Each change has to go through, into empty presets, and leave presets with one reading. */
  function edited(config: PacerConfig, ...changes: RouteChange[]): PacerConfig {
    for (const change of changes) {
      const plan = planRoute(config, change);
      if (!plan.ok) throw new Error(plan.error);
      const into = slotChoices(config, machineOf(config), []).empty.filter((p) => !plan.freed.includes(p));
      const result = editRoute(config, change, into.slice(0, plan.needs.length));
      if (!result.ok) throw new Error(result.error);
      expect(machineOf(result.config).notes).toEqual([]);
      expect(unsettledPresets(result.config)).toEqual([]);
      config = result.config;
    }
    return config;
  }

  it("keeps where a state leads from a way in that adds a second route into it", () => {
    // S3 already enters S0 by C; a second route by A used to reset S0's D from S3 to "back".
    const config = edited(
      designed(["A:S1 D:{S1:back,S2:S1,S3:S2}", "B:S0", "A:S0 B:back D:S0", "C:S0"]),
      route("S3", "A", "S0"),
    );
    const s0 = machineOf(config).states.find((s) => s.id === "S0")!;
    expect(s0.transitions.find((t) => t.controlId === ControlId.StompswitchD)?.to).toEqual({
      kind: "byEntry",
      routes: [
        { from: "S1", to: { kind: "return" } },
        { from: "S2", to: { kind: "state", id: "S1" } },
        { from: "S3", to: { kind: "state", id: "S2" } },
      ],
    });
  });

  it("refuses to leave states that go back with nothing entering them from outside", () => {
    // S5 is the only way into S2, S4 and S3 from outside them; made to go back, nothing would be.
    const config = designed([
      "A:S1 B:S1 C:S1",
      "A:back C:S0",
      "B:S5 C:S1 D:{S4:S0,S5:S4}",
      "D:back",
      "A:back B:S2 D:S3",
      "A:S2 B:S1 C:S0 D:S0",
    ]);
    const result = editRoute(config, route("S5", "A", "back"));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/leave nothing entering .*nowhere to go back/);
  });

  it("reads a copy's route into a state as entering it, when the copy it lands on is the one that entered", () => {
    edited(
      designed([
        "A:S4 B:S4 C:back D:S4",
        "A:S0 D:{S2:back,S4:S0,S5:S2}",
        "A:back D:S1",
        "A:S0 B:S0 C:S0 D:back",
        "B:S1 C:S0",
        "A:S0 B:S3 D:S1",
      ]),
      route("S1", "A", "{S2:S5,S4:S2,S5:S5}"),
      route("S2", "A", "back"),
    );
  });

  it("reads a route into a state as entering it from a copy that more than one way enters", () => {
    edited(
      designed([
        "A:S1 B:S2 C:S1",
        "A:back B:S2",
        "A:back B:back C:{S0:S3,S1:S0,S3:S4} D:back",
        "B:S0 C:S2",
        "B:back C:S0",
        "A:S3 B:S0 C:S0 D:S0",
      ]),
      route("S3", "A", "{S2:S5,S5:S0}"),
    );
  });
});
