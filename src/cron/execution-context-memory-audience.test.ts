import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { MemoryProviderHandle } from "../plugins/memory-provider-runtime-types.js";
import type { MemoryAudience } from "../plugins/memory-provider-types.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { cronTestJob } from "./service.fixture-builders.test-support.js";
import type { CronStoredJob } from "./types.js";

// mock-isolation: the fake session owner replaces SQLite generation facts.
vi.mock("../config/sessions/session-delivery-generation.js", async () => {
  const { fakeSessionGenerationModule } =
    await import("../plugins/memory-audience.test-support.js");
  return fakeSessionGenerationModule;
});
vi.mock("../config/sessions/session-entry-read-runtime.js", async (importOriginal) => {
  const { fakeSessionEntryReadModule, fakeSessionOwner } =
    await import("../plugins/memory-audience.test-support.js");
  return {
    ...(await importOriginal<typeof import("../config/sessions/session-entry-read-runtime.js")>()),
    ...fakeSessionEntryReadModule,
    readSessionEntryInWorker: async ({ sessionKey }: { sessionKey: string }) =>
      fakeSessionOwner.rows.get(sessionKey),
  };
});
// mock-isolation: a native provider is loaded without activating a real plugin.
vi.mock("../plugins/memory-state.js", () => ({ resolveLoadedMemoryProviderKind: () => "native" }));
const { fakeSessionOwner } = await import("../plugins/memory-audience.test-support.js");
const { bindMemoryProvider } = await import("../plugins/memory-provider-adapter.js");
const { resolveEmbeddedAttemptMemoryAudience } =
  await import("../agents/embedded-agent-runner/run/attempt-memory-audience.js");
const { resolveCliMcpMemoryAudience } = await import("../agents/cli-runner/mcp-memory-audience.js");
const { admitScheduledOccurrence } = await import("./execution-context-admission.js");
const { prepareCronRunAdmission } = await import("./run-admission.js");

const PARENT_KEY = "agent:main:dashboard:parent";
const RUN_KEY = "agent:main:cron:job-1:run:s1";
const STORE_PATH = "/tmp/openclaw-scheduled-memory/main.sqlite";
let OWNER_PROFILE: string;
let releaseProfiles: (() => void) | undefined;
const CFG: OpenClawConfig = {
  gateway: {
    roles: {
      default: "member",
      definitions: {
        member: { agents: "*", sessions: { others: "view" }, scopes: ["operator.cron"] },
        admin: { agents: "*", sessions: { others: "write" }, scopes: ["operator.admin"] },
      },
    },
  },
};
const PARENT_SESSION = randomUUID();
const RUN_SESSION = randomUUID();

beforeEach(async () => {
  fakeSessionOwner.reset();
  clearRuntimeConfigSnapshot();
  setRuntimeConfigSnapshot(CFG);
  OWNER_PROFILE = ensureProfileForEmail("memory-requester@example.test").id;
  setUserProfileRole(OWNER_PROFILE, "admin");
  releaseProfiles = (await prepareUserProfileCatalog()).release;
});
afterEach(() => {
  releaseProfiles?.();
  releaseProfiles = undefined;
});

function storedJob(overrides: Partial<CronStoredJob> = {}): CronStoredJob {
  return {
    ...cronTestJob({ id: "job-1", name: "Knowledge ingest", wakeMode: "now" }),
    agentId: "main",
    delivery: { mode: "none" },
    owner: { agentId: "main", sessionKey: PARENT_KEY, accountId: "default" },
    sourceConversation: {
      sessionKey: PARENT_KEY,
      sessionId: PARENT_SESSION,
      lifecycleRevision: "rev-1",
    },
    createdActor: { type: "human", source: "profile", id: OWNER_PROFILE },
    ...overrides,
  };
}

function provider(): MemoryProviderHandle & { health: ReturnType<typeof vi.fn> } {
  return {
    capabilities: { sources: ["memory"], pagination: false, candidates: [], projectFilter: false },
    search: vi.fn(async () => ({ hits: [] })),
    get: vi.fn(async () => ({ status: "not_found" as const })),
    health: vi.fn(async () => ({ status: "ready" as const })),
    close: vi.fn(async () => {}),
  };
}

// Binds a provider to the run's audience the way the host hands it to memory tools.
function bindToRun(raw: MemoryProviderHandle, audience: MemoryAudience) {
  return bindMemoryProvider(raw, "test", {
    authority: { kind: "session", sessionKey: RUN_KEY, sandboxed: false, audience },
    assertCurrent() {},
  });
}

