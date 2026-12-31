import "../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import {
  prepareSystemAgentRunAdmission,
  type PreparedAgentRunAdmission,
} from "../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { captureExecRequestCancellation } from "../agents/bash-process-control.js";
import { waitForExecScope } from "../agents/bash-process-registry.js";
import { testing as cliBackendsTesting } from "../agents/cli-backends.test-support.js";
import { buildDefaultTestCliBackend } from "../agents/cli-runner.test-helpers.js";
import * as cliExecution from "../agents/cli-runner/execute.js";
import { setRawCliBackendForPrepareTest } from "../agents/cli-runner/prepare-mcp.test-support.js";
import { prepareCliRunContext } from "../agents/cli-runner/prepare.js";
import * as preparation from "../agents/cli-runner/prepare.test-support.js";
import type { PreparedCliRunContext } from "../agents/cli-runner/types.js";
import { openHarnessToolLoopback } from "../agents/harness/host-tool-loopback.js";
import "../auto-reply/dispatch.js";
import { prewarmConfigDrivenReplyRuntime } from "../auto-reply/reply/get-reply-from-config.runtime.js";
import type { SessionEventReceipt } from "../auto-reply/reply/session-event-contract.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { replaceSessionEntry, updateSessionEntry } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  onInternalDiagnosticEvent,
  waitForDiagnosticEventsDrained,
} from "../infra/diagnostic-events.js";
import {
  createDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import { withExecRequestTurn } from "../infra/exec-request-context.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import { exactToolGrant, projectToolGrant } from "../shared/tool-grant.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import * as testState from "../test-utils/openclaw-test-state.js";
import { closeMcpLoopbackServer, ensureMcpLoopbackServer } from "./mcp-http.js";
import * as mcp from "./mcp-http.test-support.js";

type ToolSurface = { native: string[] | undefined; mcp: string[] };
let state: testState.OpenClawTestState;
let config: OpenClawConfig;
const contexts: PreparedCliRunContext[] = [];
const loopbacks: NonNullable<Awaited<ReturnType<typeof openHarnessToolLoopback>>>[] = [];
const admissions: PreparedAgentRunAdmission[] = [];
const receipts: SessionEventReceipt[] = [];
const sessionKeys: string[] = [];
const workspacePath = (name: string) => path.join(state.workspaceDir, name);
const expectMissing = (name: string) =>
  expect(fs.stat(workspacePath(name))).rejects.toMatchObject({ code: "ENOENT" });
const writeCommand = (name: string, text: string) => ({
  command: `node -e "require('node:fs').writeFileSync('${name}', '${text}')"`,
});

beforeAll(async () => {
  state = await testState.createOpenClawTestState({
    prefix: "openclaw-mcp-exec-completion-",
    layout: "state-only",
    env: {
      OPENCLAW_TEST_FAST: "0",
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      OPENCLAW_EXEC_SHELL_SNAPSHOT: "0",
    },
  });
  config = {
    agents: {
      defaults: {
        workspace: state.workspaceDir,
        skipBootstrap: true,
        model: { primary: "claude-cli/sonnet" },
      },
      entries: { main: { workspace: state.workspaceDir } },
    },
    plugins: { enabled: false },
    skills: { load: { watch: false } },
    tools: {
      allow: ["exec", "process", "apply_patch", "session_status"],
      codeMode: false,
      toolSearch: false,
      exec: { host: "gateway", security: "full", ask: "off" },
    },
  };
  await state.writeConfig(config);
  setRuntimeConfigSnapshot(config);
  openOpenClawStateDatabase();
  setActivePluginRegistry(createEmptyPluginRegistry());
  setRawCliBackendForPrepareTest({
    ...buildDefaultTestCliBackend({ bundleMcp: true }),
    id: "claude-cli",
    autoSelectAuthProfile: false,
    nativeToolMode: "selectable",
    toolAvailabilityEnforcement: "execution-args",
    hostOwnedTools: ["exec", "process", "apply_patch"],
    resolveExecutionArgs: ({ baseArgs }) => baseArgs,
  });
  mcp.setMinimalCliPrepareDeps(preparation.setCliRunnerPrepareTestDeps);
  const enqueue = sessionEvents.enqueueSessionEventForHost;
  vi.spyOn(sessionEvents, "enqueueSessionEventForHost").mockImplementation((...args) => {
    const receipt = enqueue(...args);
    receipts.push(receipt);
    return receipt;
  });
  await ensureMcpLoopbackServer();
  await prewarmConfigDrivenReplyRuntime();
});

afterAll(async () => {
  receipts.forEach((receipt) => receipt.cancel());
  await Promise.all(sessionKeys.map((sessionKey) => waitForExecScope(sessionKey)));
  await Promise.all(receipts.map((receipt) => receipt.settled));
  for (const context of contexts) {
    await context.preparedBackend.cleanup?.();
  }
  await Promise.all(loopbacks.map((loopback) => loopback.close()));
  admissions.forEach((admission) => admission.close());
  await closeMcpLoopbackServer();
  preparation.resetCliRunnerPrepareTestDeps();
  cliBackendsTesting.resetDepsForTest();
  vi.restoreAllMocks();
  await state?.cleanup();
});

async function connectPreparedTurn(context: PreparedCliRunContext, signal: AbortSignal) {
  const { rpc } = await mcp.connectPreparedCliTurn(context, signal);
  return (method: "tools/list" | "tools/call", args?: Record<string, unknown>, name = "exec") =>
    rpc(method, method === "tools/call" ? { name, arguments: args ?? {} } : undefined);
}

async function readToolSurface(context: PreparedCliRunContext, signal: AbortSignal) {
  return {
    native: context.params.cliToolAvailability?.native,
    mcp: await readMcpToolNames(await connectPreparedTurn(context, signal)),
  } satisfies ToolSurface;
}

async function readMcpToolNames(call: Awaited<ReturnType<typeof connectPreparedTurn>>) {
  const response = await call("tools/list");
  expect(response.status).toBe(200);
  return expectDefined(response.body.result?.tools, "MCP catalog")
    .map((tool) => tool.name)
    .toSorted();
}

it.for<[string, string, string, string, string[] | undefined, ("native" | "exact")?]>([
  ["no caller cap", "exec-full", "text", "completed", undefined],
  ["a finite caller cap", "exec-capped", "text", "failed", ["exec", "process", "session_status"]],
  ["an empty CLI final", "exec-empty", "empty", "completed", undefined],
  ["a failed CLI final", "exec-failed", "failed", "failed", undefined],
  ["an uncapped native harness", "native-full", "text", "completed", undefined, "native"],
  [
    "a capped native harness",
    "native-capped",
    "text",
    "failed",
    ["exec", "process", "session_status"],
    "native",
  ],
  [
    "an exact native harness",
    "native-exact",
    "text",
    "failed",
    ["exec", "process", "session_status"],
    "exact",
  ],
])(
  "retains the tool surface and enforces completion effects with %s",
  async ([, sessionId, terminal, expectedStatus, toolsAllow, nativeHarness], { signal }) => {
    const sessionKey = `agent:main:${sessionId}`;
    const session = { agentId: "main", sessionKey, sessionId };
    sessionKeys.push(sessionKey);
    const entry = {
      sessionId,
      lifecycleRevision: "original",
      updatedAt: Date.now(),
      sessionStartedAt: Date.now(),
      permissionMode: "full" as const,
    };
    await replaceSessionEntry({ agentId: "main", sessionKey }, entry);
    const runId = `${sessionId}-source`;
    const admission = prepareSystemAgentRunAdmission(config, runId, "main", "exec-completion-test");
    admissions.push(admission);
    const source = {
      preparedRunAdmission: admission,
      config,
      ...session,
      sessionEntry: entry,
      sessionTarget: {
        ...session,
        storePath: resolveSessionStorePathCore(config.session?.store, { agentId: "main" }),
      },
      sessionFile: state.path(`${sessionId}.jsonl`),
      workspaceDir: state.workspaceDir,
      cwd: state.workspaceDir,
      provider: "claude-cli",
      model: "sonnet",
      modelHasVision: false,
      prompt: "Run the background command and continue after completion.",
      skillsSnapshot: { prompt: "", skills: [] },
      senderIsOwner: true,
      toolsAllow,
      runId,
      timeoutMs: 60_000,
      abortSignal: signal,
    };
    let callSource: Awaited<ReturnType<typeof connectPreparedTurn>>;
    let normalSurface: ToolSurface;
    if (nativeHarness) {
      const { model, preparedRunAdmission, ...attempt } = source;
      const loopback = expectDefined(
        await openHarnessToolLoopback({
          attempt: {
            ...attempt,
            ...(nativeHarness === "exact" &&
              toolsAllow &&
              projectToolGrant(exactToolGrant([...toolsAllow]))),
            modelId: model,
            admittedRunContext: await preparedRunAdmission.admit("embedded"),
          },
          config,
          assertActive: () => admission.assertCurrent(),
          signal,
          options: { hostOwnedTools: ["exec", "process", "apply_patch"] },
        }),
        "native harness loopback",
      );
      loopbacks.push(loopback);
      callSource = async (method, args, name?: string) => {
        const response = await fetch(loopback.url, {
          method: "POST",
          signal,
          headers: { ...loopback.headers, "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method,
            ...(method === "tools/call"
              ? { params: { name: name ?? "exec", arguments: args ?? {} } }
              : {}),
          }),
        });
        return { status: response.status, body: await mcp.readMcpPayload(response) };
      };
      normalSurface = { native: [], mcp: await readMcpToolNames(callSource) };
    } else {
      const original = await prepareCliRunContext(source);
      contexts.push(original);
      callSource = await connectPreparedTurn(original, signal);
      normalSurface = await readToolSurface(original, signal);
    }
    expect(normalSurface).toEqual({
      native: [],
      mcp: toolsAllow ?? expect.arrayContaining(["exec", "session_status"]),
    });

    const completionSurfaces: ToolSurface[] = [];
    const execute = vi
      .spyOn(cliExecution, "executePreparedCliRun")
      .mockImplementation(async (wake) => {
        wake.params.onExecutionPhase?.({ phase: "model_call_started" });
        expect(wake.params.sessionKey).toBe(sessionKey);
        expect(wake.params.prompt).toContain("exec-completion-proof");
        completionSurfaces.push(await readToolSurface(wake, signal));
        const call = await connectPreparedTurn(wake, signal);
        const launches = vi.spyOn(getProcessSupervisor(), "spawn");
        const allowedName = `allowed-${sessionId}.txt`;
        const deniedName = `denied-${sessionId}.txt`;
        try {
          const allowed = await call("tools/call", writeCommand(allowedName, "allowed"));
          expect(allowed).toMatchObject({ status: 200, body: { result: { isError: false } } });
          expect(await fs.readFile(workspacePath(allowedName), "utf8")).toBe("allowed");
          expect(launches).toHaveBeenCalledOnce();
          launches.mockClear();
          if (toolsAllow) {
            const forbidden = await call(
              "tools/call",
              { input: `*** Begin Patch\n*** Add File: ${deniedName}\n+forbidden\n*** End Patch` },
              "apply_patch",
            );
            expect(forbidden.status).toBe(200);
            expect(forbidden.body.result).toMatchObject({
              isError: true,
              content: [{ type: "text", text: "Tool not available: apply_patch" }],
            });
            await expectMissing(deniedName);
            await updateSessionEntry({ agentId: "main", sessionKey }, () => ({
              permissionMode: "read-only",
            }));
            const revoked = await call("tools/call", writeCommand(deniedName, "forbidden"));
            expect(revoked).toEqual({ status: 401, body: { error: "unauthorized" } });
            expect(launches).not.toHaveBeenCalled();
            await expectMissing(deniedName);
          }
        } finally {
          launches.mockRestore();
        }
        if (terminal === "failed") {
          throw new Error("Synthetic CLI provider failure.");
        }
        return { text: terminal === "empty" ? "" : "Completion observed." };
      });
    const receiptIndex = receipts.length;
    try {
      const response = await callSource("tools/call", {
        command: "echo exec-completion-proof",
        background: true,
      });
      expect(response.status).toBe(200);
      expect(response.body.result).toMatchObject({
        isError: false,
        content: [{ text: expect.stringContaining("Command still running") }],
      });
      await withinTest(waitForExecScope(sessionKey), signal);
      await vi.waitFor(() => expect(receipts.length).toBeGreaterThan(receiptIndex), {
        timeout: 10_000,
      });
      const receipt = expectDefined(receipts[receiptIndex], "background exec completion");
      await expect(withinTest(receipt.accepted, signal)).resolves.toEqual({ ok: true });
      const outcome = await withinTest(receipt.settled, signal);
      expect(outcome).toMatchObject({ status: expectedStatus, executionStarted: true });
      if (expectedStatus === "failed") {
        expect(outcome.error).toBeTruthy();
        expect(outcome).toMatchObject({ delivered: false, deliveryAttempted: false });
      }
      if (terminal === "empty") {
        expect(outcome.error).toBeUndefined();
        expect(outcome).toMatchObject({ delivered: false, deliveryAttempted: false });
      }
      if (toolsAllow) {
        expect(outcome.error).toContain("Session event permissions were restricted");
      }
      expect(completionSurfaces).toEqual([normalSurface]);
    } finally {
      receipts.slice(receiptIndex).forEach((receipt) => receipt.cancel());
      await Promise.all(receipts.slice(receiptIndex).map((receipt) => receipt.settled));
      execute.mockRestore();
    }
  },
);

