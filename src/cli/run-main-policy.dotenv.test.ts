import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveConfigEnvVars } from "../config/env-substitution.js";
import { resolveGatewayPort, resolveStateDir } from "../config/paths.js";
import { resolveConfigDir } from "../infra/config-dir.js";
import { loadDotEnv } from "../infra/dotenv.js";
import {
  formatDoctorRecoveryCommand,
  withDoctorRecoveryContext,
} from "./doctor-recovery-command.js";
import { loadCliDotEnv } from "./dotenv.js";
import { applyCliProfileEnv } from "./profile.js";
import { shouldLoadCliDotEnv } from "./run-main-policy.js";

describe("shouldLoadCliDotEnv gateway.env fallback", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-cli-dotenv-"));
    fs.mkdirSync(path.join(root, "home"));
    fs.mkdirSync(path.join(root, "work"));
    vi.spyOn(process, "cwd").mockReturnValue(path.join(root, "work"));
    vi.stubEnv("HOME", path.join(root, "home"));
    vi.stubEnv("USERPROFILE", undefined);
    vi.stubEnv("PREFIX", undefined);
    vi.stubEnv("ANDROID_DATA", undefined);
    vi.stubEnv("OPENCLAW_HOME", undefined);
    vi.stubEnv("OPENCLAW_WORKSPACE_DIR", undefined);
    vi.stubEnv("OPENCLAW_PROFILE", undefined);
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", undefined);
    vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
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

  function doctorHint(explicitProfile?: string) {
    const shellEnv = { ...process.env };
    if (explicitProfile) {
      applyCliProfileEnv({ profile: explicitProfile });
    }
    return withDoctorRecoveryContext(
      () => {
        loadCliDotEnv();
        loadDotEnv();
        return formatDoctorRecoveryCommand("openclaw doctor --fix", { ...process.env });
      },
      explicitProfile,
      shellEnv,
    );
  }

  it("keeps the profile unset when the original state's .env selects it", () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "home", ".openclaw"));
    writeHomeFile(".openclaw/.env", "OPENCLAW_PROFILE=work\n");
    expect(doctorHint()).toBe(
      "openclaw doctor --fix (only in the same shell and directory with OPENCLAW_PROFILE unset and OPENCLAW_STATE_DIR and HOME unchanged)",
    );
  });

  it("follows a profile's .env home only when the invocation did not pin the state directory", () => {
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    vi.stubEnv("OPENCLAW_HOME", undefined);
    const alternate = path.join(root, "alternate");
    writeHomeFile(".openclaw-work/.env", `OPENCLAW_HOME=${alternate}\n`);
    expect(doctorHint()).toBe(
      "openclaw doctor --fix (only in the same shell and directory with OPENCLAW_PROFILE=work and HOME unchanged)",
    );
    expect(resolveStateDir()).toBe(path.join(alternate, ".openclaw-work"));

    vi.stubEnv("OPENCLAW_HOME", undefined);
    expect(doctorHint("work")).toBe(
      "openclaw --profile work doctor --fix (only in the same shell and directory with HOME unchanged)",
    );
    expect(resolveStateDir()).toBe(path.join(root, "home", ".openclaw-work"));
  });

  it.each(["absent", "port", "port and default state"])(
    "keeps the original config directory lookup (dotenv: %s)",
    (mode) => {
      vi.stubEnv("OPENCLAW_PROFILE", "work");
      const separate = path.join(root, "home", "separate");
      vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(separate, "openclaw.json"));
      const config = { gateway: { port: 19901 } };
      const standard = resolveStateDir();
      const restatesState = mode === "port and default state";
      if (mode !== "absent") {
        const state = restatesState ? `OPENCLAW_STATE_DIR=${standard}\n` : "";
        writeHomeFile("separate/.env", `${state}OPENCLAW_GATEWAY_PORT=19902\n`);
      }

      expect(doctorHint()).toBe(
        "openclaw doctor --fix (only in the same shell and directory with OPENCLAW_PROFILE=work and HOME and OPENCLAW_CONFIG_PATH unchanged)",
      );
      expect(resolveConfigDir()).toBe(restatesState ? standard : separate);
      expect(resolveGatewayPort(config)).toBe(mode === "absent" ? 19901 : 19902);
      vi.stubEnv("OPENCLAW_STATE_DIR", undefined);

      vi.stubEnv("OPENCLAW_GATEWAY_PORT", undefined);
      expect(doctorHint("work")).toBe(
        "openclaw --profile work doctor --fix (only in the same shell and directory with HOME and OPENCLAW_CONFIG_PATH unchanged)",
      );
      expect(resolveConfigDir()).toBe(path.join(root, "home", ".openclaw-work"));
      expect(resolveGatewayPort(config)).toBe(19901);
    },
  );

  it("replays a state redirect loaded later from the config directory only for inherited profiles", () => {
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "home", "separate", "openclaw.json"));
    const redirected = path.join(root, "redirected");
    writeHomeFile("separate/.env", `OPENCLAW_STATE_DIR=${redirected}\n`);

    expect(doctorHint()).toBe(
      "openclaw doctor --fix (only in the same shell and directory with OPENCLAW_PROFILE=work and HOME and OPENCLAW_CONFIG_PATH unchanged)",
    );
    expect(resolveStateDir()).toBe(redirected);

    vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
    expect(doctorHint("work")).toBe(
      "openclaw --profile work doctor --fix (only in the same shell and directory with HOME and OPENCLAW_CONFIG_PATH unchanged)",
    );
    expect(resolveStateDir()).toBe(path.join(root, "home", ".openclaw-work"));
  });

  it("keeps workspace fallback expansion when the profile is inherited", () => {
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    const workspace = "${OPENCLAW_STATE_DIR:-/legacy}/agent";
    expect(doctorHint()).toBe(
      "openclaw doctor --fix (only in the same shell and directory with OPENCLAW_PROFILE=work and HOME unchanged)",
    );
    expect(resolveConfigEnvVars(workspace)).toBe("/legacy/agent");
    expect(doctorHint("work")).toContain("openclaw --profile work doctor --fix");
    expect(resolveConfigEnvVars(workspace)).toBe(`${resolveStateDir()}/agent`);
  });

  it.each(["HOME", "USERPROFILE"])("preserves a command-local %s without exposing it", (key) => {
    vi.stubEnv("HOME", undefined);
    vi.stubEnv(key, path.join(root, "private"));
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    expect(doctorHint()).toBe(
      `openclaw doctor --fix (only in the same shell and directory with OPENCLAW_PROFILE=work and ${key} unchanged)`,
    );
  });

  it("names command-local config and workspace overrides without revealing paths", () => {
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "private", "openclaw.json"));
    vi.stubEnv("OPENCLAW_WORKSPACE_DIR", path.join(root, "private workspace"));
    expect(doctorHint()).toBe(
      "openclaw doctor --fix (only in the same shell and directory with OPENCLAW_PROFILE=work and HOME and OPENCLAW_CONFIG_PATH and OPENCLAW_WORKSPACE_DIR unchanged)",
    );
    expect(doctorHint("work")).toBe(
      "openclaw --profile work doctor --fix (only in the same shell and directory with HOME and OPENCLAW_CONFIG_PATH and OPENCLAW_WORKSPACE_DIR unchanged)",
    );
  });

  it.each([undefined, "work"])(
    "keeps inherited state when the explicit profile is %s",
    (explicit) => {
      vi.stubEnv("OPENCLAW_PROFILE", "work");
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "private state"));
      expect(doctorHint(explicit)).toBe(
        explicit
          ? "openclaw --profile work doctor --fix (only in the same shell and directory with OPENCLAW_STATE_DIR and HOME unchanged)"
          : "openclaw doctor --fix (only in the same shell and directory with OPENCLAW_PROFILE=work and OPENCLAW_STATE_DIR and HOME unchanged)",
      );
    },
  );

  it("omits inherited selectors replaced by the requested profile", () => {
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    const work = path.join(root, "home", ".openclaw-work");
    vi.stubEnv("OPENCLAW_STATE_DIR", work);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(work, "openclaw.json"));
    expect(doctorHint("default")).toBe(
      "openclaw --profile default doctor --fix (only in the same shell and directory with HOME unchanged)",
    );
  });

  it("keeps the explicit dev port when dotenv redirects a home-relative state directory", () => {
    vi.stubEnv("OPENCLAW_PROFILE", "dev");
    vi.stubEnv("OPENCLAW_STATE_DIR", "~/dev-state");
    vi.stubEnv("OPENCLAW_HOME", undefined);
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", undefined);
    const alternate = path.join(root, "alternate");
    writeHomeFile("dev-state/.env", `OPENCLAW_HOME=${alternate}\n`);

    expect(doctorHint("dev")).toBe(
      "openclaw --profile dev doctor --fix (only in the same shell and directory with OPENCLAW_STATE_DIR and HOME unchanged)",
    );
    expect(resolveStateDir()).toBe(path.join(alternate, "dev-state"));
    expect(resolveGatewayPort({ gateway: { port: 19901 } })).toBe(19001);
  });

  it("keeps a blank dev port that blocks the profile's .env override", () => {
    vi.stubEnv("OPENCLAW_PROFILE", "dev");
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", "");
    writeHomeFile(".openclaw-dev/.env", "OPENCLAW_GATEWAY_PORT=19902\n");
    expect(doctorHint()).toContain(
      "OPENCLAW_PROFILE=dev and HOME and OPENCLAW_GATEWAY_PORT unchanged",
    );
    const config = { gateway: { port: 19901 } };
    expect(resolveGatewayPort(config, process.env)).toBe(19901);
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", undefined);
    loadCliDotEnv();
    expect(resolveGatewayPort(config, process.env)).toBe(19902);
  });

  it.each([
    ["work", "OPENCLAW_STATE_DIR", "custom-state"],
    ["work", "OPENCLAW_CONFIG_PATH", "custom.json"],
    ["dev", "OPENCLAW_GATEWAY_PORT", "19901"],
  ])("preserves the %s target when its .env supplies %s", (profile, key, value) => {
    vi.stubEnv("OPENCLAW_PROFILE", profile);
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", undefined);
    writeHomeFile(`.openclaw-${profile}/.env`, `${key}=${value}\n`);
    expect(doctorHint()).toBe(
      `openclaw doctor --fix (only in the same shell and directory with OPENCLAW_PROFILE=${profile} and HOME unchanged)`,
    );
    expect(process.env[key]).toBe(value);

    const overrides = key === "OPENCLAW_STATE_DIR" ? `${key} and HOME` : `HOME and ${key}`;
    expect(doctorHint()).toBe(
      `openclaw doctor --fix (only in the same shell and directory with OPENCLAW_PROFILE=${profile} and ${overrides} unchanged)`,
    );
    vi.stubEnv(key, undefined);
    expect(doctorHint(profile)).toBe(
      `openclaw --profile ${profile} doctor --fix (only in the same shell and directory with HOME unchanged)`,
    );
    expect(process.env[key]).not.toBe(value);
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
