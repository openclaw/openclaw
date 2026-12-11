import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionsListParams } from "../../packages/gateway-protocol/src/index.js";
import { SqliteBoardStore } from "../boards/sqlite-board-store.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { addSessionMember } from "../config/sessions/session-sharing-store.native.js";
import { sessionStoreLane } from "../config/sessions/session-transcript-worker-resources.js";
import * as history from "../config/sessions/session-transcript-worker-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { identifiedClient } from "./server-methods/sessions-read-cache.test-support.js";
import type { GatewayClient } from "./server-methods/types.js";
import { listRows, writeRow } from "./session-row-projection-read-fixtures.test-support.js";
import {
  createTestProjection,
  holdForeground,
} from "./session-row-projection.read-fixture.test-support.js";
import { rolePolicyConfig } from "./session-sharing.test-utils.js";

const cfg: OpenClawConfig = {
  ...rolePolicyConfig(),
  agents: { entries: { main: {}, ops: {} } },
};
const now = Date.now();

const cases: SessionsListParams[] = [
  {},
  { limit: 3 },
  { limit: 2, offset: 3 },
  { offset: 50 },
  { archived: true },
  { archived: "all", limit: 20 },
  { sortBy: "lastInteractionAt" },
  { sortBy: "activity" },
  { snoozedOnly: true },
  { requireLastInteraction: true },
  { includeGlobal: true, includeUnknown: true },
  { excludeCron: true, excludeSystem: true, excludeDock: true, excludeSubagents: true },
  { configuredAgentsOnly: true },
  { agentId: "ops" },
  { label: "Weekly" },
  { projectId: "proj-1" },
  { workspaceDir: "/work/a" },
  { group: "" },
  { group: "Inbox" },
  { pinned: true },
  { pinned: false },
  { boardFace: "dashboard" },
  { rowMode: "sidebar", limit: 5 },
  { rowMode: "dashboard", includeDerivedTitles: true, includeLastMessage: true },
];

function writeFixture(ids: Record<"alice" | "bob" | "carol" | "dave", string>) {
  const human = (name: keyof typeof ids) => ({
    type: "human" as const,
    source: "profile" as const,
    id: ids[name],
  });
  const rows: Array<[string, Record<string, unknown>, string?]> = [
    ["global", { updatedAt: now - 1 }],
    ["unknown", { updatedAt: now - 2 }],
    [
      "agent:main:dashboard:a",
      { updatedAt: now - 10, createdActor: human("alice"), label: "Weekly" },
    ],
    [
      "agent:main:dashboard:b",
      {
        updatedAt: now - 20,
        createdActor: human("bob"),
        projectId: "proj-1",
        lastInteractionAt: now - 5,
      },
    ],
    [
      "agent:main:dashboard:c",
      {
        updatedAt: now - 30,
        owner: { actor: { type: "human", id: ids.bob } },
        category: "Inbox",
        pinnedAt: now - 3,
      },
    ],
    [
      "agent:main:dashboard:d",
      { updatedAt: now - 40, archivedAt: now - 1, createdActor: human("alice") },
    ],
    [
      "agent:main:dashboard:e",
      { updatedAt: now - 7_200_000, snoozedUntil: now + 60_000, lastActivityAt: now - 15 },
    ],
    [
      "agent:main:dashboard:f",
      {
        updatedAt: now - 50,
        spawnedWorkspaceDir: "/work/a",
        boardFace: "dashboard",
        visibility: "draft",
        createdActor: human("carol"),
      },
    ],
    ["agent:main:cron:nightly", { updatedAt: now - 60 }],
    ["agent:main:cron:nightly:run:1", { updatedAt: now - 61 }],
    ["agent:main:subagent:s1", { updatedAt: now - 70, spawnedBy: "agent:main:dashboard:a" }],
    ["agent:main:dock:x", { updatedAt: now - 80, createdSurface: "plugin-dock" }],
    ["agent:ops:dashboard:o1", { updatedAt: now - 90, createdActor: human("bob") }, "ops"],
    ["agent:ops:dashboard:o2", { updatedAt: now - 100, visibility: "shared" }, "ops"],
  ];
  for (const [key, entry, agentId] of rows) {
    writeRow(key, { sessionId: key.replaceAll(":", "-"), ...entry }, agentId);
  }
  addSessionMember(
    { agentId: "main", sessionKey: "agent:main:dashboard:c" },
    { identityId: ids.dave, addedBy: ids.bob },
  );
}

describe("sessions.list worker page", () => {
  afterEach(() => vi.restoreAllMocks());

  it("matches the resident selection for every worker-served param", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot(cfg);
      const ids = {
        alice: ensureProfileForEmail("alice@example.test").id,
        bob: ensureProfileForEmail("bob@example.test").id,
        carol: ensureProfileForEmail("carol@example.test").id,
        dave: ensureProfileForEmail("dave@example.test").id,
      };
      setUserProfileRole(ids.alice, "view");
      setUserProfileRole(ids.dave, "invited");
      setUserProfileRole(ids.carol, "none");
      writeFixture(ids);
      await new SqliteBoardStore({
        resolveSession: ({ sessionKey }) => ({ agentId: "main", sessionKey }),
      }).putWidget({
        sessionKey: "agent:main:dashboard:b",
        name: "status",
        content: { kind: "html", html: "<p>Ready</p>" },
      });
      const profiles = await prepareUserProfileCatalog();
      using _ = holdForeground();
      using projection = await createTestProjection({ cfg, modelCatalog: [] });
      await projection.ensureMaterialized();
      const reads = vi.spyOn(history, "withSessionHistoryWorkerDatabases");
      const pins = new Map([["agent:main:dashboard:b", 2]]);
      const clients: Array<GatewayClient | undefined> = [
        undefined,
        identifiedClient(ids.alice),
        identifiedClient(ids.dave),
        identifiedClient(ids.carol),
      ];
      const selectors: SessionsListParams[] = [
        { creatorId: ids.alice },
        { ownerId: ids.bob },
        { profileRelation: { profileId: ids.alice, relationship: "created" } },
        { profileRelation: { profileId: ids.bob, relationship: "owned" } },
        { ownerFirst: true, limit: 4 },
      ];
      for (const client of clients) {
        for (const opts of [...cases, ...selectors]) {
          for (const personalPins of [undefined, null, pins]) {
            const options = { ...(client ? { client } : {}), personalPins };
            const {
              ts: _ts,
              rowsRevision: _r,
              ...resident
            } = await listRows(projection, opts, {
              ...options,
              residentSelection: true,
            });
            reads.mockClear();
            const {
              ts: _ts2,
              rowsRevision: _r2,
              ...page
            } = await listRows(projection, opts, options);
            expect(
              reads.mock.calls.some((call) => call[2] === sessionStoreLane),
              JSON.stringify(opts),
            ).toBe(true);
            expect(
              page,
              JSON.stringify({
                opts,
                viewer: client?.authenticatedUserProfile?.profileId,
                pins: Boolean(personalPins),
              }),
            ).toEqual(resident);
          }
        }
      }
      profiles.release();
    });
  });
});
