import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { patchSessionEntryCore } from "../../../config/sessions/session-accessor.sqlite-entry.js";
import { memorySessionActorOwners } from "../../../config/sessions/session-actor-memory-owner.js";
import { runWithSessionActorStorage } from "../../../config/sessions/session-actor-storage-binding.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../../state/openclaw-agent-db.paths.js";
import { normalizeSessionDeliveryState } from "../../../utils/delivery-context.shared.js";
import { createSubagentControllerRead } from "../registry/subagent-controller-read.js";
import {
  readAcpSpawnParentDeliveryContext,
  resolveAcpSpawnRequesterState,
} from "./acp-spawn-requester.js";
import {
  resolvePersistedSubagentToolPolicyEnvelope,
  resolveStoredSubagentCapabilities,
  resolveSubagentCapabilityStore,
} from "./subagent-capabilities.js";
import { getSubagentDepthFromSessionStore } from "./subagent-depth.js";
import { bindLaunchTurn, reserveTaskLaunch } from "./subagent-launch-budget.js";
import { createSubagentSessionStore } from "./subagent-session-store.js";

const memoryIO = await vi.hoisted(
  () => import("../../../test-utils/memory-session-io-guard.test-support.js"),
);
vi.mock("node:sqlite", memoryIO.sqlite("Memory subagent capability lookup opened SQLite"));
vi.mock(
  "node:worker_threads",
  memoryIO.worker("Memory subagent capability lookup allocated a database worker"),
);

const authority = { assertCurrent() {}, authorize() {} };
const lifetime = { assertCurrent() {}, assertReadable() {} };
type MemoryOwner = ReturnType<typeof memorySessionActorOwners.get>;
let parent: MemoryOwner;
let sibling: MemoryOwner;

beforeEach(() => {
  vi.stubEnv("OPENCLAW_STATE_DIR", "/synthetic/subagent-capabilities");
  const owner = (agentId: string) =>
    memorySessionActorOwners.get({
      agentId,
      path: resolveIncognitoOpenClawAgentSqlitePath({ agentId }),
    });
  parent = owner("main");
  sibling = owner("research");
});
afterEach(() => {
  vi.restoreAllMocks();
  memorySessionActorOwners.reset();
  vi.unstubAllEnvs();
});

async function create(
  owner: MemoryOwner,
  name: string,
  patch: Partial<SessionEntry> = {},
  kind: "dashboard" | "subagent" = "dashboard",
) {
  const sessionKey = `agent:${owner.agentId}:${kind}:incognito-${name}`;
  const actor = await owner.acquire({ database: owner.identity, sessionKey }, lifetime);
  try {
    const entry = {
      sessionId: name,
      lifecycleRevision: "original",
      updatedAt: 1,
      incognito: true,
      ...patch,
    } satisfies SessionEntry;
    const result = await actor.storage!.mutate(
      { type: "session.entry.create", input: { entry } },
      authority,
    );
    expect(result.kind).toBe("committed");
  } finally {
    await actor.release();
  }
  return sessionKey;
}

async function withMemorySource<T>(owner: MemoryOwner, sessionKey: string, run: () => Promise<T>) {
  const actor = expectDefined(
    await owner.acquireExisting(sessionKey, lifetime),
    "memory session fixture",
  );
  try {
    return await runWithSessionActorStorage(
      { actor, authority, agentId: owner.agentId, path: owner.path },
      run,
    );
  } finally {
    await actor.release();
  }
}

const patchMemory = (owner: MemoryOwner, sessionKey: string, patch: Partial<SessionEntry>) =>
  withMemorySource(owner, sessionKey, () =>
    patchSessionEntryCore({ storePath: owner.path, sessionKey }, () => patch),
  );

it.each([
  { bound: false, crossAgent: false },
  { bound: false, crossAgent: true },
  { bound: true, crossAgent: false },
  { bound: true, crossAgent: true },
])(
  "reads current memory capabilities (bound=$bound, crossAgent=$crossAgent)",
  async ({ bound, crossAgent }) => {
    const parentKey = await create(parent, "capability-parent", { spawnDepth: 2 });
    const childOwner = crossAgent ? sibling : parent;
    const childKey = await create(childOwner, "child", {
      spawnDepth: 3,
      spawnedBy: parentKey,
      inheritedToolPolicyVersion: 1,
      inheritedToolAllow: ["read"],
      inheritedToolDeny: ["exec"],
    });
    const read = async () => {
      const store = resolveSubagentCapabilityStore(childKey, { cfg: {} });
      const policy = () => resolvePersistedSubagentToolPolicyEnvelope(childKey, { cfg: {}, store });
      expect(resolveStoredSubagentCapabilities(childKey, { cfg: {}, store }).depth).toBe(3);
      expect(policy()).toMatchObject({
        spawnedBy: parentKey,
        inheritedToolAllow: ["read"],
        inheritedToolDeny: ["exec"],
      });
      await patchMemory(childOwner, childKey, { inheritedToolDeny: ["exec", "write"] });
      expect(policy()).toMatchObject({ inheritedToolDeny: ["exec", "write"] });
      await patchMemory(childOwner, childKey, { spawnDepth: undefined });
      expect(policy()).toBeUndefined();
      expect(getSubagentDepthFromSessionStore(childKey, { cfg: {} })).toBe(3);
      const explicitStore = createSubagentSessionStore(childOwner.path, childOwner.agentId);
      expect(explicitStore.getById("child")).toMatchObject({
        sessionId: "child",
        inheritedToolAllow: ["read"],
      });
      if (crossAgent) {
        expect(explicitStore.getById("capability-parent")).toBeUndefined();
      }
      expect(explicitStore.getById("missing-id")).toBeUndefined();
      expect(explicitStore.get("agent:research:dashboard:incognito-missing")).toBeUndefined();
    };
    await (bound ? withMemorySource(childOwner, childKey, read) : read());
  },
);

