import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";

// mock-isolation: the fake session owner replaces SQLite generation facts.
vi.mock("../config/sessions/session-delivery-generation.js", async () => {
  const { fakeSessionGenerationModule } = await import("./memory-audience.test-support.js");
  return fakeSessionGenerationModule;
});
// mock-isolation: the fake session owner replaces worker-thread session reads.
vi.mock("../config/sessions/session-entry-read-runtime.js", async () => {
  const { fakeSessionEntryReadModule } = await import("./memory-audience.test-support.js");
  return fakeSessionEntryReadModule;
});

import {
  delegateMemoryAudience,
  type MemoryAudienceResolution,
  resolveMemoryAudienceFromEntry,
} from "./memory-audience.js";
import { fakeSessionOwner, type FakeSessionRow } from "./memory-audience.test-support.js";
import { bindMemoryProvider } from "./memory-provider-adapter.js";
import type { MemoryStoreRequest } from "./memory-provider-runtime-types.js";

const AGENT_ID = "main";
const ROOT_KEY = "agent:main:root";
const CHILD_KEY = "agent:main:subagent:child";
const STORE_PATH = "/tmp/openclaw-memory-audience/main.sqlite";

function rootEntry(chatType: FakeSessionRow["chatType"], privateSession?: true): FakeSessionRow {
  return {
    sessionId: randomUUID(),
    lifecycleRevision: randomUUID(),
    chatType,
    updatedAt: 1,
    ...(privateSession ? { privateSession } : {}),
  };
}

function childEntry(parent: FakeSessionRow): FakeSessionRow {
  return {
    sessionId: randomUUID(),
    updatedAt: 1,
    lifecycleRevision: randomUUID(),
    spawnedBy: ROOT_KEY,
    parentSessionKey: ROOT_KEY,
    spawnedBySessionId: parent.sessionId,
    parentSessionLifecycleRevision: parent.lifecycleRevision,
    spawnedBySenderIsOwner: true,
  };
}

async function grantAt(sessionKey: string, entry: FakeSessionRow, senderIsOwner: boolean) {
  fakeSessionOwner.rows.set(sessionKey, entry);
  const resolution: MemoryAudienceResolution = await resolveMemoryAudienceFromEntry(
    {
      agentId: AGENT_ID,
      sessionKey,
      sessionId: entry.sessionId,
      senderIsOwner,
      storePath: STORE_PATH,
    },
    entry,
  );
  if (resolution.status !== "granted") {
    throw new Error(resolution.reason);
  }
  return resolution;
}

beforeEach(() => fakeSessionOwner.reset());

it("marks the owner audience of a private DM session as private", async () => {
  const grant = await grantAt(ROOT_KEY, rootEntry("direct", true), true);
  expect(grant.audience).toEqual({
    kind: "owner-private",
    agentId: AGENT_ID,
    privateSession: true,
  });
  grant.release();
});

it("leaves the owner audience of an ordinary DM session unmarked", async () => {
  const grant = await grantAt(ROOT_KEY, rootEntry("direct"), true);
  expect(grant.audience).toEqual({ kind: "owner-private", agentId: AGENT_ID });
  grant.release();
});

it("carries the private mark into a delegated child audience", async () => {
  const root = rootEntry("direct", true);
  const rootGrant = await grantAt(ROOT_KEY, root, true);
  fakeSessionOwner.rows.set(CHILD_KEY, childEntry(root));
  const delegated = await delegateMemoryAudience(rootGrant.audience, {
    sessionKey: CHILD_KEY,
    storePath: STORE_PATH,
  });
  expect(delegated.audience.privateSession).toBe(true);
  delegated.release();
  rootGrant.release();
});

it("marks a child audience private when only an ancestor row is private", async () => {
  const root = rootEntry("direct", true);
  fakeSessionOwner.rows.set(ROOT_KEY, root);
  const grant = await grantAt(CHILD_KEY, childEntry(root), false);
  expect(grant.audience.privateSession).toBe(true);
  grant.release();
});

it("marks a conversation audience private for a private group child", async () => {
  const group = rootEntry("group");
  fakeSessionOwner.rows.set(ROOT_KEY, group);
  const grant = await grantAt(CHILD_KEY, { ...childEntry(group), privateSession: true }, false);
  expect(grant.audience).toMatchObject({ kind: "conversation", privateSession: true });
  grant.release();
});

it.each([
  { label: "rejects", privateSession: true as const },
  { label: "keeps", privateSession: undefined },
])("$label provider stores when privateSession is $privateSession", async ({ privateSession }) => {
  const root = rootEntry("direct", privateSession);
  const grant = await grantAt(ROOT_KEY, root, true);
  const store = vi.fn(async (request: MemoryStoreRequest) => ({
    status: "stored" as const,
    reference: { providerId: "notes", id: request.text },
  }));
  const provider = bindMemoryProvider(
    {
      capabilities: {
        sources: ["memory"],
        pagination: false,
        candidates: [],
        projectFilter: false,
        store: true,
      },
      search: async () => ({ hits: [] }),
      get: async () => ({ status: "not_found" }),
      health: async () => ({ status: "ready" }),
      close: async () => {},
      store,
    },
    "notes",
    {
      authority: {
        kind: "session",
        sessionKey: ROOT_KEY,
        sessionId: root.sessionId,
        sandboxed: false,
        audience: grant.audience,
      },
      assertCurrent() {},
    },
  );
  await expect(provider.store!({ text: "remember" })).resolves.toEqual(
    privateSession
      ? {
          status: "rejected",
          reason: "Memory saving is off in this private session (/private off)",
        }
      : { status: "stored", reference: { providerId: "notes", id: "remember" } },
  );
  expect(store).toHaveBeenCalledTimes(privateSession ? 0 : 1);
  await expect(provider.search({ query: "remember" })).resolves.toEqual({ hits: [] });
  await provider.close();
  grant.release();
});
