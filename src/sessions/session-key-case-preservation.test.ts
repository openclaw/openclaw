import { expect, it } from "vitest";
import {
  resolveDeliveryProvenCanonicalSessionKey,
  resolveSessionStoreEntryCore,
} from "../config/sessions/store-entry.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { buildAgentPeerSessionKey } from "../routing/session-key.js";
import { deliveryContextFromSession } from "../utils/delivery-context.read.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import {
  normalizeSessionKeyPreservingOpaquePeerIds as normalize,
  parseRawSessionConversationRef as parse,
  requiresFoldedSessionKeyAliasProof,
} from "./session-key-utils.js";

const ROOM_MIXED_KEY = "agent:main:matrix:channel:!MixedRoomAbCdEf:example.org";
const ROOM_LOWER_KEY = ROOM_MIXED_KEY.toLowerCase();
const ROOM_MIXED_THREAD_KEY = `${ROOM_MIXED_KEY}:thread:$ThreadRootAbC`;
const ROOM_LOWER_THREAD_KEY = ROOM_MIXED_THREAD_KEY.toLowerCase();
const ROOM_LOWER_ROOM_PRESERVED_THREAD_KEY = `${ROOM_LOWER_KEY}:thread:$ThreadRootAbC`;
const entry = (to: string, updatedAt: number, threadId?: string): SessionEntry => ({
  sessionId: `session-${updatedAt}`,
  updatedAt,
  delivery: normalizeSessionDeliveryState({ context: { channel: "matrix", to, threadId } }),
});

// Regressions: #75670 (Matrix room IDs), #82853 (Signal groups), #87366 (aliases).
const ROOM_A = "!MixedRoomAbCdEf:example.org";
const EVENT = "$EvMixedCaseAbCdEfGhIjKlMnOpQrStUvWxYz0";

function resolveEntry(key: string, value: SessionEntry, sessionKey = ROOM_MIXED_KEY) {
  return resolveSessionStoreEntryCore({ store: { [key]: value }, sessionKey });
}

it("preserves empty segments inside opaque Matrix room ids", () => {
  expect(parse("agent:main:matrix:channel:!room:[2001:db8::1]")).toEqual({
    channel: "matrix",
    kind: "channel",
    rawId: "!room:[2001:db8::1]",
    prefix: "agent:main:matrix:channel",
  });
});

it.each([
  "agent::matrix:channel:room",
  "agent:voice:matrix::room",
  "agent:voice:matrix:channel::room",
])("rejects empty structural segments in %s", (sessionKey) => {
  expect(parse(sessionKey)).toBeNull();
});

it("keeps Matrix room id case in the channel session key", () => {
  expect(
    buildAgentPeerSessionKey({
      agentId: "main",
      channel: "matrix",
      peerKind: "channel",
      peerId: ROOM_A,
    }),
  ).toBe(ROOM_MIXED_KEY);
});

it.each([
  [
    `Agent:Main:Matrix:Channel:${ROOM_A}:Signal:Group: AbC :Thread:${EVENT}:Signal:Group: XyZ :End`,
    `agent:main:matrix:channel:${ROOM_A}:Signal:Group: AbC :thread:${EVENT}:Signal:Group: XyZ :End`,
  ],
  ["Mattermost:Channel:Town:Thread:$AbC", "mattermost:channel:town:thread:$abc"],
  ["Agent:QA:Slack:Work:Direct:U1:Thread:$AbC", "agent:qa:slack:work:direct:u1:thread:$abc"],
  [
    "Signal:Group: AbC123= :Signal:Group: XyZ987= :THREAD:Mixed",
    "signal:group:AbC123=:signal:group:XyZ987=:thread:mixed",
  ],
])("normalizes structure but preserves opaque segments: %s", (input, expected) => {
  expect(normalize(input)).toBe(expected);
});

it.each([
  ["Agent:Voice:Agent:", `:Thread:${EVENT}`],
  ["Agent:Voice:Agent:Voice:", ""],
])("preserves opaque tails after malformed wrapper %s", (prefix, suffix) => {
  const mixed = `${prefix}:Matrix:Channel:${ROOM_A}${suffix}`;
  const normalized = `${prefix.toLowerCase()}:matrix:channel:${ROOM_A}${suffix.replace(":Thread:", ":thread:")}`;
  expect(normalize(mixed)).toBe(normalized);
  expect(normalize(mixed)).not.toBe(normalize(mixed.toLowerCase()));
  expect(requiresFoldedSessionKeyAliasProof(normalized)).toBe(true);
  expect(parse(normalized)).toBeNull();
});
it("does NOT collapse a case-distinct sibling room (different real room, not an alias)", () => {
  const store: Record<string, SessionEntry> = {
    [ROOM_MIXED_KEY]: entry("room:!MixedRoomAbCdEf:example.org", 100),
    [ROOM_LOWER_KEY]: entry("room:!mixedroomabcdef:example.org", 999), // distinct + fresher
  };
  const r = resolveSessionStoreEntryCore({ store, sessionKey: ROOM_MIXED_KEY });
  expect(r).toMatchObject({ normalizedKey: ROOM_MIXED_KEY, legacyKeys: [] });
  expect(deliveryContextFromSession(r.existing)?.to).toBe("room:!MixedRoomAbCdEf:example.org");
});

