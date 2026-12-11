import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import {
  openOpeningOutboxDatabase,
  requestResult,
  transactionComplete,
} from "../../lib/chat/control-ui-database.runtime.ts";
import { generateUUID } from "../../lib/uuid.ts";

export type OpeningBinding = {
  account: string;
  sessionId: string;
  agentId: string;
  http?: { profileId: string; deviceId: string };
};
export type OpeningEntry = {
  key: string;
  id: string;
  message: string;
  binding?: OpeningBinding;
  state: "pending" | "review" | "attempted" | "terminal";
};

export type OpeningAuthority = {
  binding: OpeningBinding;
  canDispatch: boolean;
  hello?: object;
  send: (entry: OpeningEntry) => Promise<void>;
};

const STORE = "openingOutbox";
const changes = new EventTarget();
// One automatic transport attempt per message per authenticated connection.
const sentOnHello = new WeakMap<object, Set<string>>();

export function subscribeOpeningEntry(key: string, changed: () => void): () => void {
  changes.addEventListener(key, changed);
  return () => changes.removeEventListener(key, changed);
}

export function reportOpeningFeedback(key: string, message: string): void {
  changes.dispatchEvent(new CustomEvent(`feedback:${key}`, { detail: message }));
}

export function subscribeOpeningFeedback(key: string, set: (message: string) => void) {
  const type = `feedback:${key}`;
  const callback = (event: Event) => set((event as CustomEvent<string>).detail);
  changes.addEventListener(type, callback);
  return () => changes.removeEventListener(type, callback);
}

export function sameOpeningBinding(a: OpeningBinding | undefined, b: OpeningBinding): boolean {
  return a?.account === b.account && a.sessionId === b.sessionId && a.agentId === b.agentId;
}

export function openingOutboxDecision(
  row: OpeningEntry,
  authority: OpeningAuthority,
  explicit: boolean,
): "hold" | "review" | "send" {
  const same = sameOpeningBinding(row.binding, authority.binding);
  if (explicit && authority.canDispatch) {
    // Once on the wire, the idempotency key and physical destination are inseparable.
    if (
      row.state === "attempted" || row.state === "terminal"
        ? same
        : !row.binding || row.binding.account === authority.binding.account
    ) {
      return "send";
    }
  }
  if (row.state === "attempted") {
    return same &&
      authority.canDispatch &&
      authority.hello &&
      !sentOnHello.get(authority.hello)?.has(row.id)
      ? "send"
      : "hold";
  }
  if (row.state !== "pending") {
    return "hold";
  }
  return !same ? "review" : authority.canDispatch ? "send" : "hold";
}

async function update(
  key: string,
  change: (row: OpeningEntry | undefined) => OpeningEntry | null | undefined,
): Promise<boolean> {
  const db = await openOpeningOutboxDatabase();
  const tx = db.transaction(STORE, "readwrite");
  const complete = transactionComplete(tx);
  const store = tx.objectStore(STORE);
  let changed = false;
  const request = store.get(key);
  request.addEventListener(
    "success",
    () => {
      const next = change(request.result);
      if (next !== undefined) {
        changed = true;
        if (next === null) {
          store.delete(key);
        } else {
          store.put(next);
        }
      }
    },
    { once: true },
  );
  await complete;
  if (changed) {
    changes.dispatchEvent(new Event(key));
  }
  return changed;
}

export async function readOpeningEntry(key: string): Promise<OpeningEntry | undefined> {
  const db = await openOpeningOutboxDatabase();
  return requestResult(db.transaction(STORE).objectStore(STORE).get(key));
}

export async function rememberOpeningBinding(key: string, binding: OpeningBinding) {
  const db = await openOpeningOutboxDatabase();
  const tx = db.transaction("openingBindings", "readwrite");
  const complete = transactionComplete(tx);
  tx.objectStore("openingBindings").put({ key, binding });
  await complete;
}

