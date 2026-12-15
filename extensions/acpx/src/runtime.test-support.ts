import type {
  AcpxRuntime as UpstreamRuntime,
  AcpSessionRecord,
  AcpSessionStore,
  AcpRuntimeOptions,
  AcpProcessLaunch,
} from "acpx/runtime";
import { vi } from "vitest";
import type { AcpRuntime, AcpRuntimeTurn } from "../runtime-api.js";
import { splitCommandParts, type AcpxAgentCommand } from "./command-line.js";
import {
  mockAcpxProcessSystem,
  type AcpxProcessSystemFixture,
} from "./process-reaper.test-support.js";
import { AcpxRuntime } from "./runtime.js";
import { resolveAcpxSessionResource } from "./session-owner.js";

type TestSessionStore = {
  load(sessionId: string): Promise<Record<string, unknown> | undefined>;
  save(record: Record<string, unknown>): Promise<void>;
};
export const CODEX_ACP_WRAPPER_COMMAND = 'node "/tmp/openclaw/acpx/codex-acp-wrapper.mjs"';
type RuntimeDelegate = {
  shutdown(): Promise<void>;
} & Pick<AcpRuntime, "cancel" | "close" | "ensureSession"> &
  Pick<UpstreamRuntime, "getCapabilities" | "steerTurn"> & {
    [K in "startTurn" | "getStatus" | "setMode" | "setConfigOption"]-?: NonNullable<AcpRuntime[K]>;
  };

export function makeRuntime(
  baseStore: TestSessionStore,
  options: Partial<ConstructorParameters<typeof AcpxRuntime>[0]> = {},
  testOptions?: ConstructorParameters<typeof AcpxRuntime>[1] & {
    openclawProcessCleanup?: AcpxProcessSystemFixture;
  },
) {
  const { openclawProcessCleanup, ...delegateTestOptions } = testOptions ?? {};
  mockAcpxProcessSystem(openclawProcessCleanup);
  const probe = vi.fn(async (_options: AcpRuntimeOptions) => ({ ok: true, message: "ready" }));
  const runtime = new AcpxRuntime(
    {
      cwd: "/tmp",
      sessionStore: baseStore as unknown as AcpSessionStore,
      agentRegistry: {
        resolve: (agentName: string) => (agentName === "openclaw" ? "openclaw acp" : agentName),
        list: () => ["codex", "openclaw"],
      },
      permissionMode: "approve-reads",
      ...options,
    },
    { probeRunner: probe, ...delegateTestOptions },
  );

  const { sessionStore: wrappedStore, delegate } = runtime as unknown as {
    sessionStore: TestSessionStore & { markFresh: (sessionKey: string) => void };
    delegate: RuntimeDelegate;
  };
  return { runtime, probe, wrappedStore, delegate };
}

export function makeManagedRuntime() {
  const target = { sessionKey: "shared-project", agentId: "main" };
  const resource = resolveAcpxSessionResource(target);
  const pid = process.pid + 1;
  let record: AcpSessionRecord = {
    schema: "acpx.session.v1",
    name: resource,
    acpxRecordId: resource,
    acpSessionId: "managed-delegate-session",
    agentCommand: CODEX_ACP_WRAPPER_COMMAND,
    cwd: "/tmp",
    pid,
    closed: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    lastUsedAt: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    lastSeq: 0,
    messages: [],
    cumulative_token_usage: {},
    request_token_usage: {},
    eventLog: {
      active_path: "unused.jsonl",
      segment_count: 0,
      max_segment_bytes: 1024,
      max_segments: 1,
    },
  };
  const baseStore = {
    load: vi.fn(async () => structuredClone(record)),
    save: vi.fn(async (next: AcpSessionRecord) => {
      record = structuredClone(next);
    }),
  };
  mockAcpxProcessSystem({
    listProcesses: async () => [{ pid, ppid: 1, command: CODEX_ACP_WRAPPER_COMMAND }],
  });
  const runtime = new AcpxRuntime({
    cwd: "/tmp",
    sessionStore: baseStore,
    permissionMode: "deny-all",
    agentRegistry: { resolve: () => CODEX_ACP_WRAPPER_COMMAND, list: () => ["fixture"] },
    openclawToolsMcpBridgeEnabled: true,
    openclawWrapperRoot: "/tmp/openclaw/acpx",
    mcpServers: [{ name: "openclaw-tools", command: "node", args: [], env: [] }],
  });
  return {
    runtime,
    target,
    baseStore,
    ensure: () => runtime.ensureSession({ ...target, agent: "fixture", mode: "persistent" }),
  };
}

