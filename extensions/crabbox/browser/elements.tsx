/** @jsxImportSource @solidjs/web */

import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { For, Show } from "solid-js";
import { record, scalar, type Machine } from "../src/console/lease.js";
import { activeWorker, type Params } from "./client.js";

const shapes = {
  panel: "M3 4h18v16H3zM14 4v16",
  pin: "m14 3 7 7-2 1-5 5-1 4-9-9 4-1 5-5 1-2ZM8 16l-5 5",
  crab: "M7 11 3 9 2 4l3 2 2-3 1 5-1 3m10 0 4-2 1-5-3 2-2-3-1 5 1 3M7 11h10l2 4-4 5H9l-4-5 2-4Zm-2 3H2m4 3-4 3m17-6h3m-4 3 4 3M10 8h.1M14 8h.1M10 14l1 1-1 1m3 0h1",
  refresh: "M21 4v6h-6M3 20v-6h6m11.6-4A9 9 0 0 0 4 8m-.6 6A9 9 0 0 0 20 16",
  plus: "M12 5v14M5 12h14",
  fleet: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  commands: "M3 4h18v16H3zM7 9l3 3-3 3m6 0h4",
  clock: "M12 7v5l3 2m6-2a9 9 0 1 1-18 0 9 9 0 1 1 18 0Z",
  cloud: "M7 18H6a4 4 0 0 1-.4-8 6.5 6.5 0 0 1 12.6-.8A4.5 4.5 0 0 1 18 18H7Z",
  activity: "M2 12h5l3-9 4 18 3-9h5",
  arrow: "m9 6 6 6-6 6",
  external: "M14 4h6v6m0-6L9 15M10 5H4v15h15v-6",
  copy: "M8 8h12v13H8zM4 16H3V3h12v1",
  search: "M17 10A7 7 0 1 1 3 10a7 7 0 0 1 14 0ZM15 15l6 6",
  close: "M6 6l12 12M18 6 6 18",
  stop: "M6 6h12v12H6z",
  play: "M6 4v16l14-8Z",
  health: "m8 12 3 3 5-6m5 3a9 9 0 1 1-18 0 9 9 0 1 1 18 0Z",
  info: "M12 11v5m0-9h.01M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0Z",
  cpu: "M5 5h14v14H5zM9 9h6v6H9zM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3",
};

export type IconName = keyof typeof shapes;
export function Icon(props: { name: IconName }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={shapes[props.name]} />
    </svg>
  );
}
export function Button(props: {
  label: string;
  run: () => unknown;
  variant?: string;
  icon?: IconName;
  iconOnly?: boolean;
  pressed?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      class={["cb-btn", { "cb-icon": props.iconOnly }, props.variant]}
      aria-label={props.label}
      title={props.label}
      aria-pressed={props.pressed === undefined ? undefined : props.pressed ? "true" : "false"}
      disabled={props.disabled}
      onClick={() => props.run()}
    >
      <Show when={props.icon}>{(name) => <Icon name={name()} />}</Show>
      {props.iconOnly ? null : props.label}
    </button>
  );
}
export function Heading(props: { title: string; count?: number }) {
  return (
    <h2 class="cb-heading">
      {props.title}
      <Show when={props.count !== undefined}>
        <span class="cb-pill">{props.count}</span>
      </Show>
    </h2>
  );
}
export function Notice(props: { message: string; error?: boolean }) {
  return (
    <div class={["cb-msg", { "cb-error": props.error }]} role={props.error ? "alert" : "status"}>
      <Icon name="info" />
      <span>{props.message}</span>
    </div>
  );
}
export function Status(props: { state: string }) {
  const tone = () =>
    activeWorker(props.state) || /^(ok|succeeded|healthy|read)$/iu.test(props.state)
      ? "good"
      : /^(paused|pending|starting|warming|provisioning|review|warning|queued)$/iu.test(props.state)
        ? "warn"
        : /^(error|failed|expired|timeout|timed_out|unhealthy|offline)$/iu.test(props.state)
          ? "bad"
          : "";
  return (
    <span class={["cb-status", tone()]}>
      <i />
      {props.state.replaceAll("_", " ")}
    </span>
  );
}
export function Search(props: { label: string; onInput: (v: string) => void }) {
  return (
    <label class="cb-search">
      <Icon name="search" />
      <input
        type="search"
        aria-label={props.label}
        placeholder={props.label}
        onInput={(event) => props.onInput(event.currentTarget.value.trim().toLowerCase())}
      />
    </label>
  );
}
export function errorText(error: unknown) {
  return error instanceof Error ? error.message : "Crabbox request failed.";
}
export function Copy(props: { value: string; host: ControlUiHost }) {
  async function copy() {
    try {
      await navigator.clipboard.writeText(props.value);
      props.host.ui.showToast({ message: "Copied", severity: "info", placement: "action" });
    } catch {
      props.host.ui.showToast({
        message: "Clipboard unavailable. Select and copy the text.",
        severity: "error",
        placement: "action",
      });
    }
  }
  return <Button label="Copy" iconOnly icon="copy" run={() => void copy()} />;
}
function Output(props: { value: unknown; host: ControlUiHost }) {
  const value = () =>
    typeof props.value === "string" ? props.value : (JSON.stringify(props.value, null, 2) ?? "");
  return (
    <div class="cb-output">
      <Copy value={value()} host={props.host} />
      <pre>{value() || "No output."}</pre>
    </div>
  );
}

