import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import type { SmsProvider } from "./account-config.js";
import { getSmsRuntime } from "./runtime.js";
import { isSignalWireMessageId } from "./signalwire.js";
import { resolveTwilioMessageSid } from "./twilio.js";
import type { ResolvedSmsAccount, SmsSendResult } from "./types.js";

const DELIVERY_NAMESPACES: Readonly<Record<SmsProvider, string>> = {
  twilio: "twilio-delivery-observations-v1",
  signalwire: "signalwire-delivery-observations-v1",
};
const DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DELIVERY_MAX_MESSAGES = 5_000;
const DELIVERY_MAX_OBSERVATIONS_PER_MESSAGE = 20;

const DELIVERY_STATUS_RANK: Readonly<Record<string, number>> = {
  accepted: 10,
  scheduled: 20,
  initiated: 25,
  queued: 30,
  sending: 40,
  sent: 50,
};

const TERMINAL_DELIVERY_STATUSES = new Set(["delivered", "undelivered", "failed", "canceled"]);
const INBOUND_MESSAGE_STATUSES = new Set(["receiving", "received"]);
const SIGNALWIRE_DELIVERY_STATUSES = new Set([
  "queued",
  "sending",
  "sent",
  "delivered",
  "undelivered",
  "failed",
]);
const SIGNALWIRE_ERROR_CODE_PATTERN = /^[A-Za-z0-9_-]{1,32}$/u;
const NUM_MEDIA_PATTERN = /^\d{1,3}$/u;

type SmsDeliveryObservationSource = "api-response" | "callback";

type SmsDeliveryObservation = {
  source: SmsDeliveryObservationSource;
  fingerprint: string;
  status: string;
  observedAt: number;
  errorCode?: string;
  rawDlrDoneDate?: string;
};

export type SmsDeliveryRecord = {
  accountId: string;
  accountSidHash: string;
  messageSid: string;
  status: string;
  firstObservedAt: number;
  lastObservedAt: number;
  errorCode?: string;
  conflict?: boolean;
  mms?: true;
  observations: SmsDeliveryObservation[];
};

export type SmsDeliveryRecorder = ReturnType<typeof createSmsDeliveryRecorder>;

const deliveryStores = new Map<SmsProvider, PluginStateKeyedStore<SmsDeliveryRecord>>();
let deliveryStoreRuntime: ReturnType<typeof getSmsRuntime> | undefined;

function firstTrimmed(form: Record<string, string>, key: string): string {
  return form[key]?.trim() ?? "";
}

function normalizeDeliveryStatus(rawStatus: string): string {
  const status = rawStatus.trim().toLowerCase();
  return INBOUND_MESSAGE_STATUSES.has(status) ? "" : status;
}

function resolveDeliveryStatus(form: Record<string, string>): string {
  return normalizeDeliveryStatus(
    firstTrimmed(form, "MessageStatus") || firstTrimmed(form, "SmsStatus"),
  );
}

function fingerprintObservation(params: {
  source: SmsDeliveryObservationSource;
  messageSid: string;
  status: string;
  errorCode?: string;
  rawDlrDoneDate?: string;
}): string {
  return sha256Hex(
    JSON.stringify([
      params.source,
      params.messageSid,
      params.status,
      params.errorCode ?? "",
      params.rawDlrDoneDate ?? "",
    ]),
  );
}

function openDeliveryStore(provider: SmsProvider): PluginStateKeyedStore<SmsDeliveryRecord> {
  const runtime = getSmsRuntime();
  if (deliveryStoreRuntime !== runtime) {
    deliveryStoreRuntime = runtime;
    deliveryStores.clear();
  }
  let store = deliveryStores.get(provider);
  if (!store) {
    store = runtime.state.openKeyedStore<SmsDeliveryRecord>({
      namespace: DELIVERY_NAMESPACES[provider],
      maxEntries: DELIVERY_MAX_MESSAGES,
      overflowPolicy: "evict-oldest",
      defaultTtlMs: DELIVERY_RETENTION_MS,
    });
    deliveryStores.set(provider, store);
  }
  return store;
}

