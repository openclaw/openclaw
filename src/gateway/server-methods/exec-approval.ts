import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { commonPrefixLength } from "@openclaw/normalization-core/string-normalization";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
  isControlUiClient,
} from "../../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  errorShape,
  validateExecApprovalGetParams,
  validateExecApprovalGrantsListParams,
  validateExecApprovalGrantsRevokeParams,
  validateExecApprovalRequestParams,
  validateExecApprovalResolveParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveExecCommandHighlighting } from "../../config/exec-command-highlighting.js";
import { sanitizeApprovalScope, type ApprovalScope } from "../../infra/approval-scope.js";
import { resolveCommandAnalysisSummaryForDisplay } from "../../infra/command-analysis/explain.js";
import { lookupCronRunExecSource } from "../../infra/cron-run-exec-source.js";
import {
  maskExecApprovalCommand,
  resolveExecApprovalCommandDisplay,
} from "../../infra/exec-approval-command-display.js";
import type { ExecApprovalForwarder } from "../../infra/exec-approval-forwarder.js";
import {
  boundExecApprovalVisibleText,
  escapeStandingGrantDirectory,
  EXEC_APPROVAL_MAX_INPUT,
  EXEC_APPROVAL_WARNING_OVERSIZED_MARKER,
  sanitizeExecApprovalDirectory,
  sanitizeExecApprovalDisplayText,
  sanitizeExecApprovalDisplayTextWithStatus,
  sanitizeExecApprovalWarningText,
} from "../../infra/exec-approval-text-sanitize.js";
import {
  hasCompleteLoginApprovalWarning,
  hasLoginApprovalWarning,
  LOGIN_APPROVAL_WARNING,
  LOGIN_WARNING_INCOMPLETE,
  LOGIN_OPEN_TERMINAL_WARNING,
  LOGIN_TERMINAL_WARNING,
  loginAuthorizationError,
  normalizeExecAsk,
  normalizeExecSecurity,
} from "../../infra/exec-approvals-core.js";
import {
  DEFAULT_EXEC_APPROVAL_TIMEOUT_MS,
  normalizeExecApprovalUnavailableDecisions,
  resolveExecApprovalRequestAllowedDecisions,
  resolveExecApprovalUnavailableDecisions,
  resolveExecApprovalsFromFile,
  loadExecApprovalsReadOnlyAsync,
} from "../../infra/exec-approvals.js";
import {
  buildSystemRunApprovalBinding,
  buildSystemRunApprovalEnvBinding,
} from "../../infra/system-run-approval-binding.js";
import { resolveSystemRunApprovalRequestContext } from "../../infra/system-run-approval-context.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { normalizeCommandSpans } from "../../shared/exec-approval-command-spans.js";
import type { ExecApprovalManager } from "../exec-approval-manager.js";
import { prepareExecApprovalParticipation } from "../exec-approval-participation.js";
import { InvalidApprovalIdError } from "../exec-approval-registration.js";
import {
  buildCronExecOperationBinding,
  parseCronExecOperationBinding,
} from "../operator-approval-standing-grants.js";
import { listCronStandingGrants, revokeCronStandingGrant } from "../operator-approval-store.js";
import { resolveGrantExpiryDaysConfig } from "../standing-grant-expiry-config.js";
import { approvalReaderSessionPolicy } from "./approval-record-lookup.js";
import {
  captureApprovalWorkerOwner,
  registerPendingApprovalRecord,
} from "./approval-registration.js";
import {
  captureApprovalAuditBinding,
  createApprovalRequestAuthority,
} from "./approval-request-authority.js";
import { handlePendingApprovalRequestWithDelivery } from "./approval-request-delivery.js";
import {
  createApprovalReadHandlers,
  bindApprovalRequesterMetadata,
  bindApprovalReviewerDeviceIds,
  handleApprovalResolve,
  resolveApprovalDecisionParams,
  respondPendingApprovalLookupError,
  resolvePendingApprovalRecord,
} from "./approval-shared.js";
import type { GatewayRequestContext, GatewayRequestHandlers } from "./types.js";
import { assertValidParams, defineValidatedGatewayHandler } from "./validation.js";

