import { consumeOperatorApprovalAllowOnceInDatabase } from "../gateway/operator-approval-store.transitions.worker.js";
import type {
  OperatorApprovalConsumptionInput,
  OperatorApprovalRecord,
} from "../gateway/operator-approval-store.types.js";
import {
  ACCEPTED_CALL_CORE_OWNER,
  acceptedCallKey,
  acceptedCallNamespace,
  decodeAcceptedCallRecord,
  readAcceptedCallRecordForProvider,
  sameAcceptedCallAdmission,
  type AcceptedCallRecord,
} from "../plugins/service-session-work.accepted-call-record.js";
import type {
  AcceptedCallIdentity,
  AcceptedCallSettlementResult,
} from "../plugins/service-session-work.accepted-call.types.js";
import { captureOpenClawStateDatabaseReadAdmission } from "../state/openclaw-state-db-cache.js";
import type { OpenClawStateDatabase } from "../state/openclaw-state-db-contract.js";
import { iteratePluginStateEntries, lookupPluginStateEntry } from "./plugin-state-store.kernel.js";
import {
  registerPluginStateEntryIfAbsent,
  updatePluginStateEntry,
} from "./plugin-state-store.mutations.js";

export type AcceptServiceCallInput = {
  pluginId: typeof ACCEPTED_CALL_CORE_OWNER;
  namespace: string;
  key: string;
  valueJson: string;
  approval?: OperatorApprovalConsumptionInput;
};

export type AcceptServiceCallResult = {
  status: "accepted" | "existing";
  record: AcceptedCallRecord;
  consumedApproval?: OperatorApprovalRecord;
};

export type SettleServiceCallInput = {
  pluginId: typeof ACCEPTED_CALL_CORE_OWNER;
  namespace: string;
  key: string;
  identity: AcceptedCallIdentity;
  change?: { obligationId: string; outcome: "completed" | "failed" | "uncertain" };
  confirmedNotRetained: boolean;
};

/** The exact voice selection remains held while this shared-writer effect commits. */
export function settleServiceCallInDatabase(
  database: OpenClawStateDatabase,
  input: SettleServiceCallInput,
): AcceptedCallSettlementResult {
  if (
    input.pluginId !== ACCEPTED_CALL_CORE_OWNER ||
    input.key !== acceptedCallKey(input.identity)
  ) {
    throw new Error("Invalid accepted call settlement owner");
  }
  const value = lookupPluginStateEntry(database, input);
  if (value === undefined) {
    throw new Error("Accepted call settlement source is unavailable");
  }
  const record = decodeAcceptedCallRecord(value);
  if (
    input.namespace !== acceptedCallNamespace(record.pluginId, record.serviceId) ||
    acceptedCallKey(record.identity) !== input.key ||
    record.physicalStateIdentity !==
      captureOpenClawStateDatabaseReadAdmission(database.path).identity.key
  ) {
    throw new Error("Accepted call settlement belongs to another state or service");
  }
  if (input.change && !record.obligations.some((item) => item.id === input.change?.obligationId)) {
    throw new Error("Settlement cannot invent an obligation");
  }
  const next = decodeAcceptedCallRecord({
    ...record,
    obligations: record.obligations.map((item) =>
      item.id === input.change?.obligationId
        ? Object.assign({}, item, { outcome: input.change.outcome })
        : item,
    ),
  });
  const remaining = next.obligations
    .filter((item) => item.outcome === "pending" || item.outcome === "uncertain")
    .map(({ id, kind }) => ({ id, kind }));
  if (!input.confirmedNotRetained || remaining.length || next.acceptedChildren.length) {
    if (input.change) {
      updatePluginStateEntry(
        database,
        {
          pluginId: input.pluginId,
          namespace: input.namespace,
          key: input.key,
          valueJson: JSON.stringify(next),
          maxEntries: 4096,
          overflowPolicy: "reject-new",
        },
        Date.now(),
        true,
      );
    }
    return { status: "retained", remaining };
  }
  if (next.predecessor) {
    const key = acceptedCallKey(next.predecessor);
    const predecessor = decodeAcceptedCallRecord(
      lookupPluginStateEntry(database, { ...input, key }),
    );
    if (predecessor.pluginId !== next.pluginId || predecessor.serviceId !== next.serviceId) {
      throw new Error("Accepted predecessor custody is unavailable");
    }
    const parent = decodeAcceptedCallRecord({
      ...predecessor,
      acceptedChildren: predecessor.acceptedChildren.filter(
        (child) => acceptedCallKey(child) !== input.key,
      ),
      obligations: predecessor.obligations.map((item) =>
        item.id === `child:${input.key}` ? Object.assign({}, item, { outcome: "completed" }) : item,
      ),
    });
    updatePluginStateEntry(
      database,
      {
        pluginId: input.pluginId,
        namespace: input.namespace,
        key,
        valueJson: JSON.stringify(parent),
        maxEntries: 4096,
        overflowPolicy: "reject-new",
      },
      Date.now(),
      true,
    );
  }
  if (input.change) {
    updatePluginStateEntry(
      database,
      {
        pluginId: input.pluginId,
        namespace: input.namespace,
        key: input.key,
        valueJson: JSON.stringify(next),
        maxEntries: 4096,
        overflowPolicy: "reject-new",
      },
      Date.now(),
      true,
    );
  }
  // The owner records completion and eligibility. No new receipt-deletion policy is implied.
  return { status: "eligible", identity: next.identity };
}

