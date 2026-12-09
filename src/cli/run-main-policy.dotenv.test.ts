import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadCliDotEnv } from "./dotenv.js";
import { shouldLoadCliDotEnv } from "./run-main-policy.js";

// Gate-level regression: deriving the paths is not enough — the startup gate and
// the loader must agree on which files are loaded. These tests fail on main and
// pass with the fix (the helper-only unit tests cannot detect a gate revert).
describe("shouldLoadCliDotEnv gateway.env fallback", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-cli-dotenv-"));
    fs.mkdirSync(path.join(root, "home"));
    fs.mkdirSync(path.join(root, "work"));
    vi.spyOn(process, "cwd").mockReturnValue(path.join(root, "work"));
    vi.stubEnv("HOME", path.join(root, "home"));
    vi.stubEnv("OPENCLAW_HOME", "");
    vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
    vi.stubEnv("OPENCLAW_GATEWAY_PASSWORD", undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("loads dotenv when gateway.env is the only env file", () => {
    writeHomeFile(".config/openclaw/gateway.env", "OPENCLAW_GATEWAY_PASSWORD=from-fallback\n");

    expect(shouldLoadCliDotEnv(true)).toBe(true);
    expect(shouldLoadCliDotEnv(false)).toBe(false);

    loadCliDotEnv();

    expect(process.env.OPENCLAW_GATEWAY_PASSWORD).toBe("from-fallback");
  });

  it("still loads dotenv for the state .env file", () => {
    writeHomeFile(".openclaw/.env", "OPENCLAW_GATEWAY_PASSWORD=from-state\n");

    expect(shouldLoadCliDotEnv(true)).toBe(true);
  });

  it("ignores the fallback under an explicit non-default state dir", () => {
    writeHomeFile(".config/openclaw/gateway.env", "OPENCLAW_GATEWAY_PASSWORD=from-fallback\n");
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "custom-state"));

    expect(shouldLoadCliDotEnv(true)).toBe(false);
  });

  it("does not throw when no home source resolves under an explicit state dir", () => {
    vi.stubEnv("HOME", "");
    vi.stubEnv("USERPROFILE", "");
    vi.stubEnv("OPENCLAW_HOME", "");
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "custom-state"));
    vi.spyOn(os, "homedir").mockReturnValue("");
    vi.spyOn(process, "cwd").mockImplementation(() => {
      throw new Error("cwd unavailable");
    });

    expect(() => shouldLoadCliDotEnv(true)).not.toThrow();
    expect(shouldLoadCliDotEnv(true)).toBe(false);
  });

  function writeHomeFile(relativePath: string, contents: string) {
    const target = path.join(root, "home", relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  }
});
