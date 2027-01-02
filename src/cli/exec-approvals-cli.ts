import fs from "node:fs/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { Command } from "commander";
import JSON5 from "json5";
import { Value } from "typebox/value";
import {
  isWellFormedApprovalId,
  type ApprovalDecision,
  type ApprovalGetResult,
  type ApprovalKind,
  type ApprovalResolveResult,
} from "../../packages/gateway-protocol/src/index.js";
import { ApprovalScopeSchema } from "../../packages/gateway-protocol/src/schema/approvals.js";
import type {
  ExecApprovalGrantsListResult,
  ExecApprovalGrantsRevokeResult,
  ExecApprovalStandingGrant,
  ExecApprovalsNodeSetParams,
} from "../../packages/gateway-protocol/src/schema/exec-approvals.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import {
  getTerminalTableWidth,
  renderTerminalSafeTable,
} from "../../packages/terminal-core/src/table.js";
import { isRich, theme } from "../../packages/terminal-core/src/theme.js";
import { resolveConfiguredAgentId } from "../agents/agent-scope-config.js";
import { readBestEffortConfig, type OpenClawConfig } from "../config/config.js";
import { ADMIN_SCOPE, APPROVALS_SCOPE, type OperatorScope } from "../gateway/method-scopes.js";
import { buildPendingApprovalView } from "../infra/approval-view-model.js";
import { readFileDescriptorBounded } from "../infra/boundary-file-read.js";
import { formatErrorMessage, hasErrnoCode } from "../infra/errors.js";
import { loginApprovalDisplay } from "../infra/exec-approval-reply.js";
import { escapeApprovalReviewJson } from "../infra/exec-approval-text-sanitize.js";
import {
  displayLoginDirectory,
  hasLoginApprovalWarning,
  LOGIN_APPROVAL_WARNING,
  LOGIN_STARTUP_WARNING,
} from "../infra/exec-approvals-core.js";
import {
  collectExecPolicyScopeSnapshots,
  SESSION_EXEC_OVERRIDES_NOTE,
} from "../infra/exec-approvals-effective.js";
import {
  getLegacyExecApprovalsAgentError,
  redactExecApprovals,
  type ExecApprovalsAgent,
  type ExecApprovalsDefaults,
  type ExecApprovalsFile,
} from "../infra/exec-approvals.js";
import {
  classifyExecAllowlistScope,
  hasPathSelector,
  requiresExecApprovalRenewal,
} from "../infra/exec-command-resolution.js";
import { formatTimeAgo } from "../infra/format-time/format-relative.ts";
import { sanitizeSystemRunEnvOverrides } from "../infra/host-env-security.js";
import { buildNodeShellCommand } from "../infra/node-shell.js";
import { parsePreparedSystemRunPayload } from "../infra/system-run-approval-context.js";
import { decodeUtf8Input } from "../infra/utf8-input.js";
import { defaultRuntime } from "../runtime.js";
import { runOutsideAsyncWorkScope } from "../shared/async-work-scope.js";
import { shellEscape } from "../shared/shell-quote.js";
import {
  EXEC_APPROVALS_STDIN_MAX_BYTES,
  formatCliError,
  readStdin,
  renderEffectivePolicyTable,
  runApprovalsAction,
} from "./exec-approvals-cli.shared.js";
import { loadSnapshotLocal, saveSnapshotLocal } from "./exec-approvals-local.js";
import { registerNativeExecApprovalsCli } from "./exec-approvals-native-cli.js";
import { callGatewayFromCli } from "./gateway-rpc.js";
import { formatDocsHelp, formatHelpExamples } from "./help-format.js";
import { nodesCallOpts, resolveCliNode } from "./nodes-cli/rpc.js";
import type { NodesRpcOpts } from "./nodes-cli/types.js";
import { parseOptionalPositiveInteger } from "./parse-positive-integer.js";
import { applyParentDefaultHelpAction } from "./program/parent-default-help.js";

type FileExecApprovalsSnapshot = Awaited<ReturnType<typeof loadSnapshotLocal>> & {
  resolvedDefaults?: Required<ExecApprovalsDefaults>;
};

type NativeExecApprovalPolicy = NonNullable<ExecApprovalsNodeSetParams["native"]>;
type NativeExecApprovalRule = NativeExecApprovalPolicy["rules"][number];
type NativeExecApprovalAction = NativeExecApprovalRule["action"];
type NativeExecApprovalsSnapshot =
  | {
      enabled: true;
      hash: string;
      baseHash?: string;
      defaultAction: NativeExecApprovalAction;
      rules: NativeExecApprovalRule[];
      constraints?: Record<string, boolean>;
    }
  | { enabled: false; message?: string };
type ExecApprovalsSnapshot = FileExecApprovalsSnapshot | NativeExecApprovalsSnapshot;

type ConfigSnapshotLike = {
  config?: OpenClawConfig;
};
type ApprovalsTargetSource = "gateway" | "node" | "local";
const APPROVALS_GET_DEFAULT_TIMEOUT_MS = 60_000;

type ExecApprovalsCliOpts = NodesRpcOpts & {
  node?: string;
  gateway?: boolean;
  file?: string;
  stdin?: boolean;
  agent?: string;
  reason?: string;
  expiresInDays?: string;
  reviewedLogin?: boolean;
};

type PendingApprovalCliEntry = NonNullable<ReturnType<typeof readPendingApprovalEntry>>;

const APPROVAL_DECISIONS = ["allow-once", "allow-always", "deny"] as const;
const PENDING_APPROVAL_SUMMARY_MAX_LENGTH = 96;
const APPROVAL_ID_TOKEN_PREFIX = "id64_";
const APPROVAL_TERMINAL_UNSAFE_CHAR =
  /^[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\u115F\u1160\u3164\uFFA0]$/u;

async function readApprovalsFile(filePath: string): Promise<string> {
  const handle = await fs.open(filePath, "r").catch((err: unknown) => {
    if (hasErrnoCode(err, "ENOENT")) {
      throw new Error(`Exec approvals file not found: ${filePath}`);
    }
    throw err;
  });
  try {
    const bytes = await readFileDescriptorBounded(handle.fd, EXEC_APPROVALS_STDIN_MAX_BYTES);
    return decodeUtf8Input(bytes, "Exec approvals file");
  } finally {
    await handle.close();
  }
}

function resolveTargetNode(opts: ExecApprovalsCliOpts): string | undefined {
  const nodeTarget = normalizeOptionalString(opts.node);
  if (opts.gateway && nodeTarget) {
    throw new Error("Pass only one of --gateway or --node.");
  }
  if (opts.node !== undefined && !nodeTarget) {
    throw new Error("--node must not be blank");
  }
  return nodeTarget;
}

async function loadSnapshot(
  opts: ExecApprovalsCliOpts,
  nodeId: string | null,
): Promise<ExecApprovalsSnapshot> {
  const method = nodeId ? "exec.approvals.node.get" : "exec.approvals.get";
  const params = nodeId ? { nodeId } : {};
  return (await callGatewayFromCli(method, opts, params)) as ExecApprovalsSnapshot;
}

function isFileApprovalsSnapshot(
  snapshot: ExecApprovalsSnapshot,
): snapshot is FileExecApprovalsSnapshot {
  return "file" in snapshot;
}

function isNativeApprovalsSnapshot(
  snapshot: ExecApprovalsSnapshot,
): snapshot is NativeExecApprovalsSnapshot {
  return "enabled" in snapshot;
}

function parseNativeAction(value: unknown, label: string): NativeExecApprovalAction {
  if (value === "allow" || value === "deny" || value === "prompt") {
    return value;
  }
  throw new Error(`${label} must be allow, deny, or prompt.`);
}

