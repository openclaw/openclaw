// Continuation (karmaterminal): /continuations lists the session's live continuation elections and
// cancels the ones the owner names: the explicit "stop the search" that /new and /reset never
// perform implicitly.
import type { RequesterOccurrenceEntry } from "../continuation/requester-occurrence.types.js";
import { commandReply, defineAuthorizedTextCommand, matchCommandPrefix } from "./command-gates.js";
import { resolveCommandSourceSessionKey } from "./command-source-session-key.js";
import type { CommandHandler } from "./commands-types.js";

const USAGE =
  "Usage: /continuations [list] | /continuations cancel <id> [id...] | /continuations reconcile <id> [id...] | /continuations re-elect <entry_id> | /continuations dispose-op <op_id> <accept-risk --for-action <pending_action_id> | abandon> | /continuations drain | /continuations held | /continuations inspect <id> | /continuations audit <id> | /continuations release <id> <destination> | /continuations drop <id>";
const SUMMARY_PREVIEW_CHARS = 80;

function preview(text: string | undefined): string {
  const flat = text?.replace(/\s+/g, " ").trim();
  if (!flat) {
    return "";
  }
  const clipped =
    flat.length > SUMMARY_PREVIEW_CHARS ? `${flat.slice(0, SUMMARY_PREVIEW_CHARS - 1)}…` : flat;
  return ` · ${JSON.stringify(clipped)}`;
}

