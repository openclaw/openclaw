/** @jsxImportSource @solidjs/web */

import { render } from "@solidjs/web";
import {
  defineControlUiPlugin,
  type ControlUiHost,
  type ControlUiView,
} from "openclaw/plugin-sdk/control-ui";
import { untrack, createSignal, For, onSettled, Show } from "solid-js";
import {
  leaseView,
  parseFailedProvider,
  planCommand,
  record,
  scalar,
  type Machine,
} from "../console-shared.js";
import { activityForSession, type ToolActivity } from "./auto-panel.js";
import {
  boundTarget,
  collection,
  collectionPayload,
  dispatchProfile,
  listAvailableLeases,
  loadMachines,
  mergeMachines,
  submitSession,
  type Inventory,
  type Launch,
  type Params,
  type Target,
} from "./client.js";
import { Editor, type Control } from "./editor.js";
import { Button, Icon, Mini, Notice, Result, errorText, type IconName } from "./elements.js";
import { Fleet, Records } from "./fleet.js";
import { createPanelTrigger, submitCli } from "./host.js";
import "./style.css";

const sections: [string, string, IconName][] = [
  ["fleet", "Fleet", "fleet"],
  ["commands", "Commands", "commands"],
  ["history", "History", "clock"],
  ["providers", "Providers", "cloud"],
  ["activity", "Activity", "activity"],
];
type Variant = "page" | "panel" | "widget";
type Loaded = {
  inventory: Inventory;
  machines: Machine[];
  rows: Params[];
  updated: number;
  note?: string;
  fleetFailure?: string;
};
const emptyState: Loaded = {
  inventory: { machines: [], profiles: [] },
  machines: [],
  rows: [],
  updated: 0,
};

