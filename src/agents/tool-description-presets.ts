const SECRET_EGRESS_USAGE_PROMPT =
  "Gateway-host commands: use auto-injected opaque env sentinel under stored name. No secret templates; never override/print that variable. Native shell/sandbox/node: no protected injection. First command snapshots store for run; late saves need next turn.";

// Compact built-in summaries shown in tool inventories and model-facing tool
// descriptions when a longer contextual description is assembled elsewhere.
export const EXEC_TOOL_DISPLAY_SUMMARY = "Run shell now.";
export const PROCESS_TOOL_DISPLAY_SUMMARY = "Inspect/control exec sessions.";
export const CRON_TOOL_DISPLAY_SUMMARY =
  "Schedule reminders, automations, wake events. To create, first call plan with names:[all requested names], then add each job (position:1,2,… if several). No user-supplied IDs.";
export const SESSIONS_LIST_TOOL_DISPLAY_SUMMARY = "List visible sessions; filters/previews.";
export const SESSIONS_HISTORY_TOOL_DISPLAY_SUMMARY = "Read sanitized session history.";
export const SESSIONS_SEARCH_TOOL_DISPLAY_SUMMARY = "Search past chats.";
export const SESSIONS_SEND_TOOL_DISPLAY_SUMMARY = "Run same-Gateway session/agent.";
export const SESSIONS_SEND_RESULT_GUIDANCE =
  'Accepted results report target admission as `targetDisposition: "queued"` or `"steered"`; `delivery.status` is only later reply delivery state, and neither proves target completion.';
export const SESSIONS_SPAWN_TOOL_DISPLAY_SUMMARY =
  "Spawn hidden subagent (ephemeral) or visible work session (durable).";
export const SESSIONS_SPAWN_SUBAGENT_TOOL_DISPLAY_SUMMARY = "Spawn subagent session.";
export const AGENTS_WAIT_TOOL_DISPLAY_SUMMARY = "Wait for collector subagents.";
export const SESSION_STATUS_TOOL_DISPLAY_SUMMARY = "Show session status/model/usage.";
export const ASK_USER_TOOL_DISPLAY_SUMMARY = "Ask the user and wait for an answer.";
export const SUGGEST_TASK_TOOL_DISPLAY_SUMMARY = "Suggest follow-up work for operator approval.";
export const DISMISS_TASK_TOOL_DISPLAY_SUMMARY = "Withdraw a pending task suggestion.";
export const SKILL_WORKSHOP_TOOL_DISPLAY_SUMMARY =
  "Save, improve, archive, and restore your learned skills.";
export const SKILL_LIBRARY_TOOL_DISPLAY_SUMMARY = "Author skills in the personal library";

export function describeAgentsListTool(sessionsSpawnAvailable: boolean): string {
  return sessionsSpawnAvailable
    ? 'List configured agent ids with name/model/runtime metadata, allowed as `sessions_spawn(runtime:"subagent")` targets.'
    : "List configured agent ids with name/model/runtime metadata that can be used as subagent spawn targets.";
}

export function describeAgentsWaitTool(sessionsSpawnAvailable: boolean): string {
  const targets = sessionsSpawnAvailable
    ? "collector subagents started by sessions_spawn collect=true"
    : "collector subagent runs";
  return `Wait for ${targets}. Pass their runId values in ids. Returns once any completes (completed results incl. structured output, plus pending ids) or on timeoutSeconds; with awaitResults=true, once all complete or on timeoutSeconds when given.`;
}

// Mirrors plugin-sdk SessionToolsVisibility; kept local because importing that
// module here would close an agents<->plugin-sdk madge cycle. Call sites pass
// the policy union, so a new mode fails compilation at every consumer.
type SessionVisibilityScope = "self" | "tree" | "channel" | "agent" | "all";

// Single source for model-facing session-visibility scope wording; every tool
// description or warning that explains visibility renders through this so the
// prose cannot drift from the session-visibility checker.
const SESSION_VISIBILITY_SCOPE_COPY = {
  self: "current session only",
  tree: "current session + own spawn subtree; the main session sees all sessions of its agent",
  channel:
    "current session + verified same-agent channel threads; other channels and unknown routes denied",
  agent: "all sessions of this agent",
  all: "all sessions, cross-agent per tools.agentToAgent",
} satisfies Record<SessionVisibilityScope, string>;

