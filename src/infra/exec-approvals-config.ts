import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import {
  normalizeOptionalLowercaseString,
  readStringValue,
} from "@openclaw/normalization-core/string-coerce";
import { z } from "zod";
import { resolveStateDir } from "../config/state-dir.js";
import { LEGACY_IMPLICIT_AGENT_ID } from "../routing/session-key.js";
import type {
  ExecApprovalsAgent,
  ExecApprovalsDefaults,
  ExecApprovalsFile,
  ExecAsk,
  ExecSecurity,
} from "./exec-approvals-core.js";
import type { ExecAllowlistEntry } from "./exec-approvals.types.js";
import { resolveHomeRelativePath } from "./home-dir.js";

const execSecuritySchema = z.enum(["allowlist", "full", "deny"]);
const execAskSchema = z.enum(["always", "off", "on-miss"]);
const persistedExecApprovalPolicySchema = z.looseObject({
  security: execSecuritySchema.optional(),
  ask: execAskSchema.optional(),
  askFallback: execSecuritySchema.optional(),
  autoAllowSkills: z.boolean().optional(),
  allowAlways: z.boolean().optional(),
});
function normalizePersistedAllowlistSource(value: string): "allow-always" | undefined {
  return value === "allow-always" ? value : undefined;
}
const persistedExecAllowlistEntrySchema = z.looseObject({
  pattern: z.string().refine((value) => value.trim().length > 0),
  id: z.string().min(1),
  source: z.literal("allow-always").optional(),
  commandText: z.never().optional(),
  argPattern: z.string().optional(),
  lastUsedAt: z.number().finite().optional(),
  lastUsedCommand: z.string().optional(),
  lastResolvedPath: z.string().optional(),
});
const legacyExecAllowlistEntrySchema = z
  .union([
    z.string().trim().min(1),
    persistedExecAllowlistEntrySchema.extend({
      id: z.string().optional(),
      source: z.string().transform(normalizePersistedAllowlistSource).optional(),
      commandText: z.string().optional(),
    }),
  ])
  .transform((value): ExecAllowlistEntry =>
    typeof value === "string" ? { pattern: value } : value,
  );
function createExecApprovalsSchema(allowlistEntry: z.ZodType<ExecAllowlistEntry>, legacy: boolean) {
  const agentSchema = persistedExecApprovalPolicySchema.extend({
    allowlist: z.array(allowlistEntry).optional(),
    mcpTools: z
      .array(
        z.looseObject({
          server: z.string().refine((value) => value.trim().length > 0),
          tool: z.string().refine((value) => value.trim().length > 0),
          source: z.literal("allow-always"),
          addedAt: z.number().finite().nonnegative(),
          lastUsedAt: z.number().finite().nonnegative().optional(),
        }),
      )
      .optional(),
  });
  const agentsSchema = z
    .unknown()
    .refine((value) => !isRecord(value) || !Object.hasOwn(value, "__proto__"))
    .pipe(z.record(z.string(), agentSchema))
    .refine((value) => legacy || !Object.hasOwn(value, "default"));
  return z.looseObject({
    version: z.literal(1),
    socket: z
      .looseObject({
        path: z.string().optional(),
        token: z.string().optional(),
      })
      .optional(),
    defaults: persistedExecApprovalPolicySchema.optional(),
    agents: agentsSchema.optional(),
  });
}
const persistedExecApprovalsSchema = createExecApprovalsSchema(
  persistedExecAllowlistEntrySchema,
  false,
);
const trimmedExecSecuritySchema = z
  .string()
  .transform((value) => value.trim())
  .pipe(execSecuritySchema);
const trimmedExecAskSchema = z
  .string()
  .transform((value) => value.trim())
  .pipe(execAskSchema);
