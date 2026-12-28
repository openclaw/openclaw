import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatConfigRecoveryCommand } from "../config/recovery-command.js";
import { loadDotEnv } from "../infra/dotenv.js";
import { loadCliDotEnv } from "./dotenv.js";
import { applyCliProfileEnv, parseCliProfileArgs } from "./profile.js";
import { shouldLoadCliDotEnv } from "./run-main-policy.js";

describe("shouldLoadCliDotEnv gateway.env fallback", () => {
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

    expect(shouldLoadCliDotEnv(true)).toBe(true);
    expect(shouldLoadCliDotEnv(false)).toBe(false);

    loadCliDotEnv();

    expect(process.env.OPENCLAW_GATEWAY_PASSWORD).toBe("from-fallback");
  });

  it.each(["OPENCLAW_CONFIG_PATH", "OPENCLAW_STATE_DIR", "OPENCLAW_HOME"])(
    "keeps the inherited profile's dotenv %s when formatting a repair",
    (key) => {
      vi.stubEnv("OPENCLAW_PROFILE", "work");
      vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
      vi.stubEnv(key, undefined);
      const custom = key === "OPENCLAW_STATE_DIR" ? "~/custom" : path.join(root, "custom");
      writeHomeFile(".openclaw-work/.env", `${key}=${custom}\n`);
      loadCliDotEnv();
      expect(process.env[key]).toBe(custom);
      if (key === "OPENCLAW_STATE_DIR") {
        vi.stubEnv(key, path.join(root, "home", "custom"));
      }
      expect(formatConfigRecoveryCommand("openclaw doctor --fix")).toBe("openclaw doctor --fix");
      vi.stubEnv(key, undefined);
      expect(formatConfigRecoveryCommand("openclaw doctor --fix")).toBe(
        "openclaw --profile work doctor --fix",
      );
    },
  );

  it.each([undefined, "forwarded"])(
    "ignores dotenv container hints after dispatch (%s)",
    (hint) => {
      vi.stubEnv("OPENCLAW_CONTAINER_HINT", hint);
      writeHomeFile(".openclaw/.env", "OPENCLAW_CONTAINER_HINT=stale\n");
      loadCliDotEnv();
      expect(process.env.OPENCLAW_CONTAINER_HINT).toBe(hint ?? "stale");
      expect(formatConfigRecoveryCommand("openclaw doctor --fix")).toBe(
        hint ? "openclaw --container forwarded doctor --fix" : "openclaw doctor --fix",
      );
    },
  );

  it.each(["HOME", "USERPROFILE"])("replays a home supplied by dotenv through %s", (key) => {
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
    vi.stubEnv("HOME", undefined);
    vi.stubEnv("USERPROFILE", undefined);
    vi.spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
    const alternate = path.join(root, "alternate");
    writeHomeFile(".openclaw-work/.env", `${key}=${alternate}\n`);
    loadCliDotEnv();
    expect(process.env[key]).toBe(alternate);
    expect(formatConfigRecoveryCommand("openclaw doctor --fix")).toBe("openclaw doctor --fix");
  });

  it("reloads the original dotenv file when it selected a named profile and port", () => {
    vi.stubEnv("HOME", undefined);
    vi.stubEnv("USERPROFILE", undefined);
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", undefined);
    vi.spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
    writeHomeFile(".openclaw/.env", "OPENCLAW_PROFILE=work\nOPENCLAW_GATEWAY_PORT=19442\n");
    loadCliDotEnv();
    expect(process.env.OPENCLAW_PROFILE).toBe("work");
    expect(process.env.OPENCLAW_GATEWAY_PORT).toBe("19442");
    expect(formatConfigRecoveryCommand("openclaw doctor --fix")).toBe("openclaw doctor --fix");
  });

  it("replays a dotenv profile with an inherited default state directory", () => {
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "home", ".openclaw"));
    writeHomeFile(".openclaw/.env", "OPENCLAW_PROFILE=work\n");
    loadCliDotEnv();
    expect(process.env.OPENCLAW_PROFILE).toBe("work");
    expect(formatConfigRecoveryCommand("openclaw doctor --fix")).toBe("openclaw doctor --fix");
  });

  it("reloads the dev Gateway port supplied by dotenv", () => {
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
    vi.stubEnv("OPENCLAW_PROFILE", "dev");
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", undefined);
    writeHomeFile(".openclaw-dev/.env", "OPENCLAW_GATEWAY_PORT=19442\n");
    loadCliDotEnv();
    expect(process.env.OPENCLAW_GATEWAY_PORT).toBe("19442");
    expect(formatConfigRecoveryCommand("openclaw doctor --fix")).toBe("openclaw doctor --fix");
  });

  it("preserves a custom path from a second dotenv read after a profile change", () => {
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
    const custom = path.join(root, "custom.json");
    writeHomeFile(".openclaw/.env", "OPENCLAW_PROFILE=work\n");
    writeHomeFile(".openclaw-work/.env", `OPENCLAW_CONFIG_PATH=${custom}\n`);
    loadCliDotEnv();
    expect(process.env.OPENCLAW_PROFILE).toBe("work");
    loadDotEnv();
    expect(process.env.OPENCLAW_CONFIG_PATH).toBe(custom);
    expect(formatConfigRecoveryCommand("openclaw doctor --fix")).toBe("openclaw doctor --fix");
  });

  it("retains a dotenv state directory alongside an exported config path", () => {
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "custom.json"));
    const state = path.join(root, "state");
    writeHomeFile(".openclaw-work/.env", `OPENCLAW_STATE_DIR=${state}\n`);
    loadCliDotEnv();
    expect(process.env.OPENCLAW_STATE_DIR).toBe(state);
    expect(formatConfigRecoveryCommand("openclaw doctor --fix")).toBe("openclaw doctor --fix");
  });

  it("retains the profile when dotenv changes home after the config path was selected", () => {
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
    vi.stubEnv("OPENCLAW_HOME", undefined);
    const parsed = parseCliProfileArgs([
      "node",
      "openclaw",
      "--profile",
      "work",
      "config",
      "validate",
    ]);
    if (!parsed.ok || !parsed.profile) {
      throw new Error("expected a profile selection");
    }
    applyCliProfileEnv({ profile: parsed.profile });
    const alternate = path.join(root, "alternate");
    writeHomeFile(".openclaw-work/.env", `OPENCLAW_HOME=${alternate}\n`);
    loadCliDotEnv();
    expect(process.env.OPENCLAW_HOME).toBe(alternate);
    expect(formatConfigRecoveryCommand("openclaw doctor --fix")).toBe(
      "openclaw --profile work doctor --fix",
    );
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

  it("ignores the default gateway.env for a profile selected by environment", () => {
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    vi.stubEnv("OPENCLAW_PROFILE_PROBE", undefined);
    writeHomeFile(".config/openclaw/gateway.env", "OPENCLAW_PROFILE_PROBE=from-gateway-env\n");

    expect(shouldLoadCliDotEnv(true)).toBe(false);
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

    expect(shouldLoadCliDotEnv(true)).toBe(false);
  });

  function writeHomeFile(relativePath: string, contents: string) {
    const target = path.join(root, "home", relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  }
});
