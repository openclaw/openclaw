import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { redactSensitiveUrlLikeString } from "@openclaw/net-policy/redact-sensitive-url";
import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../packages/gateway-protocol/src/client-info.js";
import { GATEWAY_SERVER_CAPS } from "../../packages/gateway-protocol/src/server-capabilities.js";
import { resolveConfigPath, resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.js";
import type { GatewayRequestFunction } from "../gateway/call.js";
import { MODEL_RUN_OUTPUT } from "../gateway/events.js";
import type { OperatorScope } from "../gateway/operator-scopes.js";
import type { DatabaseEngineSelection } from "../infra/database-engine/context.js";
import type { DatabasePortRecoveryIntent } from "../infra/database-port-recovery.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { GatewayLockOwnerIdentity } from "../infra/gateway-lock.js";
import { resolveIdentityPathViaExistingAncestorSync } from "../infra/path-existence.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { waitForGatewayRootWorkIdle } from "../process/gateway-work-admission.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { registerSignalExitGate } from "./signal-exit-barrier.js";

type LocalOwnerScope = {
  method: string;
  assertCurrent: () => void;
  assertOwnerCurrent: () => void;
  holdsOfflineTarget?: (databasePath: string, configPath: string) => boolean;
  invocation: object;
  signal: AbortSignal;
};
// Dynamically loaded plugins and core consumers share the same physical-state issuer.
const { scope: localOwnerScope, admissions: localOwnerAdmissions } = resolveGlobalSingleton(
  Symbol.for("openclaw.localStateOwnerAdmission"),
  () => ({
    scope: new AsyncLocalStorage<LocalOwnerScope>(),
    admissions: new WeakMap<object, { signal: AbortSignal; assertCurrent: () => void }>(),
  }),
);

/** Internal admission owner check; copied invocation fields cannot issue a host grant. */
export function readLocalStateOwnerInvocation(invocation: object) {
  const admitted = localOwnerAdmissions.get(invocation);
  if (!admitted) {
    throw new Error("Local state invocation is not host-admitted");
  }
  admitted.assertCurrent();
  return admitted;
}

/** Recognize the original live source issued by this physical-state admission owner. */
export function isCurrentLocalStateOwnerSource(source: object | undefined): boolean {
  const admitted = source && localOwnerAdmissions.get(source);
  if (!admitted) {
    return false;
  }
  admitted.assertCurrent();
  return true;
}

/** The real local-state ingress is the sole producer of this process-lifetime host grant. */
export async function captureLocalStateOwnerOperatorAuthority() {
  const scope = localOwnerScope.getStore();
  if (!scope) {
    return undefined;
  }
  scope.assertCurrent();
  const [{ admitLocalHostOperator }, { getInProcessGatewayRequestContext }] = await Promise.all([
    import("../gateway/operator-admission.js"),
    import("../plugins/runtime/gateway-request-scope.js"),
  ]);
  const context = getInProcessGatewayRequestContext();
  if (!context) {
    throw new Error("Local state work requires its admitted local Gateway context");
  }
  return admitLocalHostOperator({
    invocation: scope.invocation,
    context,
  });
}

/** Only the command holding offline custody can resolve accounts for this target. */
export function holdsOfflineLocalState(methods: readonly string[]): boolean {
  const scope = localOwnerScope.getStore();
  if (!scope?.holdsOfflineTarget || !methods.includes(scope.method)) {
    return false;
  }
  const selected = resolveStateDir(process.env);
  const root = resolveIdentityPathViaExistingAncestorSync(selected);
  return scope.holdsOfflineTarget(
    path.join(root, "state", "openclaw.sqlite"),
    resolveConfigPath(process.env, selected),
  );
}

type LocalMutationScope = {
  env: NodeJS.ProcessEnv;
  config: OpenClawConfig;
  signal: AbortSignal;
  assertCurrent: () => void;
  /** This invocation or its enclosing command still holds offline custody for this target. */
  localGatewayAbsent?: true;
};

/**
 * One request to the selected Gateway owner, on its own guarded connection. For methods
 * without an expected-owner parameter: the method's own guard (for example a config
 * baseHash) binds the effect, and owner identity is revalidated right before dispatch.
 */
export type OwnerRequest = <R>(
  method: string,
  params: Record<string, unknown>,
  options?: { expectFinal?: boolean; signal?: AbortSignal },
) => Promise<R>;

class LocalStateOwnerError extends Error {
  constructor(
    readonly code: "OWNER_UNAVAILABLE" | "OWNER_REFUSED" | "OUTCOME_UNKNOWN",
    message: string,
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = "LocalStateOwnerError";
  }
}

/**
 * Detached work a one-shot command admitted (subagent completion, announcements) writes through
 * the command's databases; every owner that closes them lets that work finish unless the user
 * interrupts.
 */
export async function waitForLocalBackgroundWork(signal: AbortSignal | undefined): Promise<void> {
  await waitForGatewayRootWorkIdle({
    signal,
    onWaiting: (count) =>
      process.stderr.write(
        `Waiting for ${count} background ${count === 1 ? "task" : "tasks"} to finish. Press Ctrl-C to stop.\n`,
      ),
  });
  // That work (a subagent completion wake) can reopen session MCP clients after its run
  // retired them; their sockets would keep this one-shot process alive.
  const { peekSessionMcpRuntimeManager } =
    await import("../agents/agent-bundle-mcp-manager-cleanup.js");
  await peekSessionMcpRuntimeManager()?.disposeAll();
}

/** Select one owner before domain admission and retain offline custody through resource settlement. */
export async function runWithLocalStateOwner<T>(params: {
  method: string;
  /** Lazy input is collected only for Gateway dispatch, never for the local path. */
  params: Record<string, unknown> | ((signal: AbortSignal) => Promise<Record<string, unknown>>);
  target: string;
  recoveryCommand?: string;
  /** Caller-owned guidance for commands that cannot route to a running owner. */
  onlineAlternative?: string;
  /** Internal manifest-bound recovery; never routed to or borrowed from a running owner. */
  databasePortRecovery?: DatabasePortRecoveryIntent;
  /** Engine transitions retire native handles while retaining exclusive schema custody. */
  databasePortMaintenance?: true;
  /** Resolve configured engines only after offline custody, before runtime config can write state. */
  databaseEngine?: "configured";
  /** Bounded config repairs keep offline custody while leaving every database untouched. */
  databaseAccess?: "none";
  requiredCapabilities?: readonly string[];
  scopes?: readonly OperatorScope[];
  /** Null keeps the connection deadline without limiting the entire admitted operation. */
  timeoutMs?: number | null;
  expectFinal?: boolean;
  requireLocalBackendSharedAuth?: boolean;
  onGatewayResponse?: (request: GatewayRequestFunction, signal: AbortSignal) => Promise<void>;
  onGatewaySignalAbort?: (request: GatewayRequestFunction) => Promise<void>;
  /** Local inspection must stay read-only and must not load mutation-capable runtime config. */
  onForeignOwner?:
    | "refuse"
    | ((scope: Omit<LocalMutationScope, "config"> & { requestOwner: OwnerRequest }) => Promise<T>);
  assertTargetCurrent?: () => void;
  runLocal: (scope: LocalMutationScope) => Promise<T>;
  /** Interrupts the wait for detached work before databases close (Ctrl-C). */
  signal?: AbortSignal;
}): Promise<T> {
  const parent = localOwnerScope.getStore();
  // A nested command gets a fresh invocation, including during resource cleanup.
  // It may reuse physical custody, never the enclosing invocation's expired grant.
  parent?.assertOwnerCurrent();
  const databasePortRecovery = params.databasePortRecovery
    ? { ...params.databasePortRecovery }
    : undefined;
  const selectedEnv = { ...process.env };
  const selectedStateDir = resolveStateDir(selectedEnv);
  const stateDir = resolveIdentityPathViaExistingAncestorSync(selectedStateDir);
  const env = {
    ...selectedEnv,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: resolveConfigPath(selectedEnv, selectedStateDir),
  };
  const { params: input, timeoutMs = 600_000 } = params;
  const scopes: OperatorScope[] = [...(params.scopes ?? ["operator.admin"])];
  const [
    {
      acquireGatewayLock,
      isGatewayLifecycleContentionError,
      readActiveGatewayLockIdentity,
      readLockPayloadSync,
      resolveGatewayLockPaths,
    },
    { captureGatewayStateOwner, tryBorrowGatewayStateOwner },
    { createOpenClawDatabaseMaintenanceScope },
    { getScopedDatabaseEngineSelection, withDatabaseEngineSelection },
  ] = await Promise.all([
    import("../infra/gateway-lock.js"),
    import("../infra/gateway-state-owner.js"),
    import("../state/openclaw-state-db-async-lifecycle.js"),
    import("../infra/database-engine/context.js"),
  ]);
  const paths = resolveGatewayLockPaths(env);
  const databasePath = path.join(paths.stateDir, "state", "openclaw.sqlite");
  const controller = new AbortController();
  const finished = createDeferredCore();
  const releaseExitGate = registerSignalExitGate(finished.promise, () => controller.abort());
  const assertTargetCurrent = () => {
    controller.signal.throwIfAborted();
    params.assertTargetCurrent?.();
  };
  const guidance =
    (params.onForeignOwner === "refuse"
      ? `This command is offline-only. ${params.onlineAlternative ? `${params.onlineAlternative} ` : ""}`
      : "Update the Gateway or fix authentication and retry. " +
        (params.requireLocalBackendSharedAuth
          ? "Provide the Gateway's shared secret through OPENCLAW_GATEWAY_TOKEN or OPENCLAW_GATEWAY_PASSWORD in this CLI process; device pairing is not a substitute. "
          : "")) +
    "To run offline, stop the Gateway through its service owner, wait for ownership to release, then rerun this exact command.";
  const refuse = (cause: unknown): never => {
    throw new LocalStateOwnerError(
      "OWNER_UNAVAILABLE",
      `Cannot admit ${params.method} for ${params.target} in state root ${paths.stateDir}: ${redactSensitiveUrlLikeString(formatErrorMessage(cause))}. No local mutation was attempted. Inspect openclaw gateway status. ${guidance}`,
      cause,
    );
  };
  const discover = async () => {
    try {
      assertTargetCurrent();
      const options = {
        env,
        requireInspection: true,
        signal: controller.signal,
      };
      return params.onForeignOwner
        ? await readActiveGatewayLockIdentity({ ...options, includeEmbedded: true })
        : await readActiveGatewayLockIdentity(options);
    } catch (error) {
      return refuse(error);
    }
  };
  const runLocal = async (assertOwnerCurrent: () => void, acquiredOffline?: true): Promise<T> => {
    const assertCurrent = () => {
      assertTargetCurrent();
      assertOwnerCurrent();
    };
    assertCurrent();
    const { loadConfig } = await import("../config/config.js");
    assertCurrent();
    let config: OpenClawConfig | undefined;
    // A process may host other owners. Only the command holding this lock can vouch for
    // its implicit Gateway target, and detached work must lose that proof when it returns.
    let active = true;
    const holdsOfflineTarget = acquiredOffline
      ? (selectedDatabasePath: string, selectedConfigPath: string) => {
          if (
            !active ||
            selectedDatabasePath !== databasePath ||
            selectedConfigPath !== paths.configPath
          ) {
            return false;
          }
          assertCurrent();
          return true;
        }
      : parent?.holdsOfflineTarget?.(databasePath, paths.configPath)
        ? parent.holdsOfflineTarget
        : undefined;
    try {
      const scope = {
        method: params.method,
        assertOwnerCurrent: assertCurrent,
        assertCurrent: () => {
          if (!active) {
            throw new Error("Local state invocation has ended");
          }
          assertCurrent();
        },
        holdsOfflineTarget,
        invocation: {},
        signal: controller.signal,
      };
      localOwnerAdmissions.set(scope.invocation, scope);
      return await localOwnerScope.run(scope, () =>
        params.runLocal({
          env,
          // Loading config can write state. Config-free owners must reach their own admission first.
          get config() {
            assertCurrent();
            config ??= loadConfig();
            assertCurrent();
            return config;
          },
          signal: controller.signal,
          assertCurrent,
          ...(holdsOfflineTarget ? { localGatewayAbsent: true } : {}),
        }),
      );
    } finally {
      active = false;
    }
  };
  const route = async (owner: GatewayLockOwnerIdentity): Promise<T> => {
    const listenerPort = (): number => {
      if (!owner.ownerId) {
        return refuse(new Error("Gateway lacks the expected-owner contract; update the Gateway."));
      }
      if (owner.port === undefined) {
        return refuse(new Error("The state owner has no Gateway listener"));
      }
      return owner.port;
    };
    const requestGateway = async <R>(
      gatewayMethod: string,
      gatewayInput: Record<string, unknown>,
      primary: boolean,
      requestOptions?: Parameters<OwnerRequest>[2],
    ): Promise<R> => {
      const port = listenerPort();
      const { callGateway, isGatewayClientRequestError } = await import("../gateway/call.js");
      let dispatched = false;
      try {
        assertTargetCurrent();
        // The transport owns reduced connection config; full runtime loading can write state.
        return await callGateway<R>({
          method: gatewayMethod,
          configPath: paths.configPath,
          params: primary ? { ...gatewayInput, expectedOwnerId: owner.ownerId } : gatewayInput,
          localPortOverride: port,
          ignoreEnvUrlOverride: true,
          requireLocalBackendSharedAuth: params.requireLocalBackendSharedAuth,
          allowLocalBackendAuthNone: params.requireLocalBackendSharedAuth,
          requiredMethods: [gatewayMethod],
          requiredCapabilities: [
            GATEWAY_SERVER_CAPS.LOCAL_STATE_OWNER_ROUTING,
            ...(params.requiredCapabilities ?? []),
          ],
          timeoutMs,
          expectFinal: requestOptions?.expectFinal ?? (primary ? params.expectFinal : undefined),
          caps:
            params.method === "infer model run" && gatewayMethod === "agent"
              ? [MODEL_RUN_OUTPUT]
              : undefined,
          signal: requestOptions?.signal
            ? AbortSignal.any([controller.signal, requestOptions.signal])
            : controller.signal,
          scopes,
          onSignalAbort: primary ? params.onGatewaySignalAbort : undefined,
          onResponse:
            primary && params.onGatewayResponse
              ? async (request, connectionSignal) => {
                  const guardedRequest: GatewayRequestFunction = (
                    method,
                    requestParams,
                    options,
                  ) => {
                    assertTargetCurrent();
                    const current = readLockPayloadSync(paths.ownerLockPath, true);
                    if (
                      !current ||
                      current.ownerId !== owner.ownerId ||
                      current.pid !== owner.pid
                    ) {
                      refuse(new Error("Gateway owner changed during the operation"));
                    }
                    return request(method, requestParams, options);
                  };
                  await params.onGatewayResponse!(
                    guardedRequest,
                    AbortSignal.any([controller.signal, connectionSignal]),
                  );
                }
              : undefined,
          clientName: GATEWAY_CLIENT_NAMES.CLI,
          mode: GATEWAY_CLIENT_MODES.CLI,
          assertDispatchCurrent: () => {
            assertTargetCurrent();
            const current = readLockPayloadSync(paths.ownerLockPath, true);
            if (!current || current.ownerId !== owner.ownerId || current.pid !== owner.pid) {
              refuse(new Error("Gateway owner changed before dispatch"));
            }
            // From this point a failure may follow an accepted effect. Never replay it.
            dispatched = true;
          },
        });
      } catch (error) {
        const refused =
          isGatewayClientRequestError(error) &&
          typeof error.details === "object" &&
          error.details !== null &&
          "mutationAccepted" in error.details &&
          error.details.mutationAccepted === false;
        throw new LocalStateOwnerError(
          dispatched && !refused ? "OUTCOME_UNKNOWN" : "OWNER_REFUSED",
          `Gateway owning ${paths.stateDir} on local port ${port} could not complete ${gatewayMethod} for ${params.target}: ${redactSensitiveUrlLikeString(formatErrorMessage(error))}. ` +
            (dispatched && !refused
              ? `The outcome may be partial; inspect ${params.recoveryCommand ?? "the operation's status"} and the target before retrying. No local fallback was attempted.`
              : `No local mutation was attempted. ${guidance}`),
          error,
        );
      }
    };
    if (typeof params.onForeignOwner === "function") {
      assertTargetCurrent();
      const result = await params.onForeignOwner({
        env,
        signal: controller.signal,
        assertCurrent: assertTargetCurrent,
        requestOwner: (ownerMethod, ownerInput, options) =>
          requestGateway(ownerMethod, ownerInput, false, options),
      });
      assertTargetCurrent();
      return result;
    }
    if (params.onForeignOwner === "refuse") {
      if (owner.role === "agent-embedded") {
        throw new LocalStateOwnerError(
          "OWNER_UNAVAILABLE",
          `Another local OpenClaw command (PID ${owner.pid}) is using your data. Wait for it to finish, then try again.`,
        );
      }
      return refuse(new Error("This operation requires exclusive offline state ownership"));
    }
    listenerPort();
    const gatewayInput = typeof input === "function" ? await input(controller.signal) : input;
    return await requestGateway<T>(params.method, gatewayInput, true);
  };
  try {
    assertTargetCurrent();
    const hosted = captureGatewayStateOwner(databasePath);
    if (hosted) {
      if (databasePortRecovery) {
        return refuse(new Error("Database port recovery requires exclusive offline ownership"));
      }
      if (params.databaseAccess === "none") {
        return refuse(new Error("Config-only repair requires exclusive offline ownership"));
      }
      return await runLocal(hosted.assertCurrent);
    }
    const owner = databasePortRecovery ? undefined : await discover();
    if (owner) {
      return await route(owner);
    }
    let lock;
    try {
      // A losing acquisition has not entered the domain or opened a writable database.
      lock = await acquireGatewayLock({
        env,
        role: params.databasePortMaintenance ? "sqlite-maintenance" : "agent-embedded",
        allowInTests: true,
        databasePortRecovery,
        databaseAccess: params.databaseAccess,
      });
    } catch (error) {
      if (!databasePortRecovery && isGatewayLifecycleContentionError(error)) {
        const winner = await discover();
        if (winner) {
          return await route(winner);
        }
      }
      return refuse(error);
    }
    if (!lock) {
      return refuse(new Error("Offline state ownership was not acquired"));
    }
    let selection: DatabaseEngineSelection | undefined;
    try {
      if (
        params.databaseAccess !== "none" &&
        params.databaseEngine === "configured" &&
        !getScopedDatabaseEngineSelection()
      ) {
        const [
          { createConfigIO },
          errors,
          { resolveDatabaseEngineSelection },
          { loadDotEnvAsync },
        ] = await Promise.all([
          import("../config/io.js"),
          import("../config/io.invalid-config.js"),
          import("../infra/database-engine/config.js"),
          import("../infra/dotenv.js"),
        ]);
        lock.assertCurrent();
        assertTargetCurrent();
        await loadDotEnvAsync({ env });
        lock.assertCurrent();
        assertTargetCurrent();
        const snapshot = await createConfigIO({
          env,
          configPath: env.OPENCLAW_CONFIG_PATH,
          observe: false,
          pluginValidation: "core-only",
        }).readConfigFileSnapshot();
        if (errors.isConfigReadFailure(snapshot)) {
          throw errors.createConfigReadError(snapshot);
        }
        if (!snapshot.valid) {
          throw errors.createInvalidConfigError(
            snapshot.path,
            errors.formatInvalidConfigDetails(snapshot.issues),
          );
        }
        lock.assertCurrent();
        assertTargetCurrent();
        selection = await resolveDatabaseEngineSelection(snapshot.config, env);
        lock.assertCurrent();
        assertTargetCurrent();
      }
    } catch (error) {
      await lock.release();
      throw error;
    }
    const runOwned = async () => {
      if (params.databaseAccess !== "none") {
        try {
          // The configured engine may only now be in scope; take its PostgreSQL custody first.
          await lock.acquireConfiguredPostgresOwner?.();
        } catch (error) {
          await lock.release();
          refuse(error);
        }
      }
      const resources =
        params.databasePortMaintenance || params.databaseAccess === "none"
          ? undefined
          : createOpenClawDatabaseMaintenanceScope({
              assertOwnerCurrent: () => lock.assertCurrent(),
              assertDatabaseAccess: lock.assertDatabaseAccess,
            });
      const { createAgentCleanupScope } = await import("../agents/run-cleanup-timeout.js");
      const cleanup = createAgentCleanupScope();
      let uncertainCleanup = false;
      try {
        return await (resources ?? lock).run(() =>
          cleanup.run(() => runLocal(lock.assertCurrent, true)),
        );
      } catch (error) {
        uncertainCleanup = hasCommandProcessCleanupError(error);
        throw error;
      } finally {
        uncertainCleanup ||= cleanup.outcome === "uncertain";
        if (resources) {
          // The CLI signal gate aborts `controller`; `agent --local` owns SIGINT through its bridge.
          await waitForLocalBackgroundWork(
            params.signal ? AbortSignal.any([controller.signal, params.signal]) : controller.signal,
          );
        }
        // Failed cleanup keeps physical custody; release cannot race accepted worker/native work.
        await resources?.close();
        // Stop lending this owner, but keep physical custody until uncertain children exit.
        const retained = uncertainCleanup ? tryBorrowGatewayStateOwner(databasePath) : undefined;
        await lock.release();
        retained?.assertCurrent();
      }
    };
    return selection ? await withDatabaseEngineSelection(selection, runOwned) : await runOwned();
  } finally {
    finished.resolve();
    releaseExitGate();
  }
}