const authoredExecApprovalPolicySchema = z.looseObject({
  security: trimmedExecSecuritySchema.optional(),
  ask: trimmedExecAskSchema.optional(),
  askFallback: trimmedExecSecuritySchema.optional(),
  autoAllowSkills: z.boolean().optional(),
  allowAlways: z.boolean().optional(),
});
const authoredExecAllowlistEntrySchema = z
  .union([
    z.string().trim().min(1),
    z.looseObject({
      pattern: z.string().refine((value) => value.trim().length > 0),
      id: z.string().min(1).optional(),
      source: z.literal("allow-always").optional(),
      commandText: z.string().optional(),
      argPattern: z.string().optional(),
      lastUsedAt: z.number().finite().optional(),
      lastUsedCommand: z.string().optional(),
      lastResolvedPath: z.string().optional(),
    }),
  ])
  .transform((value): ExecAllowlistEntry =>
    typeof value === "string" ? { pattern: value } : value,
  );
const authoredExecApprovalsSchema = z.looseObject({
  version: z.literal(1),
  socket: z
    .looseObject({
      path: z.string().optional(),
      token: z.string().optional(),
    })
    .optional(),
  defaults: authoredExecApprovalPolicySchema.optional(),
  agents: z
    .unknown()
    .refine((value) => !isRecord(value) || !Object.hasOwn(value, "__proto__"))
    .pipe(
      z.record(
        z.string(),
        authoredExecApprovalPolicySchema.extend({
          allowlist: z.array(authoredExecAllowlistEntrySchema).optional(),
          mcpTools: z
            .array(
              z.looseObject({
                server: z.string().refine((value) => value.trim().length > 0),
                tool: z.string().refine((value) => value.trim().length > 0),
                source: z.literal("allow-always"),
                addedAt: z.number().finite().nonnegative(),
                lastUsedAt: z.number().finite().nonnegative().optional(),
              }),
            )
            .optional(),
        }),
      ),
    )
    .refine((value) => !Object.hasOwn(value, "default"))
    .optional(),
});
const legacyExecApprovalsSchema = createExecApprovalsSchema(legacyExecAllowlistEntrySchema, true);
export const LEGACY_EXEC_APPROVALS_DIAGNOSTIC =
  "Legacy exec approval policy requires Doctor repair";
export const LEGACY_DEFAULT_EXEC_APPROVALS_AGENT_ERROR =
  "Exec approvals no longer accept agents.default. Use agents.main.";

export function getLegacyExecApprovalsAgentError(file: { agents?: unknown }): string | undefined {
  return isRecord(file.agents) && Object.hasOwn(file.agents, "default")
    ? LEGACY_DEFAULT_EXEC_APPROVALS_AGENT_ERROR
    : undefined;
}

export const DEFAULT_SECURITY: ExecSecurity = "full";
export const DEFAULT_ASK: ExecAsk = "off";
export const DEFAULT_EXEC_APPROVAL_ASK_FALLBACK: ExecSecurity = "deny";
export const DEFAULT_AUTO_ALLOW_SKILLS = false;
export const DEFAULT_ALLOW_ALWAYS = true;
const EXEC_APPROVALS_FILE = "exec-approvals.json";
const EXEC_APPROVALS_SOCKET = "exec-approvals.sock";
function resolveExecApprovalsStateDir(env: NodeJS.ProcessEnv = process.env): {
  path: string;
  displayPath: string;
} {
  const override = env.OPENCLAW_STATE_DIR?.trim();
  if (override) {
    const resolved = resolveHomeRelativePath(override, { env });
    return {
      path: resolved,
      displayPath: resolved,
    };
  }
  const stateDir = resolveStateDir(env);
  return {
    path: stateDir,
    displayPath: env.OPENCLAW_HOME?.trim() ? stateDir : `~/${path.basename(stateDir)}`,
  };
}

export function resolveExecApprovalsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveExecApprovalsStateDir(env).path, EXEC_APPROVALS_FILE);
}

export function resolveExecApprovalsSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveExecApprovalsStateDir(env).path, EXEC_APPROVALS_SOCKET);
}

export function resolveExecApprovalsDisplayPath(env: NodeJS.ProcessEnv = process.env): string {
  const stateDir = resolveExecApprovalsStateDir(env).displayPath;
  const locator = path.join("state", "openclaw.sqlite#exec_approvals_config");
  return stateDir.startsWith("~/") ? `${stateDir}/${locator}` : path.join(stateDir, locator);
}

