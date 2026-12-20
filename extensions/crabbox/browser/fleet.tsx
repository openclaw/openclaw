/** @jsxImportSource @solidjs/web */

import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { createMemo, createSignal, For, Show } from "solid-js";
import { scalar, type Machine } from "../console-shared.js";
import type { Inventory, Launch, Params, Target } from "./client.js";
import { activeWorker, leaseActions, parseVector } from "./client.js";
import type { Control } from "./editor.js";
import {
  Button,
  Copy,
  Deadline,
  expiry,
  Heading,
  Icon,
  Notice,
  Search,
  Status,
  type IconName,
  errorText,
} from "./elements.js";

type FleetProps = {
  host: ControlUiHost;
  ui: Control;
  machines: Machine[];
  inventory: Inventory;
  partial: boolean;
  stale: boolean;
  pending: boolean;
  target: Target;
  session: (args: Params) => Promise<void>;
  dispatch: (args: Launch) => Promise<void>;
  updated: number;
  providers?: string[];
  selectedProvider?: string;
  onProvider?: (provider: string) => void;
};
function Metric(props: { label: string; count: number; icon: IconName; tone?: string }) {
  return (
    <div class="cb-metric">
      <div class="cb-row">
        {props.label}
        <Icon name={props.icon} />
      </div>
      <b class={props.tone}>{props.count}</b>
    </div>
  );
}
function LaunchForm(props: FleetProps) {
  const [id, setId] = createSignal(() => props.inventory.profiles[0]?.id ?? "");
  const profile = createMemo(() => props.inventory.profiles.find((x) => x.id === id()));
  const [os, setOs] = createSignal("");
  const [machine, setMachine] = createSignal("");
  const [attach, setAttach] = createSignal(false);
  const choose = (value: string) => {
    setId(value);
    setOs("");
    setMachine("");
  };
  const submit = () => {
    if (!profile() || props.pending) {
      return;
    }
    const choice = {
      profileId: id(),
      ...(os() ? { os: os() } : {}),
      ...(machine() ? { machineClass: machine() } : {}),
    };
    if (attach()) {
      void props.session({ action: "create", ...choice });
    } else {
      void props.dispatch(choice);
    }
  };
  return (
    <section class="cb-card cb-editor">
      <div class="cb-spread">
        <Heading title="Launch from profile" />
        <span class="cb-pill">This session</span>
      </div>
      <span class="cb-sub">
        Use a configured worker profile for this session. The provider may charge for compute.
      </span>
      <code class="cb-code">{props.target.sessionKey}</code>
      <form
        class="cb-form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div class="cb-grid">
          <label class="cb-field">
            Profile
            <select value={id()} onChange={(e) => choose(e.currentTarget.value)}>
              <For each={props.inventory.profiles}>
                {(item) => <option value={item.id}>{item.id}</option>}
              </For>
            </select>
          </label>
          <Show when={profile()?.operatingSystems?.length}>
            <label class="cb-field">
              Operating system
              <select
                value={os()}
                onChange={(e) => {
                  setOs(e.currentTarget.value);
                  setMachine("");
                }}
              >
                <option value="">Profile default</option>
                <For each={profile()?.operatingSystems}>
                  {(choice) => (
                    <option value={choice.id} disabled={Boolean(choice.disabledReason)}>
                      {choice.label}
                      {choice.disabledReason ? " · " + choice.disabledReason : ""}
                    </option>
                  )}
                </For>
              </select>
            </label>
          </Show>
          <Show when={profile()?.machines?.length}>
            <label class="cb-field">
              Machine class
              <select value={machine()} onChange={(e) => setMachine(e.currentTarget.value)}>
                <option value="">Profile default</option>
                <For each={profile()?.machines?.filter((x) => !os() || !x.os || x.os === os())}>
                  {(choice) => <option value={choice.id}>{choice.label}</option>}
                </For>
              </select>
            </label>
          </Show>
        </div>
        <Show when={props.host.connection.canAdmin}>
          <label class="cb-switch">
            <input
              type="checkbox"
              checked={attach()}
              onChange={(e) => setAttach(e.currentTarget.checked)}
            />
            Attach a temporary box instead of moving session work
          </label>
        </Show>
        <div class="cb-controls">
          <button class="cb-btn cb-primary" disabled={!profile() || props.pending} type="submit">
            {attach() ? "Attach box" : "Dispatch session"}
          </button>
        </div>
      </form>
    </section>
  );
}
function Attached(props: { row: Machine; send: FleetProps["session"]; pending: boolean }) {
  const [confirm, setConfirm] = createSignal(false);
  const [error, setError] = createSignal("");
  const action = (name: string, params: Params = {}) =>
    props.send({ action: name, environmentId: props.row.environmentId, ...params });
  return (
    <div class="cb-stack">
      <span class="cb-sub">Actions apply only to a box attached to this conversation.</span>
      <div class="cb-row">
        <Button label="Status" run={() => action("status")} disabled={props.pending} />
        <Button
          label="Stop"
          variant="cb-danger"
          run={() => setConfirm(true)}
          disabled={props.pending}
        />
      </div>
      <Show when={confirm()}>
        <div class="cb-row">
          <span>Stop this attached box?</span>
          <Button label="Cancel" run={() => setConfirm(false)} />
          <Button
            label="Stop attached box"
            variant="cb-danger"
            disabled={props.pending}
            run={() => {
              setConfirm(false);
              return action("stop");
            }}
          />
        </div>
      </Show>
      <form
        class="cb-row"
        onSubmit={(e) => {
          e.preventDefault();
          try {
            const argv = parseVector(scalar(new FormData(e.currentTarget).get("argv") ?? ""));
            if (!argv.length) {
              throw new Error("Enter a guest command.");
            }
            setError("");
            void action("exec", { argv });
          } catch (err) {
            setError(errorText(err));
          }
        }}
      >
        <input
          aria-label="Attached box command"
          name="argv"
          placeholder="Guest command"
          required
          autocomplete="off"
        />
        <button type="submit" class="cb-btn" disabled={props.pending}>
          Run on attached box
        </button>
      </form>
      <Show when={error()}>
        <Notice error message={error()} />
      </Show>
    </div>
  );
}

