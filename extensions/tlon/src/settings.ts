import {
  asBoolean,
  asNullableRecord,
  filterStringEntries,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  TlonClubPolicySchema,
  TlonClubRulesSchema,
  type TlonClubPolicy,
  type TlonClubRules,
} from "./config-schema.js";
import { TLON_CLUB_ID_RE } from "./targets.js";
import type { UrbitSSEClient } from "./urbit/sse-client.js";

export const TLON_PENDING_APPROVAL_LIMIT = 100;

export type PendingApproval = {
  id: string;
  type: "dm" | "channel" | "group" | "club";
  requestingShip: string;
  channelNest?: string;
  groupFlag?: string;
  messagePreview?: string;
  clubId?: string;
  clubMode?: "once" | "message";
  verifiedDirect?: boolean;
  originalMessage?: {
    messageId: string;
    messageText: string;
    messageContent: unknown;
    timestamp: number;
    parentId?: string;
    isThreadReply?: boolean;
  };
  timestamp: number;
};

export type TlonSettingsStore = {
  groupChannels?: string[];
  dmAllowlist?: string[];
  clubPolicy?: TlonClubPolicy;
  clubRules?: TlonClubRules;
  showModelSig?: boolean;
  autoAcceptDmInvites?: boolean;
  autoDiscoverChannels?: boolean;
  autoAcceptGroupInvites?: boolean;
  groupInviteAllowlist?: string[];
  channelRules?: Record<
    string,
    {
      mode?: "restricted" | "open";
      allowedShips?: string[];
      requireMentionInBotThreads?: boolean;
    }
  >;
  defaultAuthorizedShips?: string[];
  ownerShip?: string;
  pendingApprovals?: PendingApproval[];
};

const SETTINGS_DESK = "moltbot";
const SETTINGS_BUCKET = "tlon";

