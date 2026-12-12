import { createServer } from "node:net";
import path from "node:path";
import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import {
  createModelProviderRouteOverrideResolver,
  resolveMergedModelProviderConfig,
} from "../config/model-provider-config.js";
import { selectSessionTranscriptActiveEntries } from "../config/sessions/transcript-tree.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { monotonicNow } from "../shared/monotonic-time.js";
import { runExec } from "./process-runtime.js";
import { loadQaRuntimeModule as loadQaRunnerRuntimeModule } from "./qa-runner-runtime.js";
import { fetchWithSsrFGuard } from "./ssrf-runtime.js";
import { normalizeStringEntries } from "./string-coerce-runtime.js";

/** Select the history owner's active transcript branch while retaining physical row order. */
export function selectQaActiveSessionTranscriptEvents(events: readonly unknown[]) {
  return selectSessionTranscriptActiveEntries({
    entries: events.map((event, index) => ({ event, index })),
    recordOf: (row) => row.event,
    failClosedOnInvalidLeafControl: true,
  });
}

// QA compares the same prepared provider facts the Gateway uses for runtime selection.
export async function isQaOpenClawCodexRouteComparable(
  config: OpenClawConfig,
  provider: string,
  modelId: string,
) {
  // Transport overrides alone rule out native Codex. This also works before
  // provider plugins have been loaded in the QA command process.
  const { model, profile } = splitTrailingAuthProfile(modelId);
  const overrides = createModelProviderRouteOverrideResolver({ provider, authoredConfig: config });
  if (overrides(model) === "present") {
    return false;
  }
  const { resolveProviderModelAuthRoutes } =
    await import("../agents/provider-model-route-fence.js");
  const { resolveProviderModelRouteAuthRequirement } =
    await import("../agents/provider-model-route-auth.js");
  const configuredMode = profile
    ? config.auth?.profiles?.[profile]?.mode
    : resolveMergedModelProviderConfig(config, provider)?.auth;
  const { resolveModelRouteIntent } = await import("../agents/model-runtime-policy.js");
  // Each cell authors its own model runtime. Either eligible auth route can
  // satisfy that cell, including a subscription route selected by the Codex pin.
  return (["openclaw", "codex"] as const).every((runtimeId) => {
    const routeIntent = resolveModelRouteIntent({
      config,
      provider,
      modelId,
      runtimePolicy: { policy: { id: runtimeId }, source: "model" },
    });
    const pinnedAuthRequirement =
      routeIntent?.authRequirement ?? resolveProviderModelRouteAuthRequirement(configuredMode);
    const decision = resolveProviderModelAuthRoutes({
      config,
      provider,
      modelId: model,
      routeIntent,
      pinnedAuthRequirement,
      env: process.env,
      requestTransportOverrides: "none",
    });
    if (decision?.kind === "incompatible") {
      return false;
    }
    return (
      decision?.kind !== "routes" ||
      decision.routes.some(
        (route) =>
          (!pinnedAuthRequirement || route.authRequirement === pinnedAuthRequirement) &&
          (!route.runtimePolicy || route.runtimePolicy.compatibleIds.includes(runtimeId)),
      )
    );
  });
}

export { mergeAttemptToolMediaPayloads } from "../agents/embedded-agent-runner/run/tool-media-payloads.js";
export { wrapPromptDataBlock } from "../agents/sanitize-for-prompt.js";
export { stripInboundMetadata } from "../auto-reply/reply/strip-inbound-meta.js";
export { writeGatewayRestartIntentSync } from "../infra/restart-intent.js";
export { GATEWAY_RESTART_RESUME_TEXT } from "../gateway/session-restart-resume-prompt.js";
export {
  CHECKPOINT_INSTRUCTION_MARKER,
  CHECKPOINT_SECTIONS,
} from "../agents/sessions/compaction/checkpoint.js";
// Private QA config projection reuses the canonical policy schema and target registry.
export { SecretsConfigSchema } from "../config/zod-schema.core.js";
export { discoverConfigSecretTargets } from "../secrets/target-registry.js";
export {
  createLazyCliRuntimeLoader,
  createLiveTransportQaCliRegistration,
  runLiveTransportQaSuiteCommand,
} from "./qa-runner-runtime.js";
export type {
  LiveTransportQaCliRegistration,
  LiveTransportQaCliRegistrationOptions,
  LiveTransportQaCommandOptions,
  LiveTransportQaCredentialCliOptions,
  LiveTransportQaSuiteCommandOptions,
} from "./qa-runner-runtime.js";