function deliveryAccountSidHash(account: ResolvedSmsAccount): string {
  return sha256Hex(
    account.provider === "signalwire" ? account.accountSid.toLowerCase() : account.accountSid,
  );
}

export function isTwilioDeliveryStatusForm(form: Record<string, string>): boolean {
  return Boolean(resolveDeliveryStatus(form));
}

type SmsDeliveryCallback = {
  messageSid: string;
  status: string;
  errorCode?: string;
  rawDlrDoneDate?: string;
  mms?: true;
};

function parseSignalWireDeliveryCallback(
  form: Record<string, string>,
): SmsDeliveryCallback | undefined {
  const messageSid = form.MessageSid ?? "";
  const status = form.MessageStatus ?? "";
  if (!isSignalWireMessageId(messageSid) || !SIGNALWIRE_DELIVERY_STATUSES.has(status)) {
    return undefined;
  }
  const errorCode = firstTrimmed(form, "ErrorCode");
  const numMedia = firstTrimmed(form, "NumMedia");
  return {
    messageSid,
    status,
    ...(SIGNALWIRE_ERROR_CODE_PATTERN.test(errorCode) ? { errorCode } : {}),
    ...(NUM_MEDIA_PATTERN.test(numMedia) && Number(numMedia) > 0 ? { mms: true } : {}),
  };
}

export function isSignalWireDeliveryStatusForm(form: Record<string, string>): boolean {
  return parseSignalWireDeliveryCallback(form) !== undefined;
}

function parseTwilioDeliveryCallback(
  form: Record<string, string>,
): SmsDeliveryCallback | undefined {
  const messageSid = resolveTwilioMessageSid(form);
  const status = resolveDeliveryStatus(form);
  if (!messageSid || !status) {
    return undefined;
  }
  const errorCode = firstTrimmed(form, "ErrorCode");
  const rawDlrDoneDate = firstTrimmed(form, "RawDlrDoneDate");
  return {
    messageSid,
    status,
    ...(errorCode ? { errorCode } : {}),
    ...(rawDlrDoneDate ? { rawDlrDoneDate } : {}),
  };
}

function reduceDeliveryStatus(
  current: SmsDeliveryRecord | undefined,
  observation: SmsDeliveryObservation,
): Pick<SmsDeliveryRecord, "status" | "errorCode" | "conflict"> {
  if (current?.status === "conflicted") {
    return {
      status: current.status,
      ...(current.errorCode ? { errorCode: current.errorCode } : {}),
      conflict: true,
    };
  }
  if (current?.status === observation.status) {
    const errorCode = current.errorCode ?? observation.errorCode;
    return {
      status: current.status,
      ...(errorCode ? { errorCode } : {}),
      ...(current.conflict ? { conflict: true } : {}),
    };
  }

  const currentTerminal = current && TERMINAL_DELIVERY_STATUSES.has(current.status);
  const nextTerminal = TERMINAL_DELIVERY_STATUSES.has(observation.status);
  if (currentTerminal && nextTerminal) {
    const errorCode = observation.errorCode ?? current.errorCode;
    return {
      status: "conflicted",
      ...(errorCode ? { errorCode } : {}),
      conflict: true,
    };
  }
  const selected =
    !current ||
    (!currentTerminal &&
      (nextTerminal ||
        (DELIVERY_STATUS_RANK[observation.status] ?? -1) >
          (DELIVERY_STATUS_RANK[current.status] ?? -1)))
      ? observation
      : current;
  return {
    status: selected.status,
    ...(selected.errorCode ? { errorCode: selected.errorCode } : {}),
    ...(selected === current && current.conflict ? { conflict: true } : {}),
  };
}

