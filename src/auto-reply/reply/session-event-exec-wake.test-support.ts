import { type TestContext, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import {
  admitModelTurn,
  completionConfig,
} from "../../agents/bash-tools.lifecycle.test-support.js";
import {
  listSessionPendingInputs,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../../config/sessions/session-accessor.sqlite-read.js";
import { resolveSessionLifecycleTerminal } from "../../config/sessions/session-run-lifecycle-projection.js";
import { captureQueuedOperatorRecoverySource } from "../../gateway/operator-run-recovery-source.js";
import {
  pairedOperator,
  recoveryFixture,
} from "../../gateway/operator-run-recovery.test-support.js";
import { continueSessionQueuedInputs } from "../../gateway/queued-chat-inputs.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { resetSystemEventsForTest } from "../../infra/system-events.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import type {
  PluginHookBeforeMessageWriteEvent,
  PluginHookRegistration,
} from "../../plugins/hook-types.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { resetGatewayWorkAdmission } from "../../process/gateway-work-admission.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { owe } from "../../sessions/owed.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import * as wakeOwner from "../../sessions/wake.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import * as routedReplies from "./route-reply.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "./session-event-handoff.js";
import { configureEventState } from "./session-event.test-support.js";

export const scope = { agentId: "main", sessionKey: "agent:main:owed-start" };
export const sessionId = "owed-start-session";
export const result = "RESULT_A";
export const route = { channel: "telegram", to: "123" };

async function setupExecWakeState(state: OpenClawTestState, signal: AbortSignal) {
  const config = completionConfig(state.workspaceDir);
  await configureEventState(state, config);
  await replaceSessionEntry(scope, { sessionId, updatedAt: Date.now(), permissionMode: "full" });
  let target = await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey);
  const storePath = target.storePath!;
  const to = chatRef({ ...scope, storePath });
  const wait = <T>(work: PromiseLike<T>) => withinTest(work, signal);
  return {
    state,
    database: () => openOpenClawAgentDatabase({ agentId: scope.agentId, env: state.env }).db,
    success: async (params: Parameters<typeof admitModelTurn>[0]) => {
      await admitModelTurn(params);
      return { payloads: [{ text: "Result received." }], meta: { durationMs: 1 } };
    },
    config,
    wait,
    get target() {
      return target;
    },
    async refreshTarget() {
      target = await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey);
    },
    async save(
      id = "exec:0",
      text = result,
      operatorSource?: ReturnType<typeof captureQueuedOperatorRecoverySource>,
    ) {
      const item = {
        id,
        to,
        text,
        kind: "exec" as const,
        originFacts: operatorSource && { operatorSource },
      };
      await owe(item);
      return item;
    },
    send(text = result, id = "exec:0") {
      return enqueueSessionEventForHost(text, {
        ...scope,
        source: "exec",
        execResultStored: true,
        contextKey: id,
        sourceTurnId: id,
        expectedTarget: target,
      });
    },
    wake(
      owed: Parameters<typeof owe>[0],
      deliveryContext?: typeof route,
      admit = async () => ({ target }),
    ) {
      return wait(
        wakeOwner.wakeForOwed({
          owed,
          requester: "owner",
          admit,
          sessionId,
          options: { deliveryContext },
        }).settled,
      );
    },
    items: async () => (await listSessionPendingInputs({ ...scope, sessionId, storePath })).items,
    events: () => loadTranscriptEvents({ ...scope, sessionId }),
  };
}

export type ExecFixture = Awaited<ReturnType<typeof setupExecWakeState>>;

export async function withExecWakeState(
  label: string,
  signal: AbortSignal,
  use: (fixture: ExecFixture) => Promise<void>,
) {
  await withOpenClawTestState({ label, env: { OPENCLAW_TEST_FAST: "0" } }, async (state) => {
    try {
      await use(await setupExecWakeState(state, signal));
    } finally {
      await drainGlobalSingletonLifecycleState("restart");
      resetGlobalHookRunner();
      resetSystemEventsForTest();
      resetGatewayWorkAdmission();
    }
  });
}

export async function recovery(exec: ExecFixture) {
  const fixture = await recoveryFixture(
    exec.state.stateDir,
    ensureProfileForEmail("exec@example.test").id,
    {
      ...scope,
      sessionId,
      config: exec.config,
      device: pairedOperator(),
    },
  );
  await replaceSessionEntry(scope, {
    ...fixture.entry,
    lifecycleRevision: "original",
    updatedAt: Date.now(),
    sessionStartedAt: Date.now(),
    permissionMode: "full",
  });
  await exec.refreshTarget();
  return { ...fixture, source: captureQueuedOperatorRecoverySource(fixture.sourceAuthority) };
}

export function installHook(hook: PluginHookRegistration) {
  const registry = createEmptyPluginRegistry();
  registry.typedHooks.push(hook);
  initializeGlobalHookRunner(registry);
}
export function rewriteUser(convert: (text: string) => PersistedUserTurnMessage["content"]) {
  const rewrite = vi.fn(convert);
  installHook({
    hookName: "before_message_write",
    pluginId: "rewrite",
    source: "test",
    handler: ({ message }: PluginHookBeforeMessageWriteEvent) => {
      if (message.role === "user" && typeof message.content === "string") {
        return { message: { ...message, content: rewrite(message.content) } };
      }
      return undefined;
    },
  });
  return rewrite;
}
export async function userContents(exec: ExecFixture) {
  return (await exec.events())
    .map(readTranscriptEventMessage)
    .flatMap((m) => (m?.role === "user" ? [m.content] : []));
}
export function lifecycleErrors(onTestFinished: TestContext["onTestFinished"]) {
  const errors: { status: string | undefined; suppressed: boolean }[] = [];
  onTestFinished(
    onAgentEvent((event) => {
      if (event.stream === "lifecycle" && event.data.phase === "error") {
        errors.push({
          status: resolveSessionLifecycleTerminal(event).status,
          suppressed: event.data.suppressErrorNotice === true,
        });
      }
    }),
  );
  return errors;
}
export const routeReplies = () =>
  vi.spyOn(routedReplies, "routePreparedReply").mockResolvedValue({ ok: true, delivered: true });
export const payloads = (routed: ReturnType<typeof routeReplies>) =>
  routed.mock.calls.map(([{ plan }]) => plan.payload);

export async function startExecution(params: Parameters<typeof admitModelTurn>[0]) {
  await params.preparedRunAdmission?.admit("gateway", params.runId);
  await params.onExecutionStarted?.();
  await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
}

export function setStoredContent(
  exec: ExecFixture,
  id: string,
  content: PersistedUserTurnMessage["content"],
  prepared: boolean,
  stripKind = false,
) {
  exec
    .database()
    .prepare(
      `UPDATE session_pending_inputs SET message_json = json_patch(message_json, ?) WHERE idempotency_key = ?`,
    )
    .run(
      JSON.stringify({
        content,
        execWritePrepared: prepared || null,
        ...(stripKind ? { kind: null } : {}),
      }),
      id,
    );
}

export async function restart(fixture: Awaited<ReturnType<typeof recovery>>, signal: AbortSignal) {
  using wakes = vi.spyOn(wakeOwner, "wakeForOwed");
  resetGatewayWorkAdmission();
  await continueSessionQueuedInputs(fixture.context, fixture.target, {
    signal,
    assertCurrent: fixture.assertCurrent,
  });
  await withinTest(Promise.all(wakes.mock.results.map(({ value }) => value.settled)), signal);
  return wakes.mock.calls.length;
}
