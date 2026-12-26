import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { ApplicationGateway } from "../app/gateway.ts";
import { invalidateUserPreferences, saveUserPreferences } from "../app/user-prefs-cache.ts";
import { loadUserPreferences } from "../app/user-prefs-request.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import type { SidebarInboxEntry } from "./sidebar-attention-entries.ts";
import { isIncognitoInboxEntry } from "./sidebar-snapshot-model.ts";

const INBOX_SEEN_PREFERENCE_KEY = "ui.inbox.seen";
const MAX_SEEN_IDS = 300;

export type InboxSeenRecord = { readonly ids: ReadonlySet<string> };

function inboxSeenId(parts: readonly string[]): string {
  let hash = 0x811c9dc5;
  for (const char of parts.join("\n")) {
    hash ^= char.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

function inboxEntrySeenId(entry: SidebarInboxEntry): string | null {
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
      return null;
  }
  return entry satisfies never;
}

function readStoredIds(value: unknown): string[] {
  const ids = asNullableRecord(value)?.ids;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

export function isNewInboxEntry(
  entry: SidebarInboxEntry,
  record: InboxSeenRecord | null | undefined,
): boolean {
  if (record === undefined) {
    return false;
  }
  const id = inboxEntrySeenId(entry);
  return id === null || !record?.ids.has(id);
}

export class SidebarInboxSeen {
  #record: InboxSeenRecord | null | undefined = undefined;
  #stored: string[] = [];
  #raw: unknown = null;
  readonly #memory = new Set<string>();
  #client: GatewayBrowserClient | null = null;
  #profileId: string | null = null;
  #available = false;
  #generation = 0;
  readonly #stop: Array<() => void>;

  constructor(
    private readonly gateway: ApplicationGateway,
    private readonly onChange: () => void,
  ) {
    this.#stop = [
      gateway.subscribe(() => this.#synchronize()),
      gateway.subscribeEvents((event) => {
        const keys = asNullableRecord(event.payload)?.keys;
        if (
          event.event === "users.prefs.changed" &&
          this.#client &&
          Array.isArray(keys) &&
          keys.includes(INBOX_SEEN_PREFERENCE_KEY)
        ) {
          invalidateUserPreferences(this.#client);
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
    if (this.#available && this.#record) {
      this.#merge(entries, true);
    }
  }

  dispose(): void {
    this.#generation += 1;
    this.#client = null;
    for (const stop of this.#stop) {
      stop();
    }
  }

  #publish(): void {
    this.#record = this.#available ? { ids: new Set([...this.#stored, ...this.#memory]) } : null;
    this.onChange();
  }

  #merge(entries: readonly SidebarInboxEntry[], retry: boolean): void {
    const visible: string[] = [];
    for (const entry of entries) {
      const id = inboxEntrySeenId(entry);
      if (id !== null && isIncognitoInboxEntry(entry)) {
        this.#memory.add(id);
      } else if (id !== null) {
        visible.push(id);
      }
    }
    const previous = this.#stored;
    const next = [...new Set([...visible, ...previous])].slice(0, MAX_SEEN_IDS);
    const changed = next.length !== previous.length || next.some((id, i) => previous[i] !== id);
    this.#stored = changed ? next : previous;
    this.#publish();
    if (changed) {
      void this.#save(entries, previous, retry);
    }
  }

  async #save(
    entries: readonly SidebarInboxEntry[],
    previous: string[],
    retry: boolean,
  ): Promise<void> {
    const client = this.#client;
    const ids = this.#stored;
    let status = "failed";
    try {
      if (client) {
        status = (
          await saveUserPreferences(client, {
            entries: { [INBOX_SEEN_PREFERENCE_KEY]: { ids } },
            expectedEntries: { [INBOX_SEEN_PREFERENCE_KEY]: this.#raw },
          })
        ).status;
      }
    } catch {}
    if (this.#stored !== ids || client !== this.#client) {
      return;
    }
    if (status === "ok") {
      this.#raw = { ids };
    } else if (status === "conflict" && retry) {
      await this.#load();
      if (this.#record) {
        this.#merge(entries, false);
      }
    } else {
      this.#stored = previous;
      this.#publish();
    }
  }

  #synchronize(): void {
    const snapshot = this.gateway.snapshot;
    const client = snapshot.phase === "connected" ? snapshot.client : null;
    if (!client) {
      this.#client = null;
      return;
    }
    const profileId = snapshot.selfUser?.id ?? null;
    if (client === this.#client && profileId === this.#profileId) {
      return;
    }
    if (profileId !== this.#profileId) {
      this.#stored = [];
      this.#raw = null;
      this.#memory.clear();
      this.#record = undefined;
    }
    this.#client = client;
    this.#profileId = profileId;
    this.#available =
      profileId !== null &&
      canCallGatewayMethod(snapshot, "users.prefs.get", "operator.read") &&
      canCallGatewayMethod(snapshot, "users.prefs.set", "operator.read");
    void this.#load();
  }

  async #load(): Promise<void> {
    const client = this.#client;
    const profileId = this.#profileId;
    const generation = ++this.#generation;
    if (!client || !profileId || !this.#available) {
      this.#publish();
      return;
    }
    let raw: unknown;
    try {
      const result = await loadUserPreferences(client, profileId, {
        keys: [INBOX_SEEN_PREFERENCE_KEY],
      });
      if (result.status === "ok") {
        raw = result.entries[INBOX_SEEN_PREFERENCE_KEY] ?? null;
      } else if (result.status === "no_durable_identity") {
        this.#available = false;
      }
    } catch {}
    if (generation !== this.#generation) {
      return;
    }
    if (raw !== undefined) {
      this.#raw = raw;
      this.#stored = readStoredIds(raw);
      this.#publish();
    } else if (!this.#available) {
      this.#publish();
    } else if (this.#record === undefined) {
      this.#record = null;
      this.onChange();
    }
  }
}
