import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { listAgentEntriesWithSource } from "../agents/agent-roster.js";
import { containsEnvVarReference, resolveConfigEnvVars } from "../config/env-substitution.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveUserPath } from "../infra/home-dir.js";
import { formatConcreteConfigPath } from "../shared/dot-path.js";

export function isAnchoredCleanupPath(
  pathname: string,
  pathApi: Pick<typeof path, "isAbsolute" | "parse" | "sep"> = path,
): boolean {
  const value = pathname.trim();
  return (
    pathApi.isAbsolute(value) &&
    // A Windows root separator still borrows its drive from the caller.
    (pathApi.sep !== "\\" || pathApi.parse(value).root.length > 1)
  );
}

function invalidField(field: string, expected: string): never {
  throw new Error(
    `Cannot verify retained path field ${field}: expected ${expected}. Fix this configuration field before removing a workspace.`,
  );
}

function literalPath(value: unknown, field: string, stateRelative = false): string {
  if (typeof value !== "string") {
    return invalidField(field, "a path string");
  }
  const literal = containsEnvVarReference(value) ? undefined : resolveConfigEnvVars(value, {});
  return requirePathShape(literal, field, stateRelative);
}

function requirePathShape(
  literal: unknown,
  field: string,
  stateRelative: boolean,
  pathApi: Pick<typeof path, "isAbsolute" | "parse" | "sep"> = path,
): string {
  if (
    typeof literal !== "string" ||
    !literal.trim() ||
    (!isAnchoredCleanupPath(literal, pathApi) &&
      !(stateRelative && !/^~(?=$|[\\/])/.test(literal) && !pathApi.parse(literal).root))
  ) {
    throw new Error(
      `Cannot verify retained path ${field} from this process's environment or home. Set a literal ${stateRelative ? "state-relative or fully qualified" : "fully qualified"} path to the same existing location used by the Gateway's actual service or launch context. Do not infer it from this shell. Stop if that context is unknown.`,
    );
  }
  return literal;
}

export function assertExpandedSessionStorePath(
  store: string,
  pathApi: Pick<typeof path, "isAbsolute" | "parse" | "sep"> = path,
): void {
  // Expansion can introduce a Windows drive. Do not decode escaped env text again.
  requirePathShape(store, "session.store", true, pathApi);
}

function optionalRecord(value: unknown, field: string): Record<string, unknown> | undefined {
  if (value === undefined) {
    return undefined;
  }
  return isRecord(value) ? value : invalidField(field, "an object");
}

