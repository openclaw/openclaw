import { once } from "node:events";
import fs from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer, type Server } from "node:https";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { drainSystemEvents, peekSystemEventEntries } from "../infra/system-events.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import { stopReleasedProcesses } from "../process/supervisor/released-processes.js";
import { generateLocalProxyLeaf } from "../proxy-capture/ca.js";
import {
  startSecretEgressProxyServer,
  type SecretEgressProxyHandle,
} from "../secrets/egress-proxy/proxy-server.js";
import {
  clearSecretEgressProxy,
  publishSecretEgressProxy,
} from "../secrets/egress-proxy/registry.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import {
  createOperationalRunInstanceRef,
  prepareAgentRunAdmission,
  type PreparedAgentRunAdmission,
} from "./admitted-run-context.js";
import {
  deleteSession,
  getFinishedSession,
  getSession,
  processSessionInstanceId,
  listRunningSessions,
} from "./bash-process-registry.js";
import { createExecTool } from "./bash-tools.exec-run.js";
import { fullGatewayExec, runningSession } from "./bash-tools.lifecycle.test-support.js";
import { createProcessTool } from "./bash-tools.process.js";
import { createExecSchema } from "./bash-tools.schemas.js";
import { collectTextContentBlocks } from "./content-blocks.js";
import * as sessionSlug from "./session-slug.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "./tools/gateway-caller-context.js";

// mock-isolation: Keep completion admission deferred while the real process and egress owners settle.
vi.mock("../auto-reply/dispatch.js", async () => {
  const { createDeferredExecDispatchMock } =
    await import("./bash-tools.exec-runtime.test-support.js");
  return createDeferredExecDispatchMock("completion");
});

const sessionKey = "agent:probe:egress-lifecycle";
let state: OpenClawTestState;
let proxy: SecretEgressProxyHandle;
let origin: Server;
let target: string;
let config: OpenClawConfig;
const admissions: PreparedAgentRunAdmission[] = [];
const processIds: string[] = [];
const completions: sessionEvents.SessionEventReceipt[] = [];

function quote(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function requestWithGrant(proxyUrl: string): Promise<number> {
  return (await readWithGrant(proxyUrl)).status;
}

async function readWithGrant(proxyUrl: string): Promise<{ status: number; body: string }> {
  const url = new URL(proxyUrl);
  return await new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: target,
        agent: false,
        headers: {
          "Proxy-Authorization": `Basic ${Buffer.from(`${url.username}:${url.password}`).toString("base64")}`,
        },
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (body += chunk));
        response.once("end", () => resolve({ status: response.statusCode ?? 0, body }));
      },
    );
    request.once("error", reject);
    request.end();
  });
}

async function createInvocation(runId: string) {
  const admission = prepareAgentRunAdmission({
    cfg: config,
    operationalRunInstance: createOperationalRunInstanceRef(runId),
    facts: {
      runId,
      agentId: "probe",
      ingress: { kind: "schedule", boundary: "cron.script", state: "present" },
    },
  });
  admissions.push(admission);
  const admitted = await admission.admit("gateway");
  const caller = expectDefined(
    createAdmittedGatewayToolCallerIdentity({
      admittedRunContext: admitted,
      agentId: "probe",
      sessionKey,
    }),
    "admitted caller",
  );
  const exec = createExecTool({
    config,
    agentId: "probe",
    sessionKey,
    scopeKey: sessionKey,
    runId,
    operationalRunInstance: admitted.operationalRunInstance,
    trigger: "cron",
    ...fullGatewayExec,
    cwd: state.workspaceDir,
    notifyOnExit: true,
    allowBackground: true,
  });
  const control = await withGatewayToolCallerIdentity(caller, () =>
    createProcessTool({ scopeKey: sessionKey }),
  );
  return {
    admission,
    exec: (args: Parameters<typeof exec.execute>[1]) =>
      withGatewayToolCallerIdentity(caller, () => exec.execute(runId, args)),
    process: (args: Parameters<typeof control.execute>[1]) =>
      withGatewayToolCallerIdentity(caller, () => control.execute(runId, args)),
  };
}

type Invocation = Awaited<ReturnType<typeof createInvocation>>;

function hasExitEvent(contextKey: string): boolean {
  return peekSystemEventEntries(sessionKey).some((event) => event.contextKey === contextKey);
}