it.each([
  ["case-distinct room", entry(`room:${ROOM_A.toLowerCase()}`, 999), ROOM_MIXED_KEY],
  ["missing delivery", { updatedAt: 50 } as unknown as SessionEntry, ROOM_MIXED_KEY],
  ["mismatched exact key", entry(`room:${ROOM_A}`, 50), ROOM_LOWER_KEY],
  ["case-distinct thread", entry(`room:${ROOM_A}`, 50, "$threadrootabc"), ROOM_MIXED_THREAD_KEY],
] as const)("rejects an unproven alias with %s", (_label, value, sessionKey) => {
  const key = sessionKey === ROOM_MIXED_THREAD_KEY ? ROOM_LOWER_THREAD_KEY : ROOM_LOWER_KEY;
  const resolved = resolveEntry(key, value, sessionKey);
  expect(resolved.legacyKeys).toEqual([]);
  expect(resolved.existing).toBeUndefined();
});

it.each([
  [ROOM_LOWER_KEY, ROOM_MIXED_KEY, undefined],
  [ROOM_LOWER_ROOM_PRESERVED_THREAD_KEY, ROOM_MIXED_THREAD_KEY, "$ThreadRootAbC"],
] as const)("collapses the delivery-proven alias %s", (key, sessionKey, threadId) => {
  const value = entry(`room:${ROOM_A}`, 50, threadId);
  const r = resolveEntry(key, value, sessionKey);
  expect(r.legacyKeys).toContain(key);
  expect(r.existing).toBe(value);
});

it.each(["agent:main:main", "agent:main:matrix:direct:@alice:example.org"])(
  "preserves Matrix event threads and proves folded aliases under %s",
  (base) => {
    const key = `${base}:thread:${EVENT}`;
    const folded = key.toLowerCase();
    const value = entry("room:!DmRoom:example.org", 50, EVENT);
    expect(normalize(key)).toBe(key);
    expect(requiresFoldedSessionKeyAliasProof(key)).toBe(true);
    expect(resolveDeliveryProvenCanonicalSessionKey(folded, value)).toBe(key);
    expect(resolveEntry(folded, value, key)).toMatchObject({
      normalizedKey: key,
      existing: value,
      legacyKeys: [folded],
    });
    const sibling = entry("room:!DmRoom:example.org", 100, EVENT.toLowerCase());
    expect(resolveEntry(folded, sibling, key).existing).toBeUndefined();
    expect(
      resolveEntry(folded, { sessionId: "unproven", updatedAt: 100 }, key).existing,
    ).toBeUndefined();
  },
);

it.each([
  "main",
  "work",
  "direct:@alice:example.org",
  "matrix:direct:alice",
  "matrix:work:direct:alice",
])("keeps Matrix event IDs distinct in %s without putting the room in the parent key", (scope) => {
  const base = `agent:qa:${scope}`;
  const mixed = `${base}:thread:${EVENT}`;
  const folded = mixed.toLowerCase();
  expect(normalize(`${base.toUpperCase()}:THREAD:${EVENT}`)).toBe(mixed);
  expect(
    resolveEntry(folded, entry(ROOM_A, 1, EVENT.toLowerCase()), mixed).existing,
  ).toBeUndefined();
  expect(
    resolveEntry(folded, { sessionId: "unproven", updatedAt: 3 }, mixed).existing,
  ).toBeUndefined();
  const proven = entry(ROOM_A, 2, EVENT);
  expect(resolveEntry(folded, proven, mixed)).toMatchObject({
    existing: proven,
    legacyKeys: [folded],
  });
});

it("keeps freshest legacy lowercase Signal group aliases", () => {
  const mixedGroupId = "VWATodkf2hc8zdOS76q9Tb0+5Bi522E03qLdaQ/9ypg=";
  const mixedKey = `agent:main:signal:group:${mixedGroupId}`;
  const lowerKey = mixedKey.toLowerCase();
  const staleCanonical: SessionEntry = { sessionId: "stale-signal-canonical", updatedAt: 100 };
  const freshLegacy: SessionEntry = { sessionId: "fresh-signal-legacy", updatedAt: 200 };
  const store: Record<string, SessionEntry> = {
    [mixedKey]: staleCanonical,
    [lowerKey]: freshLegacy,
  };

  const r = resolveSessionStoreEntryCore({ store, sessionKey: mixedKey });

  expect(r.legacyKeys).toContain(lowerKey);
  expect(r.existing).toBe(freshLegacy);
});
