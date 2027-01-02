import {
  isSessionWorkStartInvalidatedError,
  resolveSessionWorkStartError,
  SessionWorkStartChangedError,
  SessionWorkStartInvalidatedError,
} from "../config/sessions/lifecycle.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { createSessionDiffBaselineCaptureClaim } from "../config/sessions/session-diff-baseline-capture.js";
import type { InternalSessionEntry, SessionDiffBaseline } from "../config/sessions/types.js";
import { formatSessionWorkStartChange } from "../config/sessions/work-start-error.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { logVerbose } from "../globals.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveGlobalMap } from "../shared/global-singleton.js";
import { getOrCreatePromise } from "../shared/lazy-promise.js";
import { resolveSessionGitWorkspace } from "./session-git-workspace.js";

const captureInFlight = resolveGlobalMap<string, Promise<InternalSessionEntry>>(
  Symbol.for("openclaw.sessionDiffBaselineCaptureInFlight"),
  async (captures) => {
    await Promise.allSettled(captures.values());
    captures.clear();
  },
);

function invalidateWorkspaceRead(error: unknown): never {
  if (isSessionWorkStartInvalidatedError(error)) {
    throw error;
  }
  throw new SessionWorkStartInvalidatedError(
    "Could not verify the session worktree before capturing changes. Retry.",
    { cause: error },
  );
}

export function supportsLocalSessionDiffBaseline(entry: InternalSessionEntry) {
  return !entry.execNode || Boolean(entry.worktree?.id);
}

export function shouldCaptureSessionDiffBaseline(
  entry: InternalSessionEntry,
  isNewSession: boolean,
) {
  if (
    !supportsLocalSessionDiffBaseline(entry) ||
    entry.sessionDiffBaseline?.sessionId === entry.sessionId
  ) {
    return false;
  }
  const capture = entry.sessionDiffBaselineCapture;
  return capture ? capture.status === "pending" : isNewSession && entry.createdVia === "operator";
}

export async function ensureSessionDiffBaseline(params: {
  cfg: OpenClawConfig;
  agentId: string;
  cwd: string;
  entry: InternalSessionEntry;
  isNewSession: boolean;
  sessionKey: string;
  storePath: string;
}): Promise<InternalSessionEntry> {
  const { entry, sessionKey, storePath, agentId } = params;
  const captureKey = JSON.stringify([storePath, agentId, sessionKey, entry.sessionId]);
  const pending = captureInFlight.get(captureKey);
  if (pending) {
    return pending;
  }
  if (!shouldCaptureSessionDiffBaseline(entry, params.isNewSession)) {
    return entry;
  }
  const capture = entry.sessionDiffBaselineCapture;

  return await getOrCreatePromise(
    captureInFlight,
    captureKey,
    async () => {
      const workspace = resolveSessionGitWorkspace(params);
      const managed = workspace?.readManaged
        ? await workspace.readManaged(() => {}).catch(invalidateWorkspaceRead)
        : undefined;
      const assertCurrent = () => {
        try {
          managed?.assertCurrent();
        } catch (error) {
          invalidateWorkspaceRead(error);
        }
      };
      let baseline: SessionDiffBaseline | undefined;
      try {
        if (workspace) {
          const { captureSessionDiffBaseline } = await import("./session-diff.js");
          assertCurrent();
          baseline = await captureSessionDiffBaseline({
            cwd: workspace.cwd,
            workspaceRoot: managed?.workspaceRoot ?? workspace.workspaceRoot,
            baseCommit: managed?.baseCommit,
            sessionId: entry.sessionId,
          });
        }
      } catch (error) {
        if (isSessionWorkStartInvalidatedError(error)) {
          throw error;
        }
        logVerbose(
          `session diff baseline capture failed; continuing without attribution filtering: ${formatErrorMessage(error)}`,
        );
      }

      assertCurrent();
      const persisted = await patchSessionEntryCore(
        { agentId, sessionKey, storePath },
        (current) => {
          if (
            current.sessionId !== entry.sessionId ||
            current.sessionDiffBaseline?.sessionId === entry.sessionId ||
            current.sessionDiffBaselineCapture?.status === "unavailable"
          ) {
            return null;
          }
          if (
            managed &&
            (current.worktree?.id !== entry.worktree?.id ||
              current.worktree?.branch !== entry.worktree?.branch ||
              current.worktree?.repoRoot !== entry.worktree?.repoRoot)
          ) {
            throw new SessionWorkStartInvalidatedError("Session worktree owner changed");
          }
          return baseline
            ? { sessionDiffBaseline: baseline, sessionDiffBaselineCapture: undefined }
            : {
                sessionDiffBaselineCapture: {
                  ...(capture ?? createSessionDiffBaselineCaptureClaim()),
                  status: "unavailable" as const,
                },
              };
        },
        {
          preserveActivity: true,
          skipMaintenance: true,
          workerGuard: { assertCurrent: managed?.assertCurrent },
        },
      ).catch((error: unknown) => {
        if (isSessionWorkStartInvalidatedError(error)) {
          throw error;
        }
        logVerbose(
          `session diff baseline settlement failed for ${sessionKey}: ${formatErrorMessage(error)}`,
        );
        throw new SessionWorkStartInvalidatedError(
          `Session "${sessionKey}" could not persist its diff baseline before starting work. Retry.`,
        );
      });
      if (!persisted || persisted.sessionId !== entry.sessionId) {
        throw new SessionWorkStartChangedError(
          resolveSessionWorkStartError(sessionKey, persisted, {
            expectedSessionId: entry.sessionId,
          }) ?? formatSessionWorkStartChange(sessionKey, "session replaced or removed"),
        );
      }
      return persisted;
    },
    { evictOnSettled: true },
  );
}
