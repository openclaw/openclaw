import { isStringArray, readStringField } from "@openclaw/normalization-core/record-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import type {
  PreservedSessionWorktree,
  SessionRow,
  SessionsDeleteResult,
  SessionsPatchResult,
  WorktreePreservationReason,
} from "../../packages/gateway-protocol/src/index.js";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { resolveConfiguredAgentId } from "../agents/agent-scope-config.js";
import { formatCliCommand } from "../cli/command-format.js";
import { formatCliJsonFailure, rethrowExpectedCliError } from "../cli/failure-output.js";
import { callGatewayFromCliWithTransport } from "../cli/gateway-rpc.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import { formatErrorMessage } from "../infra/errors.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { SESSION_ARCHIVE_REQUEST_TIMEOUT_MS } from "../shared/session-archive-timeout.js";
import { createClackPrompter } from "../wizard/clack-prompter.js";

type SessionsLifecycleCliOptions = {
  keys: string[];
  agent?: string;
  dryRun?: boolean;
  yes?: boolean;
  timeout?: string;
  url?: string;
  token?: string;
  password?: string;
  json?: boolean;
};

type SessionsLifecycleOperation = "archive" | "restore" | "delete";

type SessionsLifecycleStatus =
  | "archived"
  | "already_archived"
  | "restored"
  | "already_active"
  | "deleted"
  | "archive_recovered"
  | "would_archive"
  | "would_restore"
  | "would_delete"
  | "not_found"
  | "failed";

type SessionsLifecycleResult = {
  key: string;
  ok: boolean;
  status: SessionsLifecycleStatus;
  error?: string;
  archived?: string[];
  worktreePreserved?: PreservedSessionWorktree;
};

type SessionsListRow = Pick<SessionRow, "key" | "sessionId" | "agentId" | "archived" | "isMain">;

type SessionsDescribeResult = {
  session: SessionsListRow | null;
};

type SessionsLifecycleRpcOptions = Parameters<typeof callGatewayFromCliWithTransport>[1];

async function resolveLifecycleAgentId(rawAgent: string | undefined): Promise<string | undefined> {
  const requested = rawAgent?.trim();
  if (rawAgent !== undefined && !requested) {
    throw new Error("--agent must not be blank");
  }
  return requested
    ? resolveConfiguredAgentId(await captureRuntimeConfigAsyncReader()(), requested)
    : undefined;
}

function listHint(agent?: string): string {
  const agentFlag = agent ? ` --agent ${agent}` : "";
  return formatCliCommand(`openclaw sessions list${agentFlag} --json`);
}

function notFoundResult(key: string, agent?: string): SessionsLifecycleResult {
  return {
    key,
    ok: false,
    status: "not_found",
    error: `Session not found. Run ${listHint(agent)} to choose a valid key.`,
  };
}

const WORKTREE_PRESERVATION_REASON_COPY = {
  "owner-mismatch": "registered to another owner",
  busy: "still in use by a live run or another cleanup",
  "foreign-lock": "Git reports a lock owned outside OpenClaw",
  "snapshot-failed": "OpenClaw could not create a safety snapshot",
  "cleanup-failed": "cleanup did not finish normally",
} as const satisfies Record<WorktreePreservationReason, string>;

async function listRequestedSessions(
  keys: readonly string[],
  agent: string | undefined,
  rpcOptions: SessionsLifecycleRpcOptions,
) {
  const targets: Array<{ index: number; session: SessionsListRow }> = [];
  const missing: number[] = [];
  const results = keys.map((key): SessionsLifecycleResult | undefined =>
    notFoundResult(key, agent),
  );
  for (const [index, key] of keys.entries()) {
    if (!key) {
      continue;
    }
    try {
      const response = (await callGatewayFromCliWithTransport(
        "sessions.describe",
        rpcOptions,
        { key, ...(agent ? { agentId: agent } : {}) },
        { defaultTimeoutMs: 30_000 },
      )) as SessionsDescribeResult;
      if (!response || !("session" in response)) {
        throw new Error("Gateway returned an invalid sessions.describe response.");
      }
      if (response.session) {
        targets.push({ index, session: response.session });
        results[index] = undefined;
      } else {
        missing.push(index);
      }
    } catch (error) {
      rethrowExpectedCliError(error);
      results[index] = { key, ok: false, status: "failed", error: formatErrorMessage(error) };
    }
  }

  return { targets, missing, results };
}

