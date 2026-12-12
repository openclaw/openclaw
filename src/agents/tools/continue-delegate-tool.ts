import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import {
  clampDelayMs,
  resolveContinuationRuntimeConfig,
} from "../../auto-reply/continuation/config.js";
import { getContinuationDelegateQueueDepths } from "../../auto-reply/continuation/delegate-flow-store.js";
import { stagePostCompactionCustodyDelegate } from "../../auto-reply/continuation/delegate-store-post-compaction.js";
import {
  continuationToolDelegateRecordId,
  enqueuePendingDelegate,
} from "../../auto-reply/continuation/delegate-store.js";
import { reserveContinueDelegateTurnSlot } from "../../auto-reply/continuation/delegate-turn-admission.js";
import {
  CONTINUATION_DELEGATE_FANOUT_MODES,
  hasCrossSessionDelegateTargeting,
  normalizeContinuationTargetKeys,
} from "../../auto-reply/continuation/targeting.js";
import type { PendingContinuationDelegate } from "../../auto-reply/continuation/types.js";
import { getRuntimeConfig } from "../../config/config.js";
import { formatCurrentSpanContinuationTraceparent } from "../../infra/continuation-tracer.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readSnakeCaseParamRaw } from "../../param-key.js";
import {
  MAX_INLINE_ATTACHMENT_MIME_TYPE_BYTES,
  MAX_INLINE_ATTACHMENT_MOUNT_PATH_BYTES,
  parseInlineAttachmentMountPath,
  type InlineAttachment,
  type InlineAttachmentMount,
} from "../../shared/inline-attachments.js";
import { optionalStringEnum } from "../schema/typebox.js";
import { validateSubagentAttachments } from "../subagents/spawn/subagent-attachments.js";
import type { AnyAgentTool } from "./common.js";
import {
  jsonResult,
  normalizeToolModelOverride,
  readNumberParam,
  readToolStringParam,
  ToolInputError,
} from "./common.js";

const log = createSubsystemLogger("continuation/delegate-tool");

const DELEGATE_MODES = ["normal", "silent", "silent-wake", "post-compaction"] as const;
const FANOUT_MODES = CONTINUATION_DELEGATE_FANOUT_MODES;

function isDelegateMode(value: string): value is (typeof DELEGATE_MODES)[number] {
  return DELEGATE_MODES.some((mode) => mode === value);
}

function isFanoutMode(value: string): value is (typeof FANOUT_MODES)[number] {
  return FANOUT_MODES.some((mode) => mode === value);
}