export function createFailClosedExecApprovalsFallback(): ExecApprovalsFile {
  return normalizeExecApprovalsInternal({
    version: 1,
    defaults: {
      security: "deny",
      ask: "off",
      askFallback: "deny",
      autoAllowSkills: false,
    },
    agents: {},
  });
}

const diagnosticFields = new Set([
  "version",
  "socket",
  "path",
  "token",
  "defaults",
  "agents",
  "security",
  "ask",
  "askFallback",
  "autoAllowSkills",
  "allowAlways",
  "allowlist",
  "mcpTools",
  "server",
  "tool",
  "addedAt",
  "pattern",
  "id",
  "source",
  "commandText",
  "argPattern",
  "lastUsedAt",
  "lastUsedCommand",
  "lastResolvedPath",
]);

const diagnosticTypeReasons = new Map([
  ["string", "expected a string"],
  ["number", "expected a finite number"],
  ["boolean", "expected a boolean"],
  ["array", "expected an array"],
  ["object", "expected an object"],
]);

function formatPersistedExecApprovalsIssue(issue: z.core.$ZodIssue, parsed: unknown): string {
  const fieldIssue =
    issue.code === "invalid_union"
      ? issue.errors[1]?.find((child) => child.path.length === 1)
      : undefined;
  const detail = fieldIssue ?? issue;
  const issuePath = fieldIssue ? [...issue.path, ...fieldIssue.path] : issue.path;
  let location = "";
  for (const [index, segment] of issuePath.slice(0, 5).entries()) {
    if (index === 1 && issuePath[0] === "agents") {
      const agents = isRecord(parsed) && isRecord(parsed.agents) ? parsed.agents : {};
      const ordinal = typeof segment === "string" ? Object.keys(agents).indexOf(segment) + 1 : 0;
      if (!ordinal) {
        break;
      }
      location += ` entry #${ordinal}`;
    } else if (
      index === 3 &&
      (issuePath[2] === "allowlist" || issuePath[2] === "mcpTools") &&
      typeof segment === "number" &&
      Number.isSafeInteger(segment) &&
      segment >= 0
    ) {
      location += `[${segment}]`;
    } else if (typeof segment === "string" && diagnosticFields.has(segment)) {
      location += `${location ? "." : ""}${segment}`;
    } else {
      break;
    }
  }
  let reason = "invalid value";
  switch (detail.code) {
    case "invalid_type":
      reason = diagnosticTypeReasons.get(detail.expected) ?? reason;
      break;
    case "invalid_value":
      reason = "expected a supported value";
      break;
    case "invalid_union":
      reason = "expected a non-empty string or an object with a non-empty pattern";
      break;
    case "too_small":
      reason = "expected a non-empty string";
      break;
    case "custom":
      if (issuePath.at(-1) === "pattern") {
        reason = "expected a non-empty string";
      }
      break;
    case "unrecognized_keys":
      reason = "contains unsupported fields";
      break;
    default:
      break;
  }
  return `${location || "document"}: ${reason}`;
}

function parseExecApprovals(
  raw: string,
  schema: z.ZodType<ExecApprovalsFile>,
): Result<ExecApprovalsFile, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return err("invalid JSON syntax");
  }
  try {
    const result = schema.safeParse(parsed);
    if (result.success) {
      return ok(result.data);
    }
    if (
      schema === persistedExecApprovalsSchema &&
      legacyExecApprovalsSchema.safeParse(parsed).success
    ) {
      return err(LEGACY_EXEC_APPROVALS_DIAGNOSTIC);
    }
    const issue = result.error.issues[0];
    return err(
      issue ? formatPersistedExecApprovalsIssue(issue, parsed) : "invalid approvals structure",
    );
  } catch {
    return err("invalid approvals structure");
  }
}

