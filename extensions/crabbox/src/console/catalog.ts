import { commandData } from "./commands.js";

export const CLI_VERSION = "0.85.1";
export const families: Record<string, [string, string, string]> = {
  fleet: [
    "Fleet",
    "Inventory, readiness, cost and provider capabilities.",
    "list status inspect usage capacity providers doctor preflight-tools whoami version marketplace",
  ],
  lease: [
    "Leases",
    "Provision, extend, pause, resume, share and release leases. Cleanup defaults to preview.",
    "warmup prewarm extend heartbeat hold stop release pause resume cleanup machine share unshare claims",
  ],
  run: [
    "Run & jobs",
    "Run literal argv, execute on a claimed lease, watch, shard and manage repository jobs. Sync is opt-in for run.",
    "run exec watch shard job sync-plan",
  ],
  history: [
    "Run history",
    "Search recorded runs, read logs and evidence, stream events and verify receipts.",
    "history logs events attach results receipt verify",
  ],
  access: [
    "Connections",
    "Copy files, get SSH/editor handoffs, publish ports, and manage tunnels and egress.",
    "connect cp ssh open ports tunnel egress",
  ],
  desktop: [
    "Desktop",
    "Launch, drive and capture a desktop or open Code, VNC and WebVNC bridges.",
    "desktop vnc webvnc code screenshot",
  ],
  artifacts: [
    "Artifacts",
    "Collect, transform, preview, publish and retrieve QA evidence.",
    "artifacts media",
  ],
  storage: [
    "Storage",
    "Manage caches, checkpoints, images and failure capsules.",
    "cache checkpoint image capsule",
  ],
  automation: [
    "Automation",
    "Hydrate, register or dispatch GitHub Actions and run or compare benchmarks.",
    "actions bench",
  ],
  pool: ["Pools", "Manage warm capacity, ready leases and pond peers.", "pool pond"],
  admin: [
    "Administration",
    "Coordinator leases, reconciliation, policies and dedicated hosts.",
    "admin",
  ],
  hosts: [
    "Hosts & adapters",
    "Managed SSH hosts, capacity donation, runtime adapters and workspaces.",
    "host serve adapter",
  ],
  setup: [
    "Setup",
    "Project setup, broker configuration and sign-in handoffs. Never put credentials in inputs.",
    "init login logout config azure",
  ],
};

