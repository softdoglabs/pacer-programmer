// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Soft Dog Labs, LLC

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ControlId,
  ControlMode,
  ExpressionMessageType,
  PresetMidiMessageType,
  SwitchMessageType,
  presetIndexToPresetSelectTarget,
  userPresetIndex,
} from "../../protocol/constants";
import { decodeSysex } from "../../protocol/decode";
import { createEmptyPacerConfig, getOrCreateControl, getOrCreatePreset } from "../../protocol/types";
import type { PacerConfig } from "../../protocol/types";
import {
  renamePreset,
  setControlMode,
  setJump,
  setPresetMidiType,
  setStepType,
  updatePresetMidi,
  updateStep,
  updateStepLed,
} from "../../editing";
import { presetStates } from "../states";
import { presetTransitions } from "../transitions";

const factory = decodeSysex(new Uint8Array(readFileSync("fixtures/factory-presets.syx")));
const at = (bank: number, n: number) => userPresetIndex(bank, n);

function step(preset: number, controlId: number, n: number, msgType: number, data: [number, number, number]) {
  return { preset, controlId, n, msgType, data };
}

function build(steps: ReturnType<typeof step>[], names: Partial<Record<number, string>> = {}): PacerConfig {
  const config = createEmptyPacerConfig();
  for (const s of steps) {
    const preset = getOrCreatePreset(config, s.preset);
    preset.name = names[s.preset] ?? preset.name;
    getOrCreateControl(preset, s.controlId).steps[s.n] = {
      channel: 0,
      msgType: s.msgType,
      data: s.data,
      active: true,
    };
  }
  return config;
}

/**
 * The shape this project exists to undo: one "looper running" state that has to be duplicated per
 * origin, because the hardware has nowhere else to remember which preset it came from. Twelve
 * main presets on banks A and B, each with a looper preset on C and D that returns to it.
 */
function loopWithTwelveOrigins(): { config: PacerConfig; mains: number[]; loopers: number[] } {
  const mains: number[] = [];
  const loopers: number[] = [];
  const steps: ReturnType<typeof step>[] = [];
  const names: Partial<Record<number, string>> = {};
  for (let i = 0; i < 12; i++) {
    const main = at(Math.floor(i / 6), (i % 6) + 1);
    const looper = at(2 + Math.floor(i / 6), (i % 6) + 1);
    mains.push(main);
    loopers.push(looper);
    names[main] = `MAIN${i}`.slice(0, 5);
    names[looper] = "LOOPR";
    // Main: switch A starts the looper and goes to its own looper preset.
    steps.push(step(main, ControlId.StompswitchA, 1, SwitchMessageType.CcToggle, [52, 127, 0]));
    steps.push(
      step(main, ControlId.StompswitchA, 2, SwitchMessageType.PresetSelect, [
        presetIndexToPresetSelectTarget(looper),
        0,
        0,
      ]),
    );
    // Looper: identical everywhere except the preset it returns to.
    steps.push(step(looper, ControlId.Stompswitch1, 1, SwitchMessageType.CcTrigger, [53, 127, 0]));
    steps.push(
      step(looper, ControlId.StompswitchA, 1, SwitchMessageType.PresetSelect, [
        presetIndexToPresetSelectTarget(main),
        0,
        0,
      ]),
    );
  }
  return { config: build(steps, names), mains, loopers };
}