export function parsePersistedExecApprovals(raw: string): Result<ExecApprovalsFile, string> {
  return parseExecApprovals(raw, persistedExecApprovalsSchema);
}

const authoredTopLevelKeys = new Set(["version", "socket", "defaults", "agents"]);
const authoredSocketKeys = new Set(["path", "token"]);
const authoredPolicyKeys = new Set([
  "security",
  "ask",
  "askFallback",
  "autoAllowSkills",
  "allowAlways",
]);
const authoredAgentKeys = new Set([...authoredPolicyKeys, "allowlist", "mcpTools"]);
const authoredAllowlistEntryKeys = new Set([
  "pattern",
  "id",
  "source",
  "commandText",
  "argPattern",
  "lastUsedAt",
  "lastUsedCommand",
  "lastResolvedPath",
]);
const authoredMcpToolKeys = new Set(["server", "tool", "source", "addedAt", "lastUsedAt"]);

function hasUnsupportedExtraKey(
  record: Record<string, unknown>,
  knownKeys: ReadonlySet<string>,
  existing?: Record<string, unknown>,
): boolean {
  for (const [key, value] of Object.entries(record)) {
    if (knownKeys.has(key)) {
      continue;
    }
    if (!existing || !Object.hasOwn(existing, key) || !isDeepStrictEqual(existing[key], value)) {
      return true;
    }
  }
  return false;
}

function findUnsupportedAuthoredKeyLocation(
  candidate: ExecApprovalsFile,
  existing?: ExecApprovalsFile,
): string | undefined {
  const existingRecord = isRecord(existing) ? existing : undefined;
  if (
    hasUnsupportedExtraKey(
      candidate as Record<string, unknown>,
      authoredTopLevelKeys,
      existingRecord,
    )
  ) {
    return "document";
  }
  if (
    isRecord(candidate.socket) &&
    hasUnsupportedExtraKey(
      candidate.socket as Record<string, unknown>,
      authoredSocketKeys,
      isRecord(existing?.socket) ? (existing.socket as Record<string, unknown>) : undefined,
    )
  ) {
    return "socket";
  }
  if (
    isRecord(candidate.defaults) &&
    hasUnsupportedExtraKey(
      candidate.defaults as Record<string, unknown>,
      authoredPolicyKeys,
      isRecord(existing?.defaults) ? (existing.defaults as Record<string, unknown>) : undefined,
    )
  ) {
    return "defaults";
  }
  if (isRecord(candidate.agents)) {
    const existingAgents = isRecord(existing?.agents)
      ? (existing.agents as Record<string, unknown>)
      : undefined;
    for (const [index, [agentKey, agentValue]] of Object.entries(candidate.agents).entries()) {
      if (!isRecord(agentValue)) {
        continue;
      }
      const existingAgent =
        existingAgents &&
        Object.hasOwn(existingAgents, agentKey) &&
        isRecord(existingAgents[agentKey])
          ? (existingAgents[agentKey] as Record<string, unknown>)
          : undefined;
      const agentLocation = `agents entry #${index + 1}`;
      if (hasUnsupportedExtraKey(agentValue, authoredAgentKeys, existingAgent)) {
        return agentLocation;
      }
      const existingAllowlist = Array.isArray(existingAgent?.allowlist)
        ? existingAgent.allowlist.filter(isRecord)
        : [];
      if (Array.isArray(agentValue.allowlist)) {
        for (const [ruleIndex, rule] of agentValue.allowlist.entries()) {
          if (!isRecord(rule)) {
            continue;
          }
          const matchingExisting = existingAllowlist.find((entry) =>
            typeof rule.id === "string" && rule.id.length > 0 && typeof entry.id === "string"
              ? entry.id === rule.id
              : entry.pattern === rule.pattern &&
                (entry.argPattern ?? "") === (rule.argPattern ?? ""),
          );
          if (hasUnsupportedExtraKey(rule, authoredAllowlistEntryKeys, matchingExisting)) {
            return `${agentLocation}.allowlist[${ruleIndex}]`;
          }
        }
      }
      const existingMcpTools = Array.isArray(existingAgent?.mcpTools)
        ? existingAgent.mcpTools.filter(isRecord)
        : [];
      if (Array.isArray(agentValue.mcpTools)) {
        for (const [grantIndex, grant] of agentValue.mcpTools.entries()) {
          if (!isRecord(grant)) {
            continue;
          }
          const matchingExisting = existingMcpTools.find(
            (entry) => entry.server === grant.server && entry.tool === grant.tool,
          );
          if (hasUnsupportedExtraKey(grant, authoredMcpToolKeys, matchingExisting)) {
            return `${agentLocation}.mcpTools[${grantIndex}]`;
          }
        }
      }
    }
  }
  return undefined;
}