export function describeSessionVisibilityScope(
  visibility: SessionVisibilityScope,
  options?: { spawnRestricted?: boolean },
): string {
  // Sandboxed sessions under the "spawned" clamp list/read only spawned rows.
  if (options?.spawnRestricted && visibility === "tree") {
    return "current session + own spawn subtree (sandbox: spawned sessions only)";
  }
  return SESSION_VISIBILITY_SCOPE_COPY[visibility];
}

export const SESSION_LINK_RULE_DESCRIPTION =
  "How to build Control UI URLs for sessionKey values in this result.";

type SessionLinkDescriptionOptions = { sessionLinkBase?: string };

export function describeSessionLinkRule(base: string): string {
  return `When pointing the user at a session, cite its Control UI URL: main session -> \`${base}/chat/<agentId>\`; any other display session key -> \`${base}/chat/<agentId>/~key/\` + key minus \`agent:<agentId>:\`, with \`:\` replaced by \`/\`.`;
}

/** Describes the sessions_list tool for model-facing instructions. */
export function describeSessionsListTool(
  options?: SessionLinkDescriptionOptions & { gatewayBacked?: boolean },
): string {
  return [
    "List visible session metadata and groups; filter ownerId/creatorId, projectId/workspaceDir, group, hasBoard, kind/agent/activity/archive. relationship=owned|created|involving selects the authenticated requesting user's sessions, not the agent's owner.",
    options?.gatewayBacked === false
      ? "Embedded inventory has no personal pin state. To list your pins, use a signed-in Gateway chat."
      : "pinned selects the signed-in requester's sidebar; omitted pin state is unknown.",
    "Metadata-only by default. limit defaults to 100; larger requests stay valid but limitApplied never exceeds 200. count is this page, not an inventory total. Continue with nextOffset and identical filters while hasMore; truncationReason names a scan/byte budget. Pages are live: deduplicate by agentId/key/sessionId or restart for a fresh inventory. archived=all includes active and archived rows.",
    "Preview recent messages inline via includeLastMessage/messageLimit; includeDerivedTitles adds derived titles. enrichmentOmitted means previews exceeded the byte budget; read history separately.",
    "hasBoard reports saved dashboard presence without content; omitted means unknown, not empty. Use before history/send target selection.",
    "Never loop-poll sessions_list for children; check status only on demand, debug, or intervention.",
    ...(options?.sessionLinkBase ? [describeSessionLinkRule(options.sessionLinkBase)] : []),
  ].join(" ");
}

/** Describes the sessions_history tool for model-facing instructions. */
export function describeSessionsHistoryTool(options?: SessionLinkDescriptionOptions): string {
  return [
    "Read visible history; messageId anchors, limit sets page size.",
    "includeTools adds results; conversationOnly hides tool activity. Instead use view=exec for recorded shell commands, known status and exitCode; failuresOnly filters known failures, includeTools adds matched output. An orphan shell result supplies only a reference. Reread around messageId with a larger limit to join split rows. matchLimit seeks older whole pages in either view; use scan.resultAnchors for unresolved failure rereads. view=files shows named file operations and paths without bodies; attempted means no confirmed outcome, returned does not prove a change.",
    "Use sessions_search's sessionKey, messageId and sessionId, or a known key/transcript ID and small limit. Search line numbers are not history offsets; never read raw transcript files.",
    "80 KiB: inspect truncation. Page with cursor=olderCursor/newerCursor, else offset=nextOffset. Oversized rows stay incomplete.",
    "pendingInputs: accepted outside model history. Use pendingBefore=nextBefore; lower limit for richer previews. Cancelled inputs never replay; interrupted stay saved, not retrying. Eligible durable peer sends may requeue at startup.",
    ...(options?.sessionLinkBase ? [describeSessionLinkRule(options.sessionLinkBase)] : []),
  ].join(" ");
}

/** Describes the sessions_search tool for model-facing instructions. */
export function describeSessionsSearchTool(options?: SessionLinkDescriptionOptions): string {
  return [
    "Search visible past sessions for matching user and assistant text.",
    "For memory session hits, search distinctive snippet text (sessionKey = transcript ID when known), then use sessions_history if available with the returned sessionKey, messageId and sessionId. Without history, hits are snippets only. Search line numbers are not history offsets; never read raw transcript files.",
    ...(options?.sessionLinkBase ? [describeSessionLinkRule(options.sessionLinkBase)] : []),
  ].join(" ");
}

