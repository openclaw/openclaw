import type { ConversationListItem } from "@openclaw/gateway-protocol";
import type { ConfigUiHints } from "../api/types.ts";
import { hintForPath } from "./config-form.shared.ts";

export type ConfigDirectoryEntryKind = "user" | "group";

export type ConfigDirectoryEntry = {
  id: string;
  kind: ConfigDirectoryEntryKind;
  label?: string;
};

export type ConfigDirectoryLookup = {
  search: (kind: ConfigDirectoryEntryKind, query: string) => Promise<ConfigDirectoryEntry[]>;
};

export const DIRECTORY_SEARCH_DEBOUNCE_MS = 250;
export const DIRECTORY_SEARCH_LIMIT = 15;

/** Numeric segments collapse onto their collection, so array items inherit the array's hint. */
export function directoryPickerKind(
  path: Array<string | number>,
  hints: ConfigUiHints,
): ConfigDirectoryEntryKind | undefined {
  return hintForPath(
    path.filter((segment): segment is string => typeof segment === "string"),
    hints,
  )?.directoryPicker;
}

const TARGET_KIND_PREFIX = /^(?:user|channel|group):/;

export function conversationDirectoryEntry(item: ConversationListItem): ConfigDirectoryEntry {
  const id = item.target.replace(TARGET_KIND_PREFIX, "").trim();
  const label = item.label?.trim();
  return {
    id,
    kind: item.kind === "direct" ? "user" : "group",
    ...(label && label !== id ? { label } : {}),
  };
}

export function formatDirectoryEntry(entry: ConfigDirectoryEntry): string {
  return entry.label ? `${entry.label} — ${entry.id}` : entry.id;
}

export type DirectorySearchState = {
  query: string;
  status: "idle" | "loading" | "ready" | "error";
  options: ConfigDirectoryEntry[];
};

/** Debounced directory search; stale completions never replace a newer query's state. */
export function createDirectorySearch(params: {
  directory: ConfigDirectoryLookup;
  kind: ConfigDirectoryEntryKind;
  onState: (state: DirectorySearchState) => void;
  debounceMs?: number;
}) {
  const debounceMs = params.debounceMs ?? DIRECTORY_SEARCH_DEBOUNCE_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let requestId = 0;
  const cancelPending = () => {
    requestId += 1;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const run = (query: string) => {
    const request = ++requestId;
    params.onState({ query, status: "loading", options: [] });
    params.directory.search(params.kind, query).then(
      (entries) => {
        if (request === requestId) {
          params.onState({
            query,
            status: "ready",
            options: entries.filter((entry) => entry.kind === params.kind && entry.id),
          });
        }
      },
      () => {
        if (request === requestId) {
          params.onState({ query, status: "error", options: [] });
        }
      },
    );
  };
  return {
    query(text: string) {
      cancelPending();
      const trimmed = text.trim();
      if (!trimmed) {
        params.onState({ query: "", status: "idle", options: [] });
        return;
      }
      timer = setTimeout(() => {
        timer = undefined;
        run(trimmed);
      }, debounceMs);
    },
    stop() {
      cancelPending();
      params.onState({ query: "", status: "idle", options: [] });
    },
  };
}