// Resolve both runtimes from the same admitted occurrence. Admission and the run each read
// `config` when they start, as the Gateway reads its published config for each.
async function runOccurrence(
  job: CronStoredJob,
  beforeRun?: () => void,
  config: () => OpenClawConfig = () => CFG,
) {
  const identity = { agentId: "main", sessionKey: RUN_KEY };
  const runRow = { sessionId: RUN_SESSION, updatedAt: 1 };
  fakeSessionOwner.rows.set(RUN_KEY, runRow);
  const occurrence = await admitScheduledOccurrence({
    cfg: config(),
    agentId: "main",
    job,
    trigger: "cron",
  });
  // Between admission and the run, as while a fired condition waits for a run slot.
  beforeRun?.();
  const owner = { cfg: config(), agentId: "main" };
  const admission = prepareCronRunAdmission({
    ...owner,
    runId: "run-1",
    sessionKey: RUN_KEY,
    jobId: job.id,
    deliveryAttemptFence: null,
    scheduledExecution: await occurrence.mint({
      ...owner,
      runId: "run-1",
      runSessionKey: RUN_KEY,
    }),
  });
  const admitted = await admission.preparedRunAdmission.admit("embedded");
  const run = { config: {}, senderIsOwner: undefined, admittedRunContext: admitted };
  const embedded = await resolveEmbeddedAttemptMemoryAudience({
    run,
    ...identity,
    sessionId: runRow.sessionId,
    admission: { entry: runRow, storePath: STORE_PATH },
  });
  const cli = await resolveCliMcpMemoryAudience(
    { ...run, sessionId: runRow.sessionId, sessionEntry: runRow, storePath: STORE_PATH },
    identity,
  );
  return {
    audiences: [embedded.memoryAudience, cli.memoryAudience],
    settle: () => {
      embedded.release();
      cli.release();
      admission.close();
      occurrence.release();
    },
  };
}

function setParent(chatType: "direct" | "group") {
  const parent = {
    sessionId: PARENT_SESSION,
    lifecycleRevision: "rev-1",
    chatType,
    updatedAt: 1,
  };
  fakeSessionOwner.rows.set(PARENT_KEY, parent);
  return parent;
}

it("gives a v2026.10.6 operator-linked trusted job owner-private memory", async () => {
  // An operator's `cron.add --session-key` on v2026.10.6 stored a trusted policy and
  // no requester; the job keeps operator authority (resolved decision 2, refined).
  setParent("direct");
  const run = await runOccurrence(
    storedJob({
      owner: undefined,
      createdActor: undefined,
      scheduledToolPolicy: { version: 1, mode: "trusted" },
    }),
  );
  expect(run.audiences).toEqual([
    { kind: "owner-private", agentId: "main" },
    { kind: "owner-private", agentId: "main" },
  ]);
  run.settle();
});

it("gives an agent-created job without a recorded requester only the conversation's memory", async () => {
  setParent("direct");
  const run = await runOccurrence(
    storedJob({
      createdActor: undefined,
      scheduledToolPolicy: {
        version: 1,
        mode: "account",
        ownerSessionKey: PARENT_KEY,
        ownerAccountId: "default",
      },
    }),
  );
  for (const audience of run.audiences) {
    expect(audience).toMatchObject({ kind: "conversation", sessionKey: PARENT_KEY });
  }
  run.settle();
});

it("gives a group conversation's child that conversation's memory, never owner-private", async () => {
  setParent("group");
  const run = await runOccurrence(storedJob());
  for (const audience of run.audiences) {
    expect(audience).toMatchObject({ kind: "conversation", sessionKey: PARENT_KEY });
  }
  run.settle();
});

it("refuses provider I/O on both runtimes once the parent resets mid-run", async () => {
  const parent = setParent("direct");
  const run = await runOccurrence(storedJob());
  const raw = provider();
  const bound = run.audiences.map((audience) => bindToRun(raw, audience!));
  fakeSessionOwner.rows.set(PARENT_KEY, {
    ...parent,
    sessionId: randomUUID(),
    lifecycleRevision: "rev-2",
  });
  for (const handle of bound) {
    await expect(handle.health()).rejects.toThrow("no longer current");
  }
  expect(raw.health).not.toHaveBeenCalled();
  run.settle();
});

it("drops owner-private memory on the next run after the requester loses owner status", async () => {
  setParent("direct");
  const first = await runOccurrence(storedJob());
  const raw = provider();
  expect(first.audiences).toEqual([
    { kind: "owner-private", agentId: "main" },
    { kind: "owner-private", agentId: "main" },
  ]);
  await expect(bindToRun(raw, first.audiences[0]!).health()).resolves.toMatchObject({
    status: "ready",
  });
  expect(raw.health).toHaveBeenCalledOnce();
  first.settle();
  expect(fakeSessionOwner.activeLeases).toBe(0);
  setUserProfileRole(OWNER_PROFILE, "member");
  const next = await runOccurrence(storedJob());
  for (const audience of next.audiences) {
    expect(audience).toMatchObject({ kind: "conversation", sessionKey: PARENT_KEY });
  }
  next.settle();
});

it("drops owner-private memory when the requester loses owner status while the run waits", async () => {
  setParent("direct");
  const run = await runOccurrence(storedJob(), () => setUserProfileRole(OWNER_PROFILE, "member"));
  // Both the embedded and the CLI runtime resolve only the conversation's memory.
  expect(run.audiences).toEqual([
    expect.objectContaining({ kind: "conversation", sessionKey: PARENT_KEY }),
    expect.objectContaining({ kind: "conversation", sessionKey: PARENT_KEY }),
  ]);
  run.settle();
});

