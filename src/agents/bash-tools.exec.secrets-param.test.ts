import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { looksLikeSecretSentinel } from "../secrets/sentinel.js";
import { refreshSecretStoreOnRequestState } from "../secrets/store/secret-store-on-request-state.js";
import * as secretStore from "../secrets/store/secret-store.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { createOperationalRunInstanceRef } from "./admitted-run-context.js";
import type { CapturedEnvironment } from "./bash-tools.exec-env.test-support.js";
import { createExecSchema } from "./bash-tools.schemas.js";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    egressActive: false,
    restrictsTraffic: false,
    gatewayParams: [] as CapturedEnvironment[],
    nodeHostParams: [] as CapturedEnvironment[],
    spawnInputs: [] as Array<{ env?: Record<string, string> }>,
    proxyBindings: [] as Array<Array<{ name: string }>>,
  },
}));

vi.mock("../plugins/hook-runner-global.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/hook-runner-global.js")>()),
  getGlobalHookRunner: () => null,
}));
// mock-isolation: Record synthetic proxy bindings without starting a credential-bearing proxy.
vi.mock("../secrets/egress-proxy/registry.js", () => ({
  secretEgressProxyRestrictsTraffic: () => mocks.restrictsTraffic,
  isSecretEgressProxyActive: () => mocks.egressActive,
  registerSecretEgressProxyProcess: (bindings: Array<{ name: string }>) => {
    mocks.proxyBindings.push(bindings);
    return { revoke: () => {}, env: { HTTPS_PROXY: "http://proxy.invalid" } };
  },
}));
// mock-isolation: Keep the host login shell out of secret-store environment fixtures.
vi.mock("../infra/shell-env.js", async () =>
  (await import("./bash-tools.exec-env.test-support.js")).shellEnvironmentMock(),
);
// mock-isolation: Capture Gateway execution parameters without running host commands.
vi.mock("./bash-tools.exec-host-gateway.js", async () =>
  (await import("./bash-tools.exec-env.test-support.js")).gatewayEnvironmentMock(mocks),
);
// mock-isolation: Capture node execution parameters without contacting a node.
vi.mock("./bash-tools.exec-host-node.js", async () =>
  (await import("./bash-tools.exec-env.test-support.js")).nodeEnvironmentMock(mocks),
);
// mock-isolation: Record secret-bearing spawn inputs without launching subprocesses.
vi.mock("../process/supervisor/index.js", async () =>
  (await import("./bash-tools.exec-env.test-support.js")).supervisorEnvironmentMock(mocks),
);

let createExecTool: typeof import("./bash-tools.exec-run.js").createExecTool;
const tempDirs = createTempDirTracker();

beforeAll(async () => {
  ({ createExecTool } = await import("./bash-tools.exec-run.js"));
});

beforeEach(() => {
  vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("openclaw-exec-secrets-"));
  vi.stubEnv("HTTPS_PROXY", undefined);
  mocks.egressActive = false;
  mocks.restrictsTraffic = false;
  mocks.gatewayParams.length = 0;
  mocks.nodeHostParams.length = 0;
  mocks.spawnInputs.length = 0;
  mocks.proxyBindings.length = 0;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeOpenClawStateDatabaseAsync();
  vi.unstubAllEnvs();
  tempDirs.cleanup();
});

function write(
  name: string,
  options: { kind?: "env" | "secret"; injection?: "always" | "on-request"; hosts?: string[] } = {},
) {
  const kind = options.kind ?? "env";
  return secretStore.writeSecretStoreEntry({
    scope: { kind: "team" },
    name,
    value: `${name.toLowerCase()}-value`,
    kind,
    injection: options.injection ?? "on-request",
    ...(kind === "secret" ? { allowedHosts: options.hosts ?? ["api.example.test"] } : {}),
    updatedBy: "test",
  });
}

const gatewayTool = () =>
  createExecTool({
    host: "gateway",
    security: "full",
    ask: "off",
    operationalRunInstance: createOperationalRunInstanceRef("secrets-run"),
  });

type ExecParams = Parameters<ReturnType<typeof gatewayTool>["execute"]>[1];
const run = async (params: Partial<ExecParams>, tool = gatewayTool()) => {
  await tool.execute("exec", { command: "echo ok", yieldMs: 120_000, ...params } as ExecParams);
  return mocks.spawnInputs.at(-1)?.env ?? {};
};
const boundNames = () => mocks.proxyBindings.map((bindings) => bindings.map(({ name }) => name));

