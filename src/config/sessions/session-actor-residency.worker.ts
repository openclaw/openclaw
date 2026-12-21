import { projectSessionActorContextMetadata } from "./session-actor-context-metadata.js";
import type { SessionActorStoredState } from "./session-actor-hydration.types.js";
import {
  estimateSessionActorStoredStateBytes,
  resolveSessionActorResidencyBudgetBytes,
} from "./session-actor-residency-bytes.js";
import { retainSessionActorTranscriptWindow } from "./session-actor-transcript-window.worker.js";

const MAX_RESIDENT_SESSIONS = 128;

export type SessionActorResidencyOptions = {
  maxResidentSessions?: number;
  maxResidentBytes?: number;
};

export function createSessionActorResidency(options: SessionActorResidencyOptions = {}) {
  const maxResidentSessions = options.maxResidentSessions ?? MAX_RESIDENT_SESSIONS;
  const maxResidentBytes = options.maxResidentBytes ?? resolveSessionActorResidencyBudgetBytes();
  const residents = new Map<
    string,
    { state: SessionActorStoredState; bytes: number | undefined }
  >();
  let residentBytes = 0;
  let oversizedKey: string | undefined;
  let measuring: NodeJS.Immediate | undefined;
  const drop = (key: string) => {
    residentBytes -= residents.get(key)?.bytes ?? 0;
    residents.delete(key);
    if (oversizedKey === key) {
      oversizedKey = undefined;
    }
  };
  const measure = (key: string, state: SessionActorStoredState) => {
    const bytes = estimateSessionActorStoredStateBytes(state);
    if (bytes <= maxResidentBytes) {
      return bytes;
    }
    if (oversizedKey !== undefined) {
      drop(oversizedKey);
    }
    oversizedKey = key;
    return 0;
  };
  const evict = () => {
    for (const oldest of residents.keys()) {
      if (
        residents.size <= maxResidentSessions &&
        (residents.size <= 1 || residentBytes <= maxResidentBytes)
      ) {
        break;
      }
      if (oldest !== oversizedKey || residents.size > maxResidentSessions) {
        drop(oldest);
      }
    }
  };
  const measurePending = () => {
    if (measuring) {
      clearImmediate(measuring);
      measuring = undefined;
    }
    if (residents.size <= 1) {
      return;
    }
    for (const [key, resident] of residents) {
      if (resident.bytes === undefined) {
        resident.bytes = measure(key, resident.state);
        residentBytes += resident.bytes;
      }
    }
    evict();
  };
  const install = (state: SessionActorStoredState) => {
    const key = state.hot.target.sessionKey;
    const oversized = oversizedKey === key;
    drop(key);
    retainSessionActorTranscriptWindow(state);
    state.transcript.contextMetadata = projectSessionActorContextMetadata(state);
    state.transcript.payloads = new Map();
    if (oversized) {
      oversizedKey = key;
    }
    residents.set(key, { state, bytes: oversized ? 0 : undefined });
    evict();
  };
  return {
    get: (key: string) => residents.get(key)?.state,
    touch(key: string) {
      const held = residents.get(key)!;
      residents.delete(key);
      residents.set(key, held);
    },
    drop,
    remember(state: SessionActorStoredState) {
      install(state);
      measurePending();
    },
    rememberCommitted(state: SessionActorStoredState) {
      install(state);
      if (residents.size > 1) {
        measuring ??= setImmediate(measurePending);
      }
    },
    clear() {
      if (measuring) {
        clearImmediate(measuring);
        measuring = undefined;
      }
      residents.clear();
      residentBytes = 0;
      oversizedKey = undefined;
    },
  };
}
