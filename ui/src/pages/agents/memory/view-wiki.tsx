import type { JSX } from "@solidjs/web";
import { createMemo, Errored, For, Loading, Show } from "solid-js";
import "../../../components/modal-dialog.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { SettingsStatus } from "../../../components/solid/settings-ui.tsx";
import { i18n } from "../../../i18n/index.ts";
import { formatUiError } from "../../../lib/format-error.ts";
import { pathDisplayName } from "../../../lib/path-display.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { WikiEmpty, formatCompactDateTime } from "./view-shared.tsx";
import type { MemoryWikiPanelProps } from "./view-types.ts";
import type { WikiImportInsights, WikiOverview } from "./wiki-resources.ts";

function formatWikiCount(
  kind: "page" | "claimRow" | "openQuestion" | "contradiction" | "chat" | "signal",
  count: number,
): string {
  return t(`memoryWikiPanel.wiki.counts.${kind}${count === 1 ? "One" : "s"}`, {
    count: String(count),
  });
}

function formatWikiOverviewClusterSummary(cluster: WikiOverview["clusters"][number]): string {
  const parts = [
    t("memoryWikiPanel.wiki.sectionPageSummary", {
      label: cluster.label,
      count: formatWikiCount("page", cluster.itemCount),
    }),
  ];
  if (cluster.claimCount > 0) {
    parts.push(formatWikiCount("claimRow", cluster.claimCount));
  }
  if (cluster.questionCount > 0) {
    const questionPageCount = cluster.items.filter((item) => item.questionCount > 0).length;
    const questionCount = formatWikiCount("openQuestion", cluster.questionCount);
    parts.push(
      questionPageCount > 0
        ? t("memoryWikiPanel.wiki.questionCountOnPages", {
            questionCount,
            pageCount: formatWikiCount("page", questionPageCount),
          })
        : questionCount,
    );
  }
  if (cluster.contradictionCount > 0) {
    parts.push(formatWikiCount("contradiction", cluster.contradictionCount));
  }
  return parts.join(" · ");
}

export function WikiPreviewOverlay(props: MemoryWikiPanelProps) {
  const preview = createMemo(() => props.wikiPreview?.request);
  return (
    <Show when={preview()} keyed>
      {(request) => {
        const current = () => props.wikiPreview ?? request;
        const readScope = createMemo(() => props.wikiPreview?.readKey);
        const updatedAtLabel = () => {
          const updatedAt = current().page.updatedAt;
          return updatedAt ? ` · ${formatCompactDateTime(updatedAt)}` : "";
        };
        return (
          <openclaw-modal-dialog
            label={current().page.title || t("memoryWikiPanel.wiki.previewFallbackTitle")}
            style={{ "--openclaw-modal-width": "1120px" }}
            onModal-cancel={() => props.onCloseWikiPreview()}
          >
            <div class="memory-wiki__preview-panel">
              <div class="memory-wiki__preview-header">
                <div>
                  <div class="memory-wiki__preview-title">
                    {current().page.title || t("memoryWikiPanel.wiki.previewFallbackTitle")}
                  </div>
                  <div class="memory-wiki__preview-meta">
                    {current().page.path} {updatedAtLabel()}
                  </div>
                </div>
              </div>
              <div class="memory-wiki__preview-body">
                <Errored
                  fallback={(error) => (
                    <div class="memory-wiki__error">{formatUiError(error())}</div>
                  )}
                >
                  <Loading
                    on={readScope()}
                    fallback={
                      <div class="memory-wiki__empty-text">
                        {t("memoryWikiPanel.wiki.loadingPage")}
                      </div>
                    }
                  >
                    <Show when={props.wikiPreview?.readPage()}>
                      {(page) => (
                        <>
                          {page().truncated === true ? (
                            <div class="memory-wiki__preview-hint">
                              {page().totalLines != null
                                ? t("memoryWikiPanel.wiki.previewTruncatedWithTotal", {
                                    count: String(page().totalLines),
                                  })
                                : t("memoryWikiPanel.wiki.previewTruncated")}
                            </div>
                          ) : undefined}
                          <pre class="memory-wiki__preview-pre">{page().content}</pre>
                        </>
                      )}
                    </Show>
                  </Loading>
                </Errored>
              </div>
              <openclaw-modal-actions class="modal-actions--wide memory-wiki__preview-footer">
                <button
                  type="button"
                  class="btn btn--subtle btn--sm"
                  onClick={() => props.onCloseWikiPreview()}
                >
                  {t("memoryWikiPanel.wiki.close")}
                </button>
              </openclaw-modal-actions>
            </div>
          </openclaw-modal-dialog>
        );
      }}
    </Show>
  );
}