/** Inspect hot transcript evidence without admitting a writer or restoring cold sessions. */
export async function visitQaSqliteTranscriptEvents(
  databasePath: string,
  visit: (eventJson: string) => void,
): Promise<void> {
  const [{ openNodeSqliteDatabase }, { tableExists, tableHasColumn }, queries, payload] =
    await Promise.all([
      import("../infra/node-sqlite.js"),
      import("../state/openclaw-state-db-schema-helpers.js"),
      import("../infra/kysely-sync.js"),
      import("../config/sessions/transcript-payload.js"),
    ]);
  const database = openNodeSqliteDatabase(databasePath, { readOnly: true });
  try {
    if (!tableExists(database, "transcript_events")) {
      return;
    }
    const db = queries.getNodeSqliteKysely<{
      transcript_events: { session_id: string; seq: number; event_json: string };
    }>(database);
    // QA release fixtures can belong to a published pre-compression schema.
    const eventJson = tableHasColumn(database, "transcript_events", "event_zstd")
      ? payload.transcriptEventJsonSql(database).as("event_json")
      : "event_json";
    for (const row of queries.iterateSqliteQuerySync(
      database,
      db.selectFrom("transcript_events").select(eventJson).orderBy("session_id").orderBy("seq"),
    )) {
      if (typeof row.event_json === "string") {
        visit(row.event_json);
      }
    }
  } finally {
    database.close();
  }
}

/** Release only this QA root's parent stores before its files are removed. */
export async function closeQaRuntimeStores(tempRoot: string): Promise<void> {
  const [auth, { closeOpenClawAgentDatabasesAsync }, state, { openClawStateDatabaseCache }, paths] =
    await Promise.all([
      import("../agents/auth-profiles/sqlite.js"),
      import("../state/openclaw-agent-db.js"),
      import("../state/openclaw-state-db.js"),
      import("../state/openclaw-state-db-cache.js"),
      import("../state/openclaw-state-db.paths.js"),
    ]);
  // Agent close releases leases through shared state. Keep that owner alive
  // until every scoped handle closes, or exit-time release can recreate the root.
  auth.closeAuthProfileReadPool({ kind: "root", rootPath: tempRoot });
  await closeOpenClawAgentDatabasesAsync(tempRoot);
  const statePath = paths.resolveOpenClawStateSqlitePath({
    OPENCLAW_STATE_DIR: path.join(tempRoot, "state"),
  });
  // Packaged auth can hand this tree to a different UID before Gateway startup.
  // Close only admitted parent state, never discover a child-private database.
  if (openClawStateDatabaseCache.getKnownOpenClawStateDatabaseIdentity(statePath)) {
    await state.closeOpenClawStateDatabaseByPathAsync(statePath);
  }
}

/** Read startup facts through the packaged state owners without preparing them. */
export async function snapshotQaStartupState(env: NodeJS.ProcessEnv) {
  const { collectQaStartupState } = await import("./qa-startup-state.js");
  return collectQaStartupState(env);
}

type QaRuntimeSurface = Pick<
  ReturnType<typeof loadQaRunnerRuntimeModule>,
  "defaultQaRuntimeModelForMode" | "createQaLiveLaneGateway"
> & {
  acquireQaCredentialLease: <TPayload>(options: {
    env?: NodeJS.ProcessEnv;
    kind: string;
    parsePayload: (payload: unknown) => TPayload;
    resolveEnvPayload: () => TPayload;
    source?: string;
  }) => Promise<{
    heartbeat(): Promise<void>;
    heartbeatIntervalMs: number;
    kind: string;
    payload: TPayload;
    release(): Promise<void>;
    source: "convex" | "env";
  }>;
  startQaCredentialLeaseHeartbeat: (lease: {
    heartbeat(): Promise<void>;
    heartbeatIntervalMs: number;
    kind: string;
    source: "convex" | "env";
  }) => {
    stop(): Promise<void>;
    throwIfFailed(): void;
  };
};

const loadQaLabRuntimeModule = loadQaRunnerRuntimeModule as unknown as () => QaRuntimeSurface;
export { loadQaLabRuntimeModule as loadQaRuntimeModule };

function isQaRuntimeAvailableStrict(): boolean {
  try {
    loadQaLabRuntimeModule();
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === "Unable to resolve bundled plugin public surface qa-lab/runtime-api.js" ||
        error.message.startsWith("Unable to open bundled plugin public surface "))
    ) {
      return false;
    }
    throw error;
  }
}

export { isQaRuntimeAvailableStrict as isQaRuntimeAvailable };

/** Docker command runner abstraction used by QA Docker helpers and tests. */
export type QaDockerRunCommand = (
  command: string,
  args: string[],
  cwd: string,
) => Promise<{ stdout: string; stderr: string }>;

