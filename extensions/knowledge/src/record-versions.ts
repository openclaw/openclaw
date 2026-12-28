import { t } from "./i18n/index.js";
import type { Page } from "./page-context.js";
import {
  button,
  chip,
  date,
  el,
  type Detail,
  type History,
  type RecordDetail,
} from "./page-dom.js";

export function claimVersions(
  ui: Page,
  r: RecordDetail,
  n: number,
  versions: HTMLElement,
  history?: History,
) {
  const { feature, live, failure, open } = ui;
  return (async () => {
    type Version = NonNullable<Detail["record"]>;
    const found = new Map<string, Version>(),
      queue = [r.id];
    while (queue.length && found.size < 10) {
      const nextId = queue.shift()!;
      if (found.has(nextId)) {
        continue;
      }
      const version =
        nextId === r.id
          ? r
          : (
              await feature.invoke("record_detail", {
                id: nextId,
                metadataView: "compact",
                maxChars: 4000,
              })
            ).record;
      if (!live(n)) {
        return;
      }
      if (!version) {
        continue;
      }
      found.set(nextId, version);
      for (const linked of [version.metadata?.supersedes, version.metadata?.superseded_by]) {
        if (linked && !found.has(linked)) {
          queue.push(linked);
        }
      }
      let page = nextId === r.id ? history : undefined;
      for (let offset: number | null = 0; offset !== null;) {
        page ??= await feature.invoke("history", { id: nextId, offset, limit: 50 });
        if (!live(n)) {
          return;
        }
        for (const receipt of page.mutations) {
          if (
            receipt.state === "published" &&
            receipt.operation === "correct" &&
            receipt.replacementId === nextId &&
            receipt.targetId &&
            !found.has(receipt.targetId) &&
            !queue.includes(receipt.targetId)
          ) {
            queue.push(receipt.targetId);
          }
        }
        offset = found.size + queue.length < 10 ? page.nextOffset : null;
        page = undefined;
      }
    }
    const chain: Version[] = [],
      visited = new Set<string>();
    const ordered = [...found.values()].toSorted(
      (a, b) => (a.recordedAt ?? "").localeCompare(b.recordedAt ?? "") || a.id.localeCompare(b.id),
    );
    const visit = (version: Version) => {
      if (visited.has(version.id)) {
        return;
      }
      visited.add(version.id);
      for (const earlier of ordered) {
        if (earlier.metadata?.superseded_by === version.id) {
          visit(earlier);
        }
      }
      chain.push(version);
    };
    for (const version of ordered) {
      visit(version);
    }
    versions.hidden = found.size < 2;
    const numbered = !chain[0]?.metadata?.supersedes;
    for (const [index, version] of [...chain.entries()].toReversed()) {
      const item = el("div", undefined, "knowledge-version"),
        number = el("code", numbered ? `v${index + 1}` : "·");
      number.title = t("knowledge.versions.revision", { revision: String(version.revision) });
      item.append(
        number,
        button(version.body || version.title, () => open(version.id), "knowledge-quiet"),
        el(
          "small",
          t(
            `knowledge.versions.${version.lifecycle === "active" ? "current" : version.lifecycle === "withdrawn" ? "withdrawn" : "replaced"}`,
            {
              date: version.metadata?.lifecycle_change?.at
                ? date(version.metadata.lifecycle_change.at)
                : version.recordedAt
                  ? date(version.recordedAt)
                  : t("knowledge.versions.timeUnknown"),
            },
          ),
        ),
      );
      if (version.id === r.id) {
        item.classList.add("knowledge-version-viewing");
        item.append(chip(t("knowledge.versions.viewing")));
      }
      versions.append(item);
    }
    if (queue.length) {
      versions.append(el("p", t("knowledge.versions.limit")));
    }
  })().catch((error: unknown) => {
    if (live(n)) {
      versions.hidden = false;
      versions.append(failure(error));
    }
  });
}
