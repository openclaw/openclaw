// Session checkout diff for operator clients, filtered against the exact
// working-tree state captured when the logical session started.
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import {
  ErrorCodes,
  errorShape,
  validateSessionsDiffParams,
  type SessionsDiffParams,
  type SessionsDiffResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { raceWithTimeout } from "../../../packages/retry/src/index.js";
import { getRuntimeConfig } from "../../config/io.js";
import { getRuntimeConfigSnapshotMetadata } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { startDiffReadTiming, type DiffReadTiming } from "../../infra/diff-read-timing.js";
import { runWithGatewayDetachedWorkContinuation } from "../../process/gateway-work-admission.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { loadCheckoutDiff } from "../../sessions/session-diff.js";
import { getOrCreateWeakOwnerMap } from "../../shared/weak-owner-map.js";
import { SessionFileWorkspaceChangedError } from "../session-mutation-authorization-error.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { hasSessionReadAccessChanged } from "../session-sharing-policy.js";
import { retainGatewaySessionEntryReadOnly } from "../session-utils-read-lifetime.js";
import { startSlowRequestDiagnostics } from "../slow-request-diagnostics.js";
import {
  sessionFileWorkspaceMatches,
  assertSessionFileReadPolicy,
  type SessionFileReadPolicyTarget,
} from "./session-file-read-authority.js";
import { withSessionFileRoot } from "./session-files-root.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import { loadRepositoryArtifactDiff } from "./session-repository-artifacts.js";
import { resolveRepositoryWorkspaceAccess } from "./session-repository-workspace-access.js";
import { retainSessionScopedRead } from "./session-scoped-read.js";
import type { GatewayRequestContext, GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

type DiffMetadata = Awaited<ReturnType<typeof retainGatewaySessionEntryReadOnly>>;
type DiffMetadataFlight = {
  read?: DiffMetadata;
  readers: Set<PromiseWithResolvers<DiffMetadata>>;
  handoff?: ReturnType<typeof setTimeout>;
};
const metadataFlights = new WeakMap<OpenClawConfig, Map<string, DiffMetadataFlight>>();

/** Only metadata preparation is shared; every poll keeps its own disclosure authority. */
function prepareDiffMetadata(params: SessionsDiffParams, cfg: OpenClawConfig) {
  const prepare = () =>
    retainGatewaySessionEntryReadOnly(
      params.sessionKey,
      params.agentId,
      (previous, current) =>
        !hasSessionReadAccessChanged(previous, current) &&
        sessionFileWorkspaceMatches(previous, current) &&
        isDeepStrictEqual(previous.sessionDiffBaseline, current.sessionDiffBaseline),
      cfg,
      { projection: ["sessionDiffBaseline", "skillsSnapshot"] },
    );
  // Memory actors belong to their caller's storage context.
  if (isIncognitoSessionKey(params.sessionKey)) {
    const pending = prepare();
    return {
      pending,
      release: () => {
        void pending.then(
          (read) => read.release(),
          () => {},
        );
      },
    };
  }
  const flights = getOrCreateWeakOwnerMap(metadataFlights, cfg);
  const key = JSON.stringify([
    getRuntimeConfigSnapshotMetadata()?.revision,
    params.agentId,
    params.sessionKey,
  ]);
  let flight = flights.get(key);
  if (!flight) {
    if (flights.size >= 1_000) {
      throw new Error("Session diff metadata is busy. Try again shortly.");
    }
    const pending = runWithGatewayDetachedWorkContinuation(
      prepare,
      "runtime:session-diff-metadata",
    );
    flight = { readers: new Set() };
    flights.set(key, flight);
    const selected = flight;
    void pending.then(
      (read) => {
        selected.read = read;
        if (selected.readers.size === 0) {
          // A completed background read must survive the client's 500 ms retry gap.
          selected.handoff = setTimeout(() => {
            flights.delete(key);
            selected.handoff = undefined;
            if (selected.readers.size === 0) {
              read.release();
            }
          }, 1_000);
          selected.handoff.unref();
        } else {
          flights.delete(key);
          for (const reader of selected.readers) {
            reader.resolve(read);
          }
        }
      },
      (error: unknown) => {
        flights.delete(key);
        for (const reader of selected.readers) {
          reader.reject(error);
        }
      },
    );
  }
  const selected = flight;
  const reader = Promise.withResolvers<DiffMetadata>();
  selected.readers.add(reader);
  if (selected.read) {
    reader.resolve(selected.read);
  }
  return {
    pending: reader.promise,
    release: () => {
      selected.readers.delete(reader);
      if (selected.readers.size === 0 && !selected.handoff) {
        selected.read?.release();
      }
    },
  };
}

export async function loadSessionDiff(
  params: SessionsDiffParams,
  context?: GatewayRequestContext,
  assertAuthorized: () => void = () => {},
  diffTiming?: DiffReadTiming,
  assertWorkspaceRead: (target: SessionFileReadPolicyTarget) => void = () => {},
  retained?: Awaited<ReturnType<typeof retainGatewaySessionEntryReadOnly>>,
): Promise<SessionsDiffResult> {
  const resolveStarted = diffTiming ? performance.now() : 0;
  let worktreeCount = 0;
  let returnedFileCount = 0;
  using timing =
    context &&
    startSlowRequestDiagnostics<"resolve" | "repository" | "managedBase" | "git" | "response">(
      context.logGateway,
      "slow session checkout diff",
      "sessions.diff",
      "resolve",
      () => ({ worktreeCount, returnedFileCount, scope: params.scope ?? "all" }),
    );
  const empty = (
    unavailableReason?: NonNullable<SessionsDiffResult["unavailableReason"]>,
  ): SessionsDiffResult => ({
    sessionKey: params.sessionKey,
    files: [],
    additions: 0,
    deletions: 0,
    ...(unavailableReason ? { unavailableReason } : {}),
  });
  return await withSessionFileRoot(
    {
      ...params,
      projection: ["sessionDiffBaseline"],
      getRuntimeConfig: context ? () => context.getRuntimeConfig() : getRuntimeConfig,
      retained,
    },
    context?.getRuntimeConfig() ?? getRuntimeConfig(),
    async (loaded, assertSourceCurrent) => {
      const { agentId, entry, storePath } = loaded;
      const assertCurrent = () => {
        assertSourceCurrent();
        assertAuthorized();
        if (agentId) {
          assertWorkspaceRead({
            ...loaded,
            agentId,
            unscopedHostRoot: loaded.fileWorkspace?.unscopedHostRoot,
          });
        }
      };
      assertCurrent();
      // Same session scoping as sessions.files.*: an unknown session must not fall
      // back to some agent workspace and surface another checkout's diff.
      if (!entry?.sessionId || !storePath || !agentId) {
        return empty("unknown_session");
      }
      const cwd = loaded.diffCwd;
      const hasLocalWorktreeBinding = Boolean(cwd && entry.worktree?.id);
      // The first turn captures the pre-session baseline before any workspace write.
      // A named commit does not use the baseline.
      const baselinePending =
        params.scope !== "commit" && entry.sessionDiffBaselineCapture?.status === "pending";
      if (baselinePending && !hasLocalWorktreeBinding) {
        return empty();
      }
      timing?.mark("repository");
      using repository = await resolveRepositoryWorkspaceAccess(
        { ...loaded, agentId },
        context,
        assertCurrent,
      );
      assertCurrent();
      if (repository) {
        if (repository.kind === "stored") {
          const result = await loadRepositoryArtifactDiff(repository, params);
          assertCurrent();
          return result;
        }
        if (!repository.repository.baseCommit) {
          throw new Error("The cloud repository is still preparing its base revision.");
        }
        const result = await repository.inspect("diff", {
          scope: params.scope ?? "all",
          commit: params.commit,
          summaryOnly: params.summaryOnly,
          baseCommit: repository.repository.baseCommit,
        });
        assertCurrent();
        // Remote paths are not Gateway-local checkout or native editor destinations.
        delete result.root;
        return result;
      }
      const checkoutPending = Boolean(entry.pendingWorktree || entry.pendingProjectGitUrl);
      if (!cwd) {
        return empty(checkoutPending ? undefined : loaded.root ? "not_git" : "unknown_session");
      }
      timing?.mark("managedBase");
      const managedBase = hasLocalWorktreeBinding
        ? await (
            await import("../worker-environments/local-workspace-review.js")
          ).readLocalWorkspaceReviewBase({
            agentId,
            sessionKey: loaded.canonicalKey,
            entry,
            cwd,
            assertCurrent,
          })
        : undefined;
      assertCurrent();
      // A pending baseline hides changes, not the managed checkout's Restore guidance.
      if (baselinePending) {
        return empty();
      }
      worktreeCount = 1;
      timing?.mark("git");
      if (diffTiming) {
        diffTiming.durations["checkout-resolve"] = performance.now() - resolveStarted;
      }
      const input = {
        cwd,
        sessionKey: params.sessionKey,
        baseCommit: managedBase?.baseCommit,
        summaryOnly: params.summaryOnly,
        refreshIndex: Boolean(entry.worktree && !entry.repositoryWorkspaceId),
        poll: params.poll,
      };
      let result: SessionsDiffResult;
      if (params.scope === "commit") {
        if (!params.commit) {
          throw new TypeError("commit scope requires a commit");
        }
        result = await loadCheckoutDiff(
          { ...input, commit: params.commit, scope: "commit" },
          diffTiming,
        );
      } else {
        result = await loadCheckoutDiff(
          {
            ...input,
            scope: params.scope ?? "all",
            baseline: entry.sessionDiffBaseline,
            sessionId: entry.sessionId,
          },
          diffTiming,
        );
      }
      assertCurrent();
      managedBase?.assertCurrent();
      returnedFileCount = result.files.length;
      timing?.mark("response");
      return result;
    },
  );
}

export const sessionsDiffHandlers: GatewayRequestHandlers = {
  "sessions.diff": async (options) => {
    const { params, respond, context } = options;
    using ownDiffTiming = options.diffTiming ? undefined : startDiffReadTiming("sessions.diff");
    const diffTiming = options.diffTiming ?? ownDiffTiming;
    const admissionStarted = diffTiming ? performance.now() : 0;
    using timing = startSlowRequestDiagnostics<"scopedRead" | "load" | "send">(
      context.logGateway,
      "slow session diff request",
      "sessions.diff.request",
      "scopedRead",
    );
    if (!assertValidParams(params, validateSessionsDiffParams, "sessions.diff", respond)) {
      return;
    }
    const scope = params.scope ?? "all";
    if ((scope === "commit") !== (params.commit !== undefined)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "invalid sessions.diff params: commit must be set if and only if scope is commit",
        ),
      );
      return;
    }
    const requestedAgent = resolveRequestedSessionAgentId(
      context.getRuntimeConfig(),
      params.sessionKey,
      params.agentId,
    );
    if (!requestedAgent.ok) {
      respond(false, undefined, requestedAgent.error);
      return;
    }
    const authority = readGatewayRequestMutationAuthority(options);
    authority.assertCurrent();
    const input = {
      ...params,
      ...(requestedAgent.agentId ? { agentId: requestedAgent.agentId } : {}),
    };
    const cfg = context.getRuntimeConfig();
    const metadata = prepareDiffMetadata(input, cfg);
    // Capture the requesting profile and routing before metadata yields, as for other scoped reads.
    const scopedRead = requestedAgent.agentId
      ? retainSessionScopedRead(options, params.sessionKey, requestedAgent.agentId, {
          requireMaterialized: true,
          projection: ["skillsSnapshot"],
          entryMatches: (previous, current) =>
            !hasSessionReadAccessChanged(previous, current) &&
            sessionFileWorkspaceMatches(previous, current),
          prepared: { cfg, pending: metadata.pending },
        })
      : undefined;
    let read: Awaited<typeof scopedRead>;
    try {
      const preparation = Promise.all([metadata.pending, scopedRead]);
      const ready = params.poll
        ? await raceWithTimeout(preparation, 2_000, () => undefined)
        : await preparation;
      authority.assertCurrent();
      if (!ready) {
        respond(true, {
          sessionKey: params.sessionKey,
          files: [],
          additions: 0,
          deletions: 0,
          computing: true,
        });
        return;
      }
      const [retained, scoped] = ready;
      read = scoped;
      timing?.mark("load");
      if (diffTiming) {
        diffTiming.durations.admission =
          (diffTiming.durations.admission ?? 0) + performance.now() - admissionStarted;
      }
      const result = await loadSessionDiff(
        input,
        context,
        () => read?.assertCurrent(),
        diffTiming,
        (target) =>
          assertSessionFileReadPolicy(options, {
            ...target,
            invitedSession: read?.isInvitedWorkspaceTarget(target),
          }),
        retained,
      );
      read?.assertCurrent();
      timing?.mark("send");
      const encodeStarted = diffTiming ? performance.now() : 0;
      respond(true, result);
      if (diffTiming) {
        diffTiming.durations.encode = performance.now() - encodeStarted;
      }
    } catch (error) {
      if (!(error instanceof SessionFileWorkspaceChangedError)) {
        throw error;
      }
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, `${error.message}. Retry the diff.`, {
          retryable: true,
        }),
      );
    } finally {
      read?.release();
      if (!read) {
        void scopedRead?.then(
          (scoped) => scoped?.release(),
          () => {},
        );
      }
      metadata.release();
    }
  },
};
