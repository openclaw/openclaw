import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { tokTypes } from "acorn";
import { isRecord } from "../../packages/normalization-core/src/record-coerce.js";
import type { PluginToolMcpMeta } from "../plugins/tool-metadata.js";
import { sanitizeNodeIdFragment } from "./agent-bundle-mcp-names.js";
import { toCodeModeJsonSafe } from "./code-mode-json.js";
import {
  buildMcpApiResponse,
  buildMcpParamDocs,
  createMcpApiVirtualFiles,
  readMcpRequiredKeys,
  readMcpSchemaProperties,
  type CodeModeApiVirtualFile,
  type McpApiServerDoc,
} from "./code-mode-mcp-api.js";

export type { CodeModeApiVirtualFile } from "./code-mode-mcp-api.js";

const FORBIDDEN_NAMESPACE_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_INLINE_MCP_SERVER_CHARS = 2_000;
const NAMESPACE_PATH_KEY_SEPARATOR = "\u0000";
const RESERVED_NAMESPACE_GLOBALS = new Set([
  "ALL_TOOLS",
  "agents",
  "API",
  "Array",
  "Boolean",
  "catalog",
  "clearTimeout",
  "Date",
  "Error",
  "globalThis",
  "load",
  "log",
  "json",
  "JSON",
  "Map",
  "Math",
  "MCP",
  "namespaces",
  "nodes",
  "Number",
  "Object",
  "Promise",
  "phase",
  "Set",
  "setTimeout",
  "skills",
  "store",
  "String",
  "text",
  "tools",
  "yield_control",
]);
const RESERVED_NAMESPACE_FUNCTION_IDENTIFIERS = new Set([
  ...Object.values(tokTypes).flatMap((token) => (token.keyword ? [token.keyword] : [])),
  "enum",
]);

type McpNamespaceScope = Map<
  string,
  string | McpNamespaceScope | { kind: "function"; path: string[] }
>;

type McpNamespaceCall = {
  input: (args: unknown[], observeNetworkContent?: () => void) => unknown;
  tool?: { catalogId: string; toolName: string };
};

export type SerializedCodeModeNamespaceValue =
  | { kind: "array"; items: SerializedCodeModeNamespaceValue[] }
  | { kind: "function"; path: string[] }
  | { kind: "object"; entries: Array<[string, SerializedCodeModeNamespaceValue]> }
  | { kind: "value"; value: unknown };

export type CodeModeNamespaceDescriptor = {
  id: string;
  globalName: string;
  description?: string;
  scope: SerializedCodeModeNamespaceValue;
};

type CodeModeNamespaceCatalogEntry = {
  id?: string;
  source?: string;
  name: string;
  description?: string;
  parameters?: unknown;
  mcp?: PluginToolMcpMeta;
};

type CodeModeMcpCatalogBinding = {
  callableName: string;
  namespaceId: "mcp";
  path: string[];
  apiPath: string;
  closedWorld: boolean;
};

export type CodeModeNamespaceRuntime = {
  descriptors: CodeModeNamespaceDescriptor[];
  apiFiles: CodeModeApiVirtualFile[];
  mcpBindings: ReadonlyMap<string, CodeModeMcpCatalogBinding>;
  invoke(
    namespaceId: string,
    path: string[],
    args: unknown[],
    executeTool: (params: {
      toolName: string;
      catalogId: string;
      input: unknown;
    }) => Promise<unknown>,
    observeNetworkContent?: () => void,
  ): Promise<unknown>;
};

function toIdentifier(value: string, fallback: string): string {
  const words = value.split(/[^A-Za-z0-9]+/u).filter(Boolean);
  const base =
    words.length === 0
      ? fallback
      : words
          .map((word, index) =>
            index === 0
              ? word.charAt(0).toLowerCase() + word.slice(1)
              : word.charAt(0).toUpperCase() + word.slice(1),
          )
          .join("");
  return base.replace(/^[^A-Za-z_$]+/u, "") || fallback;
}

