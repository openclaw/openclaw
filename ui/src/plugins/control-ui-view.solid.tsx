import type { BoardGetParams } from "@openclaw/gateway-protocol";
import { insert, type JSX } from "@solidjs/web";
import {
  createContext,
  createRoot,
  createSignal,
  getOwner,
  lazyModule,
  onSettled,
  runWithOwner,
  Show,
  useContext,
} from "solid-js";
import type {
  ControlUiSurface,
  ControlUiSurfaceProps,
  ControlUiView,
  ControlUiViewContext,
} from "../../../src/plugin-sdk/control-ui.js";
import { formatUiError } from "../lib/format-error.ts";
import { useOptionalApplication } from "../lib/reactive/context.ts";
import { t } from "../lib/reactive/i18n.ts";
import { listen } from "../lib/reactive/listener.ts";
import { createParkedProjection } from "../lib/reactive/parked-projection.ts";
import { projectOwner } from "../lib/reactive/projection.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../lib/solid-bridge.ts";
import { ContentPresentation } from "../lib/solid/presentation.ts";
import type { ControlUiRegistration } from "./control-ui-capability.ts";
import { observeSolidBridgeProperties } from "./control-ui-properties.ts";
import type { PluginViewNavigation } from "./control-ui-scope.ts";

export const loadViewScope = lazyModule(() => import("./control-ui-scope.ts"));

export const PluginNavigation = createContext<PluginViewNavigation | null>(null);

type ViewKind =
  | "pages"
  | "panels"
  | "accessories"
  | "widgets"
  | "inlineViews"
  | "noticeViews"
  | "filePreviewRenderers"
  | "replacements";

type ViewRegistration = ControlUiRegistration<{ mount: ControlUiView<unknown> }>;
type PluginViewProps = {
  kind: ViewKind;
  contributionKey: string;
  surface: ControlUiSurface;
  props: unknown;
  mountDefaultView: ((target: HTMLElement) => () => void) | undefined;
  mountReplacementCompanion: ((target: HTMLElement) => () => void) | undefined;
  presented: boolean;
};
type PluginViewElement = SolidBridgeElement<
  PluginViewProps,
  { focus(options?: FocusOptions): void }
>;

function MountedContent(props: { mount?: (target: HTMLElement) => () => void }) {
  return (
    <Show when={props.mount} keyed>
      {(mount) => {
        let container!: HTMLDivElement;
        onSettled(() => mount(container));
        return <div style={{ display: "contents" }} ref={(element) => (container = element)} />;
      }}
    </Show>
  );
}

const views = new WeakMap<
  HTMLElement,
  { connected(): void; focus(options?: FocusOptions): void }
>();

