import { isDeepStrictEqual } from "node:util";
import { normalizeSortedUniqueTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import {
  type EnvironmentSummary,
  type EnvironmentsListResult,
  ErrorCodes,
  errorShape,
  validateDesktopLaunchParams,
  validateDesktopObserveParams,
  validateDesktopReleaseParams,
  validateEnvironmentsCreateParams,
  validateEnvironmentsDestroyParams,
  validateEnvironmentsListParams,
  validateEnvironmentsPrepareParams,
  validateEnvironmentsStatusParams,
  validateWorkerDesktopObserveParams,
  validateWorkerDesktopLaunchParams,
  type DesktopObserveParams,
  validateEnvironmentsAdoptSuggestedProfileParams,
  type SuggestedWorkerProfileSummary,
} from "../../../packages/gateway-protocol/src/index.js";
import { OPENCLAW_AGENT_RUNTIME_ID } from "../../agents/agent-runtime-id.js";
import { resolveAgentSshNodes } from "../../agents/tools/ssh-nodes.js";
import { readConfigFileSnapshotForWrite, resolveConfigSnapshotHash } from "../../config/io.js";
import { resolveSuggestedWorkerProfile } from "../../plugins/worker-profile-suggestions.js";
import { NODE_DESKTOP_STREAM_COMMAND } from "../../shared/node-desktop-stream.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import { DesktopCredentialsRequiredError } from "../desktop/host-source-errors.js";
import { getNodeDesktopService } from "../desktop/node-source-context.js";
import {
  resolveDesktopObserveRequester,
  type DesktopObserveRequester,
} from "../desktop/observe-requester.js";
import {
  ADMIN_SCOPE,
  WRITE_SCOPE,
  authorizeOperatorScopesForRequiredScope,
} from "../method-scopes.js";
import { readKnownNodeCatalog, withSshNodes } from "../node-catalog-read.js";
import {
  isNodeCommandAllowed,
  resolveNodeCommandAllowlist,
  resolveRequiredNodeCommandAuthority,
} from "../node-command-policy.js";
import { readNodeSessionWithheldCommands, type NodeSession } from "../node-registry.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { captureOrdinaryOperatorRecoverySource } from "../operator-run-recovery-source.js";
import { summarizeWorkerEnvironment } from "../worker-environments/environment-summary.js";
import { resolveWorkerPlacementCapabilities } from "../worker-environments/placement-capabilities.js";
import type { WorkerEnvironmentServiceRecord } from "../worker-environments/service-contract.js";
import { unreadableWorkerEnvironmentMessage } from "../worker-environments/store-errors.js";
import { formatForLog } from "../ws-log.js";
import {
  dispatchableWorkerProfileIds,
  listWorkerProfilesWithMachines,
  requireActiveCloudProfile,
} from "./environments.profiles.js";
import { environmentsSessionExecHandlers } from "./environments.session-exec.js";
import {
  canObserveSandboxBrowser,
  environmentsSessionHandlers,
  resolveSessionEnvironmentCaller,
  warnSandboxBrowserLookupFailed,
} from "./environments.session.js";
import { respondError, respondUnavailableOnThrow } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type {
  GatewayRequestContext,
  GatewayRequestHandlerOptions,
  GatewayRequestHandlers,
  RespondFn,
} from "./types.js";
import { assertValidParams, defineValidatedGatewayHandler, type Validator } from "./validation.js";

async function listSuggestedWorkerProfile(
  context: GatewayRequestContext,
): Promise<SuggestedWorkerProfileSummary | undefined> {
  const config = context.getRuntimeConfig();
  if (Object.keys(config.cloudWorkers?.profiles ?? {}).length > 0) {
    return undefined;
  }
  const suggestion = await resolveSuggestedWorkerProfile({ config });
  if (!suggestion || context.getRuntimeConfig() !== config) {
    return undefined;
  }
  return {
    id: suggestion.id,
    providerId: suggestion.profile.provider,
    ...(suggestion.providerDisplayId ? { providerDisplayId: suggestion.providerDisplayId } : {}),
  };
}

const adoptSuggestedWorkerProfile = defineValidatedGatewayHandler(
  "environments.adoptSuggestedProfile",
  validateEnvironmentsAdoptSuggestedProfileParams,
  async (options) => {
    const { context, respond } = options;
    const authority = readGatewayRequestMutationAuthority(options);
    await respondUnavailableOnThrow(respond, async () => {
      const { snapshot } = await readConfigFileSnapshotForWrite();
      authority.assertCurrent();
      const existing = snapshot.sourceConfig.cloudWorkers?.profiles?.cloud;
      if (existing) {
        const profile = await requireActiveCloudProfile(context);
        authority.assertCurrent();
        respond(true, { profile }, undefined);
        return;
      }
      const suggestion = await resolveSuggestedWorkerProfile({
        config: snapshot.config,
        refresh: true,
      });
      authority.assertCurrent();
      if (!suggestion || suggestion.id !== "cloud") {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.UNAVAILABLE, "No cloud worker profile is available to configure"),
        );
        return;
      }
      const hash = resolveConfigSnapshotHash(snapshot);
      const { configHandlers } = await import("./config.js");
      authority.assertCurrent();
      let saved = false;
      await configHandlers["config.patch"]!({
        ...options,
        req: { ...options.req, method: "config.patch" },
        params: {
          raw: JSON.stringify({ cloudWorkers: { profiles: { cloud: suggestion.profile } } }),
          ...(hash ? { baseHash: context.configRevisionProjector.projectRawHash(hash) } : {}),
          response: "summary",
        },
        sessionMutationCommitGuard: authority.assertCurrent,
        respond: (ok, payload, error, meta) => {
          if (ok) {
            saved = true;
          } else {
            respond(false, payload, error, meta);
          }
        },
      });
      if (!saved) {
        return;
      }
      const profile = await requireActiveCloudProfile(context);
      authority.assertCurrent();
      respond(true, { profile }, undefined);
    });
  },
);

