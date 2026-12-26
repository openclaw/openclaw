import type { EnvironmentsListResult, ToolsInvokeResult } from "@openclaw/gateway-protocol";
import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import {
  extractCandidateProviders,
  listAcrossProviders,
  scalar,
  leaseView,
  record,
  type Machine,
} from "../console-shared.js";
import { compareGeneration } from "./session-generation.js";

export type Target = { sessionKey: string; agentId?: string };
export type Request = ControlUiHost["request"];
export type Params = Record<string, unknown>;
export type Inventory = Awaited<ReturnType<typeof loadMachines>>;
export function boundTarget(host: ControlUiHost, bound?: Target): Target {
  if (bound) {
    return bound;
  }
  const sessionKey = host.sessions.selectedKey;
  const agentId = sessionKey?.match(/^agent:([^:]+):/u)?.[1];
  return { sessionKey, agentId };
}

async function attachedEnvironment(request: Request, target: Target, sessionId?: string) {
  const status = await request("environments.session.status", target).catch(() => undefined);
  if (!record(status) || status.closed !== false) {
    return undefined;
  }
  const { attachment, environment } = status;
  if (!record(attachment) || !record(environment)) {
    return undefined;
  }
  const { sessionId: attachedId, environmentId } = attachment;
  return typeof attachedId === "string" &&
    attachedId &&
    compareGeneration({ sessionId }, { sessionId: attachedId }) === "match" &&
    environmentId === environment.id &&
    record(environment.worker) &&
    environment.worker.providerId === "crabbox"
    ? environmentId
    : undefined;
}

export async function loadMachines(request: Request, target?: Target, sessionId?: string) {
  const response = await request<EnvironmentsListResult>("environments.list", {});
  const attached =
    target?.sessionKey && response.environments.some((env) => env.worker?.providerId === "crabbox")
      ? await attachedEnvironment(request, target, sessionId)
      : undefined;
  const machines = response.environments.flatMap((env) => {
    const worker = env.worker;
    if (worker?.providerId !== "crabbox") {
      return [];
    }
    return [
      {
        ...leaseView({
          id: env.id,
          slug: env.label || worker.leaseId || worker.profileId,
          provider: worker.providerId,
          state: worker.state,
          target: env.platform,
          machineClass: worker.profileId,
        }),
        environmentId: env.id,
        attached: env.id === attached,
        leaseId: worker.leaseId,
      },
    ];
  });
  const profiles =
    response.profiles?.filter(
      (p) => p.providerId === "crabbox" && response.dispatchableProfileIds?.includes(p.id),
    ) ?? [];
  return { machines, profiles };
}

export function activeWorker(state: string) {
  return /^(active|ready|running|online|attached)$/iu.test(state);
}
export function mergeMachines(workers: Inventory["machines"], leases: Machine[]): Machine[] {
  const byLease = new Map(leases.map((lease) => [lease.id, lease]));
  const managed = new Set(workers.map((worker) => worker.leaseId).filter(Boolean));
  return [
    ...workers.map((worker) => {
      const lease = worker.leaseId ? byLease.get(worker.leaseId) : undefined;
      return lease
        ? {
            ...worker,
            createdAt: lease.createdAt || worker.createdAt,
            expiresAt: lease.expiresAt || worker.expiresAt,
          }
        : worker;
    }),
    ...leases.filter((lease) => !managed.has(lease.id)),
  ];
}

export async function invoke(
  request: Request,
  target: Target,
  name: string,
  args: Params,
): Promise<Params> {
  if (!target.sessionKey?.trim()) {
    throw new Error("Select a session before running Crabbox tools.");
  }
  const response = await request<ToolsInvokeResult>("tools.invoke", {
    sessionKey: target.sessionKey,
    ...(target.agentId ? { agentId: target.agentId } : {}),
    name,
    args,
    confirm: true,
  });
  if (!response.ok) {
    throw new Error(response.error?.message || "Crabbox tool unavailable.");
  }
  const result = response.output;
  if (!record(result)) {
    throw new Error("Missing Crabbox tool result.");
  }
  const data = record(result.details) ? result.details : {};
  const lines = Array.isArray(result.content)
    ? result.content.flatMap((c) => (record(c) && typeof c.text === "string" ? [c.text] : []))
    : [];
  const completed =
    typeof data.operationId === "string" &&
    (data.state === "failed" || data.state === "timed_out" || data.state === "cancelled");
  if (result.isError === true || (data.ok === false && !completed)) {
    throw new Error(
      scalar(data.error || data.stderr || lines.join("\n") || "Crabbox command failed."),
    );
  }
  return Object.keys(data).length ? data : { output: lines.join("\n") };
}

