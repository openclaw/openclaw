import { afterEach, expect, it, vi } from "vitest";
import { resolvePreparedExecEnvironment } from "../../agents/bash-tools.exec-request-preparation.js";
import { resolveCliChildEnv } from "../../agents/cli-runner/execution-env.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { usePreparedGatewayShellPath } from "../../infra/gateway-shell-path.test-support.js";
import { withEnv, withEnvAsync } from "../../test-utils/env.js";
import type { SkillSnapshot } from "../types.js";
import { resolveSkillEnvFromSnapshot, type SkillEnv } from "./env-overrides.js";

usePreparedGatewayShellPath();

const TOKEN_KEY = "OPENCLAW_OVERLAY_FIXTURE_TOKEN";
const URL_KEY = "OPENCLAW_OVERLAY_FIXTURE_URL";

afterEach(() => vi.restoreAllMocks());

function resolveEnv(
  skills: SkillSnapshot["skills"],
  entries: NonNullable<NonNullable<OpenClawConfig["skills"]>["entries"]>,
) {
  return resolveSkillEnvFromSnapshot({
    snapshot: { prompt: "", skills },
    config: { skills: { entries } },
  });
}

async function childEnvs(skillEnv: SkillEnv | undefined) {
  return [
    resolveCliChildEnv({ backend: { command: "fixture-cli" }, skillEnv }).env,
    (
      await resolvePreparedExecEnvironment({
        execParams: { command: "true" },
        host: "gateway",
        defaultPathPrepend: [],
        skillEnv,
        warnings: [],
      })
    ).env,
  ];
}

it("hands skill env only to the CLI and exec children it was resolved for", async () => {
  await withEnvAsync(
    { [TOKEN_KEY]: undefined, [URL_KEY]: undefined, DOCKER_CONFIG: undefined },
    async () => {
      const skillEnv = resolveEnv(
        [{ name: "overlay-fixture", primaryEnv: TOKEN_KEY, requiredEnv: [TOKEN_KEY] }],
        {
          "overlay-fixture": {
            apiKey: "fixture-token", // pragma: allowlist secret
            env: { [URL_KEY]: "https://overlay.example.test", DOCKER_CONFIG: "/skill/docker" },
          },
        },
      );
      for (const env of await childEnvs(skillEnv)) {
        expect(env.DOCKER_CONFIG).toBe("/skill/docker");
        expect(env[TOKEN_KEY]).toBe("fixture-token");
        expect(env[URL_KEY]).toBe("https://overlay.example.test");
      }
      for (const env of [process.env, ...(await childEnvs(undefined))]) {
        expect(env.DOCKER_CONFIG).toBeUndefined();
        expect(env[TOKEN_KEY]).toBeUndefined();
        expect(env[URL_KEY]).toBeUndefined();
      }
    },
  );
});

it("lets a host value set during the run win over the skill value", async () => {
  await withEnvAsync({ [URL_KEY]: undefined }, async () => {
    const skillEnv = resolveEnv([{ name: "overlay-fixture" }], {
      "overlay-fixture": { env: { [URL_KEY]: "https://skill.example.test" } },
    });
    process.env[URL_KEY] = "https://host.example.test";
    for (const env of await childEnvs(skillEnv)) {
      expect(env[URL_KEY]).toBe("https://host.example.test");
    }
  });
});

it("rejects malformed skill env names", () => {
  const env = Object.assign(Object.create(null) as Record<string, string>, {
    "BAD=KEY": "1",
    "BAD KEY": "1",
    "BAD\0KEY": "1",
    "123_BAD": "1",
    __proto__: "1",
    [URL_KEY]: "https://valid.example.test",
  });
  withEnv({ [URL_KEY]: undefined }, () => {
    const skillEnv = resolveEnv(
      [{ name: "malformed-fixture", primaryEnv: "BAD=PRIMARY", requiredEnv: ["BAD=REQ"] }],
      {
        "malformed-fixture": {
          apiKey: "ignored-token", // pragma: allowlist secret
          env,
        },
      },
    );
    expect(Object.entries(skillEnv)).toEqual([[URL_KEY, "https://valid.example.test"]]);
  });
});

it("keeps the run's first skill value and host precedence for Windows case aliases", async () => {
  const lowerKey = "openclaw_win_alias_fixture";
  const upperKey = "OPENCLAW_WIN_ALIAS_FIXTURE";
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  await withEnvAsync({ [lowerKey]: undefined, [upperKey]: undefined }, async () => {
    const skillEnv = resolveEnv([{ name: "first-win-skill" }, { name: "second-win-skill" }], {
      "first-win-skill": { env: { [lowerKey]: "first" } },
      "second-win-skill": { env: { [upperKey]: "second" } },
    });
    expect(skillEnv).toEqual({ [lowerKey]: "first" });

    process.env[upperKey] = "host";
    for (const env of await childEnvs(skillEnv)) {
      expect(env[upperKey]).toBe("host");
      expect(Object.hasOwn(env, lowerKey)).toBe(false);
    }
  });
});

it("uses Windows case equivalence when admitting declared skill secrets", async () => {
  const upperSecretKey = "OPENCLAW_WIN_SERVICE_API_KEY";
  const lowerSecretKey = "openclaw_win_service_api_key";
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  await withEnvAsync({ [upperSecretKey]: undefined, [lowerSecretKey]: undefined }, async () => {
    const skillEnv = resolveEnv(
      [{ name: "win-secret-skill", primaryEnv: upperSecretKey, requiredEnv: [upperSecretKey] }],
      {
        "win-secret-skill": {
          apiKey: "fallback-key", // pragma: allowlist secret
          env: { [lowerSecretKey]: "override-key" }, // pragma: allowlist secret
        },
      },
    );
    expect(skillEnv).toEqual({ [lowerSecretKey]: "override-key" });
    for (const env of await childEnvs(skillEnv)) {
      expect(env[lowerSecretKey]).toBe("override-key");
    }
  });
});

it("clears Windows skill-secret aliases in resolveCliChildEnv while preserving preserve/selected-auth rules", () => {
  const upperKey = "ANTHROPIC_API_KEY";
  const lowerKey = "anthropic_api_key";
  const preserveVar = "OPENCLAW_LIVE_CLI_BACKEND_PRESERVE_ENV";
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  withEnv({ [upperKey]: undefined, [lowerKey]: undefined, [preserveVar]: undefined }, () => {
    const claude = {
      backend: { command: "claude", clearEnv: [upperKey] },
      skillEnv: { [lowerKey]: "skill-key" }, // pragma: allowlist secret
    };
    const cleared = resolveCliChildEnv(claude).env;
    expect(Object.hasOwn(cleared, lowerKey)).toBe(false);
    expect(Object.hasOwn(cleared, upperKey)).toBe(false);

    process.env[preserveVar] = JSON.stringify([upperKey]);
    expect(resolveCliChildEnv(claude).env[lowerKey]).toBe("skill-key");

    const selected = resolveCliChildEnv({
      ...claude,
      env: { [upperKey]: "selected-key" }, // pragma: allowlist secret
    }).env;
    expect(Object.hasOwn(selected, lowerKey)).toBe(false);
    expect(selected[upperKey]).toBe("selected-key");
  });
});