function respondDesktopObserveFailure(respond: RespondFn, error: unknown, fallback: string) {
  if (error instanceof DesktopCredentialsRequiredError) {
    respondError(respond, ErrorCodes.INVALID_REQUEST, error.message, {
      details: { code: error.detailCode, auth: error.auth },
    });
    return;
  }
  respondError(respond, ErrorCodes.UNAVAILABLE, error instanceof Error ? error.message : fallback);
}

function isSandboxDesktopRequest(
  request: DesktopObserveParams,
): request is Extract<DesktopObserveParams, { source: { kind: "sandbox" } }> {
  return request.source.kind === "sandbox";
}

async function respondDesktopObserve(params: {
  request: Exclude<DesktopObserveParams, { source: { kind: "sandbox" } }>;
  respond: RespondFn;
  context: GatewayRequestContext;
  requester?: DesktopObserveRequester;
}) {
  const { request, context, respond } = params;
  if (request.source.kind !== "environment") {
    const host = request.source.kind === "host";
    if (host && context.getRuntimeConfig().desktop?.host?.enabled !== true) {
      respondError(
        params.respond,
        ErrorCodes.INVALID_REQUEST,
        "gateway host desktop is disabled; enable the Desktop lab (config: desktop.host.enabled=true)",
      );
      return;
    }
    const options = {
      control: request.control ?? false,
      requester: params.requester,
      ...("credentials" in request && request.credentials
        ? { credentials: request.credentials }
        : {}),
    };
    const hostService = host ? context.hostDesktopService : undefined;
    const nodeService = host ? undefined : getNodeDesktopService(context);
    const observe =
      request.source.kind === "host"
        ? hostService?.observe.bind(hostService, options)
        : nodeService?.observe.bind(nodeService, { ...options, nodeId: request.source.nodeId });
    if (!observe) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        host
          ? "gateway host desktop is unavailable in this Gateway runtime"
          : "node desktop service is unavailable; reconnect to the Gateway and retry",
      );
      return;
    }
    try {
      respond(true, await observe(), undefined);
    } catch (error) {
      respondDesktopObserveFailure(
        respond,
        error,
        host
          ? "gateway host desktop observe unavailable; verify the VNC server and retry"
          : "node desktop observe unavailable",
      );
    }
    return;
  }

  const { environmentId } = request.source;
  await respondWorkerDesktop(params, "observe", (service) =>
    service.observeDesktop({
      environmentId,
      control: params.request.control ?? false,
      requester: params.requester,
    }),
  );
}

