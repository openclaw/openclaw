import {
  normalizeOptionalString,
  normalizeOptionalLowercaseString,
  normalizeStringifiedEntries,
} from "@openclaw/normalization-core/string-coerce";
import { formatDocsLink } from "../../packages/terminal-core/src/links.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { colorize, isRich, theme } from "../../packages/terminal-core/src/theme.js";
import {
  resolveAgentConfig,
  resolveConfiguredAgentId,
  resolveSessionAgentId,
  resolveAgentWorkspaceDir,
} from "../agents/agent-scope.js";
import { resolveSessionRuntimeExecutionMetadata } from "../agents/cli-runtime-execution.js";
import { getSandboxBackendWorkdirResolver } from "../agents/sandbox/backend.js";
import { resolveSandboxConfigForAgent } from "../agents/sandbox/config.js";
import { buildSandboxFsMounts } from "../agents/sandbox/fs-paths.js";
import { resolveSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import { resolveSandboxWorkspaceLayoutPaths } from "../agents/sandbox/shared.js";
import { resolveSandboxToolPolicyForAgent } from "../agents/sandbox/tool-policy.js";
import { iterateSandboxBindRefusals } from "../agents/sandbox/validate-sandbox-security.js";
import { resolveSessionModelRef } from "../agents/session-model-ref.js";
import { resolveIngressWorkspaceOverrideForSessionRun } from "../agents/spawned-context.js";
import { normalizeAnyChannelId, normalizeChatChannelId } from "../channels/registry.js";
import { formatCliCommand } from "../cli/command-format.js";
import { throwExpectedCliError } from "../cli/expected-cli-error.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import { canonicalizeMainSessionAlias, resolveSessionStorePathCore } from "../config/sessions.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { resolvePersistedSessionStoreOwnerForTarget } from "../config/sessions/session-store-owner.js";
import {
  buildAgentMainSessionKey,
  normalizeAgentId,
  normalizeAgentIdStrict,
  normalizeMainKey,
  parseAgentSessionKey,
  toAgentStoreSessionKey,
} from "../routing/session-key.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { resolveSessionDispatchKind } from "../sessions/session-key-utils.js";
import { sessionDeliveryChannel } from "../utils/delivery-context.read.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel.js";

type SandboxExplainOptions = {
  session?: string;
  agent?: string;
  json: boolean;
};

const SANDBOX_DOCS_URL = "https://docs.openclaw.ai/cli/sandbox";

const resolveExplainChannelId = (candidate?: string | null): string | undefined =>
  normalizeAnyChannelId(candidate) ?? normalizeChatChannelId(candidate) ?? undefined;

export async function sandboxExplainCommand(
  opts: SandboxExplainOptions,
  runtime: RuntimeEnv,
): Promise<void> {
  const cfg = await captureRuntimeConfigAsyncReader()();

  const requestedSession = opts.session?.trim();
  const requestedAgent = opts.agent?.trim();
  if (opts.agent !== undefined && !requestedAgent) {
    throwExpectedCliError("--agent must not be blank");
  }
  let requestedAgentId: string | undefined;
  if (requestedAgent) {
    const normalized = normalizeAgentIdStrict(requestedAgent);
    if (!normalized.ok) {
      throwExpectedCliError(
        `Invalid --agent id. Run ${formatCliCommand("openclaw agents list")} to see configured agents.`,
      );
    }
    requestedAgentId = resolveConfiguredAgentId(cfg, normalized.value);
  }
  const resolvedAgentId = resolveSessionAgentId({
    sessionKey:
      requestedSession ||
      (!requestedAgentId && cfg.session?.scope === "global" ? "global" : undefined),
    config: cfg,
    agentId: requestedAgentId,
  });

  const sessionKey =
    requestedSession === "global"
      ? requestedSession
      : toAgentStoreSessionKey({
          agentId: resolvedAgentId,
          requestKey: requestedSession,
          mainKey: cfg.session?.mainKey,
        });

  const storePath = resolveSessionStorePathCore(cfg.session?.store, {
    agentId: resolvedAgentId,
  });
  const canonicalSessionKey =
    sessionKey === "global"
      ? sessionKey
      : canonicalizeMainSessionAlias({ cfg, agentId: resolvedAgentId, sessionKey });
  const globalRowOwner =
    canonicalSessionKey === "global"
      ? resolvePersistedSessionStoreOwnerForTarget({
          config: cfg,
          sessionKey: "global",
          storePath,
        })
      : { kind: "none" as const };
  const lookupSessionKey =
    canonicalSessionKey === "global" &&
    (globalRowOwner.kind === "retired" ||
      (globalRowOwner.kind === "configured" &&
        globalRowOwner.agentId !== normalizeAgentId(resolvedAgentId)))
      ? sessionKey
      : canonicalSessionKey;
  const sessionEntry = await readSessionEntryReadOnlyInWorker({
    agentId: resolvedAgentId,
    sessionKey: lookupSessionKey,
    storePath,
  });

  const toolPolicy = resolveSandboxToolPolicyForAgent(cfg, resolvedAgentId);
  const sandboxRuntime = resolveSandboxRuntimeStatus({
    cfg,
    sessionKey,
    agentId: resolvedAgentId,
    classificationAgentId: resolvedAgentId,
    preparedSessionEntry: sessionEntry ?? null,
  });
  const configuredSandbox = resolveSandboxConfigForAgent(cfg, resolvedAgentId);
  const sandboxCfg = sandboxRuntime.sandboxRequired
    ? {
        ...configuredSandbox,
        scope: "agent" as const,
        workspaceAccess: sandboxRuntime.workspaceAccess,
      }
    : configuredSandbox;
  const mainSessionKey = sandboxRuntime.mainSessionKey;
  const sessionIsSandboxed = sandboxRuntime.sandboxed;

  const agentConfig = resolveAgentConfig(cfg, resolvedAgentId);
  const configuredWorkspaceDir = resolveAgentWorkspaceDir(cfg, resolvedAgentId);
  const sessionWorkspaceDir = resolveIngressWorkspaceOverrideForSessionRun({
    spawnedBy: sessionEntry?.spawnedBy,
    workspaceDir: sessionEntry?.spawnedWorkspaceDir,
    cwd: sessionEntry?.spawnedCwd,
  });
  const effectiveAgentWorkspaceDir = sessionWorkspaceDir ?? configuredWorkspaceDir;
  const directRuntimeCwd =
    normalizeOptionalString(sessionEntry?.spawnedCwd) ?? effectiveAgentWorkspaceDir;
  const workspaceLayout = resolveSandboxWorkspaceLayoutPaths({
    cfg: sandboxCfg,
    agentId: resolvedAgentId,
    isolationSubject: sandboxRuntime.isolationSubject,
    rawSessionKey:
      sessionKey === "global"
        ? buildAgentMainSessionKey({
            agentId: resolvedAgentId,
            mainKey: normalizeMainKey(cfg.session?.mainKey),
          })
        : sessionKey,
    workspaceDir: effectiveAgentWorkspaceDir,
  });
  const sandboxWorkdir = getSandboxBackendWorkdirResolver(sandboxCfg.backend)?.({
    sessionKey,
    scopeKey: workspaceLayout.scopeKey,
    workspaceDir: workspaceLayout.workspaceDir,
    agentWorkspaceDir: workspaceLayout.agentWorkspaceDir,
    skillsWorkspaceDir: workspaceLayout.skillsWorkspaceDir,
    cfg: sandboxCfg,
  });
  const effectiveHostWorkspaceRoot = sessionIsSandboxed
    ? workspaceLayout.workspaceDir
    : workspaceLayout.agentWorkspaceDir;
  const runtimeWorkdir = sessionIsSandboxed ? sandboxWorkdir : directRuntimeCwd;
  const workspaceSource = sessionIsSandboxed ? workspaceLayout.workspaceSource : "direct";
  const usesLocalContainerMounts =
    sandboxCfg.backend.toLowerCase() === "docker" || sandboxCfg.backend.toLowerCase() === "podman";
  const refusedBinds =
    sessionIsSandboxed && usesLocalContainerMounts
      ? [
          ...iterateSandboxBindRefusals(
            {
              ...sandboxCfg.docker,
              allowedSourceRoots: [workspaceLayout.workspaceDir, workspaceLayout.agentWorkspaceDir],
            },
            sandboxCfg.backend,
          ),
        ]
      : [];
  const refusedBindSpecs = new Set(refusedBinds.map(({ bind }) => bind));
  const workspaceMounts =
    sessionIsSandboxed && usesLocalContainerMounts && sandboxWorkdir
      ? buildSandboxFsMounts({
          workspaceDir: workspaceLayout.workspaceDir,
          agentWorkspaceDir: workspaceLayout.agentWorkspaceDir,
          skillsWorkspaceDir: workspaceLayout.skillsWorkspaceDir,
          workspaceAccess: sandboxCfg.workspaceAccess,
          containerName: "",
          containerWorkdir: sandboxWorkdir,
          docker: {
            ...sandboxCfg.docker,
            binds: sandboxCfg.docker.binds?.filter((bind) => !refusedBindSpecs.has(bind)),
          },
        })
      : [];

  const normalizedCandidate = normalizeOptionalLowercaseString(
    sessionDeliveryChannel(sessionEntry),
  );
  let channel: string | undefined =
    normalizedCandidate === INTERNAL_MESSAGE_CHANNEL
      ? INTERNAL_MESSAGE_CHANNEL
      : resolveExplainChannelId(normalizedCandidate);
  if (channel === undefined) {
    const parsed = parseAgentSessionKey(sessionKey);
    if (parsed) {
      const sessionChannel = parsed.rest.trim().split(":").find(Boolean);
      const configuredMainKey = normalizeMainKey(cfg.session?.mainKey);
      if (sessionChannel && sessionChannel !== configuredMainKey) {
        const candidate = normalizeOptionalLowercaseString(sessionChannel);
        if (candidate) {
          channel =
            candidate === INTERNAL_MESSAGE_CHANNEL
              ? INTERNAL_MESSAGE_CHANNEL
              : resolveExplainChannelId(candidate);
        }
      }
    }
  }

  const elevatedGlobal = cfg.tools?.elevated;
  const elevatedAgent = agentConfig?.tools?.elevated;
  const elevatedGlobalEnabled = elevatedGlobal?.enabled !== false;
  const elevatedAgentEnabled = elevatedAgent?.enabled !== false;
  const elevatedEnabled = elevatedGlobalEnabled && elevatedAgentEnabled;

  const globalAllowTokens = normalizeStringifiedEntries(
    channel ? elevatedGlobal?.allowFrom?.[channel] : undefined,
  );
  const agentAllowTokens = normalizeStringifiedEntries(
    channel ? elevatedAgent?.allowFrom?.[channel] : undefined,
  );

  const elevatedAllowedByConfig =
    elevatedEnabled &&
    Boolean(channel) &&
    globalAllowTokens.length > 0 &&
    (elevatedAgent?.allowFrom ? agentAllowTokens.length > 0 : true);

  const elevatedAlwaysAllowedByConfig =
    elevatedAllowedByConfig &&
    globalAllowTokens.includes("*") &&
    (elevatedAgent?.allowFrom ? agentAllowTokens.includes("*") : true);

  const elevatedFailures: Array<{ gate: string; key: string }> = [];
  for (const [failed, gate, key] of [
    [!elevatedGlobalEnabled, "enabled", "tools.elevated.enabled"],
    [!elevatedAgentEnabled, "enabled", "agents.entries.*.tools.elevated.enabled"],
    [channel && globalAllowTokens.length === 0, "allowFrom", `tools.elevated.allowFrom.${channel}`],
    [
      channel && elevatedAgent?.allowFrom && agentAllowTokens.length === 0,
      "allowFrom",
      `agents.entries.*.tools.elevated.allowFrom.${channel}`,
    ],
  ] as const) {
    if (failed) {
      elevatedFailures.push({ gate, key });
    }
  }

  const fixIt: string[] = [];
  if (sandboxCfg.mode !== "off") {
    fixIt.push("agents.defaults.sandbox.mode=off");
    fixIt.push("agents.entries.*.sandbox.mode=off");
  }
  fixIt.push("tools.sandbox.tools.allow");
  fixIt.push("tools.sandbox.tools.alsoAllow");
  fixIt.push("tools.sandbox.tools.deny");
  fixIt.push("agents.entries.*.tools.sandbox.tools.allow");
  fixIt.push("agents.entries.*.tools.sandbox.tools.alsoAllow");
  fixIt.push("agents.entries.*.tools.sandbox.tools.deny");
  fixIt.push("tools.elevated.enabled");
  if (channel) {
    fixIt.push(`tools.elevated.allowFrom.${channel}`);
  }

  const payload = {
    docsUrl: SANDBOX_DOCS_URL,
    agentId: resolvedAgentId,
    sessionKey,
    mainSessionKey,
    sandbox: {
      mode: sandboxCfg.mode,
      scope: sandboxCfg.scope,
      backend: sandboxCfg.backend,
      workspaceAccess: sandboxCfg.workspaceAccess,
      workspaceRoot: sandboxCfg.workspaceRoot,
      effectiveHostWorkspaceRoot,
      runtimeWorkdir,
      workspaceMounts,
      refusedBinds,
      workspaceSource,
      sessionIsSandboxed,
      tools: {
        allow: toolPolicy.allow,
        deny: toolPolicy.deny,
        sources: toolPolicy.sources,
      },
    },
    elevated: {
      enabled: elevatedEnabled,
      channel,
      allowedByConfig: elevatedAllowedByConfig,
      alwaysAllowedByConfig: elevatedAlwaysAllowedByConfig,
      allowFrom: {
        global: channel ? globalAllowTokens : undefined,
        agent: elevatedAgent?.allowFrom && channel ? agentAllowTokens : undefined,
      },
      failures: elevatedFailures,
    },
    fixIt,
  } as const;

  if (opts.json) {
    writeRuntimeJson(runtime, payload);
    return;
  }

  const model =
    sessionIsSandboxed &&
    sessionEntry?.execHost !== "node" &&
    resolveSessionDispatchKind(sessionKey, sessionEntry) === "agent"
      ? resolveSessionModelRef(cfg, sessionEntry, resolvedAgentId)
      : undefined;
  const hostClaude =
    model &&
    resolveSessionRuntimeExecutionMetadata({
      cfg,
      agentId: resolvedAgentId,
      sessionKey,
      sessionEntry,
      provider: model.provider,
      modelId: model.model,
    })?.id === "claude-cli";

  const rich = isRich();
  const heading = (value: string) => colorize(rich, theme.heading, value);
  const key = (value: string) => colorize(rich, theme.muted, value);
  const value = (val: string) => colorize(rich, theme.info, terminalText`${val}`);
  const ok = (val: string) => colorize(rich, theme.success, val);
  const warn = (val: string) => colorize(rich, theme.warn, val);
  const err = (val: string) => colorize(rich, theme.error, val);
  const bool = (flag: boolean) => (flag ? ok("true") : err("false"));

  const lines = [
    heading("Effective sandbox:"),
    `  ${key("agentId:")} ${value(payload.agentId)}`,
    `  ${key("sessionKey:")} ${value(payload.sessionKey)}`,
    `  ${key("mainSessionKey:")} ${value(payload.mainSessionKey)}`,
    ...(hostClaude
      ? [warn("  Tool sandbox: enabled"), "  Claude Code runs on the host, outside the sandbox."]
      : [`  ${key("runtime:")} ${sessionIsSandboxed ? warn("sandboxed") : ok("direct")}`]),
    `  ${key("mode:")} ${value(payload.sandbox.mode)} ${key("scope:")} ${value(
      payload.sandbox.scope,
    )}`,
    `  ${key("workspaceAccess:")} ${value(
      payload.sandbox.workspaceAccess,
    )} ${key("workspaceRoot:")} ${value(payload.sandbox.workspaceRoot)}`,
    `  ${key("effectiveHostWorkspaceRoot:")} ${value(payload.sandbox.effectiveHostWorkspaceRoot)}`,
    `  ${key("backend:")} ${value(payload.sandbox.backend)} ${key("runtimeWorkdir:")} ${value(
      payload.sandbox.runtimeWorkdir ?? "(direct host)",
    )} ${key("workspaceSource:")} ${value(payload.sandbox.workspaceSource)}`,
  ];
  if (payload.sandbox.workspaceMounts.length > 0) {
    lines.push(`  ${key("workspaceMounts:")}`);
    for (const mount of payload.sandbox.workspaceMounts) {
      lines.push(
        `    - ${value(mount.hostRoot)} -> ${value(mount.containerRoot)} ${key(
          mount.writable ? "rw" : "ro",
        )} ${key(terminalText`(${mount.source})`)}`,
      );
    }
  }
  if (payload.sandbox.refusedBinds.length > 0) {
    lines.push(`  ${err("Refused bind mounts:")}`);
    for (const { message } of payload.sandbox.refusedBinds) {
      lines.push(`    - ${value(message)}`);
    }
  }
  lines.push(
    "",
    heading("Sandbox tool policy:"),
    `  ${key(terminalText`allow (${payload.sandbox.tools.sources.allow.source}):`)} ${value(
      payload.sandbox.tools.allow.join(", ") || "(empty)",
    )}`,
    `  ${key(terminalText`deny  (${payload.sandbox.tools.sources.deny.source}):`)} ${value(
      payload.sandbox.tools.deny.join(", ") || "(empty)",
    )}`,
    "",
    heading("Elevated:"),
    `  ${key("enabled:")} ${bool(payload.elevated.enabled)}`,
    `  ${key("channel:")} ${value(payload.elevated.channel ?? "(unknown)")}`,
    `  ${key("allowedByConfig:")} ${bool(payload.elevated.allowedByConfig)}`,
  );
  if (payload.elevated.failures.length > 0) {
    lines.push(
      `  ${key("failing gates:")} ${warn(
        terminalText`${payload.elevated.failures.map((f) => `${f.gate} (${f.key})`).join(", ")}`,
      )}`,
    );
  }
  if (payload.sandbox.mode === "non-main" && payload.sandbox.sessionIsSandboxed) {
    lines.push("");
    lines.push(
      `${warn("Hint:")} sandbox mode is non-main; use main session key to run direct: ${value(
        payload.mainSessionKey,
      )}`,
    );
  }
  lines.push("", heading("Fix-it:"));
  for (const keyLocal of payload.fixIt) {
    lines.push(terminalText`  - ${keyLocal}`);
  }
  lines.push(
    "",
    `${key("Docs:")} ${formatDocsLink("/cli/sandbox", "docs.openclaw.ai/cli/sandbox")}`,
  );

  runtime.log(`${lines.join("\n")}\n`);
}