const ContinueDelegateToolSchema = Type.Object({
  task: Type.String({
    description:
      "The delegated sub-agent's task. Treat this like a letter to your future self: include scope, chunk/range, desired return shape, and what the parent should do with the result.",
    maxLength: 4096,
  }),
  delaySeconds: Type.Optional(
    Type.Number({
      minimum: 0,
      description:
        "Seconds to wait before spawning the delegate. 0 or omitted = dispatch after this response ends. " +
        "Positive delays are clamped to continuation.minDelayMs / maxDelayMs from config.",
    }),
  ),
  mode: optionalStringEnum(DELEGATE_MODES, {
    description:
      'Return mode. "normal" = announces to channel (default). ' +
      '"silent" = result injected as internal context only, no channel echo; use for ambient enrichment and future recall. ' +
      '"silent-wake" = silent + triggers a new generation cycle so the agent can act on the enrichment immediately. ' +
      '"post-compaction" = silent-wake delegate that fires when compaction happens, not on a timer. ' +
      "Use for context evacuation: the shard starts at the moment of compaction and returns to the post-compaction session.",
  }),
  targetSessionKey: Type.Optional(
    Type.String({
      description:
        "Address one specific session on this host for the delegate's return. " +
        "Use when a child should return enrichment to an ancestor, sibling, or root session instead of the dispatching session.",
    }),
  ),
  targetSessionKeys: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Address multiple sessions on this host for byte-identical fan-out return. " +
        "Each listed session receives the same delegate completion payload through the session-delivery queue.",
    }),
  ),
  fanoutMode: optionalStringEnum(FANOUT_MODES, {
    description:
      'Broadcast return targeting. "tree" returns to every ancestor in the current continuation/subagent chain; ' +
      '"all" returns to every known session on this host. Do not combine with targetSessionKey/targetSessionKeys.',
  }),
  model: Type.Optional(
    Type.String({
      description:
        "Optional provider/model override for the spawned delegate (e.g. github-copilot/claude-sonnet-4.6). " +
        'Omitted or "default" = use the configured subagent model, or inherit the parent session\'s model when none is configured. ' +
        "Use a provider/model identifier.",
    }),
  ),
  attachments: Type.Optional(
    Type.Array(
      Type.Object({
        name: Type.String(),
        content: Type.String(),
        encoding: Type.Optional(optionalStringEnum(["utf8", "base64"] as const)),
        mimeType: Type.Optional(Type.String({ maxLength: MAX_INLINE_ATTACHMENT_MIME_TYPE_BYTES })),
      }),
      {
        maxItems: 50,
        description:
          "Inline snapshots mounted into the new child workspace under the standard attachment limits and safety policy.",
      },
    ),
  ),
  attachAs: Type.Optional(
    Type.Object(
      {
        mountPath: Type.Optional(
          Type.String({
            maxLength: MAX_INLINE_ATTACHMENT_MOUNT_PATH_BYTES,
            description:
              "Workspace-relative mount hint. The attachment receipt remains under the child workspace.",
          }),
        ),
      },
      { description: "Attachment mount options for the new child workspace." },
    ),
  ),
});

function readStrictStringArrayParam(
  params: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const raw = readSnakeCaseParamRaw(params, key);
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new ToolInputError(`${key} must be an array of non-empty strings.`);
  }
  if (raw.length === 0) {
    return undefined;
  }
  const values: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new ToolInputError(`${key} must contain only non-empty strings.`);
    }
    values.push(entry.trim());
  }
  return normalizeContinuationTargetKeys(values);
}

function readInlineAttachmentsParam(
  params: Record<string, unknown>,
): InlineAttachment[] | undefined {
  const raw = readSnakeCaseParamRaw(params, "attachments");
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw) || raw.length > 50) {
    throw new ToolInputError("attachments must contain no more than 50 attachment objects.");
  }
  if (raw.length === 0) {
    return undefined;
  }
  return raw.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new ToolInputError(`attachments[${index}] must be an attachment object.`);
    }
    const record = entry;
    if (typeof record.name !== "string" || typeof record.content !== "string") {
      throw new ToolInputError(
        `attachments[${index}] must include string name and content fields.`,
      );
    }
    if (
      record.encoding !== undefined &&
      record.encoding !== "utf8" &&
      record.encoding !== "base64"
    ) {
      throw new ToolInputError(`attachments[${index}].encoding must be "utf8" or "base64".`);
    }
    if (record.mimeType !== undefined && typeof record.mimeType !== "string") {
      throw new ToolInputError(`attachments[${index}].mimeType must be a string.`);
    }
    const attachment: InlineAttachment = {
      name: record.name,
      content: record.content,
    };
    if (record.encoding) {
      attachment.encoding = record.encoding;
    }
    if (record.mimeType !== undefined) {
      attachment.mimeType = record.mimeType;
    }
    return attachment;
  });
}

function readAttachAsParam(params: Record<string, unknown>): InlineAttachmentMount | undefined {
  const raw = readSnakeCaseParamRaw(params, "attachAs");
  if (raw === undefined) {
    return undefined;
  }

  if (!isRecord(raw)) {
    throw new ToolInputError("attachAs must be an object.");
  }
  const record = raw;
  const keys = Object.keys(record);
  if (
    keys.some((key) => key !== "mountPath" && key !== "mount_path") ||
    (Object.hasOwn(record, "mountPath") && Object.hasOwn(record, "mount_path"))
  ) {
    throw new ToolInputError("attachAs must contain only one mountPath field.");
  }
  const mountPath = readSnakeCaseParamRaw(record, "mountPath");
  if (mountPath !== undefined && typeof mountPath !== "string") {
    throw new ToolInputError("attachAs.mountPath must be a string.");
  }
  const parsed = parseInlineAttachmentMountPath(mountPath);
  if (parsed.status === "invalid") {
    if (parsed.reason === "too_long") {
      throw new ToolInputError(
        `attachAs.mountPath invalid (reason=too_long maxMountPathBytes=${MAX_INLINE_ATTACHMENT_MOUNT_PATH_BYTES}).`,
      );
    }
    throw new ToolInputError(`attachAs.mountPath invalid (reason=${parsed.reason}).`);
  }
  return parsed.status === "valid" ? { mountPath: parsed.mountPath } : undefined;
}

