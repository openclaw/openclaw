/* @vitest-environment node */
import type { ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import type { JsonTestResults } from "vitest/node";
import type { VitestReportCapture } from "../scripts/lib/vitest-report-capture.mts";
import { createVitestWorkerRun } from "../scripts/lib/vitest-worker-run.mts";
import { resolveTestNodeExecPath } from "../src/test-utils/node-process.js";
import { runVitestShutdownCommand } from "./helpers/vitest-shutdown-command.ts";
import { agentReaderFixtureFiles } from "./non-isolated-runner.agent-reader-fixtures.ts";
import { authOwnershipFixtureFiles } from "./non-isolated-runner.auth-fixtures.ts";
import { controllerStorageFixtureFiles } from "./non-isolated-runner.controller-fixtures.ts";
import { domResourceFixtureFiles } from "./non-isolated-runner.dom-fixtures.ts";
import {
  createRunnerFixtureEnv,
  withRunnerFixture,
} from "./non-isolated-runner.fixture-support.ts";
import { gatewayWorkerLifetimeFixtureFiles } from "./non-isolated-runner.gateway-lifecycle-fixtures.ts";
import { mcpManagerFixtureFiles } from "./non-isolated-runner.mcp-fixtures.ts";
import { mockResolutionFixtureFiles } from "./non-isolated-runner.mock-resolution-fixtures.ts";
import { placementAdmissionFixtureFiles } from "./non-isolated-runner.placement-fixtures.ts";
import { solidFixtureFiles } from "./non-isolated-runner.solid-fixtures.ts";
import { testApiLifecycleFixtureFiles } from "./non-isolated-runner.test-api-fixtures.ts";
import { transportHostFixtureFiles } from "./non-isolated-runner.transport-host-fixtures.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const sequencerSource = `import { BaseSequencer } from "vitest/node";
class AlphabeticalSequencer extends BaseSequencer {
  override async sort(files: Parameters<BaseSequencer["sort"]>[0]) {
    return [...files].sort((a, b) => a.moduleId.localeCompare(b.moduleId));
  }
}`;
const gatewayProjects = [
  ["threads", "gateway-worker-lifetimes", "vitest.gateway-core.config.ts", "threads"],
  [
    "provenance",
    "gateway-provenance-lifetimes",
    "vitest.gateway-database-workers.config.ts",
    "forks",
  ],
] as const;
const lifecycleMarkers = ["producer", "observer"].flatMap((generation) =>
  ["afterAll", "resource teardown"].map(
    (phase) => `test API lifecycle: ${generation} ${phase} passed`,
  ),
);

function childEnv(): NodeJS.ProcessEnv {
  const env = createRunnerFixtureEnv();
  delete env.FORCE_COLOR;
  env.NO_COLOR = "1";
  delete env.OPENCLAW_SKIP_CHANNELS;
  delete env.OPENCLAW_SKIP_CRON;
  delete env.OPENCLAW_TEST_MINIMAL_GATEWAY;
  delete env.OPENCLAW_GATEWAY_TOKEN;
  delete env.OPENCLAW_SKIP_PROVIDERS;
  delete env.OPENCLAW_DISABLE_BUNDLED_PLUGINS;
  return env;
}

const fixtureWorkers = createVitestWorkerRun(
  childEnv(),
  undefined,
  undefined,
  resolveTestNodeExecPath(),
);
afterAll(() => fixtureWorkers.dispose());
try {
  await fixtureWorkers.prepare();
} catch (error) {
  await fixtureWorkers.dispose();
  throw error;
}

function documentFocusFixtureFiles(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const shadowDepth of [0, 1, 2]) {
    for (const detachEarly of [false, true]) {
      const prefix = `10-focus-${shadowDepth}-${detachEarly}`;
      files[`${prefix}-a-producer.test.ts`] = `
/* @vitest-environment jsdom */
import { afterEach, expect, it } from "vitest";
let wrapper: HTMLDivElement;
afterEach(() => {
  if (${detachEarly}) wrapper.remove();
});
it("establishes native focus before file cleanup", () => {
  const previous = document.body.appendChild(document.createElement("input"));
  // Initialize selector focus tracking before dispatching native focus events.
  previous.matches(":focus-visible");
  previous.focus();
  expect(previous.matches(":focus-visible")).toBe(true);
  previous.remove();
  wrapper = document.createElement("div");
  document.body.append(wrapper);
  let parent: Element | ShadowRoot = wrapper;
  for (let depth = 0; depth < ${shadowDepth}; depth++) {
    const host = document.createElement("div");
    parent.append(host);
    parent = host.attachShadow({ mode: "open" });
  }
  const button = document.createElement("button");
  parent.append(button);
  button.focus();
  expect(document.activeElement).toBe(wrapper.firstElementChild);
  document.body.className = "file-owned";
  document.body.style.display = "none";
  document.body.tabIndex = 7;
  const style = document.createElement("style");
  style.id = "${prefix}";
  document.head.append(style);
});
`;
      files[`${prefix}-b-observer.test.ts`] = `
/* @vitest-environment jsdom */
import { expect, it } from "vitest";
it("starts with an empty, attribute-free body and native default focus", () => {
  expect(document.body.childNodes).toHaveLength(0);
  expect(document.body.getAttributeNames()).toEqual([]);
  expect(document.activeElement).toBe(document.body);
  const resetHasFocus = document.hasFocus();
  const marker = document.body.appendChild(document.createElement("button"));
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
  marker.focus();
  expect(marker.matches(":focus-visible")).toBe(true);
  expect(resetHasFocus).toBe(false);
  const style = document.getElementById("${prefix}");
  expect(style).not.toBeNull();
  style?.remove();
});
`;
    }
  }
  return files;
}

function fixtureFiles(fixtureRoot: string): Record<string, string> {
  const sourcePath = (name: string) => JSON.stringify(path.join(repoRoot, "src", name));
  const payloadImports = `import { createRequire } from "node:module";
import { expectCollected, expectLiveObjects } from ${sourcePath("test-utils/retention.ts")};
const { ManualPayload, AutoPayload, manualRefs, autoRefs } = createRequire(import.meta.url)("./mock-payloads.cjs");`;

  return {
    "runner.ts": `import Runner from ${JSON.stringify(path.join(repoRoot, "test", "non-isolated-runner.ts"))};
import { expect, vi, type RunnerTestFile } from "vitest";
const resetModules = vi.resetModules;
export default class FixtureRunner extends Runner {
  private readonly domImport = Promise.withResolvers<void>();
  private readonly domCollection = Promise.withResolvers<void>();

  override async onCollectStart(file: RunnerTestFile) {
    const held = file.filepath.endsWith("09-j-test-api-mock-only.test.ts");
    // Reproduce Vitest's unawaited queue notification without a real timer.
    if (held) await this.domImport.promise;
    super.onCollectStart(file);
    if (held) this.domCollection.resolve();
  }

  override async importFile(...args: Parameters<Runner["importFile"]>) {
    try {
      return await super.importFile(...args);
    } finally {
      if (args[1] === "collect" && args[0].endsWith("09-j-test-api-mock-only.test.ts")) {
        this.domImport.resolve();
        await this.domCollection.promise;
      }
    }
  }

  override async onAfterRunFiles(files: RunnerTestFile[]) {
    const generation = files.some(file => file.filepath.endsWith("99-mcp-b-retained-owner.test.ts"))
      ? "?mcp-retirement-generation"
      : undefined;
    const cleanup = generation
      ? (await import(${JSON.stringify(path.join(repoRoot, "test", "non-isolated-runner.ts"))} + generation)).default.prototype.onAfterRunFiles
      : Runner.prototype.onAfterRunFiles;
    await cleanup.call(this, files);
    expect(vi.resetModules, "file cleanup restores the native module reset").toBe(resetModules);
    if (files.some(file => file.filepath.includes("00-resource-free-"))) {
      for (const name of ["agentDatabaseReaders", "agentDatabaseAsyncResources"]) {
        expect(Object.hasOwn(globalThis, Symbol.for("openclaw." + name)), "empty file cleanup must not initialize " + name).toBe(false);
      }
    }
  }
}
`,
    "00-cold-mock.test.ts": `import path from "node:path";
import { expect, it, vi } from "vitest";
const root = path.join(path.parse(process.cwd()).root, "__openclaw_runner_cold__");
const readPackage = (file: string) => {
  if (file === path.join(root, "package.json")) return '{"name":"openclaw"}';
  throw new Error("ENOENT");
};
vi.mock(${sourcePath("infra/openclaw-root.fs.runtime.ts")}, () => ({
  openClawRootFsSync: { readFileSync: readPackage },
  openClawRootFs: { readFile: async (file: string) => readPackage(file) },
}));
it("applies the first file's mock before loading its production importer", async () => {
  const { resolveOpenClawPackageRootSync, resolveOpenClawPackageRoot } =
    await import(${sourcePath("infra/openclaw-root.ts")});
  expect(resolveOpenClawPackageRootSync({ cwd: root })).toBe(root);
  await expect(resolveOpenClawPackageRoot({ cwd: root })).resolves.toBe(root);
});
`,
    "00-resource-free-node.test.ts": `/* @vitest-environment node */
import { expect, it } from "vitest";
it("runs a node file without initializing agent database owners", () => {
  for (const name of ["agentDatabaseReaders", "agentDatabaseAsyncResources"]) {
    expect(Object.hasOwn(globalThis, Symbol.for("openclaw." + name))).toBe(false);
  }
});
`,
    "00-resource-free-jsdom.test.ts": `/* @vitest-environment jsdom */
import { expect, it } from "vitest";
it("runs a jsdom file without initializing agent database owners", () => {
  for (const name of ["agentDatabaseReaders", "agentDatabaseAsyncResources"]) {
    expect(Object.hasOwn(globalThis, Symbol.for("openclaw." + name))).toBe(false);
  }
});
`,
    "01-dep.ts": 'export function flavor(): string {\n  return "real";\n}\n',
    "01-mid.ts": `import { flavor } from "./01-dep.js";
export function describeFlavor(): string {
  return \`flavor:\${flavor()}\`;
}
`,
    "01-a-crash.test.ts": `import "./01-mid.js";
import { expect } from "vitest";
await import(${sourcePath("logging/secret-redaction-registry.ts")});
expect(Object.hasOwn(globalThis, Symbol.for("openclaw.secretRedactionRegistryTestApi"))).toBe(true);
await import(${sourcePath("logging/diagnostic-run-activity.ts")});
throw new Error("synthetic collect failure");
`,
    "01-b-mock.test.ts": `import { expect, it, vi } from "vitest";
vi.mock("./01-dep.js", () => ({ flavor: () => "mocked" }));
const { describeFlavor } = await import("./01-mid.js");
it("applies mocks after a sibling collection failure", () => {
  expect(Object.hasOwn(globalThis, Symbol.for("openclaw.secretRedactionRegistryTestApi"))).toBe(false);
  expect(Object.hasOwn(globalThis, Symbol.for("openclaw.diagnosticRunActivityTestApi"))).toBe(false);
  expect(describeFlavor()).toBe("flavor:mocked");
});
`,
    "02-a-gateway-env.test.ts": `import ${sourcePath("gateway/test-helpers.mocks.ts")};
import { expect, it } from "vitest";
it("seeds gateway helper env", () => {
  expect(process.env.OPENCLAW_SKIP_CHANNELS).toBe("1");
  expect(process.env.OPENCLAW_SKIP_CRON).toBe("1");
});
`,
    "02-b-gateway-env.test.ts": `import { expect, it } from "vitest";
it("restores gateway helper env", () => {
  expect(process.env.OPENCLAW_SKIP_CHANNELS).toBeUndefined();
  expect(process.env.OPENCLAW_SKIP_CRON).toBeUndefined();
});
`,
    "02-c-agent-env.test.ts": `import { setTestEnvValue } from ${sourcePath("test-utils/env.ts")};
import { expect, it, vi } from "vitest";
it("leaves agent selectors for file-completion env unstub", () => {
  expect(process.env.HOME).toBe(process.env.OPENCLAW_TEST_HOME);
  expect(process.env.OPENCLAW_TEST_HOME).toBeTruthy();
  for (const key of ["OPENCLAW_AGENT_DIR", "PI_CODING_AGENT_DIR"]) {
    setTestEnvValue(key, \`/tmp/inherited-\${key}\`);
    vi.stubEnv(key, undefined);
    expect(process.env[key]).toBeUndefined();
  }
});
`,
    "02-d-agent-env.test.ts": `import { expect, it } from "vitest";
it("clears restored agent selectors before the next file", () => {
  expect(process.env.HOME).toBe(process.env.OPENCLAW_TEST_HOME);
  expect(process.env.OPENCLAW_AGENT_DIR).toBeUndefined();
  expect(process.env.PI_CODING_AGENT_DIR).toBeUndefined();
});
`,
    "02-e-gateway-suite-env.test.ts": `import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { installGatewayTestHooks } from ${sourcePath("gateway/test-helpers.server.ts")};
beforeAll(() => vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "outer-fixture-token"));
afterAll(() => {
  expect(process.env.OPENCLAW_GATEWAY_TOKEN).toBe("outer-fixture-token");
});
describe("Gateway suite", () => {
  installGatewayTestHooks({ scope: "suite", prepareServer: false });
  it("temporarily overrides the Gateway suite modes", () => {
    for (const key of ["OPENCLAW_TEST_MINIMAL_GATEWAY", "OPENCLAW_SKIP_PROVIDERS", "OPENCLAW_DISABLE_BUNDLED_PLUGINS"]) {
      expect(process.env[key]).toBe("1");
      vi.stubEnv(key, "0");
    }
  });
});
`,
    "02-f-gateway-suite-env.test.ts": `import { expect, it } from "vitest";
it("restores the environment before the next file after a Gateway suite override", () => {
  expect(process.env.OPENCLAW_TEST_MINIMAL_GATEWAY).toBeUndefined();
  expect(process.env.OPENCLAW_GATEWAY_TOKEN).toBeUndefined();
  expect(process.env.OPENCLAW_SKIP_PROVIDERS).toBeUndefined();
  expect(process.env.OPENCLAW_DISABLE_BUNDLED_PLUGINS).toBeUndefined();
  expect(process.env.OPENCLAW_SKIP_CHANNELS).toBeUndefined();
  expect(process.env.OPENCLAW_SKIP_CRON).toBeUndefined();
});
`,
    "03-a-runtime-store.test.ts": `import { createPluginRuntimeStore } from ${sourcePath("plugin-sdk/runtime-store.ts")};
import { expect, it } from "vitest";
const store = createPluginRuntimeStore({ pluginId: "fixture", errorMessage: "missing" });
it("seeds a named runtime slot", () => {
  store.setRuntime({ source: "first-file" });
  expect(store.getRuntime()).toEqual({ source: "first-file" });
});
`,
    "03-b-runtime-store.test.ts": `import { createPluginRuntimeStore } from ${sourcePath("plugin-sdk/runtime-store.ts")};
import { expect, it } from "vitest";
const store = createPluginRuntimeStore({ pluginId: "fixture", errorMessage: "missing" });
it("clears named runtime slots", () => {
  expect(store.tryGetRuntime()).toBeNull();
});
`,
    "04-a-session-suspension.test.ts": `import { fenceSessionSuspensionWritesForGatewayShutdown } from ${sourcePath("agents/session-suspension.ts")};
import { expect, it } from "vitest";
const testApi = (globalThis as Record<PropertyKey, { isSessionSuspensionWriteCleanupActiveForTest(): boolean }>)[Symbol.for("openclaw.sessionSuspensionTestApi")];
it("seeds the session suspension shutdown fence", () => {
  fenceSessionSuspensionWritesForGatewayShutdown();
  expect(testApi?.isSessionSuspensionWriteCleanupActiveForTest()).toBe(true);
});
`,
    "04-b-session-suspension.test.ts": `import ${sourcePath("agents/session-suspension.ts")};
import { expect, it } from "vitest";
const testApi = (globalThis as Record<PropertyKey, { isSessionSuspensionWriteCleanupActiveForTest(): boolean }>)[Symbol.for("openclaw.sessionSuspensionTestApi")];
it("clears the session suspension shutdown fence", () => {
  expect(testApi?.isSessionSuspensionWriteCleanupActiveForTest()).toBe(false);
});
`,
    "04-c-gateway-admission.test.ts": `import { beginGatewayRootWorkAdmissionWhenOpen, captureGatewayRootWorkAdmissionContinuationScope, getActiveGatewayRootWorkCount, tryBeginGatewayRootWorkAdmission, tryBeginGatewaySuspendAdmission } from ${sourcePath("process/gateway-work-admission.ts")};
import { expect, it } from "vitest";
it("seeds file-owned gateway admission and a suspended waiter", async () => {
  const admission = tryBeginGatewayRootWorkAdmission();
  if (!admission) throw new Error("expected gateway root admission");
  const continuation = await admission.run(async () => captureGatewayRootWorkAdmissionContinuationScope());
  expect(continuation).not.toBeNull();
  const suspension = tryBeginGatewaySuspendAdmission(() => {});
  if (!suspension?.commit()) throw new Error("expected prepared suspension");
  const pending = beginGatewayRootWorkAdmissionWhenOpen();
  void pending.catch(() => {});
  (globalThis as Record<PropertyKey, unknown>)[Symbol.for("fixture.gatewayAdmission")] = { continuation, pending };
  expect(getActiveGatewayRootWorkCount()).toBe(1);
});
`,
    "04-d-gateway-admission.test.ts": `import { getActiveGatewayRootWorkCount, isGatewayRestartDraining, tryBeginGatewayRootWorkAdmission, type GatewayRootWorkAdmissionContinuationScope } from ${sourcePath("process/gateway-work-admission.ts")};
import { expect, it } from "vitest";
it("retires gateway admission before the next file", async () => {
  const state = globalThis as Record<PropertyKey, unknown>;
  const key = Symbol.for("fixture.gatewayAdmission");
  const prior = state[key] as { continuation: GatewayRootWorkAdmissionContinuationScope; pending: Promise<unknown> } | undefined;
  delete state[key];
  expect(getActiveGatewayRootWorkCount()).toBe(0);
  expect(isGatewayRestartDraining()).toBe(false);
  if (!prior?.continuation) throw new Error("expected prior gateway continuation");
  await expect(prior.pending).rejects.toMatchObject({ name: "GatewayDrainingError" });
  await expect(prior.continuation.run(async () => true)).rejects.toThrow("no longer active");
  const admission = tryBeginGatewayRootWorkAdmission();
  expect(admission).not.toBeNull();
  admission?.release();
});
`,
    "05-a-agent-run.test.ts": `import { getActiveGatewayRootWorkCount, markGatewayRestartDraining, tryBeginGatewayRootWorkAdmission } from ${sourcePath("process/gateway-work-admission.ts")};
import { getAgentRunContext, registerAgentRunContext } from ${sourcePath("infra/agent-run-registry.ts")};
import { emitAgentEvent, onAgentEvent } from ${sourcePath("infra/agent-events.ts")};
import { listActiveSessionsForShutdown, noteActiveSessionForShutdown } from ${sourcePath("gateway/active-sessions-shutdown-tracker.ts")};
import { createReplyOperation } from ${sourcePath("sessions/session-controller.operation.ts")};
import { waitForSessionRunIdle } from ${sourcePath("sessions/session-controller.wait.ts")};
import ${sourcePath("sessions/session-controller.stop.ts")};
import { expect, it } from "vitest";
it("seeds process-global run contexts", async () => {
  expect(tryBeginGatewayRootWorkAdmission()).not.toBeNull();
  expect(getActiveGatewayRootWorkCount()).toBe(1);
  markGatewayRestartDraining();
  noteActiveSessionForShutdown({ sessionKey: "session-a", sessionId: "session-a", storePath: "/tmp/fixture.sqlite", agentId: "main" });
  expect(listActiveSessionsForShutdown()).toHaveLength(1);
  registerAgentRunContext("unrelated-run-a", { sessionKey: "session-a" });
  registerAgentRunContext("unrelated-run-b", { sessionKey: "session-b" });
  registerAgentRunContext("reused-run", { sessionKey: "reused-session" });
  let sequence;
  const unsubscribe = onAgentEvent((event) => { sequence = event.seq; });
  emitAgentEvent({ runId: "reused-run", stream: "assistant", data: {} });
  unsubscribe();
  expect(getAgentRunContext("unrelated-run-a")).toBeDefined();
  expect(getAgentRunContext("unrelated-run-b")).toBeDefined();
  expect(sequence).toBe(1);
  const operation = createReplyOperation({ sessionKey: "agent:main:runner-waiter", sessionId: "runner-waiter", resetTriggered: false });
  operation.attachBackend({ kind: "embedded", cancel() { operation.complete(); } });
  operation.setPhase("running");
  const outcomes: boolean[] = [];
  void waitForSessionRunIdle(operation.key, null).then(ended => outcomes.push(ended));
  Reflect.set(globalThis, Symbol.for("fixture.replyRunWaiter"), { operation, outcomes });
  await Promise.resolve();
  expect(outcomes).toEqual([]);
});
`,
    "05-b-agent-run.test.ts": `import { getActiveGatewayRootWorkCount, tryBeginGatewayRootWorkAdmission } from ${sourcePath("process/gateway-work-admission.ts")};
import { clearAgentRunContext, getAgentRunContext, registerAgentRunContext, sweepStaleRunContexts } from ${sourcePath("infra/agent-run-registry.ts")};
import { emitAgentEvent, onAgentEvent } from ${sourcePath("infra/agent-events.ts")};
import { listActiveSessionsForShutdown } from ${sourcePath("gateway/active-sessions-shutdown-tracker.ts")};
import { isSessionRunActiveForKey } from ${sourcePath("sessions/session-controller.queries.ts")};
import { expect, it } from "vitest";
it("clears agent run registry state", () => {
  const key = Symbol.for("fixture.replyRunWaiter");
  const prior = Reflect.get(globalThis, key);
  try {
    expect(prior?.outcomes).toEqual([true]);
    expect(isSessionRunActiveForKey("agent:main:runner-waiter")).toBe(false);
  } finally {
    prior?.operation.complete();
    Reflect.deleteProperty(globalThis, key);
  }
  expect(getActiveGatewayRootWorkCount()).toBe(0);
  const admission = tryBeginGatewayRootWorkAdmission();
  expect(admission).not.toBeNull();
  admission?.release();
  expect(listActiveSessionsForShutdown()).toEqual([]);
  registerAgentRunContext("reused-run", { sessionKey: "reused-session" });
  let sequence;
  const unsubscribe = onAgentEvent((event) => { sequence = event.seq; });
  emitAgentEvent({ runId: "reused-run", stream: "assistant", data: {} });
  unsubscribe();
  expect(sequence).toBe(1);
  clearAgentRunContext("reused-run");
  registerAgentRunContext("target-run", { sessionKey: "target-session" });
  expect(sweepStaleRunContexts(-1)).toBe(1);
  expect(getAgentRunContext("target-run")).toBeUndefined();
});
`,
    "06-a-console-routing.test.ts": `import { enableConsoleCapture, routeLogsToStderr } from ${sourcePath("logging/console.ts")};
import { loggingState } from ${sourcePath("logging/state.ts")};
import { expect, it } from "vitest";
it("latches console capture and stderr routing", () => {
  const native = console.error;
  const warningListeners = process.listeners("warning");
  routeLogsToStderr();
  enableConsoleCapture();
  expect(loggingState).toMatchObject({ forceConsoleToStderr: true, consolePatched: true });
  expect(console.error).not.toBe(native);
  expect(process.listeners("warning")).toEqual(warningListeners);
});
`,
    "06-b-console-routing.test.ts": `import { enableConsoleCapture } from ${sourcePath("logging/console.ts")};
import { loggingState } from ${sourcePath("logging/state.ts")};
import { expect, it, vi } from "vitest";
it("starts from unrouted, unpatched console state", () => {
  const warningListeners = process.listeners("warning");
  expect(loggingState).toMatchObject({ forceConsoleToStderr: false, consolePatched: false, rawConsole: null });
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  enableConsoleCapture();
  expect(process.listeners("warning")).toEqual(warningListeners);
  console.error("routed line");
  expect(spy.mock.calls).toEqual([["routed line"]]);
  spy.mockRestore();
});
`,
    "mock-payloads.cjs": `const manualRefs = [], autoRefs = [];
class ManualPayload {
  value = "manual";
  constructor() { manualRefs.push(new WeakRef(this)); }
}
class AutoPayload extends Date {
  constructor(...args) { super(...args); autoRefs.push(new WeakRef(this)); }
}
module.exports = { ManualPayload, AutoPayload, manualRefs, autoRefs };
`,
    "07-manual-dep.ts": `export function flavor() { return "real"; }
export const untouched = "original";
`,
    "01-c-manual-payload.test.ts": `import { expect, it, vi } from "vitest";
${payloadImports}
vi.mock("./07-manual-dep.js", () => {
  const payload = new ManualPayload();
  return { flavor: () => payload.value };
});
it("creates a file-owned manual mock payload", async () => {
  const { flavor } = await import("./07-manual-dep.js");
  expect(flavor()).toBe("manual");
  await expectLiveObjects(manualRefs, 1);
});
`,
    "01-d-manual-release.test.ts": `import { expect, it } from "vitest";
${payloadImports}
it("releases the previous file manual mock payload", async () => {
  await expectCollected(...manualRefs);
  const { flavor, untouched } = await import("./07-manual-dep.js");
  expect(flavor()).toBe("real");
  expect(untouched).toBe("original");
});
`,
    "01-e-manual-remock.test.ts": `import { expect, it, vi } from "vitest";
vi.mock("./07-manual-dep.js", async (importOriginal) => ({
  ...await importOriginal(),
  flavor: () => "remocked",
}));
it("uses a fresh partial mock after a real import", async () => {
  const { flavor, untouched } = await import("./07-manual-dep.js");
  expect(flavor()).toBe("remocked");
  expect(untouched).toBe("original");
  vi.resetModules();
  expect((await import("./07-manual-dep.js")).flavor()).toBe("remocked");
});
`,
    "01-f-manual-real.test.ts": `import { expect, it } from "vitest";
import { flavor, untouched } from "./07-manual-dep.js";
it("restores real imports after the partial mock", () => {
  expect(flavor()).toBe("real");
  expect(untouched).toBe("original");
});
`,
    "08-auto-dep.ts": `import { createRequire } from "node:module";
const { AutoPayload } = createRequire(import.meta.url)("./mock-payloads.cjs");
export const payload = new AutoPayload(1234);
`,
    "01-g-auto-payload.test.ts": `import { expect, it, vi } from "vitest";
${payloadImports}
vi.mock("./08-auto-dep.js");
it("creates a file-owned automock payload", async () => {
  const { payload } = await import("./08-auto-dep.js");
  expect(payload.getTime()).toBe(1234);
  await expectLiveObjects(autoRefs, 1);
});
`,
    "01-h-auto-release.test.ts": `import { expect, it } from "vitest";
${payloadImports}
it("releases the previous file automock payload", async () => {
  await expectCollected(...autoRefs);
  const { payload } = await import("./08-auto-dep.js");
  expect(payload.getTime()).toBe(1234);
});
`,
    "09-redirect-dep.ts": 'export const flavor = "real";\n',
    "__mocks__/09-redirect-dep.ts": 'export const flavor = "redirected";\n',
    ...Object.fromEntries(
      (
        [
          ["09-a-redirect", "loads the redirected mock", true],
          ["09-b-redirect-real", "restores the real module after a redirect", false],
          ["09-c-redirect-remock", "reloads the redirected mock after a real import", true],
        ] as const
      ).map(([name, title, mocked]) => [
        `${name}.test.ts`,
        `import { expect, it${mocked ? ", vi" : ""} } from "vitest";
${mocked ? 'vi.mock("./09-redirect-dep.js");' : ""}
import { flavor } from "./09-redirect-dep.js";
it(${JSON.stringify(title)}, () => {
  expect(flavor).toBe(${JSON.stringify(mocked ? "redirected" : "real")});
});
`,
      ]),
    ),
    ...mockResolutionFixtureFiles,
    ...mcpManagerFixtureFiles(repoRoot),
    ...controllerStorageFixtureFiles(repoRoot),
    ...placementAdmissionFixtureFiles(repoRoot),
    ...testApiLifecycleFixtureFiles(repoRoot),
    ...transportHostFixtureFiles(repoRoot, fixtureRoot),
    ...documentFocusFixtureFiles(),
    ...domResourceFixtureFiles,
    ...agentReaderFixtureFiles(repoRoot, fixtureRoot),
    ...authOwnershipFixtureFiles(repoRoot, fixtureRoot),
    ...solidFixtureFiles(repoRoot),
  };
}