export async function readOpeningBinding(key: string): Promise<OpeningBinding | undefined> {
  const db = await openOpeningOutboxDatabase();
  const row = await requestResult<{ binding: OpeningBinding } | undefined>(
    db.transaction("openingBindings").objectStore("openingBindings").get(key),
  );
  return row?.binding;
}

export async function stageOpeningEntry(key: string, message: string, binding?: OpeningBinding) {
  const id = generateUUID();
  return update(key, (row) => (row ? undefined : { key, id, message, binding, state: "pending" }));
}

/** Claim one HTTPS attempt; reconnect owns any uncertain handoff to WS. */
export async function sendPendingOpeningEntryOverHttp(
  key: string,
  canUseCredential: (deviceId: string) => boolean,
  send: (row: OpeningEntry) => Promise<void>,
  onAcknowledged?: (row: OpeningEntry) => void,
  stage?: () => Promise<boolean>,
) {
  if (!navigator.locks) {
    return;
  }
  const acknowledged = await navigator.locks
    .request(`openclaw:opening-outbox:${key}`, { ifAvailable: true }, async (lock) => {
      if (!lock) {
        return;
      }
      if (stage && !(await stage())) {
        return;
      }
      let attempted: OpeningEntry | undefined;
      await update(key, (row) => {
        if (
          row?.state !== "pending" ||
          !row.binding?.http ||
          !canUseCredential(row.binding.http.deviceId)
        ) {
          return;
        }
        attempted = { ...row, state: "attempted" };
        return attempted;
      });
      if (!attempted) {
        return;
      }
      await send(attempted);
      await discardOpeningEntry(attempted);
      return attempted;
    })
    .catch(() => {
      // Wake the socket fallback after releasing the cross-tab send lock.
      changes.dispatchEvent(new Event(key));
      return undefined;
    });
  if (acknowledged) {
    onAcknowledged?.(acknowledged);
  }
}

export function discardOpeningEntry(row: OpeningEntry) {
  return update(row.key, (current) => (current?.id === row.id ? null : undefined));
}

export async function advanceOpeningEntry(
  row: OpeningEntry,
  readAuthority: () => OpeningAuthority | undefined,
  explicit = false,
): Promise<void> {
  const authority = readAuthority();
  if (!authority) {
    return;
  }
  const decision = openingOutboxDecision(row, authority, explicit);
  if (decision === "hold") {
    return;
  }
  const currentVersion = (current: OpeningEntry | undefined) =>
    current?.id === row.id && current.state === row.state;
  if (decision === "review") {
    await update(row.key, (current) =>
      currentVersion(current) ? { ...row, state: "review" } : undefined,
    );
    return;
  }
  // Cross-tab exclusion also covers explicit retries of an uncertain request.
  if (!navigator.locks) {
    return;
  }
  await navigator.locks.request(
    `openclaw:opening-outbox:${row.key}`,
    { ifAvailable: true },
    async (lock) => {
      if (!lock) {
        return;
      }
      const attempted: OpeningEntry = { ...row, binding: authority.binding, state: "attempted" };
      const claimed = await update(row.key, (current) => {
        const latest = readAuthority();
        return currentVersion(current) &&
          latest &&
          openingOutboxDecision(row, latest, explicit) === "send" &&
          sameOpeningBinding(authority.binding, latest.binding)
          ? attempted
          : undefined;
      });
      if (!claimed) {
        return;
      }
      const latest = readAuthority();
      if (!latest?.canDispatch || !sameOpeningBinding(attempted.binding, latest.binding)) {
        return;
      }
      if (latest.hello) {
        let sent = sentOnHello.get(latest.hello);
        if (!sent) {
          sent = new Set();
          sentOnHello.set(latest.hello, sent);
        }
        sent.add(row.id);
      }
      try {
        await latest.send(attempted);
      } catch (error) {
        if (error instanceof GatewayRequestError && !error.retryable) {
          await update(row.key, (current) =>
            current?.id === row.id && current.state === "attempted"
              ? { ...attempted, state: "terminal" }
              : undefined,
          );
        }
        throw error;
      }
      await discardOpeningEntry(attempted);
    },
  );
}
