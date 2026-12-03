import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { ChannelAccountSnapshot } from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { QaRunnerCliRegistration } from "openclaw/plugin-sdk/qa-runner-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { readLiveQaChannelAccounts } from "../../shared/live-channel-status.js";
import type { MatrixQaProvisionResult, MatrixQaRoomObserver } from "../substrate/client.js";
import { buildMatrixQaConfig, type MatrixQaConfigOverrides } from "../substrate/config.js";
import type { MatrixQaObservedEvent } from "../substrate/events.js";
import type { startMatrixQaHarness } from "../substrate/harness.runtime.js";
import { createMatrixQaRoomObserver } from "../substrate/sync.js";
import { patchMatrixQaGatewayMatrixAccount } from "./scenario-runtime-config.js";
import { runMatrixQaCanary } from "./scenario-runtime-room.js";
import type { MatrixQaScenarioContext } from "./scenario-runtime-shared.js";
import type { MatrixQaCanaryArtifact } from "./scenario-types.js";

type AdapterFactory = NonNullable<QaRunnerCliRegistration["adapterFactory"]>;
type AdapterDefinition = Awaited<ReturnType<AdapterFactory["create"]>>;
type FlowPreparationInput = Parameters<NonNullable<AdapterDefinition["prepareFlow"]>>[0];
type MatrixQaHarness = Awaited<ReturnType<typeof startMatrixQaHarness>>;

const MATRIX_QA_PREPARATION_TIMEOUT_MS = 60_000;
const MATRIX_QA_PATCH_BLOCKED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MATRIX_QA_PATCH_UNCHANGED = Symbol("matrix-qa-patch-unchanged");

type MatrixQaScenarioEnvironmentParams = {
  accountId: string;
  harness: MatrixQaHarness;
  onTransportInterruptionStateChange?: (active: boolean) => void;
  observedEvents: MatrixQaObservedEvent[];
  provisioning: MatrixQaProvisionResult;
};

type MatrixQaConfigPatchResult = {
  changedPaths: string[];
  hash?: string;
  noop?: boolean;
  sentinel?: {
    payload?: {
      stats?: {
        requiresRestart?: boolean;
      };
    };
  };
};

type MatrixQaConfigApplyStatus = {
  appliedConfigHash?: string | null;
  configRevisionHash?: string;
  hash?: string;
};

function readMatrixConfigOverrides(
  config: Record<string, unknown>,
): MatrixQaConfigOverrides | undefined {
  const value = config.matrixConfigOverrides;
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as MatrixQaConfigOverrides)
    : undefined;
}

function arrayPreservesBaseEntries(base: unknown[], merged: unknown[]): boolean {
  const unmatchedMerged = [...merged];
  for (const baseEntry of base) {
    const matchIndex = unmatchedMerged.findIndex((mergedEntry) =>
      isDeepStrictEqual(mergedEntry, baseEntry),
    );
    if (matchIndex === -1) {
      return false;
    }
    unmatchedMerged.splice(matchIndex, 1);
  }
  return true;
}