function outputLifecycleResults(
  operation: SessionsLifecycleOperation,
  dryRun: boolean,
  results: SessionsLifecycleResult[],
  runtime: RuntimeEnv,
  json: boolean,
  deletedSessions?: ReadonlyMap<SessionsLifecycleResult, SessionsListRow>,
): void {
  const ok = results.every((result) => result.ok);
  if (json) {
    writeRuntimeJson(
      runtime,
      ok
        ? { ok, operation, dryRun, results }
        : {
            ...formatCliJsonFailure(
              `Session ${operation} did not complete for every requested key.`,
            ),
            operation,
            dryRun,
            results,
          },
    );
  } else {
    for (const result of results) {
      const key = sanitizeTerminalText(result.key);
      switch (result.status) {
        case "archived":
          runtime.log(`Archived session ${key}.`);
          break;
        case "already_archived":
          runtime.log(`Session ${key} is already archived.`);
          break;
        case "archive_recovered":
          runtime.log(`Recovered pending transcript archives for session ${key}.`);
          for (const archived of result.archived ?? []) {
            runtime.log(`Archived transcript: ${sanitizeTerminalText(archived)}`);
          }
          break;
        case "restored":
          runtime.log(`Restored session ${key}.`);
          break;
        case "already_active":
          runtime.log(`Session ${key} is already active.`);
          break;
        case "deleted": {
          runtime.log(`Deleted session ${key}.`);
          const archivedTranscripts = result.archived ?? [];
          for (const archived of archivedTranscripts) {
            runtime.log(`Archived transcript: ${sanitizeTerminalText(archived)}`);
          }
          if (archivedTranscripts.length > 0) {
            const agentId = deletedSessions?.get(result)?.agentId;
            runtime.log("Archived transcripts can remain eligible for memory search.");
            runtime.log(
              agentId
                ? `To remove indexed memories for this session, run openclaw memory forget --agent ${quoteCliArg(sanitizeTerminalText(agentId))} --session ${quoteCliArg(key)} on the Gateway host or container using its state and configuration.`
                : "Run openclaw memory forget on the Gateway host or container using its state and configuration; select the owning agent with --agent and this session with --session.",
            );
          }
          if (result.worktreePreserved) {
            const preserved = result.worktreePreserved;
            runtime.error(
              `Worktree ${sanitizeTerminalText(preserved.branch)} at ${sanitizeTerminalText(preserved.path)} needs attention: ${WORKTREE_PRESERVATION_REASON_COPY[preserved.reason]}. Inspect it with ${formatCliCommand("openclaw worktrees list")}.`,
            );
          }
          break;
        }
        case "would_archive":
          runtime.log(`[dry-run] archive session ${key}`);
          break;
        case "would_restore":
          runtime.log(`[dry-run] restore session ${key}`);
          break;
        case "would_delete":
          runtime.log(`[dry-run] delete session ${key} and its live transcript state`);
          break;
        case "not_found":
        case "failed":
          runtime.error(
            `${operation} ${key}: ${sanitizeTerminalText(result.error ?? "Unknown failure.")}`,
          );
          break;
      }
    }
  }
  if (!ok) {
    runtime.exit(1);
  }
}

