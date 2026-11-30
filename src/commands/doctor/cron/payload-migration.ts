// Legacy cron payload migration for provider/channel aliases and OpenAI Codex model refs.
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
  readStringValue as readString,
} from "../../../../packages/normalization-core/src/string-coerce.js";
import { splitTrailingAuthProfile } from "../../../agents/model-ref-profile.js";
import {
  hasCronShellToolAccess,
  parseCronAgentTurnCommandPrompt,
} from "../../../cron/agent-turn-command-prompt.js";
import { buildCronCommandShellArgv } from "../../../cron/command-shell.js";
import { toCanonicalOpenAIModelRef } from "../shared/codex-route-model-ref.js";
import { migrateGeminiModelRef } from "../shared/gemini-pilot-migration.js";
import {
  IMAGE_INSPECTION_TOOL_NAME_MIGRATION,
  migrateLegacyToolNameList,
  TASK_SUGGESTION_TOOL_NAME_MIGRATION,
} from "../shared/legacy-tool-name-migration.js";

type UnknownRecord = Record<string, unknown>;

const LEGACY_DELIVERY_HINT_FIELDS = [
  "deliver",
  "bestEffortDeliver",
  "channel",
  "provider",
  "to",
  "threadId",
] as const;

export function normalizePayloadKind(payload: UnknownRecord) {
  const raw = normalizeOptionalLowercaseString(payload.kind) ?? "";
  let kind = raw === "agentturn" ? "agentTurn" : raw === "systemevent" ? "systemEvent" : undefined;
  if (!payload.kind) {
    kind = normalizeOptionalString(payload.message)
      ? "agentTurn"
      : normalizeOptionalString(payload.text)
        ? "systemEvent"
        : undefined;
  }
  if (!kind || payload.kind === kind) {
    return false;
  }
  payload.kind = kind;
  return true;
}

export function inferPayloadIfMissing(raw: UnknownRecord) {
  const message = normalizeOptionalString(raw.message);
  const text = normalizeOptionalString(raw.text) ?? normalizeOptionalString(raw.command);
  if (!message && !text) {
    return false;
  }
  raw.payload = message ? { kind: "agentTurn", message } : { kind: "systemEvent", text };
  return true;
}

export function copyTopLevelAgentTurnFields(raw: UnknownRecord, payload: UnknownRecord) {
  let mutated = false;

  for (const field of ["model", "thinking"] as const) {
    if (normalizeOptionalString(payload[field])) {
      continue;
    }
    const value = normalizeOptionalString(raw[field]);
    if (value) {
      payload[field] = value;
      mutated = true;
    }
  }

  if (
    typeof payload.timeoutSeconds !== "number" &&
    typeof raw.timeoutSeconds === "number" &&
    Number.isFinite(raw.timeoutSeconds)
  ) {
    payload.timeoutSeconds = Math.max(0, Math.floor(raw.timeoutSeconds));
    mutated = true;
  }

  const copyField = (field: string, type: "boolean" | "string") => {
    const value = type === "string" ? normalizeOptionalString(raw[field]) : raw[field];
    if (typeof payload[field] !== type && typeof value === type) {
      payload[field] = value;
      mutated = true;
    }
  };
  copyField("allowUnsafeExternalContent", "boolean");
  copyField("deliver", "boolean");
  copyField("channel", "string");
  copyField("to", "string");
  const rawThreadId = normalizeOptionalString(raw.threadId);
  if (
    !("threadId" in payload) &&
    ((typeof raw.threadId === "number" && Number.isFinite(raw.threadId)) || Boolean(rawThreadId))
  ) {
    payload.threadId = rawThreadId ?? raw.threadId;
    mutated = true;
  }
  copyField("bestEffortDeliver", "boolean");
  copyField("provider", "string");

  return mutated;
}

export function stripLegacyTopLevelFields(raw: UnknownRecord) {
  const removed = { payload: false, delivery: false };
  for (const [kind, fields] of [
    [
      "payload",
      [
        "model",
        "thinking",
        "timeoutSeconds",
        "allowUnsafeExternalContent",
        "message",
        "text",
        "command",
        "timeout",
      ],
    ],
    ["delivery", LEGACY_DELIVERY_HINT_FIELDS],
  ] as const) {
    for (const field of fields) {
      if (field in raw) {
        delete raw[field];
        removed[kind] = true;
      }
    }
  }
  return removed;
}

type LegacyOpenAICodexCronModelRoute = {
  legacyModelRef: string;
  canonicalModelRef: string;
};

function readLegacyOpenAICodexCronModelRoute(
  value: unknown,
): LegacyOpenAICodexCronModelRoute | undefined {
  const legacyModelRef = readString(value)?.trim();
  const canonicalModelRef = legacyModelRef ? toCanonicalOpenAIModelRef(legacyModelRef) : undefined;
  return legacyModelRef && canonicalModelRef ? { legacyModelRef, canonicalModelRef } : undefined;
}