export function expiry(row: Machine, now = Date.now()) {
  const end = Date.parse(row.expiresAt);
  const start = Date.parse(row.createdAt);
  if (!Number.isFinite(end) || end <= 0) {
    return {
      label: row.environmentId ? "Not reported" : "No deadline",
      soon: false,
      expired: false,
      title: undefined,
      fraction: undefined,
    };
  }
  const mins = Math.ceil((end - now) / 60000);
  const label =
    mins <= 0
      ? "Expired"
      : mins < 60
        ? mins + "m left"
        : Math.floor(mins / 60) + "h " + (mins % 60) + "m left";
  return {
    label,
    soon: mins > 0 && mins <= 15,
    expired: mins <= 0,
    title: new Date(end).toLocaleString(),
    fraction: end > start ? Math.max(0, Math.min(1, (end - now) / (end - start))) : undefined,
  };
}

export function Deadline(props: { row: Machine }) {
  const info = () => expiry(props.row);
  return (
    <div
      class={["cb-ttl", { "cb-soon": info().soon, "cb-late": info().expired }]}
      title={info().title}
    >
      {info().label}
      <Show when={info().fraction !== undefined}>
        <progress max={1} value={info().fraction} aria-label="Lifetime remaining" />
      </Show>
    </div>
  );
}
export function Mini(props: {
  rows: Machine[];
  total: number;
  capturedAt?: number;
  host: ControlUiHost;
}) {
  return (
    <div class="cb-mini">
      <div class="cb-spread">
        <div class="cb-row">
          <Icon name="crab" />
          <Heading title="Crabbox" count={props.total} />
        </div>
        <Button
          label="Open console"
          variant="cb-small"
          icon="external"
          run={() => props.host.navigation.openPage({ id: "fleet" })}
        />
      </div>
      <For each={props.rows.slice(0, 5)} fallback={<span class="cb-sub">No leases returned.</span>}>
        {(row) => (
          <div class="cb-minirow">
            <div class="cb-name">
              <strong>{row.slug || row.id}</strong>
              <span class="cb-hint">{row.provider}</span>
            </div>
            <Status state={row.state || "unknown"} />
            <Deadline row={row} />
          </div>
        )}
      </For>
      <Show when={props.total > 5}>
        <span class="cb-hint">+{props.total - 5} more</span>
      </Show>
      <Show when={props.capturedAt}>
        <span class="cb-hint">
          Snapshot · {new Date(props.capturedAt ?? 0).toLocaleTimeString()}
        </span>
      </Show>
    </div>
  );
}
export function Result(props: {
  result: Params;
  host: ControlUiHost;
  next?: (offset: number) => void;
  cancel?: (id: string) => void;
}) {
  const data = () => props.result.data;
  const checks = () => {
    const value = data();
    return record(value) && Array.isArray(value.checks) ? value.checks.filter(record) : [];
  };
  const content = () =>
    props.result.data ??
    props.result.stdout ??
    props.result.output ??
    props.result.progress ??
    props.result;
  return (
    <div class="cb-stack" aria-live="polite">
      <div class="cb-row">
        <Heading title={scalar(props.result.action ?? "Result")} />
        <Show when={props.result.state}>
          <Status state={scalar(props.result.state)} />
        </Show>
        <Show when={typeof props.result.code === "number"}>
          <span class="cb-hint">
            Exit {scalar(props.result.code)} · {(Number(props.result.durationMs) / 1000).toFixed(2)}
            s
          </span>
        </Show>
      </div>
      <Show when={props.result.stderr}>
        <Notice message={scalar(props.result.stderr)} error={props.result.ok === false} />
      </Show>
      <Show when={Number(props.result.droppedBytes) > 0}>
        <Notice
          message={scalar(props.result.droppedBytes) + " bytes omitted by the output limit."}
        />
      </Show>
      <For each={checks()}>
        {(x) => (
          <div class="cb-check">
            <Status state={scalar(x.status)} />
            <strong>{scalar(x.check ?? x.name ?? "Check")}</strong>
            <span class="cb-sub">{scalar(x.message ?? "")}</span>
          </div>
        )}
      </For>
      <Output value={content()} host={props.host} />
      <Show when={props.result.nextOffset !== undefined && props.next}>
        <Button label="Next page" run={() => props.next?.(Number(props.result.nextOffset))} />
      </Show>
      <Show when={props.result.state === "running" && props.cancel}>
        <Button
          label="Cancel operation"
          icon="stop"
          variant="cb-danger"
          run={() => props.cancel?.(scalar(props.result.operationId))}
        />
      </Show>
    </div>
  );
}
