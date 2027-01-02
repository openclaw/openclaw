import { asSafeIntegerInRange } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeUniqueTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type {
  NotificationSessionScope,
  WebPushDetailLevel,
  WebPushDevicePreferences,
  WebPushNotificationCategory,
  WebPushNotificationPreferences,
} from "../../packages/gateway-protocol/src/schema/push.js";
import { sanitizeExecApprovalDisplayText } from "./exec-approval-text-sanitize.js";

export const WEB_PUSH_USER_PREFERENCES_KEY = "notifications.web.v1";

export function normalizeWebPushDisplayLabel(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  return truncateUtf16Safe(sanitizeExecApprovalDisplayText(value.trim()), 80) || undefined;
}

const DEFAULT_WEB_PUSH_NOTIFICATION_PREFERENCES: WebPushNotificationPreferences = {
  categories: {
    approvalRequested: true,
    agentFinished: false,
    agentQuestion: false,
    humanMentioned: false,
    scheduledTaskFinished: false,
    scheduledTaskFailed: false,
    accountSecurity: true,
  },
  detailLevel: "private",
  sessionScope: "involving-me",
  quietHours: {
    enabled: false,
    startMinute: 22 * 60,
    endMinute: 7 * 60,
    timeZone: "UTC",
  },
  agentIds: [],
};

type CategoryKey = keyof WebPushNotificationPreferences["categories"];

const CATEGORY_TO_KEY: Record<WebPushNotificationCategory, CategoryKey> = {
  "approval-requested": "approvalRequested",
  "agent-finished": "agentFinished",
  "agent-question": "agentQuestion",
  "human-mentioned": "humanMentioned",
  "scheduled-task-finished": "scheduledTaskFinished",
  "scheduled-task-failed": "scheduledTaskFailed",
  "account-security": "accountSecurity",
};
const CATEGORY_KEYS = Object.values(CATEGORY_TO_KEY);

function detailLevel(value: unknown): WebPushDetailLevel | undefined {
  return value === "private" || value === "identified" || value === "detailed" ? value : undefined;
}

function sessionScope(value: unknown): NotificationSessionScope | undefined {
  return value === "involving-me" || value === "all" ? value : undefined;
}

function normalizeAgentIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return normalizeUniqueTrimmedStringList(value)
    .filter((entry) => entry.length <= 128)
    .slice(0, 128);
}

function normalizeQuietHours(value: unknown) {
  if (!isRecord(value)) {
    return undefined;
  }
  const startMinute = asSafeIntegerInRange(value.startMinute, { min: 0, max: 1439 });
  const endMinute = asSafeIntegerInRange(value.endMinute, { min: 0, max: 1439 });
  const timeZone = typeof value.timeZone === "string" ? value.timeZone.trim() : "";
  if (
    typeof value.enabled !== "boolean" ||
    startMinute === undefined ||
    endMinute === undefined ||
    !timeZone ||
    timeZone.length > 128
  ) {
    return undefined;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(0);
  } catch {
    return undefined;
  }
  return {
    enabled: value.enabled,
    startMinute,
    endMinute,
    timeZone,
  };
}

function normalizeCategories(source: Record<string, unknown> | undefined) {
  return Object.fromEntries(
    CATEGORY_KEYS.flatMap<[CategoryKey, boolean]>((key) =>
      typeof source?.[key] === "boolean" ? [[key, source[key]]] : [],
    ),
  );
}

export function normalizeWebPushNotificationPreferences(
  value: unknown,
  existing?: unknown,
): WebPushNotificationPreferences {
  const source = isRecord(value) ? value : {};
  const categorySource = isRecord(source.categories) ? source.categories : {};
  const existingSource = isRecord(existing) ? existing : undefined;
  const existingCategories = isRecord(existingSource?.categories)
    ? normalizeCategories(existingSource.categories)
    : undefined;
  const incomingCategories = normalizeCategories(categorySource);
  return {
    categories: {
      ...DEFAULT_WEB_PUSH_NOTIFICATION_PREFERENCES.categories,
      ...(existingCategories?.scheduledTaskFinished !== undefined
        ? { scheduledTaskFinished: existingCategories.scheduledTaskFinished }
        : {}),
      ...incomingCategories,
    },
    detailLevel:
      detailLevel(source.detailLevel) ?? DEFAULT_WEB_PUSH_NOTIFICATION_PREFERENCES.detailLevel,
    sessionScope: sessionScope(source.sessionScope) ?? "involving-me",
    quietHours:
      normalizeQuietHours(source.quietHours) ??
      DEFAULT_WEB_PUSH_NOTIFICATION_PREFERENCES.quietHours,
    agentIds: normalizeAgentIds(source.agentIds) ?? [],
  };
}

function isDeviceScheduledTaskFinishedPatch(source: Record<string, unknown>): boolean {
  return (
    !Object.hasOwn(source, "enabled") &&
    !Object.hasOwn(source, "label") &&
    !Object.hasOwn(source, "detailLevel") &&
    !Object.hasOwn(source, "sessionScope") &&
    !Object.hasOwn(source, "quietHours") &&
    !Object.hasOwn(source, "agentIds") &&
    isRecord(source.categories) &&
    Object.hasOwn(source.categories, "scheduledTaskFinished") &&
    Object.keys(source.categories).every((key) => key === "scheduledTaskFinished")
  );
}