/** Minimal fetch-like health probe used by QA Docker runtime helpers. */
export type QaDockerFetchResponse = {
  ok: boolean;
  body?: { cancel?: () => unknown } | null;
};
export type QaDockerFetchLike = (
  input: string,
  init?: Pick<RequestInit, "signal">,
) => Promise<QaDockerFetchResponse>;

const DEFAULT_QA_DOCKER_COMMAND_TIMEOUT_MS = 120_000;
const DEFAULT_QA_DOCKER_HEALTH_REQUEST_TIMEOUT_MS = 2_000;

function describeQaDockerError(error: unknown) {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  return JSON.stringify(error);
}

async function isQaDockerPortFree(port: number) {
  return await new Promise<boolean>((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolve(true));
    });
  });
}

async function findFreeQaDockerPort() {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("failed to find free port"));
        return;
      }
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(address.port);
      });
    });
  });
}

/** Return the preferred Docker host port unless it is unpinned and already occupied. */
export async function resolveQaDockerHostPort(preferredPort: number, pinned: boolean) {
  if (pinned || (await isQaDockerPortFree(preferredPort))) {
    return preferredPort;
  }
  return await findFreeQaDockerPort();
}

function trimQaDockerCommandOutput(output: string) {
  return output.trim().split("\n").slice(-120).join("\n");
}

function renderQaDockerCommandFailure(command: string, args: string[], error: unknown) {
  const failedProcess = error as Error & { stdout?: string; stderr?: string };
  const renderedStdout = trimQaDockerCommandOutput(failedProcess.stdout ?? "");
  const renderedStderr = trimQaDockerCommandOutput(failedProcess.stderr ?? "");
  return new Error(
    [
      `Command failed: ${[command, ...args].join(" ")}`,
      renderedStderr ? `stderr:\n${renderedStderr}` : "",
      renderedStdout ? `stdout:\n${renderedStdout}` : "",
    ]
      .filter(Boolean)
      .join("\n\n"),
    { cause: error },
  );
}

function firstDockerOutputLine(stdout: string) {
  return normalizeStringEntries(stdout.split("\n"))[0] ?? "";
}

function parseDockerComposePsRows(stdout: string) {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return [] as Array<{ Health?: string; State?: string }>;
  }

  try {
    const parsed = JSON.parse(trimmed) as
      | Array<{ Health?: string; State?: string }>
      | { Health?: string; State?: string };
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return normalizeStringEntries(trimmed.split("\n")).map(
      (line) => JSON.parse(line) as { Health?: string; State?: string },
    );
  }
}

