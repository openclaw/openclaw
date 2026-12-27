import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { CodexThreadListParams } from "./app-server/protocol.js";
import type { CodexCatalogIndexRow } from "./session-catalog-index-row.js";
import type { CodexCatalogState } from "./session-catalog-index-state.js";
import type { CodexCatalogListRequest } from "./session-catalog-list-request.js";

type CodexCatalogIndexRead = (
  params: CodexThreadListParams,
  remainingRows: number,
  request?: CodexCatalogListRequest,
) => Promise<{
  rows: CodexCatalogIndexRow[];
  excludedThreadIds?: string[];
  nextCursor?: string;
  backwardsCursor?: string;
}>;

export type CodexCatalogIndexOptions = {
  config?: OpenClawConfig;
  homeId: string;
  localSessionsRoot?: string;
  state?: CodexCatalogState;
  readNative: CodexCatalogIndexRead;
  runNativeWalk?: <T>(run: () => Promise<T>) => Promise<T>;
  requestTimeoutMs?: number;
  assertCurrent: () => void;
  runBackground?: (run: () => Promise<void>) => Promise<void>;
};
