import { carryLinkExtraction } from "./markdown-links.js";
import type { Envelope, LoadedRecord } from "./model.js";

export const MAX_MERGE_HOPS = 8;
export const IDENTITY_KEY = /^[a-z][a-z0-9_-]*:\S+$/i;
const normalize = (value: string) =>
  value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();

export function mergeProblem(
  record: LoadedRecord,
  byId: Map<string, LoadedRecord[]>,
): string | undefined {
  const m = record.metadata;
  if (m.lifecycle !== "merged") {
    return m.merged_into ? "merged_into is only valid on a merged page." : undefined;
  }
  if (record.kind !== "page") {
    return "Only pages can be merged.";
  }
  if (!m.merged_into) {
    return "A merged page needs merged_into.";
  }
  let current = record;
  for (let hops = 0; hops < MAX_MERGE_HOPS; hops++) {
    const candidates = byId.get(current.metadata.merged_into!);
    if (!candidates || candidates.length !== 1) {
      return "Merge target is missing or ambiguous: " + current.metadata.merged_into;
    }
    const target = candidates[0]!;
    if (target.id === record.id) {
      return "Merge chain forms a cycle.";
    }
    if (target.kind !== "page" || target.type !== record.type) {
      return "Merge target must be a page of the same type: " + target.id;
    }
    if (target.metadata.lifecycle !== "merged") {
      return undefined;
    }
    current = target;
  }
  return `Merge chain exceeds ${MAX_MERGE_HOPS} hops.`;
}

const redirectCache = new WeakMap<readonly LoadedRecord[], Map<string, string>>();
export function mergeRedirects(records: readonly LoadedRecord[]): Map<string, string> {
  const cached = redirectCache.get(records);
  if (cached) {
    return cached;
  }
  const byId = new Map<string, LoadedRecord | null>();
  for (const r of records) {
    byId.set(r.id, byId.has(r.id) ? null : r);
  }
  const redirects = new Map<string, string>();
  for (const r of records) {
    if (!r.valid || r.lifecycle !== "merged" || byId.get(r.id) !== r) {
      continue;
    }
    let target = byId.get(r.metadata.merged_into!);
    for (let hops = 1; target && target.lifecycle === "merged" && hops < MAX_MERGE_HOPS; hops++) {
      target = byId.get(target.metadata.merged_into!);
    }
    if (target && target.lifecycle !== "merged") {
      redirects.set(r.id, target.id);
    }
  }
  redirectCache.set(records, redirects);
  return redirects;
}

export function referenceIds(m: Envelope): string[] {
  return [
    ...(m.dependencies ?? []),
    ...(m.entities ?? []),
    ...[m.from, m.to, m.owner].filter((id): id is string => Boolean(id)),
  ];
}

export function effectiveRecord(
  record: LoadedRecord,
  redirects: Map<string, string>,
): LoadedRecord {
  if (!redirects.size) {
    return record;
  }
  const redirected: Record<string, string> = {},
    metadata: Envelope = { ...record.metadata };
  const resolve = (id: string) => {
    const target = redirects.get(id);
    if (target) {
      redirected[id] = target;
    }
    return target ?? id;
  };
  for (const key of ["owner", "from", "to", "source_page"] as const) {
    if (metadata[key]) {
      metadata[key] = resolve(metadata[key]!);
    }
  }
  for (const key of ["entities", "dependencies"] as const) {
    if (metadata[key]) {
      metadata[key] = [...new Set(metadata[key]!.map(resolve))];
    }
  }
  if (!Object.keys(redirected).length) {
    return record;
  }
  const projection = { ...record, metadata, redirected };
  carryLinkExtraction(record, projection);
  return projection;
}

export function linkTargets(records: readonly LoadedRecord[], current: LoadedRecord[]) {
  const redirects = mergeRedirects(records);
  return {
    candidates: [...current, ...records.filter((r) => redirects.has(r.id))],
    canonical: (id: string) => redirects.get(id) ?? id,
  };
}