export async function sessionsLifecycleCommand(
  operation: SessionsLifecycleOperation,
  opts: SessionsLifecycleCliOptions,
  runtime: RuntimeEnv,
): Promise<void> {
  const keys = uniqueStrings(opts.keys.map((key) => key.trim()));
  const rpcOptions: SessionsLifecycleRpcOptions = {
    url: opts.url,
    token: opts.token,
    password: opts.password,
    timeout: opts.timeout,
    json: opts.json,
  };
  let requested: Awaited<ReturnType<typeof listRequestedSessions>>;
  let agent: string | undefined;
  try {
    // The not-found hint points at `sessions list --agent <id>`, which rejects an unconfigured id
    // locally. Validating here keeps that suggestion runnable instead of handing back a dead end.
    agent = await resolveLifecycleAgentId(opts.agent);
    requested = await listRequestedSessions(keys, agent, rpcOptions);
  } catch (error) {
    rethrowExpectedCliError(error);
    const message = formatErrorMessage(error);
    outputLifecycleResults(
      operation,
      Boolean(opts.dryRun),
      keys.map((key) => ({ key, ok: false, status: "failed", error: message })),
      runtime,
      Boolean(opts.json),
    );
    return;
  }

  const { targets, results } = requested;
  const deletedSessions = new Map<SessionsLifecycleResult, SessionsListRow>();
  const validTargets = targets.filter(({ index, session }) => {
    const needsIdentity =
      operation === "restore"
        ? session.archived === true
        : !opts.dryRun && !(operation === "archive" && session.archived === true);
    if (!needsIdentity || session.sessionId) {
      return true;
    }
    results[index] = {
      key: session.key,
      ok: false,
      status: "failed",
      error: "Session has no durable identity; lifecycle mutation was not attempted.",
    };
    return false;
  });

  if (operation === "delete" && !opts.dryRun && !opts.yes && validTargets.length > 0) {
    if (opts.json || !process.stdin.isTTY) {
      const error = "Deletion requires confirmation. Pass --yes to delete non-interactively.";
      for (const { index, session } of validTargets) {
        results[index] = { key: session.key, ok: false, status: "failed", error };
      }
      outputLifecycleResults(
        operation,
        false,
        results.filter((result) => result !== undefined),
        runtime,
        Boolean(opts.json),
      );
      return;
    }
    const confirmed = await createClackPrompter().confirm({
      message: `Delete ${validTargets.length} session${validTargets.length === 1 ? "" : "s"} and remove live transcript state?`,
      initialValue: false,
    });
    if (!confirmed) {
      runtime.log("Cancelled.");
      return;
    }
  }

  const mutationTarget = (index: number, sessionId: string | null | undefined) => ({
    key: keys[index]!,
    ...(agent ? { agentId: agent } : {}),
    expectedSessionId: sessionId,
  });
  if (operation === "delete" && !opts.dryRun && (opts.yes || (!opts.json && process.stdin.isTTY))) {
    // Ordinary deletions can drain the store's pending exports. Resolve explicit retries first.
    for (const index of requested.missing) {
      const key = keys[index]!;
      try {
        const response = await callGatewayFromCliWithTransport(
          "sessions.delete",
          rpcOptions,
          mutationTarget(index, null),
          { defaultTimeoutMs: SESSION_ARCHIVE_REQUEST_TIMEOUT_MS },
        );
        const archived = response?.archived ?? [];
        if (response?.ok !== true || response.deleted !== false || !isStringArray(archived)) {
          throw new Error("Gateway did not confirm an archive-only recovery.");
        }
        if (archived.length) {
          results[index] = {
            key: readStringField(response, "key") ?? key,
            ok: true,
            status: "archive_recovered",
            archived,
          };
        }
      } catch (error) {
        results[index] = { key, ok: false, status: "failed", error: formatErrorMessage(error) };
      }
    }
  }

  for (const { index, session } of validTargets) {
    if (operation === "archive" && session.archived === true) {
      results[index] = { key: session.key, ok: true, status: "already_archived" };
      continue;
    }
    if (operation === "restore" && session.archived !== true) {
      results[index] = { key: session.key, ok: true, status: "already_active" };
      continue;
    }
    try {
      if (opts.dryRun) {
        // Global classification does not encode selected-agent deletion eligibility.
        if (operation !== "restore" && session.isMain === true && session.key !== "global") {
          throw new Error(
            operation === "archive"
              ? "Cannot archive an agent's main session."
              : `Cannot delete the main session (${session.key}).`,
          );
        }
        results[index] = {
          key: session.key,
          ok: true,
          status: `would_${operation}`,
        };
        continue;
      }
      const rawResponse = await callGatewayFromCliWithTransport(
        operation === "delete" ? "sessions.delete" : "sessions.patch",
        rpcOptions,
        {
          ...mutationTarget(index, session.sessionId),
          ...(operation !== "delete"
            ? { archived: operation === "archive" }
            : {
                deleteTranscript: true,
                ...(session.archived === true ? { archivedOnly: true } : {}),
              }),
        },
        { defaultTimeoutMs: SESSION_ARCHIVE_REQUEST_TIMEOUT_MS },
      );
      if (operation !== "delete") {
        const response = rawResponse as SessionsPatchResult;
        const status = operation === "archive" ? "archived" : "restored";
        if (
          !response?.ok ||
          !response.entry ||
          (response.entry.archivedAt !== undefined) !== (operation === "archive")
        ) {
          throw new Error(`Gateway did not confirm that the session was ${status}.`);
        }
        results[index] = { key: response.key ?? session.key, ok: true, status };
      } else {
        const response = rawResponse as SessionsDeleteResult;
        if (!response.deleted) {
          results[index] = notFoundResult(session.key, agent);
          continue;
        }
        const result: SessionsLifecycleResult = {
          key: response.key ?? session.key,
          ok: true,
          status: "deleted",
          archived: response.archived ?? [],
          ...(response.worktreePreserved ? { worktreePreserved: response.worktreePreserved } : {}),
        };
        results[index] = result;
        // Distinct listed aliases can return the same canonical key after deletion.
        deletedSessions.set(result, session);
      }
    } catch (error) {
      results[index] = {
        key: session.key,
        ok: false,
        status: "failed",
        error: formatErrorMessage(error),
      };
    }
  }

  outputLifecycleResults(
    operation,
    Boolean(opts.dryRun),
    results.filter((result) => result !== undefined),
    runtime,
    Boolean(opts.json),
    deletedSessions,
  );
}
