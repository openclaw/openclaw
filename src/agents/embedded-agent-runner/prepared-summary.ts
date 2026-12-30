import { runWithoutOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context-store.js";
import { formatErrorMessage } from "../../infra/errors.js";
import type { ServedRoute } from "../prompt-cache-keep-warm-candidates.js";
import { type BilledReply, recordBilledReplies } from "../sessions/agent-session-compaction.js";
import type { SessionManager } from "../sessions/session-manager.js";
import { isBilledUsage } from "../usage.js";
import { log } from "./logger.js";

type TakeSummaryParams = Parameters<
  typeof import("../prompt-cache-keep-warm.js").takeCompactionSummary
>[0];

export async function takePreparedSummary(
  params: Omit<TakeSummaryParams, "write">,
  write:
    | false
    | {
        authProfileId: string | undefined;
        previous?: ServedRoute;
        openForUsage: () => Promise<SessionManager>;
      },
) {
  const billed: BilledReply[] = [];
  try {
    const { takeCompactionSummary } = await import("../prompt-cache-keep-warm.js");
    return await runWithoutOwnedSessionTranscriptWrites(() =>
      takeCompactionSummary({
        ...params,
        ...(write
          ? {
              write: {
                authProfileId: write.authProfileId,
                previous: write.previous,
                onUsage: (usage) => {
                  if (isBilledUsage(usage)) {
                    billed.push({ usage, ...params.route, timestamp: Date.now() });
                  }
                },
              },
            }
          : {}),
      }),
    );
  } catch (error) {
    params.signal.throwIfAborted();
    log.warn(`[compaction] no prepared summary: ${formatErrorMessage(error)}`);
    return undefined;
  } finally {
    if (write && billed.length > 0) {
      try {
        await runWithoutOwnedSessionTranscriptWrites(async () =>
          recordBilledReplies(await write.openForUsage(), billed),
        );
      } catch (error) {
        log.warn(`[compaction] summary usage was not recorded: ${formatErrorMessage(error)}`);
      }
    }
  }
}