type ChildCompletion = Pick<ChildProcess, "exitCode" | "signalCode" | "killed"> & {
  code: number;
  output: string;
};

async function runFixture(root: string, args: string[], signal: AbortSignal, env = childEnv()) {
  const reportPath = path.join(root, "report.json");
  let child!: ChildProcess;
  const result = await runVitestShutdownCommand({
    bin: resolveTestNodeExecPath(),
    args: [
      ...args,
      "--reporter=json",
      `--reporter=${path.join(repoRoot, "scripts/lib/vitest-report-capture.mts")}`,
      `--outputFile.json=${reportPath}`,
    ],
    cwd: repoRoot,
    env,
    workerRun: fixtureWorkers,
    maxBytes: 16 * 1024 * 1024,
    signal,
    onReady(owned) {
      child = owned;
    },
  });
  const completion: ChildCompletion = {
    exitCode: child.exitCode,
    signalCode: child.signalCode,
    killed: child.killed,
    code: result.code,
    output: `${result.stdout}\n${result.stderr}`,
  };
  const canonicalRoot = (await fs.realpath(root)).replaceAll(path.sep, "/");
  return { child, completion, canonicalRoot, reportPath };
}

async function assertCompletion(
  child: ChildCompletion,
  expected: { root: string; pid: number | undefined; files: string[]; reportPath: string },
) {
  expect(child).toMatchObject({ code: 1, exitCode: 1, signalCode: null, killed: false });

  const capture: VitestReportCapture = JSON.parse(
    await fs.readFile(`${expected.reportPath}.capture.json`, "utf8"),
  );
  const report: JsonTestResults = JSON.parse(await fs.readFile(expected.reportPath, "utf8"));
  const childFailures = report.testResults.flatMap((file) =>
    [file.message, ...file.assertionResults.flatMap((test) => test.failureMessages)]
      .filter((message): message is string => typeof message === "string" && message.length > 0)
      .map(
        (message) =>
          `${path.basename(file.name)}: ${message.split("\n", 2).join("\n").slice(0, 512)}`,
      ),
  );
  expect(expected.pid).toEqual(expect.any(Number));
  expect(
    capture,
    `Child report: ${expected.reportPath}\n${childFailures.slice(0, 20).join("\n")}`,
  ).toMatchObject({
    pid: expected.pid,
    root: expected.root,
    processTimedOut: false,
    ended: { reason: "failed", unhandledErrors: 0, failedModules: 7, suiteErrors: 6 },
  });
  const project = {
    name: "non-isolated-runner",
    namePrefix: "",
    root: expected.root,
    config: `${expected.root}/vitest.config.ts`,
    pool: "forks",
  };
  expect(capture.projects).toEqual([project]);
  expect(capture.modules.map((module) => module.file).toSorted()).toEqual(expected.files);
  for (const module of capture.modules) {
    expect(module).toMatchObject(project);
  }

  expect(report.testResults.map((file) => file.name).toSorted()).toEqual(expected.files);
  expect(report).toMatchObject({
    numTotalTests: 90,
    numPassedTests: process.platform === "win32" ? 87 : 88,
    numPendingTests: process.platform === "win32" ? 2 : 1,
    numFailedTests: 1,
    numTodoTests: 0,
  });
  for (const file of report.testResults) {
    const name = path.basename(file.name);
    const crashed = name === "01-a-crash.test.ts";
    const uncertainMcp =
      name === "99-mcp-a-uncertain-owner.test.ts" || name === "98-mcp-c-prior-failure.test.ts";
    const mockedMcpDisposer = name === "98-mcp-a-direct-disposer.test.ts";
    const failedRunCancellation = name === "97-mcp-a-cancel-failure.test.ts";
    const failedControllerWrite = name === "96-a-controller-write-failure.test.ts";
    const skipped =
      name === "09-f-test-api-skipped.test.ts" ||
      (process.platform === "win32" && name === "11-c-removed-reader.test.ts");
    const lifecycle = ["09-d-test-api-producer.test.ts", "09-e-test-api-observer.test.ts"].includes(
      name,
    );
    const timedOut = name === "10-placement-a-timeout.test.ts";
    const count = crashed ? 0 : lifecycle ? 2 : 1;
    expect(file.status, name).toBe(
      crashed ||
        uncertainMcp ||
        mockedMcpDisposer ||
        failedRunCancellation ||
        failedControllerWrite ||
        timedOut
        ? "failed"
        : "passed",
    );
    if (uncertainMcp || mockedMcpDisposer) {
      expect(file.message).toContain("MCP runtime custody failed");
      expect(file.message).toContain(
        uncertainMcp
          ? "MCP test teardown could not confirm cleanup"
          : "MCP test teardown cannot use a mocked disposer",
      );
    } else if (failedControllerWrite) {
      expect(file.message).toContain("run state failed");
      expect(file.message).toContain("Session-controller cleanup failed");
      expect(file.message).toContain("readonly");
    } else if (failedRunCancellation) {
      expect(file.message).toContain("run state failed");
      expect(file.message).toContain("Synthetic run cancellation failed");
    } else {
      expect(file.message, name).toBe(crashed ? "synthetic collect failure" : "");
    }
    expect(file.assertionResults, name).toHaveLength(count);
    expect(new Set(file.assertionResults.map((test) => test.fullName)).size, name).toBe(count);
    for (const test of file.assertionResults) {
      expect(test, name).toMatchObject({
        fullName: expect.stringMatching(/\S/u),
        status: timedOut ? "failed" : skipped ? "skipped" : "passed",
        failureMessages: timedOut ? [expect.stringContaining("Test timed out in 50ms")] : [],
      });
    }
  }
  for (const marker of lifecycleMarkers) {
    expect(child.output).toContain(marker);
  }
  expect(child.output).not.toContain("first-file");
  expect(child.output).not.toContain("multiple instances of Solid");
}