async function loadSnapshotTarget(opts: ExecApprovalsCliOpts): Promise<{
  snapshot: ExecApprovalsSnapshot;
  nodeId: string | null;
  platform?: string;
  source: ApprovalsTargetSource;
}> {
  const node = resolveTargetNode(opts);
  if (!opts.gateway && !node) {
    return {
      snapshot: await loadSnapshotLocal(),
      nodeId: null,
      source: "local",
      platform: process.platform,
    };
  }
  const target = node ? await resolveCliNode(opts, node) : null;
  const nodeId = target?.nodeId ?? null;
  const snapshot = await loadSnapshot(opts, nodeId);
  return {
    snapshot,
    nodeId,
    source: nodeId ? "node" : "gateway",
    platform: normalizeOptionalString(target?.platform),
  };
}

function requireTrimmedNonEmpty(value: string, message: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(message);
  }
  return trimmed;
}

async function loadWritableSnapshotTarget(opts: ExecApprovalsCliOpts) {
  const target = await loadSnapshotTarget(opts);
  const { snapshot, nodeId, source } = target;
  const targetLabel = source === "local" ? "local" : nodeId ? `node:${nodeId}` : "gateway";
  if (isNativeApprovalsSnapshot(snapshot) && !snapshot.enabled) {
    throw new Error(
      "Host-native exec approvals are disabled on this node and cannot be configured remotely.",
    );
  }
  const baseHash = "hash" in snapshot ? snapshot.hash : undefined;
  if (!baseHash) {
    throw new Error("Exec approvals hash missing; reload and retry.");
  }
  return { ...target, targetLabel, baseHash };
}

type SaveSnapshotTargetedParams = {
  opts: ExecApprovalsCliOpts;
  source: ApprovalsTargetSource;
  nodeId: string | null;
  platform?: string;
  baseHash: string;
  targetLabel: string;
} & ({ file: ExecApprovalsFile } | { native: NativeExecApprovalPolicy });

async function saveSnapshotTargeted(params: SaveSnapshotTargetedParams): Promise<void> {
  let next: ExecApprovalsSnapshot;
  if ("native" in params) {
    if (params.source !== "node" || !params.nodeId) {
      throw new Error("Host-native exec approvals can only target a node.");
    }
    await callGatewayFromCli("exec.approvals.node.set", params.opts, {
      nodeId: params.nodeId,
      native: params.native,
      baseHash: params.baseHash,
    });
    next = await runOutsideAsyncWorkScope(() => loadSnapshot(params.opts, params.nodeId));
  } else {
    const legacyAgentError = getLegacyExecApprovalsAgentError(params.file);
    if (legacyAgentError) {
      throw new Error(legacyAgentError);
    }
    if (params.source === "local") {
      if (!params.opts.json) {
        defaultRuntime.log(theme.muted("Writing approvals for this state root."));
      }
      next = await saveSnapshotLocal(params.file, params.baseHash);
    } else {
      const { opts, nodeId, file, baseHash } = params;
      next = (await callGatewayFromCli(
        nodeId ? "exec.approvals.node.set" : "exec.approvals.set",
        opts,
        nodeId ? { nodeId, file, baseHash } : { file, baseHash },
      )) as ExecApprovalsSnapshot;
    }
  }
  if (params.opts.json) {
    defaultRuntime.writeJson(isFileApprovalsSnapshot(next) ? redactExecApprovals(next) : next, 0);
    return;
  }
  defaultRuntime.log(theme.muted(`Target: ${params.targetLabel}`));
  renderApprovalsSnapshot(next, params.targetLabel, params.platform);
}

function isApprovalDecision(value: string): value is ApprovalDecision {
  return (APPROVAL_DECISIONS as readonly string[]).includes(value);
}

function shortenPendingApprovalSummary(value: string): string {
  if (value.length <= PENDING_APPROVAL_SUMMARY_MAX_LENGTH) {
    return value;
  }
  return `${truncateUtf16Safe(value, PENDING_APPROVAL_SUMMARY_MAX_LENGTH - 3)}...`;
}

function escapeApprovalTextForTerminal(value: string): string {
  let escaped = "";
  for (const char of value) {
    if (char === "\\") {
      escaped += "\\\\";
      continue;
    }
    if (APPROVAL_TERMINAL_UNSAFE_CHAR.test(char)) {
      escaped += `\\u{${char.codePointAt(0)?.toString(16).toUpperCase() ?? "FFFD"}}`;
      continue;
    }
    escaped += char;
  }
  return escaped;
}

function escapePendingApprovalSummary(entry: PendingApprovalCliEntry): string {
  return entry.kind === "system-agent"
    ? escapeApprovalReviewJson(entry.summary)
    : escapeApprovalTextForTerminal(entry.summary);
}

const APPROVAL_ID_TERMINAL_SAFE_RE = /^[A-Za-z0-9._:][A-Za-z0-9._:-]{0,127}$/;

function formatApprovalIdForTerminal(value: string): string {
  if (APPROVAL_ID_TERMINAL_SAFE_RE.test(value)) {
    return value;
  }
  return `${APPROVAL_ID_TOKEN_PREFIX}${Buffer.from(value, "utf16le").toString("base64url")}`;
}

function decodeDisplayedApprovalId(value: string): string | null {
  if (!value.startsWith(APPROVAL_ID_TOKEN_PREFIX)) {
    return null;
  }
  const encoded = value.slice(APPROVAL_ID_TOKEN_PREFIX.length);
  if (!encoded || !/^[a-zA-Z0-9_-]+$/.test(encoded)) {
    return null;
  }
  const decoded = Buffer.from(encoded, "base64url").toString("utf16le");
  return Buffer.from(decoded, "utf16le").toString("base64url") === encoded ? decoded : null;
}

function readPendingApprovalEntry(value: unknown, kind: ApprovalKind) {
  if (!isRecord(value) || !isRecord(value.request)) {
    return null;
  }
  const id = typeof value.id === "string" && isWellFormedApprovalId(value.id) ? value.id : null;
  const createdAtMs = value.createdAtMs;
  const expiresAtMs = value.expiresAtMs;
  if (
    !id ||
    typeof createdAtMs !== "number" ||
    !Number.isFinite(createdAtMs) ||
    typeof expiresAtMs !== "number" ||
    !Number.isFinite(expiresAtMs)
  ) {
    return null;
  }
  const request = value.request;
  const agentId = normalizeOptionalString(request.agentId) ?? null;
  const sessionKey = normalizeOptionalString(request.sessionKey) ?? null;
  const command = typeof request.command === "string" && request.command ? request.command : null;
  const title = typeof request.title === "string" && request.title ? request.title : null;
  const description =
    typeof request.description === "string" && request.description ? request.description : null;
  const prose = title && description ? `${title}: ${description}` : (title ?? description);
  const warningText = typeof request.warningText === "string" ? request.warningText : undefined;
  const loginOperation = normalizeOptionalString(request.loginOperation);
  const isLogin = kind === "exec" && (loginOperation || hasLoginApprovalWarning(warningText));
  const scope =
    isLogin && Value.Check(ApprovalScopeSchema, request.scope) ? request.scope : undefined;
  const login = isLogin
    ? buildPendingApprovalView({
        id,
        createdAtMs,
        expiresAtMs,
        request: {
          command: command ?? "",
          agentId,
          warningText,
          loginOperation,
          ask: normalizeOptionalString(request.ask),
          unavailableDecisions:
            Array.isArray(request.unavailableDecisions) &&
            request.unavailableDecisions.includes("allow-always")
              ? ["allow-always"]
              : [],
          host: normalizeOptionalString(request.host),
          nodeId: normalizeOptionalString(request.nodeId),
          cwd: typeof request.cwd === "string" && request.cwd.trim() ? request.cwd : undefined,
          envKeys: Array.isArray(request.envKeys)
            ? request.envKeys.filter((key): key is string => typeof key === "string")
            : undefined,
          scope,
        },
      })
    : undefined;
  const reviewedLogin = Boolean(
    login?.approvalKind === "exec" &&
    login.cwd &&
    (!request.scope || scope) &&
    login.actions.some(({ action }) => action?.type === "approval" && action.reviewedOperation),
  );
  const display = login && loginApprovalDisplay(login, !reviewedLogin);
  const summarySource =
    login?.approvalKind === "exec"
      ? login.commandText
      : kind === "exec"
        ? command
        : kind === "plugin" && command
          ? `${prose ? `${prose} — ` : ""}Command: ${command}`
          : prose;
  return {
    id,
    kind,
    agentId,
    sessionKey,
    createdAtMs,
    expiresAtMs,
    summary: summarySource ?? "(summary unavailable)",
    ...(login?.approvalKind === "exec"
      ? {
          warningText: display?.warningText ?? warningText,
          metadata: (display?.metadata ?? login.metadata).map((field) =>
            field.label === "CWD" && login.cwd ? { label: field.label, value: login.cwd } : field,
          ),
          reviewedLogin,
        }
      : {}),
  };
}