/** Describes the sessions_send tool for model-facing instructions. */
export function describeSessionsSendTool(options?: { allowThreadTargets?: boolean }): string {
  return [
    "Send a message to a permitted session on this Gateway by sessionKey/label, or a configured local agent by agentId; sessionKey wins redundant label. Explicit per-agent send destinations can permit messaging without transcript access.",
    "A session identifies model context, not an external address. A send does not wait for a reply unless you set timeoutSeconds above 0. A peer session's reply comes back only inline, within that wait; otherwise nothing is sent back, so read it later with sessions_history. Your own child's result and a self-send's result still arrive once. Continue with another sessions_send; post to channels with message.",
    SESSIONS_SEND_RESULT_GUIDANCE,
    "Omit mode to automatically continue your paused native child task; returns runId/taskRunId with task-owned completion instead of an inline wait. A timeoutSeconds:0 send to a busy session joins its active run at the next step, labelled with your session and read under that run's own permissions; use mode:followup when the work needs its own separate turn. A waiting peer send (timeoutSeconds above 0) starts a separate turn. As a supervised child, a send to the parent that receives your final result starts no parent turn and gets no reply: it joins the parent's active run or is recorded in its history for the parent's next turn. A send to your own busy child steers its active run instead of queueing a turn for after it ends. An idle recipient or a default self-send starts a new turn; timeoutSeconds bounds waiting for the separately admitted turn’s reply. mode:notify queues ephemeral context for the next turn without waking or starting work (bounded process memory, not a durable inbox). mode:steer joins an active run that accepts the input; otherwise it starts a new turn as a zero-wait followup, and targetDisposition reports which happened. mode:followup always starts a separate turn and preserves its independent reply; it does not resume a paused task. mode:resume requires a paused native child task and rejects positive timeoutSeconds.",
    `${options?.allowThreadTargets ? "" : "Thread chats rejected: target parent channel. "}Missing configured-agent main created. status "no_reply" is terminal, so do not wait for another reply.`,
    "A timeoutSeconds:0 send that starts a new turn for your existing native child gives this turn a completion to await with sessions_yield, even while queued.",
  ].join(" ");
}

export function describeSubagentSpawnContext(threadAvailable: boolean): string {
  return [
    'Native: explicit context="isolated" starts clean; context="fork" copies requester transcript and requires the same agent.',
    threadAvailable
      ? "Omitted context follows configured threadBindings.defaultSpawnContext policy (fork by default) with thread=true; without a thread it is isolated."
      : "Omitted context is isolated.",
  ].join(" ");
}

export const SESSIONS_SPAWN_COLLECTOR_GUIDANCE =
  "Default to ordinary spawn for one or a few children unless you need in-turn result collection. Use `collect=true` (swarm) for that or large parallel fan-out (several similar children, about five or more). Collectors send no completion notification and cannot be steered; explicitly collect their results; structured result per `outputSchema`; `groupId` groups a batch.";