async function verifyRunnerCleanup(signal: AbortSignal) {
  await withRunnerFixture("non-isolated-runner", async ({ root, args }) => {
    const files = fixtureFiles(root);
    for (const [name, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await fs.writeFile(path.join(root, name), content, "utf8");
    }
    await fs.writeFile(
      path.join(root, "vitest.config.ts"),
      `import { sharedVitestConfig } from ${JSON.stringify(path.join(repoRoot, "test", "vitest", "vitest.shared.config.ts"))};
import { defineConfig } from "vitest/config";
${sequencerSource}
export default defineConfig({
  cacheDir: ${JSON.stringify(path.join(root, ".vite"))},
  plugins: sharedVitestConfig.plugins,
  resolve: sharedVitestConfig.resolve,
  test: {
    name: "non-isolated-runner",
    isolate: false,
    fileParallelism: false,
    maxWorkers: 1,
    execArgv: sharedVitestConfig.test.execArgv,
    server: { deps: { external: [new RegExp(${JSON.stringify(
      `^${path
        .join(repoRoot, "src/cron/service/active-run-cancellation.ts")
        .replaceAll("\\", "/")
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
    )})] } },
    sequence: { sequencer: AlphabeticalSequencer },
    runner: ${JSON.stringify(path.join(root, "runner.ts"))},
  },
});
`,
      "utf8",
    );

    const { child, completion, canonicalRoot, reportPath } = await runFixture(root, args, signal);
    const expected = {
      root: canonicalRoot,
      pid: child.pid,
      files: Object.keys(files)
        .filter((name) => name.endsWith(".test.ts"))
        .map((name) => `${canonicalRoot}/${name}`)
        .toSorted(),
      reportPath,
    };
    try {
      await assertCompletion(completion, expected);
    } catch (error) {
      await fs.writeFile(path.join(root, "child-output.log"), completion.output, "utf8");
      throw error;
    }

    const capturePath = `${reportPath}.capture.json`;
    const artifacts = [reportPath, capturePath];
    const originals = await Promise.all(artifacts.map((artifact) => fs.readFile(artifact, "utf8")));
    for (const [index, artifact] of artifacts.entries()) {
      for (const contents of [null, "{", "null", "{}"]) {
        if (contents === null) {
          await fs.rm(artifact);
        } else {
          await fs.writeFile(artifact, contents);
        }
        await expect(
          assertCompletion(completion, expected),
          `rejects missing/corrupt ${path.basename(artifact)}: ${contents}`,
        ).rejects.toThrow();
        await fs.writeFile(artifact, originals[index]!);
      }
    }
    type Replay = { child: ChildCompletion; report: JsonTestResults; capture: VitestReportCapture };
    const passedFile = ({ report }: Replay) =>
      report.testResults.find((file) => file.status === "passed")!;
    const faults: [string, (replay: Replay) => void][] = [
      [
        "wrong module project",
        ({ capture }) => Object.assign(capture.modules[0]!, { name: "other" }),
      ],
      ["missing native completion", ({ capture }) => Object.assign(capture, { ended: undefined })],
      ["wrong native process", ({ capture }) => Object.assign(capture, { pid: child.pid! + 1 })],
      [
        "skipped assertion",
        (replay) => Object.assign(passedFile(replay).assertionResults[0]!, { status: "skipped" }),
      ],
      ["omitted assertion", (replay) => passedFile(replay).assertionResults.pop()],
      [
        "duplicated lifecycle assertion",
        ({ report }) => {
          const tests = report.testResults.find(
            (file) => file.assertionResults.length > 1,
          )!.assertionResults;
          tests[1] = tests[0]!;
        },
      ],
    ];
    for (const marker of lifecycleMarkers) {
      faults.push([
        `missing ${marker}`,
        ({ child: replayChild }) => {
          replayChild.output = replayChild.output.replace(marker, "");
        },
      ]);
    }
    for (const [label, mutate] of faults) {
      const replay: Replay = {
        child: { ...completion },
        report: JSON.parse(originals[0]!),
        capture: JSON.parse(originals[1]!),
      };
      mutate(replay);
      await fs.writeFile(reportPath, JSON.stringify(replay.report));
      await fs.writeFile(capturePath, JSON.stringify(replay.capture));
      await expect(assertCompletion(replay.child, expected), label).rejects.toThrow();
    }
  });
}

it("cleans every shared runner surface between files", (context) => {
  const run = verifyRunnerCleanup(context.signal);
  context.onTestFinished(() => run);
  return run;
});

async function verifyGatewayWorkerLifetimes(signal: AbortSignal) {
  await withRunnerFixture("gateway-worker-lifetimes", async ({ root, args }) => {
    await fs.writeFile(path.join(root, "threads-events.log"), "");
    await fs.writeFile(path.join(root, "provenance-events.log"), "");
    const files = {
      ...gatewayWorkerLifetimeFixtureFiles(repoRoot, "threads"),
      ...gatewayWorkerLifetimeFixtureFiles(repoRoot, "provenance"),
    };
    for (const [name, content] of Object.entries(files)) {
      await fs.writeFile(path.join(root, name), content);
    }
    for (const [mode, name, config] of gatewayProjects) {
      await fs.writeFile(
        path.join(root, `vitest.${mode}.config.ts`),
        `