export function makeEmptySessionStore(): TestSessionStore {
  return {
    load: vi.fn(async () => undefined),
    save: vi.fn(async () => {}),
  };
}

export function makeSessionStore(initial?: Record<string, unknown>) {
  let record = initial;
  return {
    load: vi.fn<TestSessionStore["load"]>(async () => record),
    save: vi.fn<TestSessionStore["save"]>(async (next) => {
      record = next;
    }),
  };
}

export function makeTurn(
  input: { requestId: string },
  overrides: Partial<AcpRuntimeTurn> = {},
): AcpRuntimeTurn {
  return {
    requestId: input.requestId,
    promptStarted: Promise.resolve(),
    events: (async function* () {})(),
    result: Promise.resolve({ status: "completed" }),
    cancel: vi.fn(async () => {}),
    closeStream: vi.fn(async () => {}),
    ...overrides,
  };
}

export function runtimeCommand(runtime: AcpxRuntime): AcpxAgentCommand {
  const registry: AcpRuntimeOptions["agentRegistry"] = Reflect.get(runtime, "scopedAgentRegistry");
  return registry.resolve("codex");
}

export function runtimeProcessLifecycle(runtime: AcpxRuntime) {
  const delegate = Reflect.get(runtime, "delegate");
  const options: AcpRuntimeOptions = Reflect.get(delegate, "options");
  const lifecycle = options.processLifecycle;
  if (!lifecycle?.onBeforeSpawn || !lifecycle.onSpawned || !lifecycle.onExit) {
    throw new Error("Expected runtime process lifecycle hooks");
  }
  return {
    onBeforeSpawn: lifecycle.onBeforeSpawn,
    onSpawned: lifecycle.onSpawned,
    onExit: lifecycle.onExit,
  };
}

export async function observeLaunch(
  runtime: AcpxRuntime,
  input: { sessionKey?: string; command?: AcpxAgentCommand; pid?: number } = {},
) {
  const lifecycle = runtimeProcessLifecycle(runtime);
  const parts = splitCommandParts(input.command ?? runtimeCommand(runtime));
  const launch: AcpProcessLaunch = {
    launchId: "fixture-launch",
    command: parts[0]!,
    args: parts.slice(1),
    cwd: "/tmp",
    scope: input.sessionKey
      ? { kind: "runtime-session", sessionKey: input.sessionKey }
      : { kind: "runtime-probe", agent: "codex" },
  };
  await lifecycle.onBeforeSpawn(launch);
  if (input.pid !== undefined) {
    await lifecycle.onSpawned({ ...launch, pid: input.pid, startedAt: new Date().toISOString() });
  }
}

export function makeLeaseStore() {
  const leases = new Map<string, Record<string, unknown>>();
  return {
    leases,
    store: {
      load: vi.fn(async (leaseId: string) => leases.get(leaseId) as never),
      listOpen: vi.fn(async () => Array.from(leases.values()) as never),
      save: vi.fn(async (lease: Record<string, unknown>) => {
        leases.set(String(lease.leaseId), lease);
      }),
      markState: vi.fn(async (leaseId: string, state: string) => {
        if (state === "closed" || state === "lost") {
          leases.delete(leaseId);
          return;
        }
        const lease = leases.get(leaseId);
        if (lease) {
          lease.state = state;
        }
      }),
    },
  };
}

export function makeLeasedRuntime(
  baseStore: TestSessionStore,
  leases: ReturnType<typeof makeLeaseStore>,
  cleanup?: AcpxProcessSystemFixture,
  command: AcpxAgentCommand = CODEX_ACP_WRAPPER_COMMAND,
  wrapperRoot = "/tmp/openclaw/acpx",
) {
  return makeRuntime(
    baseStore,
    {
      openclawGatewayInstanceId: "gateway-test",
      openclawProcessLeaseStore: leases.store,
      openclawWrapperRoot: wrapperRoot,
      agentRegistry: {
        resolve: (agent) => (agent === "codex" ? command : agent),
        list: () => ["codex"],
      },
    },
    { openclawProcessCleanup: cleanup },
  );
}