async function waitForOutput(owner: Invocation, sessionId: string, text: string) {
  await vi.waitFor(
    async () => {
      const result = await owner.process({ action: "log", sessionId });
      expect(collectTextContentBlocks(result.content).join("\n")).toContain(text);
    },
    { timeout: 10_000 },
  );
}

async function startWatcher(owner: Invocation, label: string, timeoutSeconds = 30) {
  const controlPath = state.path(`${label}.command`);
  const grantPath = state.path(`${label}.grant`);
  const result = await owner.exec({
    command: `exec ${[process.execPath, state.statePath("watcher.cjs"), controlPath, grantPath, target].map(quote).join(" ")}`,
    background: true,
    timeoutSeconds,
  });
  const { sessionId } = runningSession(result.details);
  processIds.push(sessionId);
  await waitForOutput(owner, sessionId, "READY");
  return {
    sessionId,
    contextKey: `exec:${processSessionInstanceId(expectDefined(getSession(sessionId), "running process"))}`,
    grant: await fs.readFile(grantPath, "utf8"),
    request: async (observer: Invocation, marker: string) => {
      await fs.writeFile(controlPath, marker);
      await waitForOutput(observer, sessionId, `RESULT ${marker} 200`);
    },
    exit: () => fs.writeFile(controlPath, "exit"),
  };
}

beforeEach(async () => {
  state = await createOpenClawTestState({
    prefix: "openclaw-exec-egress-lifecycle-",
    layout: "state-only",
    env: {
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      OPENCLAW_EXEC_SHELL_SNAPSHOT: "0",
      SHELL: "/bin/sh",
    },
  });
  proxy = await startSecretEgressProxyServer({
    caDir: state.path("proxy-ca"),
    allowedHosts: ["localhost"],
    onAudit: () => {},
  });
  publishSecretEgressProxy(proxy);
  const leaf = await generateLocalProxyLeaf({
    certDir: state.path("proxy-ca"),
    ca: { certPath: proxy.caCertPath, keyPath: state.path("proxy-ca", "root-ca-key.pem") },
    hostname: "localhost",
  });
  origin = createServer(leaf, (_request, response) => response.end("ok"));
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  const address = origin.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected the local HTTPS origin");
  }
  target = `https://localhost:${address.port}/watcher`;
  config = {
    agents: {
      defaults: { workspace: state.workspaceDir, skipBootstrap: true },
      entries: { probe: { workspace: state.workspaceDir } },
    },
    plugins: { enabled: false },
    tools: { exec: fullGatewayExec },
    secrets: { egressProxy: { enabled: true } },
  };
  await state.writeConfig(config);
  setRuntimeConfigSnapshot(config);
  await replaceSessionEntry(
    { agentId: "probe", sessionKey },
    {
      sessionId: "egress-origin",
      lifecycleRevision: "egress-origin-revision",
      updatedAt: Date.now(),
    },
  );
  const enqueue = sessionEvents.enqueueSessionEventForHost;
  vi.spyOn(sessionEvents, "enqueueSessionEventForHost").mockImplementation((...args) => {
    const receipt = enqueue(...args);
    completions.push(receipt);
    return receipt;
  });
  await state.writeText(
    "watcher.cjs",
    `
const fs = require("node:fs");
const http = require("node:http");
const [controlPath, grantPath, target] = process.argv.slice(2);
fs.writeFileSync(grantPath, process.env.HTTPS_PROXY, { mode: 0o600 });
const proxy = new URL(process.env.HTTPS_PROXY);
console.log("READY");
let previous;
setInterval(() => {
  if (!fs.existsSync(controlPath)) return;
  const command = fs.readFileSync(controlPath, "utf8");
  if (command === previous) return;
  previous = command;
  if (command === "exit") process.exit(0);
  const request = http.request({
    hostname: proxy.hostname, port: proxy.port, path: target, agent: false,
    headers: { "Proxy-Authorization": "Basic " + Buffer.from(proxy.username + ":" + proxy.password).toString("base64") },
  }, (response) => {
    response.resume();
    response.on("end", () => console.log("RESULT " + command + " " + response.statusCode));
  });
  request.on("error", (error) => { console.error(error.message); process.exitCode = 1; });
  request.end();
}, 20);
`,
  );
});