function printPendingApproval(entry: PendingApprovalCliEntry) {
  defaultRuntime.log(
    `${formatApprovalIdForTerminal(entry.id)}: ${escapePendingApprovalSummary(entry)}`,
  );
  if (entry.metadata) {
    for (const { label, value } of entry.metadata) {
      const text = label === "CWD" ? displayLoginDirectory(value) : value;
      defaultRuntime.log(`${label}: ${escapeApprovalTextForTerminal(text)}`);
    }
    const recovery = "Review the full request in OpenClaw to approve.";
    const warning = entry.warningText;
    if (warning) {
      const notice = hasLoginApprovalWarning(warning)
        ? LOGIN_APPROVAL_WARNING
        : LOGIN_STARTUP_WARNING;
      if (warning === notice || warning.startsWith(notice + "\n")) {
        defaultRuntime.log(notice.replace("Always allow", (label) => theme.heading(label)));
        const extra = warning.slice(notice.length + 1);
        if (extra) {
          defaultRuntime.log(escapeApprovalTextForTerminal(extra));
        }
      } else {
        defaultRuntime.log(escapeApprovalTextForTerminal(warning));
      }
    }
    if (entry.reviewedLogin) {
      defaultRuntime.log(
        "After reviewing, include --reviewed-login with approvals resolve to allow this request.",
      );
    } else if (!warning?.endsWith(recovery)) {
      defaultRuntime.log(recovery);
    }
  }
}

