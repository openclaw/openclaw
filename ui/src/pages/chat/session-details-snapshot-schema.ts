import { isSessionParticipantIdentity } from "../../../../packages/gateway-protocol/src/compiled/sender-identity.js";
import * as json from "../../lib/snapshot-json.ts";

const subagentStatus = json.enumeration([
  "queued",
  "running",
  "waiting",
  "done",
  "failed",
  "stopped",
]);

export const detailsSnapshotSchema = json.optional(
  json.object({
    locale: json.text,
    selfOnlyPeople: json.optionalTrue,
    docking: json.optional(json.object({ layout: json.text, wide: json.boolean })),
    session: json.optional(
      json.object({
        createdActor: json.optional(
          json.object({
            type: json.enumeration(["human", "agent", "system"]),
            id: json.optionalText,
            label: json.optionalText,
            avatarUrl: json.optionalText,
            identity: json.optional(json.checked(isSessionParticipantIdentity)),
          }),
        ),
        participantCount: json.optionalNonnegative,
      }),
    ),
    environment: json.optional(json.object({ branch: json.optionalText, worktree: json.boolean })),
    progress: json.optional(
      json.object({
        revision: json.nonnegative,
        updatedAt: json.nonnegative,
        sessionStatus: json.optional(
          json.enumeration([
            "queued",
            "running",
            "done",
            "failed",
            "interrupted",
            "killed",
            "timeout",
          ]),
        ),
        startedAt: json.optionalNonnegative,
        endedAt: json.optionalNonnegative,
        hasActiveRun: json.optionalBoolean,
        runtime: json.object({
          known: json.optionalBoolean,
          connected: json.optionalBoolean,
          hasActiveSubagentRun: json.optionalBoolean,
          backgroundProcessCount: json.optionalNonnegative,
          waitingForBackgroundProcess: json.optionalBoolean,
          lastRunError: json.optionalText,
          childError: json.optionalText,
          waitingOn: json.optionalText,
          children: json.optional(
            json.object({
              running: json.nonnegative,
              queued: json.nonnegative,
              waiting: json.nonnegative,
              failed: json.nonnegative,
              stopped: json.optionalNonnegative,
            }),
          ),
        }),
      }),
    ),
    subagents: json.optional(
      json.object({
        total: json.nonnegative,
        rows: json.array(
          json.object({
            key: json.nonemptyText,
            label: json.text,
            status: subagentStatus,
            listed: json.optionalBoolean,
            activity: json.optionalText,
            progress: json.optional(
              json.object({ completed: json.nonnegative, total: json.nonnegative }),
            ),
            session: json.optional(
              json.object({
                startedAt: json.optionalNonnegative,
                endedAt: json.optionalNonnegative,
              }),
            ),
          }),
          8,
        ),
        counts: json.array(
          json.object({
            status: subagentStatus,
            count: json.nonnegative,
            listed: json.optionalBoolean,
          }),
          8,
        ),
      }),
    ),
    automations: json.optional(
      json.object({
        rows: json.array(
          json.object({
            id: json.nonemptyText,
            name: json.text,
            disabled: json.optionalBoolean,
            autoDisabled: json.optionalBoolean,
            running: json.optionalBoolean,
            state: json.text,
            nextRunAtMs: json.optional(json.nullable(json.nonnegative)),
          }),
          10,
        ),
        more: json.boolean,
      }),
    ),
    outputs: json.optionalNonnegative,
    processes: json.optional(
      json.object({
        total: json.nonnegative,
        rows: json.array(
          json.object({
            processId: json.nonemptyText,
            instanceId: json.nonemptyText,
            name: json.text,
          }),
          3,
        ),
      }),
    ),
  }),
);

export type ChatDetailsSnapshot = NonNullable<json.SnapshotValue<typeof detailsSnapshotSchema>>;