async function respondDesktopLaunch(
  options: GatewayRequestHandlerOptions,
  environmentId: string,
  app: "browser" | "terminal",
) {
  await respondWorkerDesktop(options, "launch", (service) =>
    service.launchDesktopApp(
      { environmentId, app },
      readGatewayRequestMutationAuthority(options).assertCurrent,
    ),
  );
}

async function respondWorkerDesktop(
  params: { respond: RespondFn; context: GatewayRequestContext },
  operation: "observe" | "launch",
  run: (
    service: NonNullable<GatewayRequestContext["workerEnvironmentService"]>,
  ) => Promise<unknown>,
) {
  const service = params.context.workerEnvironmentService;
  if (!service) {
    respondError(params.respond, ErrorCodes.INVALID_REQUEST, "unknown environmentId");
    return;
  }
  try {
    params.respond(true, await run(service), undefined);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    const invalid =
      code === "environment_not_found" ||
      code === "invalid_state" ||
      (operation === "launch" &&
        (code === "desktop_app_not_found" || code === "unsupported_platform"));
    const actionable = invalid || (operation === "launch" && code === "launcher_failure");
    params.respond(
      false,
      undefined,
      errorShape(
        invalid ? ErrorCodes.INVALID_REQUEST : ErrorCodes.UNAVAILABLE,
        actionable && error instanceof Error
          ? error.message
          : operation === "launch"
            ? "worker desktop app launch unavailable; try again"
            : "worker desktop observe unavailable",
      ),
    );
  }
}