type WikiInsightCard =
  | { kind: "import"; item: WikiImportInsights["clusters"][number]["items"][number] }
  | { kind: "wiki"; item: WikiOverview["clusters"][number]["items"][number] };

function renderInsightList(labelKey: string, entries: string[]) {
  return entries.length > 0 ? (
    <div class="memory-review__wiki-list">
      <strong>{t(labelKey)}</strong>
      <ul>
        <For each={entries} keyed={false}>
          {(entry) => <li>{entry()}</li>}
        </For>
      </ul>
    </div>
  ) : undefined;
}

function renderInsightDetail(labelKey: string, value: string | undefined) {
  return value ? (
    <p class="memory-review__wiki-line">
      <strong>{t(labelKey)}</strong> {value}
    </p>
  ) : undefined;
}

function renderWikiInsightBody(card: WikiInsightCard) {
  if (card.kind === "import") {
    const item = card.item;
    return (
      <>
        {renderInsightList("memoryWikiPanel.wiki.candidateSignals", item.candidateSignals)}
        {renderInsightList("memoryWikiPanel.wiki.corrections", item.correctionSignals)}
        {item.preferenceSignals.length > 0 ? (
          <p class="memory-review__wiki-line">{item.preferenceSignals.join(" · ")}</p>
        ) : undefined}
        <div class="memory-review__wiki-list">
          <strong>{t("memoryWikiPanel.wiki.importDetails")}</strong>
          {renderInsightDetail("memoryWikiPanel.wiki.startedWith", item.firstUserLine)}
          {renderInsightDetail(
            "memoryWikiPanel.wiki.endedOn",
            item.lastUserLine !== item.firstUserLine ? item.lastUserLine : undefined,
          )}
          {renderInsightDetail(
            "memoryWikiPanel.wiki.messages",
            `${t("memoryWikiPanel.wiki.counts.userMessages", {
              count: String(item.userMessageCount),
            })} · ${t("memoryWikiPanel.wiki.counts.assistantMessages", {
              count: String(item.assistantMessageCount),
            })}`,
          )}
          {renderInsightDetail("memoryWikiPanel.wiki.riskReasons", item.riskReasons.join(", "))}
          {renderInsightDetail("memoryWikiPanel.wiki.labels", item.labels.join(", "))}
        </div>
      </>
    );
  }

  const item = card.item;
  return (
    <>
      {renderInsightList("memoryWikiPanel.wiki.claims", item.claims)}
      {renderInsightList("memoryWikiPanel.wiki.openQuestions", item.questions)}
      {renderInsightList("memoryWikiPanel.wiki.contradictions", item.contradictions)}
      <div class="memory-review__wiki-list">
        <strong>{t("memoryWikiPanel.wiki.pageDetails")}</strong>
        {renderInsightDetail("memoryWikiPanel.wiki.wikiPage", item.pagePath)}
        {renderInsightDetail("memoryWikiPanel.wiki.id", item.id)}
      </div>
    </>
  );
}

