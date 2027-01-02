/// <reference lib="es2026.typedarrays" />
import type { FeatureClient, FeatureOutput } from "openclaw/plugin-sdk/feature-contract";
import type { FullOutputContract } from "./contract.js";
import { t } from "./i18n/index.js";
import { confidenceView } from "./knowledge-presentation.js";
import { icon } from "./ui-icons.js";

declare global {
  interface Window {
    showSaveFilePicker?: (options?: { suggestedName?: string }) => Promise<FileSystemFileHandle>;
  }
}

type Detail = FeatureOutput<FullOutputContract, "record_detail">;
type FileEvidence = NonNullable<Detail["evidence"]>[number];
function decodeBase64(data: string): Uint8Array<ArrayBuffer> {
  if (typeof Uint8Array.fromBase64 === "function") {
    return Uint8Array.fromBase64(data);
  }
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => {
  const n = document.createElement(tag);
  if (text) {
    n.textContent = text;
  }
  return n;
};

export function evidenceView(
  feature: FeatureClient<FullOutputContract>,
  result: Detail,
  alive: () => boolean,
  expansion = { count: 20 },
  correction?: HTMLButtonElement,
  lead?: HTMLButtonElement,
) {
  const root = el("section"),
    id = result.record!.id,
    hash = result.record!.hash;
  root.className = "knowledge-evidence-list";
  root.setAttribute("aria-label", t("knowledge.evidence.label"));
  if ((result.evidenceTotal ?? 0) > 1 || (result.evidenceSourceTotal ?? 0) > 1) {
    root.append(
      el(
        "p",
        t(
          result.evidenceSourceTotal === 1
            ? "knowledge.evidence.totalsOne"
            : "knowledge.evidence.totals",
          {
            citations: String(result.evidenceTotal),
            files: String(result.evidenceSourceTotal),
          },
        ),
      ),
    );
  }
  const sources = new Map<
    string,
    { node: HTMLDetailsElement; label: HTMLElement; count: number }
  >();
  const seen = new Set<string>();
  const append = (e: FileEvidence) => {
    const citationKey = JSON.stringify([
      e.path,
      e.sha256,
      e.start_line,
      e.end_line,
      e.quote,
      e.attribution,
    ]);
    if (seen.has(citationKey)) {
      return;
    }
    seen.add(citationKey);
    const sourceKey = `${e.path}:${e.sha256}`;
    let group = sources.get(sourceKey);
    if (!group) {
      const node = el("details"),
        label = el("summary");
      node.open = true;
      node.className = "knowledge-source-group";
      node.dataset.readingKey = `${id}:file:${sourceKey}`;
      node.append(label);
      root.append(node);
      group = { node, label, count: 0 };
      sources.set(sourceKey, group);
    }
    group.count++;
    group.label.textContent = `${e.filename ?? e.path.split("/").at(-1)} · ${group.count} ${group.count === 1 ? "citation" : "citations"}`;
    const article = el("article"),
      quote = el("figure"),
      metadata = el("figcaption"),
      actions = el("div");
    article.className = "knowledge-evidence-item";
    quote.className = "knowledge-evidence";
    metadata.className = "knowledge-evidence-meta";
    actions.className = "knowledge-evidence-actions";
    const caption = el("div");
    caption.className = "knowledge-excerpt-label";
    caption.append(
      el(
        "strong",
        t(
          result.record?.assertionOrigin === "agent_inference"
            ? "knowledge.evidence.premiseExcerpt"
            : "knowledge.evidence.excerpt",
        ),
      ),
      el(
        "code",
        [
          e.filename ?? e.path.split("/").at(-1),
          e.start_line
            ? t("knowledge.common.lines", {
                from: String(e.start_line),
                to: String(e.end_line ?? e.start_line),
              })
            : "",
          e.excerptTruncated ? t("knowledge.evidence.truncated") : "",
        ]
          .filter(Boolean)
          .join(" · "),
      ),
    );
    quote.append(caption);
    if (!e.verified) {
      quote.classList.add("knowledge-source-unavailable");
      quote.append(
        el("strong", t("knowledge.common.sourceFileUnavailable")),
        el("p", t("knowledge.evidence.unverified")),
      );
    } else if (e.excerpt) {
      quote.append(excerptQuote(e.excerpt));
      if (e.excerpt.split("\n").length > 6 || e.excerpt.length > 600) {
        const toggle = el("details"),
          summary = el("summary"),
          control = el("span");
        toggle.className = "knowledge-excerpt-toggle";
        control.className = "knowledge-disclosure-label";
        toggle.dataset.readingKey = `${id}:excerpt:${e.path}:${e.sha256}:${e.start_line ?? ""}:${e.end_line ?? ""}`;
        const closed = el("span", t("knowledge.evidence.showFull")),
          opened = el("span", t("knowledge.common.showLess"));
        closed.className = "knowledge-when-closed";
        opened.className = "knowledge-when-open";
        control.append(closed, opened, icon("chevronDown", 12));
        summary.append(control);
        toggle.append(summary);
        quote.dataset.clamped = "true";
        quote.append(toggle);
      }
    } else {
      quote.append(el("p", t("knowledge.evidence.noPreview")));
    }
    if (e.excerptTruncated) {
      quote.append(el("small", t("knowledge.evidence.retainedInFull")));
    }
    const attribution = e.attribution;
    metadata.append(
      el("span", attribution ?? t("knowledge.evidence.speakerUnknown")),
      confidenceView(result.record?.metadata?.attribution_confidence),
    );
    const details = el("details"),
      sourceName = el("summary", e.filename ?? e.path.split("/").at(-1)!);
    details.dataset.readingKey = `${id}:source:${e.path}:${e.sha256}:${e.start_line ?? ""}:${e.end_line ?? ""}`;
    details.className = "knowledge-source-reference";
    if (e.start_line !== undefined) {
      sourceName.append(
        document.createTextNode(
          ` · ${
            e.start_line === e.end_line
              ? t("knowledge.common.line", { line: String(e.start_line) })
              : t("knowledge.common.lines", {
                  from: String(e.start_line),
                  to: String(e.end_line ?? e.start_line),
                })
          }`,
        ),
      );
    }
    sourceName.title = t("knowledge.evidence.fileDetails");
    const technical = el("div");
    technical.className = "knowledge-source-technical";
    technical.append(el("code", `${e.path}\nSHA-256: ${e.sha256}`));
    if (e.mediaType || e.size !== undefined) {
      technical.append(
        el(
          "p",
          [
            e.mediaType,
            e.size !== undefined
              ? t("knowledge.evidence.bytes", { count: e.size.toLocaleString() })
              : "",
          ]
            .filter(Boolean)
            .join(" · "),
        ),
      );
    }
    if (result.record?.attribution && result.record.attribution !== attribution) {
      technical.append(
        el(
          "p",
          t("knowledge.evidence.assertionAttribution", { attribution: result.record.attribution }),
        ),
      );
    }
    details.append(sourceName, technical);
    metadata.append(details);
    const retained = el(
      "span",
      t(e.verified ? "knowledge.evidence.verified" : "knowledge.common.sourceFileUnavailable"),
    );
    retained.className = e.verified ? "knowledge-retained" : "knowledge-unverified";
    retained.prepend(icon(e.verified ? "badgeCheck" : "info", 12));
    metadata.append(retained);
    quote.append(metadata);
    const { download, status } = originalDownload(feature, id, e, alive);
    if (e.verified) {
      actions.append(download);
    }
    if (correction && !correction.parentElement) {
      actions.append(correction);
    }
    if (lead && !lead.parentElement) {
      actions.prepend(lead);
    }
    article.append(quote, actions, status);
    group.node.append(article);
  };
  result.evidence?.forEach(append);
  if (
    sources.size === 1 &&
    [...sources.values()][0]!.count === 1 &&
    result.nextEvidenceOffset == null
  ) {
    root.classList.add("knowledge-evidence-single");
  }
  let offset = result.nextEvidenceOffset;
  if (offset != null) {
    const more = el("button", t("knowledge.evidence.more"));
    const notice = el("div");
    notice.setAttribute("role", "status");
    notice.className = "knowledge-error";
    const explain = (key: string) => {
      notice.textContent = t(key);
      more.before(notice);
    };
    more.type = "button";
    root.append(more);
    const loadMore = async () => {
      more.disabled = true;
      notice.remove();
      expansion.count = Math.max(expansion.count, offset! + 20);
      try {
        const page = await feature.invoke("record_detail", {
          id,
          view: "summary",
          includeEvidence: true,
          evidenceOffset: offset!,
          evidenceLimit: 20,
        });
        if (!alive()) {
          return;
        }
        if (page.record?.hash !== hash) {
          explain("knowledge.evidence.recordChanged");
          more.remove();
          return;
        }
        page.evidence?.forEach(append);
        offset = page.nextEvidenceOffset;
        if (offset == null) {
          more.remove();
        } else {
          root.append(more);
          if (offset < expansion.count) {
            await loadMore();
          }
        }
      } catch {
        if (alive()) {
          explain("knowledge.evidence.moreFailed");
        }
      } finally {
        more.disabled = false;
      }
    };
    more.addEventListener("click", () => {
      void loadMore();
    });
    if (offset < expansion.count) {
      void loadMore();
    }
  }
  return root;
}

export function originalDownload(
  feature: FeatureClient<FullOutputContract>,
  id: string,
  e: FileEvidence,
  alive: () => boolean,
  compact = false,
) {
  const name = e.filename ?? e.path.split("/").at(-1)!;
  const download = el("button", compact ? undefined : t("knowledge.evidence.original")),
    status = el("p");
  download.type = "button";
  download.prepend(icon("download", compact ? 14 : 16));
  download.disabled = !e.verified;
  if (compact) {
    download.setAttribute("aria-label", t("knowledge.evidence.download", { name }));
    download.title = t("knowledge.evidence.download", { name });
  }
  status.className = "knowledge-download-status";
  status.setAttribute("role", "status");
  const downloadOriginal = async () => {
    download.disabled = true;
    let writer: FileSystemWritableFileStream | undefined;
    let failureKey = "knowledge.evidence.downloadFailed";
    try {
      const picker = window.showSaveFilePicker;
      if (picker) {
        writer = await (await picker.call(window, { suggestedName: name })).createWritable();
      }
      const DOWNLOAD_CONCURRENCY = 4;
      const chunks: Uint8Array<ArrayBuffer>[] = [];
      const fetchChunk = (chunkOffset: number) =>
        feature.invoke("attachment", {
          id,
          path: e.path,
          sha256: e.sha256,
          offset: chunkOffset,
        });
      const consume = async (
        page: Awaited<ReturnType<typeof fetchChunk>>,
        expectedOffset: number,
        expectedSize?: number,
      ): Promise<number> => {
        if (!alive()) {
          failureKey = "knowledge.evidence.downloadCanceled";
          throw new Error();
        }
        const bytes = decodeBase64(page.data);
        if (
          page.offset !== expectedOffset ||
          page.sha256 !== e.sha256 ||
          (expectedSize !== undefined && page.size !== expectedSize)
        ) {
          failureKey = "knowledge.evidence.downloadSourceChanged";
          throw new Error();
        }
        if (writer) {
          await writer.write(bytes);
        } else {
          chunks.push(bytes);
        }
        status.textContent = t("knowledge.evidence.progress", {
          done: (expectedOffset + bytes.length).toLocaleString(),
          total: page.size.toLocaleString(),
        });
        return bytes.length;
      };
      if (!alive()) {
        failureKey = "knowledge.evidence.downloadCanceled";
        throw new Error();
      }
      const first = await fetchChunk(0);
      const firstLength = await consume(first, 0);
      if (first.nextOffset !== null) {
        const chunkSize = first.nextOffset;
        if (chunkSize <= 0 || chunkSize !== firstLength || chunkSize >= first.size) {
          failureKey = "knowledge.evidence.downloadSourceChanged";
          throw new Error();
        }
        const pending = new Map<number, ReturnType<typeof fetchChunk>>();
        let nextDispatch = chunkSize;
        const fill = () => {
          while (alive() && pending.size < DOWNLOAD_CONCURRENCY && nextDispatch < first.size) {
            const target = nextDispatch;
            nextDispatch += chunkSize;
            const request = fetchChunk(target);
            void request.catch(() => {});
            pending.set(target, request);
          }
        };
        let expectedOffset = chunkSize;
        fill();
        while (expectedOffset < first.size) {
          if (!alive()) {
            failureKey = "knowledge.evidence.downloadCanceled";
            throw new Error();
          }
          const request = pending.get(expectedOffset) ?? fetchChunk(expectedOffset);
          const page = await request;
          pending.delete(expectedOffset);
          const length = await consume(page, expectedOffset, first.size);
          if (page.nextOffset === null) {
            if (expectedOffset + length !== first.size) {
              failureKey = "knowledge.evidence.downloadSourceChanged";
              throw new Error();
            }
            break;
          }
          if (page.nextOffset !== expectedOffset + length || page.nextOffset >= first.size) {
            failureKey = "knowledge.evidence.downloadSourceChanged";
            throw new Error();
          }
          if (length !== chunkSize) {
            pending.clear();
            nextDispatch = page.nextOffset;
          }
          expectedOffset = page.nextOffset;
          fill();
        }
      }
      if (writer) {
        await writer.close();
      } else {
        const url = URL.createObjectURL(new Blob(chunks, { type: "application/octet-stream" }));
        const link = el("a");
        link.href = url;
        link.download = name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      }
      status.textContent = writer
        ? t("knowledge.evidence.saved")
        : t("knowledge.evidence.downloadStarted");
    } catch (error) {
      await writer?.abort().catch(() => {});
      status.textContent = t(
        error instanceof DOMException && error.name === "AbortError"
          ? "knowledge.evidence.downloadCanceledByUser"
          : failureKey,
      );
    } finally {
      download.disabled = !e.verified;
    }
  };
  download.addEventListener("click", () => {
    void downloadOriginal();
  });
  return { download, status };
}

function excerptQuote(text: string) {
  const quote = el("blockquote"),
    lines = text.split("\n"),
    stamped = lines.some((line) => timestamp.test(line));
  for (const line of lines) {
    const row = el("span"),
      stamp = timestamp.exec(line);
    row.className = "knowledge-excerpt-line";
    if (stamp && !Number.isNaN(Date.parse(stamp[1]!))) {
      const at = el(
        "time",
        new Date(stamp[1]!).toLocaleTimeString(undefined, {
          hour: "numeric",
          minute: "2-digit",
          second: "2-digit",
        }),
      );
      at.className = "knowledge-excerpt-time";
      at.dateTime = stamp[1]!;
      at.title = stamp[0].trim();
      row.append(at);
      const label = speakerLabel.exec(line.slice(stamp[0].length));
      if (label) {
        const speaker = el("span", label[1]!.split(";")[0]!.trim());
        speaker.className = "knowledge-excerpt-speaker";
        speaker.title = label[0].trim();
        row.append(speaker, line.slice(stamp[0].length + label[0].length));
      } else {
        row.append(line.slice(stamp[0].length));
      }
    } else {
      row.append(line);
    }
    quote.append(row);
  }
  if (!stamped) {
    quote.prepend("“");
    quote.append("”");
    quote.classList.add("knowledge-excerpt-quoted");
  }
  return quote;
}
const timestamp = /^\[(\d{4}-\d{2}-\d{2}T[\d:.]+Z)(?:\s*[\u2013\u2014-]\s*[^\]]*)?\]\s*/;
const speakerLabel = /^\[([^\]\n]{1,80})\]\s*/;
