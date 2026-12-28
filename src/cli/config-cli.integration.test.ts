import fs from "node:fs";
import path from "node:path";
import JSON5 from "json5";
import { describe, expect, it, vi } from "vitest";
import {
  createTestRuntime,
  useConfigCliIntegrationHarness,
} from "./config-cli.integration.test-harness.js";

const configRuntime = await import("../config/config.js");
const { REDACTED_SENTINEL } = await import("../config/redact-snapshot.js");
const runtimeSchema = await import("../config/runtime-schema.js");
const { runConfigGet, runConfigSet } = await import("./config-cli.js");
const { logs, errors, run, set, reject, withConfig } = useConfigCliIntegrationHarness();

const read = (file: string) => fs.readFileSync(file, "utf8");
const load = (file: string) => JSON5.parse(read(file));
const readJson = (file: string) => JSON.parse(read(file));
const includeConfig = (include: string) =>
  JSON.stringify({ gateway: { mode: "local" }, logging: { $include: include } }) + "\n";
const infoLogging = '{"level":"info"}\n';

function configWriter() {
  const output = createTestRuntime();
  type SetOptions = Parameters<typeof runConfigSet>[0];
  return {
    ...output,
    setJson: (
      field: string,
      value: string,
      cliOptions: SetOptions["cliOptions"] = {},
      beforePersistentApply?: SetOptions["beforePersistentApply"],
    ) =>
      runConfigSet({
        path: field,
        value,
        cliOptions: { ...cliOptions, strictJson: true },
        beforePersistentApply,
        runtime: output.runtime,
      }),
  };
}

function denyRename(target: string) {
  const rename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === target) {
      throw Object.assign(new Error("rename denied"), { code: "EPERM" });
    }
    return rename(from, to);
  });
}

async function get(field: string, json = false) {
  logs.length = 0;
  errors.length = 0;
  await run("get", field, ...(json ? ["--json"] : []));
}

async function getError(field: string, json: boolean): Promise<string> {
  await reject(get(field, json));
  if (!json) {
    expect(logs).toEqual([]);
    expect(errors).toHaveLength(1);
    return errors[0] ?? "";
  }
  expect(errors).toEqual([]);
  expect(logs).toHaveLength(1);
  const failure = JSON.parse(logs[0] ?? "");
  expect(failure).toEqual({
    ok: false,
    error: { type: "cli_error", message: expect.any(String) },
  });
  return failure.error.message;
}