function WikiInsightRow(props: { owner: MemoryWikiPanelProps; card: WikiInsightCard }) {
  const owner = () => props.owner;
  const item = () => props.card.item;
  const expandedBucket = () =>
    props.card.kind === "import" ? "expandedInsightCards" : "expandedWikiCards";
  const expanded = createMemo(() => owner().viewState[expandedBucket()][item().pagePath] === true);
  const opensDirectly = () => props.card.kind === "wiki" && props.card.item.kind === "report";
  const gist = () => {
    const card = props.card;
    return card.kind === "import" ? card.item.summary : card.item.snippet;
  };
  const status = () => {
    const card = props.card;
    if (card.kind !== "import") {
      return null;
    }
    return card.item.digestStatus === "withheld"
      ? { kind: "warn" as const, key: "memoryWikiPanel.wiki.risk.needsReview" }
      : card.item.riskLevel === "high"
        ? { kind: "danger" as const, key: "memoryWikiPanel.wiki.risk.high" }
        : { kind: "muted" as const, key: `memoryWikiPanel.wiki.risk.${card.item.riskLevel}` };
  };
  const metadata = () => {
    const card = props.card;
    return [
      item().updatedAt
        ? formatCompactDateTime(item().updatedAt!)
        : pathDisplayName(item().pagePath),
      card.kind === "import" && card.item.activeBranchMessages > 0
        ? t("memoryWikiPanel.wiki.counts.messages", {
            count: String(card.item.activeBranchMessages),
          })
        : null,
    ]
      .filter(Boolean)
      .join(" · ");
  };
  return (
    <article
      class="memory-review__wiki-item"
      data-import-page={props.card.kind === "import" ? item().pagePath : undefined}
      data-wiki-page={props.card.kind === "wiki" ? item().pagePath : undefined}
    >
      <button
        type="button"
        data-settings-info
        class="settings-row settings-row--nav memory-review__row"
        aria-expanded={opensDirectly() ? undefined : expanded() ? "true" : "false"}
        onClick={() => {
          if (opensDirectly()) {
            void owner().onOpenWikiPage(item().pagePath);
            return;
          }
          const bucket = expandedBucket();
          const key = item().pagePath;
          owner().onViewStateChange((draft) => {
            draft[bucket][key] = !draft[bucket][key];
          });
        }}
      >
        <span class="settings-row__text">
          <span class="settings-row__title">{item().title}</span>
          <Show when={gist()}>
            <span class={["settings-row__desc", { "memory-review__gist": !expanded() }]}>
              {gist()}
            </span>
          </Show>
        </span>
        <span class="settings-row__control">
          <Show when={status()}>
            {(current) => <SettingsStatus kind={current().kind} label={t(current().key)} />}
          </Show>
          <span class="settings-row__chevron">
            <Icon name="chevronRight" />
          </span>
        </span>
      </button>
      <Show when={expanded() && !opensDirectly()}>
        <div class="memory-review__wiki-detail">
          <p class="memory-review__meta">{metadata()}</p>
          {renderWikiInsightBody(props.card)}
          <div>
            <button
              type="button"
              class="btn btn--sm"
              onClick={() => void owner().onOpenWikiPage(item().pagePath)}
            >
              {t(
                props.card.kind === "import"
                  ? "memoryWikiPanel.wiki.openSourcePage"
                  : "memoryWikiPanel.wiki.openWikiPage",
              )}
            </button>
          </div>
        </div>
      </Show>
    </article>
  );
}

function WikiCluster(props: { heading: string; note?: string; children: JSX.Element }) {
  return (
    <section class="memory-review__cluster">
      <h3 class="memory-review__cluster-heading">{props.heading}</h3>
      <Show when={props.note}>
        <p class="memory-review__meta">{props.note}</p>
      </Show>
      {props.children}
    </section>
  );
}

function BoundedResults(props: { truncated: boolean; returned: number; total: number }) {
  return (
    <Show when={props.truncated}>
      <p class="memory-review__meta memory-review__bounded">
        {t("memoryWikiPanel.wiki.boundedResults", {
          returned: props.returned.toLocaleString(i18n.getLocale()),
          total: props.total.toLocaleString(i18n.getLocale()),
        })}
      </p>
    </Show>
  );
}

