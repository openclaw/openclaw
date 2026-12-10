/** @jsxImportSource @solidjs/web */
import type {
  DoctorMemoryStatusPayload,
  ControlUiSettingsContext,
  ControlUiSettingsSnapshot,
} from "openclaw/plugin-sdk/control-ui";
import { createMemo, Show } from "solid-js";
import { createSettingsComponents } from "./components.tsx";
import { createTranslator } from "./i18n/index.ts";
import "./overview.css";

export type MemoryOverviewStatus =
  | { kind: "idle" | "loading" }
  | { kind: "ready"; payload: DoctorMemoryStatusPayload }
  | { kind: "error"; message: string };

type MemoryOverviewProps = {
  agentId: string | null;
  engineSelection: ControlUiSettingsSnapshot["engine"];
  engineDisabled: boolean;
  status: MemoryOverviewStatus;
  pending?: "refresh" | "probe";
  onRefresh: () => void;
  onProbeEmbeddings: (beforeResult: (payload: DoctorMemoryStatusPayload | null) => void) => void;
  onNavigate: (tab: "settings") => void;
};

export function createMemoryOverview(
  context: ControlUiSettingsContext,
  snapshot: () => ControlUiSettingsSnapshot,
) {
  const t = createTranslator(() => snapshot().locale);
  const { SettingsRows, SettingsRow, SettingsStatus, SettingsValue, Lobster } =
    createSettingsComponents(context.components);

  function hasEmbeddingError(payload: DoctorMemoryStatusPayload): boolean {
    return !payload.embedding.ok && payload.embedding.checked !== false;
  }

  function searchMode(payload: DoctorMemoryStatusPayload): string {
    return payload.provider === "none"
      ? t("memoryPage.overview.hero.keywordSearch")
      : t("memoryPage.overview.hero.hybridSearch");
  }

  function Hero(props: MemoryOverviewProps & { actionRef: (button: HTMLButtonElement) => void }) {
    const engineLabel = () =>
      props.engineSelection.label ?? props.engineSelection.id ?? t("common.unknown");
    const off = createMemo(() => props.engineSelection.kind === "off" || props.engineDisabled);
    const readyPayload = createMemo(() =>
      props.status.kind === "ready" ? props.status.payload : null,
    );
    const noSearchRuntime = () => readyPayload()?.searchRuntimeRegistered === false;
    const error = () => {
      const payload = readyPayload();
      return (
        props.status.kind === "error" ||
        (!noSearchRuntime() &&
          payload !== null &&
          (payload.health ? payload.health.status !== "ready" : hasEmbeddingError(payload)))
      );
    };
    const headline = () =>
      off()
        ? t("memoryPage.overview.hero.hibernating")
        : props.status.kind === "loading" || props.status.kind === "idle"
          ? t("memoryPage.overview.hero.waking")
          : noSearchRuntime()
            ? t("memoryPage.overview.hero.noSearchRuntime")
            : readyPayload()?.health?.status === "unavailable"
              ? t("memoryPage.overview.hero.unavailable")
              : error()
                ? t("memoryPage.overview.hero.needsAttention")
                : t("memoryPage.overview.hero.awake");
    const description = () => {
      const payload = readyPayload();
      if (!off() && payload?.health) {
        return payload.health.message ? context.formatError(payload.health.message) : engineLabel();
      }
      return off()
        ? t(
            props.engineDisabled
              ? "memoryPage.overview.hero.disabledDescription"
              : "memoryPage.overview.hero.offDescription",
          )
        : props.status.kind === "error"
          ? props.status.message
          : payload
            ? noSearchRuntime()
              ? t("memoryPage.overview.hero.noSearchRuntimeDescription", {
                  engine: engineLabel(),
                })
              : t("memoryPage.overview.hero.activeDescription", {
                  engine: engineLabel(),
                  mode: searchMode(payload),
                })
            : t("memoryPage.overview.hero.loadingDescription");
    };
    const retrying = () => props.status.kind === "error";
    const pose = createMemo(() =>
      off()
        ? { sleeping: true }
        : error()
          ? { grumpy: true, standalone: true }
          : readyPayload() && !noSearchRuntime()
            ? { reading: true, standalone: true }
            : { standalone: true },
    );
    return (
      <div class={["memory-overview__status", { "memory-overview__status--sleeping": off() }]}>
        <div class="memory-overview__lobster">
          <Lobster seed={props.agentId ?? "memory"} {...pose()} />
        </div>
        <div class="memory-overview__status-copy">
          <h2>{headline()}</h2>
          {/* An embedding failure reads once, on its own row below. */}
          <p class={{ "memory-overview__status-error": props.status.kind === "error" }}>
            {description()}
          </p>
        </div>
        <div class="memory-overview__status-action">
          {off() ? (
            <button class="btn btn--sm" onClick={() => props.onNavigate("settings")}>
              {t("memoryPage.overview.hero.openSettings")}
            </button>
          ) : (
            <button
              type="button"
              ref={props.actionRef}
              class={retrying() ? "btn btn--sm" : "btn btn--icon btn--ghost refresh-button"}
              aria-busy={props.pending === "refresh" ? "true" : undefined}
              aria-disabled={props.pending ? "true" : undefined}
              aria-label={retrying() ? undefined : t("memoryPage.overview.hero.refresh")}
              onClick={() => props.onRefresh()}
            >
              {retrying() ? (
                t("memoryPage.overview.hero.retry")
              ) : (
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
                  <path d="M21 3v5h-5" />
                </svg>
              )}
            </button>
          )}
        </div>
      </div>
    );
  }

  function showsEngineHealth(payload: DoctorMemoryStatusPayload) {
    return !payload.health && payload.searchRuntimeRegistered !== false;
  }

  function EngineHealth(props: {
    payload: DoctorMemoryStatusPayload;
    overview: MemoryOverviewProps;
    focusRefresh: () => void;
  }) {
    const notChecked = createMemo(() => props.payload.embedding.checked === false);
    const embeddingKind = () =>
      props.payload.embedding.ok ? "ok" : notChecked() ? "muted" : "danger";
    const embeddingLabel = () =>
      props.overview.pending === "probe"
        ? t("memoryPage.overview.health.checking")
        : props.payload.embedding.ok
          ? t("memoryPage.overview.health.healthy")
          : notChecked()
            ? t("memoryPage.overview.health.notChecked")
            : t("memoryPage.overview.health.unavailable");
    return (
      <SettingsRows>
        <SettingsRow
          info
          title={t("memoryPage.overview.health.provider")}
          control={
            <SettingsValue mono={true} value={props.payload.provider ?? t("common.unknown")} />
          }
        />
        <SettingsRow
          info
          title={t("memoryPage.overview.health.embeddings")}
          description={
            props.payload.embedding.ok
              ? undefined
              : notChecked()
                ? t("memoryPage.overview.health.notCheckedDescription")
                : props.payload.embedding.error
          }
          control={
            <>
              <SettingsStatus kind={embeddingKind()} label={embeddingLabel()} />
              {notChecked() ? (
                <>
                  {" "}
                  <button
                    type="button"
                    class="btn btn--sm"
                    aria-disabled={props.overview.pending === "probe" ? "true" : undefined}
                    onClick={({ currentTarget }) => {
                      const focusRefresh = props.focusRefresh;
                      props.overview.onProbeEmbeddings((payload) => {
                        if (
                          currentTarget.ownerDocument.activeElement === currentTarget &&
                          (!payload ||
                            !showsEngineHealth(payload) ||
                            payload.embedding.checked !== false)
                        ) {
                          focusRefresh();
                        }
                      });
                    }}
                  >
                    {props.overview.pending === "probe"
                      ? t("memoryPage.overview.health.testing")
                      : t("memoryPage.overview.health.test")}
                  </button>{" "}
                </>
              ) : undefined}
            </>
          }
        />
        {props.payload.embeddingRuntime ? (
          <SettingsRow
            info
            title={t("memoryPage.overview.health.runtime")}
            description={props.payload.embeddingRuntime.loadError}
            control={
              <SettingsValue
                value={[
                  props.payload.embeddingRuntime.engine,
                  props.payload.embeddingRuntime.backend,
                  props.payload.embeddingRuntime.buildInfo,
                  props.payload.embeddingRuntime.model?.id,
                  props.payload.embeddingRuntime.endpoints
                    ? Object.entries(props.payload.embeddingRuntime.endpoints)
                        .map(([name, state]) => `${name}=${state}`)
                        .join(" ")
                    : undefined,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              />
            }
          />
        ) : undefined}
      </SettingsRows>
    );
  }

  function HealthRows(props: MemoryOverviewProps & { focusRefresh: () => void }) {
    const payload = createMemo(() => {
      const status = props.status;
      return status.kind === "ready" && showsEngineHealth(status.payload) ? status.payload : null;
    });
    return (
      <Show when={payload()}>
        {(current) => (
          <EngineHealth payload={current()} overview={props} focusRefresh={props.focusRefresh} />
        )}
      </Show>
    );
  }

  function MemoryOverview(props: MemoryOverviewProps) {
    const running = () => props.engineSelection.kind !== "off" && !props.engineDisabled;
    let refreshButton: HTMLButtonElement | undefined;
    return (
      <div class="settings-page memory-overview">
        <div class="settings-group">
          <Hero {...props} actionRef={(button) => (refreshButton = button)} />
          {running() ? (
            <HealthRows {...props} focusRefresh={() => refreshButton?.focus()} />
          ) : undefined}
        </div>
      </div>
    );
  }

  return MemoryOverview;
}
