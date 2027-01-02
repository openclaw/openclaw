import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveCliArgvInvocation } from "./argv-invocation.js";
import { loadCliDotEnv } from "./dotenv.js";
import { shouldLoadCliStartupDotEnv } from "./run-main-policy.js";

describe("shouldLoadCliStartupDotEnv gateway.env fallback", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-cli-dotenv-"));
    fs.mkdirSync(path.join(root, "home"));
    fs.mkdirSync(path.join(root, "work"));
    vi.spyOn(process, "cwd").mockReturnValue(path.join(root, "work"));
    vi.stubEnv("HOME", path.join(root, "home"));
    vi.stubEnv("OPENCLAW_HOME", "");
    vi.stubEnv("OPENCLAW_PROFILE", undefined);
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

    expect(shouldLoadForStatus(true)).toBe(true);
    expect(shouldLoadForStatus(false)).toBe(false);

    loadCliDotEnv();

    expect(process.env.OPENCLAW_GATEWAY_PASSWORD).toBe("from-fallback");
  });

  it("still loads dotenv for the state .env file", () => {
    writeHomeFile(".openclaw/.env", "OPENCLAW_GATEWAY_PASSWORD=from-state\n");

    expect(shouldLoadForStatus(true)).toBe(true);
  });

  it("ignores the fallback under an explicit non-default state dir", () => {
    writeHomeFile(".config/openclaw/gateway.env", "OPENCLAW_GATEWAY_PASSWORD=from-fallback\n");
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "custom-state"));

    expect(shouldLoadForStatus(true)).toBe(false);
  });

  it("ignores the default gateway.env for a profile selected by environment", () => {
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    vi.stubEnv("OPENCLAW_PROFILE_PROBE", undefined);
    writeHomeFile(".config/openclaw/gateway.env", "OPENCLAW_PROFILE_PROBE=from-gateway-env\n");

    expect(shouldLoadForStatus(true)).toBe(false);
    loadCliDotEnv();
    expect(process.env.OPENCLAW_PROFILE_PROBE).toBeUndefined();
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

    expect(shouldLoadForStatus(true)).toBe(false);
  });

  function shouldLoadForStatus(loadGlobalEnv: boolean) {
    return shouldLoadCliStartupDotEnv(resolveCliArgvInvocation(["node", "openclaw", "status"]), {
      loadGlobalEnv,
      offlineSetup: false,
    });
  }

  function writeHomeFile(relativePath: string, contents: string) {
    const target = path.join(root, "home", relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  }
});
