import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AuthProfileCredential, AuthProfileSecretsStore } from "./types.js";

export type AuthProfileAuthorizationLifetimes = Record<string, string>;
type AuthorizationWriteIntent =
  | { kind: "replace" }
  | { kind: "refresh"; previous: AuthProfileCredential | undefined; enroll?: boolean }
  | { kind: "display-name"; previous: AuthProfileCredential };
type WriteIntent = AuthorizationWriteIntent & { used: boolean };
export type AuthProfileAuthorizationWriteIntents = Array<{
  profileId: string;
  inherited: boolean;
  intent: AuthorizationWriteIntent;
}>;
const intents = new WeakMap<object, WriteIntent>();
const prepared = new WeakMap<object, unknown>();
const inheritedContinuations = new WeakMap<object, Map<string, WriteIntent>>();

export function continueAuthProfileAuthorizationInheritance(
  profiles: Record<string, AuthProfileCredential>,
  profileId: string,
  previous: AuthProfileCredential,
): void {
  let entries = inheritedContinuations.get(profiles);
  if (!entries) {
    entries = new Map();
    inheritedContinuations.set(profiles, entries);
  }
  entries.set(profileId, { kind: "refresh", previous: structuredClone(previous), used: false });
}
export function copyAuthProfileAuthorizationInheritance(source: object, target: object): void {
  const entries = inheritedContinuations.get(source);
  if (entries) {
    inheritedContinuations.set(target, entries);
  }
}

export function continueAuthProfileAuthorization<T extends AuthProfileCredential>(
  previous: AuthProfileCredential | undefined,
  next: T,
  options?: { enroll: boolean },
): T {
  intents.set(next, {
    kind: "refresh",
    previous: structuredClone(previous),
    used: false,
    ...options,
  });
  return next;
}

export function continuesAuthProfileAuthorization(
  previous: unknown,
  next: AuthProfileCredential,
): boolean {
  const intent = intents.get(next);
  return intent?.kind === "refresh" && !intent.used && isDeepStrictEqual(intent.previous, previous);
}

export function continueAuthProfileAuthorizationForDisplayName<T extends AuthProfileCredential>(
  previous: AuthProfileCredential,
  next: T,
): T {
  intents.set(next, { kind: "display-name", previous: structuredClone(previous), used: false });
  return next;
}

function withoutDisplayName(credential: Record<string, unknown>): Record<string, unknown> {
  const { displayName: _displayName, ...grant } = credential;
  return grant;
}

export function replaceAuthProfileAuthorization<T extends AuthProfileCredential>(next: T): T {
  intents.set(next, { kind: "replace", used: false });
  return next;
}

export function copyAuthProfileAuthorizationIntent(source: object, target: object): void {
  const intent = intents.get(source);
  if (intent) {
    intents.set(target, intent);
  }
}

export function takeAuthProfileAuthorizationWriteIntents(
  profiles: Record<string, AuthProfileCredential>,
): AuthProfileAuthorizationWriteIntents {
  const captured: AuthProfileAuthorizationWriteIntents = [];
  const take = (profileId: string, inherited: boolean, intent: WriteIntent | undefined) => {
    if (intent && !intent.used) {
      const { used: _used, ...value } = intent;
      captured.push({ profileId, inherited, intent: value });
      intent.used = true;
    }
  };
  for (const [profileId, credential] of Object.entries(profiles)) {
    take(profileId, false, intents.get(credential));
  }
  for (const [profileId, intent] of inheritedContinuations.get(profiles) ?? []) {
    take(profileId, true, intent);
  }
  return captured;
}

export function restoreAuthProfileAuthorizationWriteIntents(
  profiles: Record<string, AuthProfileCredential>,
  captured: AuthProfileAuthorizationWriteIntents,
): void {
  for (const { profileId, inherited, intent } of captured) {
    if (inherited && intent.kind === "refresh" && intent.previous) {
      continueAuthProfileAuthorizationInheritance(profiles, profileId, intent.previous);
    } else if (!inherited && Object.hasOwn(profiles, profileId)) {
      intents.set(profiles[profileId]!, { ...intent, used: false });
    }
  }
}

