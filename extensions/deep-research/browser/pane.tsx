/** @jsxImportSource @solidjs/web */
import { Dynamic } from "@solidjs/web";
import { For, Show, createMemo, createSignal, onSettled } from "solid-js";
import type { ResearchView, ResearchViewSource } from "../api.js";
import type { createResearchClient, Snapshot } from "./client.js";
import { type ReportSegment, reportBlocks, safeSourceUrl, sourceDomain } from "./report.js";

const labels = {
  "provider-cited": "Provider-cited",
  "retrieved-text": "Retrieved text",
  "supplied-document": "Supplied document",
};
export function ResearchPane(props: { client: ReturnType<typeof createResearchClient> }) {
  const [snapshot, setSnapshot] = createSignal<Snapshot>(() => props.client.read());
  const [tab, setTab] = createSignal("Progress");
  const [question, setQuestion] = createSignal(() => props.client.pending()?.question ?? "");
  const [citationOrigin, setCitationOrigin] = createSignal<{
    sourceId: string;
    startByte: number;
    blockIndex: number;
    report: string | undefined;
  }>();
  const details = new Map<string, { details: HTMLDetailsElement; summary: HTMLElement }>();
  let reportRegion: HTMLElement | undefined;
  onSettled(() => {
    const client = props.client;
    let incarnation = client.read().incarnation;
    const stop = client.subscribe((value) => {
      if (
        (incarnation && incarnation !== value.incarnation) ||
        (!value.incarnation && value.error)
      ) {
        setQuestion("");
        details.clear();
        setCitationOrigin(undefined);
        reportRegion = undefined;
      }
      if (value.selected !== snapshot().selected) {
        setCitationOrigin(undefined);
      }
      if (value.sessionId && client.pending()) {
        setQuestion(client.pending()!.question);
      }
      incarnation = value.incarnation;
      setSnapshot(value);
    });
    void client.refresh();
    return stop;
  });
  const job = () => snapshot().job;
  const blocks = createMemo(() => {
    const current = job();
    return current ? reportBlocks(current) : [];
  });
  const citationButtons = new WeakMap<ReportSegment, HTMLButtonElement>();
  const canMutate = () =>
    snapshot().writable && !snapshot().offline && !snapshot().busy && Boolean(snapshot().sessionId);
  const returnToCitation = createMemo(() => {
    const origin = citationOrigin();
    // A single byte range can render one button in each of several report blocks.
    return origin && job()?.report === origin.report
      ? blocks()[origin.blockIndex]?.segments.find(
          (segment) =>
            segment.sourceId === origin.sourceId && segment.startByte === origin.startByte,
        )
      : undefined;
  });
  const openCitation = (sourceId: string, startByte: number, blockIndex: number) => {
    setCitationOrigin({ sourceId, startByte, blockIndex, report: job()?.report });
    setTab("Sources");
    onSettled(() => {
      const entry = details.get(sourceId);
      if (entry) {
        entry.details.open = true;
        entry.summary.focus();
      }
    });
  };
  const back = () => {
    const fragment = returnToCitation();
    setCitationOrigin(undefined);
    setTab("Report");
    onSettled(() => {
      ((fragment && citationButtons.get(fragment)) ?? reportRegion)?.focus();
    });
  };
  return (
    <section class="deep-research-pane" aria-label="Deep research">
      <header class="deep-research-heading">
        <div>
          <h2>Deep research</h2>
          <p>Progress, evidence and open questions</p>
        </div>
        <button
          type="button"
          onClick={() => void props.client.refresh()}
          disabled={snapshot().loading || snapshot().offline}
        >
          Refresh
        </button>
      </header>
      <Show when={snapshot().offline}>
        <p role="status" class="deep-research-notice">
          Offline · Last observed snapshot. Actions are disabled.
        </p>
      </Show>
      <Show when={snapshot().error}>
        <p role="alert" class="deep-research-notice">
          {snapshot().error}
        </p>
      </Show>
      <Show when={snapshot().actionError}>
        <p role="alert" class="deep-research-notice">
          {snapshot().actionError}
        </p>
      </Show>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void props.client.mutate("start", question());
        }}
      >
        <label class="deep-research-field">
          Research question
          <textarea
            rows={3}
            maxlength={8000}
            value={question()}
            onInput={(event) => setQuestion(event.currentTarget.value)}
            required
            disabled={snapshot().busy || Boolean(snapshot().pending)}
            placeholder="What would you like to investigate?"
          />
        </label>
        <button type="submit" disabled={!canMutate() || !question().trim()}>
          {snapshot().pending ? "Retry pending start" : "Start research"}
        </button>
      </form>
      <label class="deep-research-field">
        Retained research
        <select
          onChange={(event) => void props.client.choose(event.currentTarget.value)}
          disabled={snapshot().busy || !snapshot().jobs.length}
        >
          <Show when={!snapshot().jobs.length && job() !== null}>
            <option value="">No research in this conversation</option>
          </Show>
          <For each={snapshot().jobs} keyed={(entry) => entry.jobId}>
            {(entry) => (
              <option value={entry().jobId} selected={snapshot().selected === entry().jobId}>
                {entry().title} · {entry().state}
              </option>
            )}
          </For>
          <Show when={job() === null}>
            <option value="" disabled selected>
              Selected research unavailable
            </option>
          </Show>
        </select>
      </label>
      <Show
        when={job()}
        fallback={
          <p role={job() === null ? "status" : undefined}>
            {job() === null
              ? "This research is no longer available. Refresh to check again."
              : snapshot().loading
                ? "Loading research…"
                : "Start a question to build an evidence-backed report."}
          </p>
        }
      >
        {(current) => (
          <>
            <div role="status" aria-live="polite" class="deep-research-status">
              <strong>{current().phase}</strong>
              <span>{current().summary}</span>
            </div>
            <div class="deep-research-actions">
              <Show when={current().cancelRequested}>
                <span>Cancellation requested · awaiting terminal observation</span>
              </Show>
              <For each={current().actions}>
                {(action) => (
                  <button
                    type="button"
                    disabled={!canMutate()}
                    onClick={() => void props.client.mutate(action)}
                  >
                    {action === "cancel" ? "Cancel research" : "Resume research"}
                  </button>
                )}
              </For>
            </div>
            <nav aria-label="Research sections" class="deep-research-tabs">
              <For each={["Progress", "Sources", "Report"]}>
                {(name) => (
                  <button
                    type="button"
                    aria-pressed={tab() === name ? "true" : "false"}
                    onClick={() => {
                      if (tab() !== name) {
                        setCitationOrigin(undefined);
                        setTab(name);
                      }
                    }}
                  >
                    {name}
                    {name === "Sources" ? ` (${current().sources.length})` : ""}
                  </button>
                )}
              </For>
            </nav>
            <section hidden={tab() !== "Progress"} aria-label="Research progress">
              <h3>{current().title}</h3>
              <p>
                State: <strong>{current().state}</strong>
              </p>
              <Show when={current().state === "indeterminate"}>
                <p class="deep-research-notice">
                  An operation may have been submitted without a receipt. It will not be blindly
                  restarted.
                </p>
              </Show>
              <Show when={current().counts}>
                {(counts) => (
                  <dl class="deep-research-counts">
                    <div>
                      <dt>Sources retained</dt>
                      <dd>{counts().sources}</dd>
                    </div>
                    <div>
                      <dt>Searches</dt>
                      <dd>{counts().searches}</dd>
                    </div>
                    <div>
                      <dt>Fetches</dt>
                      <dd>{counts().fetches}</dd>
                    </div>
                    <div>
                      <dt>Model calls</dt>
                      <dd>{counts().modelCalls}</dd>
                    </div>
                  </dl>
                )}
              </Show>
              <p class="deep-research-muted">Observed counts, not estimated completion or cost.</p>
              <time datetime={new Date(current().updatedAt).toISOString()}>
                Last recorded: {new Date(current().updatedAt).toLocaleString()}
              </time>
              <Gaps job={current()} />
            </section>
            <section hidden={tab() !== "Sources"} aria-label="Research sources">
              <p class="deep-research-muted">
                Attribution and quote matching are not verification of truth.
              </p>
              <Show
                when={
                  citationOrigin() &&
                  !current().sources.some((source) => source.id === citationOrigin()?.sourceId)
                }
              >
                <button type="button" onClick={back}>
                  Back to report
                </button>
              </Show>
              <For
                each={current().sources}
                keyed={(source) => source.id}
                fallback={<p>No sources have been retained yet.</p>}
              >
                {(source) => (
                  <>
                    <Show when={citationOrigin()?.sourceId === source().id}>
                      <button type="button" onClick={back}>
                        {returnToCitation() === undefined ? "Back to report" : "Back to citation"}
                      </button>
                    </Show>
                    <Source
                      source={source()}
                      job={current()}
                      register={(id, entry) => {
                        details.set(id, entry);
                        return () => {
                          if (details.get(id) === entry) {
                            details.delete(id);
                          }
                        };
                      }}
                    />
                  </>
                )}
              </For>
            </section>
            <section
              hidden={tab() !== "Report"}
              aria-label="Research report"
              tabindex={-1}
              ref={(element) => {
                reportRegion = element;
              }}
            >
              <Show
                when={current().report}
                fallback={
                  <p>The report will appear when evidence is ready. Sources may arrive earlier.</p>
                }
              >
                <p class="deep-research-muted">
                  {current().state === "completed"
                    ? "Completed report"
                    : "Available report · may be incomplete"}
                </p>
                <div class="deep-research-report">
                  <For each={blocks()}>
                    {(block, blockIndex) => (
                      <Dynamic component={block.heading === 1 ? "h3" : block.heading ? "h4" : "p"}>
                        <For each={block.segments}>
                          {(segment) =>
                            segment.sourceId ? (
                              <button
                                type="button"
                                class="deep-research-citation"
                                aria-label={`Source ${segment.sourceId}`}
                                ref={(element) => {
                                  citationButtons.set(segment, element);
                                }}
                                onClick={() =>
                                  openCitation(segment.sourceId, segment.startByte, blockIndex())
                                }
                              >
                                {segment.text}
                              </button>
                            ) : (
                              <span>{segment.text}</span>
                            )
                          }
                        </For>
                      </Dynamic>
                    )}
                  </For>
                </div>
                <Gaps job={current()} />
              </Show>
            </section>
          </>
        )}
      </Show>
    </section>
  );
}
function Gaps(props: { job: ResearchView }) {
  return (
    <>
      <Show when={props.job.gaps.length}>
        <h3>Open questions and gaps</h3>
        <ul>
          <For each={props.job.gaps}>{(gap) => <li>{gap}</li>}</For>
        </ul>
      </Show>
      <Show when={props.job.limitations.length}>
        <h3>Limitations</h3>
        <ul>
          <For each={props.job.limitations}>{(limit) => <li>{limit}</li>}</For>
        </ul>
      </Show>
    </>
  );
}
function Source(props: {
  source: ResearchViewSource;
  job: ResearchView;
  register: (
    id: string,
    entry: { details: HTMLDetailsElement; summary: HTMLElement },
  ) => () => void;
}) {
  const url = () => safeSourceUrl(props.source.url);
  let element: HTMLDetailsElement;
  let summary: HTMLElement;
  onSettled(() => props.register(props.source.id, { details: element, summary }));
  return (
    <details
      class="deep-research-source"
      ref={(value) => {
        element = value;
      }}
    >
      <summary
        ref={(value) => {
          summary = value;
        }}
      >
        <strong>{props.source.title}</strong>
        <span>
          {props.source.id} · {sourceDomain(props.source.url)}
        </span>
        <span class="deep-research-badge">{labels[props.source.provenance]}</span>
      </summary>
      <Show when={url()}>
        {(href) => (
          <p>
            <a href={href()} target="_blank" rel="noopener noreferrer">
              Open source in new tab ↗
            </a>
          </p>
        )}
      </Show>
      <p>
        {props.source.retrievalStatus === "not-fetched"
          ? "Provider attribution only. Text was not fetched."
          : "Retained text"}
        {props.source.retrievedAt ? ` · ${props.source.retrievedAt}` : ""}
      </p>
      <Show when={props.source.excerpt}>
        <h4>Available excerpt</h4>
        <blockquote>{props.source.excerpt}</blockquote>
      </Show>
      <For
        each={props.job.findings.filter((finding) =>
          finding.evidence.some((item) => item.sourceId === props.source.id),
        )}
      >
        {(finding) => (
          <div>
            <h4>{finding.statement}</h4>
            <span class="deep-research-badge">Quote matched (mechanical)</span>
            <Show when={finding.support === "model-supported"}>
              <span class="deep-research-badge">Model-supported (fallible)</span>
            </Show>
            <For each={finding.evidence.filter((item) => item.sourceId === props.source.id)}>
              {(item) => <blockquote>{item.quote}</blockquote>}
            </For>
          </div>
        )}
      </For>
    </details>
  );
}
