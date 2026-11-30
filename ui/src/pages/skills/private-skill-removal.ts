import type { SkillLibraryEntry } from "../../../../packages/gateway-protocol/src/index.ts";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { GatewayConnectionScope } from "../../lib/gateway-connection-lifecycle.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { observeState } from "../../lib/reactive/observe-state.ts";
import { showToast } from "../../lib/toast.ts";

/** Undo cancels before the write. Never recreate a removed skill from the editor's copy. */
export function createPrivateSkillRemovals(
  isCurrent: (connection: GatewayConnectionScope) => boolean,
  refresh: (connection: GatewayConnectionScope, removedId?: string) => Promise<void>,
) {
  const pending = observeState<{
    entries: Array<{ skillId: string; connection: GatewayConnectionScope }>;
  }>({ entries: [] });
  let windowEnd = new AbortController();
  return {
    retire() {
      windowEnd.abort();
      windowEnd = new AbortController();
    },
    visible(entries: SkillLibraryEntry[]) {
      const hidden = pending.read().entries;
      return hidden.length
        ? entries.filter(
            (row) =>
              !hidden.some((item) => item.skillId === row.skillId && isCurrent(item.connection)),
          )
        : entries;
    },
    holdIfPrivate(
      entry: SkillLibraryEntry,
      profileId: string | null | undefined,
      connection: GatewayConnectionScope | null,
    ) {
      if (!connection || !profileId || entry.ownerProfileId !== profileId || entry.shared) {
        return false;
      }
      const held = { skillId: entry.skillId, connection };
      pending.state.entries = [...pending.state.entries, held];
      const toast = new AbortController();
      const finish = async (commit: boolean) => {
        if (toast.signal.aborted) {
          return;
        }
        toast.abort();
        try {
          if (commit && isCurrent(connection)) {
            await connection.client.request("skills.library.mutate", {
              skillId: entry.skillId,
              expectedRevision: entry.revision,
              action: "remove",
              privateOnly: true,
            });
            await refresh(connection, entry.skillId);
          }
        } catch (error) {
          if (isCurrent(connection)) {
            showToast({ severity: "error", message: formatUiError(error) });
            await refresh(connection);
          }
        } finally {
          pending.state.entries = pending.state.entries.filter((item) => item !== held);
        }
      };
      const commit = () => void finish(true);
      listen(window, "pagehide", commit, { signal: toast.signal });
      listen(windowEnd.signal, "abort", commit, { signal: toast.signal });
      showToast({
        message: t("skillLibrary.removingPrivate", { slug: entry.slug }),
        severity: "info",
        actionLabel: t("common.undo"),
        signal: toast.signal,
        onAction: () => void finish(false),
        onDismiss: (reason) => {
          if (reason !== "action") {
            commit();
          }
        },
      });
      return true;
    },
  };
}