afterEach(async () => {
  for (const admission of admissions.splice(0)) {
    admission.close();
  }
  const supervisor = getProcessSupervisor();
  const join = supervisor.acquireScopeCleanup(sessionKey, { processTree: "required-all" });
  supervisor.cancelScope(sessionKey);
  await join();
  await stopReleasedProcesses();
  for (const sessionId of processIds.splice(0)) {
    deleteSession(sessionId);
  }
  drainSystemEvents(sessionKey);
  await Promise.all(completions.splice(0).map((receipt) => receipt.settled));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  clearRuntimeConfigSnapshot();
  if (proxy) {
    clearSecretEgressProxy(proxy);
    await proxy.stop();
  }
  if (origin) {
    origin.closeAllConnections();
    await new Promise<void>((resolve) => {
      origin.close(() => resolve());
    });
  }
  await state?.cleanup();
});

describe.skipIf(process.platform === "win32")("background exec egress lifetime", () => {
  it("survives turn closure and revokes same-turn commands independently on kill and exit", async () => {
    vi.spyOn(sessionSlug, "createSessionSlug")
      .mockReturnValueOnce("oceanic-atlas")
      .mockReturnValueOnce("oceanic-basil");
    const first = await createInvocation("egress-first");
    const killed = await startWatcher(first, "killed");
    const survivor = await startWatcher(first, "survivor");
    expect(survivor.sessionId).not.toBe(killed.sessionId);
    expect(survivor.sessionId.slice(0, 8)).toBe(killed.sessionId.slice(0, 8));
    await killed.request(first, "before-close");
    first.admission.close();

    const later = await createInvocation("egress-later");
    await killed.request(later, "after-close");
    await survivor.request(later, "sibling-after-close");
    expect(killed.grant !== survivor.grant).toBe(true);

    await later.process({ action: "kill", sessionId: killed.sessionId });
    await expect(requestWithGrant(killed.grant)).resolves.toBe(407);
    await survivor.request(later, "sibling-after-kill");
    await vi.waitFor(
      () =>
        expect(getFinishedSession(killed.sessionId)).toMatchObject({
          exitReason: "manual-cancel",
          terminalStatus: "failed",
        }),
      { timeout: 10_000 },
    );
    expect(hasExitEvent(killed.contextKey)).toBe(false);
    const running = await later.process({ action: "poll", sessionId: survivor.sessionId });
    expect(running.details).toMatchObject({ status: "running" });
    expect(hasExitEvent(survivor.contextKey)).toBe(false);
    await survivor.exit();
    await vi.waitFor(() => expect(hasExitEvent(survivor.contextKey)).toBe(true), {
      timeout: 10_000,
    });
    const exited = await later.process({ action: "poll", sessionId: survivor.sessionId });
    expect(exited.details).toMatchObject({ status: "completed", exitCode: 0 });
    await expect(requestWithGrant(survivor.grant)).resolves.toBe(407);
  });

  it("keeps access for adopted processes until the last one stops", async () => {
    const owner = await createInvocation("egress-adopted");
    const watchers = ["killed", "exiting"].map((label) => ({
      control: state.path(`${label}.command`),
      grant: state.path(`${label}.grant`),
      log: state.path(`${label}.log`),
      pid: state.path(`${label}.pid`),
    }));
    const launches = watchers.map(
      ({ control, grant, log, pid }) =>
        `nohup ${[process.execPath, state.statePath("watcher.cjs"), control, grant, target].map(quote).join(" ")} > ${quote(log)} 2>&1 < /dev/null & echo $! > ${quote(pid)}`,
    );
    const ready = watchers.map(({ log }) => `grep -q READY ${quote(log)}`).join(" && ");
    const result = await owner.exec({
      command: `${launches.join("\n")}\nuntil ${ready}; do sleep 0.1; done`,
      timeoutSeconds: 30,
      yieldMs: 30_000,
    });
    expect(result.details).toMatchObject({ status: "completed" });
    const text = collectTextContentBlocks(result.content).join("\n");
    const sessionIds = await Promise.all(
      watchers.map(async (watcher) => {
        const pid = Number(await fs.readFile(watcher.pid, "utf8"));
        const session = listRunningSessions().find((entry) => entry.pid === pid);
        return expectDefined(session, "adopted process").id;
      }),
    );
    processIds.push(...sessionIds);
    for (const sessionId of sessionIds) {
      expect(text).toContain(sessionId);
    }
    const [killed, exiting] = watchers;
    const grant = await fs.readFile(killed!.grant, "utf8");
    expect(await fs.readFile(exiting!.grant, "utf8")).toBe(grant);
    await fs.writeFile(killed!.control, "after-launcher");
    await vi.waitFor(
      async () =>
        expect(await fs.readFile(killed!.log, "utf8")).toContain("RESULT after-launcher 200"),
      { timeout: 10_000 },
    );

    await owner.process({ action: "kill", sessionId: sessionIds[0]! });
    await vi.waitFor(() => expect(getSession(sessionIds[0]!)).toBeUndefined(), {
      timeout: 10_000,
    });
    await expect(requestWithGrant(grant)).resolves.toBe(200);

    await fs.writeFile(exiting!.control, "exit");
    await vi.waitFor(
      async () =>
        expect(await readWithGrant(grant)).toEqual({
          status: 407,
          body: expect.stringContaining("access ended"),
        }),
      { timeout: 15_000 },
    );
    const wrong = new URL(grant);
    wrong.password = Buffer.alloc(32).toString("base64url");
    await expect(readWithGrant(wrong.href)).resolves.toEqual({
      status: 407,
      body: "Secret egress proxy refused the request.\n",
    });
  }, 60_000);

  it("runs without the proxy only when it does not limit traffic", async () => {
    const owner = await createInvocation("egress-opt-out");
    const proxiedArgs = {
      command: 'printf "proxy=%s ca=%s" "${HTTPS_PROXY:-none}" "${NODE_EXTRA_CA_CERTS:-none}"',
      yieldMs: 30_000,
    };
    const args = { ...proxiedArgs, secretProxy: false };
    const startService = async (options?: { secretProxy: false }) => {
      const started = await owner.exec({ command: "sleep 30", background: true, ...options });
      const { sessionId } = runningSession(started.details);
      processIds.push(sessionId);
      await owner.process({ action: "kill", sessionId });
      return collectTextContentBlocks(started.content).join("\n");
    };
    const restricted = await startService();
    expect(restricted).toContain("a Gateway restart stops it");
    expect(restricted).not.toContain("secretProxy=false");
    await expect(owner.exec(args)).rejects.toThrow("secrets.egressProxy.allowedHosts");
    expect(createExecSchema({ host: "gateway" }).properties).not.toHaveProperty("secretProxy");

    clearSecretEgressProxy(proxy);
    await proxy.stop();
    proxy = await startSecretEgressProxyServer({
      caDir: state.path("open-proxy-ca"),
      onAudit: () => {},
    });
    publishSecretEgressProxy(proxy);
    expect(createExecSchema({ host: "gateway" }).properties).toHaveProperty("secretProxy");
    expect(await startService()).toContain(
      "a Gateway restart stops it. If it needs no stored secret, start it with secretProxy=false",
    );
    expect(await startService({ secretProxy: false })).not.toContain("a Gateway restart stops it");
    const sandbox = { containerName: "test", workspaceDir: "/w", containerWorkdir: "/w" };
    const elevated = { enabled: true, allowed: true, defaultLevel: "off" as const };
    for (const [defaults, offered] of [
      [{ host: "sandbox", sandbox, elevated }, true],
      [{ host: "sandbox", sandbox, elevated, sandboxRequired: true }, false],
      [{ sandbox: { ...sandbox, placement: true as const }, elevated }, false],
      [{ sandbox }, false],
      [{ sandbox, elevated }, true],
      [{ host: "node" }, false],
    ] satisfies Array<[Parameters<typeof createExecSchema>[0], boolean]>) {
      expect("secretProxy" in createExecSchema(defaults).properties).toBe(offered);
    }
    vi.stubEnv("HTTPS_PROXY", "http://operator.example:8080");
    vi.stubEnv("NODE_EXTRA_CA_CERTS", undefined);
    const text = collectTextContentBlocks((await owner.exec(args)).content).join("\n");
    expect(text).toContain("proxy=http://operator.example:8080 ca=none");
    expect(text).toContain("Secret proxy off for this command");
    const proxied = await owner.exec(proxiedArgs);
    expect(collectTextContentBlocks(proxied.content).join("\n")).toContain("@127.0.0.1:");
  });

  it("revokes a timed-out command before publishing its terminal result", async () => {
    const owner = await createInvocation("egress-timeout");
    const watcher = await startWatcher(owner, "timeout", 3);
    await watcher.request(owner, "before-timeout");
    await vi.waitFor(() => expect(hasExitEvent(watcher.contextKey)).toBe(true), {
      timeout: 10_000,
    });
    const result = await owner.process({ action: "poll", sessionId: watcher.sessionId });
    expect(result.details).toMatchObject({ status: "failed", exitReason: "overall-timeout" });
    await expect(requestWithGrant(watcher.grant)).resolves.toBe(407);
  });
});
