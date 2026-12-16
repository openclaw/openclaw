import type { ControlUiHost, ControlUiViewContext } from "openclaw/plugin-sdk/control-ui";
import { vi } from "vitest";

export function createWorkboardTestHost() {
  const abort = new AbortController();
  const listeners = new Set<() => void>();
  const events = new Map<string, Set<(payload: unknown) => void>>();
  const connection = {
    connected: false,
    canRead: true,
    canWrite: true,
    canGrant: true,
    canAdmin: true,
    assistantAgentId: "main",
  };
  const registrations = new Map<string, unknown>();
  const register = (kind: string) => (entry: { id: string }) => {
    const key = `${kind}/${entry.id}`;
    registrations.set(key, entry);
    return () => {
      registrations.delete(key);
    };
  };
  const host: ControlUiHost = {
    apiVersion: 1,
    pluginId: "workboard",
    signal: abort.signal,
    basePath: "",
    locale: "en",
    redact: vi.fn((text) => text),
    connection,
    request: vi.fn(async () => ({}) as never),
    onEvent: (event, listener) => {
      let entries = events.get(event);
      if (!entries) {
        entries = new Set();
        events.set(event, entries);
      }
      entries.add(listener);
      return () => {
        entries.delete(listener);
      };
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    sessions: {
      rows: [],
      selectedKey: "main",
      normalizeKey: vi.fn((key) => key.trim().toLowerCase()),
      refresh: vi.fn(async () => undefined),
      observe: vi.fn<ControlUiHost["sessions"]["observe"]>((_query, listener) => {
        const publish = () =>
          listener({
            result: { sessions: [], hasMore: false, totalCount: 0 },
            loading: false,
            error: null,
          });
        publish();
        return { refresh: vi.fn(async () => publish()), dispose: vi.fn() };
      }),
      open: vi.fn(),
      create: vi.fn(async () => null),
      patch: vi.fn(async () => undefined),
    },
    agents: {
      rows: [],
      selectedId: "main",
      scopeId: null,
      defaultId: "main",
      select: vi.fn(),
      setScope: vi.fn((id) => {
        Object.assign(host.agents, { scopeId: id });
        for (const listener of listeners) {
          listener();
        }
      }),
      refresh: vi.fn(async () => undefined),
    },
    navigation: {
      openPage: vi.fn(),
      pageHref: ({ id, path, params }) =>
        `/${id}${path?.length ? `/${path.join("/")}` : params?.boardId ? `/${params.boardId}` : ""}`,
    },
    components: {
      resolveAppearanceColor: vi.fn(() => ""),
      mountDialog: () => {
        throw new Error("This test did not install DOM components");
      },
      mountAgentPicker: () => {
        throw new Error("This test did not install DOM components");
      },
      mountSelectPicker: () => {
        throw new Error("This test did not install DOM components");
      },
      mountAgentAvatar: () => {
        throw new Error("This test did not install DOM components");
      },
      mountAppearancePicker: () => {
        throw new Error("This test did not install DOM components");
      },
      mountAppearanceGlyph: () => {
        throw new Error("This test did not install DOM components");
      },
      mountSessionSummary: () => {
        throw new Error("This test did not install DOM components");
      },
      mountDashboard: () => {
        throw new Error("This test did not install DOM components");
      },
      mountDictationControl: () => {
        throw new Error("This test did not install DOM components");
      },
      mountComposerSessionControls: () => {
        throw new Error("This test did not install DOM components");
      },
      mountComposerSendAction: () => {
        throw new Error("This test did not install DOM components");
      },
      mountMarkdown: () => {
        throw new Error("This test did not install DOM components");
      },
    },
    ui: {
      showToast: vi.fn(),
      invalidate: vi.fn(),
      registerPage: register("page"),
      registerNavigation: register("navigation"),
      pinNavigation: vi.fn(),
      unpinNavigation: vi.fn(),
      isNavigationPinned: vi.fn(() => false),
      registerPanel: register("panel"),
      openPanel: vi.fn(),
      registerAction: register("action"),
      registerAccessory: register("accessory"),
      registerWidget: register("widget"),
      registerInlineView: register("inline"),
      registerNoticeView: register("notice"),
      registerReplacement: register("replacement"),
      selectReplacement: vi.fn(),
    },
  };
  return {
    host,
    connection,
    registrations,
    listeners,
    events,
    notify() {
      for (const listener of listeners) {
        listener();
      }
    },
    emit(event: string, payload: unknown) {
      for (const listener of events.get(event) ?? []) {
        listener(payload);
      }
    },
    dispose() {
      abort.abort();
      listeners.clear();
      events.clear();
    },
  };
}

export function createViewContext<T>(
  host: ControlUiHost,
  props: T,
  presented = true,
): ControlUiViewContext<T> {
  return { host, props, presented, signal: host.signal, mountDefault: () => () => undefined };
}
