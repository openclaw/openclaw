import { randomUUID } from "node:crypto";
import { once } from "node:events";
import path from "node:path";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { PresenceQueryResult } from "../../packages/gateway-protocol/src/schema/presence.js";
import { PresenceEntrySchema } from "../../packages/gateway-protocol/src/schema/snapshot.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { makeUserMessage } from "../../test/helpers/user-message.js";
import { writeConfigFile } from "../config/config.js";
import {
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import type { GatewayAuthConfig, GatewayOperatorRolesConfig } from "../config/types.gateway.js";
import { listSystemPresence, type SystemPresence } from "../infra/system-presence.js";
import { setDisplayName, setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import {
  connectReq,
  CONTROL_UI_CLIENT,
  installGatewayTestHooks,
  NODE_CLIENT,
  onceMessage,
  openWs,
  rpcReq,
  testState,
  waitForWsClose,
  withGatewayServer,
} from "./server.auth.test-helpers.js";
import type { SessionsListResult } from "./session-utils.types.js";

installGatewayTestHooks({ scope: "suite" });

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const BROWSER_ORIGIN = "https://control.example.com";
const TRUSTED_PROXY_HEADERS = {
  origin: BROWSER_ORIGIN,
  "x-forwarded-for": "203.0.113.50",
  "x-forwarded-proto": "https",
  "x-forwarded-user": "admin@example.com",
};

async function configureGatewayAuth(
  auth: GatewayAuthConfig,
  roles: GatewayOperatorRolesConfig,
): Promise<void> {
  testState.gatewayAuth = auth;
  testState.gatewayControlUi = { allowedOrigins: [BROWSER_ORIGIN] };
  await writeConfigFile({
    gateway: {
      auth,
      trustedProxies: ["127.0.0.1"],
      roles,
      controlUi: { allowedOrigins: [BROWSER_ORIGIN] },
    },
  });
}

function responseScopes(response: Awaited<ReturnType<typeof connectReq>>): string[] | undefined {
  return (response.payload as { auth?: { scopes?: string[] } } | undefined)?.auth?.scopes;
}

const GUEST_PRESENCE_FIELDS = new Set([
  "ts",
  "text",
  "reason",
  "lastActivityAt",
  "user",
  "watchedSessions",
]);

function personOnlyViolations(row: Partial<SystemPresence>): string[] {
  return [
    ...Object.keys(row).filter((field) => !GUEST_PRESENCE_FIELDS.has(field)),
    ...(row.user?.email ? ["user.email"] : []),
  ];
}

function guestPresenceView(row: Omit<SystemPresence, "watchedSessions">) {
  const { email: _email, ...user } = row.user!;
  return { ts: row.ts, text: "", lastActivityAt: row.lastActivityAt, user };
}

describe("gateway presence audience", () => {
  test("shares people only with readers and filters their session references across hello, RPC, and activity events", async ({
    onTestFailed,
  }) => {
    await configureGatewayAuth(
      {
        mode: "trusted-proxy",
        identityScopes: {
          "admin@example.com": ["operator.admin"],
          "watcher@example.com": ["operator.admin"],
        },
        trustedProxy: {
          userHeader: "x-forwarded-user",
          requiredHeaders: ["x-forwarded-proto"],
          allowLoopback: true,
        },
      },
      {
        default: "reader",
        definitions: {
          reader: { sessions: { others: "view" }, agents: "*", scopes: ["operator.read"] },
          writer: { sessions: { others: "write" }, agents: "*", scopes: ["operator.write"] },
          restricted: { sessions: { others: "none" }, agents: "*", scopes: ["operator.read"] },
          maintainer: { sessions: { others: "write" }, agents: "*", scopes: ["operator.admin"] },
          pairing: { sessions: { others: "none" }, agents: [], scopes: ["operator.pairing"] },
          guest: { sessions: { others: "view" }, agents: "*", scopes: ["operator.sessions.write"] },
          visitor: {
            sessions: { others: "view" },
            agents: "*",
            scopes: ["operator.sessions.write"],
          },
        },
      },
    );
    const creator = ensureProfileForEmail("creator@example.com");
    const restricted = ensureProfileForEmail("restricted@example.com");
    setUserProfileRole(restricted.id, "restricted");
    setUserProfileRole(ensureProfileForEmail("admin@example.com").id, "maintainer");
    const watcherProfile = ensureProfileForEmail("watcher@example.com");
    setUserProfileRole(watcherProfile.id, "maintainer");
    setDisplayName(watcherProfile.id, "Presence Watcher");
    setUserProfileRole(ensureProfileForEmail("writer@example.com").id, "writer");
    setUserProfileRole(ensureProfileForEmail("pairing@example.com").id, "pairing");
    const guestProfile = ensureProfileForEmail("guest@example.com");
    setUserProfileRole(guestProfile.id, "writer");
    setUserProfileRole(ensureProfileForEmail("visitor@example.com").id, "visitor");
    const sharedKey = "agent:main:presence-shared";
    const guestKey = "agent:main:presence-guest";
    const sharedSessionId = randomUUID();
    const draftKey = "agent:main:presence-draft";
    const draftSessionId = randomUUID();
    const incognitoKey = "agent:main:dashboard:incognito-presence";
    const restrictedKey = "agent:main:presence-restricted-draft";
    const missingKey = "agent:main:presence-missing";
    const watchedKeys = [sharedKey, draftKey, incognitoKey, restrictedKey, missingKey].toSorted();
    const watcherInstanceId = `presence-watcher-${randomUUID()}`;
    const identityDir = tempDirs.make("openclaw-presence-identities-");

    await withGatewayServer(async ({ port }) => {
      for (const [sessionKey, profileId, visibility, incognito] of [
        [sharedKey, creator.id, "shared", false],
        [guestKey, guestProfile.id, "shared", false],
        [draftKey, creator.id, "draft", false],
        [incognitoKey, creator.id, "shared", true],
        [restrictedKey, restricted.id, "draft", false],
      ] as const) {
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey },
          {
            sessionId:
              sessionKey === sharedKey
                ? sharedSessionId
                : sessionKey === draftKey
                  ? draftSessionId
                  : randomUUID(),
            updatedAt: Date.now(),
            createdVia: "operator",
            createdActor: { type: "human", source: "profile", id: profileId },
            visibility,
            ...(incognito ? { incognito: true } : {}),
          },
        );
      }
      await persistSessionTranscriptTurn(
        { agentId: "main", sessionId: draftSessionId, sessionKey: draftKey },
        {
          updateMode: "none",
          messages: [
            {
              message: makeUserMessage("foreign draft transcript", 1),
              now: Date.parse("2026-09-04T08:00:00.000Z"),
            },
          ],
        },
      );
      const sockets: Awaited<ReturnType<typeof openWs>>[] = [];
      const observePresence = (ws: Awaited<ReturnType<typeof openWs>>) => {
        const events: SystemPresence[][] = [];
        ws.on("message", (data) => {
          const frame = JSON.parse(rawDataToString(data)) as {
            type: string;
            event?: string;
            payload: { presence: SystemPresence[] };
          };
          if (frame.type === "event" && frame.event === "presence") {
            events.push(frame.payload.presence);
          }
        });
        return events;
      };
      const openRecipient = async (
        name: string,
        scopes: string[],
        role: "operator" | "node" = "operator",
      ) => {
        const ws = await openWs(port, {
          ...TRUSTED_PROXY_HEADERS,
          "x-forwarded-user": `${name}@example.com`,
        });
        sockets.push(ws);
        const events = observePresence(ws);
        const client = {
          ...(role === "node" ? NODE_CLIENT : CONTROL_UI_CLIENT),
          instanceId: name === "watcher" ? watcherInstanceId : `presence-${name}`,
          timeZone: "Europe/Vienna",
        };
        const connected = await connectReq(ws, {
          skipDefaultAuth: true,
          prePairDevice: true,
          scopes,
          role,
          client,
          deviceIdentityPath: path.join(
            identityDir,
            `${name}-${sockets.length}`,
            "client",
            "credentials.sqlite",
          ),
          browserOrigin: BROWSER_ORIGIN,
        });
        expect(connected.ok, `${name} connect: ${JSON.stringify(connected.error)}`).toBe(true);
        expect(responseScopes(connected), `${name} effective scopes`).toEqual(scopes);
        return {
          ws,
          events,
          hello: connected.payload as { snapshot: { presence: SystemPresence[] } },
        };
      };
      try {
        let guest = await openRecipient("guest", ["operator.sessions.write"]);
        const activity = {
          source: "activity",
          includePeople: true,
          includeOwnerSessionCounts: true,
        };
        const personActivity = { ...activity, involvingProfileId: creator.id };
        expect(await rpcReq(guest.ws, "sessions.list", personActivity)).toMatchObject({
          ok: true,
          payload: { sessions: [{ key: sharedKey }] },
        });
        expect(await rpcReq(guest.ws, "sessions.list", activity)).toMatchObject({
          ok: true,
          payload: {
            people: expect.arrayContaining([
              expect.objectContaining({ identity: { type: "profile", id: creator.id } }),
            ]),
          },
        });
        // A changed current-role presentation claim retires the warmed connection.
        const demoted = waitForWsClose(guest.ws, 1_000);
        setUserProfileRole(guestProfile.id, "guest");
        expect(await demoted).toBe(true);
        guest = await openRecipient("guest", ["operator.sessions.write"]);
        for (const method of ["users.list", "presence.query"]) {
          expect(await rpcReq(guest.ws, method, {})).toMatchObject({
            ok: false,
            error: { code: "FORBIDDEN" },
          });
        }
        // Online status stays visible to session readers, without device or activity detail.
        const guestPresence = await rpcReq(guest.ws, "system-presence", {});
        expect(guestPresence.ok).toBe(true);
        if (!Value.Check(Type.Array(PresenceEntrySchema), guestPresence.payload)) {
          throw new Error("demoted guest system-presence returned invalid presence rows");
        }
        for (const rows of [guest.hello.snapshot.presence, guestPresence.payload]) {
          expect(rows.flatMap((row) => personOnlyViolations(row))).toEqual([]);
          expect(rows.find((row) => row.user?.id === guestProfile.id)?.user?.isGuest).toBe(true);
        }
        expect(await rpcReq(guest.ws, "sessions.describe", { key: sharedKey })).toMatchObject({
          ok: true,
          payload: { session: { sessionId: sharedSessionId } },
        });
        expect(await rpcReq(guest.ws, "sessions.list", personActivity)).toMatchObject({
          ok: true,
          payload: { sessions: [{ key: sharedKey }] },
        });
        const afterDemotion = await rpcReq<SessionsListResult>(guest.ws, "sessions.list", activity);
        expect(afterDemotion).toMatchObject({
          ok: true,
          payload: {
            totalCount: 2,
            people: expect.arrayContaining([
              expect.objectContaining({ identity: { type: "profile", id: guestProfile.id } }),
              expect.objectContaining({ identity: { type: "profile", id: creator.id } }),
            ]),
            owners: expect.arrayContaining([
              expect.objectContaining({ id: guestProfile.id }),
              expect.objectContaining({ id: creator.id }),
            ]),
            ownerSessionCounts: expect.arrayContaining([
              expect.objectContaining({ profileId: guestProfile.id, open: 1 }),
              expect.objectContaining({ profileId: creator.id, open: 1 }),
            ]),
            peopleSessionCount: 2,
          },
        });
        expect(afterDemotion.payload?.sessions.map((session) => session.key)).toEqual(
          expect.arrayContaining([guestKey, sharedKey]),
        );
        const watcher = await openRecipient("watcher", ["operator.admin"]);
        // Join publication itself: an RPC response can precede the coalescing window.
        const firstConnect = onceMessage<{
          type: string;
          event: string;
          payload: { presence: SystemPresence[] };
        }>(
          watcher.ws,
          (frame) =>
            frame.type === "event" &&
            frame.event === "presence" &&
            frame.payload.presence.some(
              (entry) => entry.instanceId === "presence-idle" && entry.reason === "connect",
            ),
        );
        const [idle] = await Promise.all([openRecipient("idle", ["operator.read"]), firstConnect]);
        expect
          .soft(watcher.events.at(-1), "first connect publishes without activity")
          .toEqual(
            expect.arrayContaining([
              expect.objectContaining({ instanceId: "presence-idle", reason: "connect" }),
            ]),
          );
        for (const sessionKeys of [[sharedKey], []]) {
          expect(await rpcReq(idle.ws, "sessions.viewers.set", { sessionKeys })).toMatchObject({
            ok: true,
          });
        }
        const idlePerson = listSystemPresence().find(
          (entry) => entry.instanceId === "presence-idle",
        )!;
        expect(idlePerson.watchedSessions).toBeUndefined();
        expect(idlePerson).toMatchObject({
          onlineSince: expect.any(Number),
          lastActivityAt: expect.any(Number),
          timeZone: "Europe/Vienna",
        });
        const idleBefore = structuredClone(idlePerson);
        const now = vi.spyOn(Date, "now").mockReturnValue(idleBefore.ts + 1000);
        try {
          for (const email of ["creator@example.com", "presence-unrelated@example.test"]) {
            // No await: committed profile notifications settle synchronously,
            // without a heartbeat interleaving with this unchanged-row check.
            ensureProfileForEmail(email);
            expect(
              listSystemPresence().find((entry) => entry.instanceId === "presence-idle"),
              `${email} must preserve unrelated presence`,
            ).toEqual(idleBefore);
          }
        } finally {
          now.mockRestore();
        }
        const declared = await rpcReq(watcher.ws, "sessions.viewers.set", {
          sessionKeys: watchedKeys,
        });
        expect(declared).toMatchObject({ ok: true, payload: { sessionKeys: watchedKeys } });
        const rawWatcher = listSystemPresence().find(
          (entry) => entry.instanceId === watcherInstanceId,
        );
        expect(rawWatcher?.watchedSessions).toEqual(watchedKeys);
        const { watchedSessions: _watchedSessions, ...person } = rawWatcher!;
        expect(person.user).toMatchObject({ id: watcherProfile.id, isGuest: false });
        expect(person.ts).toBeGreaterThan(0);
        expect(person).toMatchObject({
          onlineSince: expect.any(Number),
          lastActivityAt: expect.any(Number),
          timeZone: "Europe/Vienna",
        });

        const recipients = [];
        for (const scenario of [
          { name: "creator", scopes: ["operator.read"], allowed: [sharedKey, draftKey] },
          { name: "reader", scopes: ["operator.read"], allowed: [sharedKey] },
          { name: "writer", scopes: ["operator.write"], allowed: [sharedKey] },
          { name: "restricted", scopes: ["operator.read"], allowed: [restrictedKey] },
          {
            name: "admin",
            scopes: ["operator.admin"],
            allowed: [sharedKey, draftKey, incognitoKey, restrictedKey],
          },
          { name: "visitor", scopes: ["operator.sessions.write"], allowed: [sharedKey] },
          { name: "pairing", scopes: ["operator.pairing"], allowed: [] },
          { name: "no-read", scopes: [], allowed: [] },
          { name: "node", scopes: [], allowed: [] },
        ]) {
          const recipient = await openRecipient(
            scenario.name,
            scenario.scopes,
            scenario.name === "node" ? "node" : "operator",
          );
          const canRead = !["pairing", "node", "no-read"].includes(scenario.name);
          const listed = await rpcReq<{ sessions: Array<{ key: string }> }>(
            recipient.ws,
            "sessions.list",
            { agentId: "main" },
          );
          expect(listed.ok, `${scenario.name} sessions.list scope`).toBe(canRead);
          if (canRead) {
            expect(
              listed.payload?.sessions
                .map((entry) => entry.key)
                .filter((key) => watchedKeys.includes(key))
                .toSorted(),
              `${scenario.name} canonical sessions.list visibility`,
            ).toEqual(scenario.allowed.filter((key) => key !== incognitoKey).toSorted());
            const canReadDraft = scenario.allowed.includes(draftKey);
            const described = await rpcReq<{ session: { sessionId?: string } | null }>(
              recipient.ws,
              "sessions.describe",
              { key: draftKey },
            );
            if (scenario.name === "restricted") {
              expect(described.ok, `${scenario.name} sessions.describe scope`).toBe(false);
            } else {
              expect(described, `${scenario.name} sessions.describe visibility`).toMatchObject({
                ok: true,
                payload: {
                  session: canReadDraft ? { sessionId: draftSessionId } : null,
                },
              });
            }
            const transcript = await rpcReq<{ messages: Array<{ content?: unknown }> }>(
              recipient.ws,
              "sessions.get",
              { key: draftKey },
            );
            if (scenario.name === "restricted") {
              expect(transcript.ok, `${scenario.name} sessions.get scope`).toBe(false);
            } else {
              expect(transcript.ok, `${scenario.name} sessions.get visibility`).toBe(true);
              expect(
                transcript.payload?.messages.map((message) => message.content),
                `${scenario.name} sessions.get transcript`,
              ).toEqual(canReadDraft ? ["foreign draft transcript"] : []);
            }
          }
          const presence = await rpcReq(recipient.ws, "system-presence");
          expect(presence.ok, `${scenario.name} system-presence scope`).toBe(canRead);
          const query = await rpcReq<PresenceQueryResult>(
            recipient.ws,
            "presence.query",
            scenario.name === "reader" ? { include: ["devices", "network"] } : {},
          );
          if (scenario.name === "visitor") {
            expect(
              (await rpcReq(recipient.ws, "presence.activity", {})).ok,
              "guest reports its own activity",
            ).toBe(true);
          }
          // Device and network inventory stays an operator.read surface.
          const canQuery = canRead && scenario.name !== "visitor";
          expect(query.ok, `${scenario.name} presence.query scope`).toBe(canQuery);
          if (canQuery) {
            expect(query.payload).toMatchObject({
              status: "ok",
              observedAt: expect.any(Number),
              truncated: false,
            });
            const watcherPeople = query.payload?.people.filter(
              (entry) => entry.profileId === watcherProfile.id,
            );
            expect(watcherPeople, `${scenario.name} reads one named person`).toEqual([
              expect.objectContaining({ name: "Presence Watcher", online: true }),
            ]);
            if (scenario.name === "reader") {
              expect(watcherPeople?.[0]).toMatchObject({
                activity: {
                  at: person.connectionLastActivityAt,
                  source: "openclaw-interaction",
                },
                deviceCount: 1,
                devices: [
                  {
                    kind: "client",
                    connections: [
                      {
                        id: person.connectionId,
                        clientId: CONTROL_UI_CLIENT.id,
                        timeZone: "Europe/Vienna",
                        network: { ip: "203.0.113.50" },
                      },
                    ],
                  },
                ],
              });
              const self = await rpcReq<PresenceQueryResult>(recipient.ws, "presence.query", {
                action: "person",
                person: "me",
              });
              expect(self).toMatchObject({
                ok: true,
                payload: {
                  status: "ok",
                  people: [{ profileId: ensureProfileForEmail("reader@example.com").id }],
                },
              });
            }
          } else {
            expect(query.payload).toBeUndefined();
          }
          recipients.push({ ...recipient, ...scenario, canRead, rpcPresence: presence.payload });
        }

        const unauthenticated = await openWs(port, { origin: BROWSER_ORIGIN });
        sockets.push(unauthenticated);
        const unauthenticatedEvents = observePresence(unauthenticated);
        const readers = recipients.filter(({ canRead }) => canRead);
        let activityPhase = "late-reader-connect";
        onTestFailed(() => console.error("[presence-activity-phase]", activityPhase));
        // The viewer declaration already published activity. Typing within its
        // 30-second window updates the store without another full roster event.
        const readNow = Date.now;
        const activityClock = vi.spyOn(Date, "now").mockImplementation(() => readNow() + 30_000);
        const typingStartedAt = Date.now();
        const eventPromises = readers.map(({ ws }) =>
          onceMessage<{ type: string; event: string; payload: { presence: SystemPresence[] } }>(
            ws,
            (frame) =>
              frame.type === "event" &&
              frame.event === "presence" &&
              frame.payload.presence.some(
                (entry) =>
                  entry.user?.id === watcherProfile.id &&
                  entry.lastActivityAt !== undefined &&
                  entry.lastActivityAt >= typingStartedAt,
              ),
          ),
        );
        // Own event rejections before the typing request can fail or time out.
        const [events] = await Promise.all([
          Promise.all(eventPromises),
          // A late connection publishes an older snapshot before the typing activity.
          openRecipient("late-reader", ["operator.read"])
            .then(() => {
              activityPhase = "typing-rpc";
              return rpcReq(watcher.ws, "session.typing", {
                sessionKey: sharedKey,
                sessionId: sharedSessionId,
                typing: true,
              });
            })
            .then((response) => {
              expect(response).toMatchObject({ ok: true });
              activityPhase = "presence-event";
            }),
        ]).finally(() => activityClock.mockRestore());
        activityPhase = "activity-complete";
        const activeWatcher = listSystemPresence().find(
          (entry) => entry.instanceId === watcherInstanceId,
        )!;
        const { watchedSessions: _activeWatches, ...activePerson } = activeWatcher;
        expect(activePerson.lastActivityAt).toBeGreaterThanOrEqual(person.lastActivityAt!);
        expect(activeWatcher.watchedSessions).toEqual(watchedKeys);
        for (const [index, recipient] of readers.entries()) {
          for (const [surface, rows] of [
            ["hello", recipient.hello.snapshot.presence],
            ["system-presence", recipient.rpcPresence],
            ["presence event", events[index]!.payload.presence],
          ] as const) {
            if (!Value.Check(Type.Array(PresenceEntrySchema), rows)) {
              throw new Error(`${recipient.name} ${surface} returned invalid presence rows`);
            }
            const personOnly = recipient.name === "visitor";
            const received = rows.find((entry) =>
              personOnly
                ? entry.user?.id === watcherProfile.id
                : entry.instanceId === watcherInstanceId,
            );
            const { watchedSessions, ...receivedPerson } = received ?? {};
            const expected = surface === "presence event" ? activePerson : person;
            expect
              .soft(
                receivedPerson,
                `${recipient.name} ${surface} preserves the person and timestamp without hidden counts`,
              )
              .toEqual(personOnly ? guestPresenceView(expected) : expected);
            if (personOnly) {
              expect(
                rows.flatMap((row) => personOnlyViolations(row)),
                `${surface} hides device, network, connection, and email fields from guests`,
              ).toEqual([]);
            } else {
              expect(rows.find((entry) => entry.instanceId === "presence-idle")).toEqual(
                idlePerson,
              );
            }
            expect
              .soft(
                watchedSessions ?? [],
                `${recipient.name} ${surface} watched session disclosure`,
              )
              .toEqual(recipient.allowed.toSorted());
          }
        }
        for (const recipient of recipients.filter(({ canRead }) => !canRead)) {
          expect(recipient.hello.snapshot.presence, `${recipient.name} hello inventory`).toEqual(
            [],
          );
          expect(recipient.rpcPresence).toBeUndefined();
          // The activity fanout is synchronous. A later response on this socket
          // is a transport barrier, so absence does not depend on sleeping.
          expect((await rpcReq(recipient.ws, "health")).ok).toBe(true);
          expect(recipient.events, `${recipient.name} activity-driven frames`).toEqual([]);
        }
        const preauthRead = await rpcReq(unauthenticated, "system-presence");
        expect(preauthRead.ok).toBe(false);
        expect(preauthRead.payload).toBeUndefined();
        expect(unauthenticatedEvents).toEqual([]);

        const isLiveIdle = (entry: SystemPresence) =>
          entry.user?.id === idlePerson.user?.id && entry.reason !== "disconnect";
        const nextIdleRows = async (count: number) => {
          const event = await onceMessage<{
            type: string;
            event: string;
            payload: { presence: SystemPresence[] };
          }>(
            watcher.ws,
            (frame) =>
              frame.type === "event" &&
              frame.event === "presence" &&
              frame.payload.presence.filter(isLiveIdle).length === count,
          );
          return event.payload.presence.filter(isLiveIdle);
        };
        const [overlappingRows, overlap] = await Promise.all([
          nextIdleRows(2),
          openRecipient("idle", ["operator.read"]),
        ]);
        expect.soft(overlappingRows, "overlapping connect publishes both sockets").toHaveLength(2);
        for (const entry of overlappingRows) {
          expect(entry.onlineSince).toBe(idlePerson.onlineSince);
          expect(entry.lastActivityAt).toBe(idlePerson.lastActivityAt);
        }
        for (const [connection, remaining] of [
          [idle, 1],
          [overlap, 0],
        ] as const) {
          // A different socket's response cannot join this connection's server close.
          const disconnected = nextIdleRows(remaining);
          const closed = once(connection.ws, "close");
          connection.ws.close();
          const [, rows] = await Promise.all([closed, disconnected]);
          expect(rows, "disconnect publishes only the surviving sockets").toHaveLength(remaining);
          if (remaining) {
            expect(rows[0]?.onlineSince).toBe(idlePerson.onlineSince);
          }
        }
        const [reconnectedRows, reconnected] = await Promise.all([
          nextIdleRows(1),
          openRecipient("idle", ["operator.read"]),
        ]);
        const returnedPerson = reconnected.hello.snapshot.presence.find(
          (entry) => entry.user?.id === idlePerson.user?.id && entry.reason === "connect",
        )!;
        expect(returnedPerson.onlineSince).toBeGreaterThan(idlePerson.onlineSince!);
        expect(returnedPerson.lastActivityAt).toBeUndefined();
        expect(returnedPerson.watchedSessions).toBeUndefined();
        expect(reconnectedRows, "reconnect publishes without profile edit or activity").toEqual([
          returnedPerson,
        ]);
        for (const recipient of recipients.filter(({ canRead }) => !canRead)) {
          expect((await rpcReq(recipient.ws, "health")).ok).toBe(true);
          expect(recipient.events, `${recipient.name} connection-driven frames`).toEqual([]);
        }

        const rejected = await openWs(port, { origin: BROWSER_ORIGIN });
        sockets.push(rejected);
        const rejectedEvents = observePresence(rejected);
        const connect = await connectReq(rejected, {
          skipDefaultAuth: true,
          device: null,
          scopes: ["operator.read", "operator.admin"],
          client: CONTROL_UI_CLIENT,
        });
        expect(connect.ok).toBe(false);
        expect(connect.payload).toBeUndefined();
        expect(rejectedEvents).toEqual([]);
      } finally {
        for (const ws of sockets) {
          ws.close();
        }
      }
    });
  });
});