export function readAuthProfileAuthorizationLifetimes(
  raw: unknown,
): AuthProfileAuthorizationLifetimes {
  if (!isRecord(raw) || raw.authorizationLifetimes === undefined) {
    return {};
  }
  if (!isRecord(raw.authorizationLifetimes)) {
    throw new Error("Invalid auth profile authorization metadata");
  }
  const entries: Array<[string, string]> = [];
  for (const [profileId, value] of Object.entries(raw.authorizationLifetimes)) {
    if (typeof value !== "string" || !/^[a-f0-9-]{36}$/.test(value)) {
      throw new Error("Invalid auth profile authorization metadata");
    }
    entries.push([profileId, value]);
  }
  return Object.fromEntries(entries);
}

export function readAuthProfileAuthorizationLifetime(
  raw: unknown,
  profileId: string,
): string | undefined {
  const lifetimes = readAuthProfileAuthorizationLifetimes(raw);
  return Object.hasOwn(lifetimes, profileId) ? lifetimes[profileId] : undefined;
}

export function prepareAuthProfileAuthorizationWrite(
  existing: unknown,
  incoming: AuthProfileSecretsStore,
): AuthProfileSecretsStore;
export function prepareAuthProfileAuthorizationWrite(existing: unknown, incoming: unknown): unknown;
export function prepareAuthProfileAuthorizationWrite(
  existing: unknown,
  incoming: unknown,
): unknown {
  const lifetimes = new Map(Object.entries(readAuthProfileAuthorizationLifetimes(existing)));
  if (!isRecord(incoming) || !isRecord(incoming.profiles)) {
    if (lifetimes.size) {
      throw new Error("Invalid auth profile credential payload");
    }
    return incoming;
  }
  if (prepared.has(incoming) && isDeepStrictEqual(prepared.get(incoming), existing)) {
    return incoming;
  }
  const previousProfiles =
    isRecord(existing) && isRecord(existing.profiles) ? existing.profiles : {};
  for (const profileId of new Set([...lifetimes.keys(), ...Object.keys(incoming.profiles)])) {
    const previous = previousProfiles[profileId];
    const next = incoming.profiles[profileId];
    const intent = isRecord(next)
      ? intents.get(next)
      : inheritedContinuations.get(incoming.profiles)?.get(profileId);
    const continuing =
      intent &&
      !intent.used &&
      intent.kind !== "replace" &&
      isDeepStrictEqual(intent.previous, previous) &&
      (intent.kind === "refresh" ||
        (isRecord(previous) &&
          isRecord(next) &&
          isDeepStrictEqual(withoutDisplayName(previous), withoutDisplayName(next))));
    if (!lifetimes.has(profileId)) {
      if (continuing && intent.kind === "refresh" && intent.enroll && previous) {
        lifetimes.set(profileId, randomUUID());
      }
    } else if (
      (intent && !intent.used && intent.kind === "replace") ||
      (!isDeepStrictEqual(previous, next) && !continuing)
    ) {
      lifetimes.set(profileId, randomUUID());
    }
    if (intent) {
      intent.used = true;
    }
  }
  if (!lifetimes.size) {
    const { authorizationLifetimes: _untrusted, ...payload } = incoming;
    return payload;
  }
  const payload = { ...incoming, authorizationLifetimes: Object.fromEntries(lifetimes) };
  prepared.set(payload, existing);
  return payload;
}

export function enrollAuthProfileAuthorization(raw: unknown, profileId: string): unknown {
  if (!isRecord(raw) || !isRecord(raw.profiles)) {
    throw new Error("Invalid auth profile credential payload");
  }
  const lifetimes = readAuthProfileAuthorizationLifetimes(raw);
  if (Object.hasOwn(lifetimes, profileId)) {
    return raw;
  }
  return { ...raw, authorizationLifetimes: { ...lifetimes, [profileId]: randomUUID() } };
}