it.each([false, true])(
  "charges an incognito root from the child's own actor without disk (cross-agent=%s)",
  async (crossAgent) => {
    const parentKey = await create(parent, "budget-root");
    const owner = crossAgent ? sibling : parent;
    const childKey = await create(
      owner,
      "branch",
      { spawnedBy: parentKey, spawnDepth: 1 },
      "subagent",
    );
    const first = await withMemorySource(parent, parentKey, () =>
      reserveTaskLaunch({
        limit: 2,
        sessionKey: parentKey,
        agentId: parent.agentId,
        entry: { sessionId: "budget-root" },
        turnId: "root-turn",
        requestId: "branch",
      }),
    );
    if ("error" in first) {
      throw new Error(first.error);
    }
    first.dispatch();
    await withMemorySource(owner, childKey, async () => {
      await bindLaunchTurn(first.origin, {
        agentId: owner.agentId,
        sessionKey: childKey,
        sessionId: "branch",
        runId: "branch-turn",
      });
      const entry = expectDefined(owner.readSession(childKey, authority)?.entry, "incognito child");
      const { resolveGatewaySessionStoreTargetInWorker } =
        await import("../../../gateway/session-utils-store-worker.js");
      const selected = await resolveGatewaySessionStoreTargetInWorker({
        cfg: {},
        key: childKey,
        agentId: owner.agentId,
        projection: "full",
      });
      expect(selected.readSource?.path).toBe(owner.path);
      expect(selected.store[selected.canonicalKey]?.sessionId).toBe(entry.sessionId);
      const claim = (requestId: string) =>
        reserveTaskLaunch({
          limit: 2,
          sessionKey: childKey,
          agentId: owner.agentId,
          entry,
          turnId: "branch-turn",
          requestId,
        });
      const held = await claim("nested");
      if ("error" in held) {
        throw new Error(held.error);
      }
      await held.releaseUnsent();
      const nested = await claim("nested");
      if ("error" in nested) {
        throw new Error(nested.error);
      }
      nested.dispatch();
      expect(await claim("extra")).toEqual({
        error: expect.stringContaining("maxLaunchesPerTask"),
      });
      expect(owner.readSession(childKey, authority)?.entry?.$subagentTaskLaunches).toBeUndefined();
      expect(
        parent.readSession(parentKey, authority)?.entry?.$subagentTaskLaunches?.[0]?.requests,
      ).toHaveLength(2);
      await expect(
        patchSessionEntryCore({ agentId: parent.agentId, sessionKey: parentKey }, () => null),
      ).rejects.toThrow("another session");
    });
  },
);

it("reads unbound ACP requester delivery from memory", async () => {
  const parentKey = await create(parent, "delivery", {
    delivery: normalizeSessionDeliveryState({
      context: { channel: "telegram", to: "123", accountId: "default" },
    }),
  });
  expect(
    await readAcpSpawnParentDeliveryContext({
      parentSessionKey: parentKey,
      requesterAgentId: parent.agentId,
    }),
  ).toMatchObject({ channel: "telegram", to: "123" });
  const requester = await resolveAcpSpawnRequesterState({
    cfg: {},
    parentSessionKey: parentKey,
    requesterAgentId: parent.agentId,
    ownerAgentId: sibling.agentId,
    spawnMode: "run",
    requestThreadBinding: false,
    streamToParentRequested: false,
    ctx: {},
  });
  expect(requester).toMatchObject({
    streamToParent: false,
  });
});

it("checks current memory controller depth before cancellation", async () => {
  const sessionKey = await create(parent, "controller", { spawnDepth: 1 }, "subagent");
  const controller = createSubagentControllerRead({
    config: () => ({ agents: { defaults: { subagents: { maxSpawnDepth: 3 } } } }),
    agentSessionKey: sessionKey,
    agentId: "main",
    assertCurrent() {},
  });
  try {
    await controller.prepare();
    expect(controller.read().controlScope).toBe("children");
    await patchMemory(parent, sessionKey, { spawnDepth: 3 });
    expect(controller.read().controlScope).toBe("none");
  } finally {
    controller.release();
  }
});
