import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { ApplicationGateway } from "../app/gateway.ts";
import { invalidateUserPreferences, saveUserPreferences } from "../app/user-prefs-cache.ts";
import { loadUserPreferences } from "../app/user-prefs-request.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import { isIncognitoInboxEntry, type SidebarInboxEntry } from "./sidebar-attention-entries.ts";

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
      return entry.action.kind === "gatewayHealth" ||
        entry.kind === "automationReset" ||
        (entry.kind === "modelAuthExpired" && entry.action.kind === "askCustodian")
        ? null
        : inboxSeenId(["attention", entry.kind, entry.signature]);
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
  #confirmed: string[] = [];
  #pending: string[] | null = null;
  #raw: unknown = null;
  readonly #memory = new Set<string>();
  #client: GatewayBrowserClient | null = null;
  #profileId: string | null = null;
  #scope: string | null = null;
  #available = false;
  #loaded = false;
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
    if (!this.#available || this.#record === undefined) {
      return;
    }
    if (this.#loaded) {
      this.#merge(entries, true);
      return;
    }
    void this.#load().then((loaded) => {
      if (loaded) {
        this.#merge(entries, true);
      }
    });
  }

  dispose(): void {
    this.#generation += 1;
    this.#client = null;
    for (const stop of this.#stop) {
      stop();
    }
  }

  #publish(): void {
    this.#record =
      this.#available && this.#loaded
        ? { ids: new Set([...(this.#pending ?? this.#confirmed), ...this.#memory]) }
        : null;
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
    const base = this.#pending ?? this.#confirmed;
    const next = [...new Set([...visible, ...base])].slice(0, MAX_SEEN_IDS);
    if (next.length !== base.length || next.some((id, i) => base[i] !== id)) {
      this.#pending = next;
      void this.#save(entries, next, retry);
    }
    this.#publish();
  }

  async #save(entries: readonly SidebarInboxEntry[], ids: string[], retry: boolean) {
    const client = this.#client;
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
    if (this.#pending !== ids || client !== this.#client) {
      return;
    }
    this.#pending = null;
    if (status === "ok") {
      this.#confirmed = ids;
      this.#raw = { ids };
    } else if (status === "conflict" && retry && (await this.#load())) {
      this.#merge(entries, false);
      return;
    }
    this.#publish();
  }

  #synchronize(): void {
    const snapshot = this.gateway.snapshot;
    const client = snapshot.phase === "connected" ? snapshot.client : null;
    if (!client) {
      this.#client = null;
      return;
    }
    const profileId = snapshot.selfUser?.id ?? null;
    const scope = profileId && JSON.stringify([this.gateway.connection.gatewayUrl, profileId]);
    if (client === this.#client && scope === this.#scope) {
      return;
    }
    this.#pending = null;
    if (scope !== this.#scope) {
      this.#confirmed = [];
      this.#raw = null;
      this.#memory.clear();
      this.#loaded = false;
      this.#record = undefined;
    }
    this.#client = client;
    this.#scope = scope;
    this.#profileId = profileId;
    this.#available =
      profileId !== null &&
      canCallGatewayMethod(snapshot, "users.prefs.get", "operator.read") &&
      canCallGatewayMethod(snapshot, "users.prefs.set", "operator.read");
    void this.#load();
  }

  async #load(): Promise<boolean> {
    const client = this.#client;
    const profileId = this.#profileId;
    const generation = ++this.#generation;
    if (!client || !profileId || !this.#available) {
      this.#publish();
      return false;
    }
    let raw: unknown;
    try {
      const result = await loadUserPreferences(client, profileId, {
        keys: [INBOX_SEEN_PREFERENCE_KEY],
      });
      if (result.status === "ok") {
        raw = result.entries[INBOX_SEEN_PREFERENCE_KEY] ?? null;
      } else {
        this.#available = false;
      }
    } catch {}
    if (generation !== this.#generation) {
      return false;
    }
    if (raw !== undefined) {
      this.#raw = raw;
      this.#confirmed = readStoredIds(raw);
      this.#loaded = true;
    }
    this.#publish();
    return raw !== undefined;
  }
}