function Console(props: {
  host: ControlUiHost;
  target: Target;
  variant: Variant;
  tab: string;
  signal: AbortSignal;
  presented: () => boolean;
  activity?: { current: () => ToolActivity | undefined };
  sessionId?: string;
  lifecycleRevision?: string;
}) {
  const { host, target, variant, signal, tab: firstTab } = untrack(() => props);
  const page = variant === "page",
    widget = variant === "widget";
  const [tab, setTab] = createSignal(firstTab);
  const [view, setView] = createSignal<Loaded>(emptyState);
  const [live, setLive] = createSignal(widget);
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal("");
  const [pending, setPending] = createSignal(false);
  const [result, setResult] = createSignal<Params>();
  const [selection, setSelection] = createSignal<Params>({ action: "run" });
  const [launch, setLaunch] = createSignal(false);
  const [mode, setMode] = createSignal("off");
  const [version, setVersion] = createSignal("");
  const [pinned, setPinned] = createSignal(host.ui.isNavigationPinned("fleet"));
  const [selectedProvider, setSelectedProvider] = createSignal("");
  const [providers, setProviders] = createSignal<string[]>([]);
  const mergeKnownProviders = (next: readonly (string | undefined)[]) => {
    setProviders((previous) => {
      const merged = [...previous];
      const seen = new Set(merged);
      for (const item of next) {
        if (item && !seen.has(item)) {
          seen.add(item);
          merged.push(item);
        }
      }
      return merged;
    });
  };
  let currentTab = firstTab;
  let root: HTMLDivElement | undefined;
  let resultNode: HTMLDivElement | undefined;
  let generation = 0,
    command = 0,
    closed = false,
    busy = false,
    fetching = false;
  let follow: ReturnType<typeof setTimeout> | undefined;
  const current = () => !closed && !signal.aborted;
  const request = host.request;
  const cli = (input: Params) => submitCli(request, target, input);
  const ui: Control = {
    mode: "off",
    current,
    call: cli,
    select,
    run: (input) =>
      execute(() =>
        input.preview && ui.mode === "off"
          ? Promise.resolve({ ...planCommand(input), preview: true })
          : cli(input),
      ),
  };
  const direct = () => mode() !== "off";
  const canLaunch = () =>
    !view().fleetFailure &&
    host.connection.canWrite &&
    Boolean(target.sessionKey) &&
    view().inventory.profiles.length > 0;

  async function discover() {
    if ((!host.connection.canAdmin && !host.connection.canWrite) || !target.sessionKey) {
      return;
    }
    try {
      const info = await cli({ action: "catalog", limit: 1 });
      if (!current() || typeof info.mode !== "string") {
        return;
      }
      ui.mode = info.mode;
      ui.provider = typeof info.provider === "string" ? info.provider : undefined;
      if (ui.provider) {
        mergeKnownProviders([ui.provider]);
      }
      setMode(info.mode);
      if (!widget) {
        const reply = await cli({ action: "version" });
        if (current()) {
          setVersion(
            scalar(reply.stdout ?? "")
              .trim()
              .slice(0, 32),
          );
        }
      }
    } catch {
      if (current() && ui.mode !== "off") {
        setVersion("CLI offline");
      }
    }
  }
  async function load(requested = currentTab, quiet = false) {
    const next = ui.mode === "off" && requested !== "commands" ? "fleet" : requested;
    const id = ++generation;
    if (next !== currentTab) {
      setView((previous) => ({ ...previous, rows: [] }));
    }
    currentTab = next;
    setTab(next);
    setError("");
    if (!quiet) {
      setLoading(next !== "commands");
      if (root) {
        root.scrollTop = 0;
      }
    }
    fetching = true;
    try {
      if (next === "commands") {
        return;
      }
      let data: Loaded;
      if (next === "fleet") {
        const inventory = await loadMachines(
          request,
          host.connection.canAdmin && host.connection.canWrite ? target : undefined,
          props.sessionId,
        );
        let machines: Machine[] = inventory.machines;
        let note = "";
        if (current() && id === generation && ui.mode !== "off") {
          const chosen = selectedProvider();
          const scopedUi = { ...ui, current: () => current() && id === generation };
          try {
            let rows: Params[];
            let listedProviders: string[] | undefined;
            if (chosen === "__all__") {
              const all = await listAvailableLeases(scopedUi, { signal });
              if (!all) {
                throw new Error("No available Crabbox providers returned leases.");
              }
              rows = all.rows;
              listedProviders = all.providers;
            } else {
              const payload = await collectionPayload(
                scopedUi,
                { action: "list", ...(chosen ? { provider: chosen } : {}) },
                "leases",
              );
              rows = payload.rows;
              listedProviders = payload.providers;
            }
            if (current() && id === generation) {
              const leases = rows.map(leaseView);
              machines = mergeMachines(inventory.machines, leases);
              mergeKnownProviders([
                ...(listedProviders ?? []),
                ...leases.map((lease) => lease.provider),
                ...(chosen && chosen !== "__all__" ? [chosen] : []),
              ]);
            }
          } catch (e) {
            if (
              !chosen &&
              !ui.provider &&
              ui.mode !== "guarded" &&
              current() &&
              id === generation
            ) {
              let fallback: { rows: Params[]; providers: string[] } | undefined;
              try {
                fallback = await listAvailableLeases(scopedUi, {
                  exclude: [parseFailedProvider(errorText(e))],
                  signal,
                });
              } catch {
                fallback = undefined;
              }
              if (fallback && current() && id === generation) {
                const leases = fallback.rows.map(leaseView);
                machines = mergeMachines(inventory.machines, leases);
                mergeKnownProviders([
                  ...fallback.providers,
                  ...leases.map((lease) => lease.provider),
                ]);
              } else {
                note = errorText(e);
              }
            } else {
              note = errorText(e);
            }
          }
        }
        data = { machines, inventory, note, rows: [], updated: Date.now() };
      } else {
        const rows = await collection(
          ui,
          next === "history"
            ? { action: "history", limit: 50 }
            : { action: next === "providers" ? "providers" : "recent" },
          next === "history" ? "runs" : next === "providers" ? "providers" : "operations",
        );
        data = { ...view(), rows };
      }
      if (current() && id === generation) {
        setView(data);
      }
    } catch (e) {
      if (current() && id === generation) {
        if (next === "fleet") {
          setLaunch(false);
          setView((previous) => ({
            ...previous,
            fleetFailure: errorText(e) || "Retry the request.",
          }));
        } else {
          setError(errorText(e));
        }
      }
    } finally {
      if (current() && id === generation) {
        fetching = false;
        setLoading(false);
      }
    }
  }
  function reset() {
    ++command;
    clearTimeout(follow);
    setResult(undefined);
    setError("");
    setLaunch(false);
  }
  function navigate(next: string) {
    if (!busy) {
      reset();
      void load(next);
    }
  }
  function select(action: string, seed: Params = {}) {
    if (busy) {
      return;
    }
    setSelection({ action, ...seed });
    navigate("commands");
  }
  async function execute(run: () => Promise<Params>) {
    if (!current() || busy) {
      return;
    }
    busy = true;
    const id = ++command;
    clearTimeout(follow);
    setResult(undefined);
    setPending(true);
    setError("");
    const valid = () => id === command && current();
    function display(value: Params) {
      if (!valid()) {
        return;
      }
      setResult(value);
      if (value.state === "running" && typeof value.operationId === "string") {
        const refresh = async () => {
          if (!valid()) {
            return;
          }
          if (!props.presented() || document.visibilityState === "hidden") {
            follow = setTimeout(() => void refresh(), 1500);
            return;
          }
          try {
            display(await cli({ action: "get", operationId: value.operationId }));
          } catch (e) {
            if (valid()) {
              setError(errorText(e));
            }
          }
        };
        follow = setTimeout(() => void refresh(), 1200);
      }
    }
    try {
      const value = await run();
      display(value);
      if (valid()) {
        onSettled(() => {
          resultNode?.scrollIntoView({ block: "nearest" });
        });
      }
    } catch (e) {
      if (valid()) {
        setError(errorText(e));
      }
    } finally {
      busy = false;
      if (valid()) {
        setPending(false);
      }
    }
  }
  async function launchProfile(choice: Launch) {
    const inventory = view().inventory;
    await execute(async () => ({
      action: "Dispatch session",
      data: await dispatchProfile(request, target, inventory, choice),
    }));
  }
  const session = (input: Params) => execute(() => submitSession(request, target, input));
  function pin() {
    if (host.ui.isNavigationPinned("fleet")) {
      host.ui.unpinNavigation("fleet");
    } else {
      host.ui.pinNavigation("fleet");
    }
    setPinned(host.ui.isNavigationPinned("fleet"));
  }
  function jump() {
    try {
      if (page) {
        host.ui.openPanel("console", target);
      } else {
        host.navigation.openPage({ id: "fleet", params: { tab: currentTab } });
      }
    } catch (e) {
      setError(errorText(e));
    }
  }
  onSettled(() => {
    void discover().then(() => {
      if (current()) {
        void load();
      }
    });
    const timer = setInterval(() => {
      if (
        !live() ||
        !props.presented() ||
        busy ||
        fetching ||
        currentTab === "commands" ||
        document.visibilityState === "hidden" ||
        root?.querySelector('input:focus,select:focus,[aria-expanded="true"]') ||
        Array.from(
          root?.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input,select") ?? [],
        ).some((field) => field.getAttribute("aria-label") !== "Provider" && field.value)
      ) {
        return;
      }
      void load(currentTab, true);
    }, 15000);
    return () => {
      closed = true;
      clearTimeout(follow);
      clearInterval(timer);
    };
  });
  const note = () => view().note;
  const reload = () => {
    if (!fetching) {
      void load();
    }
  };
  const providerLabel = () => {
    const chosen = selectedProvider();
    if (chosen === "__all__") {
      return "All available";
    }
    if (chosen) {
      return chosen;
    }
    if (ui.provider) {
      return ui.provider;
    }
    const list = providers();
    if (list.length === 1) {
      return list[0];
    }
    if (list.length > 1) {
      return list[0] + " +" + (list.length - 1);
    }
    return "CLI default";
  };
  const modeLabel = () =>
    mode() === "session"
      ? "Session"
      : mode() === "review"
        ? "Approval required"
        : mode() === "guarded"
          ? "Guarded"
          : "Read only";
  const selectProvider = (next: string) => {
    setSelectedProvider(next);
    void load("fleet");
  };
  const output = () => result();
  const status = () =>
    activityForSession(props.activity?.current(), {
      ...target,
      sessionId: props.sessionId,
      lifecycleRevision: props.lifecycleRevision,
    });
  return (
    <div
      ref={(el) => {
        root = el;
      }}
      class={"cbx cb-" + variant}
    >
      <div class={widget ? "cb-stack" : "cb-shell"}>
        <Show when={!widget}>
          <div class="cb-header">
            <div class="cb-row cb-brand">
              <div class="cb-logo">
                <Icon name="crab" />
              </div>
              <div class="cb-name">
                <div class="cb-row">
                  <h1>Crabbox</h1>
                  <Show when={version()}>
                    <span class="cb-pill cb-version">{version()}</span>
                  </Show>
                </div>
                <div class="cb-row cb-meta">
                  {direct() ? providerLabel() + " · " + modeLabel() : "Session workers"}
                </div>
              </div>
            </div>
            <div class="cb-row">
              <Show when={tab() !== "commands"}>
                <Button
                  label="Auto"
                  variant="cb-small"
                  pressed={live()}
                  run={() => setLive(!live())}
                />
                <Button
                  label="Refresh"
                  icon="refresh"
                  iconOnly
                  run={reload}
                  disabled={loading() || pending()}
                />
              </Show>
              <Button
                label={page ? "Open chat panel" : "Open full console"}
                iconOnly
                icon={page ? "panel" : "external"}
                run={jump}
              />
              <Show when={page}>
                <Button
                  iconOnly
                  icon="pin"
                  label={pinned() ? "Unpin Crabbox from sidebar" : "Pin Crabbox to sidebar"}
                  pressed={pinned()}
                  run={pin}
                />
              </Show>
              <Show when={canLaunch()}>
                <Button
                  label="Launch from profile"
                  variant="cb-primary"
                  icon="plus"
                  disabled={pending()}
                  run={() => {
                    if (currentTab !== "fleet") {
                      navigate("fleet");
                    }
                    setLaunch(!launch());
                  }}
                />
              </Show>
              <Show when={direct() && mode() !== "guarded"}>
                <Button
                  label="New lease"
                  variant={canLaunch() ? "" : "cb-primary"}
                  icon="plus"
                  disabled={pending()}
                  run={() => select("warmup")}
                />
              </Show>
            </div>
          </div>
          <nav class="cb-tabs" aria-label="Crabbox sections">
            <For
              each={sections.filter(([key]) => direct() || key === "fleet" || key === "commands")}
            >
              {([key, label, icon]) => (
                <Button
                  label={label}
                  icon={icon}
                  variant="cb-tab"
                  pressed={tab() === key}
                  run={() => navigate(key)}
                  disabled={pending()}
                />
              )}
            </For>
          </nav>
        </Show>
        <div class="cb-stack cb-body">
          <Show when={status()}>
            {(value) => (
              <div class="cb-spread cb-card cb-note" role="status">
                <code class="cb-code">{value().name}</code>
                <span class="cb-pill">{value().state}</span>
              </div>
            )}
          </Show>
          <Show when={error()}>
            <Notice message={error()} error />
            <Button label="Dismiss" run={() => setError("")} />
          </Show>
          <Show when={tab() === "fleet" && !loading() && view().fleetFailure}>
            <Notice
              error
              message={
                "Inventory unavailable: " +
                view().fleetFailure +
                (view().updated
                  ? " Showing last successful snapshot from " +
                    new Date(view().updated).toLocaleTimeString() +
                    "."
                  : "")
              }
            />
            <Button label="Retry inventory" run={reload} disabled={pending()} />
          </Show>
          <Show
            when={loading()}
            fallback={
              <Show
                when={widget}
                fallback={
                  <>
                    <Show when={tab() === "fleet" && view().updated > 0}>
                      <Show when={note()}>
                        <Notice error message={"CLI inventory unavailable: " + note()} />
                      </Show>
                      <Fleet
                        partial={Boolean(note())}
                        stale={Boolean(view().fleetFailure)}
                        inventory={view().inventory}
                        machines={view().machines}
                        updated={view().updated}
                        ui={ui}
                        host={host}
                        target={target}
                        launch={launch()}
                        dispatch={launchProfile}
                        pending={pending()}
                        session={session}
                        providers={providers()}
                        selectedProvider={selectedProvider()}
                        onProvider={selectProvider}
                      />
                    </Show>
                    <Show when={tab() === "commands"}>
                      <Editor ui={ui} selection={selection()} pending={pending()} />
                    </Show>
                    <Show when={tab() !== "fleet" && tab() !== "commands"}>
                      <Records ui={ui} tab={tab()} rows={view().rows} />
                    </Show>
                    <Show when={pending()}>
                      <span role="status">Waiting for Crabbox…</span>
                    </Show>
                    <Show when={output()}>
                      {(value) => (
                        <div
                          ref={(el) => {
                            resultNode = el;
                          }}
                          class="cb-card cb-editor"
                        >
                          <Result
                            result={value()}
                            host={host}
                            next={(offset) =>
                              void ui.run({
                                action: "get",
                                operationId: value().operationId,
                                offset,
                              })
                            }
                            cancel={(operationId) => void ui.run({ action: "cancel", operationId })}
                          />
                        </div>
                      )}
                    </Show>
                  </>
                }
              >
                <Show when={note()}>
                  <Notice message={scalar(note())} error />
                </Show>
                <Show when={view().updated > 0 && (!note() || view().machines.length > 0)}>
                  <Mini
                    rows={view().machines}
                    total={view().machines.length}
                    capturedAt={view().updated}
                    host={host}
                  />
                </Show>
              </Show>
            }
          >
            <span role="status">Loading Crabbox…</span>
          </Show>
        </div>
      </div>
    </div>
  );
}