const APPROVAL_ALLOW_ALWAYS_UNAVAILABLE_DETAILS = {
  reason: "APPROVAL_ALLOW_ALWAYS_UNAVAILABLE",
} as const;
const RESERVED_PLUGIN_APPROVAL_ID_PREFIX = "plugin:";

type ExecApprovalIosPushDelivery = NonNullable<
  GatewayRequestContext["execApprovalIosPushDelivery"]
>;

function grantDirectoryPreview(text: string, differences: Set<number>, budget: number) {
  const offsets = differences.size ? [...differences].toSorted((a, b) => a - b) : [0];
  const width = Math.max(1, Math.floor(budget / offsets.length) - 1);
  let preview = "";
  let end = 0;
  for (const offset of offsets) {
    const start = Math.max(0, Math.min(offset - Math.floor(width / 3), text.length - width));
    if (start > end) {
      preview += "…";
    }
    preview += sliceUtf16Safe(text, Math.max(start, end), start + width);
    end = start + width;
  }
  return sliceUtf16Safe(preview, 0, budget);
}

function grantDirectoryLabels(paths: string[]) {
  const labels = new Map<string, string>();
  const long: { path: string; text: string }[] = [];
  for (const path of new Set(paths)) {
    const text = escapeStandingGrantDirectory(path);
    if (text.length > 512 || path.length > EXEC_APPROVAL_MAX_INPUT) {
      long.push({ path, text });
    } else {
      labels.set(path, text);
    }
  }
  long.sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
  const shared = long.slice(1).map(({ text }, i) => commonPrefixLength(long[i]?.text ?? "", text));
  for (const [index, { path, text }] of long.entries()) {
    const differences = new Set<number>();
    for (const step of [-1, 1]) {
      let common = text.length;
      for (let i = step < 0 ? index - 1 : index; i >= 0 && i < shared.length; i += step) {
        common = Math.min(common, shared[i] ?? 0);
        differences.add(common);
        if (common === 0) {
          break;
        }
      }
    }
    const suffix = ` …#${sha256Hex(JSON.stringify(path)).slice(0, 16)}`;
    const preview = grantDirectoryPreview(text, differences, 512 - suffix.length);
    labels.set(path, preview + suffix);
  }
  return labels;
}

