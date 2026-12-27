import { collectConfiguredModelRefs } from "@openclaw/model-catalog-core/configured-model-refs";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveChannelConfigActivationFacts } from "./channel-config-activation.js";
import type { OpenClawConfig } from "./types.openclaw.js";

type Reader = "metadata" | "sessions";
type Dependency = Reader | "both" | "unknown";

const otherReaders = {
  $schema: true,
  wizard: true,
  diagnostics: true,
  logging: true,
  update: true,
  telemetry: true,
  browser: true,
  ui: true,
  commands: true,
  skills: true,
} as const satisfies Partial<Record<keyof OpenClawConfig, true>>;

const dependencies: Record<string, Dependency> = {
  meta: "metadata",
  timeouts: "both",
  env: "both",
  secrets: "both",
  auth: "both",
  accessGroups: "unknown",
  acp: "both",
  models: "both",
  nodeHost: "sessions",
  agents: "both",
  worktreeRoot: "sessions",
  repositoryBranchPrefix: "sessions",
  worktreeAcceleration: "sessions",
  worktreeMaxCount: "sessions",
  tools: "both",
  security: "unknown",
  bindings: "unknown",
  broadcast: "unknown",
  attachments: "unknown",
  messages: "both",
  tts: "both",
  approvals: "unknown",
  session: "both",
  cron: "unknown",
  transcripts: "unknown",
  hooks: "both",
  channels: "both",
  discovery: "unknown",
  talk: "unknown",
  gateway: "unknown",
  cloudWorkers: "both",
  database: "unknown",
  storage: "unknown",
  desktop: "unknown",
  memory: "unknown",
  mcp: "unknown",
  plugins: "metadata",
  surfaces: "unknown",
  proxy: "unknown",
  audit: "unknown",
} satisfies Record<Exclude<keyof OpenClawConfig, keyof typeof otherReaders>, Dependency>;

export function configPathAffectsReader(path: string, reader: Reader): boolean {
  if (!configPathAffectsConversation(path)) {
    return false;
  }
  const root = path.split(".", 1)[0]!;
  const dependency = Object.hasOwn(dependencies, root) ? dependencies[root] : "unknown";
  return dependency === reader || dependency === "both" || dependency === "unknown";
}

function configPathAffectsConversation(path: string): boolean {
  return path !== "meta.lastTouchedVersion" && !Object.hasOwn(otherReaders, path.split(".", 1)[0]!);
}

export function isConversationConfigChange(event: { event: string; payload?: unknown }): boolean {
  if (event.event !== "config.changed") {
    return false;
  }
  const paths = asNullableRecord(event.payload)?.changedPaths;
  return (
    !Array.isArray(paths) ||
    paths.some((path: unknown) => typeof path !== "string" || configPathAffectsConversation(path))
  );
}

export function projectConfigReadDependencies(config: OpenClawConfig, reader: Reader) {
  const values = Object.fromEntries(
    Object.entries(config).filter(([root]) => configPathAffectsReader(root, reader)),
  );
  if (reader === "metadata") {
    const { lastTouchedVersion: _version, ...meta } = config.meta ?? {};
    values.meta = meta;
  } else {
    const { auth, ...gateway } = config.gateway ?? {};
    const { identityScopes: _identityScopes, ...gatewayAuth } = auth ?? {};
    const { realtime, ...talk } = config.talk ?? {};
    const { model: _model, ...realtimeConfig } = realtime ?? {};
    values.gateway = { ...gateway, auth: gatewayAuth };
    values.talk = { ...talk, realtime: realtimeConfig };
    values.channels = {
      activation: resolveChannelConfigActivationFacts(config),
      models: collectConfiguredModelRefs({ channels: config.channels }),
    };
  }
  return { ...values, agents: config.agents };
}
