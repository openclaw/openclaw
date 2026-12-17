import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createAgent } from "../agents/agent-create.js";
import { runConfigSet } from "../cli/config-cli.js";
import { runPluginUninstallCommand } from "../cli/plugins-uninstall-command.js";
import { createSnapshot } from "../config/mutate.test-support.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { resetPluginStateStoreForTests } from "../plugin-state/plugin-state-store.js";
import type { RuntimeEnv } from "../runtime.js";
import { listSecretStoreEntries, readSecretStoreValue } from "../secrets/store/secret-store.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { SystemAgentChatHistory } from "./chat-history.js";
import {
  describeSystemAgentPersistentOperation,
  executeSystemAgentOperation,
  formatSystemAgentPersistentPlan,
  redactSensitiveCommandText,
  isPersistentSystemAgentOperation,
  parseSystemAgentOperation,
} from "./operations.js";
import { createSystemAgentTestRuntime } from "./system-agent.runtime.test-support.js";
import {
  createSystemAgentPluginMetadataTestSnapshot,
  expectSystemAgentAuditRecord as expectAuditRecord,
  readLastSystemAgentAuditEntry as readLastAuditEntry,
} from "./system-agent.test-helpers.js";

type TestConfig = Record<string, unknown>;

async function readConfigOutput(...paths: string[]): Promise<string> {
  const { runtime, lines } = createSystemAgentTestRuntime();
  for (const configPath of paths) {
    await executeSystemAgentOperation({ kind: "config-get", path: configPath }, runtime);
  }
  return lines.join("\n");
}

const mockConfig = vi.hoisted(() => {
  const initial = () => ({
    config: {} as TestConfig,
    exists: true,
    valid: true,
    pinnedConfig: undefined as TestConfig | undefined,
  });
  let state = initial();
  return {
    reset: () => {
      state = initial();
    },
    missing: () => {
      state = { ...initial(), exists: false, valid: false };
    },
    setConfig: (config: TestConfig) => {
      state = { ...initial(), config: structuredClone(config) };
    },
    setInvalidConfig: (config: TestConfig, pinnedConfig?: TestConfig) => {
      state = {
        config: structuredClone(config),
        exists: true,
        valid: false,
        pinnedConfig: structuredClone(pinnedConfig),
      };
    },
    readConfigFileSnapshot: vi.fn(async () => {
      const config = structuredClone(state.config);
      return {
        ...createSnapshot({ sourceConfig: config, hash: "mock-hash-0" }),
        exists: state.exists,
        valid: state.valid,
        raw: state.exists ? `${JSON.stringify(config)}\n` : null,
        parsed: state.exists ? config : undefined,
        sourceConfigBeforeMigrations: config,
        hash: state.exists ? "mock-hash-0" : undefined,
        issues: state.exists ? [] : [{ path: "", message: "missing config" }],
      };
    }),
    getRuntimeConfig() {
      if (state.pinnedConfig) {
        return structuredClone(state.pinnedConfig);
      }
      if (!state.valid) {
        throw new Error("invalid runtime config");
      }
      return structuredClone(state.config);
    },
  };
});
const mockDaemonRestart = vi.hoisted(() => vi.fn(async () => true));
// mock-isolation: Keep agent creation and its persistent stores outside the executor fixture.
vi.mock("../agents/agent-create.js", () => ({ createAgent: vi.fn() }));
// mock-isolation: Exercise approval and audit without loading the machine's config CLI.
vi.mock("../cli/config-cli.js", () => ({ runConfigSet: vi.fn() }));
// mock-isolation: Never uninstall real plugins while testing executor approval.
vi.mock("../cli/plugins-uninstall-command.js", () => ({ runPluginUninstallCommand: vi.fn() }));
const installManagedPluginMock = vi.hoisted(() =>
  vi.fn(async () => ({ plugin: { id: "openclaw-demo" } })),
);
const mockScheduleGatewayRestart = vi.hoisted(() =>
  vi.fn(() => ({
    ok: true,
    pid: process.pid,
    signal: "SIGUSR2" as const,
    delayMs: 0,
    mode: "emit" as const,
    coalesced: false,
    cooldownMsApplied: 0,
    emitHooksQueued: false,
  })),
);
vi.mock("../cli/daemon-cli/lifecycle.js", () => ({
  runDaemonStart: vi.fn(async () => {}),
  runDaemonStop: vi.fn(async () => {}),
  runDaemonRestart: mockDaemonRestart,
}));
// mock-isolation: Executor tests own approval/audit, not package acquisition or runtime loading.
vi.mock("../plugins/management-mutations.js", () => ({
  installManagedPlugin: installManagedPluginMock,
}));
vi.mock("../infra/restart.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/restart.js")>()),
  scheduleGatewayRestart: mockScheduleGatewayRestart,
}));
vi.mock("./overview.js", () => ({
  loadSystemAgentOverview: vi.fn(async () => ({
    agents: [
      { id: "main", isDefault: true },
      { id: "work", isDefault: false, model: "openai/gpt-5.2" },
    ],
  })),
}));