it("restores only the active CLI skill environment for Gateway exec over HTTP", async ({
  signal,
  onTestFinished,
}) => {
  const key = "CLI_FIXTURE_DISPLAY_MODE";
  const hostKey = "CLI_FIXTURE_HOST_MODE";
  vi.stubEnv(key, undefined);
  vi.stubEnv(hostKey, "host");
  onTestFinished(() => void vi.unstubAllEnvs());
  const skillConfig = {
    ...config,
    skills: {
      ...config.skills,
      entries: {
        first: { env: { [key]: "first", [hostKey]: "skill" } },
        second: { env: { [key]: "second", [hostKey]: "skill" } },
      },
    },
  };
  setRuntimeConfigSnapshot(skillConfig);
  onTestFinished(() => setRuntimeConfigSnapshot(config));
  const start = async (label: string) => {
    const sessionId = `mcp-display-${label}`;
    const sessionKey = `agent:main:${sessionId}`;
    const session = { agentId: "main", sessionKey, sessionId };
    sessionKeys.push(sessionKey);
    const entry = {
      sessionId,
      lifecycleRevision: "original",
      updatedAt: Date.now(),
      permissionMode: "full" as const,
    };
    await replaceSessionEntry({ agentId: "main", sessionKey }, entry);
    const runId = `${sessionId}-run`;
    const admission = prepareSystemAgentRunAdmission(
      skillConfig,
      runId,
      "main",
      "cli-skill-env-test",
    );
    admissions.push(admission);
    const storePath = resolveSessionStorePathCore(config.session?.store, { agentId: "main" });
    const context = await prepareCliRunContext({
      ...session,
      preparedRunAdmission: admission,
      config: skillConfig,
      sessionEntry: entry,
      sessionTarget: { ...session, storePath },
      sessionFile: state.path(`${sessionId}.jsonl`),
      workspaceDir: state.workspaceDir,
      cwd: state.workspaceDir,
      provider: "claude-cli",
      model: "sonnet",
      modelHasVision: false,
      prompt: "Check display mode.",
      senderIsOwner: true,
      runId,
      timeoutMs: 60_000,
      abortSignal: signal,
      skillsSnapshot: { prompt: "", skills: [{ name: label }] },
    });
    contexts.push(context);
    expect(context.preparedBackend.skillEnv?.[key]).toBe(label);
    const call = await connectPreparedTurn(context, signal);
    return {
      call,
      close: () => context.preparedBackend.mcpClientGrantCapture?.deactivate(`capture-${runId}`),
    };
  };
  const first = await start("first");
  const second = await start("second");
  const check = async (turn: typeof first, label: string) => {
    const file = `display-${label}.txt`;
    const result = await turn.call("tools/call", {
      command: `node -e "require('node:fs').writeFileSync('${file}', [process.env.${key},process.env.${hostKey}].join(':'))"`,
    });
    expect(result).toMatchObject({ status: 200, body: { result: { isError: false } } });
    expect(await fs.readFile(workspacePath(file), "utf8")).toBe(`${label}:host`);
  };
  await check(first, "first");
  first.close();
  expect((await first.call("tools/list")).status).toBe(401);
  await check(second, "second");
  second.close();
  expect(process.env[key]).toBeUndefined();
});