const reads = new Set([
  "version",
  "whoami",
  "doctor",
  "preflight-tools",
  "providers",
  "providers filters",
  "providers describe",
  "providers recommend",
  "providers sizes",
  "list",
  "status",
  "inspect",
  "usage",
  "capacity",
  "marketplace status",
  "job list",
  "sync-plan",
  "history",
  "logs",
  "events",
  "results",
  "receipt",
  "claims list",
  "pool list",
  "pool ready",
  "config path",
  "checkpoint list",
  "cache volumes",
  "bench report",
  "ports",
  "cleanup",
  "machine cleanup",
]);
const interactive = new Set(["connect", "login", "azure login"]);
const runRefs = new Set(["logs", "events", "results", "attach", "receipt"]);
const positionProvider = new Set(["providers describe", "providers sizes"]);
const commands = new Set([
  "exec",
  "run",
  "watch",
  "shard",
  "cache warm",
  "desktop proof",
  "desktop launch",
  "desktop terminal",
  "bench run",
  "bench record",
  "pool ensure",
  "checkpoint fork",
  "egress run",
]);
const requiredIds = new Set([
  "status",
  "inspect",
  "stop",
  "release",
  "heartbeat",
  "extend",
  "hold",
  "pause",
  "resume",
  "exec",
  "ssh",
  "connect",
  "tunnel",
  "share",
  "unshare",
  "ports",
  "open",
  "screenshot",
  "vnc",
  "code",
  "cache list",
  "cache stats",
  "cache purge",
  "cache warm",
  "admin delete",
  "admin release",
  "actions register",
  "actions unregister",
  "actions hydrate",
]);
const json = (description: string, maxLength = 160) => ({
  type: "string",
  description,
  minLength: 1,
  maxLength,
});
const vector = (description: string) => ({
  type: "array",
  items: { type: "string", maxLength: 4096 },
  maxItems: 128,
  description,
});
const integer = (description: string, maximum = 1000) => ({
  type: "integer",
  minimum: 1,
  maximum,
  description,
});
const bool = (description: string) => ({ type: "boolean", description });
export type InputField = {
  type: string;
  description?: string;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  maxItems?: number;
  items?: { type: string; maxLength: number };
};
export const fields: Record<string, InputField> = {
  provider: json("Provider name. Omit to use the configured default."),
  target: { type: "string", enum: ["linux", "macos", "windows"] },
  id: json("Exact lease ID or slug. For history: lease filter; for host/adapter: resource ID."),
  runId: json("Recorded run ID, not a lease ID."),
  job: json("Exact name from job list."),
  profile: json("Crabbox profile name."),
  machineClass: json("Machine class, e.g. fast or beast."),
  name: json("Resource name."),
  slug: json("Friendly lease slug."),
  ttl: json("Lifetime from creation, e.g. 2h."),
  idleTimeout: json("Idle timeout, e.g. 30m."),
  by: json("Extend by this much, e.g. 30m. Do not combine with ttl."),
  reason: json("Reason for the requested change.", 200),
  limit: integer("Maximum results."),
  tail: integer("Last N log lines.", 10000),
  scope: { type: "string", enum: ["user", "org", "all"] },
  wait: bool("Wait for completion."),
  keep: bool("Keep the lease after the command."),
  desktop: bool("Provision a desktop."),
  browser: bool("Provision a browser."),
  code: bool("Provision a web editor."),
  dryRun: bool("Preview only. For cleanup, defaults to true. False requests reviewed deletion."),
  adapter: json("Coordinator adapter ID."),
  runtime: json("Requested workspace runtime."),
  ttlSeconds: integer("Workspace lifetime in seconds.", 2147483647),
  idleTimeoutSeconds: integer("Workspace idle timeout in seconds.", 2147483647),
  paths: vector(
    "Copy source and destination, exactly one with SANDBOX: prefix. Recovery: one destination.",
  ),
  recover: {
    type: "string",
    enum: ["keep-destination", "restore-backup"],
    description: "Adopt or restore one exact destination during copy recovery.",
  },
  publish: integer("Publish this guest port; use args for advanced mappings.", 65535),
  unpublish: integer("Remove this port; use args for advanced mappings.", 65535),
  port: integer("Remote TCP port.", 65535),
  localPort: integer("Local loopback port. Omit for automatic assignment.", 65535),
  sync: bool("Sync the configured trusted checkout. Off by default for run."),
  command: vector("Literal remote argv after --. Never include credentials or a leading --."),
  args: vector(
    "Additional CLI flags and positionals, as separate tokens. Requires review. Use typed fields when available.",
  ),
  preview: bool("Only return the exact plan. No process or approval."),
  background: bool("Return an operation ID immediately. Follow via crabbox_activity."),
  timeoutSeconds: integer(
    "Process time limit in seconds (also bounded by plugin settings).",
    86400,
  ),
  filter: json("Search commands or flags.", 100),
  operationId: json("Exact operation ID from the plugin."),
  topic: json("Exact Crabbox command path, e.g. checkpoint create."),
  offset: {
    type: "integer",
    minimum: 0,
    maximum: 10000000,
    description: "Starting offset to page through results.",
  },
};
export const renamed: Record<string, string> = {
  "idle-timeout": "idleTimeout",
  class: "machineClass",
  "dry-run": "dryRun",
  lease: "id",
  "no-sync": "sync",
  "ttl-seconds": "ttlSeconds",
  "idle-timeout-seconds": "idleTimeoutSeconds",
};
const familyFor = new Map(
  Object.entries(families).flatMap(([id, family]) =>
    family[2].split(" ").map((h) => [h, id] as const),
  ),
);
export type Access = "read" | "review" | "handoff";
export type Route = {
  action: string;
  summary: string;
  group: string;
  flags: string[];
  keys: string[];
  required: string[];
  defaults: Record<string, boolean>;
  tool: string;
  access: Access;
  newer?: boolean;
};
export const actions: Route[] = commandData.map(([action, summary, flagText]) => {
  const group = familyFor.get(action.split(" ")[0] ?? "");
  if (!group) {
    throw new Error("Missing command group: " + action);
  }
  const flags = flagText.split(" ").filter(Boolean);
  const workspace = action.startsWith("adapter workspace ");
  if (action === "admin leases") {
    flags.push("id");
  }
  if (workspace) {
    flags.push("adapter", "id");
  }
  if (action === "adapter workspace create") {
    flags.push("runtime", "ttl-seconds", "idle-timeout-seconds");
  }
  const runRef = runRefs.has(action);
  const idField = runRef ? "runId" : "id";
  const keys = flags
    .filter((f) => !["json", "all"].includes(f))
    .map((f) => (f === "id" ? idField : renamed[f] || f));
  if (action === "extend") {
    keys.push("id");
  }
  if (positionProvider.has(action)) {
    keys.unshift("provider");
  }
  if (action === "job run") {
    keys.push("job");
  }
  if (action === "cp") {
    keys.push("paths", "recover");
  }
  if (action === "ports") {
    keys.push("publish", "unpublish");
  }
  if (action === "tunnel") {
    keys.push("port", "localPort");
  }
  if (commands.has(action)) {
    keys.push("command");
  }
  if (!["cleanup", "machine cleanup", "version"].includes(action)) {
    keys.push("args");
  }
  const required = keys.filter(
    (k) =>
      (k === idField &&
        (runRef || workspace || requiredIds.has(action) || action.startsWith("desktop "))) ||
      k === "adapter" ||
      k === "job" ||
      (k === "provider" && positionProvider.has(action)) ||
      (k === "command" &&
        ["exec", "run", "watch", "shard", "bench run", "cache warm", "egress run"].includes(
          action,
        )),
  );
  const defaults: Record<string, boolean> = {};
  if (["warmup", "checkpoint fork"].includes(action)) {
    defaults.keep = true;
  }
  if (["checkpoint create", "stop", "release"].includes(action)) {
    defaults.wait = true;
  }
  if (["cleanup", "machine cleanup"].includes(action)) {
    defaults.dryRun = true;
  }
  return {
    action,
    summary,
    group,
    flags,
    keys,
    required,
    defaults,
    tool: "crabbox_" + group,
    access: interactive.has(action) ? "handoff" : reads.has(action) ? "read" : "review",
    newer: workspace,
  };
});
const byAction = new Map(actions.map((r) => [r.action, r]));
export function describeAction(name: unknown): Route {
  const route = typeof name === "string" ? byAction.get(name) : undefined;
  if (!route) {
    throw new Error("Choose a command from crabbox_guide catalog.");
  }
  return route;
}
export const fieldsFor = (action: string) => [
  ...describeAction(action).keys,
  "preview",
  "background",
  "timeoutSeconds",
];
function tool(id: string, label: string, description: string, choices: string[], keys: string[]) {
  const properties: Record<string, InputField> & { action: { type: "string"; enum: string[] } } = {
    action: { type: "string", enum: choices },
  };
  for (const key of new Set(keys)) {
    if (!fields[key]) {
      throw new Error("Missing schema: " + key);
    }
    properties[key] = fields[key];
  }
  return {
    name: "crabbox_" + id,
    label: "Crabbox · " + label,
    description,
    parameters: {
      type: "object" as const,
      properties,
      required: ["action"],
      additionalProperties: false,
    },
  };
}
export const consoleTools = [
  ...Object.entries(families).map(([id, [title, description]]) => {
    const choices = actions.filter((r) => r.group === id).map((r) => r.action);
    return tool(
      id,
      title,
      description +
        " Use crabbox_guide describe for fields and help for flags. No secrets. Changes require one-time approval.",
      choices,
      choices.flatMap(fieldsFor),
    );
  }),
  tool(
    "guide",
    "Command guide",
    "Find Crabbox commands. Describe accepts topic, help reads CLI flags. Use filter and offset to page.",
    ["catalog", "describe", "help"],
    ["topic", "filter", "limit", "offset"],
  ),
  tool(
    "activity",
    "Activity",
    "List, read, or cancel this session’s running Crabbox processes. Cancellation does not release leases.",
    ["recent", "get", "cancel"],
    ["operationId", "offset", "limit", "preview"],
  ),
  tool(
    "overview",
    "Overview",
    "Show a native read-only lease overview in chat. Optionally filter by provider.",
    ["overview"],
    ["provider"],
  ),
];
export function docsFor(action: string) {
  const head = describeAction(action).action.split(" ")[0] ?? "";
  const aliases: Record<string, string> = {
    release: "stop",
    machine: "cleanup",
    host: "serve",
    version: "README",
  };
  return (
    "https://github.com/openclaw/crabbox/blob/main/docs/commands/" + (aliases[head] ?? head) + ".md"
  );
}