const GATEWAY_ENVIRONMENT: EnvironmentSummary = {
  id: "gateway",
  type: "local",
  label: "Gateway local",
  status: "available",
  platform: process.platform,
  sessionHost: true,
  trust: "persistent",
  capabilities: ["agent.run", "sessions", "tools", "workspace"],
};
function uniqueSortedStrings(...items: Array<readonly string[] | undefined>): string[] {
  return normalizeSortedUniqueTrimmedStringList(items.flatMap((item) => item ?? []));
}
function summarizeNodeEnvironment(
  node: NodeListNode,
  config: Parameters<typeof resolveNodeCommandAllowlist>[0],
  requiredCommands: readonly string[],
  liveNode: NodeSession | undefined,
): EnvironmentSummary {
  const capabilities = uniqueSortedStrings(node.caps, node.commands);
  const platform = node.platform?.trim();
  const allowlist =
    node.connected === true
      ? resolveNodeCommandAllowlist(config, {
          platform: node.platform,
          deviceFamily: node.deviceFamily,
          commands: node.commands,
          approvedCommands: node.commands,
        })
      : undefined;
  const invocableCommands = allowlist
    ? uniqueSortedStrings(node.commands)
        .filter(
          (command) =>
            command.length <= 128 &&
            isNodeCommandAllowed({ command, declaredCommands: node.commands, allowlist }).ok,
        )
        .slice(0, 128)
    : [];
  const desktop = invocableCommands.includes(NODE_DESKTOP_STREAM_COMMAND);
  const requiredNodeCommand =
    allowlist && liveNode
      ? resolveRequiredNodeCommandAuthority({
          nodeId: node.nodeId,
          requiredCommands,
          declaredCommands: liveNode.declaredCommands,
          effectiveCommands: liveNode.commands,
          withheldCommands: readNodeSessionWithheldCommands(liveNode),
          allowlist,
        })
      : undefined;
  return {
    id: `node:${node.nodeId}`,
    type: "node",
    label: node.displayName ?? node.nodeId,
    status: node.connected || node.nodeId.startsWith("ssh:") ? "available" : "unavailable",
    ...(platform ? { platform } : {}),
    sessionHost: node.sessionHost === true,
    ...(node.connected && node.workerHost ? { workerHost: { ...node.workerHost } } : {}),
    ...(node.workerSlots ? { workerSlots: { ...node.workerSlots } } : {}),
    ...(node.workerBundle ? { workerBundle: structuredClone(node.workerBundle) } : {}),
    ...(node.lastConnectedAtMs !== undefined ? { lastConnectedAtMs: node.lastConnectedAtMs } : {}),
    ...(node.lastDisconnectedAtMs !== undefined
      ? { lastDisconnectedAtMs: node.lastDisconnectedAtMs }
      : {}),
    ...(node.lastSeenAtMs !== undefined ? { lastSeenAtMs: node.lastSeenAtMs } : {}),
    ...(node.lastSeenReason ? { lastSeenReason: node.lastSeenReason } : {}),
    trust: "persistent",
    ...(desktop ? { desktop: true } : {}),
    ...(liveNode?.desktopAvailability
      ? { desktopAvailability: { ...liveNode.desktopAvailability } }
      : {}),
    ...(capabilities.length > 0 ? { capabilities } : {}),
    ...(invocableCommands.length > 0 ? { invocableCommands } : {}),
    ...(requiredNodeCommand ? { requiredNodeCommand } : {}),
    ...(node.issues?.length ? { issues: [...node.issues] } : {}),
    ...(node.updateSupported ? { updateSupported: true } : {}),
    ...(node.updateStatus ? { updateStatus: { ...node.updateStatus } } : {}),
  };
}
export async function listGatewayEnvironments(
  context: GatewayRequestContext,
  inventory = readWorkerInventory(context, false),
  runtimeId?: string,
  includeDesktopSetup = false,
  agentId?: string,
): Promise<EnvironmentSummary[]> {
  const placement = runtimeId ? resolveWorkerPlacementCapabilities(runtimeId) : undefined;
  const { nodes, connectedNodes } = await readKnownNodeCatalog(
    context.nodeRegistry,
    runtimeId?.trim() === OPENCLAW_AGENT_RUNTIME_ID ? "worker-environments" : "environments",
  );
  const managedCloudNodeIds = new Set(
    inventory.workers.flatMap((environment) =>
      environment.providerId !== "device" &&
      environment.nodeDeviceId &&
      environment.state !== "destroyed"
        ? [environment.nodeDeviceId]
        : [],
    ),
  );
  const connectedNodesById = new Map(connectedNodes.map((node) => [node.nodeId, node]));
  const requiredCommands = placement?.devicePlacement?.requiredNodeCommands ?? [];
  const config = context.getRuntimeConfig();
  let gateway: EnvironmentSummary =
    config.desktop?.host?.enabled === true
      ? { ...GATEWAY_ENVIRONMENT, desktop: true }
      : GATEWAY_ENVIRONMENT;
  if (includeDesktopSetup && config.desktop?.host?.enabled !== true) {
    const { inspectHostDesktopSetup } = await import("../desktop/host-source.js");
    gateway = {
      ...gateway,
      desktopSetup: await inspectHostDesktopSetup({ config: config.desktop?.host }),
    };
  }
  return [
    gateway,
    ...withSshNodes(
      nodes,
      config,
      agentId ? (resolveAgentSshNodes(config, agentId) ?? {}) : config.gateway?.nodes?.ssh,
    )
      .filter((node) => !inventory.unreadable.length && !managedCloudNodeIds.has(node.nodeId))
      .map((node) =>
        summarizeNodeEnvironment(
          node,
          config,
          requiredCommands,
          connectedNodesById.get(node.nodeId),
        ),
      ),
  ];
}
function readWorkerInventory(context: GatewayRequestContext, includePreparedDetails: boolean) {
  try {
    const inventory = context.workerEnvironmentService?.listForDisplay();
    return {
      workers: inventory?.environments ?? [],
      unreadable: inventory?.unreadable ?? [],
      preparedPool:
        includePreparedDetails && !inventory?.unreadable.length
          ? context.workerEnvironmentService?.readPreparedPoolSummary()
          : undefined,
    };
  } catch {
    throw new Error("environment inventory unavailable");
  }
}
function defineEnvironmentMutation<T extends Record<string, unknown>>(
  method: "create" | "prepare" | "destroy",
  validate: Validator<T>,
  run: (
    options: GatewayRequestHandlerOptions & { params: T },
    service: NonNullable<GatewayRequestContext["workerEnvironmentService"]>,
  ) => Promise<unknown>,
) {
  return defineValidatedGatewayHandler(`environments.${method}`, validate, async (options) => {
    const { respond, context } = options;
    const service = context.workerEnvironmentService;
    if (!service) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        method === "destroy"
          ? "unknown environmentId"
          : "cloud worker environments are not configured",
      );
      return;
    }
    try {
      respond(true, await run(options, service), undefined);
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      const invalid =
        method === "destroy"
          ? code === "environment_not_found" || code === "invalid_state"
          : code === "profile_not_found" ||
            code === "invalid_profile" ||
            (method === "prepare" && code === "invalid_project");
      const known = invalid || (method === "prepare" && code === "capacity");
      const operation = { create: "creation", prepare: "preparation", destroy: "destruction" }[
        method
      ];
      respond(
        false,
        undefined,
        errorShape(
          invalid ? ErrorCodes.INVALID_REQUEST : ErrorCodes.UNAVAILABLE,
          known && error instanceof Error
            ? error.message
            : `worker environment ${operation} failed`,
          method === "prepare" && known ? { details: { code } } : undefined,
        ),
      );
    }
  });
}