describe("presets that are really one state", () => {
  it("recovers twelve duplicated looper presets as a single state", () => {
    const { config, mains, loopers } = loopWithTwelveOrigins();
    const states = presetStates(config);

    // Two states of twelve: the loopers, and the mains — which also differ only in where they
    // lead, so the same rule collapses them too.
    expect(states).toHaveLength(2);
    const looperState = states.find((s) => s.members.includes(loopers[0]!));
    expect(looperState?.members).toEqual(loopers);
    expect(looperState?.name).toBe("LOOPR"); // the only name the dump can carry for a state

    const mainState = states.find((s) => s.members.includes(mains[0]!));
    expect(mainState?.members).toEqual(mains);
    expect(mainState?.name).toBeUndefined(); // each main keeps its own name
  });

  it("keeps the twelve return routes, which is what the duplication was for", () => {
    const { config, mains, loopers } = loopWithTwelveOrigins();
    const graph = presetTransitions(config);
    // Each looper instance returns to its own origin: one state, twelve destinations.
    const returns = loopers.map((l) => (graph.from[l] ?? []).map((e) => e.target));
    expect(returns).toEqual(mains.map((m) => [{ kind: "preset", index: m }]));
  });

  it("doesn't group presets that differ in anything but where they lead", () => {
    const a = at(0, 1);
    const b = at(0, 2);
    // Same switch, same kind of step, different CC number: different behavior, two states.
    const different = build([
      step(a, ControlId.Stompswitch1, 1, SwitchMessageType.CcToggle, [52, 127, 0]),
      step(b, ControlId.Stompswitch1, 1, SwitchMessageType.CcToggle, [53, 127, 0]),
    ]);
    expect(presetStates(different).map((s) => s.members)).toEqual([[a], [b]]);

    // A preset missing the switch altogether isn't the same state as one that has it.
    const missing = build([step(a, ControlId.Stompswitch1, 1, SwitchMessageType.PresetSelect, [5, 0, 0])]);
    getOrCreatePreset(missing, b);
    expect(presetStates(missing).map((s) => s.members)).toEqual([[a], [b]]);
  });

  it("doesn't group presets whose expression pedals do different things", () => {
    const a = at(0, 1);
    const b = at(0, 2);
    // Same switches; the pedal sweeps volume on one and wah on the other.
    const config = build([
      step(a, ControlId.Stompswitch1, 1, SwitchMessageType.CcToggle, [52, 127, 0]),
      step(b, ControlId.Stompswitch1, 1, SwitchMessageType.CcToggle, [52, 127, 0]),
      step(a, ControlId.ExpressionPedal1, 1, ExpressionMessageType.MidiCc, [7, 0, 127]),
      step(b, ControlId.ExpressionPedal1, 1, ExpressionMessageType.MidiCc, [11, 0, 127]),
    ]);
    expect(presetStates(config).map((s) => s.members)).toEqual([[a], [b]]);
  });

  it("groups presets whose lights are the same whatever order their fields were written in", () => {
    // A file may list a light's fields in any order, and the editor adds missing ones in its own.
    const a = at(0, 1);
    const b = at(0, 2);
    const config = build([
      step(a, ControlId.Stompswitch1, 1, SwitchMessageType.CcToggle, [52, 127, 0]),
      step(b, ControlId.Stompswitch1, 1, SwitchMessageType.CcToggle, [52, 127, 0]),
    ]);
    config.presets[a]!.controls[ControlId.Stompswitch1]!.led[1] = { activeColor: 3, inactiveColor: 4, position: 0 };
    config.presets[b]!.controls[ControlId.Stompswitch1]!.led[1] = { position: 0, inactiveColor: 4, activeColor: 3 };
    expect(presetStates(config).map((s) => s.members)).toEqual([[a, b]]);
  });

  it("names a state only when its members agree", () => {
    const a = at(0, 1);
    const b = at(0, 2);
    const config = build(
      [
        step(a, ControlId.StompswitchA, 1, SwitchMessageType.PresetSelect, [5, 0, 0]),
        step(b, ControlId.StompswitchA, 1, SwitchMessageType.PresetSelect, [6, 0, 0]),
      ],
      { [a]: "LOOP1", [b]: "LOOP2" },
    );
    const [state] = presetStates(config);
    expect(state?.members).toEqual([a, b]);
    expect(state?.name).toBeUndefined();
  });

  it("finds the factory dump's own duplication", () => {
    // The factory set is four banks of variations, so some presets really are interchangeable
    // apart from where they lead — the grouping should be fewer states than presets.
    const states = presetStates(factory);
    const presets = Object.keys(factory.presets).length;
    expect(states.length).toBeLessThan(presets);
    expect(states.reduce((n, s) => n + s.members.length, 0)).toBe(presets);
  });
});

/*
 * The editor changes every preset of a state at once (`applyPresetEdit`), so the grouping has to
 * see everything an edit can change. Anything it ignores, two presets can differ in and still be
 * grouped — and the next edit to one of them is written over the other. That's how pedal edits
 * leaked between presets. So each edit the editor can make is applied to one copy alone, and the
 * copies must come apart, except for the two things a state's copies may differ in: the name, and
 * where a jump leads.
 */
