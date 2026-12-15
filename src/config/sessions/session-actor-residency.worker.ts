import { serialize } from "node:v8";
import { projectSessionActorContextMetadata } from "./session-actor-context-metadata.js";
import type { SessionActorStoredState } from "./session-actor-hydration.types.js";
import { retainSessionActorTranscriptWindow } from "./session-actor-transcript-window.worker.js";

const MAX_RESIDENT_SESSIONS = 128;
const MAX_RESIDENT_BYTES = 8 * 1024 * 1024;

export function createSessionActorResidency() {
  const residents = new Map<
    string,
    { state: SessionActorStoredState; bytes: number | undefined }
  >();
  let residentBytes = 0;
  let oversizedKey: string | undefined;
  const drop = (key: string) => {
    residentBytes -= residents.get(key)?.bytes ?? 0;
    residents.delete(key);
    if (oversizedKey === key) {
      oversizedKey = undefined;
    }
  };
  const measure = (key: string, state: SessionActorStoredState) => {
    const bytes = serialize(state).byteLength;
    if (bytes <= MAX_RESIDENT_BYTES) {
      return bytes;
    }
    if (oversizedKey !== undefined) {
      drop(oversizedKey);
    }
    oversizedKey = key;
    return 0;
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
      const key = state.hot.target.sessionKey;
      const oversized = oversizedKey === key;
      drop(key);
      retainSessionActorTranscriptWindow(state);
      state.transcript.contextMetadata = projectSessionActorContextMetadata(state);
      state.transcript.payloads = new Map();
      if (residents.size === 1) {
        for (const [residentKey, resident] of residents) {
          if (resident.bytes === undefined) {
            resident.bytes = measure(residentKey, resident.state);
            residentBytes += resident.bytes;
          }
        }
      }
      const bytes = oversized ? 0 : residents.size === 0 ? undefined : measure(key, state);
      if (oversized) {
        oversizedKey = key;
      }
      residents.set(key, { state, bytes });
      residentBytes += bytes ?? 0;
      for (const oldest of residents.keys()) {
        if (
          residents.size <= MAX_RESIDENT_SESSIONS &&
          (residents.size <= 1 || residentBytes <= MAX_RESIDENT_BYTES)
        ) {
          break;
        }
        if (oldest !== oversizedKey || residents.size > MAX_RESIDENT_SESSIONS) {
          drop(oldest);
        }
      }
    },
    clear() {
      residents.clear();
      residentBytes = 0;
      oversizedKey = undefined;
    },
  };
}
