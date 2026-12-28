import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadCliDotEnv } from "./dotenv.js";
import { resolveBlankModelsAuthListProvider, shouldLoadCliDotEnv } from "./run-main-policy.js";

describe("resolveBlankModelsAuthListProvider", () => {
  it.each([
    { argv: ["node", "openclaw", "models", "auth", "list", "--provider=", "--json"], json: true },
    {
      argv: ["node", "openclaw", "models", "auth", "list", "--provider", "   ", "--json"],
      json: true,
    },
    {
      argv: ["node", "openclaw", "--profile", "ocproof", "models", "auth", "list", "--provider="],
      json: false,
    },
    {
      argv: [
        "node",
        "openclaw",
        "models",
        "--status-json",
        "auth",
        "list",
        "--provider=",
        "--json",
      ],
      json: true,
    },
    {
      argv: ["node", "openclaw", "models", "--status-json", "auth", "list", "--provider="],
      json: false,
    },
    {
      argv: ["node", "openclaw", "models", "--json", "auth", "list", "--provider="],
      json: true,
    },
    {
      argv: [
        "node",
        "openclaw",
        "models",
        "auth",
        "list",
        "--provider=",
        "--log-level=debug",
        "--json",
      ],
      json: true,
    },
    {
      argv: [
        "node",
        "openclaw",
        "models",
        "auth",
        "list",
        "--provider=",
        "--log-level",
        "debug",
        "--json",
      ],
      json: true,
    },
    {
      argv: [
        "node",
        "openclaw",
        "models",
        "auth",
        "list",
        "--agent",
        "--provider",
        "--provider=",
        "--agent",
        "main",
        "--json",
      ],
      json: true,
    },
    {
      argv: [
        "node",
        "openclaw",
        "models",
        "auth",
        "--agent",
        "main",
        "list",
        "--provider=",
        "--json",
      ],
      json: true,
    },
    {
      argv: [
        "node",
        "openclaw",
        "models",
        "--agent",
        "main",
        "auth",
        "list",
        "--provider=",
        "--json",
      ],
      json: true,
    },
    {
      argv: [
        "node",
        "openclaw",
        "models",
        "auth",
        "list",
        "--agent",
        "--help",
        "--agent",
        "main",
        "--provider=",
        "--json",
      ],
      json: true,
    },
    {
      argv: [
        "node",
        "openclaw",
        "models",
        "auth",
        "list",
        "--agent",
        "--",
        "--agent",
        "main",
        "--provider=",
        "--json",
      ],
      json: true,
    },
  ])("rejects blank --provider for $argv", ({ argv, json }) => {
    expect(resolveBlankModelsAuthListProvider(argv)).toEqual({ json });
  });

  it.each([
    { argv: ["node", "openclaw", "models", "auth", "list", "--json"] },
    { argv: ["node", "openclaw", "models", "auth", "list", "--provider", "openai", "--json"] },
    {
      argv: [
        "node",
        "openclaw",
        "models",
        "auth",
        "list",
        "--provider=",
        "--provider",
        "openai",
        "--json",
      ],
    },
    { argv: ["node", "openclaw", "models", "list", "--provider=", "--json"] },
    { argv: ["node", "openclaw", "models", "auth", "list", "--help"] },
    { argv: ["node", "openclaw", "models", "auth", "list", "--provider", "", "--help"] },
    {
      argv: [
        "node",
        "openclaw",
        "models",
        "auth",
        "order",
        "get",
        "--agent",
        "list",
        "--provider=",
        "--provider",
        "openai",
        "--json",
      ],
    },
    { argv: ["node", "openclaw", "models", "auth", "list", "--", "--provider="] },
    { argv: ["node", "openclaw", "models", "auth", "list", "--provider=", "--status-json"] },
    { argv: ["node", "openclaw", "models", "auth", "list", "--provider=", "--bogus-flag"] },
    { argv: ["node", "openclaw", "models", "auth", "list", "--provider=", "--log-level=bogus"] },
    {
      argv: [
        "node",
        "openclaw",
        "models",
        "auth",
        "list",
        "--agent",
        "--log-level",
        "debug",
        "--provider=",
        "--json",
      ],
    },
  ])("accepts $argv", ({ argv }) => {
    expect(resolveBlankModelsAuthListProvider(argv)).toBeNull();
  });
});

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