function PluginViewContent(props: PluginViewProps, host: PluginViewElement) {
  const context = useOptionalApplication();
  const navigation = useContext(PluginNavigation) ?? undefined;
  const [error, setError] = createSignal("", { ownedWrite: true });
  const [mountGeneration, setMountGeneration] = createSignal(0, { ownedWrite: true });
  const [delegated, setDelegated] = createSignal(false, { ownedWrite: true });
  let registration: ViewRegistration | undefined;
  let mountAbort: AbortController | undefined;
  let composerGeneration = 0;
  let ownerChanged = false;
  let handle: ReturnType<ControlUiView<unknown>>;
  let viewContext: ControlUiViewContext<unknown> | undefined;
  let disposed = false;
  let pendingMount: (() => void) | undefined;
  const defaultContainers = new Map<HTMLElement, () => void>();
  host.style.display = "contents";
  const resolveRegistration = (): ViewRegistration | undefined => {
    const runtime = context?.plugins;
    const entry =
      host.kind === "replacements"
        ? runtime?.selectedReplacement(host.surface)
        : runtime
            ?.registrations(host.kind)
            .find((candidate) => candidate.key === host.contributionKey);
    // SAFETY: host renderers pair each registry kind/surface with its SDK props; this mount erases that pair.
    return entry as ViewRegistration | undefined;
  };
  registration = resolveRegistration();
  const [available, setAvailable] = createSignal(Boolean(registration));
  const unmount = () => {
    pendingMount = undefined;
    mountAbort?.abort();
    mountAbort = undefined;
    const previous = handle;
    handle = undefined;
    try {
      previous?.dispose?.();
    } catch (failure) {
      context?.plugins.reportError(registration?.pluginId ?? "host", failure);
    }
    for (const dispose of defaultContainers.values()) {
      dispose();
    }
    defaultContainers.clear();
    viewContext = undefined;
    if (!disposed) {
      setMountGeneration((generation) => generation + 1);
      setDelegated(false);
    }
  };
  const scheduleSync = observeSolidBridgeProperties(
    host,
    ["props", "presented", "kind", "contributionKey", "surface", "mountDefaultView"],
    (key, before, after) => {
      if (key === "presented") {
        composerGeneration += 1;
        return;
      }
      if (key === "kind" || key === "contributionKey" || key === "surface") {
        ownerChanged = true;
        mountAbort?.abort();
        return;
      }
      if (key !== "props") {
        return;
      }
      // SAFETY: the prior bridge value is a host-rendered SDK props record; page props may omit session identity.
      const previous = before as (Partial<BoardGetParams> & { toolCallId?: string }) | undefined;
      // SAFETY: the next bridge value follows the same host-rendered SDK props contract.
      const next = after as (Partial<BoardGetParams> & { toolCallId?: string }) | undefined;
      if (
        previous?.sessionKey !== next?.sessionKey ||
        previous?.agentId !== next?.agentId ||
        (host.kind === "inlineViews" && previous?.toolCallId !== next?.toolCallId)
      ) {
        ownerChanged = true;
        mountAbort?.abort();
      }
    },
    sync,
  );
  onSettled(() =>
    context?.plugins.subscribe(() => {
      const next = resolveRegistration();
      if (registration?.value !== next?.value || registration?.signal !== next?.signal) {
        ownerChanged = true;
        mountAbort?.abort();
      }
      scheduleSync();
    }),
  );
  const scopedProps = (signal: AbortSignal): unknown => {
    if (host.kind !== "replacements" || host.surface !== "composer") {
      return structuredClone(host.props);
    }
    // SAFETY: host renderers supply SDK composer props for the kind and surface checked above.
    const value = host.props as ControlUiSurfaceProps["composer"];
    const generation = composerGeneration;
    const check = () => {
      if (
        disposed ||
        !host.isConnected ||
        !host.presented ||
        generation !== composerGeneration ||
        signal.aborted ||
        registration?.signal.aborted
      ) {
        throw new Error("This plugin UI view has ended.");
      }
    };
    return {
      ...value,
      setDraft: (text: string) => {
        check();
        value.setDraft(text);
      },
      send: async () => {
        check();
        const result = await value.send();
        check();
        return result;
      },
      abort: value.abort
        ? () => {
            check();
            value.abort!();
          }
        : undefined,
    };
  };
  const fail = (failure: unknown) => {
    const pluginId = registration?.pluginId ?? "host";
    const page = host.kind === "pages" ? registration?.signal : undefined;
    unmount();
    setError(formatUiError(failure));
    if (page) {
      context?.plugins.reportError(pluginId, failure, page);
    } else {
      context?.plugins.reportError(pluginId, failure);
    }
  };
  const update = () => {
    if (!mountAbort || !viewContext || !registration || !handle?.update) {
      return;
    }
    try {
      viewContext = {
        ...viewContext,
        props: scopedProps(mountAbort.signal),
        presented: host.presented,
      };
      handle.update(viewContext);
    } catch (failure) {
      fail(failure);
    }
  };
  function sync() {
    if (!host.isConnected) {
      return;
    }
    const next = resolveRegistration();
    if (
      registration?.value !== next?.value ||
      registration?.signal !== next?.signal ||
      ownerChanged
    ) {
      ownerChanged = false;
      unmount();
      registration = next;
      setAvailable(Boolean(next));
      setError("");
    }
    update();
  }
  const mount = (container: HTMLElement) => {
    if (!host.isConnected || disposed || !registration || registration.signal.aborted) {
      return;
    }
    const abort = new AbortController();
    mountAbort = abort;
    listen(registration.signal, "abort", unmount, { once: true, signal: abort.signal });
    try {
      const scope = loadViewScope.peek();
      if (!scope) {
        throw new Error("Plugin UI activation has not loaded the view host.");
      }
      viewContext = {
        reportError: (failure) => {
          if (mountAbort === abort && !abort.signal.aborted && host.isConnected && !disposed) {
            fail(failure);
          }
        },
        host: scope.scopeControlUiHost(
          registration.host,
          abort.signal,
          () => host.isConnected,
          navigation,
        ),
        signal: abort.signal,
        props: scopedProps(abort.signal),
        presented: host.presented,
        mountDefault: (target) => {
          if (!host.isConnected || abort.signal.aborted) {
            throw new Error("This plugin UI view has ended.");
          }
          defaultContainers.get(target)?.();
          const dispose = host.mountDefaultView?.(target) ?? (() => {});
          defaultContainers.set(target, dispose);
          setDelegated(true);
          return () => {
            if (defaultContainers.get(target) !== dispose) {
              return;
            }
            defaultContainers.delete(target);
            dispose();
            if (!disposed) {
              setDelegated(defaultContainers.size > 0);
            }
          };
        },
      };
      const mounted = registration.value.mount(container, viewContext);
      if (abort.signal.aborted) {
        mounted?.dispose?.();
      } else {
        handle = mounted;
      }
    } catch (failure) {
      fail(failure);
    }
  };
  function ViewRoot() {
    const viewOwner = getOwner();
    let container!: HTMLDivElement;
    onSettled(() => {
      pendingMount = () => {
        pendingMount = undefined;
        runWithOwner(viewOwner, () => mount(container));
      };
      if (host.isConnected) {
        pendingMount();
      }
    });
    return (
      <div
        data-plugin-view-root
        style={
          props.kind === "filePreviewRenderers"
            ? {
                position: "relative",
                flex: "1 1 0",
                width: "100%",
                height: "100%",
                "min-width": 0,
                "min-height": 0,
                overflow: "auto",
                background: "var(--panel)",
              }
            : { display: "contents" }
        }
        ref={(element) => {
          container = element;
        }}
      />
    );
  }
  onSettled(() => {
    views.set(host, {
      connected: () => pendingMount?.(),
      focus(options) {
        if (handle?.focus) {
          handle.focus();
        } else {
          const input = host.querySelector<HTMLElement>("textarea, input, [contenteditable=true]");
          if (input) {
            input.focus(options);
          } else {
            HTMLElement.prototype.focus.call(host, options);
          }
        }
      },
    });
    return () => {
      disposed = true;
      unmount();
      views.delete(host);
    };
  });
  return (
    <>
      <Show when={error()}>
        <div class="card" role="alert">
          {error()}
          <button class="btn btn--sm" onClick={() => setError("")}>
            {t("pluginUi.retryView")}
          </button>
        </div>
      </Show>
      <Show
        when={available() && !error()}
        fallback={<MountedContent mount={props.mountDefaultView} />}
      >
        <Show when={!delegated()}>
          <MountedContent mount={props.mountReplacementCompanion} />
        </Show>
        <Show when={mountGeneration() + 1} keyed>
          {(_generation) => <ViewRoot />}
        </Show>
      </Show>
    </>
  );
}

