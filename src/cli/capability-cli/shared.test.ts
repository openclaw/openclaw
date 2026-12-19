import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { ExpectedCliError } from "../expected-cli-error.js";
import { parseOptionalPositiveInteger } from "../parse-positive-integer.js";
import {
  parseOptionalTimeoutMs,
  requireProviderModelOverride,
  resolveCapabilityProviderAgentId,
} from "./shared.js";

describe("capability CLI model overrides", () => {
  it.each([undefined, "", " \t"])("keeps a blank override %j absent", (raw) => {
    expect(requireProviderModelOverride(raw)).toBeUndefined();
  });

  it.each(["model", "/model", "provider/"])("rejects incomplete override %j", (raw) => {
    expect(() => requireProviderModelOverride(raw)).toThrow(
      "Model overrides must use the form <provider/model>.",
    );
  });

  it("preserves model paths and segment whitespace after trimming the override", () => {
    expect(requireProviderModelOverride(" provider / model/revision ")).toEqual({
      provider: "provider ",
      model: " model/revision",
    });
  });
});

describe("capability CLI provider agent selection", () => {
  const config: OpenClawConfig = {
    agents: { ownership: "explicit", entries: { main: {}, support: {} } },
  };

  it("keeps a configured explicit agent", () => {
    expect(resolveCapabilityProviderAgentId(config, "support")).toBe("support");
  });

  it.each(["客服", "---", "🚀"])(
    "rejects the unrepresentable --agent %j instead of inspecting main",
    (agent) => {
      expect(() => resolveCapabilityProviderAgentId(config, agent)).toThrow(ExpectedCliError);
      expect(() => resolveCapabilityProviderAgentId(config, agent)).toThrow(
        "Invalid --agent id. Run openclaw agents list to see configured agents.",
      );
    },
  );

  it("still reports an unknown but representable agent id", () => {
    expect(() => resolveCapabilityProviderAgentId(config, "ghost")).toThrow(
      'Unknown agent id "ghost". Run openclaw agents list to see configured agents.',
    );
  });

  it("falls back to the ambient owner when no agent is requested", () => {
    expect(resolveCapabilityProviderAgentId({ agents: { entries: { main: {} } } }, undefined)).toBe(
      "main",
    );
  });
});

describe("capability CLI numeric option parsing", () => {
  it("keeps omitted optional values absent and parses valid values", () => {
    expect(parseOptionalPositiveInteger(undefined, "--limit")).toBeUndefined();
    expect(parseOptionalPositiveInteger("3", "--limit")).toBe(3);

    expect(parseOptionalTimeoutMs(undefined)).toBeUndefined();
    expect(parseOptionalTimeoutMs("1200")).toBe(1200);
  });

  it.each(["", "  ", "abc", 0, 1.5])("rejects invalid --limit %j", (raw) => {
    const parse = () => parseOptionalPositiveInteger(raw, "--limit");
    expect(parse).toThrow(ExpectedCliError);
    expect(parse).toThrow("--limit must be a positive integer");
  });

  it.each(["", "  ", "1000ms"])("rejects invalid --timeout-ms value %j", (raw) => {
    expect(() => parseOptionalTimeoutMs(raw)).toThrow(
      "Invalid --timeout-ms. Use a positive millisecond value, e.g. --timeout-ms 30000.",
    );
  });
});