export function submitSession(request: Request, target: Target, args: Params) {
  return invoke(request, target, "crabbox", args);
}
export async function collectionPayload(
  ui: { current: () => boolean; call: (input: Params) => Promise<Params> },
  input: Params,
  key: string,
): Promise<{ rows: Params[]; providers?: string[]; fallbackFrom?: string }> {
  let part = await ui.call(input);
  const operationId = part.operationId;
  let data = part.data ?? part[key];
  const chunks: string[] = [];
  let offset = 0;
  for (;;) {
    if (part.ok === false) {
      throw new Error(scalar(part.stderr || part.error || "Crabbox command failed."));
    }
    if (part.droppedBytes) {
      throw new Error(
        "Output truncated. Narrow the query or increase the configured output limit.",
      );
    }
    chunks.push(scalar(part.stdout ?? part.output));
    if (part.nextOffset === undefined) {
      break;
    }
    const next = part.nextOffset;
    if (
      !ui.current() ||
      typeof operationId !== "string" ||
      typeof next !== "number" ||
      !Number.isSafeInteger(next) ||
      next <= offset ||
      chunks.length > 200
    ) {
      throw new Error("Incomplete Crabbox inventory. Refresh and try again.");
    }
    offset = next;
    part = await ui.call({ action: "get", operationId, offset });
  }
  if (data === undefined && chunks[0]) {
    data = JSON.parse(chunks.join(""));
  }
  const providers =
    record(data) && Array.isArray(data.providers)
      ? data.providers.filter((item): item is string => typeof item === "string" && Boolean(item))
      : undefined;
  const fallbackFrom =
    record(data) && typeof data.fallbackFrom === "string" && data.fallbackFrom
      ? data.fallbackFrom
      : undefined;
  const rows = record(data) ? (data[key] ?? data.machines) : data;
  if (!Array.isArray(rows) || !rows.every(record)) {
    throw new Error("Unexpected collection from the Crabbox CLI.");
  }
  return {
    rows,
    ...(providers?.length ? { providers } : {}),
    ...(fallbackFrom ? { fallbackFrom } : {}),
  };
}

export async function collection(
  ui: { current: () => boolean; call: (input: Params) => Promise<Params> },
  input: Params,
  key: string,
) {
  return (await collectionPayload(ui, input, key)).rows;
}

export async function listAvailableLeases(
  ui: { current: () => boolean; call: (input: Params) => Promise<Params> },
  options: { exclude?: readonly (string | undefined)[]; signal?: AbortSignal } = {},
): Promise<{ rows: Params[]; providers: string[] } | undefined> {
  if (!ui.current()) {
    return undefined;
  }
  const [history, claims, brokerAuthenticated] = await Promise.all([
    collection(ui, { action: "history", limit: 25 }, "runs").catch(() => undefined),
    collection(ui, { action: "claims list" }, "claims").catch(() => undefined),
    ui
      .call({ action: "whoami" })
      .then((res) => res.ok !== false)
      .catch(() => false),
  ]);
  if (!ui.current()) {
    return undefined;
  }
  const providers = brokerAuthenticated
    ? await collection(ui, { action: "providers" }, "providers").catch(() => undefined)
    : undefined;
  if (!ui.current()) {
    return undefined;
  }
  const candidates = extractCandidateProviders({
    history,
    claims,
    providers,
    brokerAuthenticated,
    exclude: options.exclude,
  });
  const merged = await listAcrossProviders(
    candidates,
    async (provider) => {
      if (!ui.current()) {
        return undefined;
      }
      return (await collectionPayload(ui, { action: "list", provider }, "leases")).rows;
    },
    { signal: options.signal },
  );
  if (!merged) {
    return undefined;
  }
  return { rows: merged.leases, providers: merged.providers };
}

export function leaseActions(mode: string, state: string) {
  return mode === "guarded"
    ? ["inspect", "status"]
    : [
        "inspect",
        "status",
        "exec",
        "run",
        "extend",
        state === "paused" ? "resume" : "pause",
        "stop",
      ];
}

export function parseVector(value: string): string[] {
  const str = value.trim();
  if (!str) {
    return [];
  }
  if (str.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(str);
    } catch {
      throw new Error("Use a JSON array of strings or a quoted argument list.");
    }
    if (!Array.isArray(parsed) || !parsed.every((v: unknown) => typeof v === "string")) {
      throw new Error("Each argument must be a string.");
    }
    return parsed;
  }
  const out: string[] = [];
  let token = "",
    quote = "",
    escape = false,
    active = false;
  for (const c of str) {
    if (escape) {
      token += c;
      escape = false;
      continue;
    }
    if (c === "\\" && quote !== "'") {
      escape = true;
      active = true;
      continue;
    }
    if (quote) {
      if (c === quote) {
        quote = "";
      } else {
        token += c;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      active = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (active) {
        out.push(token);
      }
      token = "";
      active = false;
      continue;
    }
    active = true;
    token += c;
  }
  if (quote || escape) {
    throw new Error("Finish the quoted argument or escape.");
  }
  if (active) {
    out.push(token);
  }
  return out;
}

export type Launch = { profileId: string; machineClass?: string; os?: string };
export async function dispatchProfile(
  request: Request,
  target: Target,
  inventory: Inventory,
  choice: Launch,
) {
  if (!target.sessionKey?.trim()) {
    throw new Error("Select a saved session before dispatching.");
  }
  if (!inventory.profiles.some((p) => p.id === choice.profileId)) {
    throw new Error("Select a profile available to your role.");
  }
  return request("sessions.dispatch", {
    key: target.sessionKey,
    ...(target.agentId ? { agentId: target.agentId } : {}),
    profileId: choice.profileId,
    ...(choice.machineClass ? { machineClass: choice.machineClass } : {}),
    ...(choice.os ? { os: choice.os } : {}),
  });
}
