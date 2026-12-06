import type { BackupStatusResult } from "@openclaw/gateway-protocol";
import { Errored, For, Loading, Show, latest as latestRead } from "solid-js";
import { formatUiError } from "../../lib/format-error.ts";
import { formatByteSize, formatDateTimeMs, formatTimeAgo } from "../../lib/format.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { createSystemsRead } from "./systems-read.ts";
import type { Systems } from "./systems-state.ts";

const byteFormat = {
  style: "legacy-binary",
  separator: " ",
  maxUnit: "tera",
  fractionDigits: 0,
} as const;

function matchesSchedule(
  target: BackupStatusResult["targets"][number],
  schedule: BackupStatusResult["schedules"][number],
) {
  return (
    schedule.enabled &&
    schedule.target === target.target &&
    (schedule.mode === "offsite"
      ? target.kind === "archive" && schedule.namespace === target.namespace
      : target.kind === "git")
  );
}

function targetFailed(target: BackupStatusResult["targets"][number]) {
  return (
    target.latest.status === "failed" ||
    (target.kind === "git" && target.latest.status === "ok" && target.latest.pushFailed === true)
  );
}

function renderTarget(target: BackupStatusResult["targets"][number], status: BackupStatusResult) {
  const { latest, latestOk } = target;
  const pushFailed = target.kind === "git" && latest.status === "ok" && latest.pushFailed === true;
  const failed = targetFailed(target);
  const storedLocation = latest.location ?? latestOk?.location;
  const location = status.locations.find(
    (entry) =>
      entry.name ===
      (storedLocation?.name ?? (target.kind === "archive" ? target.target : undefined)),
  );
  const schedules = status.schedules.filter((entry) => matchesSchedule(target, entry));
  const nextRunAtMs = schedules.reduce<number | undefined>(
    (next, entry) =>
      entry.nextRunAtMs === undefined ? next : Math.min(next ?? Infinity, entry.nextRunAtMs),
    undefined,
  );
  const size = latestOk?.location?.storedBytes ?? latestOk?.bytes;
  return (
    <li class="systems-backup" data-status={failed ? "failed" : "ok"}>
      <div class="systems-backup__heading">
        <strong>{storedLocation?.name ?? target.target}</strong>
        <span class="systems-backup__state">
          {t(
            pushFailed
              ? "systems.backups.pushFailed"
              : failed
                ? "systems.backups.failed"
                : "systems.backups.ok",
          )}
        </span>
      </div>
      <div class="systems-backup__meta">
        <span>{t("systems.backups.kinds." + target.kind)}</span>
        <span>
          {t(pushFailed ? "systems.backups.lastLocalSuccess" : "systems.backups.lastSuccess", {
            age: latestOk
              ? formatTimeAgo(Math.max(0, Date.now() - latestOk.createdAt))
              : t("systems.backups.never"),
          })}
        </span>
        {size === undefined ? null : <span>{formatByteSize(size, byteFormat)}</span>}
        {nextRunAtMs === undefined ? null : (
          <span>
            {t("systems.backups.nextRun", {
              time: formatDateTimeMs(nextRunAtMs, { dateStyle: "short", timeStyle: "short" }),
            })}
          </span>
        )}
      </div>
      <div class="systems-backup__destination">{location?.displayTarget ?? target.target}</div>
      {target.namespace === undefined ? null : (
        <div class="systems-backup__meta">
          {t("systems.backups.namespace", { name: target.namespace })}
        </div>
      )}
      {failed ? (
        <p class="systems-backup__error">
          {latest.error ??
            t(pushFailed ? "systems.backups.pushFailureHint" : "systems.backups.failureHint")}
        </p>
      ) : null}
    </li>
  );
}