/** Legacy and canonical route pairs retained for namespace-specific migration blockers. */
export function collectLegacyOpenAICodexCronModelRoutes(
  payload: UnknownRecord,
): LegacyOpenAICodexCronModelRoute[] {
  const routes = new Map<string, LegacyOpenAICodexCronModelRoute>();
  const add = (value: unknown) => {
    const route = readLegacyOpenAICodexCronModelRoute(value);
    if (route) {
      routes.set(`${route.legacyModelRef}\u0000${route.canonicalModelRef}`, route);
    }
  };
  add(payload.model);
  if (Array.isArray(payload.fallbacks)) {
    for (const fallback of payload.fallbacks) {
      add(fallback);
    }
  }
  return [...routes.values()];
}

function migrateLegacyOpenAICodexModelRefs(
  payload: UnknownRecord,
  shouldMigrate: (modelRef: string, legacyModelRef: string) => boolean,
): boolean {
  let mutated = false;
  const migrateRef = (value: unknown) => {
    const route = readLegacyOpenAICodexCronModelRoute(value);
    return route && shouldMigrate(route.canonicalModelRef, route.legacyModelRef)
      ? route.canonicalModelRef
      : undefined;
  };

  const model = migrateRef(payload.model);
  if (model !== undefined && payload.model !== model) {
    payload.model = model;
    mutated = true;
  }

  const fallbacks = payload.fallbacks;
  if (Array.isArray(fallbacks)) {
    const next = fallbacks.map((fallback) => migrateRef(fallback) ?? fallback);
    if (next.some((fallback, index) => fallback !== fallbacks[index])) {
      payload.fallbacks = next;
      mutated = true;
    }
  }

  return mutated;
}

export function migrateLegacyCronPayload(
  payload: UnknownRecord,
  options: {
    migrateCodexModelRefs?: boolean;
    shouldMigrateCodexModelRef?: (modelRef: string, legacyModelRef: string) => boolean;
    authProfileIdMap?: ReadonlyMap<string, string>;
    migrateUnpinnedGemini?: boolean;
  } = {},
): boolean {
  let mutated = false;
  const migrateGeminiRef = (ref: string) =>
    options.authProfileIdMap &&
    (options.migrateUnpinnedGemini !== false || splitTrailingAuthProfile(ref).profile)
      ? migrateGeminiModelRef(ref, options.authProfileIdMap)
      : null;
  for (const key of ["model", "fallbacks"]) {
    const value = payload[key];
    if (typeof value === "string") {
      const replacement = migrateGeminiRef(value);
      if (replacement) {
        payload[key] = replacement;
        mutated = true;
      }
    } else if (Array.isArray(value)) {
      payload[key] = value.map((ref) => {
        const replacement = typeof ref === "string" ? migrateGeminiRef(ref) : null;
        if (replacement) {
          mutated = true;
        }
        return replacement ?? ref;
      });
    }
  }

  if (migrateLegacyToolNameList(payload.toolsAllow, TASK_SUGGESTION_TOOL_NAME_MIGRATION)) {
    mutated = true;
  }
  if (migrateLegacyToolNameList(payload.toolsAllow, IMAGE_INSPECTION_TOOL_NAME_MIGRATION)) {
    mutated = true;
  }

  const channelValue = readString(payload.channel);
  const nextChannel =
    normalizeOptionalLowercaseString(channelValue) ??
    normalizeOptionalLowercaseString(payload.provider);
  if (nextChannel && channelValue !== nextChannel) {
    payload.channel = nextChannel;
    mutated = true;
  }

  if ("provider" in payload) {
    delete payload.provider;
    mutated = true;
  }

  const shouldMigrateCodexModelRef =
    options.migrateCodexModelRefs === true
      ? (options.shouldMigrateCodexModelRef ?? (() => true))
      : () => false;
  if (migrateLegacyOpenAICodexModelRefs(payload, shouldMigrateCodexModelRef)) {
    mutated = true;
  }

  return mutated;
}

export function migrateLegacyAgentTurnCommandPayload(payload: UnknownRecord): boolean {
  if (payload.kind !== "agentTurn") {
    return false;
  }
  const message = readString(payload.message);
  if (typeof message !== "string") {
    return false;
  }
  const parsed = parseCronAgentTurnCommandPrompt(message);
  if (!parsed) {
    return false;
  }
  if (!hasCronShellToolAccess(payload.toolsAllow)) {
    return false;
  }

  const timeout = payload.timeoutSeconds;
  const timeoutSeconds =
    typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
      ? Math.floor(timeout)
      : parsed.timeoutSeconds;
  const deliveryHints: UnknownRecord = {};
  for (const key of LEGACY_DELIVERY_HINT_FIELDS) {
    if (key in payload) {
      deliveryHints[key] = payload[key];
    }
  }

  for (const key of Object.keys(payload)) {
    delete payload[key];
  }

  payload.kind = "command";
  // Doctor repairs the cron store on the Gateway host, so this process names its shell.
  payload.argv = buildCronCommandShellArgv(parsed.command, process.platform);
  if (parsed.cwd) {
    payload.cwd = parsed.cwd;
  }
  if (timeoutSeconds !== undefined) {
    payload.timeoutSeconds = timeoutSeconds;
  }
  Object.assign(payload, deliveryHints);
  return true;
}