describe("config cli integration", () => {
  it.each([
    { profile: undefined, variable: "OPENCLAW_PROFILE", cli: "openclaw --profile default" },
    { profile: "default", variable: "OPENCLAW_CONTAINER_HINT", cli: "openclaw --profile default" },
  ])(
    "ignores config-supplied $variable in validation advice",
    async ({ profile, variable, cli }) => {
      vi.stubEnv("OPENCLAW_PROFILE", profile);
      vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
      try {
        const env = { vars: { [variable]: "other" } };
        const mcp = { servers: { docs: { command: "echo", disabled: true } } };
        await withConfig(JSON.stringify({ env, mcp }), async ({ tempDir }) => {
          vi.stubEnv("OPENCLAW_STATE_DIR", tempDir);
          await reject(run("validate", "--json"));
          const failure = JSON.parse(logs[0] ?? "");
          expect(failure.issues[0].message).toContain(`"${cli} doctor --fix"`);
          expect(failure.repairHint).toContain(`${cli} doctor --fix`);
          await reject(run("validate"));
          expect(errors.join("\n")).toContain(`then rerun ${cli} config validate`);
        });
        await withConfig(
          JSON.stringify({ env, logging: { redactPatterns: ["["] } }),
          async ({ tempDir }) => {
            vi.stubEnv("OPENCLAW_STATE_DIR", tempDir);
            await run("validate");
            expect(logs.join("\n")).toContain(`run ${cli} config validate again`);
          },
        );
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([
    { pinned: "state", cli: "openclaw --profile default" },
    { pinned: "file", cli: "openclaw" },
  ])("preserves the selected $pinned when a file sets a profile", async ({ pinned, cli }) => {
    const config = {
      env: { vars: { OPENCLAW_PROFILE: "work" } },
      plugins: { deny: ["skill-workshop"] },
      logging: { redactPatterns: ["["] },
    };
    await withConfig(JSON.stringify(config), async ({ tempDir, configPath }) => {
      const state = path.join(tempDir, ".openclaw");
      fs.mkdirSync(state);
      fs.copyFileSync(configPath, path.join(state, "openclaw.json"));
      vi.stubEnv("OPENCLAW_HOME", tempDir);
      vi.stubEnv("OPENCLAW_STATE_DIR", pinned === "state" ? state : undefined);
      vi.stubEnv("OPENCLAW_CONFIG_PATH", pinned === "file" ? configPath : undefined);
      vi.stubEnv("OPENCLAW_PROFILE", undefined);
      vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
      try {
        await run("validate", "--json");
        const result = JSON.parse(logs[0] ?? "");
        expect(result.path).toBe(
          pinned === "file" ? configPath : path.join(state, "openclaw.json"),
        );
        expect(logs[0]).toContain(`${cli} doctor --fix`);
        expect(logs[0]).toContain(`${cli} config validate`);
        expect(logs[0]).not.toContain("--profile work");
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it("keeps a file-selected state directory under an inherited named profile", async () => {
    const mcp = { servers: { docs: { command: "echo", disabled: true } } };
    await withConfig("{}", async ({ configPath, tempDir }) => {
      const env = { vars: { OPENCLAW_STATE_DIR: path.join(tempDir, "custom-state") } };
      fs.writeFileSync(configPath, JSON.stringify({ mcp, env }));
      vi.stubEnv("OPENCLAW_PROFILE", "work");
      vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
      vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
      try {
        await reject(run("validate", "--json"));
        const failure = JSON.parse(logs[0] ?? "");
        expect(failure.path).toBe(configPath);
        expect(failure.issues[0].message).toContain('"openclaw doctor --fix"');
        expect(failure.repairHint).toContain("openclaw doctor --fix");
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it.each([{ gateway: { port: 19442 } }, { env: { vars: { OPENCLAW_GATEWAY_PORT: "19442" } } }])(
    "preserves the saved Gateway port for inherited dev repairs (%j)",
    async (settings) => {
      vi.stubEnv("OPENCLAW_PROFILE", "dev");
      vi.stubEnv("OPENCLAW_GATEWAY_PORT", undefined);
      vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
      try {
        const mcp = { servers: { docs: { command: "echo", disabled: true } } };
        await withConfig(JSON.stringify({ ...settings, mcp }), async () => {
          await reject(run("validate", "--json"));
          const failure = JSON.parse(logs[0] ?? "");
          expect(failure.issues[0].message).toContain('"openclaw doctor --fix"');
          expect(failure.repairHint).toContain("openclaw doctor --fix");
        });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([
    { directory: ".openclaw-work", dotenv: "WORK_GATEWAY_MODE=local" },
    { directory: ".openclaw-work", dotenv: "OPENCLAW_GATEWAY_PORT=19442" },
    { directory: "custom-state", dotenv: "" },
  ])(
    "keeps the target selected by an earlier valid config read ($directory, $dotenv)",
    async ({ directory, dotenv }) => {
      await withConfig("{}", async ({ tempDir }) => {
        const named = path.join(tempDir, directory);
        fs.mkdirSync(named);
        fs.mkdirSync(path.join(tempDir, ".openclaw"));
        fs.writeFileSync(path.join(tempDir, ".openclaw", ".env"), dotenv);
        vi.stubEnv("WORK_GATEWAY_MODE", undefined);
        vi.stubEnv("OPENCLAW_GATEWAY_PORT", undefined);
        const vars = {
          OPENCLAW_PROFILE: "work",
          OPENCLAW_STATE_DIR: directory === "custom-state" ? named : undefined,
        };
        fs.writeFileSync(
          path.join(tempDir, ".openclaw", "openclaw.json"),
          JSON.stringify({ env: { vars } }),
        );
        const target = path.join(named, "openclaw.json");
        fs.writeFileSync(
          target,
          JSON.stringify({
            mcp: { servers: { docs: { command: "echo", disabled: true } } },
            gateway: dotenv.startsWith("WORK_GATEWAY_MODE=")
              ? { mode: "${WORK_GATEWAY_MODE}" }
              : undefined,
          }),
        );
        vi.stubEnv("OPENCLAW_HOME", tempDir);
        vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
        vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
        vi.stubEnv("OPENCLAW_PROFILE", undefined);
        vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
        try {
          await reject(run("validate", "--json"));
          const failure = JSON.parse(logs[0] ?? "");
          expect(failure.path).toBe(target);
          expect(failure.issues.map((issue: { path: string }) => issue.path)).toEqual([
            "mcp.servers.docs.disabled",
          ]);
          expect(failure.issues[0].message).toContain("openclaw doctor --fix");
          expect(failure.repairHint).toContain("openclaw doctor --fix");
        } finally {
          vi.unstubAllEnvs();
        }
      });
    },
  );

  it.each(["restore", "empty external replacement"])(
    "openclaw config set reports owned root removal with %s",
    async (recovery) => {
      const raw = includeConfig("logging.json");
      await withConfig(raw, async ({ configPath, tempDir }) => {
        const includePath = path.join(tempDir, "logging.json");
        fs.writeFileSync(includePath, infoLogging);
        denyRename(configPath);
        const concurrentRaw =
          recovery === "empty external replacement"
            ? ""
            : '{"gateway":{"mode":"local","port":19003}}\n';
        let removed = false;
        const remove = fs.rmSync;
        vi.spyOn(fs, "rmSync").mockImplementation((file, options) => {
          remove(file, options);
          if (file === configPath) {
            removed = true;
            fs.writeFileSync(includePath, '{"level":"warn"}\n');
            if (recovery === "empty external replacement") {
              fs.writeFileSync(configPath, concurrentRaw);
            }
          }
        });
        await reject(set("messages.responsePrefix", "changed"));
        expect(removed).toBe(true);
        expect(read(`${configPath}.bak`)).toBe(raw);
        expect(read(includePath)).toBe('{"level":"warn"}\n');
        const error = errors.join("\n");
        expect(error).toContain("Config publication failed after removing");
        expect(error).toContain(`${configPath}.bak`);
        expect(error).not.toContain("nothing was changed");
        expect(error).not.toContain("Re-run the same command");
        expect(read(configPath)).toBe(recovery === "restore" ? raw : concurrentRaw);
      });
    },
  );

  it.each(["root", "include"])(
    "openclaw config set preserves all five %s backups after five failed stages",
    async (location) => {
      const includeRaw = infoLogging;
      const raw =
        JSON.stringify({
          gateway: { mode: "local" },
          logging: location === "include" ? { $include: "logging.json" } : { level: "info" },
        }) + "\n";
      await withConfig(raw, async ({ configPath }) => {
        const target =
          location === "include" ? path.join(path.dirname(configPath), "logging.json") : configPath;
        if (location === "include") {
          fs.writeFileSync(target, includeRaw);
        }
        const backups = Array.from({ length: 5 }, (_, i) => `${target}.bak${i ? `.${i}` : ""}`);
        const recovery = backups.map((_, i) => `recovery-${i}`);
        backups.forEach((file, i) => fs.writeFileSync(file, recovery[i]!));
        const open = fs.openSync;
        vi.spyOn(fs, "openSync").mockImplementation((file, flags, mode) => {
          if (
            path.dirname(String(file)) === path.dirname(target) &&
            path.basename(String(file)).startsWith(".fs-safe-") &&
            String(file).endsWith(".tmp")
          ) {
            throw Object.assign(new Error("stage full"), { code: "ENOSPC" });
          }
          return open(file, flags, mode);
        });
        for (let attempt = 0; attempt < 5; attempt++) {
          await reject(set("logging.level", "debug"));
          expect(read(configPath)).toBe(raw);
          expect(read(target)).toBe(location === "include" ? includeRaw : raw);
          expect(backups.map((file) => read(file))).toEqual(recovery);
        }
      });
    },
  );

  it("openclaw config set preserves the parent mode when saving a long include filename", async () => {
    const name = "a".repeat(230) + ".json";
    const raw = includeConfig("shared/" + name);
    await withConfig(raw, async ({ configPath, tempDir }) => {
      const parent = path.join(tempDir, "shared");
      fs.mkdirSync(parent, { mode: 0o750 });
      const mode = fs.statSync(parent).mode;
      const include = path.join(parent, name);
      const original = infoLogging;
      fs.writeFileSync(include, original);
      await set("logging.level", "debug");
      expect(readJson(include)).toEqual({ level: "debug" });
      expect(read(include + ".bak")).toBe(original);
      expect(read(configPath)).toBe(raw);
      expect(fs.statSync(parent).mode).toBe(mode);
    });
  });

  it.skipIf(process.platform === "win32").each([
    { alias: "direct", outcome: "save" },
    { alias: "direct", outcome: "root conflict" },
    { alias: "chain", outcome: "same target replacement" },
    { alias: "parent", outcome: "alias replacement" },
    { alias: "relative", outcome: "save" },
  ])(
    "openclaw config set preserves $alias include identity during fallback: $outcome",
    async ({ alias, outcome }) => {
      const raw = includeConfig(
        alias === "parent"
          ? "alias/actual.json"
          : alias === "relative"
            ? "links/logging.json"
            : "logging.json",
      );
      await withConfig(raw, async ({ configPath, tempDir }) => {
        const directory = alias === "parent" ? path.join(tempDir, "real") : tempDir;
        fs.mkdirSync(directory, { recursive: true });
        if (alias === "relative") {
          fs.mkdirSync(path.join(tempDir, "links"));
        }
        const target = path.join(directory, "actual.json");
        const original = infoLogging;
        fs.writeFileSync(target, original);
        const link = path.join(
          tempDir,
          alias === "parent"
            ? "alias"
            : alias === "chain"
              ? "next.json"
              : alias === "relative"
                ? "links/logging.json"
                : "logging.json",
        );
        const linkTarget =
          alias === "parent" ? "real" : alias === "relative" ? "../actual.json" : "actual.json";
        fs.symlinkSync(linkTarget, link);
        if (alias === "chain") {
          fs.symlinkSync("next.json", path.join(tempDir, "logging.json"));
        }
        const other = path.join(tempDir, "other");
        fs.mkdirSync(other);
        const external = path.join(other, "actual.json");
        const externalRaw = '{"level":"warn"}\n';
        fs.writeFileSync(external, externalRaw);
        const concurrentRoot =
          JSON.stringify({ ...JSON.parse(raw), messages: { responsePrefix: "external" } }) + "\n";
        const rename = fs.renameSync;
        denyRename(target);
        let removed = false;
        const remove = fs.rmSync;
        vi.spyOn(fs, "rmSync").mockImplementation((file, options) => {
          remove(file, options);
          if (file === target && !removed) {
            removed = true;
            if (outcome === "root conflict") {
              fs.writeFileSync(configPath, concurrentRoot);
            } else if (outcome.endsWith("replacement")) {
              rename(link, `${link}.original`);
              fs.symlinkSync(
                outcome === "same target replacement"
                  ? linkTarget
                  : path.relative(path.dirname(link), alias === "parent" ? other : external),
                link,
              );
            }
          }
        });
        const save = set("logging.level", "debug");
        if (outcome === "save") {
          await save;
          expect(readJson(target)).toEqual({ level: "debug" });
        } else {
          await reject(save);
          expect(errors.join("\n")).toContain("Config publication failed after removing");
          if (outcome === "root conflict") {
            expect(read(target)).toBe(original);
            expect(errors.join("\n")).toContain("rolled back");
          } else {
            expect(fs.existsSync(target)).toBe(false);
            expect(errors.join("\n")).toContain(`${target}.bak`);
            expect(read(external)).toBe(externalRaw);
          }
        }
        expect(removed).toBe(true);
        expect(read(`${target}.bak`)).toBe(original);
        expect(read(configPath)).toBe(outcome === "root conflict" ? concurrentRoot : raw);
      });
    },
  );

  it.each([
    [["--batch-json="], "Failed to parse --batch-json"],
    [["--batch-file", " \t"], "--batch-file must not be empty"],
    [["--ref-id", ""], "ref builder mode does not accept <value>"],
    [["--provider-mode", ""], "provider builder mode does not accept <value>"],
  ] as const)("honors config set input selection for %j", async (flags, error) => {
    const args = ["gateway.port", "19001", ...flags];
    const raw = '{"agents":{"entries":{"main":{}}},"gateway":{"port":18789}}\n';
    await withConfig(raw, async ({ configPath }) => {
      const command = set(...args, "--dry-run", "--json");
      await reject(command);

      expect(logs).toHaveLength(1);
      const result = JSON.parse(logs[0] ?? "");
      expect(result).toMatchObject({
        ok: false,
        operations: 0,
        configPath,
        inputModes: [],
      });
      expect(result.errors).toEqual([{ kind: "schema", message: expect.stringContaining(error) }]);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(error);
      await reject(set(...args));
      expect(read(configPath)).toBe(raw);
    });
  });

  it("recognizes root editor metadata before and after authored removal", async () => {
    await withConfig('{"$schema":"https://openclaw.ai/schema.json"}', async () => {
      await run("get", "$schema");
      expect(logs.join("\n")).toContain("https://openclaw.ai/schema.json");
      await run("unset", "$schema");
      errors.length = 0;
      await reject(run("get", "$schema"));
      expect(errors.join("\n")).toContain("Config path is valid but unset: $schema.");
      for (const field of ["$schema.child", "$notARealKey", "gateway.$schema"]) {
        errors.length = 0;
        await reject(run("get", field));
        expect(errors.join("\n")).toContain(`Unknown config path: ${field}.`);
      }
      await set("$schema", "https://openclaw.ai/schema.json");
      logs.length = 0;
      await run("get", "$schema");
      expect(logs.join("\n")).toContain("https://openclaw.ai/schema.json");
    });
  });

  it("points config get to the deployment source for an unset read-only setting", async () => {
    vi.stubEnv("OPENCLAW_CONFIG_READONLY", "1");
    vi.stubEnv("OPENCLAW_NIX_MODE", undefined);
    await withConfig("{}", async () => {
      const message = await getError("browser.executablePath", true);
      expect(message).toContain("external deployment source");
      expect(message).not.toContain("config set");
    });
  });

  it("explains unset managed metadata without recommending a refused write", async () => {
    await withConfig('{"gateway":{"port":18789}}', async ({ configPath }) => {
      const original = read(configPath);
      for (const field of [
        "meta",
        "meta.lastTouchedVersion",
        "meta.migrations",
        "meta.migrations.modelPolicyAllowlist",
        "meta.migrations.utilityModelSeparation",
      ]) {
        for (const json of [false, true]) {
          const message = await getError(field, json);
          expect(message).toContain(`Config path is valid but unset: ${field}.`);
          expect(message).toContain("managed automatically by OpenClaw");
          expect(message).not.toContain("openclaw config set");
          expect(message).not.toContain("runtime default");
        }
      }
      for (const field of ["logging.level", "meta.migrations.webhookListeners"]) {
        errors.length = 0;
        await reject(run("get", field));
        expect(errors[0]).toContain(`openclaw config set ${field} <value>`);
      }
      expect(read(configPath)).toBe(original);
    });
  });

  it("classifies unset model metadata while preserving authored values", async () => {
    const modelPath = "models.providers.fixture.models[0]";
    const raw = `{
      agents: { entries: { main: {} } },
      models: { providers: { fixture: {
        baseUrl: "https://provider.example.invalid/v1", api: "openai-completions",
        models: [{ id: "qa-model", name: "QA Model",
          params: { nil: null, off: false, zero: 0, empty: "" } }],
      } } },
    }`;
    await withConfig(raw, async ({ configPath }) => {
      await get(modelPath, true);
      expect(errors).toEqual([]);
      expect(logs).toHaveLength(1);
      const model = JSON.parse(logs[0] ?? "");
      expect(model).toMatchObject({ id: "qa-model", reasoning: false });
      expect(model).not.toHaveProperty("contextWindow");
      expect(model).not.toHaveProperty("contextTokens");
      for (const [field, prefix, remedy] of [
        ["contextWindow", "Config path is valid but unset", "openclaw config set"],
        ["params.custom.nested", "Config path is valid but unset", "openclaw config set"],
        ["params.items[0].name", "Config path is valid but unset", "openclaw config set"],
        ["headers.X-Future", "Config path is valid but unset", "openclaw config set"],
        ["headers.X-Future.nested", "Unknown config path", "openclaw config schema"],
        ["notAConfigField", "Unknown config path", "openclaw config schema"],
      ]) {
        const getterPath = `${modelPath}.${field}`;
        for (const json of [false, true]) {
          const message = await getError(getterPath, json);
          expect(message).toContain(`${prefix}: ${getterPath}.`);
          expect(message).toContain(remedy);
        }
      }
      for (const [field, value, text] of [
        ["nil", null, "null"],
        ["off", false, "false\n"],
        ["zero", 0, "0\n"],
        ["empty", "", "\n"],
      ]) {
        for (const json of [false, true]) {
          await get(`${modelPath}.params.${field}`, json);
          expect(errors).toEqual([]);
          expect(logs).toHaveLength(1);
          expect(json ? JSON.parse(logs[0] ?? "") : logs[0]).toEqual(json ? value : text);
        }
      }
      expect(read(configPath)).toBe(raw);
    });
  });

  it("redacts SecretRef ids and core and plugin schema-sensitive fields in JSON/text order", async () => {
    const secretRefId = "CONFIG_GET_TEST_TOKEN";
    const schemaOnlySecrets = ["first-private-route", "second-private-route", "core-private-route"];
    await withConfig(
      `{
        tools: { web: { fetch: { headers: { "X-Route": "${schemaOnlySecrets[2]}" } } } },
        channels: { discord: { enabled: false,
          token: { source: "env", provider: "default", id: "${secretRefId}" },
        } },
        plugins: { entries: { codex: { enabled: true, config: { appServer: {
          headers: { "X-First": "${schemaOnlySecrets[0]}", "X-Second": "${schemaOnlySecrets[1]}" },
        } } } } },
      }`,
      async () => {
        const output = createTestRuntime();
        for (const [field, json] of [
          ["channels.discord.token", true],
          ["channels.discord.token.id", false],
          ["plugins.entries.codex.config.appServer.headers", true],
          ["plugins.entries.codex.config.appServer.headers", false],
          ["tools.web.fetch.headers", true],
        ] as const) {
          await runConfigGet({ path: field, json, runtime: output.runtime });
        }

        expect(output.errors).toStrictEqual([]);
        expect(output.logs).toStrictEqual([
          JSON.stringify({ source: "env", provider: "default", id: REDACTED_SENTINEL }, null, 2),
          `${REDACTED_SENTINEL}\n`,
          JSON.stringify(REDACTED_SENTINEL),
          `${REDACTED_SENTINEL}\n`,
          JSON.stringify({ "X-Route": REDACTED_SENTINEL }, null, 2),
        ]);
        expect(output.logs.join("\n")).not.toContain(secretRefId);
        for (const secret of schemaOnlySecrets) {
          expect(output.logs.join("\n")).not.toContain(secret);
        }
      },
    );
  });

  it.each([
    {
      name: "plugin metadata is absent",
      installFailure: async () => {
        const snapshot = await configRuntime.readConfigFileSnapshot({ observe: false });
        vi.spyOn(configRuntime, "readConfigFileSnapshotWithPluginMetadata").mockResolvedValue({
          snapshot,
        });
      },
      expectedError: "plugin metadata unavailable",
    },
    {
      name: "schema construction fails",
      installFailure: async () => {
        vi.spyOn(runtimeSchema, "buildRuntimeConfigSchemaFromRegistry").mockImplementation(() => {
          throw new Error("schema construction unavailable");
        });
      },
      expectedError: "schema construction unavailable",
    },
  ])("fails closed before config get emits values when $name", async (testCase) => {
    const raw = JSON.stringify({
      plugins: {
        entries: { codex: { config: { appServer: { headers: { "X-Route": "private-route" } } } } },
      },
    });
    await withConfig(raw, async () => {
      await testCase.installFailure();
      const output = createTestRuntime();

      await expect(
        runConfigGet({
          path: "plugins.entries.codex.config.appServer.headers",
          runtime: output.runtime,
        }),
      ).rejects.toThrow("__exit__:1");

      expect(output.logs).toStrictEqual([]);
      expect(output.errors.join("\n")).toContain(testCase.expectedError);
      expect(output.errors.join("\n")).not.toContain("private-route");
    });
  });

  it("conflicts when a top-level include changes after config set starts", async () => {
    await withConfig(
      '{ gateway: { $include: "./gateway.json5" } }\n',
      async ({ configPath, tempDir }) => {
        const includePath = path.join(tempDir, "gateway.json5");
        const concurrentRaw = '{ port: 19002, bind: "loopback" }\n';
        fs.writeFileSync(includePath, "{ port: 18789 }\n", "utf8");
        const output = configWriter();

        await expect(
          output.setJson("gateway.port", "19001", {}, () => {
            fs.writeFileSync(includePath, concurrentRaw, "utf8");
          }),
        ).rejects.toThrow("__exit__:1");

        expect(read(configPath)).toBe('{ gateway: { $include: "./gateway.json5" } }\n');
        expect(read(includePath)).toBe(concurrentRaw);
        expect(output.errors.join("\n")).toContain("included config changed since last load");
      },
    );
  });

  it("accepts absent and exact authored expectations", async () => {
    await withConfig("{ gateway: { port: 18789 } }\n", async ({ configPath }) => {
      const output = configWriter();
      await output.setJson("gateway.bind", '"loopback"', { expectCurrentAbsent: true });
      await output.setJson("gateway.port", "19001", { expectCurrentJson: "18789" });
      expect(output.errors).toStrictEqual([]);
      expect(load(configPath)).toMatchObject({
        gateway: { bind: "loopback", port: 19001 },
      });
    });
  });

  it.each(["before CLI load", "after matching preflight"])(
    "rejects conditional config changes %s without leaking authored values",
    async (timing) => {
      const changedBeforeLoad = timing === "before CLI load";
      const concurrentRaw = "{ gateway: { port: 19002 } }\n";
      await withConfig(
        changedBeforeLoad ? concurrentRaw : "{ gateway: { port: 18789 } }\n",
        async ({ configPath }) => {
          const output = configWriter();
          await expect(
            output.setJson(
              "gateway.port",
              "19001",
              { expectCurrentJson: "18789" },
              changedBeforeLoad
                ? undefined
                : () => {
                    fs.writeFileSync(configPath, concurrentRaw, "utf8");
                  },
            ),
          ).rejects.toThrow("__exit__:1");
          expect(read(configPath)).toBe(concurrentRaw);
          expect(output.logs).toStrictEqual([]);
          const error = output.errors.join("\n");
          expect(error).toContain(
            changedBeforeLoad
              ? "conditional config set expectation did not match the authored config"
              : "config changed since last load",
          );
          expect(error).not.toMatch(/18789|19002/u);
          if (changedBeforeLoad) {
            expect(error).toContain("No settings were saved");
            expect(error).toContain(
              "Review the current config and any conditional expectations before retrying",
            );
            expect(error).not.toMatch(
              /changed while this command was writing|Re-run the same command/u,
            );
          }
        },
      );
    },
  );

  it("writes an absent key even when its value equals the resolved default", async () => {
    const raw = "{\n  // the default is not authored yet\n  gateway: {},\n}\n";
    await withConfig(raw, async ({ configPath }) => {
      const output = configWriter();
      await output.setJson("gateway.port", "18789");

      const after = read(configPath);
      expect(after).not.toBe(raw);
      expect(JSON5.parse(after)).toMatchObject({ gateway: { port: 18789 } });
      expect(output.logs.join("\n")).not.toContain("No change");
    });
  });
});