export function ImportedInsightsContent(props: {
  owner: MemoryWikiPanelProps;
  data: WikiImportInsights | null;
}) {
  const clusters = () => props.data?.clusters ?? [];
  const returnedItems = createMemo(() =>
    clusters().reduce((total, item) => total + item.itemCount, 0),
  );
  const heading = (current: WikiImportInsights["clusters"][number]) =>
    [
      current.label,
      formatWikiCount("chat", current.itemCount),
      ...(current.highRiskCount > 0
        ? [t("memoryWikiPanel.wiki.counts.sensitive", { count: String(current.highRiskCount) })]
        : []),
      ...(current.preferenceSignalCount > 0
        ? [formatWikiCount("signal", current.preferenceSignalCount)]
        : []),
    ].join(" · ");
  const note = (current: WikiImportInsights["clusters"][number]) =>
    current.withheldCount > 0
      ? t(
          current.withheldCount === 1
            ? "memoryWikiPanel.wiki.withheldDigestOne"
            : "memoryWikiPanel.wiki.withheldDigests",
          { count: String(current.withheldCount) },
        )
      : undefined;
  return (
    <Show
      when={clusters().length > 0}
      fallback={
        <WikiEmpty
          message={t("memoryWikiPanel.wiki.noInsights")}
          hint={t("memoryWikiPanel.wiki.noInsightsHint")}
        />
      }
    >
      <BoundedResults
        truncated={props.data?.truncated ?? false}
        returned={returnedItems()}
        total={props.data?.totalItems ?? 0}
      />
      <For each={clusters()} keyed={(cluster) => cluster.key}>
        {(cluster) => (
          <WikiCluster heading={heading(cluster())} note={note(cluster())}>
            <For each={cluster().items} keyed={(item) => item.pagePath}>
              {(item) => (
                <WikiInsightRow owner={props.owner} card={{ kind: "import", item: item() }} />
              )}
            </For>
          </WikiCluster>
        )}
      </For>
    </Show>
  );
}

export function WikiOverviewContent(props: {
  owner: MemoryWikiPanelProps;
  data: WikiOverview | null;
}) {
  const clusters = () => props.data?.clusters ?? [];
  const returnedItems = createMemo(() =>
    clusters().reduce((total, item) => total + item.itemCount, 0),
  );
  const vault = () =>
    (
      [
        ["page", props.data?.totalPages ?? 0],
        ["claimRow", props.data?.totalClaims ?? 0],
        ["openQuestion", props.data?.totalQuestions ?? 0],
        ["contradiction", props.data?.totalContradictions ?? 0],
      ] as const
    )
      .filter(([kind, count]) => kind === "page" || count > 0)
      .map(([kind, count]) => formatWikiCount(kind, count))
      .join(" · ");
  return (
    <Show
      when={clusters().length > 0}
      fallback={
        <WikiEmpty
          message={t(
            props.data?.totalPages
              ? "memoryWikiPanel.wiki.noCards"
              : "memoryWikiPanel.wiki.emptyWiki",
          )}
          hint={props.data?.totalPages ? vault() : undefined}
        />
      }
    >
      <p class="memory-review__meta memory-review__bounded">{vault()}</p>
      <BoundedResults
        truncated={props.data?.truncated ?? false}
        returned={returnedItems()}
        total={props.data?.totalItems ?? 0}
      />
      <For each={clusters()} keyed={(cluster) => cluster.key}>
        {(cluster) => (
          <WikiCluster heading={formatWikiOverviewClusterSummary(cluster())}>
            <For each={cluster().items} keyed={(item) => item.pagePath}>
              {(item) => (
                <WikiInsightRow owner={props.owner} card={{ kind: "wiki", item: item() }} />
              )}
            </For>
          </WikiCluster>
        )}
      </For>
    </Show>
  );
}