/** Describes the sessions_spawn tool for model-facing instructions. */
export function describeSessionsSpawnTool(options?: {
  independent?: boolean;
  delegateToolAllowlist?: boolean;
  acpAvailable?: boolean;
  threadAvailable?: boolean;
  subagentThreadAvailable?: boolean;
  swarmEnabled?: boolean;
  sessionToolsVisibility?: SessionVisibilityScope;
  spawnRestricted?: boolean;
  /** Requester-specific target guidance; tool descriptions survive Codex schema compaction. */
  agentIdGuidance?: string;
}): string {
  const delegation = options?.delegateToolAllowlist;
  const grant =
    "Only native workers named in the caller’s delegateToolsTo grant can use tools beyond its local allow or deny list. Other allowed workers inherit the caller’s limits. A restrictive profile or independent allowlist blocks the granted handoff.";
  if (options?.independent) {
    const limits = delegation
      ? `Inherits this conversation's sandbox and permission limits. ${grant}`
      : "Inherits this conversation's sandbox, tool, and permission limits; not a supervised child or transcript fork.";
    return `Create a persistent visible session only for user-requested independent sessions, tasks, or standalone recurring automations. Ordinary helper delegation and unrequested follow-ups do not authorize creation. For standalone recurring automation, create an idle named session, then schedule against its returned sessionKey. Omit message for idle; supply it to start work. ${limits} Returns sessionKey, sessionId, runStarted and, when available, runId or runError. Startup failure leaves the session available. No child completion event or yield expectation.`;
  }
  // Callers that resolve the effective visibility get it rendered as fact;
  // without it the copy must keep the "default" hedge instead of asserting the effective scope.
  const visibilityLine = options?.sessionToolsVisibility
    ? `Session listing/addressing obeys \`tools.sessions.visibility\` (${options.sessionToolsVisibility}: ${describeSessionVisibilityScope(options.sessionToolsVisibility, { spawnRestricted: options.spawnRestricted })}).`
    : `Session listing/addressing obeys \`tools.sessions.visibility\` (\`all\` default: ${describeSessionVisibilityScope("all")}).`;
  const runtimeDescription =
    options?.acpAvailable === false
      ? 'Spawn child session; default `runtime="subagent"`.'
      : 'Spawn child session; default `runtime="subagent"`; ACP needs explicit `runtime="acp"`.';
  // Keep the base sentence verbatim: the agents_list availability rewrite matches it.
  const agentIdTargets = options?.agentIdGuidance
    ? ` \`agentId\` targets: ${options.agentIdGuidance}`
    : "";
  return [
    runtimeDescription,
    options?.threadAvailable
      ? '`mode="run"` one-shot; `mode="session"` persistent/thread-bound only on supporting requester channel.'
      : '`mode="run"` one-shot background.',
    `\`agentId\` targets a configured agent; \`model\` overrides its model; \`cleanup\` delete|keep hidden child session; \`sandbox\` inherit|require.${agentIdTargets}`,
    ...(delegation ? [grant] : []),
    "Execute work directly by default. Delegate a bounded, independent task only when parallel execution or an independent review provides a concrete benefit. Keep dependent steps with the same owner. Once delegation is appropriate, use a hidden subagent unless the user needs to revisit or steer deliberately supervised child work. This includes substantial, bounded API/service investigations that can be handed off with the needed context and capabilities. For hidden subagents, omit `visible` or set it false, and report results through the parent.",
    "Native hidden or visible children support `worktree=true` with optional `projectId`, `worktreeName`, and `worktreeBaseRef`. Hidden `projectId` requires `worktree=true`; name/base always require it. Preparation is asynchronous; the first turn waits for the managed checkout. Hidden `cleanup=delete` uses session snapshot/removal; `keep` retains it. ACP does not support managed-worktree parameters. `group`, `projectGitUrl`, cloud profiles, and paired devices require `visible=true`.",
    '`visible=true`: durable visible supervised child session. Use when the user needs to revisit or steer delegated child work; an explicit request for a new independent session is not child delegation. Shows in web UI sidebar; works without UI: announcing runs report back, progress checkable. `group` places it in a custom sidebar group (a new name creates the group); omission or an empty string leaves it ungrouped. Subagent only; omit `mode` (`mode="run"` is also accepted), `thread`, `thinking`, and `lightContext`; `attachments=[]` and omitted/blank `attachAs.mountPath` are accepted, but nonempty attachment staging is unsupported; ' +
      (delegation
        ? "uses the native worker limits above"
        : "inherits the caller tool-policy ceiling except for configured deny-only `delegateToolsTo` grants (not tool arguments)") +
      "; select a registered project with `projectId` or a managed GitHub clone with `projectGitUrl` (mutually exclusive with each other and `cwd`); may check out a git worktree via `worktree`/`worktreeName`/`worktreeBaseRef`. When its accepted result includes `sessionUrl`, channel acknowledgements put the session URL on the first line and `Owner: <label>` on the second line.",
    'Omit `placement` or use `{kind:"local"}` for local execution. `{kind:"profile",profileId,os?,machineClass?}` selects a configured cloud profile; `{kind:"device",deviceId}` selects one paired device by node ID. Both require `visible=true` and `worktree=true`. Placement creates first, dispatches, then starts the task; an unavailable or incompatible target fails, retains the child for inspection, and never falls back locally.',
    visibilityLine,
    ...(options?.swarmEnabled ? [SESSIONS_SPAWN_COLLECTOR_GUIDANCE] : []),
    "Inherits parent workspace. Native task arrives in the child's initial `[Subagent Task]` message.",
    ...(options?.acpAvailable === false || options?.agentIdGuidance
      ? []
      : ['`runtime="acp"` ids: codex, claude, gemini, opencode, or configured ACP.']),
    describeSubagentSpawnContext(options?.subagentThreadAvailable === true),
    "A PR/report, long runtime, or isolated worktree alone does not justify a sidebar session. A request for a subagent does not request a separate session. No spawn for quick lookup/single read.",
    "Brief each child with objective, output, write scope, and verification. taskName is a stable handle; label is for UI. Synthesize child outputs. Follow the receipt's accepted completion mode: collectors require explicit collection, not completion events; announcing children use sessions_yield when available, otherwise runtime completion events. Never loop-poll subagents list or sessions_list; check status only on demand, debug, or intervention.",
    "After spawn, do non-overlap work; follow the receipt's completion mode.",
  ].join(" ");
}