function Machines(props: FleetProps) {
  const [query, setQuery] = createSignal("");
  const [state, setState] = createSignal("");
  const [selected, setSelected] = createSignal<Machine>();
  const rows = () =>
    props.machines.filter(
      (row) =>
        (!state() || row.state === state()) &&
        [row.id, row.slug, row.name, row.provider, row.target, row.machineClass]
          .join(" ")
          .toLowerCase()
          .includes(query()),
    );
  const canManageWorkers = () =>
    !props.stale && props.host.connection.canAdmin && props.host.connection.canWrite;
  const canManageLeases = () =>
    !props.stale &&
    props.host.connection.canWrite &&
    (props.host.connection.canAdmin || props.ui.mode === "session");
  return (
    <section class="cb-card cb-leases">
      <div class="cb-toolbar">
        <Heading title={props.partial ? "Gateway workers only" : "Machines"} />
        <div class="cb-row">
          <Search label="Filter machines" onInput={setQuery} />
          <Show when={props.ui.mode !== "off" && props.ui.mode !== "guarded" && props.onProvider}>
            <label class="cb-row">
              <span class="cb-hint">Provider</span>
              <select
                aria-label="Provider"
                value={props.selectedProvider ?? ""}
                disabled={props.pending}
                onChange={(e) => props.onProvider?.(e.currentTarget.value)}
              >
                <option value="">Auto</option>
                <option value="__all__">All available</option>
                <For each={props.providers ?? []}>
                  {(provider) => <option value={provider}>{provider}</option>}
                </For>
              </select>
            </label>
          </Show>
          <select aria-label="Lease state" onChange={(e) => setState(e.currentTarget.value)}>
            <option value="">All states</option>
            <For each={[...new Set(props.machines.map((r) => r.state))].filter(Boolean)}>
              {(s) => <option value={s}>{s}</option>}
            </For>
          </select>
        </div>
      </div>
      <div class="cb-table">
        <Show when={rows().length}>
          <div class="cb-machine cb-labels">
            <span>Machine</span>
            <span>Provider / target</span>
            <span>State</span>
            <span>Lifetime</span>
          </div>
        </Show>
        <For
          each={rows()}
          fallback={
            <div class="cb-empty">
              <Icon name="crab" />
              <strong>
                {props.machines.length
                  ? "No matches"
                  : props.partial
                    ? "No visible Gateway workers"
                    : "No machines on lease"}
              </strong>
              <span>
                {props.machines.length
                  ? "Try another filter."
                  : props.inventory.profiles.length
                    ? "Launch from a profile to start a worker."
                    : "No active Crabbox machines are visible."}
              </span>
            </div>
          }
        >
          {(row) => (
            <>
              <button
                type="button"
                class="cb-machine cb-item"
                aria-label={"Manage " + (row.slug || row.name || row.id)}
                aria-expanded={row === selected() ? "true" : "false"}
                disabled={!row.id}
                onClick={() => setSelected(row === selected() ? undefined : row)}
              >
                <div class="cb-name">
                  <strong>{row.slug || row.name || row.id || "Unnamed"}</strong>
                  <code class="cb-code">{row.id}</code>
                </div>
                <div class="cb-name cb-provider">
                  <span>{row.environmentId ? "OpenClaw" : row.provider || "CLI"}</span>
                  <span class="cb-hint">
                    {[row.target, row.machineClass].filter(Boolean).join(" · ")}
                  </span>
                </div>
                <Status state={row.state || "unknown"} />
                <Deadline row={row} />
                <Icon name="arrow" />
              </button>
              <Show when={row === selected()}>
                <div class="cb-detail">
                  <div class="cb-row">
                    <code class="cb-code">{row.id}</code>
                    <Copy host={props.host} value={row.id} />
                  </div>
                  {row.environmentId ? (
                    <Show when={canManageWorkers()}>
                      <Show
                        when={row.attached}
                        fallback={
                          <span class="cb-hint">
                            Managed worker. Open its conversation to manage it.
                          </span>
                        }
                      >
                        <Attached row={row} send={props.session} pending={props.pending} />
                      </Show>
                    </Show>
                  ) : (
                    <Show when={canManageLeases()}>
                      <div class="cb-row">
                        <For each={leaseActions(props.ui.mode, row.state)}>
                          {(op) => (
                            <Button
                              label={op.charAt(0).toUpperCase() + op.slice(1)}
                              variant={op === "stop" ? "cb-danger" : "cb-small"}
                              run={() =>
                                props.ui.select(op, {
                                  id: row.id,
                                  ...(row.provider ? { provider: row.provider } : {}),
                                })
                              }
                            />
                          )}
                        </For>
                      </div>
                    </Show>
                  )}
                </div>
              </Show>
            </>
          )}
        </For>
      </div>
    </section>
  );
}
const shortcuts: [string, string, string, IconName][] = [
  ["run", "Run command", "Fresh box or existing lease", "commands"],
  ["doctor", "Check readiness", "CLI and provider checks", "health"],
  ["job list", "Project jobs", "Browse configured jobs", "clock"],
  ["cleanup", "Cleanup preview", "Find expired machines", "search"],
];
export function Fleet(props: FleetProps & { launch: boolean }) {
  return (
    <div class="cb-stack">
      <div class="cb-metrics">
        <Metric
          label={props.partial ? "Gateway workers" : "Leases"}
          count={props.machines.length}
          icon="fleet"
        />
        <Metric
          label="Active"
          count={props.machines.filter((r) => activeWorker(r.state)).length}
          icon="activity"
          tone="good"
        />
        <Metric
          label="Due in 15m"
          count={props.machines.filter((r) => expiry(r).soon).length}
          icon="clock"
          tone="warn"
        />
        <Metric label="Profiles" count={props.inventory.profiles.length} icon="cloud" />
      </div>
      <Show
        when={
          !props.stale &&
          props.launch &&
          props.inventory.profiles.length > 0 &&
          props.host.connection.canWrite
        }
      >
        <LaunchForm {...props} />
      </Show>
      <Machines {...props} />
      <div class="cb-spread">
        <span class="cb-section-label">
          {props.stale || props.ui.mode === "off" ? "Session inventory" : "Quick actions"}
        </span>
        <span class="cb-hint">Updated {new Date(props.updated).toLocaleTimeString()}</span>
      </div>
      <Show when={!props.stale && props.ui.mode !== "off"}>
        <div class="cb-quick">
          <For each={shortcuts}>
            {([action, label, desc, name]) => (
              <button
                type="button"
                class="cb-btn cb-tile"
                aria-label={label}
                disabled={props.pending}
                onClick={() => {
                  if (action === "doctor" || action === "job list") {
                    void props.ui.run({ action });
                  } else {
                    props.ui.select(action);
                  }
                }}
              >
                <Icon name={name} />
                <div class="cb-name">
                  <strong>{label}</strong>
                  <span class="cb-hint">
                    {action === "run" && props.ui.mode === "guarded" ? "Fresh box only" : desc}
                  </span>
                </div>
                <Icon name="arrow" />
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
export function Records(props: { ui: Control; tab: string; rows: Params[] }) {
  const [filter, setFilter] = createSignal("");
  const local = () => props.tab === "activity";
  const providers = () => props.tab === "providers";
  const matches = () =>
    props.rows.filter((row) =>
      [
        row.provider,
        row.category,
        row.kind,
        row.targets,
        row.id,
        row.slug,
        row.leaseId,
        row.action,
        row.operationId,
        row.state,
      ]
        .join(" ")
        .toLowerCase()
        .includes(filter()),
    );
  return (
    <section class="cb-stack">
      <div class="cb-toolbar">
        <Heading
          title={providers() ? "Providers" : local() ? "Activity" : "Run history"}
          count={matches().length}
        />
        <Search label={providers() ? "Search providers" : "Filter records"} onInput={setFilter} />
      </div>
      <span class="cb-sub">
        {providers()
          ? "Compiled CLI capabilities. Check readiness before launching."
          : local()
            ? "This session · 32 recent operations · 30 minute retention"
            : "Runs recorded by Crabbox"}
      </span>
      <div class={providers() ? "cb-providers" : "cb-card"}>
        <For each={matches()} fallback={<div class="cb-empty">No matching records.</div>}>
          {(row) => {
            const id = scalar(row.operationId ?? row.id ?? row.runId);
            return providers() ? (
              <button
                type="button"
                class="cb-btn cb-pcard"
                onClick={() => props.ui.select("providers describe", { provider: row.provider })}
              >
                <div class="cb-spread">
                  <strong>{scalar(row.provider)}</strong>
                  <Icon name="arrow" />
                </div>
                <span class="cb-sub">{scalar(row.category ?? row.kind ?? "Provider")}</span>
                <div class="cb-row">
                  <For each={Array.isArray(row.targets) ? row.targets : []}>
                    {(target) => <span class="cb-pill">{scalar(target)}</span>}
                  </For>
                </div>
              </button>
            ) : (
              <div class="cb-hist">
                <div class="cb-name">
                  <strong>{scalar(row.action ?? row.slug ?? row.leaseId ?? id)}</strong>
                  <code class="cb-code">{id}</code>
                </div>
                <div class="cb-name">
                  <Status state={scalar(row.state ?? "unknown")} />
                  <span class="cb-hint">
                    {row.startedAt
                      ? new Date(
                          typeof row.startedAt === "number" ? row.startedAt : scalar(row.startedAt),
                        ).toLocaleTimeString()
                      : ""}{" "}
                    {typeof row.code === "number" ? "Exit " + row.code : ""}
                  </span>
                </div>
                <div class="cb-row">
                  {local() ? (
                    <>
                      <Button
                        label="Output"
                        run={() => props.ui.run({ action: "get", operationId: id })}
                        variant="cb-small"
                      />
                      <Show when={row.state === "running"}>
                        <Button
                          label="Cancel"
                          variant="cb-danger"
                          run={() => props.ui.run({ action: "cancel", operationId: id })}
                        />
                      </Show>
                    </>
                  ) : (
                    <For each={["logs", "events", "results"]}>
                      {(op) => (
                        <Button
                          label={op}
                          variant="cb-small"
                          run={() => props.ui.select(op, { runId: id })}
                        />
                      )}
                    </For>
                  )}
                </div>
              </div>
            );
          }}
        </For>
      </div>
    </section>
  );
}