it("adds only the named on-request entries, beside the always-injected ones", async () => {
  await write("ALWAYS_REGION", { injection: "always" });
  await write("NAMED_REGION");
  for (const params of [{}, { secrets: [] }]) {
    const env = await run(params);
    expect(env.ALWAYS_REGION).toBe("always_region-value");
    expect(env.NAMED_REGION).toBeUndefined();
  }
  const env = await run({ secrets: ["NAMED_REGION", "ALWAYS_REGION"] });
  expect(env).toMatchObject({
    ALWAYS_REGION: "always_region-value",
    NAMED_REGION: "named_region-value",
  });
  expect(mocks.gatewayParams.at(-1)?.requestedEnv).toMatchObject({
    ALWAYS_REGION: "always_region-value",
    NAMED_REGION: "named_region-value",
  });
  const overridden = await run({ secrets: ["NAMED_REGION"], env: { NAMED_REGION: "literal" } });
  expect(overridden.NAMED_REGION).toBe("literal");
});

it("leaves the proxy off for a command that receives no protected entry", async () => {
  mocks.egressActive = true;
  await write("NAMED_KEY", { kind: "secret" });
  const plain = await run({});
  expect(plain.HTTPS_PROXY).toBeUndefined();
  expect(plain.NAMED_KEY).toBeUndefined();
  expect(mocks.proxyBindings).toEqual([]);
  const named = await run({ secrets: ["NAMED_KEY"] });
  expect(named.HTTPS_PROXY).toBe("http://proxy.invalid");
  expect(looksLikeSecretSentinel(named.NAMED_KEY ?? "")).toBe(true);
  expect(boundNames()).toEqual([["NAMED_KEY"]]);
});

it("keeps the proxy when a command asks for it, though it names no protected entry", async () => {
  mocks.egressActive = true;
  await write("NAMED_KEY", { kind: "secret" });
  const asked = await run({ secretProxy: true });
  expect(asked.HTTPS_PROXY).toBe("http://proxy.invalid");
  expect(asked.NAMED_KEY).toBeUndefined();
  expect(boundNames()).toEqual([[]]);
});

it("keeps the proxy for every command while no protected entry is on request", async () => {
  mocks.egressActive = true;
  await write("NAMED_REGION");
  expect((await run({})).HTTPS_PROXY).toBe("http://proxy.invalid");
  expect(boundNames()).toEqual([[]]);
});

it("keeps the proxy when the only protected entry on request could never be delivered", async () => {
  mocks.egressActive = true;
  await write("CONFIG_TOKEN", { kind: "secret", hosts: [] });
  expect((await run({})).HTTPS_PROXY).toBe("http://proxy.invalid");
  expect(boundNames()).toEqual([[]]);
});

it("keeps the proxy under a traffic allowlist even with nothing bound", async () => {
  mocks.egressActive = true;
  mocks.restrictsTraffic = true;
  await write("NAMED_KEY", { kind: "secret" });
  expect((await run({})).HTTPS_PROXY).toBe("http://proxy.invalid");
  expect(boundNames()).toEqual([[]]);
});

it("binds always-injected protected entries first and named ones beside them", async () => {
  mocks.egressActive = true;
  await write("ALWAYS_KEY", { kind: "secret", injection: "always" });
  await write("NAMED_KEY", { kind: "secret" });
  await run({});
  await run({ secrets: ["NAMED_KEY", "ALWAYS_KEY"] });
  expect(boundNames()).toEqual([["ALWAYS_KEY"], ["ALWAYS_KEY", "NAMED_KEY"]]);
});

it.each([
  [
    "an unknown name",
    { secrets: ["MISSING_KEY"] },
    "no stored secret or env entry named MISSING_KEY",
  ],
  ["a protected entry without hosts", { secrets: ["BARE_KEY"] }, "has no allowed hosts"],
  [
    "secretProxy=false with a protected name",
    { secrets: ["NAMED_KEY"], secretProxy: false },
    "secretProxy=false gives the command no protected secrets",
  ],
  ["a value instead of a name", { secrets: ["sk-live-1234"] }, "not values"],
  [
    "too many names",
    { secrets: Array.from({ length: 33 }, (_, index) => `NAME_${index}`) },
    "at most 32",
  ],
] as const)("rejects %s before anything runs", async (_label, params, message) => {
  mocks.egressActive = true;
  await write("NAMED_KEY", { kind: "secret" });
  await write("BARE_KEY", { kind: "secret", hosts: [] });
  await expect(run(params as unknown as Partial<ExecParams>)).rejects.toThrow(message);
  expect(mocks.spawnInputs).toEqual([]);
});

it("counts names as the tool schema does, up to 32 as given", async () => {
  await write("NAMED_REGION");
  const repeated = (length: number) => ({ secrets: Array.from({ length }, () => "NAMED_REGION") });
  const env = await run(repeated(32));
  expect(env.NAMED_REGION).toBe("named_region-value");
  await expect(run(repeated(33))).rejects.toThrow("at most 32");
  const limit = Array.from({ length: 32 }, (_, index) => `NAME_${index}`);
  await expect(run({ secrets: limit })).rejects.toThrow(
    "no stored secret or env entry named NAME_0",
  );
});