/** Runs inside the canonical shared writer's existing synchronous effect transaction. */
export function acceptServiceCallInDatabase(
  database: OpenClawStateDatabase,
  input: AcceptServiceCallInput,
): AcceptServiceCallResult {
  const submitted = decodeAcceptedCallRecord(JSON.parse(input.valueJson));
  // The native writer owns physical identity, including first creation of an absent store.
  const record = decodeAcceptedCallRecord({
    ...submitted,
    physicalStateIdentity: captureOpenClawStateDatabaseReadAdmission(database.path).identity.key,
  });
  if (
    input.pluginId !== ACCEPTED_CALL_CORE_OWNER ||
    input.namespace !== acceptedCallNamespace(record.pluginId, record.serviceId) ||
    input.key !== acceptedCallKey(record.identity)
  ) {
    throw new Error("Accepted call does not belong to this physical state and service");
  }
  const existingValue = lookupPluginStateEntry(database, input);
  if (existingValue !== undefined) {
    const existing = decodeAcceptedCallRecord(existingValue);
    if (!sameAcceptedCallAdmission(existing, record)) {
      throw new Error("Accepted call identity belongs to a different operation");
    }
    return { status: "existing", record: existing };
  }
  if (record.provider) {
    let existingProvider: AcceptedCallRecord | undefined;
    for (const row of iteratePluginStateEntries(database.db, {
      pluginId: input.pluginId,
      namespace: input.namespace,
      now: Date.now(),
    })) {
      const prior = readAcceptedCallRecordForProvider(JSON.parse(row.value_json), record.provider);
      if (prior) {
        if (prior.physicalStateIdentity !== record.physicalStateIdentity) {
          throw new Error("Provider call belongs to a replaced state target");
        }
        if (
          existingProvider &&
          acceptedCallKey(existingProvider.identity) !== acceptedCallKey(prior.identity)
        ) {
          throw new Error("Provider call has conflicting placement identities");
        }
        existingProvider = prior;
      }
    }
    if (existingProvider) {
      // The first atomic acceptance owns the real call identity, including a crash
      // before the voice owner published its call record. Never create a second call.
      return { status: "existing", record: existingProvider };
    }
  }
  const consumed = input.approval
    ? consumeOperatorApprovalAllowOnceInDatabase({
        ...input.approval,
        databaseOptions: { database },
      })
    : undefined;
  if (consumed && consumed.outcome !== "consumed") {
    throw new Error("Call approval expired or was already consumed; ask for approval again.");
  }
  if (
    !registerPluginStateEntryIfAbsent(database, {
      pluginId: input.pluginId,
      namespace: input.namespace,
      key: input.key,
      valueJson: JSON.stringify(record),
      maxEntries: 4096,
      overflowPolicy: "reject-new",
    })
  ) {
    throw new Error("Accepted call changed inside its transaction");
  }
  if (record.predecessor) {
    const key = acceptedCallKey(record.predecessor);
    const predecessor = decodeAcceptedCallRecord(
      lookupPluginStateEntry(database, { ...input, key }),
    );
    if (predecessor.pluginId !== record.pluginId || predecessor.serviceId !== record.serviceId) {
      throw new Error("Accepted successor belongs to another service");
    }
    const childPresent = predecessor.acceptedChildren.some(
      (child) => acceptedCallKey(child) === input.key,
    );
    if (!childPresent) {
      const next = decodeAcceptedCallRecord({
        ...predecessor,
        acceptedChildren: [...predecessor.acceptedChildren, record.identity],
        obligations: [
          ...predecessor.obligations,
          { id: `child:${input.key}`, kind: "accepted-child", outcome: "pending" },
        ],
      });
      updatePluginStateEntry(
        database,
        {
          pluginId: input.pluginId,
          namespace: input.namespace,
          key,
          valueJson: JSON.stringify(next),
          maxEntries: 4096,
          overflowPolicy: "reject-new",
        },
        Date.now(),
        true,
      );
    }
  }
  return {
    status: "accepted",
    record,
    ...(consumed?.outcome === "consumed" ? { consumedApproval: consumed.record } : {}),
  };
}