async function isQaDockerHealthy(
  url: string,
  fetchImpl: QaDockerFetchLike,
  timeoutMs = DEFAULT_QA_DOCKER_HEALTH_REQUEST_TIMEOUT_MS,
) {
  let response: QaDockerFetchResponse | undefined;
  try {
    response = await fetchImpl(url, {
      signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    await releaseQaDockerFetchResponse(response);
  }
}

async function releaseQaDockerFetchResponse(response: QaDockerFetchResponse | undefined) {
  try {
    await response?.body?.cancel?.();
  } catch {}
}

/** Create Docker command, health-check, and compose helpers for QA harnesses. */
export function createQaDockerRuntime(params: {
  auditContext: string;
  commandTimeoutMs?: number | null;
}) {
  const commandTimeoutMs =
    params.commandTimeoutMs === undefined
      ? DEFAULT_QA_DOCKER_COMMAND_TIMEOUT_MS
      : params.commandTimeoutMs;

  const fetchHealthUrl: QaDockerFetchLike = async (url, init) => {
    const { response, release } = await fetchWithSsrFGuard({
      url,
      signal: init?.signal ?? undefined,
      timeoutMs: DEFAULT_QA_DOCKER_HEALTH_REQUEST_TIMEOUT_MS,
      policy: { allowPrivateNetwork: true },
      auditContext: params.auditContext,
    });
    try {
      return { ok: response.ok };
    } finally {
      await releaseQaDockerFetchResponse(response);
      await release();
    }
  };

  const execCommand: QaDockerRunCommand = async (command, args, cwd) => {
    try {
      return await runExec(command, args, {
        cwd,
        maxBuffer: 10 * 1024 * 1024,
        ...(commandTimeoutMs === null ? {} : { timeoutMs: commandTimeoutMs }),
      });
    } catch (error) {
      throw renderQaDockerCommandFailure(command, args, error);
    }
  };

  const waitForHealth = async (
    url: string,
    deps: {
      label?: string;
      composeFile?: string;
      fetchImpl: QaDockerFetchLike;
      sleepImpl: (ms: number) => Promise<unknown>;
      timeoutMs?: number;
      pollMs?: number;
    },
  ) => {
    const timeoutMs = deps.timeoutMs ?? 360_000;
    const pollMs = deps.pollMs ?? 1_000;
    const startMs = monotonicNow();
    const deadline = startMs + timeoutMs;
    let lastError: unknown = null;

    while (monotonicNow() < deadline) {
      const remainingMs = deadline - monotonicNow();
      if (remainingMs <= 0) {
        break;
      }
      let response: QaDockerFetchResponse | undefined;
      // Rounding the timer delay must not lose the final probe's deadline ownership.
      const isFinalProbe = remainingMs <= DEFAULT_QA_DOCKER_HEALTH_REQUEST_TIMEOUT_MS;
      const requestTimeoutMs = resolveTimerTimeoutMs(
        Math.min(DEFAULT_QA_DOCKER_HEALTH_REQUEST_TIMEOUT_MS, remainingMs),
        DEFAULT_QA_DOCKER_HEALTH_REQUEST_TIMEOUT_MS,
      );
      const requestSignal = AbortSignal.timeout(requestTimeoutMs);
      try {
        response = await deps.fetchImpl(url, {
          signal: requestSignal,
        });
        if (response.ok) {
          return;
        }
        lastError = new Error(`Health check returned non-OK for ${url}`);
      } catch (error) {
        lastError = error;
        if (requestSignal.aborted && isFinalProbe) {
          break;
        }
      } finally {
        await releaseQaDockerFetchResponse(response);
      }
      const remainingSleepMs = deadline - monotonicNow();
      if (remainingSleepMs > 0) {
        await deps.sleepImpl(Math.min(pollMs, remainingSleepMs));
      }
    }

    const elapsedSec = Math.round((monotonicNow() - startMs) / 1000);
    const service = deps.label ?? url;
    const lines = [
      `${service} did not become healthy within ${elapsedSec}s (limit ${Math.round(timeoutMs / 1000)}s).`,
      lastError ? `Last error: ${describeQaDockerError(lastError)}` : "",
      `Hint: check container logs with \`docker compose -f ${deps.composeFile ?? "<compose-file>"} logs\` and verify the port is not already in use.`,
    ];
    throw new Error(lines.filter(Boolean).join("\n"));
  };

  const waitForDockerServiceHealth = async (
    service: string,
    composeFile: string,
    repoRoot: string,
    runCommand: QaDockerRunCommand,
    sleepImpl: (ms: number) => Promise<unknown>,
    timeoutMs = 360_000,
    pollMs = 1_000,
  ) => {
    const startMs = monotonicNow();
    const deadline = startMs + timeoutMs;
    let lastStatus = "unknown";

    while (monotonicNow() < deadline) {
      try {
        const { stdout } = await runCommand(
          "docker",
          ["compose", "-f", composeFile, "ps", "--format", "json", service],
          repoRoot,
        );
        const row = parseDockerComposePsRows(stdout)[0];
        lastStatus = row?.Health?.trim() || row?.State?.trim() || "unknown";
        if (lastStatus === "healthy" || lastStatus === "running") {
          return;
        }
      } catch (error) {
        lastStatus = describeQaDockerError(error);
      }
      await sleepImpl(pollMs);
    }

    const elapsedSec = Math.round((monotonicNow() - startMs) / 1000);
    throw new Error(
      [
        `${service} did not become healthy within ${elapsedSec}s (limit ${Math.round(timeoutMs / 1000)}s).`,
        `Last status: ${lastStatus}`,
        `Hint: check container logs with \`docker compose -f ${composeFile} logs ${service}\`.`,
      ].join("\n"),
    );
  };

  const resolveComposeServiceUrl = async (
    service: string,
    port: number,
    composeFile: string,
    repoRoot: string,
    runCommand: QaDockerRunCommand,
    fetchImpl?: QaDockerFetchLike,
  ) => {
    const { stdout: containerStdout } = await runCommand(
      "docker",
      ["compose", "-f", composeFile, "ps", "-q", service],
      repoRoot,
    );
    const containerId = firstDockerOutputLine(containerStdout);
    if (!containerId) {
      return null;
    }
    const { stdout: ipStdout } = await runCommand(
      "docker",
      [
        "inspect",
        "--format",
        "{{range .NetworkSettings.Networks}}{{println .IPAddress}}{{end}}",
        containerId,
      ],
      repoRoot,
    );
    const ip = firstDockerOutputLine(ipStdout);
    if (!ip) {
      return null;
    }
    const baseUrl = `http://${ip}:${port}/`;
    if (!fetchImpl) {
      return baseUrl;
    }
    return (await isQaDockerHealthy(`${baseUrl}healthz`, fetchImpl)) ? baseUrl : null;
  };

  return {
    execCommand,
    fetchHealthUrl,
    resolveComposeServiceUrl,
    resolveHostPort: resolveQaDockerHostPort,
    waitForDockerServiceHealth,
    waitForHealth,
  };
}