it("rejects a protected name while the proxy is off and any name on a node", async () => {
  await write("NAMED_KEY", { kind: "secret" });
  await expect(run({ secrets: ["NAMED_KEY"] })).rejects.toThrow("needs the secret egress proxy");
  const node = createExecTool({ host: "node", security: "full", ask: "off" });
  await expect(run({ secrets: ["NAMED_KEY"] }, node)).rejects.toThrow("only on the Gateway host");
  expect(mocks.spawnInputs).toEqual([]);
  expect(mocks.nodeHostParams).toEqual([]);
});

it("reads a named entry saved after the run's first command, keeping the run's snapshot", async () => {
  await write("EARLY_REGION");
  const tool = gatewayTool();
  await run({}, tool);
  await write("LATE_REGION");
  await write("LATE_ALWAYS", { injection: "always" });
  await secretStore.writeSecretStoreEntry({
    scope: { kind: "team" },
    name: "EARLY_REGION",
    value: "rotated",
    kind: "env",
    updatedBy: "test",
  });
  const env = await run({ secrets: ["LATE_REGION", "EARLY_REGION"] }, tool);
  expect(env.LATE_REGION).toBe("late_region-value");
  expect(env.EARLY_REGION).toBe("early_region-value");
  expect(env.LATE_ALWAYS).toBeUndefined();
});

describe("exec schema", () => {
  const offers = (defaults: Parameters<typeof createExecSchema>[0]) =>
    "secrets" in createExecSchema(defaults).properties;

  it("advertises secrets only while a deliverable entry is on request", async () => {
    mocks.egressActive = true;
    await refreshSecretStoreOnRequestState();
    expect(offers({ host: "gateway" })).toBe(false);
    await write("CONFIG_TOKEN", { kind: "secret", hosts: [] });
    await refreshSecretStoreOnRequestState();
    expect(offers({ host: "gateway" })).toBe(false);
    await write("NAMED_KEY", { kind: "secret" });
    await refreshSecretStoreOnRequestState();
    expect(offers({ host: "gateway" })).toBe(true);
    expect(offers({ host: "node" })).toBe(false);
    mocks.egressActive = false;
    expect(offers({ host: "gateway" })).toBe(false);
    await write("NAMED_REGION");
    await refreshSecretStoreOnRequestState();
    expect(offers({ host: "gateway" })).toBe(true);
    await secretStore.updateSecretStoreInjection({
      scope: { kind: "team" },
      name: "NAMED_REGION",
      injection: "always",
      updatedBy: "test",
    });
    await refreshSecretStoreOnRequestState();
    expect(offers({ host: "gateway" })).toBe(false);
  });

  it("does not advertise secrets for an entry the run may not receive", async () => {
    mocks.egressActive = true;
    const config = {
      gateway: {
        controlUi: {
          github: { token: { source: "store", provider: "default", id: "GH_STORE_TOKEN" } },
        },
      },
    } satisfies OpenClawConfig;
    await write("GH_STORE_TOKEN", { kind: "secret" });
    await refreshSecretStoreOnRequestState();
    expect(offers({ host: "gateway" })).toBe(true);
    expect(offers({ host: "gateway", config })).toBe(false);
    await write("GH_STORE_TOKEN");
    await refreshSecretStoreOnRequestState();
    expect(offers({ host: "gateway" })).toBe(true);
    expect(offers({ host: "gateway", config })).toBe(false);
    await write("NAMED_REGION");
    await refreshSecretStoreOnRequestState();
    expect(offers({ host: "gateway", config })).toBe(true);
  });

  it.each([
    ["tool policy denies exec", { tools: { deny: ["exec"] } }],
    ["exec runs on a node", { tools: { exec: { host: "node" } } }],
  ] satisfies Array<[string, OpenClawConfig]>)(
    "leaves the store unread while %s",
    async (_label, config) => {
      const { createOpenClawCodingToolsAsync } = await import("./agent-tools.js");
      await write("NAMED_REGION");
      const listed = vi.spyOn(secretStore, "listOnRequestSecretStoreEntries");
      const values = vi.spyOn(secretStore, "readSecretStoreExecEnvironment");
      await createOpenClawCodingToolsAsync({ config });
      expect(listed).not.toHaveBeenCalled();
      expect(values).not.toHaveBeenCalled();
    },
  );

  it("advertises secrets in a run that has no store watcher", async () => {
    const { createOpenClawCodingToolsAsync } = await import("./agent-tools.js");
    await refreshSecretStoreOnRequestState();
    await write("NAMED_REGION");
    const tools = await createOpenClawCodingToolsAsync({ config: {} });
    const exec = tools.find((tool) => tool.name === "exec");
    expect(exec?.parameters).toMatchObject({ properties: { secrets: { type: "array" } } });
  });
});
