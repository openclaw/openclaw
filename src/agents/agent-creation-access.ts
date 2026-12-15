import type { AgentsCreateParams } from "@openclaw/gateway-protocol";
import { isRecord, omitUndefinedFields } from "@openclaw/normalization-core/record-coerce";
import { z } from "zod";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readAgentConfigEntry } from "./agent-scope-config.js";
import { PROFILE_OPTIONS } from "./core-tool-facts.js";

export class AgentCreationAccessError extends Error {}
function refuse(key: string): never {
  throw new AgentCreationAccessError(
    `Cannot inherit ${key}; create restricted and configure explicitly.`,
  );
}
const defined = (v: unknown) => (isRecord(v) ? omitUndefinedFields({ ...v }) : v);
const strict = <T extends z.ZodRawShape>(shape: T) =>
  z.preprocess(defined, z.strictObject(shape)).optional();
const attended = z.enum(["read-only", "guarded"]).default("read-only");
const sandbox = strict({ mode: z.literal("off").optional() });
const tools = strict({
  profile: z.enum(PROFILE_OPTIONS.map((p) => p.id)).optional(),
  exec: strict({ mode: z.enum(["deny", "ask"]) }),
  fs: strict({ workspaceOnly: z.literal(true) }),
});
function check<T extends z.ZodType>(schema: T, value: unknown, path: string): z.output<T> {
  const result = schema.safeParse(value);
  if (result.success) {
    return result.data;
  }
  const issues = result.error.issues;
  const issue = issues.find((i) => i.code === "unrecognized_keys") ?? issues[0]!;
  const keys = issue.code === "unrecognized_keys" ? issue.keys.slice(0, 1) : [];
  return refuse([path, ...issue.path, ...keys].join("."));
}
export function creationAccess(cfg: OpenClawConfig, preset: AgentsCreateParams["accessPreset"]) {
  if (preset === undefined) {
    return undefined;
  }
  if (preset === "restricted") {
    return {
      tools: { profile: "minimal", exec: { mode: "deny" } },
      newSessionPermissionMode: "read-only",
    } as const;
  }
  const root = "agents.entries.main";
  const main = readAgentConfigEntry(cfg, "main") ?? refuse(root);
  if (Reflect.get(cfg.agents?.defaults ?? {}, "tools") !== undefined) {
    refuse("agents.defaults.tools");
  }
  check(sandbox, cfg.agents?.defaults?.sandbox, "agents.defaults.sandbox");
  check(sandbox, main.sandbox, root + ".sandbox");
  const fleet = check(tools, cfg.tools, "tools");
  const agent = check(tools, main.tools, root + ".tools");
  const profile = agent?.profile ?? fleet?.profile ?? refuse("tools.profile");
  const exec = agent?.exec ?? fleet?.exec ?? { mode: "deny" as const };
  const mode = check(attended, main.newSessionPermissionMode, root + ".newSessionPermissionMode");
  return { tools: { profile, fs: { workspaceOnly: true }, exec }, newSessionPermissionMode: mode };
}