async function listLiveElections(
  sessionKey: string,
  agentId: string,
  callerPrincipalId: string | null,
  isOperatorAdmin: boolean,
): Promise<string> {
  const [
    { listContinuationFoldCohorts, listContinuationRecords },
    { decodeDelegateState },
    { decodeWorkState },
    { listHeldBracketElections },
    { RESET_RELEASED_CLAIM_PHASE },
    { subagentRuns },
    { getRuntimeConfig },
    { resolveSessionStorePathCore },
    {
      matchesRequesterOccurrence,
      readRequesterOccurrenceEntryInWorker,
      resolveClaimedRequesterOccurrence,
    },
    { captureContinuationQueueContext },
  ] = await Promise.all([
    import("../continuation/custody/custody-store.js"),
    import("../continuation/delegate-flow-store.js"),
    import("../continuation/work-flow-state.js"),
    import("../continuation/bracket-election-quarantine.js"),
    import("../continuation/session-reset.js"),
    import("../../agents/subagents/registry/subagent-registry-memory.js"),
    import("../../config/config.js"),
    import("../../config/sessions/paths.js"),
    import("../continuation/requester-occurrence.js"),
    import("../continuation/queue-context.js"),
  ]);
  let currentOwnerEntry: RequesterOccurrenceEntry | undefined;
  try {
    const storePath = resolveSessionStorePathCore(getRuntimeConfig().session?.store, { agentId });
    const queueContext = captureContinuationQueueContext();
    currentOwnerEntry = await readRequesterOccurrenceEntryInWorker({ sessionKey, storePath }, () =>
      queueContext.admission.assertCurrent(),
    );
  } catch {
    currentOwnerEntry = undefined;
  }
  const allLive = (
    await listContinuationRecords({ ownerSessionKey: sessionKey, statuses: ["queued", "running"] })
  ).filter((record) => record.cancelRequestedAt === undefined);
  const live: typeof allLive = [];
  const heldClaims: Array<{ record: (typeof allLive)[number]; reason: string }> = [];
  for (const record of allLive) {
    if (record.kind === "delegate" && record.status === "running") {
      if (record.phase === RESET_RELEASED_CLAIM_PHASE) {
        heldClaims.push({ record, reason: "held after session reset (payload released)" });
        continue;
      }
      const state = decodeDelegateState(record);
      const occurrence = resolveClaimedRequesterOccurrence(state);
      if (!occurrence) {
        heldClaims.push({ record, reason: "held: requester incarnation unproven" });
        continue;
      }
      if (!currentOwnerEntry) {
        heldClaims.push({ record, reason: "held: current session occurrence unreadable" });
        continue;
      }
      if (!matchesRequesterOccurrence(currentOwnerEntry, occurrence)) {
        heldClaims.push({ record, reason: "held: requester incarnation replaced" });
        continue;
      }
    }
    live.push(record);
  }
  const owedFailed = await listContinuationRecords({
    ownerSessionKey: sessionKey,
    kinds: ["delegate"],
    statuses: ["failed"],
  });
  const heldRecordIds = new Set<string>();
  if (
    owedFailed.some(
      (record) => record.failureReason === "spawn-interrupted" && !record.terminalNoticePending,
    )
  ) {
    const { captureContinuationQueueContext } = await import("../continuation/queue-context.js");
    const { runOpenClawStateWorkerOperation } =
      await import("../../state/openclaw-state-worker-store.js");
    const held = await runOpenClawStateWorkerOperation(captureContinuationQueueContext(), (scope) =>
      scope.execute({
        type: "sessionDelivery.listHeld",
        input: { sourceSessionKey: sessionKey },
      }),
    );
    for (const item of held) {
      if (item.sourceRecordId) {
        heldRecordIds.add(item.sourceRecordId);
      }
    }
  }
  for (const record of owedFailed) {
    if (heldRecordIds.has(record.recordId)) {
      heldClaims.push({
        record,
        reason: "held: interrupted notice suppressed (recipient not verified)",
      });
      continue;
    }
    if (record.terminalNoticePending !== "delegate-spawn-interrupted") {
      continue;
    }
    const state = decodeDelegateState(record);
    const occurrence = resolveClaimedRequesterOccurrence(state);
    if (
      !occurrence ||
      !currentOwnerEntry ||
      !matchesRequesterOccurrence(currentOwnerEntry, occurrence)
    ) {
      heldClaims.push({
        record,
        reason: "held: interrupted notice suppressed (requester replaced or unreadable)",
      });
    }
  }
  const heldBrackets = await listHeldBracketElections({ sessionKey, agentId });
  const heldCohorts = (
    await listContinuationFoldCohorts({
      states: ["held"],
    })
  ).filter((cohort) => cohort.ownerSessionKey === sessionKey);
  const heldRefusedRuns = [...subagentRuns.values()].filter(
    (run) =>
      run.requesterSessionKey === sessionKey &&
      run.delivery?.status === "discarded" &&
      run.suppressCompletionDelivery === true &&
      run.completion !== undefined,
  );
  const pendingActionLines = await listPendingBlockedActionsLines(
    agentId,
    sessionKey,
    callerPrincipalId,
    isOperatorAdmin,
  );
  if (
    live.length === 0 &&
    heldClaims.length === 0 &&
    heldBrackets.length === 0 &&
    heldCohorts.length === 0 &&
    heldRefusedRuns.length === 0 &&
    pendingActionLines.length === 0
  ) {
    return "No live continuation elections for this session.";
  }
  const lines = live.map((record) => {
    const summary =
      record.kind === "work" ? decodeWorkState(record)?.reason : decodeDelegateState(record)?.task;
    const due = record.dueAt === undefined ? "" : ` · due ${new Date(record.dueAt).toISOString()}`;
    return `• ${record.recordId} · ${record.kind} · ${record.status}${due}${preview(summary)}`;
  });
  const heldClaimLines = heldClaims.map(
    ({ record, reason }) => `• ${record.recordId} · ${record.kind} · ${reason}`,
  );
  const heldBracketLines = heldBrackets.map((record) => {
    const state = decodeDelegateState(record);
    return `• ${record.recordId} · ${record.kind} · held: bracket election of run ${state?.originRunId ?? "unknown"} in ${record.ownerSessionKey}${preview(state?.task)}`;
  });
  const heldCohortLines = heldCohorts.map(
    (cohort) =>
      `• ${cohort.cohortId} · ${cohort.amountUnknown ? "unknown amount" : `${cohort.amount} tokens`} · held (${cohort.payer ?? "unproven"})`,
  );
  const heldRefusedLines = heldRefusedRuns.map(
    (run) => `• ${run.runId} · held: completion refused (unproven requester incarnation)`,
  );
  return [
    ...(live.length > 0
      ? [
          `Continuation elections (${live.length} live):`,
          ...lines,
          "Cancel with /continuations cancel <id> [id...].",
        ]
      : []),
    ...(heldClaims.length > 0
      ? [`Held recovery claims (${heldClaims.length}, payload omitted):`, ...heldClaimLines]
      : []),
    ...(heldCohorts.length > 0
      ? [`Held fold cohorts (${heldCohorts.length}):`, ...heldCohortLines]
      : []),
    ...(heldRefusedRuns.length > 0
      ? [
          `Held refused completions (${heldRefusedRuns.length}, payload omitted):`,
          ...heldRefusedLines,
        ]
      : []),
    ...(heldBrackets.length > 0
      ? [
          `Held bracket elections (${heldBrackets.length}), each unproven, neither dispatched nor counted as elected:`,
          ...heldBracketLines,
          "Reconcile with /continuations reconcile <id> [id...]; that cancels it without dispatch.",
        ]
      : []),
    ...pendingActionLines,
  ].join("\n");
}

