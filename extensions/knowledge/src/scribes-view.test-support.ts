import { vi } from "vitest";
import type { Page } from "./page-context.js";
import { scribes } from "./scribes-view.js";

type Call = [string, Record<string, unknown> | undefined];
export const reviewJob = {
  id: "job-review",
  declarationKey: "knowledge:scribe:claim-consolidation",
  enabled: true,
  configRevision: "rev-7",
  sessionTarget: "session:s-review",
  schedule: { kind: "cron", expr: "45 3 * * 0" },
  failureAlert: { after: 2 },
  state: { lastRunStatus: "ok", lastRunAtMs: 1_793_000_000_000, nextRunAtMs: 1_793_090_000_000 },
};

export function installScribeDialogStub() {
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      this.open = false;
    },
  });
}

let gateways = 0;
export function fixture(world: {
  sessions?: Record<
    string,
    { key: string; sessionId?: string; displayName: string; archived?: boolean; status?: string }
  >;
  jobs?: unknown[];
  runRefusal?: string;
  signal?: AbortSignal;
  recoveryStorage?: Storage;
  history?: Record<string, unknown[]>;
  olderHistory?: { messages: unknown[]; olderCursor?: string };
  pendingInputs?: unknown[];
  inFlightRun?: { runId: string; startedAt: number };
  runs?: unknown[];
  missingTools?: string[];
  sourceTools?: Record<string, unknown>[];
  sourceSession?: string;
  members?: string[];
  canWrite?: boolean;
  canAdmin?: boolean;
  granola?: { installed: boolean; enabled: boolean; authorized?: boolean };
}) {
  installScribeDialogStub();
  const calls: Call[] = [];
  const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    calls.push([method, params]);
    switch (method) {
      case "plugins.list":
        return {
          plugins: world.sourceTools
            ? [
                {
                  id: "boards",
                  name: "Boards",
                  installed: true,
                  enabled: true,
                  mcpAuth: [...new Set(world.sourceTools.map((tool) => tool.mcpServer))].map(
                    (serverName) => ({ serverName, state: "authorized" }),
                  ),
                },
              ]
            : [],
        };
      case "plugins.recipes":
        return { recipes: [] };
      case "tools.effective":
        return {
          groups: [
            {
              tools:
                world.sourceSession && params?.sessionKey !== world.sourceSession
                  ? [
                      {
                        source: "mcp",
                        id: "weather__forecast",
                        pluginId: "weather",
                        tags: ["mcp:read-only:weather"],
                      },
                    ]
                  : world.sourceTools,
            },
          ],
        };
      case "sessions.create":
        return { key: await create() };
      case "cron.list":
        return {
          jobs: (world.jobs ?? []).filter(
            (job) =>
              !params?.agentId ||
              !job ||
              typeof job !== "object" ||
              !("effectiveAgentId" in job) ||
              job.effectiveAgentId === params.agentId,
          ),
          hasMore: false,
          nextOffset: null,
        };
      case "sessions.list": {
        if (typeof params?.search === "string") {
          const row = world.sessions?.[params.search];
          return { sessions: row ? [row] : [] };
        }
        return { sessions: [], count: 1, totalCount: params?.archived ? 1204 : 148 };
      }
      case "sessions.describe":
        return {
          session:
            Object.values(world.sessions ?? {}).find((row) => row.key === params?.key) ?? null,
        };
      case "chat.history":
        if (params?.cursor === "older") {
          return world.olderHistory;
        }
        return {
          olderCursor: world.olderHistory ? "older" : undefined,
          pendingInputs: { items: world.pendingInputs ?? [] },
          inFlightRun: world.inFlightRun,
          messages:
            typeof params?.sessionKey === "string"
              ? (world.history?.[params.sessionKey] ?? [])
              : [],
        };
      case "cron.history":
        return { messages: world.history?.[String(params?.runId)] ?? [] };
      case "cron.runs":
        return {
          entries: world.runs ?? [
            {
              ts: 1_793_000_000_000,
              status: "ok",
              summary: "Filed claims.\nScribe status: on — 9 filed · 2 pages created",
              model: "anthropic/claude",
            },
          ],
        };
      case "agents.files.list":
        return { files: [{ name: "MEMORY.md", missing: false, size: 8192 }] };
      case "chat.abort":
        return { ok: true, aborted: true, runIds: [params?.runId] };
      case "cron.run":
        if (world.runRefusal) {
          return { ok: true, ran: false, reason: world.runRefusal };
        }
        return { ok: true, enqueued: true, runId: "run-1" };
      case "cron.add":
        return { created: true, job: { id: "job-new", enabled: true, ...params, state: {} } };
      case "cron.update":
        return { id: params?.id, enabled: true, ...(params?.patch as object), state: {} };
      case "plugins.inspect": {
        const plugin = world.granola ?? { installed: false, enabled: false };
        return {
          plugin,
          ...(plugin.installed && plugin.enabled
            ? {
                mcpAuth: [
                  {
                    serverName: "granola",
                    state: plugin.authorized ? "authorized" : "requires-authorization",
                  },
                ],
              }
            : {}),
        };
      }
      default:
        return { ok: true };
    }
  });
  const create = vi.fn(async () => "agent:main:dock:new");
  const open = vi.fn();
  const connection = {
    connected: true,
    canRead: true,
    canWrite: world.canWrite ?? true,
    canAdmin: world.canAdmin ?? world.canWrite ?? true,
  };
  const basePath = `/gateway-${++gateways}`;
  const host = {
    signal: world.signal ?? new AbortController().signal,
    recoveryStorage: world.recoveryStorage,
    request,
    connection,
    sessions: { create, open, selectedKey: world.sourceSession ?? "agent:main:main", rows: [] },
    basePath,
    ui: { showToast: vi.fn() },
  };
  const load = vi.fn(async () => true);
  const scribesTab = document.createElement("button");
  const invoke = vi.fn();
  const preflight = vi.fn(async () => ({ missing: world.missingTools ?? [] }));
  const binding = world.members ? "named:team" : "agent:main";
  const ui = {
    feature: { invoke },
    base: { invoke: preflight },
    s: {
      context: { host },
      scribe: "",
      stoppingImports: new Set(),
      tab: "scribes",
      storesSnapshot: {
        agents: [{ id: "main", binding }],
        stores: [
          {
            binding,
            kind: world.members ? "named" : "isolated",
            label: "Team",
            owner: "main",
            members: world.members ?? ["main"],
          },
        ],
      },
    },
    live: () => true,
    viewedAgent: () => "main",
    displayName: (id: string) => (id === "main" ? "Main" : id),
    announce: vi.fn(),
    errorText: (error: unknown) => String(error),
    load,
    scribesTab,
  } as unknown as Page;
  const page = document.createElement("section");
  page.className = "knowledge-page";
  document.body.append(page);
  const render = async () => {
    const target = document.createElement("div");
    await scribes(ui, 1, target);
    page.replaceChildren(target);
    return target;
  };
  return { ui, calls, request, create, open, load, render, page, scribesTab, invoke, preflight };
}
export const reviewSession = {
  "Scribe · Knowledge Consolidation": {
    key: "s-review",
    sessionId: "sid",
    displayName: "Scribe · Knowledge Consolidation",
  },
};
export const buttonNamed = (root: ParentNode, text: string) =>
  [...root.querySelectorAll("button")].find((b) => b.textContent === text)!;
export const flush = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