function readPendingApprovalList(value: unknown, kind: ApprovalKind): PendingApprovalCliEntry[] {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid ${kind} approval list response.`);
  }
  return value.flatMap((entry) => {
    const parsed = readPendingApprovalEntry(entry, kind);
    return parsed ? [parsed] : [];
  });
}

async function loadPendingApprovals(
  opts: ExecApprovalsCliOpts,
): Promise<PendingApprovalCliEntry[]> {
  const listCall = (method: string) =>
    callGatewayFromCli(method, opts, {}, { scopes: [ADMIN_SCOPE] });
  const [exec, plugin, systemAgent] = await Promise.all([
    listCall("exec.approval.list"),
    listCall("plugin.approval.list"),
    listCall("openclaw.approval.list"),
  ]);
  return [
    ...readPendingApprovalList(exec, "exec"),
    ...readPendingApprovalList(plugin, "plugin"),
    ...readPendingApprovalList(systemAgent, "system-agent"),
  ].toSorted((a, b) => b.createdAtMs - a.createdAtMs);
}

function describeGrantState(grant: ExecApprovalStandingGrant, nowMs: number): string {
  if (grant.revokedAtMs !== null) {
    return `revoked${grant.revokedBy ? ` by ${escapeApprovalTextForTerminal(grant.revokedBy)}` : ""}`;
  }
  if (grant.expiresAtMs !== null && grant.expiresAtMs <= nowMs) {
    return "expired";
  }
  if (grant.expiresAtMs !== null) {
    const days = Math.max(1, Math.ceil((grant.expiresAtMs - nowMs) / 86_400_000));
    return `expires in ${days}d`;
  }
  return "until revoked";
}

function formatResolver(approval: ApprovalResolveResult["approval"]): string {
  const resolver = approval.resolver;
  if (!resolver) {
    return "unknown resolver";
  }
  return resolver.id
    ? `${resolver.kind}:${escapeApprovalTextForTerminal(resolver.id)}`
    : resolver.kind;
}

async function loadConfigForApprovalsTarget(params: {
  opts: ExecApprovalsCliOpts;
  source: ApprovalsTargetSource;
}) {
  try {
    if (params.source === "local") {
      return { config: await readBestEffortConfig(), timedOut: false };
    }
    const snapshot = (await callGatewayFromCli(
      "config.get",
      params.opts,
      {},
    )) as ConfigSnapshotLike;
    return {
      config: snapshot.config && typeof snapshot.config === "object" ? snapshot.config : null,
      timedOut: false,
    };
  } catch (err) {
    return {
      config: null,
      timedOut: /^gateway timeout after \d+ms\b/i.test(formatCliError(err)),
    };
  }
}

function renderApprovalsSummary(rows: Array<{ Field: string; Value: string }>, width: number) {
  defaultRuntime.log(isRich() ? theme.heading("Approvals") : "Approvals");
  defaultRuntime.log(
    renderTerminalSafeTable({
      width,
      columns: [
        { key: "Field", header: "Field", minWidth: 8 },
        { key: "Value", header: "Value", minWidth: 24, flex: true },
      ],
      rows,
    }).trimEnd(),
  );
}

function renderApprovalsSnapshot(
  snapshot: ExecApprovalsSnapshot,
  targetLabel: string,
  platform?: string,
) {
  if (isNativeApprovalsSnapshot(snapshot)) {
    const nativeRich = isRich();
    const nativeHeading = (text: string) => (nativeRich ? theme.heading(text) : text);
    const nativeMuted = (text: string) => (nativeRich ? theme.muted(text) : text);
    const nativeRules = snapshot.enabled ? snapshot.rules : [];
    const nativeSummaryRows = [
      { Field: "Target", Value: targetLabel },
      { Field: "Kind", Value: "host-native" },
      { Field: "Enabled", Value: snapshot.enabled ? "yes" : "no" },
      { Field: "Hash", Value: snapshot.enabled ? snapshot.hash : "unavailable" },
      {
        Field: "Default",
        Value: snapshot.enabled ? snapshot.defaultAction : (snapshot.message ?? "unavailable"),
      },
      { Field: "Rules", Value: String(nativeRules.length) },
    ];
    renderApprovalsSummary(nativeSummaryRows, getTerminalTableWidth());
    if (nativeRules.length === 0) {
      defaultRuntime.log("");
      defaultRuntime.log(nativeMuted("No host-native rules."));
      return;
    }
    defaultRuntime.log("");
    defaultRuntime.log(nativeHeading("Rules"));
    defaultRuntime.log(
      renderTerminalSafeTable({
        width: getTerminalTableWidth(),
        columns: [
          { key: "Pattern", header: "Pattern", minWidth: 20, flex: true },
          { key: "Action", header: "Action", minWidth: 8 },
          { key: "Shells", header: "Shells", minWidth: 10, flex: true },
          { key: "Enabled", header: "Enabled", minWidth: 7 },
        ],
        rows: nativeRules.map((rule) => ({
          Pattern: rule.pattern,
          Action: rule.action,
          Shells: rule.shells?.join(", ") || "all",
          Enabled: rule.enabled === false ? "no" : "yes",
        })),
      }).trimEnd(),
    );
    return;
  }
  const rich = isRich();
  const heading = (text: string) => (rich ? theme.heading(text) : text);
  const muted = (text: string) => (rich ? theme.muted(text) : text);
  const tableWidth = getTerminalTableWidth();

  const file = snapshot.file ?? { version: 1 };
  const defaults = file.defaults ?? {};
  const defaultsParts = [
    defaults.security ? `security=${defaults.security}` : null,
    defaults.ask ? `ask=${defaults.ask}` : null,
    defaults.askFallback ? `askFallback=${defaults.askFallback}` : null,
    typeof defaults.autoAllowSkills === "boolean"
      ? `autoAllowSkills=${defaults.autoAllowSkills ? "on" : "off"}`
      : null,
    typeof defaults.allowAlways === "boolean"
      ? `allowAlways=${defaults.allowAlways ? "on" : "off"}`
      : null,
  ].filter((part): part is string => part != null);
  const agents = file.agents ?? {};
  const allowlistRows: Array<{
    Target: string;
    Agent: string;
    Pattern: string;
    Scope: string;
    LastUsed: string;
  }> = [];
  const now = Date.now();
  let broadApplet = false;
  for (const [agentId, agent] of Object.entries(agents)) {
    const allowlist = Array.isArray(agent.allowlist) ? agent.allowlist : [];
    for (const entry of allowlist) {
      const pattern = normalizeOptionalString(entry?.pattern) ?? "";
      if (!pattern) {
        continue;
      }
      const lastUsedAt = typeof entry.lastUsedAt === "number" ? entry.lastUsedAt : null;
      const scope = requiresExecApprovalRenewal(entry, platform ?? "")
        ? platform
          ? "renew"
          : "renew on POSIX"
        : classifyExecAllowlistScope(entry);
      broadApplet ||=
        scope === "any args" && /(?:^|[\\/])(?:busybox|toybox)(?:\.exe)?$/i.test(pattern);
      const login = entry.loginStartup;
      allowlistRows.push({
        Target: targetLabel,
        Agent: agentId,
        Pattern: pattern,
        Scope: login
          ? `${scope}, ${login.expiresAt && login.expiresAt <= now ? "login expired" : "login configured"}`
          : scope,
        LastUsed: lastUsedAt ? formatTimeAgo(Math.max(0, now - lastUsedAt)) : muted("never"),
      });
    }
  }
  const mcpToolRows = Object.entries(agents).flatMap(([agentId, agent]) =>
    (agent.mcpTools ?? []).map((grant) => ({
      Agent: agentId,
      Server: grant.server,
      Tool: grant.tool,
      Added: formatTimeAgo(Math.max(0, now - grant.addedAt)),
    })),
  );

  const summaryRows = [
    { Field: "Target", Value: targetLabel },
    { Field: "Path", Value: snapshot.path },
    {
      Field: "State",
      Value: snapshot.exists ? "stored" : "defaults (no stored overrides)",
    },
    { Field: "Hash", Value: snapshot.hash },
    { Field: "Version", Value: String(file.version ?? 1) },
    { Field: "Socket", Value: file.socket?.path ?? "default" },
    { Field: "Defaults", Value: defaultsParts.length > 0 ? defaultsParts.join(", ") : "none" },
    { Field: "Agents", Value: String(Object.keys(agents).length) },
    { Field: "Allowlist", Value: String(allowlistRows.length) },
    { Field: "MCP tool grants", Value: String(mcpToolRows.length) },
  ];

  renderApprovalsSummary(summaryRows, tableWidth);

  defaultRuntime.log("");
  if (allowlistRows.length > 0) {
    defaultRuntime.log(heading("Allowlist"));
    defaultRuntime.log(
      renderTerminalSafeTable({
        width: tableWidth,
        columns: [
          { key: "Target", header: "Target", minWidth: 10 },
          { key: "Agent", header: "Agent", minWidth: 8 },
          { key: "Pattern", header: "Pattern", minWidth: 20, flex: true },
          { key: "Scope", header: "Scope", minWidth: 10 },
          { key: "LastUsed", header: "Last Used", minWidth: 10 },
        ],
        rows: allowlistRows,
      }).trimEnd(),
    );
    if (broadApplet) {
      defaultRuntime.log(
        theme.warn(
          "Warning: Path-only BusyBox or Toybox rules can allow shell applets. To restrict arguments, replace the broad rule with an argPattern using openclaw approvals set.",
        ),
      );
    }
  } else {
    defaultRuntime.log(muted("No allowlist entries."));
  }
  if (mcpToolRows.length === 0) {
    return;
  }
  defaultRuntime.log("");
  defaultRuntime.log(heading("MCP tool grants"));
  defaultRuntime.log(
    renderTerminalSafeTable({
      width: tableWidth,
      columns: [
        { key: "Agent", header: "Agent", minWidth: 8 },
        { key: "Server", header: "Server", minWidth: 16, flex: true },
        { key: "Tool", header: "Tool", minWidth: 16, flex: true },
        { key: "Added", header: "Added", minWidth: 10 },
      ],
      rows: mcpToolRows,
    }).trimEnd(),
  );
}

function resolveAgentKey(value?: string | null): string {
  return value == null ? "*" : requireTrimmedNonEmpty(value, "--agent must not be blank");
}

async function loadWritableAllowlistAgent(opts: ExecApprovalsCliOpts) {
  const agentKey = resolveAgentKey(opts.agent);
  if (agentKey !== "*") {
    const source = resolveTargetNode(opts) ? "node" : opts.gateway ? "gateway" : "local";
    const { config } = await loadConfigForApprovalsTarget({ opts, source });
    if (!config) {
      throw new Error("Config unavailable; cannot validate --agent.");
    }
    resolveConfiguredAgentId(config, agentKey);
  }
  const target = await loadWritableSnapshotTarget(opts);
  const { snapshot } = target;
  if (isNativeApprovalsSnapshot(snapshot) || !isFileApprovalsSnapshot(snapshot)) {
    throw new Error(
      "Host-native node approvals do not support allowlist mutations; use approvals set --node with host-native JSON.",
    );
  }
  const file = structuredClone(snapshot.file);
  file.version = 1;

  const agent: ExecApprovalsAgent = file.agents?.[agentKey] ?? {};
  const allowlistEntries = Array.isArray(agent.allowlist) ? agent.allowlist : [];

  return { ...target, snapshot, file, agentKey, agent, allowlistEntries };
}

type WritableAllowlistAgentContext = Awaited<ReturnType<typeof loadWritableAllowlistAgent>> & {
  trimmedPattern: string;
};
type AllowlistMutation = (context: WritableAllowlistAgentContext) => boolean;

function registerAllowlistMutationCommand(params: {
  allowlist: Command;
  name: "add" | "remove";
  description: string;
  mutate: AllowlistMutation;
}): void {
  const command = params.allowlist
    .command(`${params.name} <pattern>`)
    .description(params.description)
    .option("--node <node>", "Target node id/name/IP")
    .option("--gateway", "Force gateway approvals", false)
    .option("--agent <id>", 'Agent id (defaults to "*")')
    .action(async (pattern: string, opts: ExecApprovalsCliOpts) => {
      await runApprovalsAction(opts, async () => {
        const trimmedPattern = requireTrimmedNonEmpty(pattern, "Pattern required.");
        if (
          params.name === "add" &&
          /\s/.test(trimmedPattern) &&
          !hasPathSelector(trimmedPattern)
        ) {
          defaultRuntime.error(
            'Warning: Allowlist patterns match the executable only, not its arguments. If you intended to restrict arguments, use argPattern with "openclaw approvals set". See https://docs.openclaw.ai/tools/exec-approvals#restricting-arguments-with-argpattern',
          );
        }
        const context = await loadWritableAllowlistAgent(opts);
        const shouldSave = params.mutate({ ...context, trimmedPattern });
        if (!shouldSave) {
          if (opts.json) {
            defaultRuntime.writeJson(redactExecApprovals(context.snapshot), 0);
          }
          return;
        }
        await saveSnapshotTargeted({ ...context, opts });
      });
    });
  nodesCallOpts(command);
}

export function registerExecApprovalsCli(program: Command) {
  const approvals = program
    .command("approvals")
    .alias("exec-approvals")
    .description("Manage approval policy and pending requests")
    .addHelpText("after", () => formatDocsHelp("/cli/approvals"));

  registerNativeExecApprovalsCli(approvals);

  const pendingCmd = approvals
    .command("pending")
    .description("List pending exec, plugin, and system-agent approvals")
    .action(async (opts: ExecApprovalsCliOpts) => {
      await runApprovalsAction(opts, async () => {
        const entries = await loadPendingApprovals(opts);
        if (opts.json) {
          defaultRuntime.writeJson({ approvals: entries }, 0);
          return;
        }
        if (entries.length === 0) {
          defaultRuntime.log(theme.muted("No pending approvals."));
          return;
        }
        const now = Date.now();
        defaultRuntime.log(
          `${theme.heading("Pending approvals")} ${theme.muted(`(${entries.length})`)}`,
        );
        defaultRuntime.log(
          renderTerminalSafeTable({
            width: getTerminalTableWidth(),
            columns: [
              { key: "ID", header: "ID", minWidth: 16, flex: true },
              { key: "Kind", header: "Kind", minWidth: 12 },
              { key: "AgentSession", header: "Agent / Session", minWidth: 16, flex: true },
              { key: "Requested", header: "Requested", minWidth: 12 },
              { key: "Expires", header: "Expires In", minWidth: 10 },
              {
                key: "Summary",
                header: "Command / Summary",
                minWidth: 20,
                flex: true,
                preserveHomePaths: true,
              },
            ],
            rows: entries.map((entry) => {
              const summary = escapePendingApprovalSummary(entry);
              const formattedId = formatApprovalIdForTerminal(entry.id);
              const parts = [entry.agentId, entry.sessionKey].filter((value): value is string =>
                Boolean(value),
              );
              return {
                ID: formattedId,
                Kind: entry.kind,
                AgentSession:
                  parts.length > 0 ? escapeApprovalTextForTerminal(parts.join(" / ")) : "-",
                Requested: formatTimeAgo(Math.max(0, now - entry.createdAtMs)),
                Expires: formatTimeAgo(Math.max(0, entry.expiresAtMs - now), { suffix: false }),
                Summary: shortenPendingApprovalSummary(summary),
              };
            }),
          }).trimEnd(),
        );
        defaultRuntime.log(theme.heading("Full request text"));
        for (const entry of entries) {
          printPendingApproval(entry);
        }
      });
    });
  nodesCallOpts(pendingCmd);

  const resolveCmd = approvals
    .command("resolve <id> <decision>")
    .description("Resolve a pending approval")
    .option(
      "--reviewed-login",
      "Confirm you reviewed the complete warning about live login startup",
    )
    .option("--reason <text>", "Add a local note to the CLI confirmation")
    .option(
      "--expires-in-days <days>",
      "Allow-always on an automation approval: freeze this grant lifetime instead of the configured default",
    )
    .action(async (idInput: string, decisionInput: string, opts: ExecApprovalsCliOpts) => {
      await runApprovalsAction(opts, async () => {
        if (idInput.length === 0) {
          throw new Error("Approval id required.");
        }
        const rawId = idInput;
        const decision = requireTrimmedNonEmpty(decisionInput, "Decision required.");
        if (!isApprovalDecision(decision)) {
          throw new Error(`Decision must be one of: ${APPROVAL_DECISIONS.join(", ")}.`);
        }
        const reason = opts.reason === undefined ? null : normalizeOptionalString(opts.reason);
        if (opts.reason !== undefined && !reason) {
          throw new Error("Reason must not be empty.");
        }

        const approvalCallOptions = {
          scopes: [ADMIN_SCOPE, APPROVALS_SCOPE] as OperatorScope[],
        };

        const lookupOne = async (id: string, tolerateNotFound = false) => {
          try {
            return (await callGatewayFromCli(
              "approval.get",
              opts,
              { id },
              approvalCallOptions,
            )) as ApprovalGetResult;
          } catch (error) {
            if (
              tolerateNotFound &&
              formatErrorMessage(error).toLowerCase().includes("approval not found")
            ) {
              return null;
            }
            throw error;
          }
        };

        const decodedId = decodeDisplayedApprovalId(rawId);
        let id = rawId;
        let lookup: ApprovalGetResult;
        if (decodedId && decodedId !== rawId) {
          const [rawLookup, decodedLookup] = await Promise.all([
            lookupOne(rawId, true),
            lookupOne(decodedId, true),
          ]);
          if (rawLookup && decodedLookup) {
            throw new Error(
              "Approval id is ambiguous: it matches both a raw id and a displayed id token. This CLI cannot resolve it safely.",
            );
          }
          if (rawLookup) {
            lookup = rawLookup;
          } else if (decodedLookup) {
            id = decodedId;
            lookup = decodedLookup;
          } else {
            throw new Error("Approval not found.");
          }
        } else {
          lookup = expectDefined(await lookupOne(rawId), "approval lookup result");
        }
        const displayId = formatApprovalIdForTerminal(id);
        const current = lookup.approval;
        const reviewedLogin = decision !== "deny" && opts.reviewedLogin;
        if (reviewedLogin && current.presentation.kind !== "exec") {
          throw new Error("--reviewed-login requires an exec approval.");
        }
        if (current.status === "pending") {
          const allowedDecisions = current.presentation
            .allowedDecisions as readonly ApprovalDecision[];
          if (!allowedDecisions.includes(decision)) {
            throw new Error(
              `Decision ${decision} is not allowed for ${current.presentation.kind} approvals; allowed decisions: ${allowedDecisions.join(", ")}.`,
            );
          }
        }

        const expiresInDays = parseStrictPositiveInteger(opts.expiresInDays);
        if (
          opts.expiresInDays !== undefined &&
          (expiresInDays === undefined || expiresInDays > 3650)
        ) {
          throw new Error("--expires-in-days must be a whole number of days between 1 and 3650.");
        }
        if (expiresInDays !== undefined && decision !== "allow-always") {
          throw new Error("--expires-in-days only applies to allow-always.");
        }
        const result = (await callGatewayFromCli(
          "approval.resolve",
          opts,
          {
            id,
            kind: current.presentation.kind,
            decision,
            ...(reviewedLogin ? { reviewedOperation: "dynamic-login" } : {}),
            ...(expiresInDays !== undefined ? { grantExpiresInDays: expiresInDays } : {}),
          },
          approvalCallOptions,
        )) as ApprovalResolveResult;
        const recordedDecision =
          "decision" in result.approval && isApprovalDecision(result.approval.decision)
            ? result.approval.decision
            : null;
        if (!recordedDecision) {
          const terminalId = formatApprovalIdForTerminal(result.approval.id);
          if (result.approval.status === "expired") {
            throw new Error(`Approval ${terminalId} expired.`);
          }
          if (result.approval.status === "cancelled") {
            throw new Error(`Approval ${terminalId} was cancelled (${result.approval.reason}).`);
          }
          throw new Error(`Approval ${terminalId} did not settle to a recorded decision.`);
        }
        if (recordedDecision !== decision) {
          throw new Error(
            `Approval ${displayId} was already resolved with ${recordedDecision} by ${formatResolver(result.approval)}.`,
          );
        }

        if (opts.json) {
          defaultRuntime.writeJson(
            {
              ...result,
              alreadyResolved: !result.applied,
              ...(reason ? { cliReason: reason } : {}),
            },
            0,
          );
          return;
        }
        const settled = result.applied
          ? `resolved ${recordedDecision}`
          : `already resolved (same decision: ${recordedDecision})`;
        const reasonSuffix = reason
          ? `; CLI reason: ${shortenPendingApprovalSummary(escapeApprovalTextForTerminal(reason))}`
          : "";
        defaultRuntime.log(
          `Approval ${displayId} ${settled} by ${formatResolver(result.approval)}${reasonSuffix}.`,
        );
      });
    });
  nodesCallOpts(resolveCmd);

  const grants = approvals
    .command("grants")
    .description("Standing grants minted by allow-always on automation approvals");
  applyParentDefaultHelpAction(grants.helpCommand(true));
  const defaultGrantListLimit = 200;
  const grantsListCmd = grants
    .command("list")
    .description("List standing grants, newest first")
    .option("--limit <n>", `Maximum rows to return (default ${defaultGrantListLimit})`)
    .action(async (opts: ExecApprovalsCliOpts & { limit?: string }) => {
      await runApprovalsAction(opts, async () => {
        const limit = parseOptionalPositiveInteger(opts.limit, "--limit", ".");
        const result = (await callGatewayFromCli(
          "exec.approval.grants.list",
          opts,
          limit !== undefined ? { limit } : {},
        )) as ExecApprovalGrantsListResult; // SAFETY: matches ExecApprovalGrantsListResultSchema.
        if (opts.json) {
          defaultRuntime.writeJson(result, 0);
          return;
        }
        const standingGrants = result.grants;
        if (standingGrants.length === 0) {
          defaultRuntime.log(theme.muted("No standing grants."));
          return;
        }
        const now = Date.now();
        const count = standingGrants.length;
        const suffix = count >= (limit ?? defaultGrantListLimit) ? "+" : "";
        defaultRuntime.log(
          `${theme.heading("Standing grants")} ${theme.muted(`(${count}${suffix})`)}`,
        );
        defaultRuntime.log(
          renderTerminalSafeTable({
            width: getTerminalTableWidth(),
            columns: [
              { key: "ID", header: "ID", minWidth: 12, flex: true },
              { key: "Automation", header: "Automation", minWidth: 12, flex: true },
              { key: "Command", header: "Command", minWidth: 16, flex: true },
              { key: "Uses", header: "Uses", minWidth: 4 },
              { key: "State", header: "State", minWidth: 12 },
            ],
            rows: standingGrants.map((grant) => ({
              ID: grant.grantId,
              Automation: escapeApprovalTextForTerminal(grant.cronJobName ?? grant.cronJobId),
              Command: escapeApprovalTextForTerminal(grant.command),
              Uses: String(grant.useCount),
              State: describeGrantState(grant, now),
            })),
          }),
        );
        defaultRuntime.log(theme.muted("Revoke with: openclaw approvals grants revoke <grant-id>"));
      });
    });
  nodesCallOpts(grantsListCmd);
  const renew = grants
    .command("renew <grantId>")
    .description("Request a login startup review without running the automation")
    .action(async (grantId: string, opts: ExecApprovalsCliOpts) => {
      await runApprovalsAction(opts, async () => {
        const result = await callGatewayFromCli("exec.approval.grants.renew", opts, { grantId });
        const entry = readPendingApprovalEntry(result, "exec");
        if (!entry?.reviewedLogin) {
          throw new Error("Check pending approvals before requesting another review.");
        }
        if (opts.json) {
          defaultRuntime.writeJson(entry, 0);
          return;
        }
        printPendingApproval(entry);
        const id = formatApprovalIdForTerminal(entry.id);
        defaultRuntime.log(
          `To renew after reviewing, run openclaw approvals resolve ${id} allow-always --reviewed-login\n` +
            `To decline, run openclaw approvals resolve ${id} deny`,
        );
      });
    });
  nodesCallOpts(renew);
  const grantsRevokeCmd = grants
    .command("revoke <grantId>")
    .description("Revoke a standing grant; the next occurrence prompts again")
    .action(async (grantId: string, opts: ExecApprovalsCliOpts) => {
      await runApprovalsAction(opts, async () => {
        const result = (await callGatewayFromCli("exec.approval.grants.revoke", opts, {
          grantId,
        })) as ExecApprovalGrantsRevokeResult; // SAFETY: closed enum from the revoke result schema.
        if (opts.json) {
          defaultRuntime.writeJson(result, 0);
          return;
        }
        if (result.outcome === "revoked") {
          defaultRuntime.log(`Grant ${grantId} revoked. The next occurrence prompts again.`);
        } else if (result.outcome === "already-revoked") {
          defaultRuntime.log(`Grant ${grantId} was already revoked.`);
        } else {
          throw new Error(`Grant ${grantId} not found.`);
        }
      });
    });
  nodesCallOpts(grantsRevokeCmd);

  const getCmd = approvals
    .command("get")
    .description("Fetch exec approvals snapshot")
    .option("--node <node>", "Target node id/name/IP")
    .option("--gateway", "Force gateway approvals", false)
    .action(async (opts: ExecApprovalsCliOpts) => {
      await runApprovalsAction(opts, async () => {
        const { snapshot, nodeId, source, platform } = await loadSnapshotTarget(opts);
        const nativePolicy = isNativeApprovalsSnapshot(snapshot);
        const configLoad = nativePolicy
          ? { config: null, timedOut: false }
          : await loadConfigForApprovalsTarget({ opts, source });
        const fileSnapshot = isFileApprovalsSnapshot(snapshot) ? snapshot : null;
        const policyApprovals = fileSnapshot?.file;
        const resolvedDefaults = fileSnapshot?.resolvedDefaults;
        const hostPath = fileSnapshot?.path ?? "";
        const effectivePolicy = (() => {
          const cfg = configLoad.config;
          const timeoutNote = configLoad.timedOut
            ? "Config fetch timed out. Re-run with a higher --timeout to inspect Effective Policy."
            : null;
          if (!policyApprovals) {
            return {
              scopes: [],
              note: nativePolicy
                ? "This node enforces a host-native exec policy; OpenClaw approvals-file policy math does not apply."
                : "Host approvals policy unavailable.",
            };
          }
          if (!cfg) {
            return {
              scopes: [],
              note:
                timeoutNote ??
                (source === "node"
                  ? "Gateway config unavailable. Node output above shows host approvals state only, and final runtime policy still intersects with gateway tools.exec."
                  : "Config unavailable."),
            };
          }
          if (source === "node" && !resolvedDefaults) {
            return {
              scopes: [],
              note: "This node does not expose a complete resolved host policy, so Effective Policy is unavailable.",
            };
          }
          return {
            scopes: collectExecPolicyScopeSnapshots({
              cfg,
              approvals: policyApprovals,
              hostPath,
              ...(source === "node"
                ? {
                    hostDefaults: resolvedDefaults,
                    hostDefaultSource: "node-reported resolved defaults",
                  }
                : {}),
            }),
            note:
              (source === "node"
                ? "Effective exec policy is the node host approvals policy intersected with gateway tools.exec policy. "
                : "Effective exec policy is the host approvals policy intersected with requested tools.exec policy. ") +
              SESSION_EXEC_OVERRIDES_NOTE,
          };
        })();
        if (opts.json) {
          const outputSnapshot = fileSnapshot ? redactExecApprovals(fileSnapshot) : snapshot;
          defaultRuntime.writeJson({ ...outputSnapshot, effectivePolicy }, 0);
          return;
        }

        const muted = (text: string) => (isRich() ? theme.muted(text) : text);
        if (source === "local") {
          defaultRuntime.log(muted("Showing local approvals."));
          defaultRuntime.log("");
        }
        const targetLabel = source === "local" ? "local" : nodeId ? `node:${nodeId}` : "gateway";
        renderApprovalsSnapshot(snapshot, targetLabel, platform);
        const rich = isRich();
        const heading = (text: string) => (rich ? theme.heading(text) : text);
        const policyMuted = (text: string) => (rich ? theme.muted(text) : text);
        defaultRuntime.log("");
        defaultRuntime.log(heading("Effective Policy"));
        if (effectivePolicy.scopes.length === 0) {
          defaultRuntime.log(policyMuted(effectivePolicy.note));
          return;
        }
        defaultRuntime.log(renderEffectivePolicyTable(effectivePolicy.scopes));
        defaultRuntime.log("");
        defaultRuntime.log(policyMuted(`Precedence: ${effectivePolicy.note}`));
      });
    });
  nodesCallOpts(getCmd, { timeoutMs: APPROVALS_GET_DEFAULT_TIMEOUT_MS });

  const setCmd = approvals
    .command("set")
    .description("Replace exec approvals with a JSON file")
    .option("--node <node>", "Target node id/name/IP")
    .option("--gateway", "Force gateway approvals", false)
    .option("--file <path>", "Path to JSON file to upload")
    .option("--stdin", "Read JSON from stdin", false)
    .action(async (opts: ExecApprovalsCliOpts) => {
      await runApprovalsAction(opts, async () => {
        if (!opts.file && !opts.stdin) {
          throw new Error("Provide --file or --stdin.");
        }
        if (opts.file && opts.stdin) {
          throw new Error("Use either --file or --stdin (not both).");
        }
        const target = await loadWritableSnapshotTarget(opts);
        const { snapshot } = target;
        const raw = opts.stdin ? await readStdin() : await readApprovalsFile(String(opts.file));
        let input: unknown;
        try {
          input = JSON5.parse(raw);
        } catch (err) {
          throw new Error(`Failed to parse approvals JSON: ${String(err)}`, { cause: err });
        }
        if (isNativeApprovalsSnapshot(snapshot)) {
          if (!isRecord(input)) {
            throw new Error("Host-native exec approvals JSON must be an object.");
          }
          const unknownKeys = Object.keys(input).filter(
            (key) => key !== "defaultAction" && key !== "rules",
          );
          if (unknownKeys.length > 0) {
            throw new Error(`Unknown host-native exec approvals field: ${unknownKeys[0]}.`);
          }
          const defaultAction =
            input.defaultAction === undefined
              ? undefined
              : parseNativeAction(input.defaultAction, "defaultAction");
          if (!Array.isArray(input.rules)) {
            throw new Error("Host-native exec approvals rules must be an array.");
          }
          const rules = input.rules.map((entry, index) => {
            if (!isRecord(entry)) {
              throw new Error(`Host-native exec approval rule ${index + 1} must be an object.`);
            }
            const unknownRuleKeys = Object.keys(entry).filter(
              (key) =>
                key !== "pattern" &&
                key !== "action" &&
                key !== "shells" &&
                key !== "description" &&
                key !== "enabled",
            );
            if (unknownRuleKeys.length > 0) {
              throw new Error(
                `Unknown host-native exec approval rule ${index + 1} field: ${unknownRuleKeys[0]}.`,
              );
            }
            const pattern = normalizeOptionalString(entry.pattern);
            if (!pattern) {
              throw new Error(`Host-native exec approval rule ${index + 1} requires pattern.`);
            }
            const action = parseNativeAction(
              entry.action,
              `Host-native exec approval rule ${index + 1} action`,
            );
            let shells: string[] | undefined;
            if (entry.shells !== undefined) {
              if (!Array.isArray(entry.shells)) {
                throw new Error(
                  `Host-native exec approval rule ${index + 1} shells must be an array.`,
                );
              }
              shells = entry.shells.map((shell) => {
                const normalized = typeof shell === "string" ? shell.trim() : "";
                if (!normalized) {
                  throw new Error(
                    `Host-native exec approval rule ${index + 1} shells must be non-empty strings.`,
                  );
                }
                return normalized;
              });
            }
            if (entry.description !== undefined && typeof entry.description !== "string") {
              throw new Error(
                `Host-native exec approval rule ${index + 1} description must be a string.`,
              );
            }
            if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") {
              throw new Error(
                `Host-native exec approval rule ${index + 1} enabled must be a boolean.`,
              );
            }
            return {
              pattern,
              action,
              ...(shells ? { shells } : {}),
              ...(entry.description !== undefined ? { description: entry.description } : {}),
              ...(entry.enabled !== undefined ? { enabled: entry.enabled } : {}),
            };
          });
          const native: NativeExecApprovalPolicy = {
            ...(defaultAction ? { defaultAction } : {}),
            rules,
          };
          await saveSnapshotTargeted({ opts, ...target, native });
          return;
        }
        if (!isRecord(input)) {
          throw new Error("Exec approvals JSON must be an object.");
        }
        const file = input as ExecApprovalsFile;
        file.version = 1;
        await saveSnapshotTargeted({ opts, ...target, file });
      });
    });
  nodesCallOpts(setCmd);

  const allowlist = approvals
    .command("allowlist")
    .description("Edit the per-agent allowlist")
    .addHelpText(
      "after",
      () =>
        `\n${theme.heading("Examples:")}\n${formatHelpExamples([
          [
            'openclaw approvals allowlist add "~/Projects/**/bin/rg"',
            "Allowlist a local binary pattern for all agents.",
          ],
          [
            'openclaw approvals allowlist add --agent main --node <id|name|ip> "/usr/bin/uptime"',
            "Allowlist on a specific node/agent.",
          ],
          [
            'openclaw approvals allowlist add --agent "*" "/usr/bin/uname"',
            "Allowlist for all agents (wildcard).",
          ],
          [
            'openclaw approvals allowlist remove "~/Projects/**/bin/rg"',
            "Remove an allowlist pattern.",
          ],
        ])}\n${formatDocsHelp("/cli/approvals")}`,
    );
  applyParentDefaultHelpAction(allowlist.helpCommand(true));

  const login = allowlist
    .command("login <pattern>")
    .description("Review or revoke live login startup for one executable rule on a Linux node")
    .requiredOption("--node <node>", "Target node id/name/IP")
    .requiredOption("--agent <id>", "Agent that owns the rule")
    .option(
      "--example <command>",
      "Example with an absolute executable and literal arguments, never run",
    )
    .option("--cwd <path>", "Initial working directory on the node")
    .option("--env <pairs...>", "Explicit environment overrides as KEY=VALUE")
    .option("--expires-in-days <days>", "Expire this permission after 1 to 3650 days")
    .option("--pty", "Review startup with a terminal instead of pipes")
    .option("--revoke", "Remove login permission and keep the executable rule")
    .action(
      async (
        pattern: string,
        opts: ExecApprovalsCliOpts & {
          example?: string;
          cwd?: string;
          env?: string[];
          pty?: boolean;
          revoke?: boolean;
        },
      ) => {
        await runApprovalsAction(opts, async () => {
          const context = await loadWritableAllowlistAgent(opts);
          const { nodeId, agentKey, allowlistEntries } = context;
          if (!nodeId || agentKey === "*") {
            throw new Error("Select an individual node and agent.");
          }
          const matches = allowlistEntries.filter(
            (entry) => entry.pattern === pattern && !entry.source,
          );
          const revokeRule = (id?: string) => {
            const node = id ? shellEscape(nodeId) : "NODE";
            const rule = id
              ? `rule ${JSON.stringify(id)} for agent ${JSON.stringify(agentKey)}`
              : "the intended agent's rule";
            return `Run openclaw approvals get --node ${node} --json. Save only .file as approvals.json. Remove only loginStartup from ${rule}. Review the policy, then run openclaw approvals set --node ${node} --file approvals.json.`;
          };
          if (opts.revoke) {
            const selected = matches.filter((entry) => entry.loginStartup);
            if (selected.length > 1) {
              throw new Error(`Several rules have login permission. ${revokeRule()}`);
            }
            const entry = selected[0];
            if (!entry?.id) {
              throw new Error(
                "No visible login permission for this rule. Check the agent and path. If you rolled back the Gateway, update it and retry.",
              );
            }
            delete entry.loginStartup;
            await saveSnapshotTargeted({ ...context, opts });
            return;
          }
          const platform = context.platform?.toLowerCase();
          if (platform !== "linux") {
            throw new Error(
              "Login startup permissions require a Linux node. Use --revoke to remove an existing permission.",
            );
          }
          const example = opts.example;
          if (!example || !opts.cwd?.startsWith("/")) {
            throw new Error(
              "Provide --example and an absolute --cwd to review the login operation.",
            );
          }
          const days = parseStrictPositiveInteger(opts.expiresInDays);
          if (opts.expiresInDays !== undefined && (!days || days > 3650)) {
            throw new Error("--expires-in-days must be between 1 and 3650.");
          }
          const env = Object.fromEntries(
            (opts.env ?? []).map((pair) => {
              const split = pair.indexOf("=");
              if (split <= 0) {
                throw new Error("Use --env KEY=VALUE.");
              }
              return [pair.slice(0, split), pair.slice(split + 1)];
            }),
          );
          const effective = sanitizeSystemRunEnvOverrides({ overrides: env, shellWrapper: true });
          for (const [key, value] of Object.entries(env)) {
            if (effective?.[key] !== value) {
              throw new Error(
                `The login shell filters ${JSON.stringify(key)}. Remove that --env override before reviewing this rule.`,
              );
            }
          }
          const command = buildNodeShellCommand(example, platform);
          const response = await callGatewayFromCli("node.invoke", opts, {
            nodeId,
            command: "system.run.prepare",
            idempotencyKey: crypto.randomUUID(),
            params: {
              command,
              rawCommand: example,
              ...(opts.pty ? { pty: true } : {}),
              cwd: opts.cwd,
              env,
              agentId: agentKey,
              security: "allowlist",
              ask: "on-miss",
            },
          });
          const prepared = parsePreparedSystemRunPayload(
            isRecord(response) ? response.payload : undefined,
          );
          const rule = prepared?.loginRule;
          const selected = matches.filter((entry) => entry.id === rule?.id);
          const entry = selected[0];
          if (
            !rule ||
            Boolean(prepared.pty) !== Boolean(opts.pty) ||
            !entry ||
            selected.length !== 1 ||
            (matches.length > 1 && !rule.unique) ||
            prepared.plan.agentId !== agentKey ||
            !prepared.plan.cwd ||
            prepared.plan.argv.length !== command.length ||
            command.some((word, i) => word !== prepared.plan.argv[i]) ||
            prepared.execHost === "app" ||
            prepared.execPolicy?.ask === "always" ||
            prepared.execPolicy?.security === "deny" ||
            prepared.plan.policySnapshot?.allowAlways === false
          ) {
            throw new Error(
              "No eligible login permission. Check node support, approval policy and the rule. Use an absolute executable with plain words or review the exact command.",
            );
          }
          const summary = [
            `Allow ${example.split(" ")[0]} on ${nodeId} for agent ${agentKey} in ${displayLoginDirectory(prepared.plan.cwd)} ${days ? "for " + days + " days" : "until revoked"}.`,
            `Rule ${pattern} accepts ${entry.argPattern ? "arguments matching " + JSON.stringify(entry.argPattern) : "any arguments"}. Use the same executable spelling and single spaces. Words may contain letters A-Z and a-z, digits and _./@%:,+=- only. Quotes, expansions and command chains need separate review.`,
            ...(rule.scriptPath
              ? [
                  `Only the script at ${displayLoginDirectory(rule.scriptPath)} with unchanged contents qualifies. Keep the same script spelling and argument position as in the example. Review any change to the script separately, even if the arguments match.`,
                ]
              : []),
            `The same login shell can run qualifying commands without asking, including unattended. Explicit overrides must match this setup (${Object.keys(env).join(", ") || "none"}).`,
            prepared.pty
              ? "Only commands with a terminal qualify. Startup files can detect it. The node closes input after launch."
              : "Only commands run without a terminal qualify.",
            ...(entry.loginStartup && !rule.active
              ? ["This replaces the previous login permission on this rule."]
              : []),
            "Startup files and helpers the agent can edit may change the directory, environment, code and arguments, including what runs instead.",
            matches.some((other) => other !== entry && other.loginStartup)
              ? revokeRule(entry.id)
              : `Revoke with openclaw approvals allowlist login ${shellEscape(pattern)} --node ${shellEscape(nodeId)} --agent ${shellEscape(agentKey)} --revoke`,
          ]
            .map((line) => escapeApprovalReviewJson(JSON.stringify(line).slice(1, -1)))
            .join("\n");
          if (opts.json) {
            defaultRuntime.writeJson({ preview: summary, active: rule.active }, 0);
            return;
          }
          defaultRuntime.log(summary);
          const { promptText } = await import("./prompt.js");
          if (
            !/^(?:y|yes)$/iu.test((await promptText("Allow this login startup? [y/N] ")).trim())
          ) {
            return;
          }
          entry.loginStartup = {
            binding: rule.binding,
            ...(days ? { expiresAt: Date.now() + days * 86_400_000 } : {}),
          };
          await saveSnapshotTargeted({ ...context, opts });
        });
      },
    );
  nodesCallOpts(login);

  registerAllowlistMutationCommand({
    allowlist,
    name: "add",
    description: "Add a glob pattern to an allowlist",
    mutate: ({ trimmedPattern, file, agent, agentKey, allowlistEntries }) => {
      if (
        allowlistEntries.some((entry) => normalizeOptionalString(entry?.pattern) === trimmedPattern)
      ) {
        defaultRuntime.log("Already allowlisted.");
        return false;
      }
      allowlistEntries.push({ pattern: trimmedPattern });
      agent.allowlist = allowlistEntries;
      file.agents = { ...file.agents, [agentKey]: agent };
      return true;
    },
  });

  registerAllowlistMutationCommand({
    allowlist,
    name: "remove",
    description: "Remove a glob pattern from an allowlist",
    mutate: ({ trimmedPattern, file, agent, agentKey, allowlistEntries }) => {
      const nextEntries = allowlistEntries.filter(
        (entry) => normalizeOptionalString(entry?.pattern) !== trimmedPattern,
      );
      if (nextEntries.length === allowlistEntries.length) {
        const matchingAgents = Object.entries(file.agents ?? {})
          .filter(
            ([id, otherAgent]) =>
              id !== agentKey &&
              otherAgent.allowlist?.some(
                (entry) => normalizeOptionalString(entry?.pattern) === trimmedPattern,
              ),
          )
          .map(([id]) => id);
        if (matchingAgents.length === 0) {
          defaultRuntime.log("Pattern not found.");
        } else {
          defaultRuntime.log(
            terminalText`Pattern not found for agent ${JSON.stringify(agentKey)}.`,
          );
          for (const id of matchingAgents) {
            defaultRuntime.log(
              terminalText`Found under agent ${JSON.stringify(id)}; rerun with --agent ${shellEscape(id)}.`,
            );
          }
        }
        return false;
      }
      if (nextEntries.length === 0) {
        delete agent.allowlist;
      } else {
        agent.allowlist = nextEntries;
      }
      if (
        nextEntries.length === 0 &&
        !agent.security &&
        !agent.ask &&
        !agent.askFallback &&
        agent.autoAllowSkills === undefined &&
        agent.allowAlways === undefined &&
        !agent.mcpTools?.length
      ) {
        const agents = { ...file.agents };
        delete agents[agentKey];
        file.agents = Object.keys(agents).length > 0 ? agents : undefined;
      } else {
        file.agents = { ...file.agents, [agentKey]: agent };
      }
      return true;
    },
  });

  applyParentDefaultHelpAction(approvals);
}
