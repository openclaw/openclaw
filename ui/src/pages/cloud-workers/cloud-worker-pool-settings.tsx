import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { JSX } from "@solidjs/web";
import { createMemo, createStore, For, onSettled, Show } from "solid-js";
import type { EnvironmentsListResult } from "../../../../packages/gateway-protocol/src/index.js";
import { parseDurationMs } from "../../../../src/cli/parse-duration.js";
import { ConfigFieldHelp } from "../../components/config-form.node.shared.tsx";
import { SettingsSelect } from "../../components/solid/settings-select.tsx";
import {
  SettingsRow,
  SettingsSection,
  SettingsStatus,
  SettingsValue,
} from "../../components/solid/settings-ui.tsx";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import { t, registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { isReadyPreparation } from "./cloud-worker-environment-model.ts";
import {
  buildCloudWorkerPreparedPoolPatch,
  readCloudWorkerPreparedPool,
} from "./cloud-worker-repositories-config.ts";
import { useCloudWorkerConfig } from "./use-cloud-worker-config.ts";

registerEnglishCatalog(registerSettingsEnglish);

type TextSetting = "maxTotal" | "refreshAfter" | "retainUnused";
type Setting = TextSetting | "keepPrevious";
const MINIMUM_MS = { refreshAfter: 3_600_000, retainUnused: 86_400_000 } as const;

function warmImagesPatch(values: Record<string, string | number>) {
  return { plugins: { entries: { crabbox: { config: { warmImages: values } } } } };
}

function validDuration(key: keyof typeof MINIMUM_MS, value: string) {
  return (
    /^[1-9][0-9]{0,7}(m|h|d)(?![\s\S])/.test(value) && parseDurationMs(value) >= MINIMUM_MS[key]
  );
}

/** Reserve capacity and snapshot retention. Each field saves itself when committed. */
export function CloudWorkerPoolSettings(props: { inventory: EnvironmentsListResult | null }) {
  const [view, setView] = createStore<{
    drafts: Partial<Record<Setting, string>>;
    errors: Partial<Record<Setting, string>>;
  }>({ drafts: {}, errors: {} });
  const queued = new Map<Setting, string>();
  let active: { key: Setting; value: string } | undefined;
  // A transport or config receipt can make a queued edit writable again.
  function resumeQueued() {
    if (queued.size) {
      queueMicrotask(() => void drain());
    }
  }
  const editor = useCloudWorkerConfig(() => {
    queued.clear();
    active = undefined;
    setView((state) => {
      state.drafts = {};
      state.errors = {};
    });
  }, resumeQueued);
  onSettled(() => editor.runtime.subscribe(resumeQueued));
  void editor.ensureLoaded();
  const ready = () => props.inventory?.environments.filter(isReadyPreparation).length ?? 0;
  const saved = createMemo(() => {
    let value: unknown = editor.config();
    for (const key of ["plugins", "entries", "crabbox", "config", "warmImages"]) {
      value = isRecord(value) ? value[key] : undefined;
    }
    const configured = isRecord(value) ? value : {};
    return {
      maxTotal: readCloudWorkerPreparedPool(editor.config()),
      refreshAfter: typeof configured.refreshAfter === "string" ? configured.refreshAfter : "24h",
      retainUnused: typeof configured.retainUnused === "string" ? configured.retainUnused : "14d",
      keepPrevious: configured.keepPrevious === 1 ? "1" : "0",
    };
  });
  const value = (key: Setting) => view.drafts[key] ?? saved()[key];
  function edit(key: Setting, next: string) {
    setView((state) => {
      state.drafts[key] = next;
      delete state.errors[key];
    });
  }
  function fail(key: Setting, message: string) {
    setView((state) => {
      state.errors[key] = message;
    });
  }
  function commit(key: Setting, next: string) {
    if (active?.key === key && active.value === next) {
      queued.delete(key);
      return;
    }
    queued.set(key, next);
    void drain();
  }
  function clearDraft(key: Setting, written: string) {
    setView((state) => {
      if (state.drafts[key] === written) {
        delete state.drafts[key];
        delete state.errors[key];
      }
    });
  }
  async function drain() {
    while (!active && editor.editable() && queued.size) {
      const [key, next] = queued.entries().next().value!;
      queued.delete(key);
      if (next === saved()[key]) {
        clearDraft(key, next);
        continue;
      }
      const pool = key === "maxTotal" ? buildCloudWorkerPreparedPoolPatch(next) : undefined;
      if (pool && "error" in pool) {
        fail(key, t(`cloudWorkersPage.errors.${pool.error}`));
        continue;
      }
      if (key !== "maxTotal" && key !== "keepPrevious" && !validDuration(key, next)) {
        fail(key, t(`cloudWorkersPage.snapshots.${key}Invalid`));
        continue;
      }
      const write = (active = { key, value: next });
      const epoch = editor.gateway.readEpoch();
      const accepted = await editor.save({
        build: () =>
          pool ?? {
            patch: warmImagesPatch({ [key]: key === "keepPrevious" ? Number(next) : next }),
          },
        note:
          key === "maxTotal"
            ? "cloud environments: update pool cap"
            : "cloud workers: update snapshot retention policy",
        failed: () =>
          t(
            key === "maxTotal"
              ? "cloudWorkersPage.errors.settingsSaveFailed"
              : "cloudWorkersPage.snapshots.policySaveFailed",
          ),
      });
      if (active !== write) {
        return;
      }
      active = undefined;
      if (accepted) {
        clearDraft(key, next);
      } else {
        const error = editor.state().error;
        if (error && view.drafts[key] === next) {
          fail(key, error);
        } else if (editor.gateway.readEpoch() !== epoch && !queued.has(key)) {
          // Recheck the setting against the new connection's snapshot before retrying.
          queued.set(key, next);
        }
      }
    }
  }
  function description(key: Setting, help?: JSX.Element) {
    return (
      <Show when={view.errors[key]} fallback={editor.readOnly() ? undefined : help}>
        {(error) => (
          <span class="cloud-environments__error" role="alert">
            {error()}
          </span>
        )}
      </Show>
    );
  }
  function textControl(key: TextSetting, label: string, placeholder?: string) {
    return (
      <Show
        when={!editor.readOnly()}
        fallback={<SettingsValue value={saved()[key] || placeholder} />}
      >
        <input
          class="settings-input"
          type={key === "maxTotal" ? "number" : "text"}
          min={key === "maxTotal" ? "0" : undefined}
          step={key === "maxTotal" ? "1" : undefined}
          aria-label={label}
          aria-invalid={view.errors[key] ? "true" : undefined}
          placeholder={placeholder}
          autocomplete="off"
          spellcheck="false"
          value={value(key)}
          disabled={!editor.writable()}
          onInput={(event) => edit(key, event.currentTarget.value)}
          onChange={(event) => commit(key, event.currentTarget.value)}
          // Leaving a field that failed to save tries it again.
          onBlur={(event) => commit(key, event.currentTarget.value)}
        />
      </Show>
    );
  }
  const keepOptions = () => [
    { value: "0", label: t("cloudWorkersPage.snapshots.keepNone") },
    { value: "1", label: t("cloudWorkersPage.snapshots.keepOne") },
  ];
  return (
    <openclaw-cloud-worker-snapshot-policy
      style={{ display: "contents" }}
      class="cloud-environments__refresh"
    >
      <SettingsSection title={t("cloudWorkersPage.environments.settings")}>
        <SettingsRow
          setting="cloudWorkers.preparedPool.maxTotal"
          title={
            <>
              {t("cloudWorkersPage.environments.poolCap")}{" "}
              <Show when={!editor.readOnly()}>
                <ConfigFieldHelp
                  path={["cloudWorkers", "preparedPool", "maxTotal"]}
                  label={t("cloudWorkersPage.environments.poolCap")}
                  help={t("cloudWorkersPage.preparedPoolHelp")}
                />
              </Show>
            </>
          }
          description={description("maxTotal", t("cloudWorkersPage.preparedPoolSummary"))}
          control={
            <>
              <Show when={ready() > 0}>
                <SettingsStatus
                  kind="ok"
                  label={t("cloudWorkersPage.environments.pool", { count: String(ready()) })}
                />
              </Show>
              {textControl(
                "maxTotal",
                t("cloudWorkersPage.environments.poolCap"),
                String(props.inventory?.preparedPool?.maxTotal ?? 4),
              )}
            </>
          }
        />
        <For each={["refreshAfter", "retainUnused"] as const}>
          {(key) => (
            <SettingsRow
              setting={
                key === "refreshAfter"
                  ? "cloudWorkersPage.warmImages.refreshAfter"
                  : "cloudWorkersPage.warmImages.retainUnused"
              }
              title={
                <>
                  {t(`cloudWorkersPage.snapshots.${key}`)}{" "}
                  <Show when={!editor.readOnly()}>
                    <ConfigFieldHelp
                      path={["plugins", "entries", "crabbox", "config", "warmImages", key]}
                      label={t(`cloudWorkersPage.snapshots.${key}`)}
                      help={t(`cloudWorkersPage.snapshots.${key}Help`)}
                    />
                  </Show>
                </>
              }
              description={description(key)}
              control={textControl(key, t(`cloudWorkersPage.snapshots.${key}`))}
            />
          )}
        </For>
        <SettingsRow
          setting="cloudWorkersPage.warmImages.keepPrevious"
          title={t("cloudWorkersPage.snapshots.keepPrevious")}
          description={description("keepPrevious")}
          control={
            <Show
              when={!editor.readOnly()}
              fallback={
                <SettingsValue
                  value={
                    keepOptions().find((option) => option.value === saved().keepPrevious)?.label
                  }
                />
              }
            >
              <SettingsSelect
                aria-label={t("cloudWorkersPage.snapshots.keepPrevious")}
                value={value("keepPrevious")}
                disabled={!editor.writable()}
                options={keepOptions()}
                onChange={(event) => {
                  const next = event.currentTarget.value;
                  edit("keepPrevious", next);
                  commit("keepPrevious", next);
                }}
              />
            </Show>
          }
        />
      </SettingsSection>
    </openclaw-cloud-worker-snapshot-policy>
  );
}
