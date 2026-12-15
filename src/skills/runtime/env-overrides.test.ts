import { expect, it } from "vitest";
import { resolvePreparedExecEnvironment } from "../../agents/bash-tools.exec-request-preparation.js";
import { resolveCliChildEnv } from "../../agents/cli-runner/execution-env.js";
import { withEnv } from "../../test-utils/env.js";
import { applySkillEnvOverridesFromSnapshot } from "./env-overrides.js";

const TOKEN_KEY = "OPENCLAW_OVERLAY_FIXTURE_TOKEN";
const URL_KEY = "OPENCLAW_OVERLAY_FIXTURE_URL";

function childEnvs() {
  return [
    resolveCliChildEnv({ backend: { command: "fixture-cli" } }).env,
    resolvePreparedExecEnvironment({
      execParams: { command: "true" },
      host: "gateway",
      defaultPathPrepend: [],
      warnings: [],
    }).env,
  ];
}

it("keeps skill env out of process.env and hands it to CLI and exec children until restore", () => {
  withEnv({ [TOKEN_KEY]: undefined, [URL_KEY]: undefined }, () => {
    const restore = applySkillEnvOverridesFromSnapshot({
      snapshot: {
        prompt: "",
        skills: [{ name: "overlay-fixture", primaryEnv: TOKEN_KEY, requiredEnv: [TOKEN_KEY] }],
      },
      config: {
        skills: {
          entries: {
            "overlay-fixture": {
              apiKey: "fixture-token", // pragma: allowlist secret
              env: { [URL_KEY]: "https://overlay.example.test" },
            },
          },
        },
      },
    });
    try {
      expect(process.env[TOKEN_KEY]).toBeUndefined();
      expect(process.env[URL_KEY]).toBeUndefined();
      for (const env of childEnvs()) {
        expect(env[TOKEN_KEY]).toBe("fixture-token");
        expect(env[URL_KEY]).toBe("https://overlay.example.test");
      }
    } finally {
      restore();
    }
    for (const env of childEnvs()) {
      expect(env[TOKEN_KEY]).toBeUndefined();
      expect(env[URL_KEY]).toBeUndefined();
    }
  });
});

it("lets a host value set during the run win over the active skill value", () => {
  withEnv({ [TOKEN_KEY]: undefined, [URL_KEY]: undefined }, () => {
    const restore = applySkillEnvOverridesFromSnapshot({
      snapshot: { prompt: "", skills: [{ name: "overlay-fixture" }] },
      config: {
        skills: {
          entries: { "overlay-fixture": { env: { [URL_KEY]: "https://skill.example.test" } } },
        },
      },
    });
    try {
      process.env[URL_KEY] = "https://host.example.test";
      for (const env of childEnvs()) {
        expect(env[URL_KEY]).toBe("https://host.example.test");
      }
    } finally {
      restore();
    }
    expect(process.env[URL_KEY]).toBe("https://host.example.test");
  });
});