async function recordSmsDeliveryObservation(params: {
  account: ResolvedSmsAccount;
  messageSid: string;
  observation: SmsDeliveryObservation;
  mms?: boolean;
  store: PluginStateKeyedStore<SmsDeliveryRecord>;
}) {
  if (!params.store.observe || !params.store.compareAndApply) {
    throw new Error("SMS delivery observations require plugin state comparisons.");
  }
  const accountId = params.account.accountId;
  const accountSidHash = deliveryAccountSidHash(params.account);
  const key = sha256Hex(`${accountId}\n${accountSidHash}\n${params.messageSid}`);
  let observed = await params.store.observe(key);
  function mergeSmsDeliveryObservation(): SmsDeliveryRecord | undefined {
    const messageSid = params.messageSid;
    const current = observed.value;
    const observation = params.observation;
    if (
      current?.observations.some((existing) => existing.fingerprint === observation.fingerprint)
    ) {
      return undefined;
    }
    const reduced = reduceDeliveryStatus(current, observation);
    const mms = current?.mms === true || params.mms === true;
    return {
      accountId,
      accountSidHash,
      messageSid,
      status: reduced.status,
      firstObservedAt: current?.firstObservedAt ?? observation.observedAt,
      lastObservedAt: observation.observedAt,
      ...(reduced.errorCode ? { errorCode: reduced.errorCode } : {}),
      ...(reduced.conflict ? { conflict: true } : {}),
      ...(mms ? { mms: true } : {}),
      observations: [...(current?.observations ?? []), observation].slice(
        -DELIVERY_MAX_OBSERVATIONS_PER_MESSAGE,
      ),
    };
  }
  while (true) {
    const next = mergeSmsDeliveryObservation();
    const result = await params.store.compareAndApply(
      key,
      observed.comparison,
      next
        ? { operation: "update", action: "set", value: next }
        : { operation: "update", action: "keep" },
    );
    if (result.status === "conflict") {
      observed = result.current;
      continue;
    }
    const record = next ?? observed.value;
    if (!record) {
      throw new Error("SMS delivery observation was not persisted.");
    }
    return { duplicate: !next, record };
  }
}

export function createSmsDeliveryRecorder() {
  return {
    async record({ account, form }: { account: ResolvedSmsAccount; form: Record<string, string> }) {
      const nowMs = Date.now();
      const signalWire = account.provider === "signalwire";
      const callback = signalWire
        ? parseSignalWireDeliveryCallback(form)
        : parseTwilioDeliveryCallback(form);
      if (!callback) {
        throw new Error(
          `Invalid ${signalWire ? "SignalWire" : "Twilio"} delivery status callback.`,
        );
      }
      const { messageSid, status, errorCode, rawDlrDoneDate } = callback;
      const observation: SmsDeliveryObservation = {
        source: "callback",
        fingerprint: fingerprintObservation({
          source: "callback",
          messageSid,
          status,
          ...(errorCode ? { errorCode } : {}),
          ...(rawDlrDoneDate ? { rawDlrDoneDate } : {}),
        }),
        status,
        observedAt: nowMs,
        ...(errorCode ? { errorCode } : {}),
        ...(rawDlrDoneDate ? { rawDlrDoneDate } : {}),
      };
      return await recordSmsDeliveryObservation({
        account,
        messageSid,
        observation,
        ...(callback.mms ? { mms: true } : {}),
        store: openDeliveryStore(account.provider),
      });
    },
  };
}

export async function recordInitialSmsDeliveryResult(params: {
  account: ResolvedSmsAccount;
  result: SmsSendResult;
  mms?: boolean;
}) {
  const messageSid = params.result.sid.trim();
  const status = normalizeDeliveryStatus(params.result.status ?? "");
  if (!messageSid || !status) {
    return null;
  }
  return await recordSmsDeliveryObservation({
    account: params.account,
    messageSid,
    observation: {
      source: "api-response",
      fingerprint: fingerprintObservation({
        source: "api-response",
        messageSid,
        status,
      }),
      status,
      observedAt: Date.now(),
    },
    ...(params.mms ? { mms: true } : {}),
    store: openDeliveryStore(params.account.provider),
  });
}

export async function listRecentSmsDeliveryRecords(
  account: ResolvedSmsAccount,
): Promise<SmsDeliveryRecord[]> {
  const store = openDeliveryStore(account.provider);
  const accountSidHash = deliveryAccountSidHash(account);
  return (await store.entries())
    .map((entry) => entry.value)
    .filter(
      (record) =>
        record.accountId === account.accountId && record.accountSidHash === accountSidHash,
    )
    .toSorted((left, right) => right.lastObservedAt - left.lastObservedAt)
    .slice(0, 1);
}
