import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ANTIGRAVITY_ACP_ARGS,
  ANTIGRAVITY_ACP_SERVER_BIN,
  ANTIGRAVITY_CLI_BIN,
  normalizeAntigravityAcpModelOverride,
  normalizeAntigravityAcpThinkingValue,
  resolveAntigravityAcpDefaultCommand,
} from "./antigravity-adapter.js";
import { isAntigravityAcpCommand } from "./command-line.js";

describe("antigravity adapter", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("exports canonical Antigravity CLI and legacy server constants", () => {
    expect(ANTIGRAVITY_CLI_BIN).toBe("agy");
    expect(ANTIGRAVITY_ACP_ARGS).toEqual(["acp"]);
    expect(ANTIGRAVITY_ACP_SERVER_BIN).toBe("agy_acp_server");
  });

  it("resolves agy acp when agy is found via resolveExecutable", () => {
    const resolveExecutable = vi.fn((bin: string) =>
      bin === "agy" ? "/usr/local/bin/agy" : undefined,
    );
    expect(resolveAntigravityAcpDefaultCommand({ resolveExecutable })).toEqual([
      "/usr/local/bin/agy",
      "acp",
    ]);
    expect(resolveExecutable).toHaveBeenCalledWith("agy");
  });

  it("returns undefined when agy is missing so acpx falls back to agy_acp_server", () => {
    const resolveExecutable = vi.fn((bin: string) =>
      bin === "agy_acp_server.par" ? "/opt/agy/agy_acp_server.par" : undefined,
    );
    expect(resolveAntigravityAcpDefaultCommand({ resolveExecutable })).toBeUndefined();
  });

  it("probes standard Windows LOCALAPPDATA paths when agy is not on PATH", () => {
    const localAppData = "C:\\Users\\test\\AppData\\Local";
    const expectedPath = path.win32.join(localAppData, "Programs", "agy", "bin", "agy.exe");
    vi.spyOn(fs, "existsSync").mockImplementation((target) => target === expectedPath);

    expect(
      resolveAntigravityAcpDefaultCommand({
        platform: "win32",
        env: { PATH: "", LOCALAPPDATA: localAppData },
      }),
    ).toEqual([expectedPath, "acp"]);
  });

  it("normalizes OpenClaw Antigravity model prefixes while preserving native IDs", () => {
    expect(normalizeAntigravityAcpModelOverride(undefined)).toBeUndefined();
    expect(normalizeAntigravityAcpModelOverride("   ")).toBeUndefined();
    expect(normalizeAntigravityAcpModelOverride("acp-antigravity/")).toBeUndefined();
    expect(normalizeAntigravityAcpModelOverride("acp-antigravity/gemini-2.5-pro")).toBe(
      "gemini-2.5-pro",
    );
    expect(normalizeAntigravityAcpModelOverride("Google-Antigravity/claude-sonnet-4-5")).toBe(
      "claude-sonnet-4-5",
    );
    expect(normalizeAntigravityAcpModelOverride("vertex/gemini-2.5-pro")).toBe(
      "vertex/gemini-2.5-pro",
    );
  });

  it("normalizes OpenClaw thinking levels cleanly", () => {
    expect(normalizeAntigravityAcpThinkingValue(undefined)).toBeUndefined();
    expect(normalizeAntigravityAcpThinkingValue("  ")).toBeUndefined();
    expect(normalizeAntigravityAcpThinkingValue("off")).toBe("off");
    expect(normalizeAntigravityAcpThinkingValue("minimal")).toBe("minimal");
    expect(normalizeAntigravityAcpThinkingValue("low")).toBe("low");
    expect(normalizeAntigravityAcpThinkingValue("medium")).toBe("medium");
    expect(normalizeAntigravityAcpThinkingValue("HIGH")).toBe("high");
    expect(normalizeAntigravityAcpThinkingValue("xhigh")).toBe("xhigh");
    expect(normalizeAntigravityAcpThinkingValue("x-high")).toBe("xhigh");
    expect(normalizeAntigravityAcpThinkingValue("x_high")).toBe("xhigh");
    expect(normalizeAntigravityAcpThinkingValue("extra-high")).toBe("xhigh");
    expect(normalizeAntigravityAcpThinkingValue("extra_high")).toBe("xhigh");
    expect(normalizeAntigravityAcpThinkingValue("extra high")).toBe("xhigh");
  });

  it.each([
    [["agy", "acp"], true],
    ["agy acp", true],
    ["/usr/local/bin/agy acp", true],
    [["C:\\Users\\user\\AppData\\Local\\Programs\\agy\\bin\\agy.exe", "acp"], true],
    ["agy.exe acp", true],
    ["env FOO=bar agy acp", true],
    [["node", "/opt/agy/agy.js", "acp"], true],
    [["cmd", "/c", "agy", "acp"], true],
    ["agy_acp_server.par", true],
    ["agy_acp_server.exe", true],
    ["env FOO=1 /opt/agy/agy_acp_server", true],
    ["agy login", false],
    ["agy", false],
    [["codex-acp"], false],
    [["claude-agent-acp"], false],
    [undefined, false],
  ] as const)("detects Antigravity ACP command %j -> %s", (command, expected) => {
    expect(isAntigravityAcpCommand(command ? (Array.isArray(command) ? [...command] : command) : undefined)).toBe(
      expected,
    );
  });
});