export function normalizeWebPushDevicePreferences(
  value: unknown,
  existing?: unknown,
): WebPushDevicePreferences {
  const source = isRecord(value) ? value : {};
  const categorySource = isRecord(source.categories) ? source.categories : undefined;
  if (categorySource && isDeviceScheduledTaskFinishedPatch(source)) {
    const base = normalizeWebPushDevicePreferences(existing);
    const { categories: baseCategories, ...restBase } = base;
    const mergedCategories: NonNullable<WebPushDevicePreferences["categories"]> = {
      ...baseCategories,
    };
    const nextScheduledTaskFinished = categorySource.scheduledTaskFinished;
    if (typeof nextScheduledTaskFinished === "boolean") {
      mergedCategories.scheduledTaskFinished = nextScheduledTaskFinished;
    } else if (nextScheduledTaskFinished === null) {
      delete mergedCategories.scheduledTaskFinished;
    }
    return Object.keys(mergedCategories).length > 0
      ? { ...restBase, categories: mergedCategories }
      : restBase;
  }
  const existingSource = isRecord(existing) ? existing : undefined;
  const existingCategories = isRecord(existingSource?.categories)
    ? normalizeCategories(existingSource.categories)
    : undefined;
  const categories = normalizeCategories(categorySource);
  const hasExplicitScheduledTaskFinished =
    categorySource !== undefined &&
    Object.hasOwn(categorySource, "scheduledTaskFinished") &&
    categorySource.scheduledTaskFinished !== undefined;
  if (
    !hasExplicitScheduledTaskFinished &&
    existingCategories?.scheduledTaskFinished !== undefined
  ) {
    categories.scheduledTaskFinished = existingCategories.scheduledTaskFinished;
  }
  const normalizedDetailLevel = detailLevel(source.detailLevel);
  const normalizedSessionScope = sessionScope(source.sessionScope);
  const normalizedQuietHours = normalizeQuietHours(source.quietHours);
  const normalizedAgentIds = normalizeAgentIds(source.agentIds);
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : true,
    label: normalizeWebPushDisplayLabel(source.label) ?? "",
    ...(Object.keys(categories).length > 0 ? { categories } : {}),
    ...(normalizedDetailLevel ? { detailLevel: normalizedDetailLevel } : {}),
    ...(normalizedSessionScope ? { sessionScope: normalizedSessionScope } : {}),
    ...(normalizedQuietHours ? { quietHours: normalizedQuietHours } : {}),
    ...(normalizedAgentIds ? { agentIds: normalizedAgentIds } : {}),
  };
}

export function resolveEffectiveWebPushPreferences(params: {
  user?: unknown;
  device?: unknown;
}): WebPushNotificationPreferences & {
  enabled: boolean;
  label: string;
  sessionScope: NotificationSessionScope;
} {
  const user = normalizeWebPushNotificationPreferences(params.user);
  const device = normalizeWebPushDevicePreferences(params.device);
  return {
    enabled: device.enabled,
    label: device.label,
    categories: { ...user.categories, ...device.categories },
    detailLevel: device.detailLevel ?? user.detailLevel,
    sessionScope: device.sessionScope ?? user.sessionScope ?? "involving-me",
    quietHours: device.quietHours ?? user.quietHours,
    agentIds: device.agentIds ?? user.agentIds,
  };
}

export function webPushCategoryEnabled(
  preferences: ReturnType<typeof resolveEffectiveWebPushPreferences>,
  category: WebPushNotificationCategory,
): boolean {
  const key = CATEGORY_TO_KEY[category];
  return key !== undefined && preferences.enabled && preferences.categories[key] === true;
}

export function webPushDeviceCategoryMayNotify(
  preferences: WebPushDevicePreferences,
  category: WebPushNotificationCategory,
  hasUserProfile: boolean,
): boolean {
  const key = CATEGORY_TO_KEY[category];
  return (
    key !== undefined &&
    preferences.enabled &&
    (preferences.categories?.[key] ??
      (hasUserProfile || DEFAULT_WEB_PUSH_NOTIFICATION_PREFERENCES.categories[key] === true))
  );
}

export function isWebPushQuietHours(
  preferences: Pick<WebPushDevicePreferences, "quietHours">,
  nowMs = Date.now(),
): boolean {
  const quiet = preferences.quietHours;
  if (!quiet?.enabled || quiet.startMinute === quiet.endMinute) {
    return false;
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: quiet.timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(nowMs);
  const hour = Number(parts.find((part) => part.type === "hour")?.value);
  const minute = Number(parts.find((part) => part.type === "minute")?.value);
  const current = hour * 60 + minute;
  return quiet.startMinute < quiet.endMinute
    ? current >= quiet.startMinute && current < quiet.endMinute
    : current >= quiet.startMinute || current < quiet.endMinute;
}

export function webPushAgentAllowed(
  preferences: Pick<WebPushDevicePreferences, "agentIds">,
  agentId?: string | null,
): boolean {
  return (
    !preferences.agentIds?.length || Boolean(agentId && preferences.agentIds.includes(agentId))
  );
}
