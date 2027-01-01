import { err, ok, type Result } from "@openclaw/normalization-core/result";
import type { UsageOverviewOptions } from "../../../../src/shared/usage-types.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { requestSessionUsage, type SessionUsageQuery } from "../../lib/sessions/usage.ts";

type UsageSnapshotResult = Result<
  Awaited<ReturnType<typeof requestSessionUsage>>,
  { cause: unknown }
>;

export async function requestUsageSnapshot(
  client: GatewayBrowserClient,
  query: SessionUsageQuery,
  signal?: AbortSignal,
  creatorModel?: UsageOverviewOptions["creatorModel"],
): Promise<UsageSnapshotResult> {
  try {
    return ok(
      await requestSessionUsage(client, query, { projection: "overview", signal, creatorModel }),
    );
  } catch (cause) {
    if (signal?.aborted) {
      throw cause;
    }
    return err({ cause });
  }
}
