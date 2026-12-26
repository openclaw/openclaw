import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { createMemo, createSignal, onSettled } from "solid-js";
import type { SessionAgentStatus } from "../../../packages/gateway-protocol/src/session-agent-status.js";
import type { GatewaySessionRow } from "../api/types.ts";
import { compactApprovalCommand } from "../app/approval-presentation.ts";
import type { ApplicationContext } from "../app/context.ts";
import { type createQuestionPromptState, listQuestionPrompts } from "../app/question-prompt.ts";
import { projectGateway, projectOverlays } from "../lib/reactive/application.ts";
import { projectAgents } from "../lib/reactive/domain-capabilities.ts";
import { createParkedProjection } from "../lib/reactive/parked-projection.ts";
import { projectOwner } from "../lib/reactive/projection.ts";
import { createSessionSnoozeWake } from "../lib/reactive/session-snooze-wake.ts";
import { activeSessionAgentStatus, sessionRowAttention } from "../lib/session-attention.ts";
import { uiConversationMatches } from "../lib/sessions/session-key.ts";
import {
  summarizeSidebarSessionAttention,
  type SidebarSessionAttention,
} from "./app-sidebar-session-types.ts";
import { observeSessionQuestions } from "./session-questions.tsx";
import { SidebarProjectionMemo } from "./sidebar-projection-cache.ts";

type SessionAttentionResolver = (
  row: Partial<GatewaySessionRow> & { key: string },
) => SidebarSessionAttention;

export type SessionAttention = ReturnType<typeof createSessionAttention>;

export function createSessionAttention(
  context: ApplicationContext,
  questions: ReturnType<typeof createQuestionPromptState>,
  host: HTMLElement,
  presented: () => boolean,
  onSnoozeWake?: () => void,
) {
  const gateway = projectGateway(context.gateway);
  const overlays = projectOverlays(context.overlays);
  const agents = projectAgents(context.agents);
  const hello = createMemo(() => gateway.read().snapshot.hello);
  const agentsList = createMemo(() => agents.read().agentsList);
  const prompts = projectOwner(questions, (state) => state.revision);
  const [clock, setClock] = createSignal(0);
  const presentationClock = createParkedProjection(clock, presented);
  let resolverMemo = new SidebarProjectionMemo<SessionAttentionResolver>();
  let agentStatusExpiryTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  let agentStatusExpiryAt = Infinity;
  const invalidateDeadline = () => {
    if (host.isConnected) {
      resolverMemo = new SidebarProjectionMemo<SessionAttentionResolver>();
      setClock((revision) => revision + 1);
    }
  };
  const wake = createSessionSnoozeWake(() => {
    onSnoozeWake?.();
    invalidateDeadline();
  });
  observeSessionQuestions(context, questions, () => host.isConnected);
  onSettled(() => () => {
    globalThis.clearTimeout(agentStatusExpiryTimer);
    wake([]);
  });

  function resolveSessionAgentStatus(
    row: Pick<GatewaySessionRow, "agentStatus">,
  ): SessionAgentStatus | undefined {
    const status = activeSessionAgentStatus(row);
    if (status && host.isConnected && status.expiresAt < agentStatusExpiryAt) {
      globalThis.clearTimeout(agentStatusExpiryTimer);
      agentStatusExpiryAt = status.expiresAt;
      agentStatusExpiryTimer = globalThis.setTimeout(
        () => {
          agentStatusExpiryAt = Infinity;
          invalidateDeadline();
        },
        Math.max(0, status.expiresAt - Date.now() + 1),
      );
    }
    return status;
  }

  function scheduleSessionSnoozeWake(
    rows: Iterable<Pick<GatewaySessionRow, "snoozedUntil">>,
  ): void {
    wake(host.isConnected ? rows : []);
  }

  function readResolver(): SessionAttentionResolver {
    return resolverMemo.read(
      () => [
        questions.revision,
        context.overlays.snapshot.approvalQueue,
        context.gateway.snapshot.hello,
        context.agents.state.agentsList,
      ],
      () => {
        const identity = {
          hello: context.gateway.snapshot.hello,
          agentsList: context.agents.state.agentsList,
        };
        const requests = [
          ...listQuestionPrompts(questions)
            .filter((prompt) => prompt.status === "pending")
            .map((prompt) => ({
              sessionKey: prompt.sessionKey,
              agentId: prompt.agentId,
              kind: "question" as const,
              id: prompt.id,
              preview: attentionPreview(prompt.questions[0]?.question ?? ""),
              count: prompt.questions.length,
              createdAtMs: prompt.createdAtMs,
            })),
          ...context.overlays.snapshot.approvalQueue.map((approval) => ({
            sessionKey: approval.request.sessionKey,
            agentId: approval.request.agentId,
            kind: "approval" as const,
            id: approval.id,
            preview:
              approval.kind === "exec"
                ? compactApprovalCommand(approval.request.command)
                : attentionPreview(approval.pluginTitle ?? approval.request.command),
            count: 1,
            createdAtMs: approval.createdAtMs,
          })),
        ];
        return (row) => {
          const knownAttention = summarizeSidebarSessionAttention(
            requests
              .filter((request) =>
                uiConversationMatches(
                  identity,
                  row.key,
                  request.sessionKey,
                  request.agentId,
                  row.agentId,
                ),
              )
              .map((request) => ({ kind: request.kind, requests: [request] })),
          );
          if (knownAttention.kind !== "none") {
            return knownAttention;
          }
          resolveSessionAgentStatus(row);
          return sessionRowAttention(row);
        };
      },
    );
  }

  const resolve = createParkedProjection<SessionAttentionResolver>(() => {
    presentationClock();
    hello();
    agentsList();
    prompts.read();
    overlays.read();
    return readResolver();
  }, presented);

  return { resolve, readResolver, resolveSessionAgentStatus, scheduleSessionSnoozeWake };
}

function attentionPreview(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 240 ? `${truncateUtf16Safe(line, 239)}…` : line;
}