describe("every edit the editor makes is seen by the grouping", () => {
  const a = at(0, 1);
  const b = at(0, 2);

  /** Two copies of one state: alike in everything but where switch A leads. */
  function twoCopies(): PacerConfig {
    const config = build([
      step(a, ControlId.Stompswitch1, 1, SwitchMessageType.CcToggle, [52, 127, 0]),
      step(b, ControlId.Stompswitch1, 1, SwitchMessageType.CcToggle, [52, 127, 0]),
      step(a, ControlId.StompswitchA, 1, SwitchMessageType.PresetSelect, [
        presetIndexToPresetSelectTarget(at(0, 3)),
        0,
        0,
      ]),
      step(b, ControlId.StompswitchA, 1, SwitchMessageType.PresetSelect, [
        presetIndexToPresetSelectTarget(at(0, 4)),
        0,
        0,
      ]),
      step(a, ControlId.ExpressionPedal1, 1, ExpressionMessageType.MidiCc, [7, 0, 127]),
      step(b, ControlId.ExpressionPedal1, 1, ExpressionMessageType.MidiCc, [7, 0, 127]),
    ]);
    for (const index of [a, b]) {
      const preset = config.presets[index]!;
      preset.controls[ControlId.Stompswitch1]!.led[1] = {
        midiFeedback: 0,
        activeColor: 0x7f,
        inactiveColor: 0x7f,
        position: 0,
      };
      preset.midiSettings[1] = { channel: 0, msgType: PresetMidiMessageType.ProgramAndBank, data: [5, 0, 0] };
    }
    return config;
  }

  const together = (config: PacerConfig) =>
    presetStates(config).some((s) => s.members.includes(a) && s.members.includes(b));

  const stomp = ControlId.Stompswitch1;
  const pedal = ControlId.ExpressionPedal1;
  const edits: { what: string; edit: (c: PacerConfig, i: number) => PacerConfig; apart: boolean }[] = [
    { what: "a step's channel", edit: (c, i) => updateStep(c, i, stomp, 1, { channel: 3 }), apart: true },
    { what: "a step's data", edit: (c, i) => updateStep(c, i, stomp, 1, { data: [53, 127, 0] }), apart: true },
    {
      what: "a step's type",
      edit: (c, i) => setStepType(c, i, stomp, 1, "switch", SwitchMessageType.Note),
      apart: true,
    },
    { what: "adding a step", edit: (c, i) => updateStep(c, i, stomp, 2, { active: true }), apart: true },
    { what: "a switch's mode", edit: (c, i) => setControlMode(c, i, stomp, ControlMode.Sequence), apart: true },
    { what: "a step's light", edit: (c, i) => updateStepLed(c, i, stomp, 1, { activeColor: 3 }), apart: true },
    { what: "a pedal step's data", edit: (c, i) => updateStep(c, i, pedal, 1, { data: [7, 0, 100] }), apart: true },
    {
      what: "a pedal step's type",
      edit: (c, i) => setStepType(c, i, pedal, 1, "expressionPedal", ExpressionMessageType.PitchBend),
      apart: true,
    },
    { what: "a pedal's mode", edit: (c, i) => setControlMode(c, i, pedal, ControlMode.Sequence), apart: true },
    { what: "load-time MIDI's data", edit: (c, i) => updatePresetMidi(c, i, 1, { data: [6, 0, 0] }), apart: true },
    {
      what: "load-time MIDI's type",
      edit: (c, i) => setPresetMidiType(c, i, 1, PresetMidiMessageType.Cc),
      apart: true,
    },
    { what: "the name", edit: (c, i) => renamePreset(c, i, "OTHER"), apart: false },
    {
      what: "where a jump leads",
      edit: (c, i) => setJump(c, i, ControlId.StompswitchA, 1, at(0, 5)),
      apart: false,
    },
  ];

  it("starts from two copies of one state", () => {
    expect(together(twoCopies())).toBe(true);
  });

  it.each(edits)("$what, changed on one copy, tells them apart unless it's allowed to differ", ({ edit, apart }) => {
    expect(together(edit(twoCopies(), a))).toBe(!apart);
  });

  it.each(edits)("$what, changed on both copies, keeps them one state", ({ edit }) => {
    expect(together(edit(edit(twoCopies(), a), b))).toBe(true);
  });
});