function mount<T extends object>(
  variant: Variant,
  bound: (props: T) => Target | undefined,
  tab?: (props: T) => string,
  activity?: { current: () => ToolActivity | undefined },
): ControlUiView<T> {
  return (container, initialContext) => {
    let context = initialContext;
    let key: string | undefined;
    let dispose: (() => void) | undefined;
    function sync() {
      const { host, signal } = context;
      if (signal.aborted) {
        return;
      }
      const target = boundTarget(host, bound(context.props));
      const requested = tab?.(context.props);
      const initial = sections.find(([id]) => id === requested)?.[0] ?? "fleet";
      const { sessionId, lifecycleRevision } =
        host.sessions.rows.find((row) => row.key === target.sessionKey) ?? {};
      const identity = JSON.stringify([
        target,
        sessionId,
        lifecycleRevision,
        initial,
        host.connection.connected,
        host.connection.canRead,
        host.connection.canWrite,
        host.connection.canAdmin,
      ]);
      if (identity === key) {
        return;
      }
      key = identity;
      dispose?.();
      dispose = render(
        () =>
          host.connection.connected && host.connection.canRead ? (
            <Console
              host={host}
              signal={signal}
              target={target}
              sessionId={sessionId}
              lifecycleRevision={lifecycleRevision}
              variant={variant}
              tab={initial}
              presented={() => context.presented}
              activity={activity}
            />
          ) : (
            <div class="cbx">
              <Notice
                message={
                  host.connection.connected
                    ? "Gateway read access is required."
                    : "Connect to the Gateway to view Crabbox."
                }
              />
            </div>
          ),
        container,
      );
    }
    const unsubscribe = initialContext.host.subscribe(sync);
    sync();
    return {
      update(next) {
        context = next;
        sync();
      },
      dispose() {
        unsubscribe();
        dispose?.();
      },
    };
  };
}

