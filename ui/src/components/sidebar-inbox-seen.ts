import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { ApplicationGateway } from "../app/gateway.ts";
import { invalidateUserPreferences, saveUserPreferences } from "../app/user-prefs-cache.ts";
import { loadUserPreferences } from "../app/user-prefs-request.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import { inboxEntryArrivedAt, type SidebarInboxEntry } from "./sidebar-attention-entries.ts";

const INBOX_SEEN_PREFERENCE_KEY = "ui.inbox.seen";
const MAX_SEEN_IDS = 300;

export type InboxSeenRecord = { at: number; ids: readonly string[] };

function inboxSeenId(parts: readonly string[]): string {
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
  const seen = new Set(record?.ids);
  const truncated = (record?.ids.length ?? 0) >= MAX_SEEN_IDS;
  const fresh = new Set<string>();
  for (const entry of entries) {
    const id = inboxEntrySeenId(entry);
    const arrivedAt = inboxEntryArrivedAt(entry);
    if (
      !seen.has(id) &&
      !(record && truncated && arrivedAt !== undefined && arrivedAt <= record.at)
    ) {
      fresh.add(id);
    }
  }
  return fresh;
}

export function newInboxEntries(
  entries: readonly SidebarInboxEntry[],
  record: InboxSeenRecord | null,
): SidebarInboxEntry[] {
  const fresh = newInboxEntryIds(entries, record);
  return entries.filter((entry) => fresh.has(inboxEntrySeenId(entry)));
}

export class SidebarInboxSeen {
  #record: InboxSeenRecord | null | undefined = null;
  #client: GatewayBrowserClient | null = null;
  #profileId: string | null = null;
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
          this.#client &&
          payload?.profileId === this.#profileId &&
          Array.isArray(payload.keys) &&
          payload.keys.includes(INBOX_SEEN_PREFERENCE_KEY)
        ) {
          invalidateUserPreferences(this.#client);
          this.#generation += 1;
          void this.#load();
        }
      }),
    ];
    this.#synchronize();
  }

  get record(): InboxSeenRecord | null | undefined {
    return this.#record;
  }

  markSeen(entries: readonly SidebarInboxEntry[]): void {
    const ids = [...new Set(entries.map(inboxEntrySeenId))].slice(0, MAX_SEEN_IDS);
    const current = this.#record;
    if (current?.ids.length === ids.length && ids.every((id, i) => current.ids[i] === id)) {
      return;
    }
    const record = { at: Date.now(), ids };
    this.#record = record;
    this.#generation += 1;
    this.onChange();
    if (
      this.#client &&
      this.#profileId &&
      canCallGatewayMethod(this.gateway.snapshot, "users.prefs.set", "operator.write")
    ) {
      void saveUserPreferences(this.#client, {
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
    const profileId = (client && snapshot.selfUser?.id) || null;
    if (client === this.#client && profileId === this.#profileId) {
      return;
    }
    this.#client = client;
    this.#profileId = profileId;
    this.#record = profileId ? undefined : null;
    this.#generation += 1;
    this.onChange();
    void this.#load();
  }

  async #load(): Promise<void> {
    const client = this.#client;
    const profileId = this.#profileId;
    const generation = this.#generation;
    if (!client || !profileId) {
      return;
    }
    let record: InboxSeenRecord | null = null;
    if (canCallGatewayMethod(this.gateway.snapshot, "users.prefs.get", "operator.read")) {
      try {
        const result = await loadUserPreferences(client, profileId, {
          keys: [INBOX_SEEN_PREFERENCE_KEY],
        });
        if (result.status === "ok") {
          record = readInboxSeenRecord(result.entries[INBOX_SEEN_PREFERENCE_KEY]);
        }
      } catch {}
    }
    if (generation === this.#generation) {
      this.#record = record;
      this.onChange();
    }
  }
}
