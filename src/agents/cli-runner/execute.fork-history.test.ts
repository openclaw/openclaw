import { readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { assert, expect, it, vi } from "vitest";
import {
  fixtureReceiptClientSource,
  openFixtureReceiptChannel,
} from "../../../test/helpers/fixture-receipts.js";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { forkCliSessionBindings } from "../../config/sessions/cli-session-binding.js";
import {
  appendTranscriptMessage,
  forkSessionFromParentTranscript,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import * as nodeRuntime from "../../gateway/node-agent-cli-runtime.js";
import { NodeRegistry } from "../../gateway/node-registry.js";
import { makeClient } from "../../gateway/node-registry.test-helpers.js";
import { appendInjectedAssistantMessageToTranscript } from "../../gateway/server-methods/chat-transcript-inject.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import { createInertGatewayTestSocket } from "../../gateway/server/inert-socket.test-support.js";
import { saveExecApprovals } from "../../infra/exec-approvals-store.test-support.js";
import { saveMediaBuffer } from "../../media/store.js";
import type { NodeHostClient } from "../../node-host/client.js";
import { resolveNodeHostGatewayPlatformIdentity } from "../../node-host/gateway-platform-identity.js";
import { handleInvoke, type NodeInvokeRequestPayload } from "../../node-host/invoke.js";
import type {
  CliBackendExecuteContextV2,
  CliBackendPlugin,
} from "../../plugins/cli-backend.types.js";
import { withPluginRuntimeGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import { getProcessSupervisor } from "../../process/supervisor/index.js";
import { getUserTurnTranscriptAdmissionOwner } from "../../sessions/user-turn-transcript-admission.js";
import { settleUserTurnPendingInput } from "../../sessions/user-turn-transcript-processing.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { STOPPED_PARTIAL_MODEL_TAG } from "../../shared/transcript-only-openclaw-assistant.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { captureEnv, setTestEnvValue } from "../../test-utils/env.js";
import { resolveTestNodeExecPath } from "../../test-utils/node-process.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import * as execApprovalRequests from "../bash-tools.exec-approval-request.js";
import { rememberCliForkRequester, readLiveCliForkRequester } from "../cli-fork-requester.js";
import { requireArgAfter } from "../cli-runner.test-helpers.js";
import { persistCliCompactionCheckpoint } from "../cli-session-store.js";
import { makeRunAgentAttemptParams } from "../command/attempt-execution.cli.test-support.js";
import { buildCommonCommandRunParams } from "../command/attempt-run-params.js";
import { FailoverError } from "../failover-error.js";
import { createAgentRunDirectAbortError } from "../run-termination.js";
import { SessionManager } from "../sessions/session-manager.js";
import { buildAssistantMessage, buildUsageWithNoCost } from "../stream-message-shared.js";
import { runCliRecovery } from "./cli-run-recovery.js";
import { persistCliAssistantTranscript } from "./cli-run-transcript.js";
import {
  closePluginTestAdmissions,
  createExecution,
  SUCCESS_RESULT,
} from "./execute-plugin.test-support.js";
import { executePreparedCliRun } from "./execute.js";
import { buildCliCurrentPrompt } from "./prompt-context.js";
import { loadCliSessionPromptContext, prepareCliSessionHistoryInput } from "./session-history.js";

const { buildAnthropicCliBackend } = await loadBundledPluginFacade<{
  buildAnthropicCliBackend: () => CliBackendPlugin;
}>({ pluginId: "anthropic", artifactBasename: "api.js" });

it.for([
  ...(["reply", "direct"] as const).flatMap((entryPoint) =>
    [false, true].flatMap((partial) =>
      ["", "Remember this screenshot"].map((caption) => ({
        entryPoint,
        partial,
        caption,
        dispatch: "after",
        transport: "plugin",
      })),
    ),
  ),
  ...(["node-approval", "node-input"] as const).map((transport) => ({
    entryPoint: "direct",
    partial: false,
    caption: "",
    dispatch: transport === "node-approval" ? "before" : "after",
    transport,
  })),
  ...(["plugin", "node", "process"] as const).map((transport) => ({
    entryPoint: "direct",
    partial: false,
    caption: "",
    dispatch: "before",
    transport,
  })),
])(
  "keeps only dispatched stopped fork inputs for $entryPoint with partial=$partial and caption=$caption dispatch=$dispatch transport=$transport",
  async (scenario, { onTestFinished }) => {
    const dir = useSessionStoreTempDirs(onTestFinished, "openclaw-stopped-fork-").make();
    const env = captureEnv(["OPENCLAW_STATE_DIR"]);
    onTestFinished(() => env.restore());
    onTestFinished(clearRuntimeConfigSnapshot);
    setTestEnvValue("OPENCLAW_STATE_DIR", dir);
    setRuntimeConfigSnapshot({});
    const parent = {
      agentId: "main",
      sessionId: "parent",
      sessionKey: "agent:main:parent",
      storePath: path.join(dir, "openclaw-agent.sqlite"),
    };
    const native = { sessionId: "native-parent", resumeCheckpointId: "checkpoint" };
    const parentEntry = {
      sessionId: parent.sessionId,
      updatedAt: 1,
      cliSessionBindings: { "claude-cli": native },
    };
    await upsertSessionEntryCore(parent, parentEntry);
    await appendTranscriptMessage(parent, {
      eventId: "checkpoint",
      message: {
        ...buildAssistantMessage({
          model: { api: "cli", provider: "claude-cli", id: "test-model" },
          content: [{ type: "text", text: "Ready" }],
          stopReason: "stop",
          usage: buildUsageWithNoCost({}),
        }),
        __openclaw: {
          importedFrom: "claude-cli",
          cliSessionId: native.sessionId,
          externalId: "checkpoint",
        },
      },
    });
    const png = createSolidPngBuffer(1, 1, { r: 255, g: 128, b: 0 });
    const saved = await saveMediaBuffer(png, "image/png");
    const recorder = createUserTurnTranscriptRecorder({
      target: { ...parent, sessionEntry: parentEntry },
      input: {
        text:
          scenario.caption || (scenario.transport === "plugin" ? "" : "Remember this node input"),
        idempotencyKey: "channel-message:screenshot",
        ...(scenario.transport === "plugin"
          ? {
              media: [{ kind: "image" as const, url: `media://inbound/${saved.id}` }],
              mediaImageLayout: { slots: [{ kind: "inline" as const, factIndex: 0 }] },
            }
          : {}),
      },
    });
    await recorder.persistApproved();
    const controller = new AbortController();
    if (scenario.entryPoint === "direct") {
      const params = makeRunAgentAttemptParams({
        agentDir: path.join(dir, "agent"),
        workspaceDir: dir,
        sessionEntry: parentEntry,
        sessionKey: parent.sessionKey,
        runId: "stopped",
        userTurnTranscriptRecorder: recorder,
      });
      const { context } = await createExecution({
        config: {},
        runId: "stopped",
        timeoutMs: 60_000,
        abortSignal: controller.signal,
      });
      onTestFinished(closePluginTestAdmissions);
      Object.assign(
        context.params,
        buildCommonCommandRunParams(params, {
          disableTools: false,
          bootstrapPromptWarningSignaturesSeen: [],
        }),
        { ...parent, sessionTarget: parent, timeoutMs: 60_000 },
      );
      context.workspaceDir = dir;
      context.backendResolved.bundleMcp = false;
      const reached = createDeferred();
      const release = createDeferred();
      let ready: Promise<unknown> = reached.promise;
      let releaseProviderSetup: (() => void) | undefined;
      const inputPath = path.join(dir, "submitted.json");
      const submitted = vi.fn();
      const nodeTransport =
        scenario.transport === "node-approval" || scenario.transport === "node-input";
      let gateway: GatewayRequestContext | undefined;
      let closeNode: (() => Promise<void>) | undefined;
      const invokeNode =
        scenario.transport === "node" ? vi.spyOn(nodeRuntime, "invokeNodeClaudeCliRun") : undefined;
      onTestFinished(() => invokeNode?.mockRestore());
      if (scenario.transport === "plugin") {
        const receipts = await openFixtureReceiptChannel();
        onTestFinished(() => receipts.close());
        const program = path.join(dir, "claude.mjs");
        const initializing = path.join(dir, "initializing");
        releaseProviderSetup = () => receipts.release(initializing, "continue");
        await writeFile(
          program,
          fixtureReceiptClientSource(receipts.endpoint) +
            `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    if (message.request.subtype === "initialize" && ${scenario.dispatch === "before"}) {
      sendReceipt(${JSON.stringify(initializing)}, "initializing");
      await awaitRelease(${JSON.stringify(initializing)}, "continue");
    }
    send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
  } else if (message.type === "user") {
    writeFileSync(${JSON.stringify(inputPath)}, JSON.stringify(message));
    sendReceipt(${JSON.stringify(inputPath)}, "submitted");
  }
}
`,
        );
        const claude = buildAnthropicCliBackend();
        context.backendResolved.encodeInput = claude.encodeInput;
        const prepared = await claude.prepareExecution?.({
          workspaceDir: dir,
          provider: "claude-cli",
          modelId: context.modelId,
          executionMode: "agent",
        });
        assert(prepared?.executeV2);
        onTestFinished(async () => prepared.cleanup?.());
        context.executionTarget = { kind: "plugin", execute: prepared.executeV2 };
        Object.assign(context.preparedBackend.backend, {
          command: resolveTestNodeExecPath(),
          args: [program],
          modelArg: undefined,
          sessionArgs: undefined,
          systemPromptFileArg: undefined,
        });
        ready =
          scenario.dispatch === "before"
            ? receipts.waitFor(initializing, "initializing")
            : receipts.waitFor(inputPath, "submitted");
      } else if (nodeTransport) {
        const receipts = await openFixtureReceiptChannel();
        onTestFinished(() => receipts.close());
        const executable = path.join(dir, "node-claude.mjs");
        await writeFile(
          executable,
          "#!" +
            resolveTestNodeExecPath() +
            "\n" +
            'if (process.argv.at(-1) === "--version") { process.stdout.write("2.1.299 (Claude Code)\\n"); process.exit(0); }\n' +
            fixtureReceiptClientSource(receipts.endpoint) +
            `
import { writeFileSync } from "node:fs";
let input = "";
for await (const chunk of process.stdin) input += chunk;
writeFileSync(${JSON.stringify(inputPath)}, input);
sendReceipt(${JSON.stringify(inputPath)}, "submitted");
await awaitRelease(${JSON.stringify(inputPath)}, "finish");
`,
          { mode: 0o700 },
        );
        const nodeConfig = { tools: { exec: { mode: "ask" as const } } };
        setRuntimeConfigSnapshot(nodeConfig);
        saveExecApprovals({
          version: 1,
          defaults: { security: "allowlist", ask: "on-miss" },
          agents: {},
        });
        const registry = new NodeRegistry();
        gateway = { nodeRegistry: registry, getRuntimeConfig: () => ({}) } as GatewayRequestContext;
        const nodeController = new AbortController();
        const tasks: Promise<void>[] = [];
        const requests: NodeInvokeRequestPayload[] = [];
        const responses: unknown[] = [];
        const approvalReached = createDeferred();
        const decision = createDeferred<"allow-once">();
        const inputNotification = createDeferred();
        const register = vi
          .spyOn(execApprovalRequests, "registerExecApprovalRequestForHostOrThrow")
          .mockImplementation(async ({ approvalId }) => {
            approvalReached.resolve();
            return { id: approvalId, expiresAtMs: Date.now() + 60_000 };
          });
        const approve = vi
          .spyOn(execApprovalRequests, "resolveRegisteredExecApprovalDecision")
          .mockImplementation(() => decision.promise);
        const nodeClient: NodeHostClient = {
          serverCapabilities: new Set(["node-cli-input-submitted"]),
          async request<T>(method: string, raw?: unknown): Promise<T> {
            const value = raw as {
              id: string;
              invokeId: string;
              seq: number;
              chunk: string;
              payloadJSON?: string;
              ok: boolean;
            };
            if (method === "node.invoke.progress") {
              registry.handleInvokeProgress({
                ...value,
                nodeId: "node-proof",
                connId: "node-connection",
              });
              if (value.chunk === "\0openclaw:cli-input-submitted\0") {
                inputNotification.resolve();
              }
            } else if (method === "node.invoke.result") {
              responses.push(value.payloadJSON ? JSON.parse(value.payloadJSON) : value);
              registry.handleInvokeResult({
                ...value,
                nodeId: "node-proof",
                connId: "node-connection",
              });
            }
            return {} as T;
          },
        };
        const nodePeer = makeClient("node-connection", "node-proof", [], {
          clientId: "node-host",
          platform: resolveNodeHostGatewayPlatformIdentity(process.platform).platform,
          commands: ["agent.cli.claude.run.v1"],
          socket: createInertGatewayTestSocket((raw: unknown) => {
            const event = JSON.parse(String(raw)) as {
              event: string;
              payload: NodeInvokeRequestPayload;
            };
            if (event.event === "node.invoke.cancel") {
              nodeController.abort();
              return;
            }
            if (event.event !== "node.invoke.request") {
              return;
            }
            requests.push(event.payload);
            tasks.push(
              Promise.resolve().then(() =>
                handleInvoke(event.payload, nodeClient, { current: async () => [] }, undefined, {
                  claudePath: executable,
                  signal: nodeController.signal,
                }),
              ),
            );
          }),
        });
        Object.assign(
          nodePeer.connect.client,
          resolveNodeHostGatewayPlatformIdentity(process.platform),
        );
        registry.register(nodePeer, {
          pairingIdentity: "node-proof",
          pairingGeneration: "generation-1",
        });
        context.params.prompt = "Remember this node input";
        context.executionTarget = { kind: "node", placement: { nodeId: "node-proof", cwd: dir } };
        ready = (async () => {
          await approvalReached.promise;
          expect(requests).toHaveLength(1);
          expect(responses).toContainEqual(expect.objectContaining({ approvalRequired: true }));
          await expect(readFile(inputPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
          if (scenario.dispatch === "after") {
            decision.resolve("allow-once");
            await receipts.waitFor(inputPath, "submitted");
            await inputNotification.promise;
            expect(requests).toHaveLength(2);
            expect(await readFile(inputPath, "utf8")).toContain("Remember this node input");
          }
        })();
        closeNode = async () => {
          nodeController.abort();
          receipts.release(inputPath, "finish");
          decision.resolve("allow-once");
          registry.unregister("node-connection");
          await Promise.all(tasks);
          register.mockRestore();
          approve.mockRestore();
        };
        onTestFinished(() => closeNode?.());
      } else {
        context.params.prompt = "Do not send this";
        context.executionTarget =
          scenario.transport === "node"
            ? { kind: "node", placement: { nodeId: "node-proof" } }
            : { kind: "process" };
        context.preparedBackend.prepareCredentialUse = async () => {
          reached.resolve();
          await release.promise;
        };
        if (scenario.transport === "process") {
          const supervisor = getProcessSupervisor();
          const spawn = supervisor.spawn.bind(supervisor);
          const spy = vi.spyOn(supervisor, "spawn").mockImplementation((input) =>
            spawn(
              input.mode === "child"
                ? {
                    ...input,
                    onInputSubmitted: () => {
                      submitted();
                      input.onInputSubmitted?.();
                    },
                  }
                : input,
            ),
          );
          onTestFinished(() => spy.mockRestore());
        }
      }
      const start = () =>
        executePreparedCliRun(
          context,
          undefined,
          scenario.transport === "plugin"
            ? {
                promptImages: [
                  { type: "image", data: png.toString("base64"), mimeType: "image/png" },
                ],
              }
            : undefined,
        );
      const run = (
        gateway ? withPluginRuntimeGatewayContextResolver(() => gateway, start) : start()
      ).catch((error: unknown) => error);
      try {
        await awaitGateBeforeSettlement(ready, run, "CLI setup settled before Stop");
      } finally {
        controller.abort(createAgentRunDirectAbortError("rpc"));
        releaseProviderSetup?.();
        release.resolve();
      }
      expect(await run).toBeInstanceOf(Error);
      await closeNode?.();
      if (scenario.transport === "plugin") {
        if (scenario.dispatch === "before") {
          await expect(readFile(inputPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
        } else {
          const input = JSON.parse(await readFile(inputPath, "utf8"));
          expect(input.message.content).toContainEqual({
            type: "image",
            source: { type: "base64", media_type: "image/png", data: png.toString("base64") },
          });
        }
      }
      expect(submitted).not.toHaveBeenCalled();
      if (invokeNode) {
        expect(invokeNode).not.toHaveBeenCalled();
      }
    } else {
      getUserTurnTranscriptAdmissionOwner(recorder)?.observeExecutionPhase?.(
        "stopped",
        "model_call_started",
      );
    }
    if (scenario.caption) {
      await appendTranscriptMessage(parent, {
        message: {
          ...makeUserMessage("Keep the image in mind", Date.now()),
          __openclaw: { steerTargetRunId: "stopped" },
        },
      });
    }
    if (scenario.partial) {
      const result = await appendInjectedAssistantMessageToTranscript({
        ...parent,
        message: "Checking now.",
        abortMeta: { aborted: true, origin: "rpc", runId: "stopped" },
      });
      assert(result.ok);
    }
    controller.abort(createAgentRunDirectAbortError("rpc"));
    await settleUserTurnPendingInput(recorder, controller.signal);
    if (scenario.dispatch === "before") {
      const transcript = await SessionManager.openAsync(parent);
      const entry = transcript
        .getBranch()
        .find((row) => row.id === recorder.getAdmissionReceipt()?.entryId);
      assert(entry?.type === "message");
      expect(entry.message).not.toHaveProperty("openclawAbort");
      return;
    }
    const queued = createUserTurnTranscriptRecorder({
      target: { ...parent, sessionEntry: parentEntry },
      input: { text: "Unrelated queued request", idempotencyKey: "queued:user" },
    });
    await queued.stageApproved?.({ runId: "queued", assertCurrent: () => {} });
    await settleUserTurnPendingInput(queued, controller.signal);
    const sessionKey = "agent:main:fork";
    const fork = await forkSessionFromParentTranscript({
      ...parent,
      parentEntry,
      parentSessionKey: parent.sessionKey,
      sessionKey,
    });
    assert(fork.status === "created");
    const target = { ...parent, sessionId: fork.transcript.sessionId, sessionKey };
    await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
    const admission = prepareSystemAgentRunAdmission({}, "fork-run", "main", "stopped-fork-test");
    onTestFinished(() => admission.close());
    const params = {
      ...target,
      sessionTarget: target,
      admittedRunContext: await admission.admit("embedded"),
      runId: "fork-run",
      provider: "claude-cli",
      nativeSessionId: native.sessionId,
      cliSessionBinding: { ...native, forkNextResume: true as const },
      forkImageInput: { workspaceDir: dir },
    };
    const context = await loadCliSessionPromptContext(params);
    expect(context.forkImages ?? []).toEqual(
      scenario.transport === "node-input"
        ? []
        : [{ type: "image", data: png.toString("base64"), mimeType: "image/png" }],
    );
    expect(context.resumeContext).toContain(
      JSON.stringify([
        ...(scenario.transport === "node-input"
          ? [{ role: "user", content: "Remember this node input" }]
          : [{ role: "user", content: scenario.caption || "[Image attachment]", images: [1] }]),
        ...(scenario.caption ? [{ role: "user", content: "Keep the image in mind" }] : []),
        ...(scenario.partial
          ? [{ role: "assistant", content: `Checking now.\n${STOPPED_PARTIAL_MODEL_TAG}` }]
          : []),
      ]),
    );
    expect(context.resumeContext).not.toContain("Unrelated queued request");
    const transcript = await SessionManager.openAsync(target);
    expect(
      transcript
        .getBranch()
        .filter((entry) => entry.type === "message" && entry.message.role === "assistant"),
    ).toHaveLength(scenario.partial ? 2 : 1);
    if (!scenario.partial && scenario.caption) {
      const opening = await appendTranscriptMessage(target, {
        message: makeUserMessage("Fork work", Date.now()),
      });
      for (let index = 0; index < 6; index++) {
        await appendTranscriptMessage(target, {
          message: {
            ...makeUserMessage(`New guidance ${index}`, Date.now()),
            __openclaw: { steerTargetRunId: "opening" },
          },
        });
      }
      const bounded = await loadCliSessionPromptContext({
        ...params,
        forkRequesterUserEntryId: opening.messageId,
        liveForkRequester: { runId: "opening" },
      });
      expect(bounded.resumeContext).not.toMatch(/Remember this screenshot|Keep the image in mind/);
      expect(bounded.forkImages).toBeUndefined();
    } else if (!scenario.partial) {
      await persistCliCompactionCheckpoint({
        ...parent,
        provider: "claude-cli",
        expectedSession: parentEntry,
        binding: { ...native, resumeCheckpointId: "summary" },
      });
      const compacted = await readSessionEntryReadOnlyInWorker({
        ...parent,
        readConsistency: "latest",
      });
      expect(compacted?.cliSessionBindings?.["claude-cli"]?.compactionAnchor?.entryId).toBe(
        recorder.getAdmissionReceipt()?.entryId,
      );
    }
  },
);

const directive = "Report the final row.";
const openingRequest = "Inspect the table. ".padEnd(3_000 - directive.length, "x") + directive;

function expectOpeningRequest(request: CliBackendExecuteContextV2 | undefined) {
  assert(request);
  const input = [
    request.prompt,
    request.promptContext?.prependContext,
    request.promptContext?.appendContext,
  ].join("\n");
  expect(input.split("Inspect the table.")).toHaveLength(2);
  expect(input.split(directive)).toHaveLength(2);
  expect(input).toContain(openingRequest);
}

function screenshotMedia(ids: string[]) {
  return {
    media: ids.map((id) => ({ kind: "image" as const, url: `media://inbound/${id}` })),
    mediaImageLayout: {
      slots: ids.map((_, factIndex) => ({ kind: "inline" as const, factIndex })),
    },
  };
}

const forkAt = it.for([
  "reply",
  "reply with caption",
  "compaction summary",
  "summary at reset",
] as const);

forkAt("replays the stopped turn after a pinned %s", async (scenario, { onTestFinished }) => {
  const captioned = scenario === "reply with caption";
  const checkpoint = captioned ? "reply" : scenario;
  const dir = useSessionStoreTempDirs(onTestFinished, "openclaw-fork-history-").make();
  vi.stubEnv("OPENCLAW_STATE_DIR", dir);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const { context } = await createExecution({
    config: {},
    timeoutMs: 60_000,
    resumeArgs: ["--resume", "{sessionId}"],
  });
  onTestFinished(closePluginTestAdmissions);
  const native = { sessionId: "native-parent", resumeCheckpointId: "completed-checkpoint" };
  const parent = {
    agentId: "main",
    sessionKey: "agent:main:parent",
    sessionId: "parent",
    storePath: path.join(dir, "openclaw-agent.sqlite"),
  };
  let parentEntry: InternalSessionEntry = {
    sessionId: parent.sessionId,
    updatedAt: 1,
    cliSessionBindings: { "claude-cli": native },
  };
  await upsertSessionEntryCore(parent, parentEntry);
  const appendUser = (text: string, idempotencyKey?: string) => {
    const message = { ...makeUserMessage(text, Date.now()), idempotencyKey };
    return SessionManager.appendMessageToTranscriptAsync(parent, message);
  };
  await appendUser("already at checkpoint");
  const seed = await persistCliAssistantTranscript({
    runParams: { ...context.params, ...parent, persistAssistantTranscript: true },
    text: "saved anchor",
    modelId: "sonnet",
    stopReason: "stop",
    nativeIdentity: { cliSessionId: native.sessionId, externalId: native.resumeCheckpointId },
  });
  assert(seed.owned);
  if (checkpoint !== "reply") {
    await appendUser("before compaction", "old-stop:user");
    const before = await appendInjectedAssistantMessageToTranscript({
      ...parent,
      message: "old stopped reply",
      abortMeta: { aborted: true, origin: "rpc", runId: "old-stop" },
    });
    assert(before.ok);
    if (checkpoint === "summary at reset") {
      const manager = await SessionManager.openAsync(parent);
      await manager.appendResetBoundaryAsync("reset");
    }
    await persistCliCompactionCheckpoint({
      ...parent,
      provider: "claude-cli",
      expectedSession: parentEntry,
      binding: { ...native, resumeCheckpointId: "summary-checkpoint" },
    });
    const saved = await readSessionEntryReadOnlyInWorker({
      ...parent,
      readConsistency: "latest",
    });
    assert(saved?.cliSessionBindings?.["claude-cli"]?.resumeCheckpointId === "summary-checkpoint");
    parentEntry = saved;
  }
  await appendUser("Remember STOPPED-123", "stopped:user");
  const partial = await appendInjectedAssistantMessageToTranscript({
    ...parent,
    message: "BEGIN-FABLE" + "```x".repeat(748),
    abortMeta: { aborted: true, origin: "rpc", runId: "stopped" },
  });
  assert(partial.ok);
  await appendUser("other model question");
  const other = await persistCliAssistantTranscript({
    runParams: {
      ...context.params,
      ...parent,
      provider: "other-cli",
      runId: "other-run",
      persistAssistantTranscript: true,
    },
    text: "other model answer",
    modelId: "other-model",
    stopReason: "stop",
  });
  assert(other.owned);
  const png = createSolidPngBuffer(1, 1, { r: 255, g: 0, b: 0 });
  const middlePng = createSolidPngBuffer(1, 1, { r: 0, g: 255, b: 0 });
  const middle = checkpoint === "reply" ? await saveMediaBuffer(middlePng, "image/png") : undefined;
  const saved = middle ? await saveMediaBuffer(png, "image/png") : undefined;
  let requesterId: string | undefined;
  if (middle && saved) {
    const message = {
      ...makeUserMessage(captioned ? openingRequest : "", Date.now()),
      __openclaw: screenshotMedia(captioned ? [saved.id, middle.id] : [saved.id]),
    };
    requesterId = await SessionManager.appendMessageToTranscriptAsync(parent, message);
    const correction = {
      ...makeUserMessage("Use only the screenshot immediately before this message", Date.now()),
      __openclaw: { steerTargetRunId: context.params.runId },
    };
    await SessionManager.appendMessageToTranscriptAsync(parent, correction);
  }
  await appendUser("unrelated queued input");
  const sessionKey = "agent:main:fork";
  const fork = await forkSessionFromParentTranscript({
    ...parent,
    parentEntry,
    parentSessionKey: parent.sessionKey,
    sessionKey,
  });
  assert(fork.status === "created");
  const target = { ...parent, sessionKey, sessionId: fork.transcript.sessionId };
  await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
  await appendUser("parent only after fork");
  const binding = forkCliSessionBindings(parentEntry, () => true)?.["claude-cli"];
  assert(binding?.forkNextResume);
  context.params = {
    ...context.params,
    ...target,
    sessionTarget: target,
    cliSessionBinding: binding,
    cliSessionResumeAt: binding.resumeCheckpointId,
    forkCliSessionOnResume: binding.forkNextResume,
    prompt: "What was stopped?",
  };
  context.reusableCliSession = { mode: "reuse", sessionId: binding.sessionId };
  const load = (
    rawTranscriptReseedReason: "session-expired" | "auth-unknown",
    resumeCheckpointId = binding.resumeCheckpointId,
  ) =>
    loadCliSessionPromptContext({
      ...context.params,
      nativeSessionId: binding.sessionId,
      cliSessionBinding: { ...binding, resumeCheckpointId },
      rawTranscriptReseedReason,
      tools: [{ name: "sessions_history" }],
    });
  expect((await load("auth-unknown")).resumeContext).toBeUndefined();
  expect((await load("session-expired", "missing-checkpoint")).resumeContext).toBeUndefined();
  const history = await load("session-expired");
  context.resumeContext = history.resumeContext;
  context.promptContext = {
    prependContext: buildCliCurrentPrompt(context.params, context.reusableCliSession, {
      ...history,
      privateContext: true,
    }).prependContext,
  };
  context.backendResolved.bundleMcp = false;
  context.preparedBackend.backend = {
    ...context.preparedBackend.backend,
    forkArg: "--fork-session",
    resumeAtArg: "--resume-session-at",
    jsonlDialect: "claude-stream-json",
  };
  context.params.claimCliSessionFork = async () => true;
  context.params.persistCliSessionForkSuccessor = vi.fn();
  const execute = vi.fn(async function* (_request: CliBackendExecuteContextV2) {
    yield SUCCESS_RESULT;
  });
  context.executionTarget = { kind: "plugin", execute };
  await executePreparedCliRun(context, binding.sessionId);
  const request = execute.mock.calls[0]?.[0];
  assert(request);
  const args = [...request.args];
  expect(requireArgAfter(args, "--resume")).toBe(native.sessionId);
  expect(request.args).toContain("--fork-session");
  expect(requireArgAfter(args, "--resume-session-at")).toBe(
    checkpoint === "reply" ? native.resumeCheckpointId : "summary-checkpoint",
  );
  expect(request.prompt).toBe("What was stopped?");
  expect(request.promptContext?.prependContext ?? "").toContain("Remember STOPPED-123");
  expect(request.promptContext?.prependContext).toContain("BEGIN-FABLE");
  const quoted = request.promptContext?.prependContext ?? "";
  const partialText: unknown = JSON.parse(
    quoted.match(/"content":("BEGIN-FABLE[^"]*")/u)?.[1] ?? "null",
  );
  assert(typeof partialText === "string");
  expect.soft(partialText).toContain("…[truncated]");
  expect.soft(partialText.endsWith(STOPPED_PARTIAL_MODEL_TAG)).toBe(true);
  expect.soft(partialText.length).toBeLessThanOrEqual(2_000);
  if (checkpoint !== "summary at reset") {
    expect.soft(quoted).toContain('using "other-cli/other-model"');
    expect
      .soft(quoted)
      .toContain(`mcp__openclaw__sessions_history(${JSON.stringify({ sessionKey, limit: 100 })})`);
  }
  expect(quoted).not.toMatch(/other model (question|answer)/u);
  expect(request.promptContext?.prependContext).not.toMatch(
    /already at checkpoint|saved anchor|parent only after fork|unrelated queued input|before compaction/,
  );
  if (requesterId) {
    assert(middle);
    assert(saved);
    rememberCliForkRequester(
      {
        agentId: target.agentId,
        canonicalKey: target.sessionKey,
        readSource: { agentId: target.agentId, path: target.storePath },
      },
      target,
      { userEntryId: requesterId, run: context.params.admittedRunContext.operationalRunInstance },
    );
    const middleImage = {
      type: "image",
      mimeType: "image/png",
      data: middlePng.toString("base64"),
    };
    const fresh = (
      reason: "message-policy" | "auth-unknown" | "cwd" | "session-expired" = "message-policy",
      child = target,
      opener = requesterId,
      nativeSessionId?: string,
    ) =>
      loadCliSessionPromptContext({
        ...context.params,
        ...child,
        sessionTarget: child,
        nativeSessionId,
        rawTranscriptReseedReason: reason,
        allowRawTranscriptReseed: true,
        forkRequesterUserEntryId: opener,
        liveForkRequester: opener
          ? readLiveCliForkRequester(child, "claude-cli", opener)
          : undefined,
        forkImageInput: { workspaceDir: dir },
        userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
          target: { ...child, sessionEntry: undefined },
          input: { text: "read the screenshot" },
        }),
      });
    expect((await fresh("auth-unknown")).forkImages).toBeUndefined();
    const opening = await fresh();
    expect(opening.forkImages).toEqual([
      { type: "image", mimeType: "image/png", data: png.toString("base64") },
      ...(captioned ? [middleImage] : []),
    ]);
    assert(opening.resumeContext && opening.forkImages);
    if (captioned) {
      const freshHistory = await prepareCliSessionHistoryInput({
        messages: opening.reseedMessages,
        prompt: context.params.prompt,
        workspaceDir: dir,
      });
      await executePreparedCliRun(
        {
          ...context,
          ...freshHistory,
          resumeContext: opening.resumeContext,
          reusableCliSession: { mode: "none" },
          params: {
            ...context.params,
            forkCliSessionOnResume: false,
            cliSessionResumeAt: undefined,
          },
        },
        undefined,
        { forkImages: opening.forkImages },
      );
      const first = execute.mock.calls.at(-1)?.[0];
      expect(first?.promptContext?.forkInputImages).toEqual(opening.forkImages);
      expectOpeningRequest(first);
    } else {
      expect(opening.resumeContext).toContain("[Image attachment]");
    }
    const rejected = await fresh("session-expired", target, requesterId, binding.sessionId);
    Object.assign(
      context,
      rejected,
      await prepareCliSessionHistoryInput({
        messages: rejected.reseedMessages,
        prompt: context.params.prompt,
        workspaceDir: dir,
      }),
    );
    const retry = (code?: string, reason: "session_expired" | "timeout" = "session_expired") =>
      runCliRecovery({
        context,
        executeAttempt: async (sessionId, options) => {
          if (sessionId) {
            throw new FailoverError("cannot resume fork", { reason, code });
          }
          return executePreparedCliRun(
            {
              ...context,
              params: {
                ...context.params,
                forkCliSessionOnResume: options?.forkCliSessionOnResume,
                cliSessionResumeAt: options?.resumeAt,
              },
            },
            sessionId,
            { ...options, forkImages: rejected.forkImages },
          );
        },
        finishAttempt: async () => ({ meta: { durationMs: 0 } }),
        finishDeliveredFailure: async () => undefined,
        onTerminalFailure: async () => {},
      });
    for (const [code, reason] of [
      ["cli_resume_at_unsupported", "session_expired"],
      [undefined, "session_expired"],
      ["cli_no_output_timeout", "timeout"],
    ] as const) {
      await retry(code, reason);
      const replacement = execute.mock.calls.at(-1)?.[0];
      const imageReference = rejected.freshForkImageContext?.match(/\[Image message \d+\]/u)?.[0];
      assert(imageReference);
      expect(replacement?.prompt.indexOf(imageReference)).toBeGreaterThanOrEqual(0);
      expect(replacement?.prompt.indexOf(imageReference)).toBeLessThan(
        replacement?.prompt.indexOf("Use only the screenshot immediately before this message") ??
          -1,
      );
      expect(replacement?.promptContext?.forkInputImages).toEqual(opening.forkImages);
      expect(replacement?.promptContext?.prependContext).toContain(
        captioned ? '"images":[1,2]' : '"images":[1]',
      );
      if (captioned) {
        expectOpeningRequest(replacement);
      }
      expect(replacement?.promptContext?.prependContext).not.toMatch(
        /STOPPED-123|BEGIN-FABLE|unrelated queued input/,
      );
    }
    await Promise.all([unlink(saved.path), unlink(middle.path)]);
    const unavailable = await fresh("session-expired", target, requesterId, binding.sessionId);
    const unavailablePrompt = "Read the unavailable screenshots";
    await executePreparedCliRun(
      {
        ...context,
        ...unavailable,
        ...(await prepareCliSessionHistoryInput({
          messages: unavailable.reseedMessages,
          prompt: unavailablePrompt,
          workspaceDir: dir,
        })),
        params: {
          ...context.params,
          prompt: unavailablePrompt,
          cliSessionResumeAt: undefined,
          forkCliSessionOnResume: false,
        },
      },
      undefined,
      { forkImages: unavailable.forkImages },
    );
    const unavailableRequest = execute.mock.lastCall?.[0];
    expect(unavailableRequest?.promptContext?.appendContext).toContain(
      "Attached screenshots in order: none.",
    );
    expect(unavailableRequest?.promptContext?.prependContext).toContain("[Image message ");
    if (captioned) {
      expectOpeningRequest(unavailableRequest);
    }
    await Promise.all([writeFile(saved.path, png), writeFile(middle.path, middlePng)]);
    assert(rejected.freshForkImageContext);
    context.openClawHistoryPrompt = rejected.freshForkImageContext;
    context.beforeModelRequest = async ({ prompt }) => ({ prompt });
    await retry();
    expect(execute.mock.calls.at(-1)?.[0].promptContext?.forkInputImages).toBeUndefined();
    context.openClawHistoryPrompt = undefined;
    context.reusableCliSession = { mode: "none" };
    context.params.cliSessionResumeAt = undefined;
    context.resumeContext = opening.resumeContext;
    context.forkImages = opening.forkImages;
    context.forkImageSources = opening.forkImageSources;
    context.params.prompt = opening.resumeContext;
    context.beforeModelRequest = async ({ prompt, prependContext }) => {
      expect(prependContext).toContain(opening.resumeContext);
      return { prompt };
    };
    await executePreparedCliRun(context, undefined, { forkImages: opening.forkImages });
    expect(execute.mock.calls.at(-1)?.[0].promptContext?.forkInputImages).toBeUndefined();
    const taskId = await SessionManager.appendMessageToTranscriptAsync(
      target,
      makeUserMessage("Delegate reading the screenshot", Date.now()),
    );
    expect((await fresh()).forkImages).toBeUndefined();
    const steerPng = createSolidPngBuffer(1, 1, { r: 0, g: 0, b: 255 });
    const run = context.params.admittedRunContext.operationalRunInstance;
    for (const steerTargetRunId of ["another-run", run.runId]) {
      const steerImage = await saveMediaBuffer(
        steerTargetRunId === run.runId ? steerPng : png,
        "image/png",
      );
      const message = {
        ...makeUserMessage("Look at this screenshot " + "```x".repeat(4_000), Date.now()),
        __openclaw: {
          steerTargetRunId,
          ...screenshotMedia(
            !captioned && steerTargetRunId === run.runId
              ? [middle.id, steerImage.id]
              : [steerImage.id],
          ),
        },
      };
      await SessionManager.appendMessageToTranscriptAsync(target, message);
    }
    const correction = {
      ...makeUserMessage("Use the revised design", Date.now()),
      __openclaw: { steerTargetRunId: run.runId },
    };
    await SessionManager.appendMessageToTranscriptAsync(target, correction);
    const leafKey = "agent:main:leaf";
    const nested = await forkSessionFromParentTranscript({
      ...target,
      parentEntry: { sessionId: target.sessionId, updatedAt: 1 },
      parentSessionKey: sessionKey,
      sessionKey: leafKey,
    });
    assert(nested.status === "created");
    const leaf = { ...target, sessionKey: leafKey, sessionId: nested.transcript.sessionId };
    await upsertSessionEntryCore(leaf, { sessionId: leaf.sessionId, updatedAt: 1 });
    const requesterTarget = {
      canonicalKey: leafKey,
      agentId: leaf.agentId,
      readSource: { agentId: leaf.agentId, path: leaf.storePath },
    };
    const requester = { userEntryId: taskId, run };
    const checkpointLeaf = { ...leaf, cliSessionBindings: { "claude-cli": binding } };
    execute.mockImplementation(async function* (cliRequest) {
      const child = cliRequest.args.includes("--fork-session") ? checkpointLeaf : leaf;
      rememberCliForkRequester(requesterTarget, child, requester);
      yield SUCCESS_RESULT;
    });
    const steered = [
      ...(captioned ? [] : [middleImage]),
      { type: "image", mimeType: "image/png", data: steerPng.toString("base64") },
    ];
    rememberCliForkRequester(requesterTarget, leaf, requester);
    expect((await fresh("cwd", leaf, taskId)).forkImages).toEqual(steered);
    await executePreparedCliRun(context, undefined, { forkImages: opening.forkImages });
    expect((await fresh("message-policy", leaf, taskId)).forkImages).toEqual(steered);
    context.beforeModelRequest = undefined;
    await executePreparedCliRun(context, undefined, { forkImages: opening.forkImages });
    expect(execute.mock.lastCall?.[0].promptContext?.appendContext).toContain(
      captioned ? "Attached screenshots in order: 1, 2." : "Attached screenshots in order: 1.",
    );
    const inherited = await fresh("message-policy", leaf, taskId);
    expect(inherited.forkImages).toEqual([...steered, ...opening.forkImages]);
    expect(inherited.reseedMessages.slice(-2)).toMatchObject([
      { content: "[Image message 2]" },
      { content: "Use the revised design" },
    ]);
    const captions = inherited.resumeContext?.split("```json\n")[1]?.split("\n```")[0];
    assert(captions);
    expect(captions).toContain("…[truncated]");
    expect(captions).not.toContain("```");
    const quotedImages: { content: string }[] = JSON.parse(captions);
    const groups = captioned ? [[1, 2], [3]] : [[1], [2, 3]];
    expect(quotedImages).toMatchObject(groups.map((images) => ({ images })));
    expect(quotedImages[0]?.content).toBe(captioned ? openingRequest : "[Image attachment]");
    expect(quotedImages[1]).toMatchObject({
      reference: "[Image message 2]",
      content: expect.stringContaining("Look at this screenshot"),
    });
    expect(quotedImages.map(({ content }) => content).join("").length).toBeLessThanOrEqual(
      12 * 1024,
    );
    const checkpointOpening = await loadCliSessionPromptContext({
      ...context.params,
      nativeSessionId: binding.sessionId,
      forkRequesterUserEntryId: requesterId,
      forkImageInput: { workspaceDir: dir },
    });
    Object.assign(context, checkpointOpening);
    context.reusableCliSession = { mode: "reuse", sessionId: binding.sessionId };
    context.params.cliSessionResumeAt = binding.resumeCheckpointId;
    await executePreparedCliRun(context, binding.sessionId, {
      forkImages: checkpointOpening.forkImages,
    });
    expect((await fresh("cwd", leaf, taskId)).forkImages).toEqual([
      ...steered,
      ...opening.forkImages,
    ]);
    rememberCliForkRequester(requesterTarget, checkpointLeaf, requester);
    expect((await fresh("cwd", leaf, taskId)).forkImages).toEqual(steered);
    await executePreparedCliRun(context, binding.sessionId, {
      forkImages: checkpointOpening.forkImages,
    });
    await unlink(middle.path);
    const missing = await fresh("cwd", leaf, taskId);
    await executePreparedCliRun(
      {
        ...context,
        ...missing,
        params: {
          ...context.params,
          prompt: "Read the screenshots",
          cliSessionResumeAt: undefined,
          forkCliSessionOnResume: false,
        },
        reusableCliSession: { mode: "none" },
      },
      undefined,
      { forkImages: missing.forkImages },
    );
    const sent = execute.mock.lastCall?.[0].promptContext;
    expect(sent?.forkInputImages?.map((image) => image.data)).toEqual(
      [steerPng, png].map((image) => image.toString("base64")),
    );
    expect(sent?.prependContext).toContain(captions);
    expect(sent?.appendContext).toContain("Attached screenshots in order: 3, 1.");
  }
  expect(quoted.match(/old stopped reply/gu) ?? []).toHaveLength(
    checkpoint === "compaction summary" ? 1 : 0,
  );
});