function parseJsonSetting(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function parseChannelRules(value: unknown): TlonSettingsStore["channelRules"] {
  const parsed = parseJsonSetting(value);
  return isChannelRulesObject(parsed) ? parsed : undefined;
}

function parseSettingsResponse(raw: unknown): TlonSettingsStore {
  if (!raw || typeof raw !== "object") {
    return {};
  }

  const desk = raw as Record<string, unknown>;
  const bucket = desk[SETTINGS_BUCKET];
  if (!bucket || typeof bucket !== "object") {
    return {};
  }

  const settings = bucket as Record<string, unknown>;

  return {
    groupChannels: Array.isArray(settings.groupChannels)
      ? filterStringEntries(settings.groupChannels)
      : undefined,
    dmAllowlist: Array.isArray(settings.dmAllowlist)
      ? filterStringEntries(settings.dmAllowlist)
      : undefined,
    clubPolicy: TlonClubPolicySchema.safeParse(settings.clubPolicy).data,
    clubRules: TlonClubRulesSchema.safeParse(parseJsonSetting(settings.clubRules)).data,
    autoDiscoverChannels: asBoolean(settings.autoDiscoverChannels),
    showModelSig: asBoolean(settings.showModelSig),
    autoAcceptDmInvites: asBoolean(settings.autoAcceptDmInvites),
    autoAcceptGroupInvites: asBoolean(settings.autoAcceptGroupInvites),
    groupInviteAllowlist: Array.isArray(settings.groupInviteAllowlist)
      ? filterStringEntries(settings.groupInviteAllowlist)
      : undefined,
    channelRules: parseChannelRules(settings.channelRules),
    defaultAuthorizedShips: Array.isArray(settings.defaultAuthorizedShips)
      ? filterStringEntries(settings.defaultAuthorizedShips)
      : undefined,
    ownerShip: typeof settings.ownerShip === "string" ? settings.ownerShip : undefined,
    pendingApprovals: parsePendingApprovals(settings.pendingApprovals),
  };
}

function isChannelRulesObject(val: unknown): val is NonNullable<TlonSettingsStore["channelRules"]> {
  if (!val || typeof val !== "object" || Array.isArray(val)) {
    return false;
  }
  return Object.values(val).every((rule) => rule && typeof rule === "object");
}

function parsePendingApprovals(value: unknown): PendingApproval[] | undefined {
  const parsed = parseJsonSetting(value);
  if (!Array.isArray(parsed)) {
    return undefined;
  }

  return parsed.filter((item): item is PendingApproval => {
    if (!item || typeof item !== "object") {
      return false;
    }
    const obj = item as Record<string, unknown>;
    return (
      typeof obj.id === "string" &&
      (obj.type === "dm" ||
        obj.type === "channel" ||
        obj.type === "group" ||
        (obj.type === "club" &&
          typeof obj.clubId === "string" &&
          TLON_CLUB_ID_RE.test(obj.clubId) &&
          (obj.clubMode === "once" || obj.clubMode === "message"))) &&
      typeof obj.requestingShip === "string" &&
      typeof obj.timestamp === "number" &&
      (obj.clubId === undefined || typeof obj.clubId === "string") &&
      (obj.verifiedDirect === undefined || typeof obj.verifiedDirect === "boolean")
    );
  });
}

function parseSettingsEvent(event: unknown): { key: string; value: unknown } | null {
  const record = asNullableRecord(event);
  if (!record) {
    return null;
  }

  const evt = asNullableRecord(record["settings-event"]) ?? record;

  const operation = evt["put-entry"] ? "put-entry" : "del-entry";
  const entry = asNullableRecord(evt[operation]);
  if (!entry || entry.desk !== SETTINGS_DESK || entry["bucket-key"] !== SETTINGS_BUCKET) {
    return null;
  }
  return {
    key: typeof entry["entry-key"] === "string" ? entry["entry-key"] : "",
    value: operation === "put-entry" ? entry.value : undefined,
  };
}

function applySettingsUpdate(
  current: TlonSettingsStore,
  key: string,
  value: unknown,
): TlonSettingsStore {
  const parsed = parseSettingsResponse({ [SETTINGS_BUCKET]: { [key]: value } });
  return Object.hasOwn(parsed, key)
    ? { ...current, [key]: parsed[key as keyof TlonSettingsStore] }
    : { ...current };
}

export async function putTlonSetting(
  api: Pick<UrbitSSEClient, "poke">,
  key: keyof TlonSettingsStore,
  value: unknown,
): Promise<void> {
  await api.poke({
    app: "settings",
    mark: "settings-event",
    json: {
      "put-entry": {
        desk: SETTINGS_DESK,
        "bucket-key": SETTINGS_BUCKET,
        "entry-key": key,
        value,
      },
    },
  });
}

type SettingsLogger = {
  log?: (msg: string) => void;
  error?: (msg: string) => void;
};

export function createSettingsManager(api: UrbitSSEClient, logger?: SettingsLogger) {
  let current: TlonSettingsStore = {};

  return {
    async load(): Promise<TlonSettingsStore> {
      try {
        const raw = await api.scry("/settings/all.json");
        const allData = raw as { all?: Record<string, Record<string, unknown>> };
        const deskData = allData?.all?.[SETTINGS_DESK];
        current = parseSettingsResponse(deskData ?? {});
        logger?.log?.("[settings] Loaded");
        return current;
      } catch (err) {
        logger?.log?.(`[settings] No settings found (using defaults): ${String(err)}`);
        current = {};
        return current;
      }
    },

    async startSubscription(onChange: (settings: TlonSettingsStore) => void): Promise<void> {
      await api.subscribe({
        app: "settings",
        path: "/desk/" + SETTINGS_DESK,
        event: (event) => {
          const update = parseSettingsEvent(event);
          if (!update) {
            return;
          }

          logger?.log?.(`[settings] Update: ${update.key}`);
          current = applySettingsUpdate(current, update.key, update.value);
          try {
            onChange(current);
          } catch (err) {
            logger?.error?.(`[settings] Listener error: ${String(err)}`);
          }
        },
        err: (error) => {
          logger?.error?.(`[settings] Subscription error: ${String(error)}`);
        },
        quit: () => {
          logger?.log?.("[settings] Subscription ended");
        },
      });
      logger?.log?.("[settings] Subscribed to settings updates");
    },
  };
}
