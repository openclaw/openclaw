import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import type { OpenClawConfig } from "../src/config/config.js";
import { extractSqliteTableSchema } from "../src/infra/sqlite-schema-sql.js";
import { readRemoteModelCatalog } from "../src/model-catalog/remote-store.test-support.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "../src/state/openclaw-state-schema.js";
import { createNodeEvalArgs } from "../src/test-utils/node-process.js";
import {
  withCliHome,
  expectCliError,
  expectFailure,
  writeJson,
  runIsolatedCli,
  cliCase,
  preloadArgs,
} from "./cli-json-stdout-contract.test-support.js";
import { runBuiltCli } from "./cli-json-stdout.test-support.js";
import { runNodeScript } from "./helpers/run-node-script.js";

it("preserves saved credentials when an explicit model agent is rejected", async () => {
  await withCliHome(async (home) => {
    const stateDir = path.join(home, ".openclaw");
    const configPath = path.join(home, "openclaw.json");
    const workspace = path.join(home, "workspace");
    const profileId = "openai:manual";
    const fakeKey = `sk-${"synthetic".repeat(4)}`;
    const config: OpenClawConfig = {
      gateway: { mode: "local" },
      plugins: { enabled: false },
      agents: {
        ownership: "explicit",
        entries: { main: { workspace } },
      },
    };
    await fs.mkdir(workspace, { recursive: true });
    await writeJson(configPath, config, true);
    const env = {
      OPENCLAW_CONFIG_PATH: configPath,
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_TEST_FAST: undefined,
      OPENCLAW_NO_RESPAWN: "1",
      CI: "1",
      NO_COLOR: "1",
    };
    const execArgv = preloadArgs([
      'import net from "node:net";',
      'net.Socket.prototype.connect = function () { throw new Error("AUTOQA_NETWORK_FORBIDDEN"); };',
      'globalThis.fetch = async () => { throw new Error("AUTOQA_NETWORK_FORBIDDEN"); };',
    ]);
    const run = (args: string[], status = 0, input?: string) => {
      const result = runBuiltCli(home, args, env, {
        inheritEnvironment: false,
        execArgv,
        input,
      });
      expect(result.error).toBeUndefined();
      expect(result.signal).toBeNull();
      expect(!result.stdout.includes(fakeKey) && !result.stderr.includes(fakeKey)).toBe(true);
      expect(result.status, result.stderr.replaceAll(fakeKey, "<synthetic-key>")).toBe(status);
      return result;
    };
    run(
      [
        "models",
        "auth",
        "paste-api-key",
        "--provider",
        "openai",
        "--profile-id",
        profileId,
        "--agent",
        "main",
      ],
      0,
      `${fakeKey}\n`,
    );

    // CLI writes happen in separate processes; each observation needs fresh auth-store caches.
    const snapshotSource = `
      import { createHash } from "node:crypto";
      import fs from "node:fs";
      import path from "node:path";
      import { ensureAuthProfileStoreAsync } from "openclaw/plugin-sdk/provider-auth";
      const config = JSON.parse(fs.readFileSync(process.env.OPENCLAW_CONFIG_PATH, "utf8"));
      const agentDir = path.join(process.env.OPENCLAW_STATE_DIR, "agents", "main", "agent");
      const store = await ensureAuthProfileStoreAsync(agentDir, {
        config,
        readOnly: true,
        syncExternalCli: false,
        allowKeychainPrompt: false,
        externalCliProviderIds: [],
        externalCliProfileIds: [],
      });
      const profile = store.profiles["openai:manual"];
      process.stdout.write(JSON.stringify({
        present: Boolean(profile),
        keyMatches: profile?.type === "api_key" && profile.key === "sk-" + "synthetic".repeat(4),
        digest: profile ? createHash("sha256").update(JSON.stringify(profile)).digest("hex") : null,
      }));
    `;
    const snapshot = async () => {
      const result = await runNodeScript(
        createNodeEvalArgs(snapshotSource, { execArgv }),
        { PATH: process.env.PATH, HOME: home, USERPROFILE: home, ...env },
        60_000,
        {
          cwd: process.cwd(),
          maxBuffer: 10 * 1024 * 1024,
          requireProcessTreeExit: process.platform !== "win32",
        },
      );
      expect(result.error).toBeUndefined();
      expect(!result.stdout.includes(fakeKey) && !result.stderr.includes(fakeKey)).toBe(true);
      expect(result.status, result.stderr.replaceAll(fakeKey, "<synthetic-key>")).toBe(0);
      return JSON.parse(result.stdout) as {
        present: boolean;
        keyMatches: boolean;
        digest: string | null;
      };
    };
    const before = await snapshot();
    expect(before.present && before.keyMatches).toBe(true);
    const beforeConfig = await fs.readFile(configPath);
    const expectPreserved = async () => {
      expect((await fs.readFile(configPath)).equals(beforeConfig)).toBe(true);
      expect(await snapshot()).toEqual(before);
    };

    for (const agent of ["客服", "---", "🚀", "", "   "]) {
      const result = run(["models", "auth", "logout", profileId, "--agent", agent, "--yes"], 1);
      const message = agent.trim()
        ? `Unknown agent id "${agent}". Use "openclaw agents list" to see configured agents.`
        : "--agent must not be blank";
      expect(result.stderr.trim()).toBe(message);
      await expectPreserved();
    }
    for (const [agent, displayed] of [
      ["客服", "客服"],
      ["\u001b[31mghost\u001b[0m\r\n\t\u202e客服\u202c", "ghost\\r\\n\\t客服"],
    ] as const) {
      const result = run(["models", "status", "--agent", agent], 1);
      expect(result.stdout).toBe("");
      expect(result.stderr.trim().split("\n")).toEqual([
        `Unknown agent id "${displayed}". Use "openclaw agents list" to see configured agents.`,
      ]);
      await expectPreserved();
    }

    const listed = run(["models", "auth", "list", "--agent", "MAIN", "--json"]);
    expect(JSON.parse(listed.stdout)).toMatchObject({
      agentId: "main",
      profiles: expect.arrayContaining([expect.objectContaining({ id: profileId })]),
    });
    run(["models", "auth", "logout", profileId, "--agent", "MAIN", "--yes"]);
    expect((await snapshot()).present).toBe(false);
  });
});