/** Describes the session_status tool for model-facing instructions. */
export function describeSessionStatusTool(): string {
  return [
    "Show visible-session model/usage/time/cost/tasks.",
    '`sessionKey="current"` for current; UI labels are not keys.',
    "`model` overrides; `model=default` resets. Use for active model/session questions.",
    "`capabilities=true` lists this session's available tools and why others are missing.",
  ].join(" ");
}

export function describeRequiredHumanActionTool(callableName: string): string {
  return [
    `Use ${callableName} with requiredAction for an observed external prerequisite only the human can meet while this run waits, such as sign-in. For setup failures, try supported recovery within current permissions before asking. Finish independent work first.`,
    "Do not invent approval or manual prerequisites for already authorized work. An inactive Goal stops automatic pursuit, not the current user-requested turn; continue executable work within its actual permissions without requiring Goal Resume. Never wait in ask_user for a native session control that requires this run to end; if that control is genuinely needed, explain it and finish the turn first.",
    "Give the specific observed blocker and supported instructions; an optional verified URL opens separately from the completion answer. Reuse existing approval or native permission cards when available; never add another approval prompt, invent a remediation, request credentials in chat, or hide an incorrect denial.",
    "ready_to_verify grants no authority: verify the original prerequisite before resuming from recorded progress. For action_unresolved follow nextAction; never bypass the step or repeat the handoff.",
  ].join(" ");
}

/** Decisions and required manual steps share the attributed human wait. */
export function describeAskUserTool(): string {
  return [
    "Ask the human user 1-3 structured questions and wait for their answer; `multiSelect` allows picking several options and `timeoutSeconds` bounds the wait.",
    "For questions, ask only about decisions genuinely theirs that cannot be resolved from the request, code, or sensible defaults; never ask whether to proceed or confirm a plan.",
    'Put only the actual question or human-action request in the question arguments; Markdown is supported. Send preamble, progress, context, commands, and explanatory prose in a regular assistant message BEFORE calling this tool. For requiredAction, keep reason to the brief observed blocker and instructions to the actual action request. Never turn a blocked-status notice into a question with an "I did that" option; explain it in chat when no supported human action can resolve it.',
    describeRequiredHumanActionTool("ask_user"),
    "Ask exactly one question per call unless several answers must be submitted together; one single-select question uses native controls on supported messaging channels.",
    "Put every selectable choice in `options`, never only in the question text. Put the recommended option first and suffix its label with ` (Recommended)`.",
    "Use `multiSelect` only when the user may choose several options at once; otherwise omit it.",
    "Do not include an Other option; free text is added automatically.",
    "For ordinary questions only, no_answer means continue with best judgment.",
  ].join(" ");
}

/** Describes the secrets tool and the store semantics the model cannot observe. */
export function describeSecretsTool(): string {
  return [
    "Protected credentials: `list` metadata first; `request` missing task-needed name + reason via human masked entry; `delete` removes an entry.",
    "Request waits for human; value goes straight to shared store, never model/chat. Use the returned store SecretRef for supported config fields.",
    "Gateway HTTPS egress only: enabled proxy + exact allowedHosts required; no hosts blocks egress, not config refs. No plaintext fallback.",
    "Protected entries cannot supply SSH/sudo passwords or subprocess stdin; `${secret:NAME}` is not shell substitution. Check the supported consumer before requesting a credential.",
    SECRET_EGRESS_USAGE_PROMPT,
    "Operator-set env entries are readable and managed separately from this protected store. no_answer means no credential was supplied.",
  ].join(" ");
}
