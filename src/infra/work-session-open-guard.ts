import type { OperationalRunInstanceRef } from "../agents/operational-run-instance.js";
import { getActiveAgentRunDelegatedAuthority, getAgentRunContext } from "./agent-run-registry.js";
import type { AgentRunContext, WorkSessionOpeningState } from "./agent-run-registry.types.js";

const WORK_SESSION_OPEN_INTENT = /^업무\s*세션(?:을)?\s*새로\s*열어\s*줘[.!?~\s]*$/u;

export type WorkSessionMessageReceipt = Readonly<{
  channel: string;
  target: string;
  accountId?: string;
  text: string;
  messageId: string;
  threadIds: readonly string[];
  topLevel?: boolean;
  threadId?: string | null;
}>;

function normalizeSlackTarget(value: string | undefined): string | undefined {
  const target = value?.trim();
  if (!target) {
    return undefined;
  }
  const channel = /^(?:team:[^:]+:)?channel:(.+)$/u.exec(target)?.[1]?.trim();
  return channel || target;
}

export function resolveWorkSessionOpeningState(params: {
  provider?: string;
  inputProvenanceKind?: string;
  body?: string;
  sourceTarget?: string;
  sourceAccountId?: string;
  sourceThreadId?: string | number;
}): WorkSessionOpeningState | undefined {
  if (
    params.provider?.trim().toLowerCase() !== "slack" ||
    (params.inputProvenanceKind !== undefined && params.inputProvenanceKind !== "external_user") ||
    !WORK_SESSION_OPEN_INTENT.test(params.body?.trim() ?? "")
  ) {
    return undefined;
  }
  const sourceTarget = normalizeSlackTarget(params.sourceTarget);
  const sourceAccountId = params.sourceAccountId?.trim();
  return {
    version: 1,
    intent: "slack-work-session",
    ...(sourceTarget ? { sourceTarget } : {}),
    ...(sourceAccountId ? { sourceAccountId } : {}),
    ...(params.sourceThreadId !== undefined
      ? { sourceThreadId: String(params.sourceThreadId) }
      : {}),
  };
}

function contextForExactRun(
  operationalRunInstance: OperationalRunInstanceRef | undefined,
): AgentRunContext | undefined {
  if (!operationalRunInstance) {
    return undefined;
  }
  const context = getAgentRunContext(operationalRunInstance.runId);
  const authority = context?.delegatedAuthority;
  return authority?.operationalRunInstance.instanceId === operationalRunInstance.instanceId &&
    authority.operationalRunInstance.runId === operationalRunInstance.runId
    ? context
    : undefined;
}

function fail(state: WorkSessionOpeningState, reason: string): void {
  state.violation ??= reason;
}

/** Records only accepted, provider-confirmed sends from the exact guarded run. */
export function recordWorkSessionMessageReceipt(params: {
  operationalRunInstance?: OperationalRunInstanceRef;
  receipt: WorkSessionMessageReceipt;
}): void {
  const state = contextForExactRun(params.operationalRunInstance)?.workSessionOpening;
  if (!state || state.consumed) {
    return;
  }
  const receipt = params.receipt;
  if (receipt.channel.toLowerCase() !== "slack") {
    return;
  }
  const target = normalizeSlackTarget(receipt.target);
  const accountId = receipt.accountId?.trim();
  if (
    !target ||
    (state.sourceTarget && target !== state.sourceTarget) ||
    (state.sourceAccountId && accountId !== state.sourceAccountId)
  ) {
    return;
  }

  const explicitTopLevel = receipt.topLevel === true || receipt.threadId === null;
  if (explicitTopLevel) {
    if (state.root) {
      fail(state, "같은 요청 run에서 top-level root가 두 번 전송되었습니다.");
      return;
    }
    if (receipt.threadIds.length > 0) {
      fail(state, "top-level root receipt가 기존 thread 상속을 포함했습니다.");
      return;
    }
    if (!receipt.text.trim() || receipt.text.includes("\n")) {
      fail(state, "top-level root는 제목 한 줄만 포함해야 합니다.");
      return;
    }
    state.root = {
      title: receipt.text,
      target,
      ...(accountId ? { accountId } : {}),
      messageId: receipt.messageId,
    };
    return;
  }

  const requestedThreadId = receipt.threadId?.trim();
  if (!requestedThreadId) {
    return;
  }
  if (!state.root) {
    fail(state, "첫 reply가 top-level root보다 먼저 전송되었습니다.");
    return;
  }
  if (state.firstReply) {
    return;
  }
  if (
    requestedThreadId !== state.root.messageId ||
    !receipt.threadIds.includes(state.root.messageId)
  ) {
    fail(state, "첫 reply receipt가 생성한 top-level root에 연결되지 않았습니다.");
    return;
  }
  if (target !== state.root.target || accountId !== state.root.accountId) {
    fail(state, "top-level root와 첫 reply의 Slack account/channel이 다릅니다.");
    return;
  }
  state.firstReply = {
    messageId: receipt.messageId,
    threadId: state.root.messageId,
  };
}

export function beginWorkSessionCreate(params: {
  operationalRunInstance?: OperationalRunInstanceRef;
  label?: string;
  hasMessage: boolean;
}): (() => void) | undefined {
  const instance = params.operationalRunInstance;
  if (!instance) {
    return undefined;
  }
  const context = getAgentRunContext(instance.runId);
  const state = context?.workSessionOpening;
  if (!state) {
    return undefined;
  }

  const blocker = (reason: string): Error =>
    new Error(
      `업무 세션 생성 차단: ${reason} 원 요청 Slack route에서 top-level root → 첫 reply → 동일 제목 persistent session 순서로 다시 시도하세요.`,
    );
  if (!getActiveAgentRunDelegatedAuthority(instance)) {
    throw blocker("same-run trusted execution authority가 더 이상 active 상태가 아닙니다.");
  }
  if (state.violation) {
    throw blocker(state.violation);
  }
  if (!state.sourceTarget) {
    throw blocker("원 요청 Slack channel을 trusted source context에서 확인할 수 없습니다.");
  }
  if (state.consumed || state.creating) {
    throw blocker("같은 요청 run의 persistent session 생성은 이미 시작되었거나 완료되었습니다.");
  }
  const root = state.root;
  if (!root) {
    throw blocker("같은 요청 run에서 accepted top-level root receipt가 확인되지 않았습니다.");
  }
  if (!state.firstReply) {
    throw blocker(
      "같은 요청 run에서 생성한 root에 연결된 accepted first reply receipt가 확인되지 않았습니다.",
    );
  }
  if (!params.hasMessage) {
    throw blocker("업무 맥락·결정·다음 행동을 담은 sessions_create.message가 필요합니다.");
  }
  if (params.label !== root.title) {
    throw blocker("sessions_create.label이 Slack root의 exact 제목과 일치하지 않습니다.");
  }

  state.creating = true;
  let settled = false;
  return () => {
    if (settled) {
      return;
    }
    settled = true;
    state.creating = false;
    state.consumed = true;
  };
}

export function releaseWorkSessionCreate(
  operationalRunInstance: OperationalRunInstanceRef | undefined,
): void {
  const state = contextForExactRun(operationalRunInstance)?.workSessionOpening;
  if (state && !state.consumed) {
    state.creating = false;
  }
}