export const environmentsHandlers: GatewayRequestHandlers = {
  ...environmentsSessionHandlers,
  "environments.adoptSuggestedProfile": adoptSuggestedWorkerProfile,
  ...environmentsSessionExecHandlers,
  "environments.list": async (options) => {
    const { params, respond, client, context } = options;
    if (!assertValidParams(params, validateEnvironmentsListParams, "environments.list", respond)) {
      return;
    }
    const scopes = client?.connect.scopes ?? [];
    const includePreparedDetails =
      params.includePreparedDetails === true &&
      authorizeOperatorScopesForRequiredScope(ADMIN_SCOPE, scopes).allowed;
    const authority = readGatewayRequestMutationAuthority(options);
    if (params.runtimeId) {
      const access = authorizeOperatorScopesForRequiredScope(WRITE_SCOPE, scopes);
      if (!access.allowed) {
        respondError(respond, ErrorCodes.FORBIDDEN, `missing scope: ${access.missingScope}`);
        return;
      }
    }
    await respondUnavailableOnThrow(respond, async () => {
      let environments: EnvironmentSummary[] = [];
      let workers: WorkerEnvironmentServiceRecord[] = [];
      let unreadable: EnvironmentSummary[] = [];
      let preparedPool: EnvironmentsListResult["preparedPool"];
      if (params.projection !== "profiles") {
        const inventory = readWorkerInventory(context, includePreparedDetails);
        workers = inventory.workers;
        unreadable = inventory.unreadable.map((row) => ({
          id: row.environmentId,
          type: "worker",
          status: "error",
          label: unreadableWorkerEnvironmentMessage(row),
        }));
        preparedPool = inventory.preparedPool;
        environments = await listGatewayEnvironments(
          context,
          inventory,
          params.runtimeId,
          params.includeDesktopSetup,
          params.agentId,
        );
      }
      const profiles =
        params.includeProfiles === false ? [] : await listWorkerProfilesWithMachines(context);
      const suggestedProfile =
        params.includeProfiles === false ? undefined : await listSuggestedWorkerProfile(context);
      authority.assertCurrent();
      const dispatchableProfileIds = dispatchableWorkerProfileIds(profiles, options);
      const includeCurrentPreparedDetails =
        includePreparedDetails &&
        authorizeOperatorScopesForRequiredScope(ADMIN_SCOPE, client?.connect.scopes ?? []).allowed;
      const summarizedAtMs = Date.now();
      environments.push(
        ...workers.map((record) =>
          summarizeWorkerEnvironment(record, summarizedAtMs, {
            includePreparedDetails: includeCurrentPreparedDetails,
            nodeConnected:
              !record.nodeDeviceId || Boolean(context.nodeRegistry.get(record.nodeDeviceId)),
          }),
        ),
      );
      respond(
        true,
        {
          environments: [...environments, ...unreadable],
          ...(profiles.length > 0 ? { dispatchableProfileIds } : {}),
          ...(suggestedProfile ? { suggestedProfile } : {}),
          ...(context.getRuntimeConfig().cloudWorkers?.requiredProfile
            ? { requiredProfile: context.getRuntimeConfig().cloudWorkers?.requiredProfile }
            : {}),
          ...(profiles.length > 0
            ? {
                profiles: includeCurrentPreparedDetails
                  ? profiles.map((profile) => ({
                      ...profile,
                      readyWorkers: context.workerEnvironmentService?.readReadyWorkerTarget(
                        profile.id,
                      ),
                    }))
                  : profiles,
              }
            : {}),
          ...(includeCurrentPreparedDetails && preparedPool ? { preparedPool } : {}),
        },
        undefined,
      );
    });
  },
  "environments.status": async (options) => {
    const { params, respond, client, context } = options;
    if (
      !assertValidParams(params, validateEnvironmentsStatusParams, "environments.status", respond)
    ) {
      return;
    }
    const authority = readGatewayRequestMutationAuthority(options);
    await respondUnavailableOnThrow(respond, async () => {
      const environment = (await listGatewayEnvironments(context)).find(
        (entry) => entry.id === params.environmentId,
      );
      authority.assertCurrent();
      if (environment) {
        respond(true, environment, undefined);
        return;
      }
      let worker: WorkerEnvironmentServiceRecord | undefined;
      try {
        worker = context.workerEnvironmentService?.get(params.environmentId);
      } catch {
        respondError(respond, ErrorCodes.UNAVAILABLE, "environment status unavailable");
        return;
      }
      respond(
        Boolean(worker),
        worker
          ? summarizeWorkerEnvironment(worker, Date.now(), {
              nodeConnected:
                !worker.nodeDeviceId || Boolean(context.nodeRegistry.get(worker.nodeDeviceId)),
              includePreparedDetails:
                params.includePreparedDetails === true &&
                authorizeOperatorScopesForRequiredScope(ADMIN_SCOPE, client?.connect.scopes ?? [])
                  .allowed,
            })
          : undefined,
        worker ? undefined : errorShape(ErrorCodes.INVALID_REQUEST, "unknown environmentId"),
      );
    });
  },
  "environments.create": defineEnvironmentMutation(
    "create",
    validateEnvironmentsCreateParams,
    async (options, service) => {
      const invocation = readGatewayRequestMutationAuthority(options);
      const captured = await prepareGatewayOperatorRunAuthority({
        client: options.client,
        context: options.context,
        hasCurrentClientAuthority: options.hasCurrentClientAuthority,
        invocationAuthority: { assertCurrent: invocation.assertCurrent },
      });
      try {
        return summarizeWorkerEnvironment(
          await service.createWithRequest({
            ...options.params,
            provisionSource: captureOrdinaryOperatorRecoverySource(captured?.authority) ?? {
              kind: "unavailable",
            },
            beforeProvision: () => invocation.assertCurrent(),
          }),
        );
      } finally {
        captured?.release();
      }
    },
  ),
  "environments.prepare": defineEnvironmentMutation(
    "prepare",
    validateEnvironmentsPrepareParams,
    (options, service) =>
      service.prepare(options.params, readGatewayRequestMutationAuthority(options).assertCurrent),
  ),
  "environments.destroy": defineEnvironmentMutation(
    "destroy",
    validateEnvironmentsDestroyParams,
    async (options, service) => {
      const { params, context } = options;
      const { assertCurrent } = readGatewayRequestMutationAuthority(options);
      const placementService = context.workerPlacementDispatchService;
      if (params.force && !placementService?.forceDestroyEnvironment) {
        throw new Error("cloud worker placement control is unavailable");
      }
      const destroyed = params.force
        ? await placementService!.forceDestroyEnvironment!(
            params.environmentId,
            (error) =>
              context.logGateway.warn(
                `worker environment forced teardown cleanup failed: ${formatForLog(error)}`,
              ),
            assertCurrent,
          )
        : await service.destroyUnattached(params.environmentId, assertCurrent);
      try {
        await placementService?.reconcileActive?.(params.environmentId);
      } catch (error) {
        context.logGateway.warn(
          `worker placement reconciliation after destroy failed: ${formatForLog(error)}`,
        );
      }
      return summarizeWorkerEnvironment(destroyed);
    },
  ),
  "worker.desktop.observe": defineValidatedGatewayHandler(
    "worker.desktop.observe",
    validateWorkerDesktopObserveParams,
    ({ params, respond, context, client, hasCurrentClientAuthority }) =>
      respondDesktopObserve({
        request: {
          source: { kind: "environment", environmentId: params.environmentId },
          ...(params.control === undefined ? {} : { control: params.control }),
        },
        respond,
        context,
        requester: resolveDesktopObserveRequester({ client, hasCurrentClientAuthority }),
      }),
  ),
  "worker.desktop.launch": defineValidatedGatewayHandler(
    "worker.desktop.launch",
    validateWorkerDesktopLaunchParams,
    (options) => respondDesktopLaunch(options, options.params.environmentId, options.params.app),
  ),
  "desktop.observe": defineValidatedGatewayHandler(
    "desktop.observe",
    validateDesktopObserveParams,
    async (options) => {
      const { params, respond, context, client, hasCurrentClientAuthority } = options;
      const requester = resolveDesktopObserveRequester({ client, hasCurrentClientAuthority });
      if (!isSandboxDesktopRequest(params)) {
        return respondDesktopObserve({ request: params, respond, context, requester });
      }
      const connection = resolveDesktopObserveRequester({ client });
      if (!requester || !connection || !canObserveSandboxBrowser(client)) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "Sandbox browser observation requires an authenticated operator connection",
        );
        return;
      }
      await respondUnavailableOnThrow(respond, async () => {
        const { SandboxBrowserLookupError, resolveSandboxDesktopTarget, observeSandboxDesktop } =
          await import("../desktop/sandbox-source.js");
        const resolveTarget = async (
          session: Awaited<ReturnType<typeof resolveSessionEnvironmentCaller>>,
        ) => {
          const entry = await session.loadEntry();
          const target = await resolveSandboxDesktopTarget({
            config: context.getRuntimeConfig(),
            ...session.identity,
            entry,
            placementService: context.workerSessionPlacementService,
            assertCurrent: session.assertCurrent,
          });
          session.assertCurrent();
          return target;
        };
        const caller = await resolveSessionEnvironmentCaller(options, params.source);
        try {
          const target = await resolveTarget(caller);
          if ("refusal" in target) {
            respondError(respond, ErrorCodes.UNAVAILABLE, target.refusal);
            return;
          }
          if (!context.desktopSessionRegistry) {
            throw new Error("Desktop is unavailable on this Gateway.");
          }
          const observed = await observeSandboxDesktop({
            target,
            registry: context.desktopSessionRegistry,
            control: params.control ?? false,
            requester: connection,
            isAdmitted: async () => {
              let opener: Awaited<ReturnType<typeof resolveSessionEnvironmentCaller>> | undefined;
              try {
                opener = await resolveSessionEnvironmentCaller(
                  {
                    ...options,
                    signal: undefined,
                    sessionMutationCommitGuard: undefined,
                    sessionMutationAuthorization: undefined,
                  },
                  params.source,
                );
                const current = await resolveTarget(opener);
                return (
                  requester.isCurrent() &&
                  opener.identity.sessionId === caller.identity.sessionId &&
                  isDeepStrictEqual(current, target)
                );
              } catch (error) {
                warnSandboxBrowserLookupFailed(context, error);
                return false;
              } finally {
                opener?.release();
              }
            },
            session: caller,
          });
          caller.assertCurrent();
          respond(true, observed);
        } catch (error) {
          if (!(error instanceof SandboxBrowserLookupError)) {
            throw error;
          }
          warnSandboxBrowserLookupFailed(context, error);
          respondError(respond, ErrorCodes.UNAVAILABLE, error.message);
        } finally {
          caller.release();
        }
      });
    },
  ),
  "desktop.launch": defineValidatedGatewayHandler(
    "desktop.launch",
    validateDesktopLaunchParams,
    (options) =>
      respondDesktopLaunch(options, options.params.source.environmentId, options.params.app),
  ),
  "desktop.release": defineValidatedGatewayHandler(
    "desktop.release",
    validateDesktopReleaseParams,
    async ({ params, respond, client, hasCurrentClientAuthority }) => {
      const { releaseDesktopObserverToken } = await import("../desktop/observe-bridge.js");
      await respondUnavailableOnThrow(respond, async () => {
        const released = await releaseDesktopObserverToken(
          params.wsPath,
          resolveDesktopObserveRequester({ client, hasCurrentClientAuthority }),
        );
        respond(true, { released }, undefined);
      });
    },
  ),
};
