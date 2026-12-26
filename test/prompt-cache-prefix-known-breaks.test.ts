import { describe, expect, it } from "vitest";
import { hasAppendOnlyUserTail, type WireRequest } from "./helpers/fake-model-transports.js";
import {
  automationsGuidanceChange,
  hasAutomationsGuidance,
  historyChange,
  instructionChange,
  isAutomaticFixtureInput,
  isHumanFixtureInput,
  prefixChange,
  silentTurnAdditions,
  webFetchDirectoryChange,
} from "./prompt-cache-prefix-randomized.test-support.js";

const request = (messages: string[], tools: string[] = ["read"]): WireRequest => ({
  system: "rules",
  tools: JSON.stringify(tools.map((name) => ({ name }))),
  messages: messages.map((text) =>
    text.startsWith("{") ? text : JSON.stringify({ role: "user", content: text }),
  ),
  text: "",
});

describe("append-only final user messages", () => {
  const message = (role: string, ...texts: string[]) =>
    JSON.stringify({ role, content: texts.map((text) => ({ text })) });
  const previous = request([
    message("user", "earlier"),
    message("assistant", "answer"),
    message("user", "one", "two"),
  ]);
  const current = request([
    ...previous.messages.slice(0, -1),
    message("user", "one", "two", "new runtime context"),
  ]);

  it("accepts new blocks after the complete final user content, followed by new messages", () => {
    expect(hasAppendOnlyUserTail(previous, current)).toBe(true);
    expect(
      hasAppendOnlyUserTail(previous, {
        ...current,
        messages: [...current.messages, message("assistant", "new answer")],
      }),
    ).toBe(true);
  });

  it.each([
    ["edited", ["changed", "two", "new"]],
    ["removed", ["one", "new"]],
    ["reordered", ["two", "one", "new"]],
    ["duplicated", ["one", "one", "two", "new"]],
    ["unchanged", ["one", "two"]],
  ] as const)("rejects %s old content", (_label, texts) => {
    expect(
      hasAppendOnlyUserTail(previous, {
        ...current,
        messages: [...current.messages.slice(0, -1), message("user", ...texts)],
      }),
    ).toBe(false);
  });

  it("rejects changes outside the final user's content", () => {
    const final: Record<string, unknown> = JSON.parse(current.messages.at(-1)!);
    for (const changed of [
      { ...current, system: "changed rules" },
      { ...current, tools: "[]" },
      { ...current, messages: [message("user", "rewritten"), ...current.messages.slice(1)] },
      {
        ...current,
        messages: [...current.messages.slice(0, -1), message("assistant", "one", "two", "new")],
      },
      {
        ...current,
        messages: [
          ...current.messages.slice(0, -1),
          JSON.stringify({ ...final, metadata: "changed" }),
        ],
      },
      { ...current, messages: current.messages.slice(0, -1) },
    ]) {
      expect(hasAppendOnlyUserTail(previous, changed)).toBe(false);
    }
    expect(hasAppendOnlyUserTail(request([]), current)).toBe(false);
    expect(
      hasAppendOnlyUserTail(
        request([message("user", "one"), message("assistant", "answer")]),
        request([message("user", "one", "new"), message("assistant", "answer")]),
      ),
    ).toBe(false);
  });
});