function createMatrixQaConfigPatch(
  current: OpenClawConfig,
  target: OpenClawConfig,
  accountId: string,
) {
  const accountPath = `channels.matrix.accounts.${accountId}`;
  const replacePaths = new Set<string>();
  const isReplacePath = (path: string) =>
    /^(?:account\.(?:autoJoinAllowlist|dm\.allowFrom|execApprovals\.(?:agentFilter|approvers|sessionFilter)|groupAllowFrom|groups\..+\.tools\.(?:allow|deny))|messages\.groupChat\.mentionPatterns|tools\.media\.(?:models|audio\.scope\.rules))$/u.test(
      path.startsWith(accountPath) ? `account${path.slice(accountPath.length)}` : path,
    );
  const diff = (before: unknown, after: unknown, path: string): unknown => {
    if (isDeepStrictEqual(before, after)) {
      return MATRIX_QA_PATCH_UNCHANGED;
    }
    if (!isRecord(after)) {
      // Gateway validates exact array intent below parent tombstones, so walk
      // removed objects while admitting only Matrix QA-owned array leaves.
      if (after === null && isRecord(before)) {
        for (const key of Object.keys(before)) {
          if (MATRIX_QA_PATCH_BLOCKED_KEYS.has(key)) {
            continue;
          }
          diff(before[key], null, path ? `${path}.${key}` : key);
        }
      }
      if (
        Array.isArray(before) &&
        (!Array.isArray(after) || !arrayPreservesBaseEntries(before, after)) &&
        isReplacePath(path)
      ) {
        replacePaths.add(path);
      }
      return structuredClone(after);
    }
    const source = isRecord(before) ? before : {};
    const patch: Record<string, unknown> = {};
    for (const key of new Set([...Object.keys(source), ...Object.keys(after)])) {
      if (MATRIX_QA_PATCH_BLOCKED_KEYS.has(key)) {
        continue;
      }
      const childPath = path ? `${path}.${key}` : key;
      if (!Object.hasOwn(after, key)) {
        patch[key] = null;
        diff(source[key], null, childPath);
        continue;
      }
      const value = diff(source[key], after[key], childPath);
      if (value !== MATRIX_QA_PATCH_UNCHANGED) {
        patch[key] = value;
      }
    }
    return patch;
  };
  const patch = diff(current, target, "");
  return {
    patch: patch === MATRIX_QA_PATCH_UNCHANGED ? {} : (patch as Record<string, unknown>),
    replacePaths: [...replacePaths].toSorted(),
  };
}

async function patchGatewayConfig(params: {
  deadlineMs: number;
  gateway: FlowPreparationInput["gateway"];
  patch: Record<string, unknown>;
  replacePaths?: string[];
}) {
  const snapshot = (await params.gateway.call(
    "config.get",
    {},
    {
      deadlineMs: params.deadlineMs,
      timeoutMs: 60_000,
    },
  )) as {
    hash?: string;
  };
  if (!snapshot.hash) {
    throw new Error("Matrix QA config patch requires config.get hash");
  }
  const result = (await params.gateway.call(
    "config.patch",
    {
      raw: JSON.stringify(params.patch, null, 2),
      baseHash: snapshot.hash,
      ...(params.replacePaths?.length ? { replacePaths: params.replacePaths } : {}),
      restartDelayMs: 0,
    },
    { deadlineMs: params.deadlineMs, timeoutMs: 60_000 },
  )) as MatrixQaConfigPatchResult;
  return result.noop === true ? { ...result, hash: snapshot.hash } : result;
}

export async function waitForMatrixAccountReady(params: {
  afterStartAt?: number;
  accountId: string;
  deadline: number;
  gateway: Pick<FlowPreparationInput["gateway"], "call">;
  fixedPolling?: { intervalMs: number; requestTimeoutMs: number };
}) {
  const deadline = params.deadline;
  let lastAccounts: unknown;
  let remainingMs: number;
  while ((remainingMs = deadline - Date.now()) > 0) {
    try {
      const accounts = await readLiveQaChannelAccounts(
        params.gateway,
        "matrix",
        params.fixedPolling
          ? { timeoutMs: params.fixedPolling.requestTimeoutMs }
          : { timeoutMs: remainingMs, deadlineMs: params.deadline },
      );
      lastAccounts = accounts;
      const account = accounts.find((entry) => entry.accountId === params.accountId);
      if (
        isMatrixQaAccountReady(account) &&
        (params.afterStartAt === undefined ||
          (typeof account.lastStartAt === "number" && account.lastStartAt > params.afterStartAt))
      ) {
        return;
      }
    } catch {
      // Retry until the scenario-specific readiness deadline.
    }
    await sleep(
      params.fixedPolling?.intervalMs ?? Math.min(500, Math.max(0, deadline - Date.now())),
    );
  }
  throw new Error(
    `matrix account "${params.accountId}" did not become ready; last accounts: ${JSON.stringify(lastAccounts ?? [])}`,
  );
}