export function SystemsBackups(props: { controller: Systems; onDetails?: () => void }) {
  const status = () => props.controller.state.backups;
  const read = createSystemsRead(() => props.controller.backupsRead);
  const readStatus = () => {
    latestRead(read.read);
    return null;
  };
  const initial = () =>
    !status() ? (
      <p class="systems-backups__hint" role="status">
        {t("systems.backups.loading")}
      </p>
    ) : null;
  const failedCount = () => status()?.targets.filter(targetFailed).length ?? 0;
  const failure = (message: string) => (
    <p class="systems-backup__error" role="alert" title={message}>
      {message}
      {props.onDetails ? null : (
        <button
          class="systems-backups__check systems-focus"
          disabled={read.pending() || !props.controller.connected()}
          onClick={() => void props.controller.refreshBackups()}
        >
          {t("common.retry")}
        </button>
      )}
    </p>
  );
  return (
    <section
      class={["systems-backups", { "systems-backups--summary": Boolean(props.onDetails) }]}
      aria-label={t("systems.backups.title")}
      aria-busy={read.pending() ? "true" : "false"}
    >
      <h2 class={{ "sparkline-tile__label": Boolean(props.onDetails) }}>
        {t("systems.backups.title")}
      </h2>
      {props.onDetails ? (
        <button class="systems-summary-link systems-focus" onClick={() => props.onDetails?.()}>
          {t("systems.backups.details")}
        </button>
      ) : null}
      <Show
        when={!props.controller.state.backupsError}
        fallback={failure(props.controller.state.backupsError!)}
      >
        <Show when={read.receipt()} keyed fallback={initial()}>
          {(receipt) => (
            <Errored fallback={(error) => failure(formatUiError(error()))}>
              <Loading on={receipt} fallback={initial()}>
                {readStatus()}
                {initial()}
              </Loading>
            </Errored>
          )}
        </Show>
      </Show>
      {status() && props.onDetails ? (
        <p class="systems-backups__summary" data-status={failedCount() ? "failed" : "ok"}>
          {status()!.targets.length
            ? t("systems.backups.summary", {
                count: String(status()!.targets.length),
                failed: String(failedCount()),
              })
            : t("systems.backups.empty")}
        </p>
      ) : status() ? (
        <>
          {status()!.targets.length ? (
            <ul class="systems-backups__targets">
              <For each={status()!.targets}>{(target) => renderTarget(target, status()!)}</For>
            </ul>
          ) : (
            <p class="systems-backups__hint">
              {t("systems.backups.empty")} <code>openclaw backup enable --to &lt;location&gt;</code>
            </p>
          )}
          {
            <For
              each={status()!.schedules.filter(
                (schedule) =>
                  schedule.enabled &&
                  !status()!.targets.some((target) => matchesSchedule(target, schedule)),
              )}
            >
              {(schedule) => (
                <p class="systems-backups__hint">
                  {t("systems.backups.scheduled", { target: schedule.target })}{" "}
                  {schedule.namespace === undefined
                    ? null
                    : t("systems.backups.namespace", { name: schedule.namespace })}{" "}
                  {schedule.nextRunAtMs === undefined
                    ? null
                    : t("systems.backups.nextRun", {
                        time: formatDateTimeMs(schedule.nextRunAtMs, {
                          dateStyle: "short",
                          timeStyle: "short",
                        }),
                      })}
                </p>
              )}
            </For>
          }
          {status()!.locations.length ? (
            <>
              <h3>{t("systems.backups.locations")}</h3>
              <ul class="systems-backups__locations">
                <For each={status()!.locations}>
                  {(location) => {
                    const probe = () => props.controller.storageProbes.get(location.name);
                    const probeRead = createSystemsRead(() =>
                      props.controller.storageProbeRead(location.name),
                    );
                    const busy = probeRead.pending;
                    const readProbe = () => {
                      latestRead(probeRead.read);
                      return null;
                    };
                    return (
                      <li class="systems-storage-location">
                        <Show when={probeRead.receipt()} keyed>
                          {(receipt) => (
                            <Errored fallback={null}>
                              <Loading on={receipt}>{readProbe()}</Loading>
                            </Errored>
                          )}
                        </Show>
                        <div>
                          <strong>{location.name}</strong>
                          <span class="systems-backup__destination">
                            {location.displayTarget ?? location.provider}
                          </span>
                        </div>
                        <button
                          class="systems-backups__check systems-focus"
                          disabled={busy() || !props.controller.connected()}
                          aria-label={t("systems.backups.checkLocation", { name: location.name })}
                          onClick={() => void props.controller.probeStorage(location.name)}
                        >
                          {t(busy() ? "systems.backups.checking" : "systems.backups.check")}
                        </button>
                        {probe() ? (
                          <p
                            class={{
                              "systems-backups__hint": probe()!.state === "ok",
                              "systems-backup__error": probe()!.state !== "ok",
                            }}
                            role="status"
                          >
                            {t("systems.backups.probe." + probe()!.state)}
                            {probe()!.message ? ` · ${probe()!.message}` : null}
                            {probe()!.freeBytes === undefined
                              ? null
                              : ` · ${t("systems.backups.free", { size: formatByteSize(probe()!.freeBytes!, byteFormat) })}`}
                          </p>
                        ) : null}
                      </li>
                    );
                  }}
                </For>
              </ul>
            </>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