vi.mock("../config/config.js", () => ({
  getRuntimeConfig: () => mockConfig.getRuntimeConfig(),
  readConfigFileSnapshot: mockConfig.readConfigFileSnapshot,
}));
const opTempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("system agent operations", () => {
  it("keeps authored control escapes visible in configuration plans and history", () => {
    const command = String.raw`config set messages.responsePrefix "safe\u202Etext"`;
    const normalized = '"safe\\u202etext"';
    expect(describeSystemAgentPersistentOperation(parseSystemAgentOperation(command))).toBe(
      `set config messages.responsePrefix to ${normalized}`,
    );
    expect(redactSensitiveCommandText(command)).toBe(
      `config set messages.responsePrefix ${normalized}`,
    );
  });

  it("preserves the exact target of configuration paths with invisible characters", () => {
    const path = 'channels.modelByChannel["room\u202Ename"].chat';
    const command = `config set ${path} "openai/gpt-5.5"`;
    const plan = describeSystemAgentPersistentOperation(parseSystemAgentOperation(command));
    expect(plan).not.toContain("\u202E");
    const displayedPath = plan.slice("set config ".length, plan.indexOf(" to "));
    expect(JSON.parse(displayedPath)).toBe(path);
    for (const input of [
      command,
      `config get ${path}`,
      `config schema ${path}`,
      `config unset ${path}`,
      `config set-ref ${path} env SYNTHETIC_TOKEN`,
    ]) {
      const history = redactSensitiveCommandText(input);
      expect(history).not.toContain("\u202E");
      expect(history).toContain(displayedPath);
    }
  });

  let runtime: RuntimeEnv;
  let lines: string[];
  const run = (
    operation: Parameters<typeof executeSystemAgentOperation>[0],
    options?: Parameters<typeof executeSystemAgentOperation>[2],
  ) => executeSystemAgentOperation(operation, runtime, options);
  const loggedOutput = () => lines.join("\n");
  function expectAudit(operation: string, summary: string, details: TestConfig = {}) {
    expectAuditRecord(readLastAuditEntry(), { operation, summary }, details);
  }
  function expectRedactedDescription(path: string, value: string) {
    expect(describeSystemAgentPersistentOperation({ kind: "config-set", path, value })).toBe(
      `set config ${path} to <redacted>`,
    );
  }
  async function withMetadata(config: TestConfig, effect: () => Promise<void>) {
    mockConfig.setConfig(config);
    setRuntimeConfigSnapshot(config, config);
    try {
      await createSystemAgentPluginMetadataTestSnapshot(config).run(effect);
    } finally {
      clearRuntimeConfigSnapshot();
    }
  }

  beforeEach(() => {
    ({ runtime, lines } = createSystemAgentTestRuntime());
    mockConfig.reset();
    mockDaemonRestart.mockClear();
    vi.mocked(createAgent).mockReset();
    vi.mocked(runConfigSet).mockReset().mockResolvedValue(undefined);
    vi.mocked(runPluginUninstallCommand).mockReset();
    installManagedPluginMock.mockClear();
    mockScheduleGatewayRestart.mockClear();
    vi.stubEnv("OPENCLAW_STATE_DIR", opTempDirs.make("openclaw-operations-"));
    vi.stubEnv("OPENCLAW_TEST_FAST", "1");
  });

  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    resetPluginStateStoreForTests();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("includes each agent's effective model in the agents tool result", async () => {
    await run({ kind: "agents" });
    expect(loggedOutput()).toContain("main | default | model=not configured");
    expect(loggedOutput()).toContain("work | model=openai/gpt-5.2");
  });

  it.each([
    "mcp.servers.docs.args",
    "nodeHost.mcp.servers.docs.args",
    "security.installPolicy.exec.args",
  ])(
    "redacts malformed contextual argv at %s across command, plan, and seeded history",
    async (path) => {
      await withMetadata({}, async () => {
        const command = `config set ${path} ${JSON.stringify("--token=synthetic-scalar-secret")}`;
        const operation = parseSystemAgentOperation(command);
        expect(operation.kind).toBe("config-set");
        expect(redactSensitiveCommandText(command)).not.toContain("synthetic-scalar-secret");
        expect(describeSystemAgentPersistentOperation(operation)).not.toContain(
          "synthetic-scalar-secret",
        );
        expect(formatSystemAgentPersistentPlan(operation, true)).not.toContain(
          "synthetic-scalar-secret",
        );
        const history = new SystemAgentChatHistory();
        history.seed([{ role: "user", text: command }]);
        expect(JSON.stringify(history.since(0))).not.toContain("synthetic-scalar-secret");
      });
    },
  );

  it.each(["gateway.auth", "gateway"])(
    "redacts nested credential-bearing keys at %s across command, plan, and history",
    async (path) => {
      await withMetadata({}, async () => {
        const key = "token=synthetic-path-credential";
        const auth = { [key]: "visible-value" };
        const command = `config set ${path} ${JSON.stringify(path === "gateway" ? { auth } : auth)}`;
        const operation = parseSystemAgentOperation(command);
        expect(operation.kind).toBe("config-set");
        expect(redactSensitiveCommandText(command)).not.toContain("synthetic-path-credential");
        expect(describeSystemAgentPersistentOperation(operation)).not.toContain(
          "synthetic-path-credential",
        );
        expect(formatSystemAgentPersistentPlan(operation, true)).not.toContain(
          "synthetic-path-credential",
        );
        const history = new SystemAgentChatHistory();
        history.seed([{ role: "user", text: command }]);
        expect(JSON.stringify(history.since(0))).not.toContain("synthetic-path-credential");
        const direct = `config set gateway.auth[${JSON.stringify(key)}] "visible-value"`;
        expect(parseSystemAgentOperation(direct).kind).toBe("none");
        expect(redactSensitiveCommandText(direct)).not.toContain("synthetic-path-credential");
      });
    },
  );

  it.each(["direct", "auth", "gateway"])(
    "keeps opaque credential-bearing %s paths out of command, plan, and history",
    async (kind) => {
      await withMetadata({}, async () => {
        const key = "syntheticopaquecredential";
        const path =
          kind === "direct"
            ? `gateway.auth.token[${JSON.stringify(key)}]`
            : kind === "auth"
              ? "gateway.auth"
              : "gateway";
        const value =
          kind === "direct"
            ? "visible-value"
            : kind === "auth"
              ? { token: { [key]: "visible-value" } }
              : { auth: { token: { [key]: "visible-value" } } };
        const command = `config set ${path} ${JSON.stringify(value)}`;
        const operation = parseSystemAgentOperation(command);
        expect(operation.kind).toBe("config-set");
        expect(redactSensitiveCommandText(command)).not.toContain(key);
        expect(describeSystemAgentPersistentOperation(operation)).not.toContain(key);
        expect(formatSystemAgentPersistentPlan(operation, true)).not.toContain(key);
        const history = new SystemAgentChatHistory();
        history.seed([{ role: "user", text: command }]);
        expect(JSON.stringify(history.since(0))).not.toContain(key);
      });
    },
  );

  it.each(["direct", "map", "entry"])(
    "redacts typed skill environment %s writes across command, plan, and history",
    async (kind) => {
      await withMetadata({}, async () => {
        const secret = "synthetic-inline-env-credential";
        const env = { API_KEY: secret, SAFE_LABEL: "visible-label" };
        const path =
          kind === "direct"
            ? "skills.entries.weather.env.API_KEY"
            : kind === "map"
              ? "skills.entries.weather.env"
              : "skills.entries.weather";
        const value = kind === "direct" ? secret : kind === "map" ? env : { enabled: false, env };
        const command = `config set ${path} ${JSON.stringify(value)}`;
        const operation = parseSystemAgentOperation(command);
        expect(operation.kind).toBe("config-set");
        expect(redactSensitiveCommandText(command)).not.toContain(secret);
        expect(describeSystemAgentPersistentOperation(operation)).not.toContain(secret);
        expect(formatSystemAgentPersistentPlan(operation, true)).not.toContain(secret);
        const history = new SystemAgentChatHistory();
        history.seed([{ role: "user", text: command }]);
        expect(JSON.stringify(history.since(0))).not.toContain(secret);
      });
    },
  );

  it.each(["mcp", "nodeHost.mcp"])(
    "redacts pasted colon environment keys under %s",
    async (root) => {
      await withMetadata({}, async () => {
        const secret = "synthetic-colon-env-secret";
        const name = `API_KEY: ${secret}`;
        const env = { [name]: "visible-label" };
        const controls: Array<[string, unknown]> = [
          [`${root}.servers.docs.env[${JSON.stringify(name)}]`, "visible-label"],
          [`${root}.servers.docs.env`, env],
          [`${root}.servers.docs`, { enabled: false, command: "/usr/bin/true", env }],
        ];
        for (const [path, value] of controls) {
          const command = `config set ${path} ${JSON.stringify(value)}`;
          const operation = parseSystemAgentOperation(command);
          expect(operation.kind).toBe(path.includes(".env[") ? "none" : "config-set");
          expect(redactSensitiveCommandText(command)).not.toContain(secret);
          expect(describeSystemAgentPersistentOperation(operation)).not.toContain(secret);
          expect(formatSystemAgentPersistentPlan(operation, true)).not.toContain(secret);
          const history = new SystemAgentChatHistory();
          history.seed([{ role: "user", text: command }]);
          expect(JSON.stringify(history.since(0))).not.toContain(secret);
        }
      });
    },
  );

  it.each([
    "models.providers.synthetic.baseUrl",
    "mcp.servers.docs.url",
    "nodeHost.mcp.servers.docs.url",
  ])("redacts malformed URL values at %s before planning or history", async (path) => {
    await withMetadata({}, async () => {
      const secret = "synthetic-url-value-secret";
      const url = `https://user:${secret}@example.test/v1`;
      for (const value of [[url], { endpoint: url }]) {
        const command = `config set ${path} ${JSON.stringify(value)}`;
        const operation = parseSystemAgentOperation(command);
        expect(operation.kind).toBe("config-set");
        expect(redactSensitiveCommandText(command)).not.toContain(secret);
        expect(describeSystemAgentPersistentOperation(operation)).not.toContain(secret);
        expect(formatSystemAgentPersistentPlan(operation, true)).not.toContain(secret);
        const history = new SystemAgentChatHistory();
        history.seed([{ role: "user", text: command }]);
        expect(JSON.stringify(history.since(0))).not.toContain(secret);
      }
    });
  });

  it.each(["mcp", "nodeHost.mcp"])(
    "renders classified JSON5 and whitespace env keys under %s safely",
    async (root) => {
      await withMetadata({}, async () => {
        const secret = "synthetic-overwritten-json5-secret";
        const raw = `{enabled:false, command:"/usr/bin/true", args:["--token",${JSON.stringify(secret)}], args:["--verbose"]}`;
        const command = `config set ${root}.servers.docs ${raw}`;
        const operation = parseSystemAgentOperation(command);
        expect(operation).toMatchObject({ kind: "config-set", value: raw });
        expect(redactSensitiveCommandText(command)).not.toContain(secret);
        expect(describeSystemAgentPersistentOperation(operation)).not.toContain(secret);
        expect(formatSystemAgentPersistentPlan(operation, true)).not.toContain(secret);
        const history = new SystemAgentChatHistory();
        history.seed([{ role: "user", text: command }]);
        expect(JSON.stringify(history.since(0))).not.toContain(secret);
        for (const separator of [" ", "\t"]) {
          const envSecret = "synthetic-whitespace-env-secret";
          const name = `API_KEY${separator}${envSecret}`;
          const env = { [name]: "visible-label" };
          const controls: Array<[string, unknown]> = [
            [`${root}.servers.docs.env[${JSON.stringify(name)}]`, "visible-label"],
            [`${root}.servers.docs.env`, env],
            [`${root}.servers.docs`, { enabled: false, command: "/usr/bin/true", env }],
          ];
          for (const [path, value] of controls) {
            const text = `config set ${path} ${JSON.stringify(value)}`;
            const parsed = parseSystemAgentOperation(text);
            expect(redactSensitiveCommandText(text)).not.toContain(envSecret);
            expect(describeSystemAgentPersistentOperation(parsed)).not.toContain(envSecret);
            expect(formatSystemAgentPersistentPlan(parsed, true)).not.toContain(envSecret);
            const seeded = new SystemAgentChatHistory();
            seeded.seed([{ role: "user", text }]);
            expect(JSON.stringify(seeded.since(0))).not.toContain(envSecret);
          }
        }
      });
    },
  );

  it.each(["exec", "file"] as const)(
    "keeps an unsafe %s reference out of ordinary-field plans and history",
    async (source) => {
      await withMetadata({}, async () => {
        const secret = "synthetic-reference-credential";
        const ref = {
          source,
          provider: "default",
          id: source === "exec" ? `vault/${secret}` : `/${secret}`,
        };
        for (const value of [ref, { source, id: ref.id }]) {
          const command = `config set messages.responsePrefix ${JSON.stringify(value)}`;
          const operation = parseSystemAgentOperation(command);
          expect(redactSensitiveCommandText(command)).not.toContain(secret);
          expect(describeSystemAgentPersistentOperation(operation)).not.toContain(secret);
          expect(formatSystemAgentPersistentPlan(operation, true)).not.toContain(secret);
          const history = new SystemAgentChatHistory();
          history.seed([{ role: "user", text: command }]);
          expect(JSON.stringify(history.since(0))).not.toContain(secret);
        }
      });
    },
  );

  it.each(["mcp.servers.docs", "nodeHost.mcp.servers.docs", "security.installPolicy.exec"])(
    "redacts failed structured JSON5 at %s before plans and history",
    async (path) => {
      await withMetadata({}, async () => {
        const secret = "synthetic-structured-value-secret";
        for (const raw of [
          `{enabled:false,args:["--token",${JSON.stringify(secret)}]`,
          `[{env:{API_KEY:${JSON.stringify(secret)}}}`,
        ]) {
          const command = `config set ${path} ${raw}`;
          const operation = parseSystemAgentOperation(command);
          expect(operation).toMatchObject({ kind: "config-set", path, value: raw });
          expect(redactSensitiveCommandText(command)).not.toContain(secret);
          expect(describeSystemAgentPersistentOperation(operation)).not.toContain(secret);
          expect(formatSystemAgentPersistentPlan(operation, true)).not.toContain(secret);
          const history = new SystemAgentChatHistory();
          history.seed([{ role: "user", text: command }]);
          expect(JSON.stringify(history.since(0))).not.toContain(secret);
        }
        for (const ordinaryPath of ["messages.responsePrefix", "messages.usageTemplate"]) {
          const command = `config set ${ordinaryPath} {ordinary plain string`;
          expect(redactSensitiveCommandText(command)).toContain("{ordinary plain string");
          expect(
            formatSystemAgentPersistentPlan(parseSystemAgentOperation(command), true),
          ).toContain("{ordinary plain string");
        }
      });
    },
  );

  it.each(["mcp.servers.docs", "nodeHost.mcp.servers.docs", "security.installPolicy.exec"])(
    "redacts array-at-object writes under %s before plans and history",
    async (path) => {
      await withMetadata({}, async () => {
        const secret = "synthetic-structured-value-secret";
        const server = {
          ...(path.startsWith("security.") ? { source: "exec" } : { enabled: false }),
          command: "/usr/bin/true",
          args: ["--token", secret],
        };
        const parent = path.slice(0, path.lastIndexOf("."));
        const field = path.slice(path.lastIndexOf(".") + 1);
        const controls: Array<[string, unknown]> = [
          [path, [server]],
          [parent, { [field]: [server] }],
        ];
        for (const [target, value] of controls) {
          const command = `config set ${target} ${JSON.stringify(value)}`;
          const operation = parseSystemAgentOperation(command);
          expect(operation).toMatchObject({
            kind: "config-set",
            path: target,
            value: JSON.stringify(value),
          });
          expect(redactSensitiveCommandText(command)).not.toContain(secret);
          expect(describeSystemAgentPersistentOperation(operation)).not.toContain(secret);
          expect(formatSystemAgentPersistentPlan(operation, true)).not.toContain(secret);
          const history = new SystemAgentChatHistory();
          history.seed([{ role: "user", text: command }]);
          expect(JSON.stringify(history.since(0))).not.toContain(secret);
        }
      });
    },
  );

  it.each(["mcp", "nodeHost.mcp"])(
    "redacts values in persistent plans for hidden %s paths",
    async (root) => {
      await withMetadata({}, async () => {
        const secret = "synthetic-hidden-plan-secret";
        const target = `${root}.servers.docs.url.endpoint`;
        const value = JSON.stringify(`https://reader:${secret}@example.invalid/`);
        const operation = parseSystemAgentOperation(`config set ${target} ${value}`);
        expect(operation).toMatchObject({ kind: "config-set", path: target, value });
        expect(describeSystemAgentPersistentOperation(operation)).toContain("<redacted>");
        expect(formatSystemAgentPersistentPlan(operation, true)).not.toContain(secret);
      });
    },
  );

  it("protects config read and schema paths in shared text, history, and host replies", async () => {
    const secret = "opaque-read-identity";
    await withMetadata(
      {
        gateway: { port: 18789, auth: { token: "synthetic-host-token" } },
        secrets: { providers: { [secret]: { source: "env", allowlist: [] } } },
      },
      async () => {
        for (const path of [
          `gateway.auth.token[${JSON.stringify(secret)}]`,
          `secrets.providers.${secret}`,
        ]) {
          for (const kind of ["get", "schema"]) {
            const command = `config ${kind} ${path}`;
            const operation = parseSystemAgentOperation(command);
            expect(operation.kind).toBe(`config-${kind}`);
            expect(redactSensitiveCommandText(command)).not.toContain(secret);
            expect(formatSystemAgentPersistentPlan(operation, true)).not.toContain(secret);
            const history = new SystemAgentChatHistory();
            history.seed([{ role: "user", text: command }]);
            expect(JSON.stringify(history.since(0))).not.toContain(secret);
            lines.length = 0;
            expect(await run(operation)).toEqual({ applied: false });
            expect(loggedOutput()).not.toContain(secret);
            expect(loggedOutput()).toContain("<redacted path>");
          }
        }
        for (const command of [
          "config get gateway.port",
          "config schema gateway.port",
          "config schema .",
        ]) {
          lines.length = 0;
          expect(await run(parseSystemAgentOperation(command))).toEqual({ applied: false });
          expect(loggedOutput()).toContain(
            command.endsWith(" .") ? "Schema for ." : "gateway.port",
          );
        }
      },
    );
  });

  it("redacts sensitive config values using their complete paths", async () => {
    mockConfig.setConfig({
      models: {
        providers: { local: { localService: { env: { HF_HOME: "/private/model-cache" } } } },
      },
    });
    const output = await readConfigOutput("models.providers.local.localService");

    expect(output).toContain('"HF_HOME": "<redacted>"');
    expect(output).not.toContain("/private/model-cache");
    expectRedactedDescription(
      "models.providers.local.localService.env.HF_HOME",
      "/private/model-cache",
    );
  });

  it("reads canonical array indices after redaction", async () => {
    const configPath = "agents.entries.main.skills[00]";
    mockConfig.setConfig({
      agents: { entries: { main: { skills: ["weather"] } } },
    });
    const operation = parseSystemAgentOperation(`config get ${configPath}`);
    expect(await run(operation)).toEqual({ applied: false });
    expect(lines).toEqual([`${configPath} = "weather"`]);
  });

  it("keeps invalid config reads available without exposing recovery secrets", async () => {
    mockConfig.setInvalidConfig(
      {
        gateway: { port: 19_001, auth: { token: "recovery-secret" } },
        plugins: {
          entries: { missing: { config: { opaque: "invalid-plugin-secret" } } },
        },
      },
      {},
    );
    const output = await readConfigOutput("gateway", "plugins.entries.missing");
    expect(output).toContain('"port": 19001');
    expect(output).toContain('"token": "<redacted>"');
    expect(output).toContain('"config": "<redacted>"');
    expect(output).not.toContain("recovery-secret");
    expect(output).not.toContain("invalid-plugin-secret");
  });

  it("reads installed plugin field schemas and authored help from the active metadata", async () => {
    await withMetadata({ plugins: { entries: { codex: { enabled: true } } } }, async () => {
      await run({
        kind: "config-schema",
        path: "plugins.entries.codex.config.codexDynamicToolsLoading",
      });
      expect(loggedOutput()).toContain("searchable");
      expect(loggedOutput()).toContain("Use searchable to defer OpenClaw dynamic tools");
    });
  });

  it("redacts plugin secrets and channel callback URLs with active metadata", async () => {
    const authorization = "Bearer plugin-only-secret";
    const callbackUrl = "https://gateway.example/webhook/synology?access_token=callback-secret";
    const incomingUrl = "https://nas.example/webapi/entry.cgi?token=incoming-secret";
    const config = {
      plugins: {
        entries: {
          codex: { config: { appServer: { headers: { Authorization: authorization } } } },
        },
      },
      channels: {
        "synology-chat": {
          incomingUrl,
          webhookUrl: callbackUrl,
          accounts: {
            work: { incomingUrl, webhookUrl: callbackUrl },
          },
        },
      },
    };
    await withMetadata(config, async () => {
      const output = await readConfigOutput(
        "plugins.entries.codex.config.appServer",
        "channels.synology-chat",
      );
      expect(output).toContain('"headers": "<redacted>"');
      expect(output).toContain('"webhookUrl": "<redacted>"');
      expect(output).toContain('"incomingUrl": "<redacted>"');
      expect(output).not.toContain(authorization);
      expect(output).not.toContain("callback-secret");
      expect(output).not.toContain("incoming-secret");
      expectRedactedDescription("channels.synology-chat.accounts.work.webhookUrl", callbackUrl);
      expectRedactedDescription("channels.synology-chat", `{ webhookUrl: "${callbackUrl}" }`);
    });
  });

  it.each([
    {
      agentId: "work",
      model: "openai/gpt-5.5",
      error: "Retry without `model`; the new agent inherits",
    },
    { agentId: "OpenClaw", error: 'Agent id "openclaw" is reserved' },
  ])(
    "rejects unsafe agent creation for $agentId before any write or audit",
    async ({ agentId, model, error }) => {
      const operation = { kind: "create-agent" as const, agentId, model, workspace: "/tmp/work" };
      expect(isPersistentSystemAgentOperation(operation)).toBe(false);
      expect(isPersistentSystemAgentOperation({ kind: "create-agent", agentId: "work" })).toBe(
        true,
      );
      await expect(run(operation, { approved: true })).rejects.toThrow(error);
      expect(createAgent).not.toHaveBeenCalled();
      expect(loggedOutput()).not.toContain("[openclaw] running: agents.create");
      expect(readLastAuditEntry()).toBeUndefined();
    },
  );

  it("delegates literal main to the canonical creation gate", async () => {
    vi.mocked(createAgent).mockResolvedValue({
      status: "error" as const,
      reason: "legacy-session-migration-required" as const,
      agentId: "main",
      message: "Run openclaw doctor --fix before creating main.",
    });

    await expect(
      run({ kind: "create-agent", agentId: "main", workspace: "/tmp/main" }, { approved: true }),
    ).rejects.toThrow("Run openclaw doctor --fix before creating main.");

    expect(createAgent).toHaveBeenCalledWith({
      entry: { id: "main" },
      workspace: "/tmp/main",
      provenance: { createdVia: "agent", creatorAgentId: "openclaw" },
    });
  });

  it("records an approved standalone restart truthfully", async () => {
    const result = await run({ kind: "gateway-restart" }, { approved: true });
    expect(result.applied).toBe(true);
    expect(mockDaemonRestart).toHaveBeenCalledExactlyOnceWith();
    expect(mockScheduleGatewayRestart).not.toHaveBeenCalled();
    expectAudit("gateway.restart", "Restarted Gateway");
  });

  it("does not report or audit a gateway restart that returned false", async () => {
    mockDaemonRestart.mockResolvedValueOnce(false);

    await expect(run({ kind: "gateway-restart" }, { approved: true })).rejects.toThrow(
      "Gateway restart did not complete",
    );

    expect(loggedOutput()).toContain("[openclaw] running: gateway.restart");
    expect(loggedOutput()).not.toContain("[openclaw] done: gateway.restart");
    expect(readLastAuditEntry()).toBeUndefined();
  });

  it("validates missing config without exiting the process", async () => {
    mockConfig.missing();

    const result = await run({ kind: "config-validate" });
    expect(result.applied).toBe(false);

    expect(loggedOutput()).toContain("Config missing:");
  });

  it("applies config-set-ref through the config command and audits the write", async () => {
    const path = "gateway.auth.token";
    const id = "OPENCLAW_GATEWAY_TOKEN";
    const result = await run(
      { kind: "config-set-ref", path, source: "env", id },
      {
        approved: true,
        auditDetails: { rescue: true, channel: "whatsapp" },
      },
    );
    expect(result.applied).toBe(true);
    expect(vi.mocked(runConfigSet).mock.calls[0]?.[0]).toMatchObject({
      path,
      cliOptions: { refProvider: "default", refSource: "env", refId: id },
    });
    expect(loggedOutput()).toContain("[openclaw] done: config.setRef");
    expect(loggedOutput()).toContain(
      "Completed only config.setRef. Other requested actions are not done unless separately confirmed.",
    );
    expectAudit("config.setRef", "Set config gateway.auth.token SecretRef", {
      rescue: true,
      channel: "whatsapp",
      path,
      source: "env",
      provider: "default",
    });
  });

  describe("an API key the owner gives in chat", () => {
    const operation = {
      kind: "config-set-ref" as const,
      path: "memory.search.remote.apiKey",
      source: "store" as const,
      id: "MEMORY_SEARCH_REMOTE_API_KEY",
      secret: "embed-owner-key-7f3c9a1d",
    };
    const storedEntries = async () =>
      (await listSecretStoreEntries({ scope: { kind: "team" } })).map((entry) => entry.name);
    const readStored = (name: string) => readSecretStoreValue({ scope: { kind: "team" }, name });
    const mintedName = expect.stringMatching(/^MEMORY_SEARCH_REMOTE_API_KEY_[0-9A-F]{16}$/);

    it("writes nothing when the owner's authority is gone before the store write", async () => {
      await expect(
        run(operation, {
          approved: true,
          beforePersistentApply: () => {
            throw new Error("requesting run is no longer active");
          },
        }),
      ).rejects.toThrow("no longer active");

      expect(await storedEntries()).toEqual([]);
      expect(runConfigSet).not.toHaveBeenCalled();
    });

    it("keeps the key's configured store provider when rotating it", async () => {
      mockConfig.setConfig({
        secrets: { providers: { vault: { source: "store" }, team: { source: "store" } } },
        memory: {
          search: {
            remote: {
              apiKey: { source: "store", provider: "team", id: "MEMORY_SEARCH_REMOTE_API_KEY" },
            },
          },
        },
      });

      const result = await run(operation, { approved: true });

      expect(readLastAuditEntry()).toMatchObject({ details: { provider: "team" } });
      expect(result.applied).toBe(true);
      const [name] = await storedEntries();
      expect(name).toEqual(mintedName);
      expect(vi.mocked(runConfigSet).mock.calls[0]?.[0]).toMatchObject({
        path: operation.path,
        cliOptions: { refProvider: "team", refSource: "store", refId: name },
      });
      expect(await readStored(name ?? "")).toMatchObject({ ok: true, value: operation.secret });
      expect(loggedOutput()).not.toContain(operation.secret);
      expect(JSON.stringify(readLastAuditEntry())).not.toContain(operation.secret);
    });
  });

  it("installs plugins only after approval and audits the write", async () => {
    const beforePersistentApply = vi.fn();
    const applyPluginRuntime = vi.fn(async () => ({
      operationId: "system-install",
      generation: 4,
      pluginIds: ["openclaw-demo"],
    }));

    const operation = { kind: "plugin-install", spec: "clawhub:openclaw-demo" } as const;
    const plan = await run(operation);
    expect(plan).toMatchObject({
      applied: false,
      message: "Plan: install plugin clawhub:openclaw-demo. Say yes to apply.",
    });
    expect(installManagedPluginMock).not.toHaveBeenCalled();

    const result = await run(operation, {
      approved: true,
      beforePersistentApply,
      deps: { applyPluginRuntime },
      auditDetails: { rescue: true },
    });
    expect(result.applied).toBe(true);

    expect(installManagedPluginMock).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ source: "clawhub", packageName: "openclaw-demo" }),
        beforePersistentApply: expect.any(Function),
        applyRuntime: applyPluginRuntime,
      }),
    );
    expect(beforePersistentApply).toHaveBeenCalledOnce();
    expect(loggedOutput()).toContain("[openclaw] done: plugin.install");
    expect(loggedOutput()).not.toContain("Restart the Gateway to apply installed plugin changes.");
    expectAudit("plugin.install", "Installed plugin clawhub:openclaw-demo", {
      rescue: true,
      spec: "clawhub:openclaw-demo",
      pluginId: "openclaw-demo",
    });
  });

  it("redacts authenticated Git audit details without losing source identity", async () => {
    const spec =
      "git:https://x-access-token:SYNTHETIC_AUDIT_CREDENTIAL@github.com/example/plugin.git@main";
    expect(await run({ kind: "plugin-install", spec }, { approved: true })).toMatchObject({
      applied: true,
    });
    expect(installManagedPluginMock).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ source: "git", spec }),
      }),
    );
    const audit = readLastAuditEntry();
    expect(JSON.stringify(audit)).not.toContain("SYNTHETIC_AUDIT_CREDENTIAL");
    expect(audit).toMatchObject({
      details: { spec: expect.stringContaining("github.com/example/plugin.git@main") },
    });
  });

  it.each([
    [true, "https://example.test/plugin.tgz", "not local paths or archive URLs"],
    [false, "git:file:///tmp/plugin.git", "requires a remote package source"],
  ] as const)(
    "rejects spec %s/%s without exiting, reading config, or writing",
    async (approved, spec, error) => {
      mockConfig.readConfigFileSnapshot.mockClear();
      vi.spyOn(runtime, "error");
      vi.spyOn(runtime, "exit");

      await expect(run({ kind: "plugin-install", spec }, { approved })).rejects.toThrow(error);

      expect(runtime.error).not.toHaveBeenCalled();
      expect(runtime.exit).not.toHaveBeenCalled();
      expect(installManagedPluginMock).not.toHaveBeenCalled();
      expect(mockConfig.readConfigFileSnapshot).not.toHaveBeenCalled();
    },
  );

  it("uninstalls a non-route plugin only after approval and audits the write", async () => {
    const operation = { kind: "plugin-uninstall", pluginId: "openclaw-demo" } as const;
    const plan = await run(operation);
    expect(plan).toMatchObject({
      applied: false,
      message: "Plan: uninstall plugin openclaw-demo. Say yes to apply.",
    });
    expect(runPluginUninstallCommand).not.toHaveBeenCalled();

    const beforePersistentApply = vi.fn();
    const result = await run(operation, { approved: true, beforePersistentApply });
    expect(result.applied).toBe(true);
    expect(runPluginUninstallCommand).toHaveBeenCalledWith(
      ["openclaw-demo"],
      { approvedPluginId: "openclaw-demo", beforePersistentApply },
      expect.anything(),
    );
    expect(loggedOutput()).toContain("[openclaw] done: plugin.uninstall");
    expect(loggedOutput()).toContain("Restart the Gateway to apply plugin changes.");
  });

  it("refuses plugin uninstall when it cannot prove inference survives", async () => {
    mockConfig.missing();

    const result = await run(
      { kind: "plugin-uninstall", pluginId: "openclaw-demo" },
      { approved: true },
    );
    expect(result).toMatchObject({ applied: false });
    expect(runPluginUninstallCommand).not.toHaveBeenCalled();
    expect(loggedOutput()).toContain("could remove the provider behind");
    expect(loggedOutput()).toContain("openclaw plugins uninstall openclaw-demo");
  });
});