export function createExecApprovalHandlers(
  manager: ExecApprovalManager,
  opts?: { forwarder?: ExecApprovalForwarder; iosPushDelivery?: ExecApprovalIosPushDelivery },
): GatewayRequestHandlers {
  const read = createApprovalReadHandlers("exec", manager);
  return {
    "exec.approval.get": async (options) => {
      using authority = createApprovalRequestAuthority(options);
      const { params, respond, client, context } = options;
      if (!assertValidParams(params, validateExecApprovalGetParams, "exec.approval.get", respond)) {
        return;
      }
      const resolved = await resolvePendingApprovalRecord({
        authority,
        manager,
        inputId: params.id,
        client,
        ...approvalReaderSessionPolicy(client, context.getRuntimeConfig),
        exposeAmbiguousPrefixError: true,
      });
      authority.assertCurrent();
      if (!resolved.ok) {
        respondPendingApprovalLookupError({ respond, response: resolved.response });
        return;
      }
      const { request } = resolved.snapshot;
      const allowedDecisions = resolveExecApprovalRequestAllowedDecisions(request);
      const { commandText, commandPreview } = resolveExecApprovalCommandDisplay(request);
      respond(
        true,
        {
          id: resolved.approvalId,
          commandText,
          commandPreview,
          ...(request.loginOperation
            ? {
                loginOperation: request.loginOperation,
                loginInput: request.loginInput,
                warningText: request.warningText,
                cwd: request.cwd,
                sessionKey: request.sessionKey,
                runId: request.runId,
                scope: request.scope ?? null,
              }
            : {}),
          allowedDecisions,
          host: request.host ?? null,
          nodeId: request.nodeId ?? null,
          agentId: request.agentId ?? null,
          expiresAtMs: resolved.snapshot.expiresAtMs,
        },
        undefined,
      );
    },
    "exec.approval.list": read.list,
    "exec.approval.request": defineValidatedGatewayHandler(
      "exec.approval.request",
      validateExecApprovalRequestParams,
      async ({ params, respond, context, client }) => {
        const rejectRequest = (message: string) => {
          respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
        };
        const p = params;
        const twoPhase = p.twoPhase === true;
        const timeoutMs = p.timeoutMs ?? DEFAULT_EXEC_APPROVAL_TIMEOUT_MS;
        const explicitId = p.id ?? null;
        const host = normalizeOptionalString(p.host) ?? "";
        const nodeId = normalizeOptionalString(p.nodeId) ?? "";
        const trustedAgentRuntime = client?.internal?.agentRuntimeIdentity;
        if (
          trustedAgentRuntime &&
          context.validateAgentRuntimeApprovalAuthority?.(trustedAgentRuntime) !== true
        ) {
          rejectRequest("The approval run ended. Start a new turn to request approval again.");
          return;
        }
        const workerOwner = captureApprovalWorkerOwner(trustedAgentRuntime);
        const bindAudit = captureApprovalAuditBinding(trustedAgentRuntime);
        const approvalContext = resolveSystemRunApprovalRequestContext({
          host,
          command: p.command,
          commandArgv: p.commandArgv,
          systemRunPlan: p.systemRunPlan,
          cwd: p.cwd,
          agentId: trustedAgentRuntime?.agentId ?? p.agentId,
          sessionKey: trustedAgentRuntime?.sessionKey ?? p.sessionKey,
        });
        const effectiveCommandArgv = approvalContext.commandArgv;
        const effectiveCwd = approvalContext.cwd;
        const effectiveAgentId = approvalContext.agentId;
        const effectiveSessionKey = approvalContext.sessionKey;
        const effectiveCommandText = approvalContext.commandText;
        const requestRunId =
          trustedAgentRuntime?.operationalRunInstance.runId ?? normalizeOptionalString(p.runId);
        if (requestRunId && context.chatRunState.hasAbortMarker(requestRunId)) {
          respond(
            false,
            undefined,
            errorShape(
              ErrorCodes.INVALID_REQUEST,
              "The approval run was stopped. Start a new turn to request approval again.",
              { details: { reason: "EXEC_APPROVAL_RUN_ABORTED" } },
            ),
          );
          return;
        }
        if (host === "node" && !nodeId) {
          rejectRequest("nodeId is required for host=node");
          return;
        }
        if (host === "node" && !approvalContext.plan) {
          rejectRequest("systemRunPlan is required for host=node");
          return;
        }
        if (effectiveCommandText.trim().length === 0) {
          rejectRequest("command is required");
          return;
        }
        if (explicitId?.startsWith(RESERVED_PLUGIN_APPROVAL_ID_PREFIX)) {
          rejectRequest(
            `approval ids starting with ${RESERVED_PLUGIN_APPROVAL_ID_PREFIX} are reserved`,
          );
          return;
        }
        if (
          host === "node" &&
          (!Array.isArray(effectiveCommandArgv) || effectiveCommandArgv.length === 0)
        ) {
          rejectRequest("commandArgv is required for host=node");
          return;
        }
        const envBinding = buildSystemRunApprovalEnvBinding(p.env);
        const loginOperation =
          host === "gateway" ? p.loginOperation : approvalContext.plan?.loginOperation;
        const warning = normalizeOptionalString(p.warningText);
        const loginInput = host === "gateway" ? p.loginInput : "closed";
        const needsTerminalWarning =
          loginOperation &&
          loginInput === "terminal" &&
          !warning?.includes(LOGIN_OPEN_TERMINAL_WARNING) &&
          !warning?.includes(LOGIN_TERMINAL_WARNING);
        const noticeText = [
          loginOperation && !hasLoginApprovalWarning(warning) ? LOGIN_APPROVAL_WARNING : null,
          warning,
          needsTerminalWarning ? LOGIN_TERMINAL_WARNING : null,
        ]
          .filter(Boolean)
          .join("\n");
        const notice = noticeText ? sanitizeExecApprovalWarningText(noticeText) : null;
        const warningText =
          loginOperation && !hasCompleteLoginApprovalWarning(notice)
            ? [
                LOGIN_APPROVAL_WARNING,
                EXEC_APPROVAL_WARNING_OVERSIZED_MARKER,
                LOGIN_WARNING_INCOMPLETE,
              ].join("\n\n")
            : notice;
        const runtimeConfig = context.getRuntimeConfig();
        const commandHighlighting = resolveExecCommandHighlighting({
          config: runtimeConfig,
          agentId: effectiveAgentId,
        });
        // Enforce admission on the original as well: masking must not make an
        // over-limit command admissible or hide a suffix by expanding short values.
        const originalDisplay = sanitizeExecApprovalDisplayTextWithStatus(
          effectiveCommandText,
          loginOperation,
        );
        const maskedCommand = maskExecApprovalCommand(
          effectiveCommandText,
          approvalContext.plan?.argv,
        );
        const sanitizedCommandDisplay =
          maskedCommand === effectiveCommandText
            ? originalDisplay
            : sanitizeExecApprovalDisplayTextWithStatus(maskedCommand, loginOperation);
        if (
          originalDisplay.truncated ||
          originalDisplay.oversized ||
          sanitizedCommandDisplay.truncated ||
          sanitizedCommandDisplay.oversized
        ) {
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.INVALID_REQUEST, "command exceeds exec approval display limit", {
              details: {
                reason: "EXEC_APPROVAL_COMMAND_DISPLAY_LIMIT",
              },
            }),
          );
          return;
        }
        const sanitizedCommandText = sanitizedCommandDisplay.text;
        const commandAnalysis = await resolveCommandAnalysisSummaryForDisplay({
          host,
          commandText: effectiveCommandText,
          commandArgv: effectiveCommandArgv,
          cwd: effectiveCwd,
          sanitizeText: sanitizeExecApprovalWarningText,
        });
        const commandSpans =
          commandHighlighting && sanitizedCommandText === effectiveCommandText
            ? normalizeCommandSpans(p.commandSpans, sanitizedCommandText.length)
            : undefined;
        const systemRunBinding =
          host === "node"
            ? buildSystemRunApprovalBinding({
                argv: effectiveCommandArgv,
                cwd: effectiveCwd,
                agentId: effectiveAgentId,
                sessionKey: effectiveSessionKey,
                env: p.env,
              })
            : null;
        if (explicitId && (await manager.getSnapshot(explicitId))) {
          rejectRequest("approval id already pending");
          return;
        }
        const allowAlways =
          host === "node"
            ? approvalContext.plan?.policySnapshot?.allowAlways
            : resolveExecApprovalsFromFile({
                file: await loadExecApprovalsReadOnlyAsync(),
                agentId: effectiveAgentId ?? undefined,
              }).agent.allowAlways;
        const unavailableDecisions = normalizeExecApprovalUnavailableDecisions([
          ...(p.unavailableDecisions ?? []),
          ...resolveExecApprovalUnavailableDecisions({ allowAlways }),
        ]);
        const cronRunExecSource =
          host === "gateway" && requestRunId ? lookupCronRunExecSource(requestRunId) : undefined;
        const cronOperationBinding =
          cronRunExecSource && effectiveAgentId && cronRunExecSource.agentId === effectiveAgentId
            ? buildCronExecOperationBinding({
                command: effectiveCommandText,
                loginOperation,
                cwd: effectiveCwd,
                env: p.env,
              })
            : null;
        const pendingLogin = explicitId
          ? cronRunExecSource?.pendingLoginApprovals?.get(explicitId)
          : undefined;
        const cronExecutionSource =
          cronRunExecSource && cronOperationBinding
            ? {
                jobId: cronRunExecSource.jobId,
                jobConfigRevision: cronRunExecSource.jobConfigRevision,
                ...(pendingLogin?.operationBinding === cronOperationBinding
                  ? { legacyScratchEnvHash: pendingLogin.legacyScratchEnvHash }
                  : {}),
              }
            : null;
        const grantDefaultExpiryDays = cronExecutionSource
          ? resolveGrantExpiryDaysConfig(context.getRuntimeConfig())
          : null;
        const grant =
          cronExecutionSource && cronRunExecSource
            ? {
                automation: boundExecApprovalVisibleText(cronRunExecSource.jobName, 128),
                ...(grantDefaultExpiryDays !== null
                  ? { expiresInDays: grantDefaultExpiryDays }
                  : {}),
              }
            : p.scope?.kind === "standing-grant"
              ? p.scope
              : null;
        const scope: ApprovalScope | undefined = grant
          ? {
              ...grant,
              kind: "standing-grant",
              command: boundExecApprovalVisibleText(sanitizedCommandText, 256),
            }
          : p.scope;
        const cwd = effectiveCwd
          ? sanitizeExecApprovalDirectory(effectiveCwd, loginOperation)
          : null;
        const request = {
          command: sanitizedCommandText,
          commandPreview:
            host === "node" || !approvalContext.commandPreview
              ? undefined
              : sanitizeExecApprovalDisplayTextWithStatus(
                  maskExecApprovalCommand(approvalContext.commandPreview),
                  loginOperation,
                ).text,
          commandArgv: host === "node" ? undefined : effectiveCommandArgv,
          envKeys: envBinding.envKeys.length > 0 ? envBinding.envKeys : undefined,
          systemRunBinding: systemRunBinding?.binding ?? null,
          systemRunPlan: approvalContext.plan,
          ...(loginOperation ? { loginOperation, loginInput } : {}),
          cwd,
          nodeId: host === "node" ? nodeId : null,
          host: host ? sanitizeExecApprovalDisplayText(host) : null,
          security: normalizeExecSecurity(p.security) ?? null,
          ask: normalizeExecAsk(p.ask) ?? null,
          warningText,
          scope: scope ? sanitizeApprovalScope(scope) : null,
          commandAnalysis,
          commandSpans,
          unavailableDecisions: unavailableDecisions.length > 0 ? unavailableDecisions : undefined,
          allowedDecisions: resolveExecApprovalRequestAllowedDecisions({
            cwd,
            loginOperation,
            ask: p.ask ?? null,
            unavailableDecisions,
          }),
          agentId: trustedAgentRuntime?.agentId ?? effectiveAgentId ?? null,
          resolvedPath: p.resolvedPath ? sanitizeExecApprovalDisplayText(p.resolvedPath) : null,
          sessionKey: trustedAgentRuntime?.sessionKey ?? effectiveSessionKey ?? null,
          sessionId: trustedAgentRuntime ? null : (normalizeOptionalString(p.sessionId) ?? null),
          runId: requestRunId ?? null,
          toolCallId: normalizeOptionalString(p.toolCallId) ?? null,
          turnSourceChannel: trustedAgentRuntime
            ? (trustedAgentRuntime.turnSourceChannel ?? null)
            : (normalizeOptionalString(p.turnSourceChannel) ?? null),
          turnSourceTo: trustedAgentRuntime
            ? (trustedAgentRuntime.turnSourceTo ?? null)
            : (normalizeOptionalString(p.turnSourceTo) ?? null),
          turnSourceAccountId: trustedAgentRuntime
            ? (trustedAgentRuntime.turnSourceAccountId ?? null)
            : (normalizeOptionalString(p.turnSourceAccountId) ?? null),
          turnSourceThreadId: trustedAgentRuntime
            ? (trustedAgentRuntime.turnSourceThreadId ?? null)
            : (p.turnSourceThreadId ?? null),
          cronExecutionSource,
          cronOperationBinding,
        };
        let record: ReturnType<typeof manager.create>;
        try {
          record = manager.create(request, timeoutMs, explicitId);
        } catch (error) {
          if (error instanceof InvalidApprovalIdError) {
            respond(
              false,
              undefined,
              errorShape(ErrorCodes.INVALID_REQUEST, error.message, {
                details: { code: error.code, reason: error.reason },
              }),
            );
            return;
          }
          throw error;
        }
        record.participation = await prepareExecApprovalParticipation(
          trustedAgentRuntime,
          runtimeConfig,
        );
        bindApprovalRequesterMetadata({ record, client });
        if (trustedAgentRuntime) {
          record.agentRuntimeDelegatedAuthority = trustedAgentRuntime.delegatedAuthority;
          bindAudit?.(record, {
            kind: "exec",
            toolName: "exec",
            toolCallId: request.toolCallId,
          });
        }
        const trustedExecutionIdentity = trustedAgentRuntime?.executionIdentity;
        if (trustedExecutionIdentity && requestRunId === trustedExecutionIdentity.runId) {
          record.executionIdentityToken = trustedExecutionIdentity;
        }
        if (client?.internal?.approvalRuntime === true) {
          bindApprovalReviewerDeviceIds({
            record,
            deviceIds: p.approvalReviewerDeviceIds,
          });
        }
        const registration = await registerPendingApprovalRecord({
          manager,
          record,
          timeoutMs,
          respond,
          context,
          workerOwner,
        });
        if (!registration) {
          return;
        }
        if (requestRunId && context.chatRunState.hasAbortMarker(requestRunId)) {
          await manager.forceDenyDetailed(
            record.id,
            "run-aborted",
            { kind: "system", id: null },
            "cancelled",
          );
          respond(
            false,
            undefined,
            errorShape(
              ErrorCodes.INVALID_REQUEST,
              "The approval run was stopped. Start a new turn to request approval again.",
              { details: { reason: "EXEC_APPROVAL_RUN_ABORTED" } },
            ),
          );
          return;
        }
        await handlePendingApprovalRequestWithDelivery({
          approvalKind: "exec",
          manager,
          record,
          respond,
          context,
          clientConnId: client?.connId,
          twoPhase,
          requireDeliveryRoute: p.requireDeliveryRoute,
          suppressDelivery: p.suppressDelivery,
          deliverToApprovalClientsOnly:
            p.deliverToApprovalClientsOnly === true ||
            cronExecutionSource !== null ||
            record.participation !== undefined,
          forwardRequest: opts?.forwarder?.handleRequested.bind(opts.forwarder),
          getIosPushDelivery: () => opts?.iosPushDelivery,
        });
      },
    ),
    "exec.approval.waitDecision": read.waitDecision,
    "exec.approval.grants.list": async (options) => {
      using authority = createApprovalRequestAuthority(options);
      const { params, respond } = options;
      if (
        !assertValidParams(
          params,
          validateExecApprovalGrantsListParams,
          "exec.approval.grants.list",
          respond,
        )
      ) {
        return;
      }
      const records = await listCronStandingGrants({ limit: params.limit, guard: authority.guard });
      authority.assertCurrent();
      const operations = records.map((grant) =>
        parseCronExecOperationBinding(grant.operationBinding),
      );
      const connect = options.client?.connect;
      const directories =
        isControlUiClient(connect?.client) &&
        hasGatewayClientCap(connect?.caps, GATEWAY_CLIENT_CAPS.APPROVAL_GRANT_DIRECTORY_DISPLAY)
          ? grantDirectoryLabels(operations.flatMap((op) => (op?.cwd ? [op.cwd] : [])))
          : undefined;
      const grants = records.map((grant, index) => {
        const operation = operations[index];
        return {
          grantId: grant.grantId,
          mintedByApprovalId: grant.mintedByApprovalId,
          agentId: grant.agentId,
          cronJobId: grant.cronJobId,
          cronJobName: grant.cronJobName,
          command: boundExecApprovalVisibleText(operation?.command ?? "(unreadable)", 512),
          cwd: operation?.cwd
            ? (directories?.get(operation.cwd) ?? boundExecApprovalVisibleText(operation.cwd, 512))
            : null,
          createdAtMs: grant.createdAtMs,
          expiresAtMs: grant.expiresAtMs,
          revokedAtMs: grant.revokedAtMs,
          revokedBy: grant.revokedBy,
          lastUsedAtMs: grant.lastUsedAtMs,
          useCount: grant.useCount,
        };
      });
      respond(true, { grants }, undefined);
    },
    "exec.approval.grants.revoke": async (options) => {
      using authority = createApprovalRequestAuthority(options);
      const { params, respond, client } = options;
      if (
        !assertValidParams(
          params,
          validateExecApprovalGrantsRevokeParams,
          "exec.approval.grants.revoke",
          respond,
        )
      ) {
        return;
      }
      const revokedBy =
        client?.connect?.client?.displayName ?? client?.connect?.client?.id ?? "operator";
      const result = await revokeCronStandingGrant({
        grantId: params.grantId,
        revokedBy,
        guard: authority.guard,
      });
      authority.assertCurrent();
      respond(true, { outcome: result.outcome }, undefined);
    },
    "exec.approval.resolve": async (options) => {
      using authority = createApprovalRequestAuthority(options);
      const { params, respond, client, context } = options;
      const resolveParams = resolveApprovalDecisionParams({
        rawParams: params,
        validate: validateExecApprovalResolveParams,
        methodName: "exec.approval.resolve",
        respond,
      });
      if (!resolveParams) {
        return;
      }
      const { inputId, decision, reviewer } = resolveParams;
      const overrideDays = params.grantExpiresInDays;
      const grantExpiresAtMs =
        decision === "allow-always" && typeof overrideDays === "number"
          ? Date.now() + Math.floor(overrideDays) * 86_400_000
          : undefined;
      let autoReviewResolution = false;
      await handleApprovalResolve({
        approvalKind: "exec",
        authority,
        manager,
        inputId,
        decision,
        respond,
        context,
        client,
        reviewer,
        exposeAmbiguousPrefixError: true,
        validateDecision: (snapshot) => {
          if (params.loginGrant && !snapshot.request.loginOperation) {
            return { message: "unknown or expired approval id" };
          }
          if (snapshot.request.loginOperation && decision !== "deny") {
            const message = loginAuthorizationError(
              snapshot.request,
              decision,
              params.loginGrant,
              client?.internal?.approvalRuntime !== true ||
                (Boolean(reviewer) && !client.internal.agentRuntimeIdentity),
            );
            if (message) {
              return { message };
            }
          }
          const autoReviewIdentity =
            client?.internal?.approvalRuntime === true
              ? client.internal.agentRuntimeIdentity
              : undefined;
          if (autoReviewIdentity) {
            const requestAgentId = normalizeAgentId(snapshot.request.agentId ?? undefined);
            const requestSessionKey = normalizeOptionalString(snapshot.request.sessionKey);
            if (
              decision !== "allow-once" ||
              snapshot.request.host !== "node" ||
              requestAgentId !== autoReviewIdentity.agentId ||
              requestSessionKey !== autoReviewIdentity.sessionKey
            ) {
              return {
                message: "auto-review approval identity does not match request",
                details: { reason: "AUTO_REVIEW_APPROVAL_IDENTITY_MISMATCH" },
              };
            }
            autoReviewResolution = true;
          }
          const allowedDecisions = resolveExecApprovalRequestAllowedDecisions(snapshot.request);
          return allowedDecisions.includes(decision)
            ? null
            : {
                message: "allow-always is unavailable for this command",
                details: APPROVAL_ALLOW_ALWAYS_UNAVAILABLE_DETAILS,
              };
        },
        grantExpiresAtMs,
        resolveAutoReview: (id, resolvedBy, guard) =>
          autoReviewResolution
            ? manager.resolveAutoReview(id, resolvedBy, undefined, guard)
            : undefined,
        forwardResolved: (resolvedEvent) => opts?.forwarder?.handleResolved(resolvedEvent),
        forwardResolvedErrorLabel: "exec approvals: forward resolve failed",
        extraResolvedHandlers: opts?.iosPushDelivery?.handleResolved
          ? [
              {
                run: (resolvedEvent) => opts.iosPushDelivery!.handleResolved!(resolvedEvent),
                errorLabel: "exec approvals: iOS push resolve failed",
              },
            ]
          : undefined,
      });
    },
  };
}
