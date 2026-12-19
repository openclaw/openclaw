import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  codexNativeSubagentRunId,
  type NativeSubagentAssignment,
  readCodexNativeSubagentRunId,
} from "./native-subagent-assignment.js";
import {
  codexNativeSubagentHistoryOwnerSchema,
  type CodexNativeSubagentHistoryOwner,
} from "./native-subagent-history-owner.js";
import {
  submissionSchema,
  type CodexNativeSubagentSubmission,
} from "./native-subagent-submission.js";

type RunKey = Pick<NativeSubagentAssignment, "runId">;
type AssignmentKey = Pick<NativeSubagentAssignment, "childThreadId" | "runId">;

export function sameRunId(entry: RunKey, assignment: RunKey): boolean {
  return entry.runId === assignment.runId;
}

export function hasCanonicalRunId(entry: AssignmentKey, turnId: string | undefined): boolean {
  return entry.runId === codexNativeSubagentRunId(entry.childThreadId, turnId);
}

export function hasGenericRunId(entry: AssignmentKey): boolean {
  return hasCanonicalRunId(entry, undefined);
}

const identifier = z.string().trim().min(1);
const assignmentSchema = z
  .object({
    runId: identifier,
    childThreadId: identifier,
    nativeTurnId: identifier.optional(),
    nativeParentThreadId: identifier,
    owner: codexNativeSubagentHistoryOwnerSchema,
    submission: submissionSchema.optional(),
    recordedCompletion: z
      .object({
        childThreadId: identifier,
        status: z.enum(["succeeded", "failed", "cancelled"]),
        statusLabel: z.literal("recorded_task_result"),
        result: z.string().min(1),
        completedAt: z.number().finite().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    (entry) =>
      !entry.recordedCompletion || entry.recordedCompletion.childThreadId === entry.childThreadId,
  )
  .refine(
    (entry) =>
      !entry.submission ||
      (entry.submission.childThreadId === entry.childThreadId &&
        entry.nativeTurnId === entry.submission.submissionId &&
        hasCanonicalRunId(entry, entry.submission.submissionId)),
  )
  .refine(
    (entry) =>
      hasGenericRunId(entry) ||
      (entry.nativeTurnId !== undefined &&
        readCodexNativeSubagentRunId(entry.runId)?.threadId === entry.childThreadId),
  );
const inventorySchema = z
  .object({
    version: z.literal(1),
    assignments: z.array(assignmentSchema),
  })
  .strict();

export type CodexNativeSubagentPendingAssignment = z.infer<typeof assignmentSchema>;
export type CodexNativeSubagentAssignmentStore = {
  assertCurrent(): void;
  assertCurrentAsync(): Promise<void>;
  read(
    childThreadId?: string,
    onAcknowledged?: (entry: CodexNativeSubagentPendingAssignment) => void,
  ): Promise<readonly CodexNativeSubagentPendingAssignment[]>;
  record(
    assignment: CodexNativeSubagentPendingAssignment,
    assertCurrent: () => void,
    condition?:
      | { firstTurn: CodexNativeSubagentPendingAssignment }
      | { mode: "complete"; recoverAdmission?: true },
  ): Promise<boolean>;
  consume(
    assignment: CodexNativeSubagentPendingAssignment,
    assertCurrent: () => void,
    reason?:
      | { status: "succeeded" | "failed" | "cancelled" }
      | { acknowledge: true }
      | {
          supersededBy: CodexNativeSubagentPendingAssignment;
          retiredTurnId: string;
          consumedSuccessor?: true;
        },
  ): Promise<boolean>;
};

// A continuation keeps its original run ID even when its active turn changes.
export function matchesNativeAssignmentReceipt(
  assignment: CodexNativeSubagentPendingAssignment,
  receipt: CodexNativeSubagentSubmission,
): boolean {
  return (
    assignment.childThreadId === receipt.childThreadId &&
    (assignment.nativeTurnId === receipt.submissionId ||
      hasCanonicalRunId(assignment, receipt.submissionId))
  );
}

export function matchesNativeAssignmentLifecycle(
  saved: CodexNativeSubagentHistoryOwner,
  current: CodexNativeSubagentHistoryOwner,
): boolean {
  return (
    saved.sessionId === current.sessionId &&
    saved.lifecycleRevision === current.lifecycleRevision &&
    saved.connectionFingerprint === current.connectionFingerprint
  );
}

const receiptInventory = inventorySchema.extend({ assignments: z.array(z.unknown()) });

// A damaged row must neither hide another worker's receipt nor make a
// separately validated cancellation observable again.
export function recordedNativeAssignments(value: unknown, owner: CodexNativeSubagentHistoryOwner) {
  const rows = receiptInventory.safeParse(value).data?.assignments ?? [];
  return rows.flatMap((raw) => {
    const entry = assignmentSchema.safeParse(raw).data;
    return entry?.recordedCompletion && matchesNativeAssignmentLifecycle(entry.owner, owner)
      ? [entry]
      : [];
  });
}

// An interrupted worker cannot claim a missing successor until every row
// for that worker is readable. Preserve damaged siblings exactly when their
// stored run and child identifiers independently agree.
const nestedWorker = z.object({ childThreadId: identifier.optional() }).optional();
const workerIdentity = z.object({
  childThreadId: identifier,
  runId: identifier,
  submission: nestedWorker,
  recordedCompletion: nestedWorker,
});

function damagedAssignmentIdentity(raw: unknown) {
  const key = workerIdentity.safeParse(raw).data;
  const run = key && readCodexNativeSubagentRunId(key.runId);
  if (
    !key ||
    !run ||
    run.threadId !== key.childThreadId ||
    !hasCanonicalRunId(key, run.turnId) ||
    (key.recordedCompletion?.childThreadId &&
      key.recordedCompletion.childThreadId !== key.childThreadId) ||
    (key.submission?.childThreadId && key.submission.childThreadId !== key.childThreadId)
  ) {
    throw new Error("Invalid Codex native pending assignment metadata.");
  }
  return key;
}

function assignmentInventory(value: unknown, recovery?: { childThreadId?: string }) {
  const rows = receiptInventory.safeParse(value).data?.assignments;
  if (!rows) {
    throw new Error("Invalid Codex native pending assignment metadata.");
  }
  // Duplicate run IDs also require Doctor. Never merge another worker's
  // rows while recording or consuming a reply for this one.
  const runs = new Map<string, string>();
  const blocked = new Set<string>();
  const entries = rows.map((raw) => {
    const row = assignmentSchema.safeParse(raw).data;
    const key = row ?? damagedAssignmentIdentity(raw);
    const previous = runs.get(key.runId);
    if (!row || previous) {
      if (
        !recovery ||
        key.childThreadId === recovery.childThreadId ||
        (previous && previous !== key.childThreadId)
      ) {
        throw new Error("Invalid Codex native pending assignment metadata.");
      }
      blocked.add(key.childThreadId);
    }
    runs.set(key.runId, key.childThreadId);
    return row;
  });
  const kept = new Map<number, unknown>();
  const assignments: CodexNativeSubagentPendingAssignment[] = [];
  entries.forEach((row, index) => {
    if (
      row &&
      !blocked.has(row.childThreadId) &&
      (!recovery?.childThreadId || row.childThreadId === recovery.childThreadId)
    ) {
      assignments.push(row);
    } else {
      kept.set(index, rows[index]);
    }
  });
  return { inventory: { version: 1 as const, assignments }, kept, blocked };
}

export function readNativePendingAssignments(
  value: unknown,
  recovery?: {
    childThreadId?: string;
    acknowledgements?: unknown;
    onAcknowledged?: (row: CodexNativeSubagentPendingAssignment) => void;
  },
) {
  if (value === undefined) {
    return undefined;
  }
  const { inventory } = assignmentInventory(value, recovery);
  if (recovery?.acknowledgements !== undefined) {
    const saved = assignmentInventory(recovery.acknowledgements, recovery);
    // A damaged acknowledgement makes just this worker ambiguous. Do not
    // replay a successor because the record of its delivery is unreadable.
    inventory.assignments = inventory.assignments.filter(
      (row) => !saved.blocked.has(row.childThreadId),
    );
    for (const entry of saved.inventory.assignments) {
      recovery.onAcknowledged?.(entry);
    }
  }
  return inventory;
}

function mergeNativeAssignmentMetadata(
  current: CodexNativeSubagentPendingAssignment,
  incoming: CodexNativeSubagentPendingAssignment,
): void {
  const adoptIncomingRun = !sameRunId(current, incoming) && !hasGenericRunId(incoming);
  if (
    (adoptIncomingRun && !hasGenericRunId(current)) ||
    (current.submission &&
      incoming.submission &&
      !isDeepStrictEqual(current.submission, incoming.submission)) ||
    (current.recordedCompletion &&
      incoming.recordedCompletion &&
      !isDeepStrictEqual(current.recordedCompletion, incoming.recordedCompletion))
  ) {
    throw new Error("Conflicting Codex native pending assignment metadata.");
  }
  if (adoptIncomingRun) {
    current.runId = incoming.runId;
  }
  if (incoming.submission) {
    current.submission = incoming.submission;
  }
  if (incoming.recordedCompletion) {
    current.recordedCompletion = incoming.recordedCompletion;
  }
}

export function normalizeNativePendingAssignments(value: unknown) {
  if (value === undefined) {
    return undefined;
  }
  const inventory = inventorySchema.parse(value);
  return { version: 1 as const, assignments: mergeNativePendingAssignments(inventory.assignments) };
}

function mergeNativePendingAssignments(entries: CodexNativeSubagentPendingAssignment[]) {
  const assignments: CodexNativeSubagentPendingAssignment[] = [];
  for (const entry of entries) {
    const existing = assignments.find(
      (saved) =>
        saved.childThreadId === entry.childThreadId &&
        saved.nativeTurnId === entry.nativeTurnId &&
        (entry.nativeTurnId !== undefined || sameRunId(saved, entry)),
    );
    if (!existing) {
      assignments.push(entry);
      continue;
    }
    if (
      existing.nativeParentThreadId !== entry.nativeParentThreadId ||
      !isDeepStrictEqual(existing.owner, entry.owner)
    ) {
      throw new Error("Conflicting Codex native pending assignment metadata.");
    }
    mergeNativeAssignmentMetadata(existing, entry);
  }
  if (new Set(assignments.map((entry) => entry.runId)).size !== assignments.length) {
    throw new Error("Conflicting Codex native pending assignment metadata.");
  }
  return assignments;
}

function storedInventory(
  next: CodexNativeSubagentPendingAssignment[],
  kept?: Map<number, unknown>,
) {
  const updated: unknown[] = [...next];
  for (const [index, raw] of kept ?? []) {
    updated.splice(index, 0, raw);
  }
  return updated.length ? { version: 1 as const, assignments: updated } : undefined;
}

export function mutateNativePendingAssignments(params: {
  acknowledgements?: unknown;
  acknowledge?: true;
  current: unknown;
  owner: CodexNativeSubagentHistoryOwner;
  assignment: CodexNativeSubagentPendingAssignment;
  consume: boolean;
  firstTurn?: CodexNativeSubagentPendingAssignment;
  mode?: "complete";
  recoverAdmission?: boolean;
  supersededBy?: CodexNativeSubagentPendingAssignment;
  retiredTurnId?: string;
  consumedSuccessor?: true;
}) {
  const current =
    params.current === undefined
      ? undefined
      : assignmentInventory(params.current, { childThreadId: params.assignment.childThreadId });
  let { assignment } = params;
  if (!matchesNativeAssignmentLifecycle(assignment.owner, params.owner)) {
    return { applied: false };
  }
  const assignments = mergeNativePendingAssignments(current?.inventory.assignments ?? []);
  const existing =
    assignments.find((entry) => sameRunId(entry, assignment)) ??
    assignments.find(
      (entry) =>
        assignment.nativeTurnId !== undefined &&
        entry.childThreadId === assignment.childThreadId &&
        entry.nativeTurnId === assignment.nativeTurnId,
    );
  const saved =
    params.acknowledgements === undefined
      ? undefined
      : assignmentInventory(params.acknowledgements, { childThreadId: assignment.childThreadId });
  const acknowledgements = saved?.inventory.assignments ?? [];
  if (params.mode === "complete") {
    const { submission, recordedCompletion } = assignment;
    if (
      params.consume ||
      !submission ||
      !recordedCompletion ||
      acknowledgements.some((row) => matchesNativeAssignmentReceipt(row, submission))
    ) {
      return { applied: false };
    }
    if (
      !existing
        ? !params.recoverAdmission
        : !isDeepStrictEqual(
            {
              ...existing,
              submission: existing.submission ?? (params.recoverAdmission ? submission : undefined),
              recordedCompletion: existing.recordedCompletion ?? recordedCompletion,
            },
            assignment,
          )
    ) {
      return { applied: false };
    }
  }
  if (params.consume && !existing) {
    return { applied: false, absent: true };
  }
  if (
    (existing &&
      (!isDeepStrictEqual(existing.owner, assignment.owner) ||
        existing.nativeParentThreadId !== assignment.nativeParentThreadId ||
        existing.childThreadId !== assignment.childThreadId)) ||
    (params.consume && existing?.nativeTurnId !== assignment.nativeTurnId)
  ) {
    return { applied: false };
  }
  // A writer may bind either row while we check history. Require both
  // original identities before the normal merge preserves the named result.
  const first = params.firstTurn;
  if (first) {
    if (
      params.consume ||
      assignment.nativeTurnId ||
      assignment.recordedCompletion ||
      !first.nativeTurnId ||
      first.submission ||
      first.childThreadId !== assignment.childThreadId ||
      !hasCanonicalRunId(first, first.nativeTurnId) ||
      !isDeepStrictEqual(existing, assignment) ||
      !assignments.some((row) => isDeepStrictEqual(row, first))
    ) {
      return { applied: false };
    }
    assignment = { ...assignment, nativeTurnId: first.nativeTurnId };
  }

  const successor = params.supersededBy;
  if (
    successor &&
    (!params.consume ||
      !params.retiredTurnId ||
      (assignment.nativeTurnId !== undefined && assignment.nativeTurnId !== params.retiredTurnId) ||
      !successor.nativeTurnId ||
      sameRunId(assignment, successor) ||
      assignment.childThreadId !== successor.childThreadId ||
      assignment.nativeParentThreadId !== successor.nativeParentThreadId ||
      !isDeepStrictEqual(assignment.owner, successor.owner) ||
      assignment.recordedCompletion ||
      !isDeepStrictEqual(existing, assignment) ||
      (params.consumedSuccessor
        ? !acknowledgements.some((entry) => isDeepStrictEqual(entry, successor)) ||
          assignments.some(
            (entry) =>
              sameRunId(entry, successor) ||
              (entry.childThreadId === successor.childThreadId &&
                entry.nativeTurnId === successor.nativeTurnId),
          )
        : !assignments.some((entry) => isDeepStrictEqual(entry, successor))) ||
      assignments.some(
        (entry) =>
          entry !== existing &&
          entry.childThreadId === assignment.childThreadId &&
          (entry.nativeTurnId === params.retiredTurnId ||
            (!entry.nativeTurnId && !entry.recordedCompletion)),
      ))
  ) {
    return { applied: false };
  }
  let next = assignments;
  if (params.consume) {
    next = assignments.filter((entry) => entry !== existing);
  } else if (!existing) {
    next.push(assignment);
  } else if (existing.nativeTurnId === assignment.nativeTurnId) {
    mergeNativeAssignmentMetadata(existing, assignment);
  } else {
    if (existing.recordedCompletion && !assignment.recordedCompletion) {
      assignment = { ...assignment, recordedCompletion: existing.recordedCompletion };
    }
    next = mergeNativePendingAssignments(
      assignments.map((entry) => (entry === existing ? assignment : entry)),
    );
  }
  // A recorded reply can be delivered before the interrupted peer's
  // history is readable. Keep only the delivered identity, in the same
  // binding write, until the last unresolved peer leaves this worker.
  if (params.acknowledge && params.consume && existing?.nativeTurnId) {
    const { runId, childThreadId, nativeTurnId, nativeParentThreadId, owner } = existing;
    acknowledgements.push({ runId, childThreadId, nativeTurnId, nativeParentThreadId, owner });
  }
  const retained = acknowledgements.filter(
    (ack) =>
      !next.some((row) => sameRunId(row, ack) || row.nativeTurnId === ack.nativeTurnId) &&
      next.some(
        (row) =>
          !row.recordedCompletion &&
          row.nativeParentThreadId === ack.nativeParentThreadId &&
          isDeepStrictEqual(row.owner, ack.owner),
      ),
  );
  return {
    applied: true,
    next: storedInventory(next, current?.kept),
    acknowledgements: storedInventory(retained, saved?.kept),
    consumed: params.consume ? existing : undefined,
  };
}