/** Admit only path facts independent of the cleanup process before inventory discovery. */
export function admitRetainedConfigPaths(config: OpenClawConfig) {
  const agents = optionalRecord(config.agents, "agents");
  const defaults = optionalRecord(agents?.defaults, "agents.defaults");
  if (
    defaults?.workspace !== undefined &&
    !(typeof defaults.workspace === "string" && !defaults.workspace.trim())
  ) {
    literalPath(defaults.workspace, "agents.defaults.workspace");
  }
  const entries = optionalRecord(agents?.entries, "agents.entries");
  for (const [id, value] of Object.entries(entries ?? {})) {
    optionalRecord(value, formatConcreteConfigPath(["agents", "entries", id]));
  }
  if (agents?.list !== undefined && !Array.isArray(agents.list)) {
    invalidField("agents.list", "an array");
  }
  if (Array.isArray(agents?.list)) {
    agents.list.forEach((entry, index) => optionalRecord(entry, `agents.list[${index}]`));
  }
  for (const { entry, source } of listAgentEntriesWithSource(config)) {
    const field =
      source.kind === "entries"
        ? formatConcreteConfigPath(["agents", "entries", source.key])
        : `agents.list[${source.index}]`;
    for (const key of ["agentDir", "workspace"] as const) {
      const value = entry[key];
      if (value !== undefined && !(typeof value === "string" && !value.trim())) {
        literalPath(value, `${field}.${key}`);
      }
    }
  }
  const plugins = optionalRecord(config.plugins, "plugins");
  const load = optionalRecord(plugins?.load, "plugins.load");
  if (load?.paths !== undefined) {
    if (!Array.isArray(load.paths)) {
      invalidField("plugins.load.paths", "an array of paths");
    }
    load.paths.forEach((value, index) => {
      const field = `plugins.load.paths[${index}]`;
      if (typeof value !== "string") {
        invalidField(field, "a path string");
      }
      if (value.trim()) {
        literalPath(value, field);
      }
    });
  }
  const session = optionalRecord(config.session, "session");
  const store =
    session?.store === undefined || session.store === ""
      ? undefined
      : literalPath(session.store, "session.store", true);
  const templatedStore = store?.includes("{agentId}") === true;
  if (store === undefined || templatedStore) {
    const stable = (value: unknown, field: string) => {
      if (value === undefined) {
        return;
      }
      if (typeof value !== "string") {
        invalidField(field, "an agent selector string");
      }
      if (templatedStore && containsEnvVarReference(value)) {
        throw new Error(
          `Cannot verify retained session template selector ${field}. Pin the same literal agent selection used by the Gateway before removing a workspace.`,
        );
      }
    };
    // These are the selectors consumed by listConfiguredSessionStoreAgentIds.
    // Default stores consume ids too; fixed families scan every owner without them.
    const acp = optionalRecord(config.acp, "acp");
    stable(acp?.defaultAgent, "acp.defaultAgent");
    if (acp?.allowedAgents !== undefined && !Array.isArray(acp.allowedAgents)) {
      invalidField("acp.allowedAgents", "an array");
    }
    if (Array.isArray(acp?.allowedAgents)) {
      acp.allowedAgents.forEach((id, index) => stable(id, `acp.allowedAgents[${index}]`));
    }
    for (const { entry, source } of listAgentEntriesWithSource(config)) {
      const field =
        source.kind === "entries"
          ? formatConcreteConfigPath(["agents", "entries", source.key])
          : `agents.list[${source.index}]`;
      if (source.kind === "list") {
        stable(entry.id, `${field}.id`);
      }
      const runtime = optionalRecord(entry.runtime, `${field}.runtime`);
      stable(runtime?.type, `${field}.runtime.type`);
      if (runtime?.type === "acp") {
        const runtimeAcp = optionalRecord(runtime.acp, `${field}.runtime.acp`);
        stable(runtimeAcp?.agent, `${field}.runtime.acp.agent`);
      }
    }
  }
  return { sessionStore: store, secretPaths: listRetainedSecretFileProviderPaths(config) };
}

export function listRetainedSecretFileProviderPaths(
  config: Pick<OpenClawConfig, "secrets">,
): string[] {
  const invalid = (field: string, expected: string): never => {
    throw new Error(
      `Cannot verify retained secret provider field ${field}: expected ${expected}. Fix this configuration field before removing a workspace.`,
    );
  };
  if (config.secrets === undefined) {
    return [];
  }
  if (!isRecord(config.secrets)) {
    return invalid("secrets", "an object");
  }
  const providers = config.secrets.providers;
  if (providers === undefined) {
    return [];
  }
  if (!isRecord(providers)) {
    return invalid("secrets.providers", "an object");
  }
  return Object.entries(providers).flatMap(([name, provider]) => {
    const field = formatConcreteConfigPath(["secrets", "providers", name]);
    if (!isRecord(provider)) {
      return invalid(field, "a provider object");
    }
    if (typeof provider.source !== "string") {
      return invalid(`${field}.source`, "a provider source string");
    }
    // Inspect authored discriminators even when the CLI materializes another kind.
    // Gateway-specific substitutions cannot establish retained file ownership.
    if (containsEnvVarReference(provider.source)) {
      throw new Error(
        `Cannot verify retained secret provider ${field}.source with environment substitutions. Use a literal provider source matching the same type in the Gateway's actual service or launch environment; for a file provider, pin the same existing file too. Do not infer either from this shell. Stop if the Gateway context is unknown.`,
      );
    }
    if (provider.source === "env" || provider.source === "exec" || provider.source === "store") {
      return [];
    }
    if (provider.source !== "file") {
      return invalid(`${field}.source`, "file, env, exec, or store");
    }
    if (typeof provider.path !== "string") {
      return invalid(`${field}.path`, "a file path string");
    }
    return [resolveUserPath(literalPath(provider.path, `${field}.path`))];
  });
}