export function validateAuthoredExecApprovals(
  input: unknown,
  existing?: ExecApprovalsFile,
): Result<ExecApprovalsFile, string> {
  if (!isRecord(input)) {
    return err("Exec approvals JSON must be an object.");
  }
  const legacyAgentError = getLegacyExecApprovalsAgentError(input);
  if (legacyAgentError) {
    return err(legacyAgentError);
  }
  const candidate = input.version === undefined ? { ...input, version: 1 } : input;
  const result = authoredExecApprovalsSchema.safeParse(candidate);
  if (!result.success) {
    const issue = result.error.issues[0];
    const detail = issue
      ? formatPersistedExecApprovalsIssue(issue, candidate)
      : "invalid approvals structure";
    return err(`Invalid exec approvals JSON (${detail}).`);
  }
  const unsupportedLocation = findUnsupportedAuthoredKeyLocation(result.data, existing);
  if (unsupportedLocation) {
    return err(
      `Invalid exec approvals JSON (${unsupportedLocation}: contains unsupported fields).`,
    );
  }
  return ok(result.data);
}

export function parseLegacyExecApprovals(raw: string): Result<ExecApprovalsFile, string> {
  const parsed = parseExecApprovals(raw, legacyExecApprovalsSchema);
  if (!parsed.ok) {
    return parsed;
  }
  const agents = parsed.value.agents;
  if (agents?.default) {
    const main = agents[LEGACY_IMPLICIT_AGENT_ID];
    const legacyDefault = agents.default;
    agents[LEGACY_IMPLICIT_AGENT_ID] = main ? mergeLegacyAgent(main, legacyDefault) : legacyDefault;
    delete agents.default;
  }
  return ok(normalizeExecApprovalsInternal(parsed.value));
}

export function tryParsePersistedExecApprovals(raw: string): ExecApprovalsFile | null {
  const result = parsePersistedExecApprovals(raw);
  return result.ok ? result.value : null;
}