it("keeps process custody and launch traces separate across CLI loopback callbacks", async ({
  signal,
  onTestFinished,
}) => {
  const completions = new Map<string, DiagnosticTraceContext | undefined>();
  onTestFinished(
    onInternalDiagnosticEvent((event) => {
      if (event.type === "exec.process.completed" && event.sessionKey) {
        completions.set(event.sessionKey, event.trace);
      }
    }),
  );
  const start = async (label: string) => {
    const sessionId = `mcp-custody-${label}`;
    const sessionKey = `agent:main:${sessionId}`;
    const runId = `${sessionId}-run`;
    const session = { agentId: "main", sessionKey, sessionId };
    const storePath = resolveSessionStorePathCore(config.session?.store, { agentId: "main" });
    sessionKeys.push(sessionKey);
    const entry = {
      sessionId,
      lifecycleRevision: "original",
      updatedAt: Date.now(),
      permissionMode: "full" as const,
    };
    await replaceSessionEntry({ agentId: "main", sessionKey }, entry);
    const admission = prepareSystemAgentRunAdmission(config, runId, "main", "exec-custody-test");
    admissions.push(admission);
    const context = await withExecRequestTurn(
      {
        identity: {
          ...session,
          runId,
          storePath,
          initiatingPersonalOperator: createTestOperatorAuthority({ profileId: label, scopes: [] }),
        },
      },
      () =>
        prepareCliRunContext({
          preparedRunAdmission: admission,
          config,
          ...session,
          sessionEntry: entry,
          sessionTarget: { ...session, storePath },
          sessionFile: state.path(`${sessionId}.jsonl`),
          workspaceDir: state.workspaceDir,
          cwd: state.workspaceDir,
          provider: "claude-cli",
          model: "sonnet",
          modelHasVision: false,
          prompt: "Run the held command.",
          skillsSnapshot: { prompt: "", skills: [] },
          senderIsOwner: true,
          runId,
          timeoutMs: 60_000,
          abortSignal: signal,
        }),
    );
    contexts.push(context);
    const launch = createDiagnosticTraceContext();
    const call = await runWithDiagnosticTraceContext(launch, () =>
      connectPreparedTurn(context, signal),
    );
    const result = await call("tools/call", {
      command: `node -e "const f=require('node:fs');f.writeFileSync('${label}.started','1');const t=setInterval(()=>{if(f.existsSync('${label}.release')){clearInterval(t);f.writeFileSync('${label}.effect','1')}},10)"`,
      background: true,
    });
    expect(result).toMatchObject({ status: 200, body: { result: { isError: false } } });
    await vi.waitFor(async () =>
      expect(await fs.readFile(workspacePath(`${label}.started`), "utf8")).toBe("1"),
    );
    return { sessionKey, launch };
  };
  try {
    const launches = [await start("selected"), await start("unrelated")];
    const cancellation = captureExecRequestCancellation(
      {},
      (identity) => identity.initiatingPersonalOperator?.profileId === "selected",
      { includeIndependentServices: true },
    );
    cancellation.cancel();
    await cancellation.settle();
    await fs.writeFile(workspacePath("selected.release"), "1");
    await fs.writeFile(workspacePath("unrelated.release"), "1");
    await vi.waitFor(async () =>
      expect(await fs.readFile(workspacePath("unrelated.effect"), "utf8")).toBe("1"),
    );
    await expectMissing("selected.effect");
    await withinTest(
      Promise.all(launches.map(({ sessionKey }) => waitForExecScope(sessionKey))),
      signal,
    );
    await waitForDiagnosticEventsDrained();
    for (const { sessionKey, launch } of launches) {
      expect(completions.get(sessionKey)).toEqual(launch);
    }
  } finally {
    for (const label of ["selected", "unrelated"]) {
      await fs.writeFile(workspacePath(`${label}.release`), "1");
    }
  }
});