export default defineControlUiPlugin({
  id: "crabbox",
  activate(host) {
    const label = "Crabbox";
    const [latest, report] = createSignal<ToolActivity>();
    const registrations = [
      host.ui.registerAccessory(createPanelTrigger(report)),
      host.ui.registerPage({
        id: "fleet",
        label,
        mount: mount<Readonly<Record<string, string>>>(
          "page",
          () => undefined,
          (p) => p.tab ?? "fleet",
        ),
      }),
      host.ui.registerNavigation({
        id: "fleet",
        label,
        page: { id: "fleet" },
        actions: [
          {
            id: "commands",
            label: "Browse commands",
            run: () => host.navigation.openPage({ id: "fleet", params: { tab: "commands" } }),
          },
        ],
      }),
      host.ui.registerPanel({
        id: "console",
        label,
        icon: "terminal",
        mount: mount<Target>(
          "panel",
          (p) => ({ agentId: p.agentId, sessionKey: p.sessionKey }),
          undefined,
          { current: latest },
        ),
      }),
      host.ui.registerAction({
        id: "leases",
        label,
        placement: "session",
        icon: "terminal",
        resolve: () => ({ hidden: !host.connection.canRead }),
        run: ({ sessionKey, agentId }) => host.ui.openPanel("console", { sessionKey, agentId }),
      }),
      host.ui.registerWidget({
        id: "fleet",
        label: "Crabbox fleet",
        mount: mount<Target>("widget", (p) => ({ agentId: p.agentId, sessionKey: p.sessionKey })),
      }),
      host.ui.registerInlineView({
        id: "snapshot",
        version: 1,
        mount(container, { props, host: viewHost }) {
          const data = record(props.payload) ? props.payload : {};
          const rows = Array.isArray(data.leases) ? data.leases.filter(record).map(leaseView) : [];
          const dispose = render(
            () => (
              <div class="cbx cb-inline">
                <Mini
                  host={viewHost}
                  rows={rows}
                  total={Number(data.total ?? rows.length)}
                  capturedAt={Number(data.capturedAt) || undefined}
                />
              </div>
            ),
            container,
          );
          return { dispose };
        },
      }),
    ];
    return () => {
      for (const dispose of registrations.toReversed()) {
        dispose();
      }
    };
  },
});