function mergeLegacyAgent(
  current: ExecApprovalsAgent,
  legacy: ExecApprovalsAgent,
): ExecApprovalsAgent {
  const allowlist: ExecAllowlistEntry[] = [];
  const seen = new Set<string>();
  const pushEntry = (entry: ExecAllowlistEntry) => {
    const patternKey = normalizeOptionalLowercaseString(entry.pattern);
    if (!patternKey) {
      return;
    }
    const key = `${patternKey}\x00${entry.argPattern?.trim() ?? ""}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    allowlist.push(entry);
  };
  for (const entry of current.allowlist ?? []) {
    pushEntry(entry);
  }
  for (const entry of legacy.allowlist ?? []) {
    pushEntry(entry);
  }

  return {
    ...legacy,
    ...current,
    security: current.security ?? legacy.security,
    ask: current.ask ?? legacy.ask,
    askFallback: current.askFallback ?? legacy.askFallback,
    autoAllowSkills: current.autoAllowSkills ?? legacy.autoAllowSkills,
    allowAlways: current.allowAlways ?? legacy.allowAlways,
    allowlist: allowlist.length > 0 ? allowlist : undefined,
    mcpTools:
      current.mcpTools || legacy.mcpTools
        ? [
            ...(current.mcpTools ?? []),
            ...(legacy.mcpTools ?? []).filter(
              (grant) =>
                !current.mcpTools?.some(
                  (entry) => entry.server === grant.server && entry.tool === grant.tool,
                ),
            ),
          ]
        : undefined,
  };
}

function coerceAllowlistEntries(allowlist: unknown): ExecAllowlistEntry[] | undefined {
  if (!Array.isArray(allowlist) || allowlist.length === 0) {
    return Array.isArray(allowlist) ? (allowlist as ExecAllowlistEntry[]) : undefined;
  }
  let changed = false;
  const result: ExecAllowlistEntry[] = [];
  for (const item of allowlist) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      changed = true;
      if (trimmed) {
        result.push({ pattern: trimmed });
      }
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const pattern = (item as { pattern?: unknown }).pattern;
      if (typeof pattern === "string" && pattern.trim().length > 0) {
        result.push(item as ExecAllowlistEntry);
      } else {
        changed = true;
      }
    } else {
      changed = true;
    }
  }
  return changed ? (result.length > 0 ? result : undefined) : (allowlist as ExecAllowlistEntry[]);
}

function normalizeAllowlistMetadata(
  allowlist: ExecAllowlistEntry[] | undefined,
): ExecAllowlistEntry[] | undefined {
  if (!Array.isArray(allowlist) || allowlist.length === 0) {
    return allowlist;
  }
  let changed = false;
  const next = allowlist.map((entry) => {
    let normalized = entry;
    const source = normalizePersistedAllowlistSource(normalized.source ?? "");
    if (normalized.source !== source) {
      normalized = { ...normalized, source };
    }
    if (!normalized.id) {
      normalized = { ...normalized, id: crypto.randomUUID() };
    }
    if (typeof normalized.commandText === "string") {
      const { commandText: _commandText, ...rest } = normalized;
      normalized = rest;
    }
    changed ||= normalized !== entry;
    return normalized;
  });
  return changed ? next : allowlist;
}

function sanitizePolicyEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
): T | undefined {
  const normalized = readStringValue(value)?.trim();
  return allowed.find((entry) => entry === normalized);
}

function sanitizeExecApprovalPolicy(
  policy: ExecApprovalsDefaults | ExecApprovalsAgent | undefined,
): ExecApprovalsDefaults {
  const security = sanitizePolicyEnum(policy?.security, execSecuritySchema.options);
  const ask = sanitizePolicyEnum(policy?.ask, execAskSchema.options);
  const askFallback = sanitizePolicyEnum(policy?.askFallback, execSecuritySchema.options);
  return {
    security,
    ask,
    askFallback,
    autoAllowSkills: policy?.autoAllowSkills,
    allowAlways: policy?.allowAlways,
  };
}

export function normalizeExecApprovalsInternal(file: ExecApprovalsFile): ExecApprovalsFile {
  const { path: rawSocketPath, token: rawValue } = file.socket ?? {};
  const socketPath = rawSocketPath?.trim();
  const token = rawValue?.trim();
  const agents = { ...file.agents };
  for (const [key, agent] of Object.entries(agents)) {
    const coerced = coerceAllowlistEntries(agent.allowlist);
    const allowlist = normalizeAllowlistMetadata(coerced);
    const sanitizedPolicy = sanitizeExecApprovalPolicy(agent);
    const agentChanged =
      allowlist !== agent.allowlist ||
      sanitizedPolicy.security !== agent.security ||
      sanitizedPolicy.ask !== agent.ask ||
      sanitizedPolicy.askFallback !== agent.askFallback;
    if (agentChanged) {
      agents[key] = {
        ...agent,
        allowlist,
        security: sanitizedPolicy.security,
        ask: sanitizedPolicy.ask,
        askFallback: sanitizedPolicy.askFallback,
      };
    }
  }
  const sanitizedDefaults = sanitizeExecApprovalPolicy(file.defaults);
  return {
    version: 1,
    socket: {
      path: socketPath && socketPath.length > 0 ? socketPath : undefined,
      token: token && token.length > 0 ? token : undefined,
    },
    defaults: sanitizedDefaults,
    agents,
  };
}
