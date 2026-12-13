import type { AgentsCreateParams } from "@openclaw/gateway-protocol";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { AgentToolsConfig } from "../config/types.tools.js";
import { applyExecPolicyLayer } from "../infra/exec-policy.js";
import { hasAgentRosterProperty, readAgentConfigEntry } from "./agent-scope-config.js";
import { resolveEffectiveToolPolicy } from "./agent-tools.policy.js";

export class AgentCreationAccessError extends Error {}

function refuse(key: string): never {
  throw new AgentCreationAccessError(
    `Cannot inherit main's working access: ${key} is missing or not portable. Choose restricted or configure the new agent separately.`,
  );
}

function checkKeys(obj: object | undefined, prefix: string, allowed: string[]) {
  for (const [key, value] of Object.entries(obj ?? {})) {
    if (value !== undefined && !allowed.includes(key)) {
      refuse(`${prefix}.${key}`);
    }
  }
}

export function creationAccess(config: OpenClawConfig, preset: AgentsCreateParams["accessPreset"]) {
  if (!preset) {
    return undefined;
  }
  if (preset === "restricted") {
    return {
      tools: { profile: "minimal", exec: { mode: "deny" } },
      newSessionPermissionMode: "read-only",
    } as const;
  }
  const main = readAgentConfigEntry(config, "main");
  if (!main) {
    refuse("agents.entries.main");
  }
  const defaults = config.agents?.defaults;
  for (const [path, sandbox] of [
    ["agents.defaults.sandbox", defaults?.sandbox],
    ["main.sandbox", main.sandbox],
  ] as const) {
    checkKeys(sandbox, path, ["mode"]);
    if (sandbox?.mode && sandbox.mode !== "off") {
      refuse(`${path}.mode`);
    }
  }
  const legacy = !hasAgentRosterProperty(config)
    ? (defaults as { tools?: AgentToolsConfig } | undefined)?.tools
    : undefined;
  const local = main.tools ?? legacy;
  if (!main.tools && legacy?.exec) {
    refuse("agents.defaults.tools.exec");
  }
  checkKeys(local, "main.tools", ["profile", "allow", "deny", "fs", "exec"]);
  for (const [path, tools] of [
    ["tools", config.tools],
    ["main.tools", local],
  ] as const) {
    if (tools?.toolsBySender) {
      refuse(`${path}.toolsBySender`);
    }
    if (tools?.byProvider) {
      refuse(`${path}.byProvider`);
    }
    checkKeys(tools?.fs, `${path}.fs`, ["workspaceOnly"]);
    if (tools?.fs?.workspaceOnly !== undefined && tools.fs.workspaceOnly !== true) {
      refuse(`${path}.fs.workspaceOnly`);
    }
    const exec = tools?.exec;
    checkKeys(exec, `${path}.exec`, ["mode", "security", "ask"]);
    if (exec?.mode !== undefined && !["deny", "ask"].includes(exec.mode)) {
      refuse(`${path}.exec.mode`);
    }
    if (exec?.security !== undefined && !["deny", "allowlist"].includes(exec.security)) {
      refuse(`${path}.exec.security`);
    }
    if (exec?.ask !== undefined && !["on-miss", "always"].includes(exec.ask)) {
      refuse(`${path}.exec.ask`);
    }
  }
  const mode = main.newSessionPermissionMode;
  if (mode && mode !== "read-only" && mode !== "guarded") {
    refuse("main.newSessionPermissionMode");
  }
  const { profile } = resolveEffectiveToolPolicy({ config, agentId: "main" });
  if (!profile) {
    refuse("tools.profile");
  }
  const effective = applyExecPolicyLayer(
    applyExecPolicyLayer({ security: "full" as const, ask: "off" as const }, config.tools?.exec),
    main.tools?.exec,
  );
  if (!effective.mode && (effective.security === "full" || effective.ask === "off")) {
    refuse("tools.exec");
  }
  const exec = effective.mode
    ? { mode: effective.mode }
    : { security: effective.security, ask: effective.ask };
  return {
    tools: structuredClone({
      profile,
      ...(local?.allow ? { allow: local.allow } : {}),
      ...(local?.deny ? { deny: local.deny } : {}),
      fs: { workspaceOnly: true },
      exec,
    }),
    ...(mode ? { newSessionPermissionMode: mode } : {}),
  };
}
