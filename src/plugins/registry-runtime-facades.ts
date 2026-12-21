import type { PluginRuntime } from "./runtime/types.js";

function createRuntimeFacade<T extends { [K in keyof T]: (...args: never[]) => unknown }>(
  invoke: <TResult>(run: () => TResult) => TResult,
  methods: readonly (keyof T)[],
) {
  const wrappedMethods = new Set<PropertyKey>(methods);
  let cached: { source: T; value: T } | undefined;
  return (source: T): T => {
    if (cached && cached.source === source) {
      return cached.value;
    }
    const local = {} as T;
    const wrappers = new Map<PropertyKey, (...args: unknown[]) => unknown>();
    const getWrapper = (prop: keyof T) => {
      let wrapped = wrappers.get(prop);
      if (!wrapped) {
        wrapped = (...args: unknown[]) => invoke(() => Reflect.apply(source[prop], source, args));
        wrappers.set(prop, wrapped);
      }
      return wrapped;
    };
    let materialized = false;
    const materialize = () => {
      if (materialized) {
        return;
      }
      const snapshot = { ...source };
      Object.assign(local, snapshot);
      for (const method of methods) {
        Object.defineProperty(local, method, {
          configurable: true,
          enumerable: true,
          writable: true,
          value: getWrapper(method),
        });
      }
      materialized = true;
    };
    const value = new Proxy(local, {
      get(target, prop, receiver) {
        if (materialized || Object.hasOwn(target, prop)) {
          return Reflect.get(target, prop, receiver);
        }
        if (prop === "then") {
          return undefined;
        }
        if (wrappedMethods.has(prop)) {
          return getWrapper(prop as keyof T);
        }
        if (Object.hasOwn(Object.prototype, prop)) {
          return Reflect.get(target, prop, receiver);
        }
        materialize();
        return Reflect.get(target, prop, receiver);
      },
      set(target, prop, nextValue, receiver) {
        materialize();
        return Reflect.set(target, prop, nextValue, receiver);
      },
      defineProperty(target, prop, attributes) {
        materialize();
        return Reflect.defineProperty(target, prop, attributes);
      },
      deleteProperty(target, prop) {
        materialize();
        return Reflect.deleteProperty(target, prop);
      },
      has(target, prop) {
        if (!materialized && prop === "then") {
          return false;
        }
        materialize();
        return Reflect.has(target, prop);
      },
      ownKeys(target) {
        materialize();
        return Reflect.ownKeys(target);
      },
      getOwnPropertyDescriptor(target, prop) {
        if (!materialized && prop === "then") {
          return undefined;
        }
        if (!materialized && wrappedMethods.has(prop)) {
          return {
            configurable: true,
            enumerable: true,
            writable: true,
            value: getWrapper(prop as keyof T),
          };
        }
        materialize();
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
      isExtensible(target) {
        materialize();
        return Reflect.isExtensible(target);
      },
      preventExtensions(target) {
        materialize();
        return Reflect.preventExtensions(target);
      },
      getPrototypeOf(target) {
        return Reflect.getPrototypeOf(target);
      },
      setPrototypeOf(target, prototype) {
        materialize();
        return Reflect.setPrototypeOf(target, prototype);
      },
    });
    cached = { source, value };
    return value;
  };
}

export function createPluginRuntimeFacades(invokeSelectedRuntime: <T>(run: () => T) => T) {
  return {
    media: createRuntimeFacade<PluginRuntime["media"]>(invokeSelectedRuntime, ["loadWebMedia"]),
    imageGeneration: createRuntimeFacade<PluginRuntime["imageGeneration"]>(invokeSelectedRuntime, [
      "generate",
      "listProviders",
    ]),
    videoGeneration: createRuntimeFacade<PluginRuntime["videoGeneration"]>(invokeSelectedRuntime, [
      "generate",
      "listProviders",
    ]),
    musicGeneration: createRuntimeFacade<PluginRuntime["musicGeneration"]>(invokeSelectedRuntime, [
      "generate",
      "listProviders",
    ]),
    webSearch: createRuntimeFacade<PluginRuntime["webSearch"]>(invokeSelectedRuntime, [
      "listProviders",
      "listProvidersAsync",
      "search",
    ]),
    tts: createRuntimeFacade<PluginRuntime["tts"]>(invokeSelectedRuntime, [
      "prepareTtsRequest",
      "textToSpeech",
      "textToSpeechStream",
      "textToSpeechTelephony",
      "listVoices",
    ]),
    mediaUnderstanding: createRuntimeFacade<PluginRuntime["mediaUnderstanding"]>(
      invokeSelectedRuntime,
      [
        "resolveAudioInputBudget",
        "runFile",
        "describeImageFile",
        "describeImageFileWithModel",
        "extractStructuredWithModel",
        "describeVideoFile",
        "transcribeAudioFile",
      ],
    ),
    modelAuth: createRuntimeFacade<PluginRuntime["modelAuth"]>(invokeSelectedRuntime, [
      "ensureAuthProfileStore",
      "ensureAuthProfileStoreAsync",
      "isProviderApiKeyConfigured",
      "isProviderApiKeyConfiguredAsync",
      "getApiKeyForModel",
      "getRuntimeAuthForModel",
      "resolveApiKeyForProvider",
    ]),
    modelConfig: createRuntimeFacade<PluginRuntime["modelConfig"]>(invokeSelectedRuntime, [
      "resolveDefaultModelForAgent",
      "resolveAllowedModelRef",
    ]),
    sandbox: createRuntimeFacade<PluginRuntime["sandbox"]>(invokeSelectedRuntime, [
      "resolveWorkspaceAuthority",
      "prepareWorkspaceAuthority",
    ]),
  };
}