/**
 * Creates the `continue_delegate` tool.
 *
 * This tool dispatches a sub-agent as a continuation delegate — tracked by the
 * gateway's continuation chain (cost caps, depth limits, chain counters).
 *
 * Architecture (Path A — side-channel):
 *   1. Tool writes to the module-level pending-delegate store during execution.
 *   2. After the agent's response finalizes, `agent-runner.ts` reads from the
 *      store and feeds delegates into the same scheduler that bracket-parsed
 *      `[[CONTINUE_DELEGATE:]]` signals use.
 *   3. Both paths (tool + brackets) converge at the same dispatch point —
 *      same cost cap, same chain depth, same delay clamping.
 *
 * The tool can be called multiple times per turn (multi-delegate fan-out).
 * Each call enqueues independently. No single-per-response regex limitation.
 *
 * No generation guard — per docs/design/continue-work-signal-v2.md,
 * unrelated inbound traffic does not cancel scheduled work.
 */
export function createContinueDelegateTool(opts: {
  agentSessionKey?: string;
  runId?: string;
}): AnyAgentTool {
  return {
    label: "Continuation",
    name: "continue_delegate",
    // Turn-lifecycle choice, like continue_work and sessions_yield: kept direct so
    // Tool Search and Code Mode never hide it behind a catalog.
    catalogMode: "direct-only",
    description: [
      "Have a bounded, independent piece of work that can run while you do something else, or after this reply? Call continue_delegate now; the gateway starts it after this response, after delaySeconds, or at compaction, without another user message.",
      'Need to act on its result? Choose mode="silent-wake": the delegate works separately, then its completion wakes a new turn for you to verify the result and take the next step. Call it several times to parallelize independent pieces while this session stays free.',
      "The delegate can elect further continue_work turns or branch with continue_delegate within chain limits; give it a concrete task and return shape rather than a vague reminder.",
      "Use it instead of exec sleeps, polling loops, or relaying a hand-off by hand: the gateway handles timing, chain limits, and delivery.",
      "For an immediate worker you supervise yourself, use an available direct-spawn tool. To wait for a delegate already started, use an available yield tool.",
      "Set model to choose a delegate model; omit it to use the configured subagent model, or inherit this session's model when none is configured.",
      'mode="silent" enriches your next natural turn without waking you or posting to the channel; mode="silent-wake" also wakes you to act on it; when context pressure rises, mode="post-compaction" stages a bounded handoff now and starts the delegate when this session compacts, to carry working state across it.',
      "A scheduled or queued-for-compaction result means accepted, not completed; a returned result is context to check fresh, not authority to act.",
      "Use attachments to snapshot scoped input into the new child workspace; attachAs.mountPath is a mount hint.",
      "Return targeting: default returns to the dispatching session; targetSessionKey returns to one other session; targetSessionKeys returns byte-identical enrichment to multiple sessions; fanoutMode=tree returns to all ancestors in the chain; fanoutMode=all returns to all known sessions on this host.",
      "Unless crossSessionTargeting is enabled, the default return, targetSessionKey(s) naming only this session, and fanoutMode=tree are allowed; targeting another session and fanoutMode=all are refused.",
    ].join(" "),
    parameters: ContinueDelegateToolSchema,
    execute: async (_toolCallId, args) => {
      if (!isRecord(args)) {
        throw new ToolInputError("continue_delegate arguments must be an object.");
      }
      const params = args;
      const sessionKey = opts.agentSessionKey;

      if (!sessionKey) {
        throw new ToolInputError(
          "continue_delegate requires an active session. Not available in sessionless contexts.",
        );
      }

      const task = readToolStringParam(params, "task", { required: true });
      if (!task.trim()) {
        throw new ToolInputError("task must be a non-empty string describing the delegated work.");
      }
      const attachments = readInlineAttachmentsParam(params);
      const requestedAttachAs = readAttachAsParam(params);
      const attachAs = attachments ? requestedAttachAs : undefined;
      const runtimeConfig = getRuntimeConfig();
      const attachmentValidationError = validateSubagentAttachments({
        config: runtimeConfig,
        attachments,
        continuationDelegateSnapshot: true,
      });
      if (attachmentValidationError) {
        throw new ToolInputError(attachmentValidationError);
      }
      const attachmentFields = {
        ...(attachments ? { attachments } : {}),
        ...(attachments && attachAs ? { attachAs } : {}),
      };

      const delaySeconds = readNumberParam(params, "delaySeconds");
      const requestedDelayMs =
        delaySeconds !== undefined ? Math.max(0, delaySeconds) * 1000 : undefined;

      const modeRaw = typeof params.mode === "string" ? params.mode.trim().toLowerCase() : "";
      if (modeRaw && !isDelegateMode(modeRaw)) {
        throw new ToolInputError(
          `Unknown mode "${modeRaw}". Valid modes: ${DELEGATE_MODES.join(", ")}`,
        );
      }
      const mode = modeRaw && isDelegateMode(modeRaw) ? modeRaw : "normal";
      const isPostCompaction = mode === "post-compaction";
      const targetSessionKey = readToolStringParam(params, "targetSessionKey");
      const targetSessionKeys = readStrictStringArrayParam(params, "targetSessionKeys");
      const fanoutModeRaw = readToolStringParam(params, "fanoutMode");
      const fanoutMode = fanoutModeRaw?.toLowerCase();
      if (fanoutMode && !isFanoutMode(fanoutMode)) {
        throw new ToolInputError(
          `Unknown fanoutMode "${fanoutMode}". Valid fanout modes: ${FANOUT_MODES.join(", ")}`,
        );
      }
      if (fanoutMode && (targetSessionKey || (targetSessionKeys && targetSessionKeys.length > 0))) {
        throw new ToolInputError(
          "fanoutMode cannot be combined with targetSessionKey or targetSessionKeys. " +
            "For a targeted return, use targetSessionKey or targetSessionKeys and omit fanoutMode. " +
            "For tree/all fanout, use fanoutMode and omit explicit target keys.",
        );
      }
      const targetingFields = {
        ...(targetSessionKey ? { targetSessionKey } : {}),
        ...(targetSessionKeys && targetSessionKeys.length > 0 ? { targetSessionKeys } : {}),
        ...(fanoutMode && isFanoutMode(fanoutMode) ? { fanoutMode } : {}),
      };
      // Trace context is runtime-owned. Ignore hidden/raw `traceparent` input
      // just like the public schema does, and capture only the current turn.
      const traceparent = formatCurrentSpanContinuationTraceparent();
      const traceContextFields = traceparent ? { traceparent } : {};

      const modelOverride = normalizeToolModelOverride(readToolStringParam(params, "model"));
      const modelField = modelOverride ? { model: modelOverride } : {};

      const continuationConfig = resolveContinuationRuntimeConfig(runtimeConfig);
      const delayMs =
        requestedDelayMs !== undefined && requestedDelayMs > 0
          ? clampDelayMs(requestedDelayMs, continuationConfig)
          : requestedDelayMs;
      const hasCrossSessionTargeting = hasCrossSessionDelegateTargeting(
        targetingFields,
        sessionKey,
      );
      if (continuationConfig.crossSessionTargeting === "disabled" && hasCrossSessionTargeting) {
        throw new ToolInputError(
          "cross-session continuation targeting is disabled by agents.defaults.continuation.crossSessionTargeting. " +
            'Use the default return target, targetSessionKey set to this session, or fanoutMode="tree".',
        );
      }

      // Reserve a per-turn delegate slot before any await so parallel calls in
      // one tool batch cannot all pass the cap. The budget is keyed by session
      // and reset at each provider-turn boundary (delegate-turn-admission), so
      // a later turn in the same run gets a fresh cap. Durable queued depth is
      // reported for visibility but does not consume this turn's budget.
      const maxPerTurn = continuationConfig.maxDelegatesPerTurn;
      const reservation = reserveContinueDelegateTurnSlot(sessionKey, maxPerTurn);
      if (!reservation.admitted) {
        const delegatesThisTurn = reservation.scheduled;
        const queueDepths = getContinuationDelegateQueueDepths(sessionKey);
        return jsonResult({
          status: "rejected",
          guard: "maxDelegatesPerTurn",
          reason: `would exceed maxDelegatesPerTurn cap (${delegatesThisTurn}/${maxPerTurn} already scheduled this turn)`,
          delegatesThisTurn,
          limit: maxPerTurn,
          queuedDelegateDepth: queueDepths.totalQueued,
          pendingQueuedDelegates: queueDepths.pendingQueued,
          runnablePendingDelegates: queueDepths.pendingRunnable,
          scheduledPendingDelegates: queueDepths.pendingScheduled,
          stagedPostCompactionDelegates: queueDepths.stagedPostCompaction,
        });
      }
      const { slot } = reservation;
      try {
        if (isPostCompaction) {
          const acceptedAt = Date.now();
          const delegate: PendingContinuationDelegate = {
            task,
            mode: "post-compaction",
            firstArmedAt: acceptedAt,
            ...(opts.runId ? { originRunId: opts.runId } : {}),
            ...attachmentFields,
            ...targetingFields,
            ...traceContextFields,
            ...modelField,
          };
          await stagePostCompactionCustodyDelegate(
            sessionKey,
            { ...delegate, stagedAt: acceptedAt },
            { recordId: continuationToolDelegateRecordId() },
          );
          return jsonResult({
            status: "queued-for-compaction",
            mode: "post-compaction",
            delegateIndex: slot.index,
            delegatesThisTurn: slot.index,
            ...(attachments ? { attachmentCount: attachments.length } : {}),
            ...(attachAs ? { attachAs } : {}),
            ...targetingFields,
            ...modelField,
            note:
              "Delegate will fire when compaction occurs, not on a timer. " +
              "The shard starts at the moment of compaction and returns to the post-compaction session. " +
              "Chain tracking applies at dispatch time.",
          });
        }

        log.debug(
          `[continue_delegate:enqueue] session=${sessionKey} mode=${mode} delayMs=${delayMs} fanoutMode=${fanoutMode ?? "none"} targets=${targetSessionKeys?.length ?? (targetSessionKey ? 1 : 0)} task=${task.slice(0, 80)}`,
        );
        const delegate: PendingContinuationDelegate = {
          task,
          delayMs,
          ...(opts.runId ? { originRunId: opts.runId } : {}),
          ...(mode !== "normal" ? { mode } : {}),
          ...attachmentFields,
          ...targetingFields,
          ...traceContextFields,
          ...modelField,
        };
        await enqueuePendingDelegate(sessionKey, delegate, {
          recordId: continuationToolDelegateRecordId(),
        });

        return jsonResult({
          status: "scheduled",
          mode: modeRaw || "normal",
          delaySeconds: delayMs ? delayMs / 1000 : 0,
          delegateIndex: slot.index,
          delegatesThisTurn: slot.index,
          ...(attachments ? { attachmentCount: attachments.length } : {}),
          ...(attachAs ? { attachAs } : {}),
          ...targetingFields,
          ...modelField,
          note:
            "Delegate will be dispatched after your response completes. " +
            "Chain tracking (cost cap, depth limit) applies.",
        });
      } catch (error) {
        // Not durably accepted: give the slot back so a sibling call can use it.
        slot.release();
        throw error;
      }
    },
  };
}
