import type { PresenceEntry } from "./schema/snapshot.js";

export type PresenceReset = {
  reset: true;
  version: number;
  presence: PresenceEntry[];
  keys: string[];
};

export type PresenceDelta = {
  base: number;
  version: number;
  upsert: Array<
    | { key: string; presence: PresenceEntry }
    | { key: string; set: Partial<PresenceEntry>; unset: string[] }
  >;
  remove: string[];
  order: string[];
};

export type PresenceUpdate = PresenceReset | PresenceDelta;