describe("prefix changes", () => {
  it("rejects tool additions and history rewrites while allowing appended messages", () => {
    const previous = request(["u1", "a1"]);
    const tools = ["read", "skills_read", "skills_search"];
    expect(prefixChange(previous, request(["u1", "a1", "u2"]))).toBeUndefined();
    expect(prefixChange(previous, request(["u1-rewritten", "a1", "u2"]))).toMatch(/^message 0:/);
    expect(prefixChange(previous, request(["u1", "a1", "u2"], tools))).toMatch(/^tools /);
  });

  it("lets a tool-policy change replace the tools but not rewrite the history", () => {
    const previous = request(["u1", "a1"]);
    const changed = { ...request(["u1", "a1", "u2"], ["read", "web_fetch"]), system: "new" };
    expect(historyChange(previous, changed)).toBeUndefined();
    expect(
      historyChange(previous, { ...changed, messages: request(["u0", "a1", "u2"]).messages }),
    ).toMatch(/^message 0:/);
  });

  it("keeps the system prompt, tools and earlier messages pinned across instruction updates", () => {
    const previous = request(["u1", "a1"]);
    const changed = request(["u1", "a1", "System prompt update. Updated rules", "u2"]);
    expect(prefixChange(previous, changed)).toBeUndefined();
    expect(prefixChange(previous, { ...changed, system: "updated rules" })).toMatch(/^system /);
    expect(prefixChange(previous, { ...changed, tools: request([], ["write"]).tools })).toMatch(
      /^tools /,
    );
    expect(
      prefixChange(previous, { ...changed, messages: request(["rewritten", "a1"]).messages }),
    ).toMatch(/^message 0:/);
  });

  it.each([false, true])("accepts only the web_fetch directory and docs toggle (%s)", (remove) => {
    const system = (listed: boolean, suffix = "unchanged instructions", docsListed = listed) =>
      JSON.stringify([
        {
          text: `rules\nDeferred tools: read${listed ? ", web_fetch" : ""}, write\nA missing tool is this session's limit, not OpenClaw's. Before saying OpenClaw cannot do something, check \`session_status\` with \`capabilities=true\`, then ${docsListed ? "the docs index https://docs.openclaw.ai/llms.txt" : "the local docs"}.\n${suffix}`,
        },
      ]);
    const previous = { ...request(["u1", "a1"]), system: system(remove) };
    const changed = { ...request(["u1", "a1", "u2"]), system: system(!remove) };
    expect(webFetchDirectoryChange(previous, changed).change).toBeUndefined();
    const unchangedDocs = {
      ...changed,
      system: system(!remove, "unchanged instructions", remove),
    };
    expect(webFetchDirectoryChange(previous, unchangedDocs).change).toBeUndefined();
    expect(
      webFetchDirectoryChange(previous, {
        ...unchangedDocs,
        system: system(!remove, "unrelated change", remove),
      }).change,
    ).toMatch(/^system /);
    expect(
      webFetchDirectoryChange(previous, {
        ...changed,
        system: system(!remove, "unrelated change"),
      }).change,
    ).toMatch(/^system /);
    expect(
      webFetchDirectoryChange(previous, {
        ...changed,
        system: changed.system.replace("capabilities=true", "capabilities=false"),
      }).change,
    ).toMatch(/^system /);
    expect(
      webFetchDirectoryChange(previous, { ...changed, tools: request([], ["write"]).tools }).change,
    ).toMatch(/^tools /);
    expect(
      webFetchDirectoryChange(previous, {
        ...changed,
        messages: request(["rewritten", "a1"]).messages,
      }).change,
    ).toMatch(/^message 0:/);
  });

  it("finds the latest human text before a runtime update without crossing a reply", () => {
    const update =
      "OpenClaw runtime context:\nSystem prompt update.\nNew skill\nEnd OpenClaw runtime context.";
    const human = "TARGET after skill 2";
    const coalesced = request([
      JSON.stringify({
        role: "user",
        content: [human, update].map((text) => ({ type: "text", text })),
      }),
    ]);
    expect(isHumanFixtureInput(coalesced, human)).toBe(true);
    expect(isHumanFixtureInput(request([human, update]), human)).toBe(true);
    expect(isHumanFixtureInput(request([human, "newer input", update]), human)).toBe(false);
    expect(
      isHumanFixtureInput(
        request([human, JSON.stringify({ role: "assistant", content: "ok" }), update]),
        human,
      ),
    ).toBe(false);
    expect(isHumanFixtureInput(request([update]), update)).toBe(false);
  });

  it("distinguishes automatic fixture inputs from initial requests and tool results", () => {
    const mixed = request([
      JSON.stringify({
        role: "user",
        content: [
          { type: "text", text: "child-done" },
          { type: "text", text: "STEP-SPAWN 18" },
        ],
      }),
    ]);
    expect(isHumanFixtureInput(mixed, "STEP-SPAWN 18")).toBe(true);
    expect(isAutomaticFixtureInput(mixed, "subagent")).toBe(true);
    const image = { type: "image", source: { type: "base64", data: "fixture" } };
    const coalesced = (text: string) =>
      request([
        JSON.stringify({
          role: "user",
          content: [
            { type: "tool_result", content: "earlier child-done" },
            { type: "text", text },
            image,
          ],
        }),
      ]);
    expect(isHumanFixtureInput(coalesced("context\nSTEP-SPAWN 18"), "STEP-SPAWN 18")).toBe(true);
    expect(isAutomaticFixtureInput(coalesced("context\nSTEP-SPAWN 18"), "subagent")).toBe(false);
    expect(isAutomaticFixtureInput(coalesced("child-done"), "subagent")).toBe(true);
    const resultOnly = request([
      JSON.stringify({ role: "user", content: [{ type: "tool_result", content: "child-done" }] }),
    ]);
    expect(isAutomaticFixtureInput(resultOnly, "subagent")).toBe(false);
    expect(isHumanFixtureInput(resultOnly, "child-done")).toBe(false);
    const message = (role: string, content: unknown) => JSON.stringify({ role, content });
    const continuation = message("user", "Continue the OpenClaw runtime event.");
    expect(
      isAutomaticFixtureInput(
        request([
          message("assistant", "previous reply"),
          message("user", [{ type: "text", text: "child-done" }]),
          continuation,
        ]),
        "subagent",
      ),
    ).toBe(true);
    expect(
      isAutomaticFixtureInput(
        request([
          message("user", "child-done"),
          message("assistant", "previous reply"),
          continuation,
        ]),
        "subagent",
      ),
    ).toBe(false);
    expect(
      isAutomaticFixtureInput(
        request([
          message("assistant", "previous reply"),
          message("user", [{ type: "tool_result", content: "child-done" }]),
          continuation,
        ]),
        "subagent",
      ),
    ).toBe(false);
    expect(
      isHumanFixtureInput(
        request([JSON.stringify({ role: "tool", content: "STEP-SPAWN 18" })]),
        "STEP-SPAWN 18",
      ),
    ).toBe(false);
    for (const [kind, marker, initial] of [
      ["execWake", "exec-finished", "STEP-EXEC 8"],
      ["subagent", "child-done", "STEP-SPAWN 17"],
      ["interSession", "INTER-SESSION ping", "forward a ping 19"],
    ] as const) {
      expect(isAutomaticFixtureInput(request([marker]), kind)).toBe(true);
      expect(isAutomaticFixtureInput(request([initial]), kind)).toBe(false);
      expect(
        isAutomaticFixtureInput(request([JSON.stringify({ role: "tool", content: marker })]), kind),
      ).toBe(false);
      expect(isAutomaticFixtureInput(request([marker]), "user")).toBe(false);
    }
  });

  it.each([false, true])(
    "accepts only the paired automation guidance transition (%s)",
    (remove) => {
      const summary = "- automations: Schedule/wake automations (call it automations, never cron)";
      const hint =
        "If `automations` exposes list/add/run/remove: on the 3rd request for the same job, do it, then list automations. If none covers it, offer a routine, confirm schedule and task, add it, and force one `run`; remove it if that fails.";
      const system = (listed: boolean, suffix = "unchanged instructions") =>
        JSON.stringify([{ text: `rules\n${listed ? `${summary}\n${hint}\n` : ""}${suffix}` }]);
      const previous = { ...request(["u1", "a1"]), system: system(remove) };
      const current = { ...request(["u1", "a1", "u2"]), system: system(!remove) };
      const direction = remove ? "drop" : "restore";
      expect(automationsGuidanceChange(previous, current, direction).change).toBeUndefined();
      expect(
        automationsGuidanceChange(previous, current, remove ? "restore" : "drop").change,
      ).toMatch(/^system /);
      expect(
        automationsGuidanceChange(
          previous,
          { ...current, system: system(!remove, "unrelated") },
          direction,
        ).change,
      ).toMatch(/^system /);
      expect(
        automationsGuidanceChange(
          previous,
          { ...current, tools: request([], ["write"]).tools },
          direction,
        ).change,
      ).toMatch(/^tools /);
      expect(
        automationsGuidanceChange(
          previous,
          {
            ...current,
            messages: request(["rewritten", "a1"]).messages,
          },
          direction,
        ).change,
      ).toMatch(/^message 0:/);
      const partial = {
        ...current,
        system: JSON.stringify([{ text: `rules\n${summary}\nunchanged instructions` }]),
      };
      expect(automationsGuidanceChange(previous, partial, direction).change).toMatch(/^system /);
    },
  );

  it("requires complete guidance on a human input even when missing guidance is unchanged", () => {
    const summary = "- automations: Schedule/wake automations (call it automations, never cron)";
    const hint =
      "If `automations` exposes list/add/run/remove: on the 3rd request for the same job, do it, then list automations. If none covers it, offer a routine, confirm schedule and task, add it, and force one `run`; remove it if that fails.";
    const system = (text: string) => JSON.stringify([{ text }]);
    const absent = request(["automatic"]);
    const missingHuman = request(["automatic", "human"]);
    expect(prefixChange(absent, missingHuman)).toBeUndefined();
    expect(hasAutomationsGuidance(missingHuman)).toBe(false);
    const restored = { ...missingHuman, system: system(`${summary}\n${hint}\n`) };
    expect(hasAutomationsGuidance(restored)).toBe(true);
    expect(hasAutomationsGuidance({ ...restored, system: system(`${summary}\n`) })).toBe(false);
    expect(
      hasAutomationsGuidance({ ...restored, system: system(`${summary}\n${hint}\n${hint}\n`) }),
    ).toBe(false);
  });

  const userBlocks = (...text: string[]) =>
    JSON.stringify({ role: "user", content: text.map((value) => ({ type: "text", text: value })) });

  it("returns only new blocks and messages when a silent turn coalesces user inputs", () => {
    const marker = "System prompt update. Rule added at step 2.";
    const previous = request([userBlocks("silent"), userBlocks("earlier")]);
    const update = userBlocks(marker);
    expect(
      silentTurnAdditions(previous, request([userBlocks("silent", "earlier", marker)])),
    ).toEqual([JSON.stringify({ type: "text", text: marker })]);
    expect(
      silentTurnAdditions(previous, request([userBlocks("silent", "earlier"), update])),
    ).toEqual([update]);
    expect(
      silentTurnAdditions(previous, request([userBlocks("silent", "rewritten", marker)])),
    ).toBeUndefined();
  });

  it("composes a validated instruction refresh with a silent-turn merge", () => {
    const previous = { ...request([]), messages: [userBlocks("silent")] };
    const current = {
      ...previous,
      system: "updated instructions",
      messages: [userBlocks("silent", "next turn")],
    };
    const comparison = instructionChange(previous, current);
    expect(comparison.change).toMatch(/^message 0:/);
    expect(silentTurnAdditions(previous, comparison.request)).toEqual([
      JSON.stringify({ type: "text", text: "next turn" }),
    ]);
    expect(silentTurnAdditions(previous, current)).toBeUndefined();
    expect(
      silentTurnAdditions(previous, {
        ...comparison.request,
        tools: request([], ["write"]).tools,
      }),
    ).toBeUndefined();
    expect(
      silentTurnAdditions(previous, {
        ...comparison.request,
        messages: [userBlocks("rewritten", "next turn")],
      }),
    ).toBeUndefined();
  });
});