it("drops owner-private memory when a published config removes the channel requester from the owners while the run waits", async () => {
  setParent("direct");
  const sender = "100000000000000001";
  const owners = (owner: string) => ({ commands: { ownerAllowFrom: [`discord:${owner}`] } });
  setRuntimeConfigSnapshot(owners(sender));
  const run = await runOccurrence(
    storedJob({
      createdActor: undefined,
      toolsAllowProvenance: {
        version: 1,
        source: "authenticated-requester",
        channelRequester: {
          version: 1,
          channel: "discord",
          accountId: "default",
          senderId: sender,
        },
      },
    }),
    () => setRuntimeConfigSnapshot(owners("100000000000000002")),
    () => getRuntimeConfigSnapshot() ?? {},
  );
  // Both the embedded and the CLI runtime resolve only the conversation's memory.
  expect(run.audiences).toEqual([
    expect.objectContaining({ kind: "conversation", sessionKey: PARENT_KEY }),
    expect.objectContaining({ kind: "conversation", sessionKey: PARENT_KEY }),
  ]);
  run.settle();
});

it("keeps a bound job with no recorded requester off the parent's private memory", async () => {
  setParent("direct");
  const run = await runOccurrence(storedJob({ createdActor: undefined }));
  for (const audience of run.audiences) {
    expect(audience).not.toEqual({ kind: "owner-private", agentId: "main" });
  }
  run.settle();
});

// Older jobs name their conversation only by key and record no requester.
const keyOnly = (overrides: Partial<CronStoredJob> = {}) =>
  storedJob({ sourceConversation: undefined, createdActor: undefined, ...overrides });

it("gives a key-only job created in the owner's direct chat owner-private memory", async () => {
  setParent("direct");
  const run = await runOccurrence(keyOnly());
  expect(run.audiences).toEqual([
    { kind: "owner-private", agentId: "main" },
    { kind: "owner-private", agentId: "main" },
  ]);
  run.settle();
});

it("gives a key-only job created in a group only that group's memory", async () => {
  setParent("group");
  const run = await runOccurrence(keyOnly());
  for (const audience of run.audiences) {
    expect(audience).toEqual(
      expect.objectContaining({ kind: "conversation", sessionKey: PARENT_KEY }),
    );
  }
  run.settle();
});

it("checks a key-only job's recorded requester before owner-private memory", async () => {
  setParent("direct");
  setUserProfileRole(OWNER_PROFILE, "member");
  const run = await runOccurrence(
    keyOnly({ createdActor: { type: "human", source: "profile", id: OWNER_PROFILE } }),
  );
  for (const audience of run.audiences) {
    expect(audience).toEqual(
      expect.objectContaining({ kind: "conversation", sessionKey: PARENT_KEY }),
    );
  }
  run.settle();
});

it("runs a key-only job without memory when its conversation is gone", async () => {
  const run = await runOccurrence(keyOnly());
  expect(run.audiences).toEqual([undefined, undefined]);
  run.settle();
});

// Jobs created before `owner` existed record their conversation only as top-level `sessionKey`.
const legacyKey = (overrides: Partial<CronStoredJob> = {}) =>
  storedJob({
    owner: undefined,
    sourceConversation: undefined,
    createdActor: undefined,
    sessionKey: PARENT_KEY,
    sessionTarget: "isolated",
    toolsAllowProvenance: {
      version: 1,
      source: "final-executable-surface",
      callerOrigin: { kind: "unknown" },
    },
    ...overrides,
  });

it("gives a legacy session-key job created in the owner's direct chat owner-private memory", async () => {
  setParent("direct");
  const run = await runOccurrence(legacyKey());
  expect(run.audiences).toEqual([
    { kind: "owner-private", agentId: "main" },
    { kind: "owner-private", agentId: "main" },
  ]);
  run.settle();
});

it("gives a legacy session-key job created in a group only that group's memory", async () => {
  setParent("group");
  const run = await runOccurrence(legacyKey());
  for (const audience of run.audiences) {
    expect(audience).toEqual(
      expect.objectContaining({ kind: "conversation", sessionKey: PARENT_KEY }),
    );
  }
  run.settle();
});

it.each<[string, Partial<CronStoredJob>]>([
  ["has a trusted policy", { scheduledToolPolicy: { version: 1, mode: "trusted" } }],
  ["runs in the main session", { sessionTarget: "main" }],
  ["runs inside its session", { sessionTarget: `session:${PARENT_KEY}` }],
])("keeps a legacy session-key job's memory unchanged when it %s", async (_label, overrides) => {
  setParent("direct");
  const run = await runOccurrence(legacyKey(overrides));
  expect(run.audiences).toEqual([undefined, undefined]);
  run.settle();
});
