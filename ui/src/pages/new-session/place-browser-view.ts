import type {
  FsDirEntry,
  FsListDirResult,
} from "../../../../packages/gateway-protocol/src/index.js";
import { foldSearchCase } from "../../../../src/shared/search-case.js";
import { isAbsolutePath, sameAbsolutePath } from "./path.ts";

export function splitBrowserDraft(draft: string): { directory: string; prefix: string } | null {
  if (!isAbsolutePath(draft)) {
    return null;
  }
  const rootLength = /^[A-Za-z]:[\\/]/u.test(draft) ? 3 : 1;
  const trailingSeparator = draft.search(/[\\/]+$/u);
  const separator =
    trailingSeparator >= 0
      ? trailingSeparator
      : Math.max(draft.lastIndexOf("/"), draft.lastIndexOf("\\"));
  return {
    directory: draft.slice(0, Math.max(rootLength, separator)),
    prefix: trailingSeparator >= 0 ? "" : draft.slice(separator + 1),
  };
}

function filterBrowserEntries(entries: readonly FsDirEntry[], prefix: string): FsDirEntry[] {
  if (!prefix) {
    return [...entries];
  }
  const query = foldSearchCase(prefix).normalize("NFC");
  const spelled: FsDirEntry[] = [];
  const exact: FsDirEntry[] = [];
  const starts: FsDirEntry[] = [];
  const contains: FsDirEntry[] = [];
  for (const entry of entries) {
    if (entry.hidden && !prefix.startsWith(".")) {
      continue;
    }
    const name = foldSearchCase(entry.name).normalize("NFC");
    if (entry.name === prefix) {
      spelled.push(entry);
    } else if (name === query) {
      exact.push(entry);
    } else if (name.startsWith(query)) {
      starts.push(entry);
    } else if (name.includes(query)) {
      contains.push(entry);
    }
  }
  return [...spelled, ...exact, ...starts, ...contains];
}

export function matchesListedDirectory(input: string, listed: string, requested?: string): boolean {
  if (listed.startsWith("\\\\") || listed.startsWith("//")) {
    return sameAbsolutePath(input.replaceAll("\\", "/"), listed);
  }
  if (input === requested && /^[\\/](?![\\/])/u.test(input) && /^[a-z]:[\\/]/iu.test(listed)) {
    return sameAbsolutePath(listed.slice(0, 2) + input, listed);
  }
  return sameAbsolutePath(input, listed);
}

export function resolvePlaceBrowserView(params: {
  listing: FsListDirResult | null;
  requestedDirectory?: string;
  draft: string;
  loading: boolean;
}): { entries: FsDirEntry[]; empty: "none" | "no-subfolders" | "no-matches" } {
  const { listing, draft, loading } = params;
  const split = splitBrowserDraft(draft);
  if (
    (listing && matchesListedDirectory(draft, listing.path, params.requestedDirectory)) ||
    !split
  ) {
    const entries = listing?.entries ?? [];
    return {
      entries,
      empty: listing && entries.length === 0 && !loading ? "no-subfolders" : "none",
    };
  }
  if (listing && matchesListedDirectory(split.directory, listing.path, params.requestedDirectory)) {
    const entries = filterBrowserEntries(listing.entries, split.prefix);
    return {
      entries,
      empty:
        entries.length === 0 && !loading ? (split.prefix ? "no-matches" : "no-subfolders") : "none",
    };
  }
  return { entries: [], empty: loading || !listing ? "none" : "no-matches" };
}