export const PluginView = defineSolidBridge<
  PluginViewProps,
  { focus(options?: FocusOptions): void }
>("openclaw-plugin-view", PluginViewContent, {
  properties: {
    kind: { default: "replacements", attribute: false },
    contributionKey: { default: "", attribute: false },
    surface: { default: "workspace", attribute: false },
    props: { default: {}, attribute: false },
    mountDefaultView: { default: undefined, attribute: false },
    mountReplacementCompanion: { default: undefined, attribute: false },
    presented: { default: true, type: Boolean },
  },
  connected: (host) => views.get(host)?.connected(),
  methods: { focus: (host, options) => views.get(host)?.focus(options) },
});

export function PluginSurface<S extends ControlUiSurface>(props: {
  surface: S;
  props: ControlUiSurfaceProps[S];
  renderDefault: () => JSX.Element;
  renderCompanion?: () => JSX.Element;
  presented?: boolean;
  enabled?: boolean;
  replacementRef?: (element: HTMLElement) => void | (() => void);
}) {
  const owner = getOwner();
  const context = useOptionalApplication();
  const runtime = context && projectOwner(context.plugins, (source) => source);
  const contentPresented = useContext(ContentPresentation);
  const presented = () => (props.presented ?? true) && contentPresented();
  const selected = createParkedProjection(
    () =>
      props.enabled === false ? undefined : runtime?.read().selectedReplacement(props.surface),
    presented,
  );
  const mount = (target: HTMLElement, view: () => JSX.Element) =>
    runWithOwner(owner, () =>
      createRoot((dispose) => {
        const start = document.createComment("plugin-default-start");
        const end = document.createComment("plugin-default-end");
        target.append(start, end);
        insert(target, view(), end);
        return () => {
          dispose();
          while (start.nextSibling && start.nextSibling !== end) {
            target.removeChild(start.nextSibling);
          }
          start.remove();
          end.remove();
        };
      }),
    );
  function DefaultView() {
    return <span style={{ display: "contents" }}>{props.renderDefault()}</span>;
  }
  const mountDefault = (target: HTMLElement) => mount(target, DefaultView);
  const mountCompanion = (target: HTMLElement) =>
    mount(target, () => <>{props.renderCompanion?.()}</>);
  function ReplacementView() {
    let host!: HTMLElement;
    onSettled(() => props.replacementRef?.(host));
    return (
      <PluginView
        ref={(element) => {
          host = element;
        }}
        data-plugin-composer={props.surface === "composer" ? "" : undefined}
        surface={props.surface}
        props={props.props}
        presented={presented()}
        mountDefaultView={mountDefault}
        mountReplacementCompanion={mountCompanion}
      />
    );
  }
  return (
    <Show when={selected()} fallback={props.renderDefault()}>
      <ReplacementView />
    </Show>
  );
}

export function PluginContribution(props: {
  kind: Exclude<ViewKind, "replacements">;
  contributionKey: string;
  props: unknown;
  presented?: boolean;
}) {
  return (
    <PluginView
      kind={props.kind}
      contributionKey={props.contributionKey}
      props={props.props}
      presented={props.presented ?? true}
    />
  );
}

declare global {
  interface HTMLElementTagNameMap {
    "openclaw-plugin-view": PluginViewElement;
  }
}
