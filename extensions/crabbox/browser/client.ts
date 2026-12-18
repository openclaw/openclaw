import type { EnvironmentsListResult, ToolsInvokeResult } from "@openclaw/gateway-protocol";
import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { describeAction } from "../src/console/catalog.js";
import { scalar, leaseView, record } from "../src/console/lease.js";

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

export async function loadMachines(request: Request) {
  const response = await request<EnvironmentsListResult>("environments.list", {});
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
  if (result.isError === true || data.ok === false) {
    throw new Error(
      scalar(data.error || data.stderr || lines.join("\n") || "Crabbox command failed."),
    );
  }
  return Object.keys(data).length ? data : { output: lines.join("\n") };
}

export function submitSession(request: Request, target: Target, args: Params) {
  return invoke(request, target, "crabbox", args);
}
export function submitCli(request: Request, target: Target, args: Params) {
  const name = ["recent", "get", "cancel"].includes(scalar(args.action))
    ? "crabbox_activity"
    : ["catalog", "describe", "help"].includes(scalar(args.action))
      ? "crabbox_guide"
      : describeAction(args.action).tool;
  return invoke(request, target, name, args);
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