function occurredDay(r: LoadedRecord): string {
  const occurred = r.metadata.occurred_at ?? r.metadata.fields?.occurred_at;
  return typeof occurred === "string" ? occurred.slice(0, 10) : "";
}

export type MergeCandidate = {
  type: string;
  key: string;
  strength: "identity-key" | "title";
  pages: { id: string; title: string }[];
};
export function changeAliases(
  page: LoadedRecord,
  change: { add?: string[]; remove?: string[] },
  records: LoadedRecord[],
): string[] | undefined {
  if (page.kind !== "page") {
    throw new Error("Alias changes require a page.");
  }
  const removed = new Set((change.remove ?? []).map(normalize));
  const added = (change.add ?? []).map((alias) => alias.trim());
  if (added.some((alias) => !alias || removed.has(normalize(alias)))) {
    throw new Error(
      "Aliases to add must be non-empty and not also removed. No publication accepted.",
    );
  }
  const before = page.metadata.aliases ?? [];
  const aliases = before.filter((alias) => !removed.has(normalize(alias)));
  for (const alias of added) {
    if (
      normalize(alias) !== normalize(page.title) &&
      !aliases.some((kept) => normalize(kept) === normalize(alias))
    ) {
      aliases.push(alias);
    }
  }
  if (aliases.length === before.length && aliases.every((alias, i) => alias === before[i])) {
    return undefined;
  }
  if (aliases.length > 100) {
    throw new Error("A page can have at most 100 aliases. No publication accepted.");
  }
  for (const alias of aliases.filter(
    (a) => IDENTITY_KEY.test(normalize(a)) && !before.some((b) => normalize(b) === normalize(a)),
  )) {
    const holder = records.find(
      (r) =>
        r.id !== page.id &&
        r.kind === "page" &&
        r.lifecycle === "active" &&
        r.type === page.type &&
        (r.metadata.aliases ?? []).some((b) => normalize(b) === normalize(alias)),
    );
    if (holder) {
      throw new Error(
        `${holder.title} (${holder.id}) already has alias ${alias}. If both pages are one entity, use knowledge_merge. No publication accepted.`,
      );
    }
  }
  return aliases;
}

export function mergeCandidates(current: LoadedRecord[], limit = 100): MergeCandidate[] {
  const groups = new Map<string, MergeCandidate>();
  const add = (r: LoadedRecord, strength: MergeCandidate["strength"], key: string, day = "") => {
    const group = `${r.type}\0${strength}\0${normalize(key)}\0${day}`;
    const entry = groups.get(group) ?? { type: r.type, key, strength, pages: [] };
    if (!entry.pages.some((p) => p.id === r.id)) {
      entry.pages.push({ id: r.id, title: r.title });
    }
    groups.set(group, entry);
  };
  for (const r of current) {
    if (r.kind !== "page" || r.lifecycle !== "active") {
      continue;
    }
    for (const alias of r.metadata.aliases ?? []) {
      if (IDENTITY_KEY.test(alias.trim())) {
        add(r, "identity-key", alias.trim());
      }
    }
    add(r, "title", r.title, occurredDay(r));
  }
  const found = [...groups.values()].filter((g) => g.pages.length > 1);
  const strong = new Set(
    found
      .filter((g) => g.strength === "identity-key")
      .map((g) =>
        g.pages
          .map((p) => p.id)
          .toSorted()
          .join("\0"),
      ),
  );
  return found
    .filter(
      (g) =>
        g.strength === "identity-key" ||
        !strong.has(
          g.pages
            .map((p) => p.id)
            .toSorted()
            .join("\0"),
        ),
    )
    .toSorted(
      (a, b) =>
        (a.strength === b.strength ? 0 : a.strength === "identity-key" ? -1 : 1) ||
        a.key.localeCompare(b.key),
    )
    .slice(0, limit);
}