async function waitForGatewayConfigApplied(params: {
  deadline: number;
  expectedHash: string;
  gateway: FlowPreparationInput["gateway"];
}) {
  const deadline = params.deadline;
  let lastStatus: MatrixQaConfigApplyStatus | undefined;
  let remainingMs: number;
  while ((remainingMs = deadline - Date.now()) > 0) {
    try {
      const status = (await params.gateway.call(
        "config.get",
        {},
        { deadlineMs: params.deadline, timeoutMs: Math.min(5_000, remainingMs) },
      )) as MatrixQaConfigApplyStatus;
      lastStatus = status;
      if (
        status.hash === params.expectedHash &&
        typeof status.configRevisionHash === "string" &&
        status.configRevisionHash === status.appliedConfigHash
      ) {
        return;
      }
    } catch {
      // A restart may temporarily disconnect the control client; retry until the deadline.
    }
    await sleep(Math.min(250, Math.max(0, deadline - Date.now())));
  }
  throw new Error(
    `Matrix QA config was not applied by the active Gateway; last status: ${JSON.stringify(lastStatus ?? {})}`,
  );
}

function isMatrixQaAccountReady(
  account: ChannelAccountSnapshot | undefined,
): account is ChannelAccountSnapshot {
  return (
    account?.running === true &&
    account.connected === true &&
    account.restartPending !== true &&
    account.healthState !== "degraded"
  );
}

