import type { ControlUiHost } from "../../../src/plugin-sdk/control-ui.js";
import { listen } from "../lib/reactive/listener.ts";

export type PluginViewNavigation = {
  sessionKey: string;
  openPage: ControlUiHost["navigation"]["openPage"];
  openPanel: ControlUiHost["ui"]["openPanel"];
};

export function scopeControlUiHost(
  host: ControlUiHost,
  signal: AbortSignal,
  isCurrent?: () => boolean,
  navigation?: PluginViewNavigation,
): ControlUiHost {
  const active = () => !signal.aborted && !host.signal.aborted && (isCurrent?.() ?? true);
  const check = () => {
    if (!active()) {
      throw new Error("This plugin UI view has ended.");
    }
  };
  const bindCallback =
    <Args extends unknown[]>(listener: (...args: Args) => void) =>
    (...args: Args) => {
      if (active()) {
        listener(...args);
      }
    };
  const disposers = new Set<() => void>();
  const keep = (dispose: () => void) => {
    if (!active()) {
      dispose();
      check();
    }
    const stop = () => {
      if (disposers.delete(stop)) {
        dispose();
      }
    };
    disposers.add(stop);
    return stop;
  };
  const checkCompletion = (result: unknown) =>
    result instanceof Promise
      ? result.then((next) => {
          check();
          return next;
        })
      : result;
  listen(
    signal,
    "abort",
    () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch (error) {
          console.error("[openclaw] plugin UI cleanup failed", error);
        }
      }
      disposers.clear();
    },
    { once: true },
  );
  const services = <T extends object>(
    source: T,
    callbackArguments: Readonly<Partial<Record<PropertyKey, number>>> = {},
    overrides?: Partial<T>,
    disposeHandle?: () => void,
  ): T =>
    new Proxy(source, {
      get(target, property, receiver) {
        if (property === "dispose" && disposeHandle) {
          return disposeHandle;
        }
        check();
        const service = overrides && Object.hasOwn(overrides, property) ? overrides : target;
        const value = Reflect.get(service, property, receiver) as unknown;
        if (typeof value !== "function") {
          return value;
        }
        return (...args: unknown[]) => {
          check();
          const callbackIndex = callbackArguments[property];
          if (callbackIndex !== undefined) {
            const callback = args[callbackIndex];
            if (typeof callback === "function") {
              args[callbackIndex] = bindCallback((...values: unknown[]) =>
                Reflect.apply(callback, undefined, values),
              );
            }
          }
          const result: unknown = Reflect.apply(value, target, args);
          if (typeof result === "function") {
            return keep(() => result());
          }
          if (
            result &&
            typeof result === "object" &&
            "dispose" in result &&
            typeof result.dispose === "function"
          ) {
            const dispose = result.dispose;
            const stop = keep(() => dispose.call(result));
            return services(result, {}, undefined, stop);
          }
          return checkCompletion(result);
        };
      },
    });
  return {
    ...host,
    signal,
    get connection() {
      check();
      return host.connection;
    },
    get locale() {
      check();
      return host.locale;
    },
    get recoveryStorage() {
      check();
      const storage = host.recoveryStorage;
      return storage ? services(storage) : storage;
    },
    request: async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
      check();
      const result = await host.request<T>(method, params);
      check();
      return result;
    },
    onEvent: (name, listener) => {
      check();
      return keep(host.onEvent(name, bindCallback(listener)));
    },
    subscribe: (listener) => {
      check();
      return keep(host.subscribe(bindCallback(listener)));
    },
    sessions: services(
      host.sessions,
      { observe: 1 },
      navigation && { selectedKey: navigation.sessionKey },
    ),
    agents: services(host.agents),
    navigation: services(host.navigation, {}, navigation && { openPage: navigation.openPage }),
    dock: host.dock ? services(host.dock) : undefined,
    ui: services(host.ui, {}, navigation && { openPanel: navigation.openPanel }),
    components: services(host.components),
  };
}
