type Row = { body: string; messageId?: string; message_id?: string };
type Readers = Map<string, Set<WeakRef<Row>>>;
const owners = new WeakMap<object, Readers>();
const source = Symbol.for("openclaw.history.editSource");
const released = new FinalizationRegistry<{ readers: Readers; key: string; ref: WeakRef<Row> }>(
  ({ readers, key, ref }) => {
    const rows = readers.get(key);
    if (rows?.delete(ref) && !rows.size) {
      readers.delete(key);
    }
  },
);

export function channelHistoryEdits(owner: object, scope: string) {
  function track<T extends Row>(entry: T, senderId: string | undefined, parts?: readonly Row[]): T {
    if (parts?.length) {
      for (const part of parts) {
        track(part, senderId);
      }
      const read = () =>
        parts
          .map((part) => part.body)
          .filter(Boolean)
          .join("\n");
      Object.defineProperty(entry, "body", { get: read });
      Object.defineProperty(entry, source, { value: read });
      return entry;
    }
    const id = entry.messageId ?? entry.message_id;
    if (!id || !senderId || !scope) {
      return entry;
    }
    const readers = owners.get(owner) ?? new Map<string, Set<WeakRef<Row>>>();
    owners.set(owner, readers);
    const key = JSON.stringify([scope, id, senderId]);
    const rows = readers.get(key) ?? new Set<WeakRef<Row>>();
    readers.set(key, rows);
    const ref = new WeakRef(entry);
    rows.add(ref);
    released.register(entry, { readers, key, ref });
    Object.defineProperty(entry, source, { value: () => entry.body });
    return entry;
  }
  return {
    track,
    edit(messageId: string | undefined, senderId: string | undefined, body: string): boolean {
      const rows = owners.get(owner)?.get(JSON.stringify([scope, messageId, senderId]));
      let changed = false;
      for (const ref of rows ?? []) {
        const row = ref.deref();
        if (row) {
          row.body = body;
          changed = true;
        }
      }
      return changed;
    },
  };
}

export function historyBodyReader(entry: object): (() => string) | undefined {
  return Reflect.get(entry, source);
}

export function copyHistoryBinding<T extends Row>(from: object, to: T): T {
  const read = historyBodyReader(from);
  if (read) {
    to.body = read();
    Object.defineProperty(to, source, { value: read });
  }
  return to;
}
