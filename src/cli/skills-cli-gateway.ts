// Gateway-first routing for `openclaw skills ...` commands: the running Gateway owns skill
// state, and the CLI reads or writes locally only when no Gateway owns it.
import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../packages/gateway-protocol/src/client-info.js";
import { tryResolveLegacyCompatibilityAgentId } from "../agents/agent-scope-config.js";
import {
  resolveAgentIdByWorkspacePath,
  resolveAgentWorkspaceDir,
  resolveConfiguredAgentId,
  resolveDefaultAgentId,
} from "../agents/agent-scope.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import { resolveGatewayPort } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeAgentIdStrict } from "../routing/session-key.js";
import { canFallbackToImplicitLocalGateway } from "./gateway-rpc.js";

const GATEWAY_SKILLS_STATUS_TIMEOUT_MS = 1_500;
const GATEWAY_SKILLS_OFFLINE_LOCK_TIMEOUT_MS = 250;
const GATEWAY_SKILLS_MUTATION_TIMEOUT_MS = 30_000;

type ResolveSkillsWorkspaceOptions = {
  agentId?: string;
  config?: OpenClawConfig;
  useSystemAgent?: boolean;
};

export type ResolvedSkillsWorkspace = Awaited<ReturnType<typeof resolveSkillsWorkspace>>;
export type SkillsRequestTarget = Pick<ResolvedSkillsWorkspace, "config" | "agentId">;

export async function callSkillsGateway<T>(params: {
  config: ResolvedSkillsWorkspace["config"];
  method: string;
  params: Record<string, unknown>;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<T> {
  const { callGateway } = await import("../gateway/call.js");
  return await callGateway<T>({
    timeoutMs: GATEWAY_SKILLS_STATUS_TIMEOUT_MS,
    clientName: GATEWAY_CLIENT_NAMES.CLI,
    mode: GATEWAY_CLIENT_MODES.CLI,
    ...params,
  });
}

export function normalizeExplicitAgentId(agentId?: string): string | undefined {
  const normalizedAgentId = agentId?.trim();
  if (agentId !== undefined && !normalizedAgentId) {
    throw new Error("--agent must not be blank");
  }
  if (!normalizedAgentId) {
    return undefined;
  }
  const canonical = normalizeAgentIdStrict(normalizedAgentId);
  return canonical.ok ? canonical.value : normalizedAgentId;
}

export async function resolveSkillsWorkspace(options?: ResolveSkillsWorkspaceOptions) {
  // Prefer explicit --agent, then infer from cwd, then fall back to configured default agent.
  const config = options?.config ?? (await captureRuntimeConfigAsyncReader()());
  const explicitAgentId = normalizeExplicitAgentId(options?.agentId);
  const inferredAgentId = explicitAgentId
    ? undefined
    : resolveAgentIdByWorkspacePath(config, process.cwd());
  const agentId = explicitAgentId
    ? resolveConfiguredAgentId(config, explicitAgentId)
    : (inferredAgentId ??
      (options?.useSystemAgent && config.agents?.ownership === "explicit"
        ? tryResolveLegacyCompatibilityAgentId(config)
        : undefined) ??
      resolveDefaultAgentId(config, { surface: "the skills command", hint: "Pass --agent <id>." }));
  return {
    config,
    agentId,
    workspaceDir: resolveAgentWorkspaceDir(config, agentId),
  };
}

/**
 * The selected Gateway owns remote agent selection. Only an implicit local target may
 * resolve a workspace and fall back there; mutations never replay after dispatch.
 */
export async function routeSkillsCliRequest<T>(params: {
  agentId?: string;
  method: string;
  params: Record<string, unknown>;
  mutation: boolean;
  loadLocal: (workspace: SkillsRequestTarget) => Promise<T>;
}): Promise<T> {
  const config = await captureRuntimeConfigAsyncReader()();
  const request = (agentId?: string) =>
    callSkillsGateway<T>({
      config,
      method: params.method,
      params: agentId === undefined ? params.params : { agentId, ...params.params },
      ...(params.mutation ? { timeoutMs: GATEWAY_SKILLS_MUTATION_TIMEOUT_MS } : {}),
    });
  const { isImplicitLocalGatewayTarget } = await import("../gateway/call.js");
  if (!(await isImplicitLocalGatewayTarget({ config }))) {
    if (params.agentId === undefined) {
      return request();
    }
    const explicit = normalizeAgentIdStrict(params.agentId);
    if (!explicit.ok) {
      throw new Error(params.agentId.trim() ? "Invalid --agent id" : "--agent must not be blank");
    }
    return request(explicit.value);
  }
  const workspace = await resolveSkillsWorkspace({ config, agentId: params.agentId });
  const loadLocal = () => params.loadLocal(workspace);
  if (params.mutation) {
    const { acquireGatewayLock } = await import("../infra/gateway-lock.js");
    const lock = await acquireGatewayLock({
      allowInTests: true,
      port: resolveGatewayPort(config, process.env),
      role: "sqlite-maintenance",
      timeoutMs: GATEWAY_SKILLS_OFFLINE_LOCK_TIMEOUT_MS,
    }).catch(() => undefined);
    if (!lock) {
      return request(workspace.agentId);
    }
    try {
      return await lock.run(loadLocal);
    } finally {
      await lock.release();
    }
  }
  try {
    return await request(workspace.agentId);
  } catch (error) {
    if (!(await canFallbackToImplicitLocalGateway({ config, error }))) {
      throw error;
    }
    return loadLocal();
  }
}