function uniqueIdentifier(base: string, used: Set<string>): string {
  let candidate = base;
  let index = 2;
  while (
    used.has(candidate) ||
    RESERVED_NAMESPACE_GLOBALS.has(candidate) ||
    RESERVED_NAMESPACE_FUNCTION_IDENTIFIERS.has(candidate) ||
    FORBIDDEN_NAMESPACE_PATH_SEGMENTS.has(candidate)
  ) {
    candidate = `${base}${index}`;
    index += 1;
  }
  used.add(candidate);
  return candidate;
}

export class McpNamespaceSchemaInputError extends Error {}

function schemaAcceptsNull(descriptor: Record<string, unknown>): boolean {
  if (descriptor.nullable === true) {
    return true;
  }
  const enumValues = descriptor.enum;
  if (Array.isArray(enumValues) && enumValues.includes(null)) {
    return true;
  }
  if (Object.hasOwn(descriptor, "anyOf") || Object.hasOwn(descriptor, "oneOf")) {
    return true;
  }
  const type = descriptor.type;
  if (type === undefined) {
    return true;
  }
  const types = Array.isArray(type) ? type : [type];
  return types.some((value) => value === "null");
}

function mapMcpNamespaceInput(schema: unknown, args: unknown[]): unknown {
  if (args.length > 1) {
    throw new Error("MCP namespace tools accept one object argument.");
  }
  const firstArg = args[0];
  if (firstArg !== undefined && !isRecord(firstArg)) {
    throw new Error("MCP namespace tools accept one object argument.");
  }
  const input: Record<string, unknown> = { ...firstArg };
  for (const [key, descriptor] of Object.entries(readMcpSchemaProperties(schema))) {
    if (
      !isRecord(descriptor) ||
      !Object.hasOwn(descriptor, "default") ||
      (descriptor.default === null && !schemaAcceptsNull(descriptor)) ||
      (Object.hasOwn(input, key) && input[key] !== undefined)
    ) {
      continue;
    }
    Object.defineProperty(input, key, {
      value: descriptor.default,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  const missing = readMcpRequiredKeys(schema).filter(
    (key) => !Object.hasOwn(input, key) || input[key] === undefined,
  );
  if (missing.length > 0) {
    throw new McpNamespaceSchemaInputError(
      `Missing required MCP namespace argument${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`,
    );
  }
  return input;
}

function scopeAtPath(root: McpNamespaceScope, path: readonly string[]): McpNamespaceScope {
  let current = root;
  for (const segment of path) {
    const existing = current.get(segment);
    const next: McpNamespaceScope = existing instanceof Map ? existing : new Map();
    current.set(segment, next);
    current = next;
  }
  return current;
}

type McpNamespaceServer = {
  key: string;
  safeServerName: string;
  node?: NonNullable<NonNullable<CodeModeNamespaceCatalogEntry["mcp"]>["node"]>;
};

function mcpNamespaceServerKey(mcp: NonNullable<CodeModeNamespaceCatalogEntry["mcp"]>): string {
  return mcp.node
    ? JSON.stringify(["node", mcp.node.id, mcp.serverName])
    : JSON.stringify(["gateway", mcp.safeServerName]);
}

export function mcpServerIdentifier(safeServerName: string, used = new Set<string>()): string {
  return uniqueIdentifier(toIdentifier(safeServerName, "server"), used);
}

function createMcpNamespacePlan(catalog: readonly CodeModeNamespaceCatalogEntry[]) {
  const mcpEntries = catalog
    .filter((entry) => entry.source === "mcp" && entry.id && entry.mcp)
    .toSorted((a, b) => (a.id ?? "").localeCompare(b.id ?? ""));
  if (mcpEntries.length === 0) {
    return undefined;
  }
  const serversByKey = new Map<string, McpNamespaceServer>();
  for (const entry of mcpEntries) {
    const mcp = entry.mcp;
    if (!mcp) {
      continue;
    }
    const key = mcpNamespaceServerKey(mcp);
    if (!serversByKey.has(key)) {
      serversByKey.set(key, {
        key,
        safeServerName: mcp.safeServerName,
        ...(mcp.node ? { node: mcp.node } : {}),
      });
    }
  }
  const servers = [...serversByKey.values()].toSorted((a, b) => a.key.localeCompare(b.key));
  const baseCounts = new Map<string, number>();
  const used = new Set<string>();
  const assignments = new Map<string, string>();
  for (const server of servers) {
    const normalized = server.safeServerName.toLowerCase();
    baseCounts.set(normalized, (baseCounts.get(normalized) ?? 0) + 1);
    if (!server.node) {
      assignments.set(server.key, server.safeServerName);
      used.add(normalized);
    }
  }
  for (const server of servers) {
    if (!server.node || (baseCounts.get(server.safeServerName.toLowerCase()) ?? 0) > 1) {
      continue;
    }
    assignments.set(server.key, server.safeServerName);
    used.add(server.safeServerName.toLowerCase());
  }
  for (const server of servers) {
    if (!server.node || assignments.has(server.key)) {
      continue;
    }
    const base = `${sanitizeNodeIdFragment(server.node.id)}_${server.safeServerName}`;
    let candidate = base;
    let index = 2;
    while (used.has(candidate.toLowerCase())) {
      candidate = `${base}_${index}`;
      index += 1;
    }
    assignments.set(server.key, candidate);
    used.add(candidate.toLowerCase());
  }
  const namedServers = new Map<string, McpNamespaceServer & { identifier: string }>();
  const usedServerIdentifiers = new Set<string>();
  for (const server of servers) {
    const safeServerName = assignments.get(server.key) ?? server.safeServerName;
    namedServers.set(server.key, {
      ...server,
      identifier: mcpServerIdentifier(safeServerName, usedServerIdentifiers),
    });
  }
  return { entries: mcpEntries, servers: namedServers, usedServerIdentifiers };
}

function mcpNodeLabel(node: NonNullable<McpNamespaceServer["node"]>): string {
  return truncateUtf16Safe((node.displayName?.trim() || node.id).replace(/\s+/gu, " "), 128);
}

function createMcpNamespaceModel(catalog: readonly CodeModeNamespaceCatalogEntry[]) {
  const plan = createMcpNamespacePlan(catalog);
  if (!plan) {
    return undefined;
  }
  const root: McpNamespaceScope = new Map();
  const calls = new Map<string, McpNamespaceCall>();
  const addCall = (path: string[], call: McpNamespaceCall) => {
    scopeAtPath(root, path.slice(0, -1)).set(path.at(-1)!, { kind: "function", path });
    calls.set(namespacePathKey(path), call);
  };
  const servers = new Map<string, { doc: McpApiServerDoc; toolIdentifiers?: Set<string> }>();
  const bindings = new Map<string, CodeModeMcpCatalogBinding>();
  for (const entry of plan.entries) {
    const mcp = entry.mcp;
    if (!mcp || !entry.id) {
      continue;
    }
    const serverKey = mcpNamespaceServerKey(mcp);
    const serverIdentifier =
      plan.servers.get(serverKey)?.identifier ??
      uniqueIdentifier("server", plan.usedServerIdentifiers);
    const serverScope = scopeAtPath(root, [serverIdentifier]);
    serverScope.set("$serverName", mcp.serverName);
    let server = servers.get(serverIdentifier);
    if (!server) {
      server = {
        doc: {
          identifier: serverIdentifier,
          serverName: mcp.serverName,
          ...(mcp.instructions ? { instructions: mcp.instructions } : {}),
          tools: [],
        },
      };
      servers.set(serverIdentifier, server);
    }
    const path =
      mcp.operation === "resources_list"
        ? ["resources", "list"]
        : mcp.operation === "resources_read"
          ? ["resources", "read"]
          : mcp.operation === "prompts_list"
            ? ["prompts", "list"]
            : mcp.operation === "prompts_get"
              ? ["prompts", "get"]
              : [
                  uniqueIdentifier(
                    toIdentifier(mcp.toolName, "tool"),
                    (server.toolIdentifiers ??= new Set(["$api", "resources", "prompts"])),
                  ),
                ];
    bindings.set(entry.id, {
      callableName: ["MCP", serverIdentifier, ...path].join("."),
      namespaceId: "mcp",
      path: [serverIdentifier, ...path],
      apiPath: `mcp/${serverIdentifier}.d.ts`,
      closedWorld: mcp.closedWorld === true,
    });
    const catalogId = entry.id.trim();
    const toolName = entry.name.trim();
    if (!catalogId) {
      throw new Error("Code mode namespace catalogId must be non-empty.");
    }
    if (!toolName) {
      throw new Error("Code mode namespace toolName must be non-empty.");
    }
    addCall([serverIdentifier, ...path], {
      tool: { toolName, catalogId },
      input: (args) => mapMcpNamespaceInput(entry.parameters, args),
    });
    server.doc.tools.push({
      method: path.join("."),
      path,
      mcpTool: mcp.toolName,
      operation: mcp.operation,
      closedWorld: mcp.closedWorld,
      description: entry.description,
      parameters: entry.parameters,
      params: buildMcpParamDocs(entry.parameters),
    });
  }
  const docs = Array.from(servers.values(), ({ doc: server }) => {
    server.tools = server.tools.toSorted((a, b) => a.method.localeCompare(b.method));
    return server;
  }).toSorted((a, b) => a.identifier.localeCompare(b.identifier));
  addCall(["$api"], {
    input: (args, observeNetworkContent) =>
      buildMcpApiResponse({ servers: docs, args, observeNetworkContent }),
  });
  for (const server of docs) {
    addCall([server.identifier, "$api"], {
      input: (args, observeNetworkContent) =>
        buildMcpApiResponse({ servers: docs, server, args, observeNetworkContent }),
    });
  }
  return { root, calls, docs, bindings };
}

const SWARM_AGENTS_API_CONTENT = `type AgentJsonSchema = Record<string, unknown>;

interface AgentRunOptions {
  label?: string;
  model?: string;
  thinking?: string;
  cyberAccessProgram?: "standard" | "daybreak_blue" | "daybreak_red";
  fastMode?: boolean | "auto" | "ultrafast";
  agentId?: string;
  schema?: AgentJsonSchema;
  phase?: string;
}

interface AgentsApi {
  /** Reserve agents.run fan-out for batches; a single child uses sessions_spawn directly (announcing run). Child failures have name "SwarmAgentError", runId, status, and message; SwarmAgentError is not a global constructor. */
  run(prompt: string, options?: AgentRunOptions & { schema?: undefined }): Promise<string>;
  run<T>(prompt: string, options: AgentRunOptions & { schema: AgentJsonSchema }): Promise<T>;
}

/** Spawn collector agents concurrently; requests queue when bridge slots are full. */
declare const agents: Readonly<AgentsApi>;
/** Publish a phase heading for this swarm. */
declare function phase(title: string): void;
/** Publish a progress note for this swarm. */
declare function log(message: string): void;

// Fan-out: const settled = await Promise.allSettled(prompts.map((prompt) => agents.run(prompt)));
// Drain every accepted child before synthesis: fulfilled entries hold values, rejected entries hold reasons.
// Keep successful results and report failed lanes. Do not respawn completed work after a partial failure.
// Gate: for (let pass = 0; !ready && pass < 4; pass++) ready = await agents.run("Check readiness") === "ready";
// Cycle: for (let pass = 0; pass < 3; pass++) draft = await agents.run("Improve: " + draft);
// Schema: const fact = await agents.run<{ answer: string }>("Research", { schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] } });
`;

export function describeCodeModeNamespacesForPrompt(
  catalog?: readonly CodeModeNamespaceCatalogEntry[],
  blocked?: ReadonlySet<string>,
): string {
  if (!catalog) {
    return "";
  }
  const plan = createMcpNamespacePlan(catalog);
  if (!plan) {
    return "";
  }
  // The callable index has its own budget. Keep complete names here so the model
  // never sees a truncated identifier or half of a node label as a server.
  // Give colliding servers the same identifiers as the runtime, then hide
  // servers with no callable tools without renaming the remaining ones.
  const visibleKeys = blocked?.size
    ? new Set(
        plan.entries.flatMap((entry) =>
          entry.id && entry.mcp && !blocked.has(entry.id) ? [mcpNamespaceServerKey(entry.mcp)] : [],
        ),
      )
    : undefined;
  const servers = [...plan.servers.values()]
    .filter((server) => !visibleKeys || visibleKeys.has(server.key))
    .toSorted((a, b) => a.identifier.localeCompare(b.identifier));
  if (servers.length === 0) {
    return "";
  }
  let visible = "";
  let shortened = "";
  for (const [index, server] of servers.entries()) {
    const nodeLabel = server.node ? mcpNodeLabel(server.node) : undefined;
    const label = `${server.identifier}${nodeLabel ? ` (node: ${nodeLabel})` : ""}`;
    const separator = visible ? ", " : "";
    // Keep a complete fallback, including its notice, without shortening lists that fit.
    const notice = `${separator}${servers.length - index}${index ? " more" : ""} in mcp/index.d.ts`;
    if (visible.length + notice.length <= MAX_INLINE_MCP_SERVER_CHARS) {
      shortened = visible + notice;
    }
    if (visible.length + separator.length + label.length > MAX_INLINE_MCP_SERVER_CHARS) {
      visible = shortened;
      break;
    }
    visible += separator + label;
  }
  return [
    "MCP namespace globals are available in code mode:",
    "- MCP: MCP server tools grouped by server.",
    `Read API files such as mcp/index.d.ts and mcp/<server>.d.ts for TypeScript-style MCP headers; visible servers: ${visible}. Node-backed name collisions use a sanitized node-id fragment prefix.`,
    "Search native and MCP tools by task with catalog.search(query). MCP handles expose callableName, apiPath, and describe() for the exact header and schema. Call the handle or MCP.<server>.<tool>({ ...input }) with one object argument matching the header.",
  ].join("\n");
}

function namespacePathKey(path: readonly string[]): string {
  return path.join(NAMESPACE_PATH_KEY_SEPARATOR);
}

function serializeMcpNamespaceScope(scope: McpNamespaceScope): SerializedCodeModeNamespaceValue {
  return {
    kind: "object",
    entries: Array.from(scope, ([key, value]) => [
      key,
      value instanceof Map
        ? serializeMcpNamespaceScope(value)
        : typeof value === "string"
          ? { kind: "value", value }
          : value,
    ]),
  };
}

export function createCodeModeNamespaceRuntime(
  catalog: readonly CodeModeNamespaceCatalogEntry[] = [],
): CodeModeNamespaceRuntime {
  const model = createMcpNamespaceModel(catalog);
  return {
    descriptors: model
      ? [
          {
            id: "mcp",
            globalName: "MCP",
            description: "MCP server tools grouped by server.",
            scope: serializeMcpNamespaceScope(model.root),
          },
        ]
      : [],
    mcpBindings: model?.bindings ?? new Map(),
    apiFiles: [
      {
        path: "agents.d.ts",
        description: "Swarm collector globals and orchestration idioms.",
        content: SWARM_AGENTS_API_CONTENT,
        bytes: Buffer.byteLength(SWARM_AGENTS_API_CONTENT, "utf8"),
      },
      ...createMcpApiVirtualFiles(model?.docs ?? []),
    ],
    async invoke(namespaceId, path, args, executeTool, observeNetworkContent) {
      if (!model || namespaceId !== "mcp") {
        throw new Error(`Unknown code mode namespace: ${namespaceId}`);
      }
      for (const segment of path) {
        if (
          !segment ||
          segment.includes(NAMESPACE_PATH_KEY_SEPARATOR) ||
          FORBIDDEN_NAMESPACE_PATH_SEGMENTS.has(segment)
        ) {
          throw new Error(`Invalid code mode namespace path segment: ${segment || "(empty)"}`);
        }
      }
      const target = model.calls.get(namespacePathKey(path));
      if (!target) {
        throw new Error(`Code mode namespace path is not callable: ${path.join(".")}`);
      }
      const input = await target.input(args, observeNetworkContent);
      if (!target.tool) {
        return toCodeModeJsonSafe(input);
      }
      return await executeTool({
        ...target.tool,
        input,
      });
    },
  };
}
