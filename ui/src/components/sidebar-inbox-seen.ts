import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { ApplicationGateway } from "../app/gateway.ts";
import { invalidateUserPreferences, saveUserPreferences } from "../app/user-prefs-cache.ts";
import { loadUserPreferences } from "../app/user-prefs-request.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import { inboxEntryArrivedAt, type SidebarInboxEntry } from "./sidebar-attention-entries.ts";

export const INBOX_SEEN_PREFERENCE_KEY = "ui.inbox.seen";
const MAX_SEEN_IDS = 300;

export type InboxSeenRecord = { at: number; ids: readonly string[] };

export function inboxSeenId(parts: readonly string[]): string {
  let hash = 0x811c9dc5;
  for (const char of parts.join("\n")) {
    hash ^= char.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

export function inboxEntrySeenId(entry: SidebarInboxEntry): string {
  switch (entry.type) {
    case "approval":
      return inboxSeenId(["approval", entry.approval.id]);
    case "mention":
      return inboxSeenId(["mention", entry.mention.id]);
    case "attention":
      return inboxSeenId(["attention", entry.kind, entry.signature]);
    case "outbox":
      return inboxSeenId(["outbox", entry.id, entry.sessionKey]);
    case "update":
      return inboxSeenId(["update", entry.dismissal?.signature ?? ""]);
  }
  return entry satisfies never;
}

function readInboxSeenRecord(value: unknown): InboxSeenRecord | null {
  const record = asNullableRecord(value);
  if (!record || typeof record.at !== "number" || !Array.isArray(record.ids)) {
    return null;
  }
  return {
    at: record.at,
    ids: record.ids.filter((id): id is string => typeof id === "string"),
  };
}

export function newInboxEntryIds(
  entries: readonly SidebarInboxEntry[],
  record: InboxSeenRecord | null,
): ReadonlySet<string> {
  if (!record) {
    return new Set();
  }
  const seen = new Set(record.ids);
  const truncated = record.ids.length >= MAX_SEEN_IDS;
  const fresh = new Set<string>();
  for (const entry of entries) {
    const id = inboxEntrySeenId(entry);
    const arrivedAt = inboxEntryArrivedAt(entry);
    if (!seen.has(id) && !(truncated && arrivedAt !== undefined && arrivedAt <= record.at)) {
      fresh.add(id);
    }
  }
  return fresh;
}

export class SidebarInboxSeen {
  #record: InboxSeenRecord | null = null;
  #scope: { client: GatewayBrowserClient; profileId: string } | null = null;
  #generation = 0;
  readonly #stop: Array<() => void>;

  constructor(
    private readonly gateway: ApplicationGateway,
    private readonly onChange: () => void,
  ) {
    this.#stop = [
      gateway.subscribe(() => this.#synchronize()),
      gateway.subscribeEvents((event) => {
        const payload = asNullableRecord(event.payload);
        if (
          event.event === "users.prefs.changed" &&
          this.#scope &&
          Array.isArray(payload?.keys) &&
          payload.keys.includes(INBOX_SEEN_PREFERENCE_KEY)
        ) {
          invalidateUserPreferences(this.#scope.client);
          this.#generation += 1;
          void this.#load();
        }
      }),
    ];
    this.#synchronize();
  }

  get record(): InboxSeenRecord | null {
    return this.#record;
  }

  markSeen(entries: readonly SidebarInboxEntry[]): void {
    const ids = [...new Set(entries.map(inboxEntrySeenId))].slice(0, MAX_SEEN_IDS);
    const current = this.#record;
    if (
      current &&
      current.ids.length === ids.length &&
      ids.every((id, i) => current.ids[i] === id)
    ) {
      return;
    }
    const record = { at: Date.now(), ids };
    this.#record = record;
    this.#generation += 1;
    this.onChange();
    const scope = this.#scope;
    if (scope && canCallGatewayMethod(this.gateway.snapshot, "users.prefs.set", "operator.write")) {
      void saveUserPreferences(scope.client, {
        entries: { [INBOX_SEEN_PREFERENCE_KEY]: record },
      }).catch(() => undefined);
    }
  }

  dispose(): void {
    this.#generation += 1;
    for (const stop of this.#stop) {
      stop();
    }
  }

  #synchronize(): void {
    const snapshot = this.gateway.snapshot;
    const client = snapshot.phase === "connected" ? snapshot.client : null;
    const profileId = snapshot.selfUser?.id;
    if (client === this.#scope?.client && profileId === this.#scope?.profileId) {
      return;
    }
    this.#scope = client && profileId ? { client, profileId } : null;
    this.#record = null;
    this.#generation += 1;
    this.onChange();
    void this.#load();
  }

  async #load(): Promise<void> {
    const scope = this.#scope;
    const generation = this.#generation;
    if (
      !scope ||
      !canCallGatewayMethod(this.gateway.snapshot, "users.prefs.get", "operator.read")
    ) {
      return;
    }
    try {
      const result = await loadUserPreferences(scope.client, scope.profileId, {
        keys: [INBOX_SEEN_PREFERENCE_KEY],
      });
      if (generation !== this.#generation || scope !== this.#scope || result.status !== "ok") {
        return;
      }
      this.#record = readInboxSeenRecord(result.entries[INBOX_SEEN_PREFERENCE_KEY]);
      this.onChange();
    } catch {}
  }
}