import gateway from ${JSON.stringify(path.join(repoRoot, "test/vitest", config))};
import { defineConfig } from "vitest/config";
// Use the actual Gateway execution policy, with fixture-only membership and no
// ordinary setup hooks that could close A's database before runner cleanup.
export default defineConfig({
  cacheDir: ${JSON.stringify(path.join(root, `.vite-${mode}`))},
  plugins: gateway.plugins,
  resolve: gateway.resolve,
  test: {
    name: "${name}",
    pool: gateway.test.pool,
    isolate: gateway.test.isolate,
    runner: gateway.test.runner,
    execArgv: gateway.test.execArgv,
    maxWorkers: gateway.test.maxWorkers,
    fileParallelism: gateway.test.fileParallelism,
    include: ["${mode}-a-producer.test.ts", "${mode}-b-observer.test.ts"],
  },
});
`,
      );
    }
    await fs.writeFile(
      path.join(root, "vitest.config.ts"),
      `import { defineConfig } from "vitest/config";
${sequencerSource}
export default defineConfig({
  test: {
    projects: ["./vitest.threads.config.ts", "./vitest.provenance.config.ts"],
    sequence: { sequencer: AlphabeticalSequencer },
  },
});
`,
    );
    const env = {
      ...childEnv(),
      OPENCLAW_VITEST_MAX_WORKERS: "1",
      GATEWAY_LIFETIME_PROBE_ROOT: root,
    };
    const { child, completion, canonicalRoot, reportPath } = await runFixture(
      root,
      args,
      signal,
      env,
    );
    expect(completion, completion.output).toMatchObject({
      code: 0,
      exitCode: 0,
      signalCode: null,
      killed: false,
    });
    const expected = Object.keys(files)
      .map((name) => `${canonicalRoot}/${name}`)
      .toSorted();
    const capture: VitestReportCapture = JSON.parse(
      await fs.readFile(`${reportPath}.capture.json`, "utf8"),
    );
    expect(capture).toMatchObject({
      pid: child.pid,
      root: canonicalRoot,
      processTimedOut: false,
      ended: { reason: "passed", unhandledErrors: 0, failedModules: 0, suiteErrors: 0 },
    });
    expect(capture.modules.map((module) => module.file).toSorted()).toEqual(expected);
    expect(capture.projects.toSorted((left, right) => left.name.localeCompare(right.name))).toEqual(
      gatewayProjects.toReversed().map(([mode, name, _config, pool]) => ({
        name,
        namePrefix: "",
        root: canonicalRoot,
        config: `${canonicalRoot}/vitest.${mode}.config.ts`,
        pool,
      })),
    );
    const report: JsonTestResults = JSON.parse(await fs.readFile(reportPath, "utf8"));
    expect(report.testResults.map((file) => file.name).toSorted()).toEqual(expected);
    expect(report).toMatchObject({
      numTotalTests: 4,
      numPassedTests: 4,
      numFailedTests: 0,
      numPendingTests: 0,
      numTodoTests: 0,
    });
    for (const file of report.testResults) {
      expect(file).toMatchObject({
        status: "passed",
        message: "",
        assertionResults: [{ status: "passed", failureMessages: [] }],
      });
    }
  });
}

it("gives Gateway files separate workers after their resource drains", (context) => {
  const run = verifyGatewayWorkerLifetimes(context.signal);
  context.onTestFinished(() => run);
  return run;
});