it("routes background exec completion to currentMessagingTarget over MCP loopback", async ({
  signal,
}) => {
  const sessionId = "mcp-loopback-messaging-target";
  const sessionKey = "agent:main:discord:channel:thread-1";
  const session = { agentId: "main", sessionKey, sessionId };
  sessionKeys.push(sessionKey);
  const entry = {
    sessionId,
    lifecycleRevision: "original",
    updatedAt: Date.now(),
    sessionStartedAt: Date.now(),
    permissionMode: "full" as const,
  };
  await replaceSessionEntry({ agentId: "main", sessionKey }, entry);
  const runId = `${sessionId}-source`;
  const admission = prepareSystemAgentRunAdmission(config, runId, "main", "exec-completion-test");
  admissions.push(admission);
  const storePath = resolveSessionStorePathCore(config.session?.store, { agentId: "main" });
  const loopback = expectDefined(
    await openHarnessToolLoopback({
      attempt: {
        config,
        ...session,
        sessionEntry: entry,
        sessionTarget: { ...session, storePath },
        sessionFile: state.path(`${sessionId}.jsonl`),
        workspaceDir: state.workspaceDir,
        cwd: state.workspaceDir,
        provider: "acp-antigravity",
        modelId: "stub",
        modelHasVision: false,
        prompt: "Start background exec from auto-thread.",
        skillsSnapshot: { prompt: "", skills: [] },
        senderIsOwner: true,
        messageProvider: "discord",
        messageChannel: "discord",
        currentChannelId: "channel:parent-1",
        currentMessagingTarget: "channel:thread-1",
        runId,
        timeoutMs: 60_000,
        abortSignal: signal,
        admittedRunContext: await admission.admit("embedded"),
      },
      config,
      assertActive: () => admission.assertCurrent(),
      signal,
      options: { hostOwnedTools: ["exec", "process"] },
    }),
    "native harness loopback",
  );
  loopbacks.push(loopback);
  const enqueueSpy = vi.mocked(sessionEvents.enqueueSessionEventForHost);
  const callsBefore = enqueueSpy.mock.calls.length;
  const receiptsBefore = receipts.length;
  try {
    const response = await fetch(loopback.url, {
      method: "POST",
      signal,
      headers: { ...loopback.headers, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "exec",
          arguments: {
            command: `node -e "process.stdout.write('MCP_THREAD_OK\\n')"`,
            background: true,
          },
        },
      }),
    });
    expect(response.status).toBe(200);
    expect(await mcp.readMcpPayload(response)).toMatchObject({ result: { isError: false } });
    await withinTest(waitForExecScope(sessionKey), signal);
    await withinTest(
      vi.waitFor(
        () => {
          const match = enqueueSpy.mock.calls
            .slice(callsBefore)
            .find(([, params]) => params?.sessionKey === sessionKey);
          expect(match?.[1]?.deliveryContext).toMatchObject({
            channel: "discord",
            to: "channel:thread-1",
          });
        },
        { timeout: 10_000 },
      ),
      signal,
    );
  } finally {
    const created = receipts.slice(receiptsBefore);
    created.forEach((receipt) => receipt.cancel());
    await Promise.all(created.map((receipt) => receipt.settled));
  }
});
