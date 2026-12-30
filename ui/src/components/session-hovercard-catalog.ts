import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { SessionCatalog } from "../../../packages/gateway-protocol/src/index.ts";
import { normalizeCatalogTimestamp } from "../../../packages/gateway-protocol/src/public-session-catalog.ts";
import { pathDisplayName } from "../lib/path-display.ts";
import { parseCatalogSessionKey } from "../lib/sessions/catalog-key.ts";
import type { SidebarSessionHovercardRow } from "./app-sidebar-session-types.ts";

export function findCatalogSessionHovercardRow(params: {
  catalogs: readonly SessionCatalog[];
  sessionKey: string;
  liveRow?: SidebarSessionHovercardRow;
}): SidebarSessionHovercardRow | undefined {
  const catalogKey = parseCatalogSessionKey(params.sessionKey);
  for (const catalog of params.catalogs) {
    for (const host of catalog.hosts) {
      for (const session of host.sessions) {
        const matchesCatalogKey =
          catalogKey?.catalogId === catalog.id &&
          catalogKey.hostId === host.hostId &&
          catalogKey.threadId === session.threadId;
        if (session.sessionKey !== params.sessionKey && !matchesCatalogKey) {
          continue;
        }
        const cwd = normalizeOptionalString(session.cwd);
        const branch = normalizeOptionalString(session.gitBranch);
        return {
          ...params.liveRow,
          hasActiveRun: params.liveRow?.hasActiveRun === true,
          hasAutomation: params.liveRow?.hasAutomation === true,
          label: params.liveRow?.label ?? (session.name || session.threadId),
          color: params.liveRow ? params.liveRow.color : session.color,
          createdActor: params.liveRow?.createdActor ?? session.createdActor,
          createdAt: params.liveRow?.createdAt ?? normalizeCatalogTimestamp(session.createdAt),
          updatedAt: params.liveRow?.updatedAt ?? normalizeCatalogTimestamp(session.updatedAt),
          workContext: cwd
            ? branch || session.pullRequest
              ? {
                  kind: "project",
                  name: pathDisplayName(cwd),
                  path: cwd,
                  ...(branch ? { branch } : {}),
                }
              : { kind: "workspace", name: pathDisplayName(cwd), path: cwd }
            : params.liveRow?.workContext,
        };
      }
    }
  }
  return params.liveRow;
}
