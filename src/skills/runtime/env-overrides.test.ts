import { expect, it } from "vitest";
import { resolvePreparedExecEnvironment } from "../../agents/bash-tools.exec-request-preparation.js";
import { resolveCliChildEnv } from "../../agents/cli-runner/execution-env.js";
import { withEnv } from "../../test-utils/env.js";
import { applySkillEnvOverridesFromSnapshot, getActiveSkillEnvOverlay } from "./env-overrides.js";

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

it("rejects malformed skill env names before publishing the overlay", () => {
  const malformedEnv = Object.assign(Object.create(null) as Record<string, string>, {
    "BAD=KEY": "1",
    "BAD KEY": "1",
    "BAD\0KEY": "1",
    "123_BAD": "1",
    __proto__: "1",
    [URL_KEY]: "https://valid.example.test",
  });
  withEnv({ [URL_KEY]: undefined }, () => {
    const restore = applySkillEnvOverridesFromSnapshot({
      snapshot: {
        prompt: "",
        skills: [
          { name: "malformed-fixture", primaryEnv: "BAD=PRIMARY", requiredEnv: ["BAD=REQ"] },
        ],
      },
      config: {
        skills: {
          entries: {
            "malformed-fixture": {
              apiKey: "ignored-token", // pragma: allowlist secret
              env: malformedEnv,
            },
          },
        },
      },
    });
    try {
      const overlay = getActiveSkillEnvOverlay();
      expect(overlay[URL_KEY]).toBe("https://valid.example.test");
      expect(Object.keys(overlay)).toEqual([URL_KEY]);
      for (const env of childEnvs()) {
        expect(env[URL_KEY]).toBe("https://valid.example.test");
        expect(Object.hasOwn(env, "BAD=KEY")).toBe(false);
        expect(Object.hasOwn(env, "BAD KEY")).toBe(false);
        expect(Object.hasOwn(env, "BAD\0KEY")).toBe(false);
        expect(Object.hasOwn(env, "123_BAD")).toBe(false);
        expect(Object.hasOwn(env, "BAD=PRIMARY")).toBe(false);
      }
    } finally {
      restore();
    }
  });
});

it("preserves the first acquired skill value and host precedence for Windows case aliases", () => {
  const lowerKey = "openclaw_win_alias_fixture";
  const upperKey = "OPENCLAW_WIN_ALIAS_FIXTURE";
  const originalDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  try {
    withEnv({ [lowerKey]: undefined, [upperKey]: undefined }, () => {
      const restoreFirst = applySkillEnvOverridesFromSnapshot({
        snapshot: { prompt: "", skills: [{ name: "first-win-skill" }] },
        config: {
          skills: {
            entries: { "first-win-skill": { env: { [lowerKey]: "first" } } },
          },
        },
      });
      const restoreSecond = applySkillEnvOverridesFromSnapshot({
        snapshot: { prompt: "", skills: [{ name: "second-win-skill" }] },
        config: {
          skills: {
            entries: { "second-win-skill": { env: { [upperKey]: "second" } } },
          },
        },
      });
      let releasedFirst = false;
      try {
        expect(getActiveSkillEnvOverlay()).toEqual({ [lowerKey]: "first" });
        for (const env of childEnvs()) {
          expect(env[lowerKey]).toBe("first");
          expect(Object.hasOwn(env, upperKey)).toBe(false);
        }

        restoreFirst();
        releasedFirst = true;
        expect(getActiveSkillEnvOverlay()).toEqual({ [lowerKey]: "first" });

        process.env[upperKey] = "host";
        for (const env of childEnvs()) {
          expect(env[upperKey]).toBe("host");
          expect(Object.hasOwn(env, lowerKey)).toBe(false);
        }
      } finally {
        if (!releasedFirst) {
          restoreFirst();
        }
        restoreSecond();
      }
      expect(Object.keys(getActiveSkillEnvOverlay())).not.toContain(lowerKey);
      expect(Object.keys(getActiveSkillEnvOverlay())).not.toContain(upperKey);
    });
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(process, "platform", originalDescriptor);
    }
  }
});

it("uses Windows case equivalence when admitting declared skill secrets", () => {
  const upperSecretKey = "OPENCLAW_WIN_SERVICE_API_KEY";
  const lowerSecretKey = "openclaw_win_service_api_key";
  const originalDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  try {
    withEnv({ [upperSecretKey]: undefined, [lowerSecretKey]: undefined }, () => {
      const restore = applySkillEnvOverridesFromSnapshot({
        snapshot: {
          prompt: "",
          skills: [
            {
              name: "win-secret-skill",
              primaryEnv: upperSecretKey,
              requiredEnv: [upperSecretKey],
            },
          ],
        },
        config: {
          skills: {
            entries: {
              "win-secret-skill": {
                apiKey: "fallback-key", // pragma: allowlist secret
                env: { [lowerSecretKey]: "override-key" }, // pragma: allowlist secret
              },
            },
          },
        },
      });
      try {
        expect(getActiveSkillEnvOverlay()).toEqual({ [lowerSecretKey]: "override-key" });
        for (const env of childEnvs()) {
          expect(env[lowerSecretKey]).toBe("override-key");
        }
      } finally {
        restore();
      }
    });
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(process, "platform", originalDescriptor);
    }
  }
});

it("clears Windows skill-secret aliases in resolveCliChildEnv while preserving preserve/selected-auth rules", () => {
  const upperKey = "ANTHROPIC_API_KEY";
  const lowerKey = "anthropic_api_key";
  const preserveVar = "OPENCLAW_LIVE_CLI_BACKEND_PRESERVE_ENV";
  const originalDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  try {
    withEnv({ [upperKey]: undefined, [lowerKey]: undefined, [preserveVar]: undefined }, () => {
      const restore = applySkillEnvOverridesFromSnapshot({
        snapshot: {
          prompt: "",
          skills: [{ name: "claude-skill", primaryEnv: upperKey, requiredEnv: [upperKey] }],
        },
        config: {
          skills: {
            entries: {
              "claude-skill": {
                apiKey: "fallback-key", // pragma: allowlist secret
                env: { [lowerKey]: "skill-key" }, // pragma: allowlist secret
              },
            },
          },
        },
      });
      try {
        const cleared = resolveCliChildEnv({
          backend: { command: "claude", clearEnv: [upperKey] },
        }).env;
        expect(Object.hasOwn(cleared, lowerKey)).toBe(false);
        expect(Object.hasOwn(cleared, upperKey)).toBe(false);

        process.env[preserveVar] = JSON.stringify([upperKey]);
        const preserved = resolveCliChildEnv({
          backend: { command: "claude", clearEnv: [upperKey] },
        }).env;
        expect(preserved[lowerKey]).toBe("skill-key");

        const selected = resolveCliChildEnv({
          backend: { command: "claude", clearEnv: [upperKey] },
          env: { [upperKey]: "selected-key" }, // pragma: allowlist secret
        }).env;
        expect(Object.hasOwn(selected, lowerKey)).toBe(false);
        expect(selected[upperKey]).toBe("selected-key");
      } finally {
        restore();
      }
    });
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(process, "platform", originalDescriptor);
    }
  }
});
