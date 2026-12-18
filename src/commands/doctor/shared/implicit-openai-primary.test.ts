import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { resolveAgentDir } from "../../../agents/agent-scope.js";
import { upsertAuthProfileAsync } from "../../../agents/auth-profiles/profiles.js";
import * as authStoreRuntime from "../../../agents/auth-profiles/store-runtime.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { LEGACY_IMPLICIT_PRIMARY_MODEL_REF } from "../../../config/utility-model-separation-migration.js";
import { SqliteSnapshotCleanupError } from "../../../infra/sqlite-lifecycle-errors.js";
import { preserveImplicitOpenAIPrimary } from "./implicit-openai-primary.js";

type ProviderRow = NonNullable<NonNullable<OpenClawConfig["models"]>["providers"]>[string];

function row(...ids: string[]): ProviderRow {
  return {
    baseUrl: "http://127.0.0.1:9/v1",
    models: ids.map((id) => ({
      id,
      name: id,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 4_096,
    })),
  };
}

const LEGACY_META = { lastTouchedVersion: "2026.11.6" };
const OPENAI_KEY = { OPENAI_API_KEY: "sk-test" };

describe("preserveImplicitOpenAIPrimary", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  afterEach(() => vi.unstubAllEnvs());

  function run(cfg: OpenClawConfig, credentials: Record<string, string> = {}) {
    const env = { OPENCLAW_STATE_DIR: tempDirs.make("openclaw-implicit-primary-"), ...credentials };
    return preserveImplicitOpenAIPrimary(cfg, { env });
  }

  it.each<[string, OpenClawConfig, string]>([
    [
      "the OpenAI default with OpenAI credentials",
      { meta: LEGACY_META, agents: { defaults: { model: { fallbacks: ["other/backup"] } } } },
      "openai/gpt-6-astra",
    ],
    [
      "the OpenAI default OpenAI listed ahead of an earlier provider row",
      {
        meta: LEGACY_META,
        models: { providers: { local: row("small"), openai: row("gpt-6-astra") } },
      },
      "openai/gpt-6-astra",
    ],
    [
      "the OpenAI default when the only row is the separated utility model",
      {
        meta: { ...LEGACY_META, migrations: { utilityModelSeparation: true } },
        agents: { defaults: { utilityModel: "local/small" } },
        models: { providers: { local: row("small") } },
      },
      "openai/gpt-6-astra",
    ],
  ])("writes the model earlier releases ran: %s", async (_name, cfg, primary) => {
    const result = await run(cfg, OPENAI_KEY);
    expect(result.config.agents?.defaults?.model).toMatchObject({ primary });
    expect(result.changes).toHaveLength(1);
  });

  it.each([false, true])(
    "reads auth until the shared legacy default is established (later credentials: %s)",
    async (qualified) => {
      const stateDir = tempDirs.make("openclaw-implicit-primary-agents-");
      vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
      const cfg: OpenClawConfig = {
        meta: LEGACY_META,
        agents: { entries: { a: {}, b: {}, c: {} } },
      };
      const env = { OPENCLAW_STATE_DIR: stateDir };
      if (qualified) {
        await upsertAuthProfileAsync({
          profileId: "openai:b",
          credential: { type: "api_key", provider: "openai", key: "sk-test" },
          agentDir: resolveAgentDir(cfg, "b", env),
        });
      }
      using reads = vi.spyOn(authStoreRuntime, "loadAuthProfileStoreForSecretsRuntimeAsync");
      const result = await preserveImplicitOpenAIPrimary(cfg, { env });
      if (qualified) {
        expect(result.config.agents?.defaults?.model).toMatchObject({
          primary: LEGACY_IMPLICIT_PRIMARY_MODEL_REF,
        });
        expect(result.changes).toHaveLength(1);
      } else {
        expect(result.config).toBe(cfg);
        expect(result.changes).toEqual([]);
      }
      expect(reads.mock.calls.map(([agentDir]) => agentDir)).toEqual(
        (qualified ? ["a", "b"] : ["a", "b", "c"]).map((id) => resolveAgentDir(cfg, id, env)),
      );
    },
  );

  it.each([false, true])("keeps cleanup failures visible (cleanup: %s)", async (cleanup) => {
    const failure = cleanup
      ? new AggregateError(
          [new SqliteSnapshotCleanupError("snapshot cleanup refused")],
          "inspection failed",
        )
      : new Error("auth unavailable");
    using reads = vi
      .spyOn(authStoreRuntime, "loadAuthProfileStoreForSecretsRuntimeAsync")
      .mockRejectedValue(failure);
    const cfg: OpenClawConfig = { meta: LEGACY_META };
    const result = run(cfg);
    if (cleanup) {
      await expect(result).rejects.toBe(failure);
    } else {
      expect(await result).toEqual({ config: cfg, changes: [] });
    }
    expect(reads).toHaveBeenCalledOnce();
  });

  it("preserves every qualifying agent when legacy defaults differ", async () => {
    const result = await run(
      {
        meta: { ...LEGACY_META, migrations: { utilityModelSeparation: true } },
        models: { providers: { local: row("small") } },
        agents: {
          entries: {
            a: { utilityModel: "local/small" },
            b: {},
            c: { utilityModel: "local/small" },
          },
        },
      },
      OPENAI_KEY,
    );
    expect(result.config.agents?.defaults?.model).toBeUndefined();
    expect(result.config.agents?.entries).toEqual({
      a: { utilityModel: "local/small", model: { primary: LEGACY_IMPLICIT_PRIMARY_MODEL_REF } },
      b: {},
      c: { utilityModel: "local/small", model: { primary: LEGACY_IMPLICIT_PRIMARY_MODEL_REF } },
    });
    expect(result.changes).toHaveLength(2);
  });

  it.each<[string, OpenClawConfig, Record<string, string>]>([
    ["no OpenAI credentials", { meta: LEGACY_META }, {}],
    [
      "a config written by a newer release",
      { meta: { lastTouchedVersion: "2026.11.7" } },
      OPENAI_KEY,
    ],
    [
      "a configured primary",
      {
        meta: LEGACY_META,
        agents: { defaults: { model: { primary: "anthropic/claude-opus-5-5" } } },
      },
      OPENAI_KEY,
    ],
    [
      "a provider row runtime still selects",
      { meta: LEGACY_META, models: { providers: { local: row("local") } } },
      OPENAI_KEY,
    ],
  ])("leaves config unchanged with %s", async (_name, cfg, credentials) => {
    const result = await run(cfg, credentials);
    expect(result.config).toBe(cfg);
    expect(result.changes).toEqual([]);
  });
});
