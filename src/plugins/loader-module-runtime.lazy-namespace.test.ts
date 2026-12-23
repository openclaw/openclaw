import { afterEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../version.js";
import { createLazyPluginRuntime } from "./loader-module-runtime.js";
import * as nativeModuleRequire from "./native-module-require.js";
import { markPluginRegistryActive, markPluginRegistryRetired } from "./registry-lifecycle.js";
import { createPluginRegistry } from "./registry.js";
import type { PluginRuntime } from "./runtime/types.js";
import * as sdkAlias from "./sdk-alias.js";
import { createPluginRecord } from "./status.test-helpers.js";

describe("createLazyPluginRuntime namespace proxies", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function stubRuntimeModule(createPluginRuntime: () => Partial<PluginRuntime>) {
    const resolvePath = vi
      .spyOn(sdkAlias, "resolvePluginRuntimeModulePathWithDiagnostics")
      .mockReturnValue({
        modulePath: "/tmp/openclaw-loader.js",
        packageRoot: "/tmp/openclaw-package",
        candidates: ["/tmp/openclaw-runtime.js"],
        resolvedPath: "/tmp/openclaw-runtime.js",
      });
    const requireModule = vi.spyOn(nativeModuleRequire, "tryNativeRequireModule").mockReturnValue({
      ok: true,
      moduleExport: { createPluginRuntime },
    });
    return { resolvePath, requireModule };
  }

  it("defers resolveRuntime when capturing namespaces and never looks like a thenable", async () => {
    const createPluginRuntime = vi.fn(() => {
      throw new Error("resolveRuntime must not be called while only capturing namespaces");
    });
    const { resolvePath, requireModule } = stubRuntimeModule(createPluginRuntime);
    const runtime = createLazyPluginRuntime({});

    const captured = {
      nodes: runtime.nodes,
      channel: runtime.channel,
      agent: runtime.agent,
      media: runtime.media,
      logging: runtime.logging,
      events: runtime.events,
      gateway: runtime.gateway,
      subagent: runtime.subagent,
      hooks: runtime.hooks,
      worktrees: runtime.worktrees,
      skills: runtime.skills,
    };

    expect(runtime.version).toBe(VERSION);
    expect(typeof captured.nodes).toBe("object");
    expect(captured.nodes).toBe(runtime.nodes);
    expect((captured.nodes as { then?: unknown }).then).toBeUndefined();
    expect("then" in captured.nodes).toBe(false);
    expect(Object.hasOwn(captured.nodes, "then")).toBe(false);
    expect(await Promise.resolve(captured.nodes)).toBe(captured.nodes);
    expect(resolvePath).not.toHaveBeenCalled();
    expect(requireModule).not.toHaveBeenCalled();
    expect(createPluginRuntime).not.toHaveBeenCalled();
  });

  it("resolves on method invocation while preserving identity, this binding, return values, and descriptors", async () => {
    const sym = Symbol("runtime-tag");
    const realNodes = Object.freeze({
      tag: "gateway-nodes",
      [sym]: "sym-ok",
      async list(this: { tag: string }, params?: { connected?: boolean }) {
        return {
          nodes: [{ nodeId: `${this.tag}:${params?.connected === true ? "connected" : "all"}` }],
        };
      },
      invoke: vi.fn(async () => ({ ok: true })),
      openDuplex: vi.fn(),
    });
    const createPluginRuntime = vi.fn(
      () =>
        ({
          nodes: realNodes,
        }) as unknown as Partial<PluginRuntime>,
    );
    const { resolvePath } = stubRuntimeModule(createPluginRuntime);
    const runtime = createLazyPluginRuntime({});

    const capturedNodes = runtime.nodes;
    expect(resolvePath).not.toHaveBeenCalled();

    const first = await capturedNodes.list({ connected: true });
    expect(first).toEqual({ nodes: [{ nodeId: "gateway-nodes:connected" }] });
    expect(resolvePath).toHaveBeenCalledTimes(1);
    expect(createPluginRuntime).toHaveBeenCalledTimes(1);
    expect(runtime.nodes).toBe(capturedNodes);
    expect(capturedNodes.list).toBe(realNodes.list);

    expect(await capturedNodes.list({ connected: false })).toEqual({
      nodes: [{ nodeId: "gateway-nodes:all" }],
    });
    expect(createPluginRuntime).toHaveBeenCalledTimes(1);

    expect(Object.keys(capturedNodes)).toEqual(["tag", "list", "invoke", "openDuplex"]);
    expect("list" in capturedNodes).toBe(true);
    expect(Object.hasOwn(capturedNodes, "list")).toBe(true);
    expect((capturedNodes as Record<PropertyKey, unknown>)[sym]).toBe("sym-ok");

    const replacementNodes: PluginRuntime["nodes"] = {
      list: vi.fn(async () => ({ nodes: [{ nodeId: "replaced" }] })),
      invoke: vi.fn(async () => ({ ok: true })),
      openDuplex: vi.fn(),
    };
    runtime.nodes = replacementNodes;
    expect(runtime.nodes).toBe(replacementNodes);
    expect(capturedNodes.list).toBe(realNodes.list);
    expect(await capturedNodes.list({ connected: true })).toEqual({
      nodes: [{ nodeId: "gateway-nodes:connected" }],
    });
  });

  it("keeps explicit runtimeOptions overrides ahead of lazy namespace proxies", () => {
    const resolvePath = vi
      .spyOn(sdkAlias, "resolvePluginRuntimeModulePathWithDiagnostics")
      .mockImplementation(() => {
        throw new Error("explicit runtimeOptions must not trigger resolveRuntime");
      });
    const suppliedNodes: PluginRuntime["nodes"] = {
      list: vi.fn(async () => ({ nodes: [] })),
      invoke: vi.fn(async () => undefined),
      openDuplex: vi.fn(),
    };
    const runtime = createLazyPluginRuntime({
      runtimeOptions: { nodes: suppliedNodes },
    });

    expect(runtime.nodes).toBe(suppliedNodes);
    expect(resolvePath).not.toHaveBeenCalled();
  });

  it("does not trigger resolveRuntime when a plugin captures lazy namespaces via api.runtime during register", async () => {
    const resolvePath = vi
      .spyOn(sdkAlias, "resolvePluginRuntimeModulePathWithDiagnostics")
      .mockImplementation(() => {
        throw new Error("plugin register capturing lazy namespaces must not resolve runtime");
      });
    const runtime = createLazyPluginRuntime({});
    const builder = createPluginRegistry({
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      runtime,
    });
    const record = createPluginRecord({
      id: "canvas-probe",
      name: "Canvas Probe",
      source: "/plugins/canvas-probe/index.js",
      origin: "bundled",
    });
    const api = builder.createApi(record, { config: {} });

    const capturedNodes = api.runtime.nodes;
    const capturedEvents = api.runtime.events;
    const capturedLogging = api.runtime.logging;
    const capturedHooks = api.runtime.hooks;
    const capturedGateway = api.runtime.gateway;
    const capturedSubagent = api.runtime.subagent;
    const capturedMedia = api.runtime.media;
    const capturedTts = api.runtime.tts;
    const capturedWebSearch = api.runtime.webSearch;
    const capturedSandbox = api.runtime.sandbox;
    const capturedAgent = api.runtime.agent;
    const capturedChannel = api.runtime.channel;

    expect(typeof capturedNodes.list).toBe("function");
    expect(typeof capturedEvents).toBe("object");
    expect(typeof capturedLogging).toBe("object");
    expect(typeof capturedHooks.dispatchHookAgentTurn).toBe("function");
    expect(typeof capturedGateway).toBe("object");
    expect(typeof capturedSubagent).toBe("object");
    expect(typeof capturedMedia).toBe("object");
    expect(typeof capturedTts).toBe("object");
    expect(typeof capturedWebSearch).toBe("object");
    expect(typeof capturedSandbox).toBe("object");
    expect(typeof capturedAgent).toBe("object");
    expect(typeof capturedChannel).toBe("object");
    expect(api.runtime.channel).toBe(capturedChannel);
    expect(await Promise.resolve(capturedMedia)).toBe(capturedMedia);
    expect("then" in capturedMedia).toBe(false);
    expect(resolvePath).not.toHaveBeenCalled();
  });

  it("retains plugin runtime context when a deferred namespace fails resolution on first use", () => {
    vi.spyOn(sdkAlias, "resolvePluginRuntimeModulePathWithDiagnostics").mockReturnValue({
      modulePath: "/tmp/openclaw-loader.js",
      packageRoot: "/tmp/openclaw-package",
      candidates: ["/tmp/openclaw-runtime.js"],
      resolvedPath: null,
      error: "fixture runtime is missing",
    });
    const runtime = createLazyPluginRuntime({ pluginSdkResolution: "src" });
    const builder = createPluginRegistry({
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      runtime,
    });
    const record = createPluginRecord({
      id: "deferred-diagnostic",
      name: "Deferred Diagnostic",
      source: "/plugins/deferred-diagnostic/index.js",
      origin: "bundled",
    });
    const api = builder.createApi(record, { config: {} });

    const events = api.runtime.events;
    expect(() => events.onAgentEvent).toThrow(
      /(?=.*Unable to resolve plugin runtime module)(?=.*pluginRuntimeContext=pluginId:deferred-diagnostic)(?=.*property:events)(?=.*source:\/plugins\/deferred-diagnostic\/index.js)/s,
    );
  });

  it.each([
    { label: "without optional capabilities", withOptional: false },
    { label: "with optional capabilities", withOptional: true },
  ])("preserves subagent optional capability membership $label", ({ withOptional }) => {
    const subagent: PluginRuntime["subagent"] = {
      ...(withOptional
        ? {
            native: {
              spawn: vi.fn(),
              collect: vi.fn(),
            },
            getCurrentExecution: vi.fn(async () => null),
          }
        : {}),
      complete: vi.fn(),
      forkSession: vi.fn(),
      runForkedTurn: vi.fn(),
      run: vi.fn(),
      waitForRun: vi.fn(),
      getSessionMessages: vi.fn(),
      deleteSession: vi.fn(),
    };
    const { resolvePath } = stubRuntimeModule(() => ({ subagent }));
    const runtime = createLazyPluginRuntime({});
    const builder = createPluginRegistry({
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      runtime,
    });
    const record = createPluginRecord({
      id: "subagent-probe",
      name: "Subagent Probe",
      source: "/plugins/subagent-probe/index.js",
      origin: "bundled",
    });
    const api = builder.createApi(record, { config: {} });

    const captured = api.runtime.subagent;
    expect(resolvePath).not.toHaveBeenCalled();
    expect("native" in captured).toBe(withOptional);
    expect(Object.hasOwn(captured, "native")).toBe(withOptional);
    expect("getCurrentExecution" in captured).toBe(withOptional);
    expect(Object.hasOwn(captured, "getCurrentExecution")).toBe(withOptional);
    expect(Object.keys(captured).includes("native")).toBe(withOptional);
    expect(Object.keys(captured).includes("getCurrentExecution")).toBe(withOptional);
    expect(captured.run).toBe(captured.run);
    if (withOptional) {
      expect(captured.native).toBe(captured.native);
    }
    expect(resolvePath).toHaveBeenCalledTimes(1);
  });

  it("keeps Object.prototype methods scoped to the facade before and after initialization and retirement", async () => {
    const embed = vi.fn<NonNullable<PluginRuntime["embeddings"]>["embed"]>(async () => null);
    const loadWebMedia = vi.fn(async () => ({ buffer: Buffer.from("ok"), kind: "image" }));
    const { resolvePath } = stubRuntimeModule(
      () =>
        ({
          media: { loadWebMedia },
          embeddings: { embed, search: vi.fn() },
        }) as unknown as Partial<PluginRuntime>,
    );
    const runtime = createLazyPluginRuntime({});
    const builder = createPluginRegistry({
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      runtime,
    });
    const record = createPluginRecord({
      id: "media-scope-probe",
      name: "Media Scope Probe",
      source: "/plugins/media-scope-probe/index.js",
      origin: "bundled",
    });
    builder.registry.plugins.push(record);
    markPluginRegistryActive(builder.registry);
    const api = builder.createApi(record, { config: {} });

    const facade = api.runtime.media;
    expect(resolvePath).not.toHaveBeenCalled();
    expect(facade.valueOf()).toBe(facade);

    await (facade.valueOf() as PluginRuntime["media"]).loadWebMedia("https://example.test/a.png");
    expect(loadWebMedia).toHaveBeenCalledTimes(1);
    expect(facade.valueOf()).toBe(facade);

    const capability = api.runtime.embeddings!;
    await capability.embed("A question about a bicycle");
    const signal = embed.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    markPluginRegistryRetired(builder.registry);
    expect(signal?.aborted).toBe(true);
    await expect(capability.embed("Another question")).rejects.toThrow(
      "runtime is no longer active",
    );
    expect(() =>
      (facade.valueOf() as PluginRuntime["media"]).loadWebMedia("https://example.test/b.png"),
    ).toThrow("runtime is no longer active");
  });

  it("supports defining non-configurable properties on mutable deferred namespaces", () => {
    const mutableWorktrees = {
      resolveCheckoutRoot: vi.fn(async () => undefined),
      create: vi.fn(),
      release: vi.fn(),
      removeIfLossless: vi.fn(),
    } as unknown as PluginRuntime["worktrees"];
    stubRuntimeModule(() => ({ worktrees: mutableWorktrees }));
    const runtime = createLazyPluginRuntime({});
    const captured = runtime.worktrees;

    Object.defineProperty(captured, "locked", {
      value: 42,
      configurable: false,
      enumerable: true,
      writable: false,
    });
    expect((captured as unknown as Record<string, unknown>).locked).toBe(42);
    expect(Object.getOwnPropertyDescriptor(captured, "locked")).toEqual({
      value: 42,
      configurable: false,
      enumerable: true,
      writable: false,
    });
    expect(Object.seal(captured)).toBe(captured);
    expect(Object.isSealed(captured)).toBe(true);
    expect(Object.freeze(captured)).toBe(captured);
    expect(Object.isFrozen(captured)).toBe(true);
  });

  it("preserves writable, deletable, and freezable semantics on scoped facades without mutating source", () => {
    const loadWebMedia = vi.fn(async () => ({ buffer: Buffer.from("ok"), kind: "image" }));
    const sourceMedia = { loadWebMedia, detectMime: vi.fn() };
    stubRuntimeModule(() => ({ media: sourceMedia }) as unknown as Partial<PluginRuntime>);
    const runtime = createLazyPluginRuntime({});
    const builder = createPluginRegistry({
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      runtime,
    });
    const record = createPluginRecord({
      id: "facade-mutation-probe",
      name: "Facade Mutation Probe",
      source: "/plugins/facade-mutation-probe/index.js",
      origin: "bundled",
    });
    const api = builder.createApi(record, { config: {} });
    const facade = api.runtime.media;

    const original = facade.loadWebMedia;
    const replacement = vi.fn() as unknown as PluginRuntime["media"]["loadWebMedia"];
    facade.loadWebMedia = replacement;
    expect(facade.loadWebMedia).toBe(replacement);
    expect(sourceMedia.loadWebMedia).toBe(loadWebMedia);
    facade.loadWebMedia = original;
    expect(facade.loadWebMedia).toBe(original);

    expect(delete (facade as Partial<PluginRuntime["media"]>).loadWebMedia).toBe(true);
    expect((facade as Partial<PluginRuntime["media"]>).loadWebMedia).toBeUndefined();
    expect(sourceMedia.loadWebMedia).toBe(loadWebMedia);

    expect(Object.freeze(facade)).toBe(facade);
    expect(Object.isFrozen(facade)).toBe(true);
    expect(Object.isFrozen(sourceMedia)).toBe(false);
  });

  it("retries facade materialization cleanly after a transient runtime resolution failure", () => {
    const detectMime = vi.fn(() => "image/png");
    const loadWebMedia = vi.fn(async () => ({ buffer: Buffer.from("ok"), kind: "image" }));
    let fail = true;
    vi.spyOn(sdkAlias, "resolvePluginRuntimeModulePathWithDiagnostics").mockImplementation(() => {
      if (fail) {
        return {
          modulePath: "/tmp/openclaw-loader.js",
          packageRoot: "/tmp/openclaw-package",
          candidates: ["/tmp/openclaw-runtime.js"],
          resolvedPath: null,
          error: "transient missing runtime",
        };
      }
      return {
        modulePath: "/tmp/openclaw-loader.js",
        packageRoot: "/tmp/openclaw-package",
        candidates: ["/tmp/openclaw-runtime.js"],
        resolvedPath: "/tmp/openclaw-runtime.js",
      };
    });
    vi.spyOn(nativeModuleRequire, "tryNativeRequireModule").mockReturnValue({
      ok: true,
      moduleExport: {
        createPluginRuntime: () => ({ media: { detectMime, loadWebMedia } }),
      },
    });
    const runtime = createLazyPluginRuntime({ pluginSdkResolution: "src" });
    const builder = createPluginRegistry({
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      runtime,
    });
    const record = createPluginRecord({
      id: "facade-retry-probe",
      name: "Facade Retry Probe",
      source: "/plugins/facade-retry-probe/index.js",
      origin: "bundled",
    });
    const api = builder.createApi(record, { config: {} });
    const facade = api.runtime.media;

    expect(() => facade.detectMime).toThrow(/Unable to resolve plugin runtime module/);
    fail = false;
    expect(facade.detectMime).toBe(detectMime);
    expect(typeof facade.loadWebMedia).toBe("function");
  });

  it.each([
    { label: "without optional methods", withOptional: false },
    { label: "with optional methods", withOptional: true },
  ])("preserves writable and stable optional gateway methods $label", ({ withOptional }) => {
    const gateway: PluginRuntime["gateway"] = {
      isAvailable: vi.fn(async () => true),
      request: vi.fn(),
      openPluginPanel: vi.fn(),
      readSessionFacts: vi.fn(),
      withSessionFacts: vi.fn(),
      appendAgentMessage: vi.fn(),
      notifyPage: vi.fn(),
      subscribeSessionChanges: vi.fn(() => () => {}),
      ...(withOptional
        ? {
            withUserProfileIdentity: vi.fn(),
            resolveGitHubAccount: vi.fn(),
          }
        : {}),
    };
    const { resolvePath } = stubRuntimeModule(() => ({ gateway }));
    const runtime = createLazyPluginRuntime({});
    const builder = createPluginRegistry({
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      runtime,
    });
    const record = createPluginRecord({
      id: "gateway-probe",
      name: "Gateway Probe",
      source: "/plugins/gateway-probe/index.js",
      origin: "bundled",
    });
    const api = builder.createApi(record, { config: {} });

    const captured = api.runtime.gateway;
    expect(resolvePath).not.toHaveBeenCalled();

    if (withOptional) {
      const firstResolve = captured.resolveGitHubAccount;
      expect(typeof firstResolve).toBe("function");
      expect(captured.resolveGitHubAccount).toBe(firstResolve);
      expect(captured.withUserProfileIdentity).toBe(captured.withUserProfileIdentity);
    } else {
      expect(captured.resolveGitHubAccount).toBeUndefined();
      expect(captured.withUserProfileIdentity).toBeUndefined();
    }

    const wrapped = vi.fn() as NonNullable<PluginRuntime["gateway"]["resolveGitHubAccount"]>;
    captured.resolveGitHubAccount = wrapped;
    expect(captured.resolveGitHubAccount).toBe(wrapped);
    expect(api.runtime.gateway.resolveGitHubAccount).not.toBe(wrapped);
    expect(resolvePath).toHaveBeenCalledTimes(1);
  });

  it("invalidates cached namespaces via retained descriptor setters and pins scoped captures to their original source", async () => {
    const firstGateway: PluginRuntime["gateway"] = {
      isAvailable: vi.fn(async () => true),
      request: vi.fn(),
      openPluginPanel: vi.fn(),
      readSessionFacts: vi.fn(),
      withSessionFacts: vi.fn(),
      appendAgentMessage: vi.fn(),
      notifyPage: vi.fn(),
      subscribeSessionChanges: vi.fn(() => () => {}),
    };
    const replacementGateway: PluginRuntime["gateway"] = {
      ...firstGateway,
      isAvailable: vi.fn(async () => false),
    };
    stubRuntimeModule(() => ({ gateway: firstGateway }));
    const runtime = createLazyPluginRuntime({});
    const descriptor = Object.getOwnPropertyDescriptor(runtime, "gateway");
    const builder = createPluginRegistry({
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      runtime,
    });
    const record = createPluginRecord({
      id: "descriptor-replace-probe",
      name: "Descriptor Replace Probe",
      source: "/plugins/descriptor-replace-probe/index.js",
      origin: "bundled",
    });
    const api = builder.createApi(record, { config: {} });

    const capturedGateway = api.runtime.gateway;
    expect(await capturedGateway.isAvailable()).toBe(true);

    descriptor?.set?.(replacementGateway);
    expect(runtime.gateway).toBe(replacementGateway);
    expect(await api.runtime.gateway.isAvailable()).toBe(false);
    expect(await capturedGateway.isAvailable()).toBe(true);
  });
});
