import { describe, expect, it } from "vitest";
import type { WireRequest } from "./helpers/fake-model-transports.js";
import {
  historyChange,
  instructionChange,
  prefixChange,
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

  it("lets an instruction refresh replace the system prompt but preserves tools and history", () => {
    const previous = request(["u1", "a1"]);
    const changed = { ...request(["u1", "a1", "u2"]), system: "updated rules" };
    expect(instructionChange(previous, changed)).toBeUndefined();
    expect(
      instructionChange(previous, { ...changed, tools: request([], ["write"]).tools }),
    ).toMatch(/^tools /);
    expect(
      instructionChange(previous, { ...changed, messages: request(["rewritten", "a1"]).messages }),
    ).toMatch(/^message 0:/);
    expect(prefixChange(previous, changed)).toMatch(/^system /);
  });

  it.each([false, true])("accepts only the web_fetch directory and docs toggle (%s)", (remove) => {
    const system = (listed: boolean, suffix = "unchanged instructions") =>
      JSON.stringify([
        {
          text: `rules\nDeferred tools: read${listed ? ", web_fetch" : ""}, write\nA missing tool is this session's limit, not OpenClaw's. Before saying OpenClaw cannot do something, check \`session_status\` with \`capabilities=true\`, then ${listed ? "the docs index https://docs.openclaw.ai/llms.txt" : "the local docs"}.\n${suffix}`,
        },
      ]);
    const previous = { ...request(["u1", "a1"]), system: system(remove) };
    const changed = { ...request(["u1", "a1", "u2"]), system: system(!remove) };
    expect(webFetchDirectoryChange(previous, changed)).toBeUndefined();
    expect(
      webFetchDirectoryChange(previous, {
        ...changed,
        system: system(!remove, "unrelated change"),
      }),
    ).toMatch(/^system /);
    expect(
      webFetchDirectoryChange(previous, {
        ...changed,
        system: changed.system.replace("capabilities=true", "capabilities=false"),
      }),
    ).toMatch(/^system /);
    expect(
      webFetchDirectoryChange(previous, { ...changed, tools: request([], ["write"]).tools }),
    ).toMatch(/^tools /);
    expect(
      webFetchDirectoryChange(previous, {
        ...changed,
        messages: request(["rewritten", "a1"]).messages,
      }),
    ).toMatch(/^message 0:/);
  });
});
