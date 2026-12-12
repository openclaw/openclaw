import { For, Repeat, Show } from "solid-js";
import type { SystemInfoResult } from "../../../../packages/gateway-protocol/src/index.js";
import { formatDurationHuman } from "../../lib/format-duration.ts";
import { t } from "../../lib/reactive/i18n.ts";

function tone(value: number | undefined, warn: number, critical: number) {
  return value === undefined
    ? "unavailable"
    : value >= critical
      ? "critical"
      : value >= warn
        ? "warn"
        : "ok";
}

function Card(props: { label: string; value?: number | string; tone: string; note?: string }) {
  return (
    <div
      class={[
        "session-health__card callout",
        {
          success: props.tone === "ok",
          warn: props.tone === "warn",
          danger: props.tone === "critical",
        },
      ]}
      data-tone={props.tone}
    >
      <dt class="label">{props.label}</dt>
      <dd class="sparkline-tile__value">{props.value ?? "—"}</dd>
      <Show when={props.note}>
        <small class="muted">{props.note}</small>
      </Show>
    </div>
  );
}

export function SessionHealthSection(props: {
  health?: SystemInfoResult["sessionHealth"];
  loading?: boolean;
}) {
  const unavailable = () => (props.health ? undefined : t("debug.overlay.unavailable"));
  const queueTone = () => {
    const q = props.health?.pendingQueue;
    return tone(q ? Math.max(q.depth / 5, q.maxWaitMs / 30_000) : undefined, 1, 4);
  };
  return (
    <section class="debug-overlay__section" aria-busy={props.loading ? "true" : "false"}>
      <h3>{t("debug.overlay.sessionHealth")}</h3>
      <Show
        when={!props.loading}
        fallback={
          <div class="gateway-vitals" role="status" aria-label={t("common.loading")}>
            <Repeat count={4}>
              {() => (
                <div class="callout" aria-hidden="true">
                  <div class="skeleton debug-overlay__placeholder-line" />
                  <div class="skeleton debug-overlay__placeholder-value" />
                </div>
              )}
            </Repeat>
          </div>
        }
      >
        <dl class="gateway-vitals">
          <Card
            label={t("debug.overlay.stuckSessions")}
            value={props.health?.stuckCount}
            tone={tone(props.health?.stuckCount, 1, 3)}
            note={unavailable()}
          />
          <Card
            label={t("debug.overlay.turnErrors")}
            value={props.health?.turnErrors}
            tone={tone(props.health?.turnErrors, 1, 5)}
            note={unavailable()}
          />
          <Card
            label={t("debug.overlay.replyLatency")}
            value={formatDurationHuman(props.health?.replyLatency.p95Ms, "—")}
            tone={
              props.health?.replyLatency.sampleCount === 0
                ? "empty"
                : tone(props.health?.replyLatency.p95Ms ?? undefined, 30_000, 120_000)
            }
            note={
              props.health
                ? t("debug.overlay.latencySamples", {
                    count: String(props.health.replyLatency.sampleCount),
                  })
                : unavailable()
            }
          />
          <Card
            label={t("debug.overlay.pendingQueue")}
            value={props.health?.pendingQueue.depth}
            tone={queueTone()}
            note={
              props.health
                ? t("debug.overlay.oldestWait", {
                    wait: formatDurationHuman(props.health.pendingQueue.maxWaitMs),
                  })
                : unavailable()
            }
          />
        </dl>
        <Show when={props.health?.stuckSamples?.length}>
          <ul class="debug-overlay__list session-health__samples">
            <For each={props.health?.stuckSamples} keyed={(sample) => sample.sessionKey}>
              {(sample) => (
                <li>
                  <code>{sample().sessionKey}</code> · {formatDurationHuman(sample().idleMs)}
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Show>
    </section>
  );
}