async function listPendingBlockedActionsLines(
  agentId: string,
  sessionKey: string,
  callerPrincipalId: string | null,
  isOperatorAdmin: boolean,
): Promise<string[]> {
  try {
    const [fs, { openOpenClawAgentDatabase }, { resolveOpenClawAgentSqlitePath }] =
      await Promise.all([
        import("node:fs"),
        import("../../state/openclaw-agent-db.js"),
        import("../../state/openclaw-agent-db.paths.js"),
      ]);
    const dbPath = resolveOpenClawAgentSqlitePath({ agentId, env: process.env });
    if (!fs.existsSync(dbPath)) {
      return [];
    }
    const db = openOpenClawAgentDatabase({ agentId, env: process.env })
      // SAFETY: SQLite continuation custody operates only on SQLite database connections.
      .db as import("node:sqlite").DatabaseSync;
    const rawRows = isOperatorAdmin
      ? db
          .prepare(
            `SELECT p.pending_action_id, p.effect_kind, p.conflict_scope_key
             FROM agent_pending_blocked_actions p
             JOIN agent_delivery_adoptions a ON a.entry_id = p.entry_id
             WHERE a.session_key = ?
               AND p.pending_action_id NOT IN (
                 SELECT pending_action_id FROM agent_effect_operations WHERE pending_action_id IS NOT NULL
               )
             ORDER BY p.created_at ASC`,
          )
          .all(sessionKey)
      : callerPrincipalId
        ? db
            .prepare(
              `SELECT p.pending_action_id, p.effect_kind, p.conflict_scope_key
               FROM agent_pending_blocked_actions p
               JOIN agent_delivery_adoptions a ON a.entry_id = p.entry_id
               WHERE a.session_key = ?
                 AND a.recovery_principal_id = ?
                 AND p.pending_action_id NOT IN (
                   SELECT pending_action_id FROM agent_effect_operations WHERE pending_action_id IS NOT NULL
                 )
               ORDER BY p.created_at ASC`,
            )
            .all(sessionKey, callerPrincipalId)
        : [];
    // SAFETY: SQLite prepared statement projection matches the declared column list.
    const rows = rawRows as Array<{
      pending_action_id: string;
      effect_kind: string;
      conflict_scope_key: string;
    }>;
    if (rows.length === 0) {
      return [];
    }
    return [
      `Pending blocked actions (${rows.length}, payload omitted):`,
      ...rows.map((r) => `• ${r.pending_action_id} · ${r.effect_kind} · ${r.conflict_scope_key}`),
    ];
  } catch (err) {
    return [
      `⚠️ Pending blocked actions unavailable: ${err instanceof Error ? err.message : String(err)}`,
    ];
  }
}

async function reconcileNamedElections(
  requester: { sessionKey: string; agentId: string },
  recordIds: string[],
): Promise<string> {
  const { reconcileBracketElection } =
    await import("../continuation/bracket-election-quarantine.js");
  const lines: string[] = [];
  for (const recordId of new Set(recordIds)) {
    try {
      const outcome = await reconcileBracketElection({ recordId, requester });
      const label =
        outcome === "reconciled"
          ? "reconciled: cancelled without dispatch"
          : outcome === "not-held"
            ? "hold missing (not reconciled)"
            : outcome;
      lines.push(`• ${recordId} → ${label}`);
    } catch (error) {
      lines.push(
        `• ${recordId} → ⚠️ did not complete: ${error instanceof Error ? error.message : String(error)}. Retry.`,
      );
    }
  }
  return ["Continuation reconcile receipt:", ...lines].join("\n");
}

async function cancelNamedElections(sessionKey: string, recordIds: string[]): Promise<string> {
  const { cancelOwnedContinuationRecords, SessionContinuationResetError } =
    await import("../continuation/session-reset.js");
  let receipt: Awaited<ReturnType<typeof cancelOwnedContinuationRecords>>;
  try {
    receipt = await cancelOwnedContinuationRecords({ ownerSessionKey: sessionKey, recordIds });
  } catch (error) {
    if (error instanceof SessionContinuationResetError) {
      return `⚠️ Cancel did not complete: ${error.message}`;
    }
    throw error;
  }
  const lines = receipt.map((entry) => {
    const was = entry.kind && entry.status ? ` · ${entry.kind} · was ${entry.status}` : "";
    const child = entry.childSessionKey ? ` (child ${entry.childSessionKey})` : "";
    return `• ${entry.recordId}${was} → ${entry.outcome}${child}`;
  });
  return ["Continuation cancel receipt:", ...lines].join("\n");
}