async function seedPendingStateMigration(stateDir: string) {
  const databasePath = path.join(stateDir, "state", "openclaw.sqlite");
  await fs.mkdir(path.dirname(databasePath), { recursive: true });
  const database = new DatabaseSync(databasePath);
  try {
    database.exec(extractSqliteTableSchema(OPENCLAW_STATE_SCHEMA_SQL, "schema_meta"));
  } finally {
    database.close();
  }
}

it.each([
  { group: "aliases", payload: { aliases: { reader: "fixture/primary" } } },
  { group: "fallbacks", payload: { fallbacks: ["fixture/backup"] } },
  { group: "image-fallbacks", payload: { fallbacks: ["fixture/image-backup"] } },
])("lists $group with an unresolved provider credential", async ({ group, payload }) => {
  await withCliHome(async (home) => {
    const configPath = path.join(home, "openclaw.json");
    await writeJson(configPath, {
      gateway: { mode: "local" },
      plugins: { enabled: false },
      agents: {
        entries: { main: {} },
        defaults: {
          model: { primary: "fixture/primary", fallbacks: ["fixture/backup"] },
          imageModel: { fallbacks: ["fixture/image-backup"] },
          models: { "fixture/primary": { alias: "reader" } },
          modelPolicy: { allow: [] },
        },
      },
      models: {
        providers: {
          fixture: {
            baseUrl: "http://127.0.0.1:9914/v1",
            api: "openai-completions",
            apiKey: { source: "env", provider: "default", id: "OPENCLAW_FIXTURE_ABSENT_API_KEY" },
            models: [],
          },
        },
      },
    });
    const result = runIsolatedCli(home, ["models", group, "list", "--json"], {
      inheritEnvironment: false,
      env: { OPENCLAW_CONFIG_PATH: configPath, OPENCLAW_NO_RESPAWN: "1", NO_COLOR: "1" },
      source: [
        'import net from "node:net";',
        'net.Socket.prototype.connect = function () { throw new Error("AUTOQA_NETWORK_FORBIDDEN"); };',
        'globalThis.fetch = async () => { throw new Error("AUTOQA_NETWORK_FORBIDDEN"); };',
      ],
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual(payload);
  });
});

it.each([
  ["models status", "[openclaw] Reason: ", ", and the request to the Gateway failed."],
  ["models", "[openclaw] Reason: ", ", and the request to the Gateway failed."],
  ["models status --json", "[openclaw] Reason: ", ", and the request to the Gateway failed."],
  [
    "infer model run --local --model fixture/test --prompt hi",
    "",
    ". Make the environment variable,",
  ],
  [
    "infer model run --local --model fixture/test --prompt hi --json",
    "",
    ". Make the environment variable,",
  ],
])("names an unresolved provider key on stderr for %s", async (command, prefix, next) => {
  const args = command.split(" ");
  await withCliHome(async (home) => {
    const configPath = path.join(home, "openclaw.json");
    await writeJson(configPath, {
      gateway: { mode: "local" },
      plugins: { enabled: false },
      models: {
        providers: {
          fixture: {
            baseUrl: "http://127.0.0.1:9914/v1",
            api: "openai-completions",
            apiKey: "${OPENCLAW_FIXTURE_ABSENT_API_KEY}",
            models: [{ id: "test", name: "Test" }],
          },
        },
      },
    });
    const result = runIsolatedCli(home, args, {
      inheritEnvironment: false,
      // A Gateway on the default port must not answer or supply the key.
      source: [
        'import net from "node:net";',
        'net.Socket.prototype.connect = function () { throw new Error("AUTOQA_NETWORK_FORBIDDEN"); };',
        'globalThis.fetch = async () => { throw new Error("AUTOQA_NETWORK_FORBIDDEN"); };',
      ],
      env: { OPENCLAW_CONFIG_PATH: configPath, OPENCLAW_NO_RESPAWN: "1", NO_COLOR: "1" },
    });

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(
      `${prefix}Couldn't resolve models.providers.fixture.apiKey${next}`,
    );
    if (args.includes("--json")) {
      expectCliError(
        result.stdout,
        expect.stringMatching(
          /models\.providers\.fixture\.apiKey is unresolved|failed to resolve command secrets locally/,
        ),
      );
    } else {
      expect(result.stdout).toBe("");
    }
  });
});

it.each([
  cliCase("models refresh --json", {}),
  cliCase("models --json refresh", {}),
  cliCase("models refresh", { human: true }),
  cliCase("models refresh --json", { commander: true }),
  cliCase("models refresh --json", { tty: true }),
])("renders model catalog refresh failures canonically for $name", async (testCase) => {
  await withCliHome(async (tempHome) => {
    const result = runIsolatedCli(tempHome, testCase.args, {
      ...testCase,
      source: [
        'import net from "node:net";',
        'net.Socket.prototype.connect = function () { throw new Error("AUTOQA_NETWORK_FORBIDDEN"); };',
        'globalThis.fetch = async () => { throw new Error("offline fixture"); };',
        "globalThis.fetch.mock = {};",
      ],
    });
    const message = "Remote catalog refresh failed: Error: offline fixture";

    expectFailure(result, message, { ...testCase, cleanHuman: true, once: true, network: true });
  });
});

it.each(["--plain", "--json"])(
  "keeps human auth-list output on stdout when provider value is %s",
  async (provider) => {
    await withCliHome(async (tempHome) => {
      const result = runIsolatedCli(tempHome, ["models", "auth", "list", "--provider", provider], {
        env: { CI: "1", NO_COLOR: "1" },
      });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("Agent: main\n");
      expect(result.stdout).toContain(`Provider: ${provider}\n`);
      expect(result.stdout).toContain("Profiles: (none)\n");
      expect(result.stderr).not.toContain("Agent: main");
      expect(result.stderr).not.toContain(`Provider: ${provider}`);
    });
  },
);

it("preserves model catalog refresh success payloads and persisted rows", async () => {
  await withCliHome(async (tempHome) => {
    const stateDir = path.join(tempHome, "isolated-state");
    const configPath = path.join(tempHome, "openclaw.json");
    const databasePath = path.join(stateDir, "state", "openclaw.sqlite");
    const generatedAt = Date.now() + 60_000;
    const bundle = {
      schemaVersion: 1,
      generatedAt,
      sourceCommit: "autoqa-model-catalog-fixture",
      providers: { openai: { models: [{ id: "gpt-5.6-luna" }] } },
    };
    const updatedBundle = { ...bundle, generatedAt: generatedAt + 1_000 };
    const preloadFor = (response: "initial" | "updated" | "unchanged" | "failure") => {
      const fixture = response === "initial" ? bundle : updatedBundle;
      const fetchResponse =
        response === "failure"
          ? 'throw new Error("offline fixture");'
          : response === "unchanged"
            ? "return new Response(null, { status: 304 });"
            : `return new Response(JSON.stringify(${JSON.stringify(fixture)}), { headers: { etag: '"fixture"' } });`;
      return Buffer.from(
        [
          'import net from "node:net";',
          'import module from "node:module";',
          'net.Socket.prototype.connect = function () { throw new Error("AUTOQA_NETWORK_FORBIDDEN"); };',
          "const createRequire = module.createRequire;",
          'module.createRequire = (...args) => new Proxy(createRequire(...args), { apply(target, receiver, request) { return String(request[0]).endsWith("/build-info.json") ? { builtAt: "2020-01-01T00:00:00.000Z" } : Reflect.apply(target, receiver, request); } });',
          "module.syncBuiltinESMExports();",
          `globalThis.fetch = async () => { ${fetchResponse} };`,
          "globalThis.fetch.mock = {};",
        ].join("\n"),
      ).toString("base64");
    };
    const runRefresh = (
      args: string[],
      response: "initial" | "updated" | "unchanged" | "failure",
    ) =>
      runBuiltCli(
        tempHome,
        ["models", ...args],
        {
          OPENCLAW_CONFIG_PATH: configPath,
          OPENCLAW_STATE_DIR: stateDir,
        },
        { execArgv: [`--import=data:text/javascript;base64,${preloadFor(response)}`] },
      );
    const readCatalogRow = () => readRemoteModelCatalog({ path: databasePath });

    await fs.writeFile(configPath, "{}\n", "utf8");
    await seedPendingStateMigration(stateDir);
    const human = runRefresh(["refresh"], "initial");
    expect(human.status, human.stderr).toBe(0);
    expect(human.stdout).toBe(
      `Remote catalog refresh: updated (1 providers, 1 models; generated ${new Date(bundle.generatedAt).toISOString()})\n`,
    );
    expect(human.stderr).toBe("");

    const refreshed = { generatedAt: updatedBundle.generatedAt, providers: 1, models: 1 };
    const updated = runRefresh(["refresh", "--json"], "updated");
    expect(updated.status, updated.stderr).toBe(0);
    expect(JSON.parse(updated.stdout)).toEqual({ status: "updated", ...refreshed });

    const unchanged = runRefresh(["--json", "refresh"], "unchanged");
    expect(unchanged.status, unchanged.stderr).toBe(0);
    expect(JSON.parse(unchanged.stdout)).toEqual({ status: "unchanged", ...refreshed });
    const persistedRow = readCatalogRow();
    expect(persistedRow).toMatchObject({
      generated_at: updatedBundle.generatedAt,
      bundle_json: JSON.stringify(updatedBundle),
    });

    const failure = runRefresh(["refresh", "--json"], "failure");
    expect(failure.status, failure.stderr).toBe(1);
    expectCliError(failure.stdout, "Remote catalog refresh failed: Error: offline fixture");
    expect(readCatalogRow()).toEqual(persistedRow);

    await writeJson(configPath, { models: { catalogRefresh: { enabled: false } } }, true);
    const disabled = runRefresh(["refresh", "--json"], "failure");
    expect(disabled.status, disabled.stderr).toBe(0);
    expect(JSON.parse(disabled.stdout)).toEqual({
      status: "disabled",
      providers: 0,
      models: 0,
    });
    expect(readCatalogRow()).toEqual(persistedRow);
  });
});