export function createMatrixQaScenarioEnvironment(params: MatrixQaScenarioEnvironmentParams) {
  const syncStreams: Partial<Record<"driver" | "observer", MatrixQaRoomObserver>> = {};
  let canary: MatrixQaCanaryArtifact | undefined;
  let baselineConfig: OpenClawConfig | undefined;
  const getAccount = (config: OpenClawConfig) =>
    config.channels?.matrix?.accounts?.[params.accountId];
  let groupsBeforeE2eeIsolation: NonNullable<ReturnType<typeof getAccount>>["groups"];
  const resetObserverState = () => {
    for (const actorId of ["driver", "observer"] as const) {
      syncStreams[actorId] = createMatrixQaRoomObserver({
        accessToken: params.provisioning.observationAccounts[actorId].accessToken,
        baseUrl: params.harness.baseUrl,
        observedEvents: params.observedEvents,
      });
    }
  };
  resetObserverState();

  const prepareFlow = async (input: FlowPreparationInput) => {
    const preparationDeadline =
      Date.now() + Math.max(input.timeoutMs, MATRIX_QA_PREPARATION_TIMEOUT_MS);
    const configOverrides = readMatrixConfigOverrides(input.config);
    const configSnapshot = (await input.gateway.call(
      "config.get",
      {},
      {
        deadlineMs: preparationDeadline,
        timeoutMs: 60_000,
      },
    )) as {
      config?: OpenClawConfig;
    };
    if (!configSnapshot.config) {
      throw new Error("Matrix QA scenario requires config.get config");
    }
    baselineConfig ??= structuredClone(configSnapshot.config);
    // Fold fixture restoration into the next flow's existing, separately bounded
    // config apply. A standalone flow simply disposes its Gateway and config.
    const currentConfig = groupsBeforeE2eeIsolation
      ? structuredClone(configSnapshot.config)
      : configSnapshot.config;
    const currentAccount = getAccount(currentConfig);
    if (groupsBeforeE2eeIsolation && currentAccount) {
      currentAccount.groups = groupsBeforeE2eeIsolation;
    }
    const gatewayConfig = buildMatrixQaConfig(baselineConfig, {
      currentConfig,
      driverAccessToken: params.provisioning.driver.accessToken,
      driverUserId: params.provisioning.driver.userId,
      homeserver: params.harness.baseUrl,
      observerAccessToken: params.provisioning.observer.accessToken,
      observerUserId: params.provisioning.observer.userId,
      overrides: configOverrides,
      sutAccessToken: params.provisioning.sut.accessToken,
      sutAccountId: params.accountId,
      sutDeviceId: params.provisioning.sut.deviceId,
      sutUserId: params.provisioning.sut.userId,
      topology: params.provisioning.topology,
    });
    const gatewayPatch = createMatrixQaConfigPatch(
      configSnapshot.config,
      gatewayConfig,
      params.accountId,
    );
    const patchStartedAt = Date.now();
    const accountStartAtBeforePatch = (
      await readLiveQaChannelAccounts(input.gateway, "matrix", {
        deadlineMs: preparationDeadline,
      }).catch(() => [])
    ).find((account) => account.accountId === params.accountId)?.lastStartAt;
    const patchResult = await patchGatewayConfig({
      deadlineMs: preparationDeadline,
      gateway: input.gateway,
      patch: gatewayPatch.patch,
      replacePaths: gatewayPatch.replacePaths,
    });
    const matrixConfigChanged = patchResult.changedPaths.some(
      (path) => path === "channels.matrix" || path.startsWith("channels.matrix."),
    );
    if (!patchResult.hash) {
      throw new Error("Matrix QA config patch returned no persisted hash");
    }
    // A changed or no-op write can observe persisted config before an earlier
    // reload installs that revision. Do not run against the previous snapshot.
    await waitForGatewayConfigApplied({
      deadline: preparationDeadline,
      expectedHash: patchResult.hash,
      gateway: input.gateway,
    });
    await waitForMatrixAccountReady({
      // Use the owner's effective paths: desired tokens differ from redacted
      // snapshots even when unchanged, while real token rotations redact alike.
      // Actual Matrix changes must still advance the channel generation.
      afterStartAt:
        matrixConfigChanged && patchResult.noop !== true
          ? (accountStartAtBeforePatch ?? patchStartedAt - 1)
          : undefined,
      accountId: params.accountId,
      deadline: preparationDeadline,
      gateway: input.gateway,
    });
    groupsBeforeE2eeIsolation = undefined;
    // Scenario actors must prime after each config/reload boundary. Reusing an
    // observer across channel restarts can retain an in-flight timeline cursor
    // and consume the next scenario's first preview before its predicate exists.
    resetObserverState();

    const waitGatewayAccountReady: MatrixQaScenarioContext["waitGatewayAccountReady"] = (
      accountId,
      opts,
    ) =>
      waitForMatrixAccountReady({
        afterStartAt: opts?.afterStartAt,
        accountId,
        deadline: Date.now() + (opts?.timeoutMs ?? input.timeoutMs),
        gateway: input.gateway,
      });
    const scenarioContext: MatrixQaScenarioContext = {
      baseUrl: params.harness.baseUrl,
      canary,
      driverAccessToken: params.provisioning.driver.accessToken,
      driverDeviceId: params.provisioning.driver.deviceId,
      driverPassword: params.provisioning.driver.password,
      driverUserId: params.provisioning.driver.userId,
      faultProxyObserver: params.harness.recording,
      faultProxyTargetBaseUrl: params.harness.upstreamBaseUrl,
      installFaultRule: (rule) => params.harness.recording.installFaultRule(rule),
      observedEvents: params.observedEvents,
      observerAccessToken: params.provisioning.observer.accessToken,
      observerDeviceId: params.provisioning.observer.deviceId,
      observerPassword: params.provisioning.observer.password,
      observerUserId: params.provisioning.observer.userId,
      gatewayRuntimeEnv: input.gateway.runtimeEnv,
      gatewayStateDir: input.gateway.runtimeEnv.OPENCLAW_STATE_DIR,
      gatewayWorkspaceDir: input.gateway.workspaceDir,
      gatewayCall: async (
        method: string,
        callParams?: Record<string, unknown>,
        opts?: { expectFinal?: boolean; timeoutMs?: number },
      ) => await input.gateway.call(method, callParams ?? {}, opts),
      outputDir: input.outputDir,
      registrationToken: params.harness.registrationToken,
      restartGateway: async () => {
        const restart = input.gateway.restartAfterStateMutation;
        if (!restart) {
          throw new Error("Matrix restart scenario requires Gateway restart support");
        }
        await restart(async () => undefined);
        await waitGatewayAccountReady(params.accountId);
      },
      restartGatewayAfterStateMutation: async (
        mutateState: (context: { stateDir: string }) => Promise<void>,
        opts?: { timeoutMs?: number; waitAccountId?: string },
      ) => {
        const restart = input.gateway.restartAfterStateMutation;
        if (!restart) {
          throw new Error("Matrix persisted-state scenario requires Gateway restart support");
        }
        const waitAccountId = opts?.waitAccountId ?? params.accountId;
        const beforeRestartAt = (
          await readLiveQaChannelAccounts(input.gateway, "matrix").catch(() => [])
        ).find((account) => account.accountId === waitAccountId)?.lastStartAt;
        const restartStartedAt = Date.now();
        await restart(async ({ stateDir }) => await mutateState({ stateDir }));
        await waitGatewayAccountReady(waitAccountId, {
          afterStartAt: beforeRestartAt ?? restartStartedAt,
          timeoutMs: opts?.timeoutMs,
        });
      },
      restartGatewayWithQueuedMessage: async (queueMessage: () => Promise<void>) => {
        const restart = input.gateway.restartAfterStateMutation;
        if (!restart) {
          throw new Error("Matrix catchup scenario requires Gateway restart support");
        }
        await restart(async () => await queueMessage());
        await waitGatewayAccountReady(params.accountId);
      },
      isolateE2eeRoom: async (roomId, driverUserId) => {
        input.signal?.throwIfAborted();
        const configPath = input.gateway.runtimeEnv.OPENCLAW_CONFIG_PATH;
        if (!configPath) {
          throw new Error("Matrix E2EE scenario requires the Gateway config path");
        }
        // This is a policy-only change; reserve process restarts for the flow under test.
        const afterStartAt =
          (await scenarioContext.readGatewayAccountStartAt(params.accountId)) ?? Date.now() - 1;
        input.signal?.throwIfAborted();
        groupsBeforeE2eeIsolation ??= getAccount(gatewayConfig)?.groups ?? {};
        await patchMatrixQaGatewayMatrixAccount({
          accountId: params.accountId,
          accountPatch: {
            groupAllowFrom: [driverUserId],
            groupPolicy: "allowlist",
            groups: { [roomId]: { enabled: true, requireMention: true } },
          },
          configPath,
        });
        await waitGatewayAccountReady(params.accountId, { afterStartAt });
        input.signal?.throwIfAborted();
      },
      interruptTransport: async () => {
        params.onTransportInterruptionStateChange?.(true);
        try {
          await params.harness.restartService();
          await waitGatewayAccountReady(params.accountId, {
            timeoutMs: Math.max(input.timeoutMs, 90_000),
          });
        } finally {
          params.onTransportInterruptionStateChange?.(false);
        }
      },
      roomId: params.provisioning.roomId,
      sutAccountId: params.accountId,
      sutAccessToken: params.provisioning.sut.accessToken,
      sutDeviceId: params.provisioning.sut.deviceId,
      sutPassword: params.provisioning.sut.password,
      syncStreams,
      sutUserId: params.provisioning.sut.userId,
      timeoutMs: input.timeoutMs,
      topology: params.provisioning.topology,
      readGatewayAccountStartAt: async (accountId: string) =>
        (await readLiveQaChannelAccounts(input.gateway, "matrix")).find(
          (account) => account.accountId === accountId,
        )?.lastStartAt ?? undefined,
      waitGatewayAccountReady,
    };
    if (input.config.matrixRequireCanary === true && !canary) {
      canary = await runMatrixQaCanary({
        ...scenarioContext,
        // The scenario timeout can intentionally be a short no-reply window.
        // A live model round trip needs its own bounded preparation budget.
        timeoutMs: Math.max(input.timeoutMs, MATRIX_QA_PREPARATION_TIMEOUT_MS),
      });
    }
    scenarioContext.canary = canary;
    return { scenarioContext };
  };

  return { prepareFlow };
}