export const handleContinuationsCommand: CommandHandler = defineAuthorizedTextCommand(
  {
    label: "/continuations",
    match: (body) => {
      const rest = matchCommandPrefix(body, "/continuations");
      if (rest === null) {
        return null;
      }
      const [action = "list", ...recordIds] = rest.split(/\s+/).filter(Boolean);
      return { action: action.toLowerCase(), recordIds };
    },
    // Listing only reads; ending an election is the owner's call.
    // Historical recovery (re-elect / dispose-op) is gated by assertContinuationOwnerAuthorized
    // against recorded recovery_principal_id (so historical owner A can recover after handover to B).
    ownerOnly: (_params, match) => match.action === "cancel" || match.action === "reconcile",
  },
  async (params, { action, recordIds }) => {
    const sessionKey = resolveCommandSourceSessionKey(params);
    if (!sessionKey) {
      return commandReply("⚠️ Missing session key.");
    }
    if (["drain", "held", "inspect", "audit", "release", "drop"].includes(action)) {
      const { handleHeldNoticeCommand } = await import("./commands-continuations-held.js");
      return commandReply(await handleHeldNoticeCommand(params, sessionKey, action, recordIds));
    }
    const callerPrincipalId = params.command.senderId ?? null;
    // Never derive operator.admin from senderIsOwner (current occupant != historical owner or admin).
    const isOperatorAdmin = false;
    if (action === "list" && recordIds.length === 0) {
      return commandReply(
        await listLiveElections(sessionKey, params.agentId, callerPrincipalId, isOperatorAdmin),
      );
    }
    if (action === "cancel" && recordIds.length > 0) {
      return commandReply(await cancelNamedElections(sessionKey, recordIds));
    }
    if (action === "reconcile" && recordIds.length > 0) {
      return commandReply(
        await reconcileNamedElections({ sessionKey, agentId: params.agentId }, recordIds),
      );
    }
    if (action === "re-elect" && recordIds.length === 1) {
      const [
        { reelectInterruptedObligation },
        { enqueueReelectedReplacementDelivery },
        { openOpenClawAgentDatabase },
        { openOpenClawStateDatabase },
      ] = await Promise.all([
        import("../../state/continuation-owner-decisions.js"),
        import("../../state/continuation-settlement-boot.js"),
        import("../../state/openclaw-agent-db.js"),
        import("../../state/openclaw-state-db.js"),
      ]);
      const db = openOpenClawAgentDatabase({ agentId: params.agentId, env: process.env })
        // SAFETY: SQLite continuation custody operates only on SQLite database connections.
        .db as import("node:sqlite").DatabaseSync;
      const now = Date.now();
      const result = reelectInterruptedObligation(db, {
        entryId: recordIds[0]!,
        auth: {
          callerPrincipalId,
          isOperatorAdmin,
        },
        now,
      });
      if (
        (result.status === "re_elected" || result.status === "already_re_elected") &&
        result.replacementEntryId
      ) {
        const stateDb = openOpenClawStateDatabase({ env: process.env })
          // SAFETY: SQLite continuation custody operates only on SQLite database connections.
          .db as import("node:sqlite").DatabaseSync;
        enqueueReelectedReplacementDelivery(db, stateDb, {
          entryId: recordIds[0]!,
          replacementEntryId: result.replacementEntryId,
          now,
        });
      }
      return commandReply(
        `Continuation re-elect receipt: ${recordIds[0]} → ${result.status}${result.replacementEntryId ? ` (${result.replacementEntryId})` : ""}`,
      );
    }
    if (action === "dispose-op" && recordIds.length >= 2) {
      const [opId, decisionArg, ...restArgs] = recordIds;
      const decision =
        decisionArg === "accept-risk"
          ? "accepted_risk"
          : decisionArg === "abandon"
            ? "abandoned"
            : undefined;
      if (!opId || !decision) {
        return commandReply(USAGE);
      }
      const forActionIdx = restArgs.indexOf("--for-action");
      const forPendingActionId = forActionIdx >= 0 ? restArgs[forActionIdx + 1] : undefined;
      const [{ disposeContinuationOperation }, { openOpenClawAgentDatabase }] = await Promise.all([
        import("../../state/continuation-owner-decisions.js"),
        import("../../state/openclaw-agent-db.js"),
      ]);
      const db = openOpenClawAgentDatabase({ agentId: params.agentId, env: process.env })
        // SAFETY: SQLite continuation custody operates only on SQLite database connections.
        .db as import("node:sqlite").DatabaseSync;
      const result = disposeContinuationOperation(db, {
        opId,
        decision,
        forPendingActionId,
        auth: {
          callerPrincipalId,
          isOperatorAdmin,
        },
        now: Date.now(),
      });
      return commandReply(
        `Continuation dispose-op receipt: ${opId} → ${decision} (decision=${result.decisionId}, revoked=${result.revokedCount})`,
      );
    }
    return commandReply(USAGE);
  },
);
