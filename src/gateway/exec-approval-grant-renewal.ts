import path from "node:path";
import { resolveAgentConfig, tryResolveAmbientOwnerAgentId } from "../agents/agent-scope-config.js";
import { buildShellCommandInvocation, getShellConfig } from "../agents/shell-utils.js";
import type { OpenClawConfig } from "../config/config.js";
import { detectInlineEvalInSegments } from "../infra/command-analysis/risks.js";
import { maskExecApprovalCommand } from "../infra/exec-approval-command-display.js";
import { sanitizeExecApprovalDisplayTextWithStatus } from "../infra/exec-approval-text-sanitize.js";
import {
  LOGIN_APPROVAL_WARNING,
  LOGIN_AUTOMATION_RENEWAL_WARNING,
  resolveExecModePolicy,
  type ExecApprovalRequestPayload,
} from "../infra/exec-approvals-core.js";
import {
  evaluateShellAllowlistWithAuthorization,
  loadExecApprovalsReadOnlyAsync,
  maxAsk,
  minSecurity,
  resolveAllowAlwaysPersistenceDecision,
  resolveExecApprovalsFromFile,
  resolveExecApprovalRequestAllowedDecisions,
} from "../infra/exec-approvals.js";
import { omitGatewayCredentialEnv } from "../infra/host-env-security.js";
import { hasSegmentLoginStartup } from "../infra/shell-wrapper-resolution.js";
import { isBoundLoginScript, prepareLoginOperation } from "../infra/system-run-approval-binding.js";
import { hasLiteralShellWords } from "../infra/system-run-shell-file-operand.js";
import {
  buildCronExecOperationBinding,
  parseCronExecOperationBinding,
} from "./operator-approval-standing-grants.js";
import { validateCronStandingGrant } from "./operator-approval-store.js";
import { resolveGrantExpiryDaysConfig } from "./standing-grant-expiry-config.js";

export async function prepareLoginGrantRenewal(
  grantId: string,
  config: OpenClawConfig,
  assertCurrent: () => void,
): Promise<ExecApprovalRequestPayload | undefined> {
  if (process.platform === "win32") {
    return undefined;
  }
  const source = {
    renewGrantId: grantId,
    defaultAgentId: tryResolveAmbientOwnerAgentId(config),
    assertCurrent,
  };
  const current = await validateCronStandingGrant(source);
  if (current.outcome !== "consumed") {
    return undefined;
  }
  const { agentId, cronJobId, jobConfigRevision, operationBinding, mintedByApprovalId } =
    current.grant;
  const stored = parseCronExecOperationBinding(operationBinding);
  if (
    !stored?.cwd ||
    !path.isAbsolute(stored.cwd) ||
    buildCronExecOperationBinding({ ...stored, env: undefined }) !== operationBinding
  ) {
    return undefined;
  }
  const { command, cwd } = stored;
  if (
    maskExecApprovalCommand(command) !== command ||
    [command, cwd, agentId, cronJobId].some((text) => {
      const display = sanitizeExecApprovalDisplayTextWithStatus(text, "login");
      return !text || text !== display.text || display.truncated || display.oversized;
    })
  ) {
    return undefined;
  }
  const exec = { ...config.tools?.exec, ...resolveAgentConfig(config, agentId)?.tools?.exec };
  const mode = resolveExecModePolicy({
    mode: exec.mode,
    security: exec.security ?? "full",
    ask: exec.ask ?? "off",
  });
  const approvals = resolveExecApprovalsFromFile({
    file: await loadExecApprovalsReadOnlyAsync(),
    agentId,
  });
  const security = minSecurity(mode.security, approvals.agent.security);
  const ask = maxAsk(mode.ask, approvals.agent.ask);
  if (
    !approvals.agent.allowAlways ||
    security !== "allowlist" ||
    ask !== "on-miss" ||
    (exec.host && exec.host !== "gateway" && exec.host !== "auto")
  ) {
    return undefined;
  }
  const shell = await getShellConfig();
  const env = omitGatewayCredentialEnv(process.env);
  const analysis = await evaluateShellAllowlistWithAuthorization({
    command,
    cwd,
    env,
    shellArgv: [shell.shell, ...shell.args],
    enforcePlannedArgv: true,
    allowlist: approvals.allowlist,
    safeBins: new Set(),
    platform: process.platform,
  });
  const [segment] = analysis.segments;
  if (
    !analysis.analysisOk ||
    analysis.uncertainCwd ||
    analysis.segments.length !== 1 ||
    !segment ||
    !hasSegmentLoginStartup(segment) ||
    !hasLiteralShellWords({ raw: command, argv: segment.argv }) ||
    (exec.strictInlineEval && detectInlineEvalInSegments(analysis.segments))
  ) {
    return undefined;
  }
  const login = await prepareLoginOperation({
    host: "gateway",
    agentId,
    cwd,
    env,
    argv: buildShellCommandInvocation(command, shell).argv,
    payload: { kind: "segments", segments: analysis.segments },
  });
  if (
    !login?.ok ||
    login.oneShotDirectory ||
    (login.binding.operands.some((item) => item.kind === "mutable") &&
      !isBoundLoginScript(command, login.binding))
  ) {
    return undefined;
  }
  const persistence = await resolveAllowAlwaysPersistenceDecision({
    agentId,
    segments: analysis.segments,
    commandText: command,
    cwd,
    env,
    platform: process.platform,
    authorizationPlan: analysis.authorizationPlan,
    loginOperation: login.operation,
  });
  if (persistence.kind === "one-shot") {
    return undefined;
  }
  const cronOperationBinding = buildCronExecOperationBinding({
    command,
    cwd,
    env: undefined,
    loginOperation: login.operation,
  });
  const eligible = await validateCronStandingGrant({
    ...source,
    replacementBinding: cronOperationBinding,
  });
  if (eligible.outcome !== "consumed") {
    return undefined;
  }
  const expiresInDays = resolveGrantExpiryDaysConfig(config);
  const request: ExecApprovalRequestPayload = {
    host: "gateway",
    command,
    cwd,
    agentId,
    security,
    ask,
    loginOperation: login.operation,
    warningText: `${LOGIN_APPROVAL_WARNING}\nAdvance renewal only. Nothing runs now. No explicit environment overrides. ${LOGIN_AUTOMATION_RENEWAL_WARNING}`,
    scope: {
      kind: "standing-grant",
      automation: cronJobId,
      command,
      ...(expiresInDays !== null ? { expiresInDays } : {}),
    },
    cronExecutionSource: {
      jobId: cronJobId,
      jobConfigRevision,
      renewal: { grantId, mintedByApprovalId, operationBinding },
    },
    cronOperationBinding,
  };
  request.allowedDecisions = resolveExecApprovalRequestAllowedDecisions(request);
  return request;
}
