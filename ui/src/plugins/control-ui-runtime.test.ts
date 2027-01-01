import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { PluginsControlUiCatalog } from "../../../packages/gateway-protocol/src/schema/plugins.js";
import { CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import { createApplicationConfigCapability } from "../app/config.ts";
import type { ApplicationContext } from "../app/context.ts";
import { createGatewayEvent } from "../app/gateway-store.test-support.ts";
import { i18n } from "../i18n/lib/translate.ts";
import { runControlUiPluginAction } from "./control-ui-actions.ts";
import { controlUiPluginAssetUrls } from "./control-ui-assets.ts";
import type { ControlUiPluginDistribution } from "./control-ui-distribution.ts";
import { createControlUiPluginHost } from "./control-ui-host.ts";
import * as controlUiLoader from "./control-ui-loader.ts";
import { ControlUiPluginRuntime } from "./control-ui-runtime.ts";

vi.spyOn(controlUiLoader, "initializeControlUiPlugin").mockResolvedValue(undefined);
const packaged = vi.hoisted(() => [] as ControlUiPluginDistribution[]);
vi.mock("./control-ui-distribution.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./control-ui-distribution.ts")>()),
  controlUiPluginDistributions: packaged,
}));
const reconnectReply = vi.hoisted(() => ({ current: undefined as Promise<boolean> | undefined }));
vi.mock("../app/connection-bootstrap.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../app/connection-bootstrap.ts")>()),
  pendingReconnectReply: () => reconnectReply.current,
}));

const catalogMethods = ["plugins.controlUi.list", "plugins.controlUi.report"];
const localGateway = () => location.origin.replace(/^http/u, "ws");
const assetPath = (revision = "one", base = "") =>
  `${base}/__openclaw__/plugins/control-ui/review/${revision}/`;
const grants = (base = "") => [
  {
    pluginId: "review",
    match: "prefix" as const,
    path: `${base}/__openclaw__/plugins/control-ui/review/`,
  },
];
const catalog = (plugins: PluginsControlUiCatalog["plugins"], revision = "catalog") => ({
  plugins,
  revision,
  diagnostics: [],
});
const runtimes: ControlUiPluginRuntime[] = [];
const runtimeFor = (context: ApplicationContext) => {
  const runtime = new ControlUiPluginRuntime(() => context);
  runtimes.push(runtime);
  return runtime;
};
afterEach(() => {
  for (const runtime of runtimes.splice(0)) {
    runtime.dispose();
  }
  packaged.length = 0;
  vi.mocked(controlUiLoader.initializeControlUiPlugin).mockReset().mockResolvedValue(undefined);
  vi.unstubAllGlobals();
});
const configForRuntime = (
  refresh: () => Promise<
    Pick<ApplicationContext["config"]["current"], "pluginAssetsRequireAuth" | "pluginFrameGrants">
  > = async () => ({
    pluginAssetsRequireAuth: false,
    pluginFrameGrants: [],
  }),
  resourceBasePath = "",
) => ({ ...createApplicationConfigCapability({ resourceBasePath }), refresh });
function connectedContext(
  client: { gatewayUrl: string; request: (method: string, params: unknown) => unknown } | undefined,
  configuration:
    | ReturnType<typeof configForRuntime>
    | ApplicationContext["config"] = configForRuntime(),
  resourceBasePath = "",
  advertised = ["plugins.controlUi.list"],
) {
  // SAFETY: the runtime reads only these gateway and config services.
  return {
    resourceBasePath,
    config: configuration,
    gateway: {
      snapshot: client
        ? {
            phase: "connected",
            client,
            hello: {
              features: { methods: advertised },
              auth: { role: "operator", scopes: ["operator.admin"] },
            },
          }
        : { phase: "connecting" },
      subscribe: () => () => undefined,
      subscribeEvents: () => () => undefined,
    },
    ...Object.fromEntries(
      ["sessions", "agents", "agentSelection", "theme"].map((name) => [
        name,
        { subscribe: () => () => undefined },
      ]),
    ),
  } as unknown as ApplicationContext;
}
const pluginDescriptor = (revision = "one", entryUrl = "/review.js") => ({
  pluginId: "review",
  name: "Review",
  revision,
  entryUrl,
  styles: [],
});
const diagnostic = (message: string, pluginId = "review") => ({ pluginId, message });
const activationReport = (pluginId: string, error?: string) => ({
  pluginId,
  revision: "one",
  status: error ? "failed" : "activated",
  ...(error ? { error } : {}),
});
const navigation = (label = "Page") => ({ id: "page", label, page: { id: "page" } });
const mount = () => undefined;
const view = (id: string, label = id) => ({ id, label, mount });
const clientFor = (
  request: (method: string, params: unknown) => unknown,
  gatewayUrl = localGateway(),
) => ({ gatewayUrl, request });
const runtimeForRequest = (request: (method: string, params: unknown) => unknown) =>
  runtimeFor(connectedContext(clientFor(request)));
function initializeWith(
  register: (
    host: ReturnType<typeof createControlUiPluginHost>,
    owner: Parameters<typeof controlUiLoader.initializeControlUiPlugin>[2],
  ) => void | Promise<void>,
) {
  vi.mocked(controlUiLoader.initializeControlUiPlugin).mockImplementation(
    async (getContext, runtime, owner) => {
      const host = createControlUiPluginHost(getContext, runtime, owner);
      await register(host, owner);
      return Object.assign(owner, { host });
    },
  );
}

it("completes an unavailable catalog without requests or diagnostics for a limited connection", async () => {
  const request = vi.fn();
  const context = connectedContext(clientFor(request));
  context.gateway.snapshot.hello!.auth!.scopes = ["operator.approvals"];
  const runtime = runtimeFor(context);
  runtime.start();
  await runtime.refresh();
  expect(request).not.toHaveBeenCalled();
  expect(runtime).toMatchObject({ registryStatus: "complete", errors: [], hasPlugins: false });
});

function notifyGatewayListeners(context: ApplicationContext) {
  const listeners = new Set<Parameters<ApplicationContext["gateway"]["subscribe"]>[0]>();
  context.gateway.subscribe = (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  return (snapshot: ApplicationContext["gateway"]["snapshot"]) => {
    for (const listener of listeners) {
      listener(snapshot);
    }
  };
}

function startRecoveryRuntime(config = configForRuntime()) {
  const request = vi.fn(async (method: string) =>
    method === "plugins.controlUi.list" ? catalog([pluginDescriptor()]) : { ok: true },
  );
  const client = {
    ...clientFor(request),
    recoveryScope: "account-a",
    recoveryScopeReady: false,
  };
  const context = connectedContext(client, config);
  const onConnection = notifyGatewayListeners(context);
  initializeWith((host) => {
    host.subscribe(() => {});
    host.ui.registerNavigation(navigation());
    host.ui.registerReplacement({ ...view("custom"), surface: "workspace" });
    host.ui.registerReplacement({ ...view("personal"), surface: "workspace" });
    host.ui.selectReplacement("workspace", "custom");
  });
  const runtime = runtimeFor(context);
  runtime.start();
  return {
    runtime,
    client,
    request,
    snapshot: context.gateway.snapshot,
    sync: () => onConnection(context.gateway.snapshot),
  };
}

it("keeps the pending catalog when recovery becomes ready but replaces it on account change", async () => {
  const { runtime, client, request, sync } = startRecoveryRuntime();
  client.recoveryScopeReady = true;
  sync();
  expect(request).toHaveBeenCalledTimes(1);
  client.recoveryScope = "account-b";
  sync();
  expect(request).toHaveBeenCalledTimes(2);
  await vi.waitFor(() => expect(runtime.registrations("navigation")).toHaveLength(1));
  expect(runtime.registrations("navigation")[0]?.host.recoveryStorage?.version).toBe(1);
});

it("retires a recovery-storage handle when the kept connection reconnects", async () => {
  const { runtime, client, snapshot, sync } = startRecoveryRuntime();
  Object.assign(client, { recoveryScopeReady: true, connectionGeneration: 1 });
  sync();
  await vi.waitFor(() =>
    expect(runtime.registrations("navigation")[0]?.host.recoveryStorage).toBeTruthy(),
  );
  const storage = runtime.registrations("navigation")[0]!.host.recoveryStorage!;
  storage.setItem("draft", "kept");
  Object.assign(snapshot, { phase: "reconnecting" });
  sync();
  Object.assign(client, { connectionGeneration: 2 });
  Object.assign(snapshot, { phase: "connected" });
  sync();
  expect(() => storage.getItem("draft")).toThrow();
  expect(runtime.registrations("navigation")[0]!.host.recoveryStorage!.getItem("draft")).toBe(
    "kept",
  );
});

it.each([null, "review/personal"])(
  "keeps the workspace choice %s when the first recovery account becomes ready",
  async (choice) => {
    const { runtime, client, sync } = startRecoveryRuntime();
    await vi.waitFor(() => expect(runtime.registrations("navigation")).toHaveLength(1));
    const first = runtime.registrations("navigation")[0]!;
    expect(first.host.recoveryStorage).toBeNull();
    expect(runtime.selectedReplacement("workspace")?.key).toBe("review/custom");
    runtime.selectReplacement("workspace", choice);
    const previous = runtime.selectedReplacement("workspace");

    client.recoveryScopeReady = true;
    sync();
    expect(first.signal.aborted).toBe(true);
    await vi.waitFor(() => expect(runtime.registrations("navigation")).toHaveLength(1));
    const second = runtime.registrations("navigation")[0]!;
    expect(second.signal.aborted).toBe(false);
    expect(second.host.recoveryStorage?.version).toBe(1);
    expect(runtime.selectedReplacement("workspace")?.key ?? null).toBe(choice);
    if (previous) {
      expect(previous.signal.aborted).toBe(true);
      expect(runtime.selectedReplacement("workspace")?.host).toBe(second.host);
    }
    sync();
    expect(runtime.registrations("navigation")[0]?.signal).toBe(second.signal);

    client.recoveryScope = "account-b";
    sync();
    await vi.waitFor(() =>
      expect(runtime.selectedReplacement("workspace")?.key).toBe("review/custom"),
    );
  },
);

it.each(["account-a", "account-b"])(
  "restores Built-in only after verifying the reconnect account (%s)",
  async (account) => {
    const { runtime, client, sync, snapshot } = startRecoveryRuntime();
    client.recoveryScopeReady = true;
    sync();
    await vi.waitFor(() =>
      expect(runtime.selectedReplacement("workspace")?.key).toBe("review/custom"),
    );
    runtime.selectReplacement("workspace", null);
    Object.assign(snapshot, { phase: "connecting", client: null });
    sync();
    client.recoveryScopeReady = false;
    Object.assign(snapshot, { phase: "connected", client });
    sync();
    await vi.waitFor(() =>
      expect(runtime.selectedReplacement("workspace")?.key).toBe("review/custom"),
    );
    client.recoveryScope = account;
    client.recoveryScopeReady = true;
    sync();
    await vi.waitFor(() => expect(runtime.registrations("navigation")).toHaveLength(1));
    expect(runtime.selectedReplacement("workspace")?.key).toBe(
      account === "account-a" ? undefined : "review/custom",
    );
  },
);

it("offers the page from the surviving startup catalog when recovery resolves late", async () => {
  const client = {
    ...clientFor(async () => catalog([pluginDescriptor()])),
    recoveryScopeReady: false,
    recoveryScope: "account-a",
  };
  const context = connectedContext(client);
  Object.assign(context, { basePath: "" });
  let sync = () => {};
  context.gateway.subscribe = (listener) => {
    sync = () => listener(context.gateway.snapshot);
    return () => {};
  };
  const offer = vi.fn(async () => {});
  const runtime = new ControlUiPluginRuntime(() => context, offer);
  runtimes.push(runtime);
  initializeWith((host) => {
    host.ui.registerPage(view("page"));
    host.navigation.openPage({ id: "page" }, { replace: true });
  });
  runtime.start();
  await vi.waitFor(() => expect(runtime.registrations("pages")).toHaveLength(1));
  expect(offer).not.toHaveBeenCalled();
  client.recoveryScopeReady = true;
  sync();
  await vi.waitFor(() => expect(offer).toHaveBeenCalledOnce());
  expect(offer).toHaveBeenCalledWith(
    expect.objectContaining({
      pathname: "/plugin",
      signal: expect.objectContaining({ aborted: false }),
    }),
  );
});

it.each(["missing", "failed", "disposed", "saved", "native", "late-empty"])(
  "offers only a live initial plugin landing (%s)",
  async (mode) => {
    let revision = "initial";
    const reported = vi.fn();
    const context = connectedContext(
      clientFor(async (method) => {
        if (method === "plugins.controlUi.report") {
          reported();
        }
        return catalog([pluginDescriptor(revision)]);
      }),
    );
    Object.assign(context, { basePath: "", replace: vi.fn() });
    const client = Object.assign(context.gateway.snapshot.client!, {
      recoveryScopeReady: mode !== "late-empty",
    });
    let sync = () => {};
    context.gateway.subscribe = (listener) => {
      sync = () => listener(context.gateway.snapshot);
      return () => {};
    };
    if (mode === "native") {
      Object.assign(context.gateway.snapshot.hello!, {
        controlUiTabs: [{ pluginId: "review", id: "page", placement: "route:workboard" }],
      });
    }
    const offer = vi.fn(async (_page: { signal: AbortSignal }) => {});
    const runtime = new ControlUiPluginRuntime(() => context, offer);
    runtimes.push(runtime);
    initializeWith((host) => {
      const dispose = host.ui.registerPage(view("page"));
      if (mode === "late-empty" && revision === "initial") {
        return;
      }
      host.navigation.openPage({ id: mode === "missing" ? "unknown" : "page" }, { replace: true });
      if (mode === "failed") {
        throw new Error("Unable to activate");
      }
      if (mode === "disposed") {
        dispose();
      }
    });
    runtime.start();
    await vi.waitFor(() => expect(reported).toHaveBeenCalledOnce());
    expect(context.replace).not.toHaveBeenCalled();
    const offered = mode === "saved" || mode === "native";
    expect(offer).toHaveBeenCalledTimes(offered ? 1 : 0);
    if (mode === "native") {
      expect(offer).toHaveBeenCalledWith(
        expect.objectContaining({ route: "workboard", pathname: "/workboard" }),
      );
    }
    if (mode === "late-empty") {
      Object.assign(client, { recoveryScopeReady: true });
      sync();
    }
    revision = "reload";
    await runtime.refresh();
    expect(offer).toHaveBeenCalledTimes(offered ? 1 : 0);
    if (offered) {
      const landing = offer.mock.calls[0]![0];
      expect(landing.signal.aborted).toBe(false);
      const reloaded = runtime.registrations("pages")[0]!;
      runtime.reportError("review", new Error("Page failed"), reloaded.signal);
      expect(landing.signal.aborted).toBe(true);
    }
  },
);

it("requires a new choice after the recovery catalog loses access to plugin assets", async () => {
  vi.stubGlobal("isSecureContext", true);
  let granted = true;
  const config = configForRuntime(async () => ({
    pluginAssetsRequireAuth: true,
    pluginFrameGrants: granted ? grants() : [],
  }));
  const { runtime, client, sync } = startRecoveryRuntime(config);
  await vi.waitFor(() => expect(runtime.registryStatus).toBe("complete"));
  runtime.selectReplacement("workspace", "review/personal");
  granted = false;
  client.recoveryScopeReady = true;
  sync();
  await vi.waitFor(() => expect(runtime.registryStatus).toBe("complete"));
  expect(runtime.registrations("replacements")).toEqual([]);
  expect(runtime.selectedReplacement("workspace")).toBeUndefined();
  granted = true;
  await runtime.refresh();
  expect(runtime.selectedReplacement("workspace")?.key).toBe("review/custom");
});

it("retries a confirmed view after a failed first recovery catalog request", async () => {
  const { runtime, client, request, sync } = startRecoveryRuntime();
  await vi.waitFor(() => expect(runtime.registryStatus).toBe("complete"));
  runtime.selectReplacement("workspace", "review/personal");
  request.mockRejectedValueOnce(new Error("Catalog unavailable"));
  client.recoveryScopeReady = true;
  sync();
  await vi.waitFor(() => expect(runtime.registryStatus).toBe("failed"));
  expect(runtime.selectedReplacement("workspace")).toBeUndefined();
  await runtime.refresh();
  expect(runtime.selectedReplacement("workspace")?.key).toBe("review/personal");
});

it.each(["bundled first", "reversed catalog", "gateway first", "bundled failed"])(
  "transfers a choice only within one delivery source during recovery (%s)",
  async (order) => {
    const { runtime, client, request, sync } = startRecoveryRuntime();
    await vi.waitFor(() => expect(runtime.registryStatus).toBe("complete"));
    runtime.selectReplacement("workspace", "review/personal");
    const gateway = pluginDescriptor("two");
    const bundled = {
      ...gateway,
      bundledDistribution: { packageName: "@openclaw/review", packageVersion: "1.0.0" },
    };
    packaged.push({ ...bundled, entry: "/assets/review.js", imports: [] });
    request.mockResolvedValueOnce(
      catalog(order === "reversed catalog" ? [bundled, gateway] : [gateway, bundled]),
    );
    const pending = createDeferred();
    onTestFinished(() => pending.resolve());
    initializeWith(async (host, owner) => {
      const isBundled = Boolean(owner.descriptor.bundledDistribution);
      if (isBundled && order === "bundled failed") {
        throw new Error("Bundled view unavailable");
      }
      if (isBundled === (order === "gateway first")) {
        await pending.promise;
      }
      host.ui.registerReplacement({ ...view("custom"), surface: "workspace" });
      host.ui.registerReplacement({ ...view("personal"), surface: "workspace" });
      host.ui.selectReplacement("workspace", "custom");
    });
    client.recoveryScopeReady = true;
    sync();
    if (order === "bundled failed") {
      await vi.waitFor(() =>
        expect(runtime.errors).toContainEqual(diagnostic("Bundled view unavailable")),
      );
    } else {
      await vi.waitFor(() => expect(runtime.registrations("replacements")).toHaveLength(2));
      expect(runtime.selectedReplacement("workspace")?.key).toBe(
        order === "gateway first" ? "review/personal" : undefined,
      );
    }
    pending.resolve();
    await vi.waitFor(() => expect(runtime.registryStatus).toBe("complete"));
    expect(runtime.selectedReplacement("workspace")?.key).toBe(
      order === "gateway first" ? "review/custom" : "review/personal",
    );
  },
);

it.each(["absent", "withdrawn", "failed"])(
  "allows a fallback when the chosen workspace is %s during recovery",
  async (outcome) => {
    const { runtime, client, request, sync } = startRecoveryRuntime();
    await vi.waitFor(() => expect(runtime.registryStatus).toBe("complete"));
    runtime.selectReplacement("workspace", "review/personal");
    const peer = { ...pluginDescriptor(), pluginId: "peer" };
    const slow = { ...pluginDescriptor(), pluginId: "slow" };
    const pending = createDeferred();
    onTestFinished(() => pending.resolve());
    request.mockResolvedValueOnce(
      catalog(outcome === "absent" ? [peer, slow] : [peer, slow, pluginDescriptor("two")]),
    );
    initializeWith(async (host, owner) => {
      if (owner.descriptor.pluginId === "slow") {
        await pending.promise;
        return;
      }
      if (owner.descriptor.revision === "two") {
        if (outcome === "failed") {
          throw new Error("Activation failed");
        }
        return;
      }
      host.ui.registerReplacement({ ...view("custom"), surface: "workspace" });
      host.ui.registerReplacement({ ...view("personal"), surface: "workspace" });
      host.ui.selectReplacement("workspace", "custom");
    });
    client.recoveryScopeReady = true;
    sync();
    await vi.waitFor(() =>
      expect(runtime.selectedReplacement("workspace")?.key).toBe("peer/custom"),
    );
    expect(runtime.isLoading("slow")).toBe(true);
    pending.resolve();
    await vi.waitFor(() => expect(runtime.registryStatus).toBe("complete"));
    await runtime.refresh();
    expect(runtime.selectedReplacement("workspace")?.key).toBe("review/custom");
  },
);

it("admits file preview renderers only for the current activation and valid extensions", async () => {
  const runtime = runtimeForRequest(async () =>
    catalog([{ ...pluginDescriptor(), uiCapabilities: ["inline"] }]),
  );
  const renderer = { id: "model", extensions: ["KICAD_PCB", "stp"], mount: () => () => {} };
  let register: NonNullable<
    ReturnType<typeof createControlUiPluginHost>["ui"]["registerFilePreviewRenderer"]
  >;
  initializeWith((host) => {
    register = host.ui.registerFilePreviewRenderer!;
    for (const extensions of [[], [".stp"], ["*"], ["a/b"]]) {
      expect(() => register({ ...renderer, extensions })).toThrow("extensions");
    }
    register(renderer);
    expect(() => register(renderer)).toThrow("duplicate");
  });
  runtime.start();
  await runtime.refresh();
  const [entry] = runtime.registrations("filePreviewRenderers");
  expect(entry?.value.extensions).toEqual(["kicad_pcb", "stp"]);
  expect(runtime.errors).toEqual([]);
  runtime.dispose();
  expect(entry?.signal.aborted).toBe(true);
  expect(() => register!(renderer)).toThrow("activation has ended");
});

it("dispatches only explicitly advertised inline versions and restores saved version eligibility", async () => {
  const first = { pluginId: "review", id: "incident", version: 1, label: "Incident" };
  let inlineViews = [first, { ...first, version: 2 }];
  const context = connectedContext(
    clientFor(async () => ({ ...catalog([pluginDescriptor()]), inlineViews })),
  );
  const runtime = runtimeFor(context);
  initializeWith((host) => {
    const register = (version: number) =>
      host.ui.registerInlineView({ id: "incident", version, mount });
    register(1);
    register(2);
    expect(() => register(1)).toThrow("duplicate");
    expect(() => register(0)).toThrow("version");
  });
  runtime.start();
  await runtime.refresh();
  const keys = () => runtime.registrations("inlineViews").map((entry) => entry.key);
  expect(keys()).toEqual(["review/incident@1", "review/incident@2"]);
  inlineViews = [{ ...first, version: 3 }];
  await runtime.refresh();
  expect(keys()).toEqual([]);
  inlineViews = [first];
  await runtime.refresh();
  expect(keys()).toEqual(["review/incident@1"]);
  inlineViews = [];
  vi.spyOn(context.config, "refresh").mockRejectedValue(new Error("settings unavailable"));
  await runtime.refresh();
  expect(keys()).toEqual([]);
});

it.each([false, true])(
  "reports one completed catalog without delaying healthy plugins (superseded: %s)",
  async (superseded) => {
    const pending = createDeferred();
    const started = createDeferred();
    const descriptors = [pluginDescriptor(), { ...pluginDescriptor(), pluginId: "peer" }];
    let attempts = 0;
    let reportFailure: Error | undefined;
    const request = vi.fn(async (method: string, _params: unknown) => {
      if (method === "plugins.controlUi.list") {
        return catalog(descriptors);
      }
      if (reportFailure) {
        throw reportFailure;
      }
      return { ok: true };
    });
    const runtime = runtimeForRequest(request);
    initializeWith(async (host, owner) => {
      if (owner.descriptor.pluginId === "peer" && attempts++ === 0) {
        started.resolve();
        await pending.promise;
      }
      host.ui.registerNavigation(navigation());
    });
    const reports = () =>
      request.mock.calls
        .filter(([method]) => method === "plugins.controlUi.report")
        .map(([, params]) => params);
    try {
      runtime.start();
      const initialRefresh = runtime.refresh();
      await started.promise;
      await vi.waitFor(() => expect(runtime.registrations("navigation")).toHaveLength(1));
      const healthy = runtime.registrations("navigation")[0]!;
      expect(runtime.isLoading("review")).toBe(false);
      expect(runtime.isLoading("peer")).toBe(true);
      expect(runtime.registryStatus).toBe("pending");
      expect(reports()).toEqual([]);
      if (superseded) {
        await runtime.refresh();
      } else {
        pending.resolve();
        await initialRefresh;
      }
      expect(runtime.registrations("navigation")).toHaveLength(2);
      expect(runtime.registryStatus).toBe("complete");
      expect(healthy.signal.aborted).toBe(false);
      expect(reports()).toEqual([
        { reports: ["review", "peer"].map((id) => activationReport(id)) },
      ]);
      reportFailure = new Error("Activation receipt unavailable");
      await runtime.refresh();
      expect(runtime.errors).toEqual(
        ["review", "peer"].map((id) => diagnostic("Activation receipt unavailable", id)),
      );
      expect(healthy.signal.aborted).toBe(false);
      reportFailure = new GatewayRequestError({
        code: "INVALID_REQUEST",
        message: "Activation report is for an inactive browser revision",
        details: { rejectedPluginIds: ["peer"] },
      });
      await runtime.refresh();
      expect(runtime.errors).toEqual([
        diagnostic("Activation report is for an inactive browser revision", "peer"),
      ]);
    } finally {
      pending.resolve();
    }
  },
);

it("bounds descriptor reads on a warm refresh and reports duplicates in catalog order", async () => {
  const ids = Array.from({ length: 32 }, (_, index) => `plugin-${index}`);
  let reads = 0;
  const descriptors = ids.map((id) => ({
    ...pluginDescriptor(),
    get pluginId() {
      reads += 1;
      return id;
    },
  }));
  const request = vi.fn(async (method: string, _params: unknown) =>
    method === "plugins.controlUi.list" ? catalog(descriptors) : { ok: true },
  );
  initializeWith((host) => {
    host.ui.registerNavigation(navigation());
  });
  const runtime = runtimeForRequest(request);
  runtime.start();
  await runtime.refresh();
  expect(runtime.registrations("navigation")).toHaveLength(ids.length);

  descriptors.reverse();
  descriptors.push(descriptors[0]!);
  reads = 0;
  await runtime.refresh();
  expect(reads).toBeLessThanOrEqual(6 * descriptors.length);
  expect(controlUiLoader.initializeControlUiPlugin).toHaveBeenCalledTimes(ids.length);
  expect(request.mock.calls.at(-1)).toEqual([
    "plugins.controlUi.report",
    { reports: [...ids.toReversed(), ids.at(-1)!].map((id) => activationReport(id)) },
  ]);
});

it.each(["cross-origin", "authenticated HTTP", "pending import"])(
  "loads only the matching distribution and retires same-revision eligibility loss: %s",
  async (scenario) => {
    const distribution = {
      pluginId: "workboard",
      name: "Workboard",
      revision: "same-bytes",
      bundledDistribution: { packageName: "@openclaw/workboard", packageVersion: "1.0.0" },
      entry: new URL("/assets/plugins/workboard/same-bytes/index.js", location.href).href,
      styles: [new URL("/assets/plugins/workboard/same-bytes/index.css", location.href).href],
      imports: [],
    };
    packaged.push(distribution);
    const descriptor = {
      ...distribution,
      entryUrl: "/untrusted-gateway-path.js",
    };
    let descriptors: PluginsControlUiCatalog["plugins"] = [descriptor];
    const pending = createDeferred();
    const started = createDeferred();
    const owners: Parameters<typeof controlUiLoader.initializeControlUiPlugin>[2][] = [];
    const reports: unknown[] = [];
    const refresh = vi.fn(async () => ({ pluginAssetsRequireAuth: true, pluginFrameGrants: [] }));
    const client = {
      gatewayUrl: scenario === "authenticated HTTP" ? localGateway() : "ws://gateway.example",
      request: async (method: string, params: unknown) => {
        if (method === "plugins.controlUi.list") {
          return catalog(descriptors);
        }
        reports.push(params);
        return { ok: true };
      },
    };
    const context = connectedContext(client, configForRuntime(refresh));
    vi.stubGlobal("isSecureContext", false);
    vi.mocked(controlUiLoader.initializeControlUiPlugin).mockImplementation(
      async (getContext, runtime, owner) => {
        owners.push(owner);
        expect(controlUiPluginAssetUrls(owner.descriptor, "")).toEqual(distribution);
        started.resolve();
        if (scenario === "pending import") {
          await pending.promise;
          if (!runtime.isCurrent(owner)) {
            return undefined;
          }
        }
        const host = createControlUiPluginHost(getContext, runtime, owner);
        host.ui.registerNavigation({ id: "board", label: "Workboard", page: { id: "board" } });
        return Object.assign(owner, { host });
      },
    );
    const runtime = runtimeFor(context);
    try {
      runtime.start();
      await started.promise;
      if (scenario !== "pending import") {
        await vi.waitFor(() => expect(runtime.registrations("navigation")).toHaveLength(1));
      }
      const gateway = { ...descriptor, bundledDistribution: undefined };
      if (scenario === "cross-origin") {
        descriptors = [descriptor, gateway];
        await runtime.refresh();
        expect(owners[0]?.abort.signal.aborted).toBe(false);
        expect(reports.at(-1)).toEqual({
          reports: [expect.objectContaining({ status: "failed", pluginId: "workboard" })],
        });
      }
      descriptors = scenario === "cross-origin" ? [gateway, descriptor] : [gateway];
      await runtime.refresh();
      pending.resolve();
      expect(owners[0]?.abort.signal.aborted).toBe(true);
      expect(runtime.registrations("navigation")).toEqual([]);
      expect(owners).toHaveLength(1);
      expect(reports).toContainEqual({
        reports: [expect.objectContaining({ status: "failed", pluginId: "workboard" })],
      });
      if (scenario !== "authenticated HTTP") {
        expect(refresh).not.toHaveBeenCalled();
      }
    } finally {
      pending.resolve();
    }
  },
);

it.each(["document", "published", "listener"] as const)(
  "preloads authorized config assets before connection from %s config",
  async (source) => {
    const prefix = assetPath();
    const descriptor = {
      ...pluginDescriptor("one", `${prefix}index.js`),
      styles: [`${prefix}index.css`],
      imports: [`${prefix}chunk.js`],
    };
    let modules = [descriptor];
    let granted = true;
    vi.stubGlobal("isSecureContext", true);
    const bootstrap = () => ({
      basePath: "",
      pluginControlUiModules: modules,
      pluginAssetsRequireAuth: true,
      pluginFrameGrants: granted ? grants() : [],
    });
    const fetchMock = vi.fn(async () => Response.json(bootstrap()));
    vi.stubGlobal("fetch", fetchMock);
    if (source === "document") {
      document.documentElement.setAttribute(
        CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE,
        JSON.stringify(bootstrap()),
      );
    }
    const config = createApplicationConfigCapability({ resourceBasePath: "" });
    const runtime = runtimeFor(connectedContext(undefined, config));
    const links = () => [
      ...document.head.querySelectorAll<HTMLLinkElement>(`link[href*="${prefix}"]`),
    ];
    try {
      if (source === "published") {
        await config.refresh();
      }
      runtime.start();
      if (source === "listener") {
        await config.refresh();
      }
      if (source === "document") {
        expect(fetchMock).not.toHaveBeenCalled();
      }
      const first = links();
      expect(first.map((link) => [new URL(link.href).pathname, link.rel])).toEqual([
        [descriptor.entryUrl, "modulepreload"],
        [descriptor.imports[0], "modulepreload"],
        [descriptor.styles[0], "preload"],
      ]);
      expect(first.find((link) => link.rel === "preload")?.as).toBe("style");
      expect(runtime.registrations("navigation")).toEqual([]);
      await config.refresh();
      expect(links()).toEqual(first);
      granted = false;
      await config.refresh();
      expect(links()).toEqual([]);
      granted = true;
      await config.refresh();
      expect(links()).toHaveLength(3);
      modules = [{ ...descriptor, imports: ["https://foreign.example/chunk.js"] }];
      await config.refresh();
      expect(links()).toEqual([]);
      expect(runtime.errors).toContainEqual(
        diagnostic("Native plugin assets must be served by this web app’s Gateway."),
      );
      modules = [];
      await config.refresh();
      expect(links()).toEqual([]);
      modules = [descriptor];
      await config.refresh();
    } finally {
      runtime.dispose();
      document.documentElement.removeAttribute(CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE);
    }
    expect(links()).toEqual([]);
  },
);

it.each(["catalog-failed", "activation-failed"] as const)(
  "publishes registry completion only after the %s catalog settles",
  async (outcome) => {
    let response = createDeferred<PluginsControlUiCatalog>();
    const activationStarted = createDeferred();
    const activation = createDeferred();
    const request = (method: string) =>
      method === "plugins.controlUi.list" ? response.promise : Promise.resolve({ ok: true });
    const runtime = runtimeForRequest(request);
    initializeWith(async () => {
      activationStarted.resolve();
      await activation.promise;
      if (outcome === "activation-failed") {
        throw new Error("Plugin activation failed");
      }
    });
    try {
      runtime.start();
      const completion = runtime.refresh();
      expect(runtime.registryStatus).toBe("pending");
      if (outcome === "catalog-failed") {
        response.reject(new Error("Catalog unavailable"));
      } else {
        response.resolve(catalog([pluginDescriptor()], "one"));
      }
      if (outcome === "activation-failed") {
        await activationStarted.promise;
        expect(runtime.registryStatus).toBe("pending");
        activation.resolve();
      }
      await completion;
      expect(runtime.registryStatus).toBe(outcome === "catalog-failed" ? "failed" : "complete");
      if (outcome === "catalog-failed") {
        expect(runtime.errors).toEqual([diagnostic("Catalog unavailable", "host")]);
        expect(controlUiLoader.initializeControlUiPlugin).not.toHaveBeenCalled();
        expect(runtime.isLoading("review")).toBe(false);
        response = createDeferred<PluginsControlUiCatalog>();
        const retry = runtime.refresh();
        expect(runtime.registryStatus).toBe("pending");
        response.resolve(catalog([], "recovered"));
        await retry;
        expect(runtime.registryStatus).toBe("complete");
      }
    } finally {
      activation.resolve();
    }
  },
);

it.each([
  "cross-origin",
  "remote empty",
  "no grant",
  "authenticated HTTP",
  "public HTTP",
  "base path",
])("settles %s without loading protected modules", async (scenario) => {
  const remote = scenario === "cross-origin" || scenario === "remote empty";
  const resourceBasePath = scenario === "base path" ? "/console" : "";
  const granted = scenario === "base path" || scenario === "authenticated HTTP";
  const secure = !scenario.endsWith("HTTP");
  const requiresAuth = scenario !== "public HTTP";
  const loads = scenario === "base path" || scenario === "public HTTP";
  const error =
    scenario === "cross-origin"
      ? "Native plugin UI requires the web app served by the connected Gateway. Open https://remote.example and reconnect there."
      : scenario === "no grant"
        ? "Native plugin asset grant unavailable: review"
        : scenario === "authenticated HTTP"
          ? "Native plugin UI requires HTTPS or localhost to authenticate its assets. Open this Gateway through HTTPS/Tailscale Serve, or use its loopback address."
          : null;
  vi.stubGlobal("isSecureContext", secure);
  const request = vi.fn(async (method: string, _params: unknown) =>
    method === "plugins.controlUi.list"
      ? catalog(
          scenario !== "remote empty"
            ? [pluginDescriptor("one", `${assetPath("one", resourceBasePath)}index.js`)]
            : [],
        )
      : { ok: true },
  );
  const refresh = vi.fn(async () => ({
    pluginAssetsRequireAuth: requiresAuth,
    pluginFrameGrants: granted ? grants(resourceBasePath) : [],
  }));
  const context = connectedContext(
    clientFor(request, remote ? "wss://remote.example/ws" : localGateway()),
    configForRuntime(refresh, resourceBasePath),
    resourceBasePath,
    catalogMethods,
  );
  Object.assign(context, { basePath: "/navigation-only" });
  const runtime = runtimeFor(context);
  runtime.start();
  await runtime.refresh();
  expect(runtime.errors).toEqual(error ? [diagnostic(error)] : []);
  const reports = request.mock.calls
    .filter(([method]) => method === "plugins.controlUi.report")
    .map(([, params]) => params);
  expect(reports).toEqual(error ? [{ reports: [activationReport("review", error)] }] : []);
  if (remote) {
    expect(refresh).not.toHaveBeenCalled();
  }
  expect(controlUiLoader.initializeControlUiPlugin).toHaveBeenCalledTimes(loads ? 1 : 0);
  expect(runtime.isLoading("review")).toBe(false);
  expect(runtime.registryStatus).toBe("complete");
});

it("keeps a personal view over activation defaults only while it remains available", async () => {
  let revision = "initial";
  const runtime = runtimeForRequest(async (method) =>
    method === "plugins.controlUi.list" ? catalog([pluginDescriptor(revision)]) : { ok: true },
  );
  initializeWith((host) => {
    host.ui.registerReplacement({ ...view("standard"), surface: "composer" });
    if (revision !== "withdrawn") {
      host.ui.registerReplacement({ ...view("personal"), surface: "composer" });
    }
    host.ui.selectReplacement("composer", revision === "clear" ? null : "standard");
    if (revision === "broken") {
      throw new Error("Upgrade failed");
    }
  });
  runtime.start();
  const selected = () => runtime.selectedReplacement("composer");
  await vi.waitFor(() => expect(selected()?.key).toBe("review/standard"));
  runtime.selectReplacement("composer", "review/personal");
  const original = selected()!;
  original.host.ui.selectReplacement("composer", "standard");
  expect(selected()?.key).toBe("review/personal");
  original.host.ui.selectReplacement("composer", "personal");
  revision = "broken";
  await runtime.refresh();
  expect(selected()?.signal).toBe(original.signal);
  expect(runtime.errors).toContainEqual(diagnostic("Upgrade failed"));
  for (const next of ["updated", "clear"]) {
    revision = next;
    await runtime.refresh();
    expect(selected()?.key).toBe("review/personal");
    expect(original.signal.aborted).toBe(true);
  }
  revision = "withdrawn";
  await runtime.refresh();
  expect(selected()?.key).toBe("review/standard");
  revision = "restored";
  await runtime.refresh();
  selected()!.host.ui.selectReplacement("composer", "personal");
  expect(selected()?.key).toBe("review/personal");
  revision = "reloaded";
  await runtime.refresh();
  expect(selected()?.key).toBe("review/standard");
});

it("reveals the active plugin default when a confirmed view goes away", async () => {
  const peer = { ...pluginDescriptor(), pluginId: "peer" };
  const third = { ...pluginDescriptor(), pluginId: "third" };
  let descriptors = [pluginDescriptor()];
  const runtime = runtimeForRequest(async (method) =>
    method === "plugins.controlUi.list" ? catalog(descriptors) : { ok: true },
  );
  initializeWith((host, owner) => {
    host.ui.registerReplacement({ ...view("custom"), surface: "workspace" });
    host.ui.selectReplacement("workspace", owner.descriptor.pluginId === "third" ? null : "custom");
  });
  runtime.start();
  const selected = () => runtime.selectedReplacement("workspace")?.key;
  await vi.waitFor(() => expect(selected()).toBe("review/custom"));
  runtime.selectReplacement("workspace", "review/custom");
  descriptors = [pluginDescriptor(), peer];
  await runtime.refresh();
  expect(selected()).toBe("review/custom");
  descriptors = [pluginDescriptor(), peer, third];
  await runtime.refresh();
  const other = runtime.registrations("replacements").find((entry) => entry.pluginId === "third")!;
  other.host.ui.selectReplacement("workspace", null);
  expect(selected()).toBe("review/custom");
  descriptors = [peer, third];
  await runtime.refresh();
  expect(selected()).toBe("peer/custom");
  descriptors = [];
  await runtime.refresh();
  expect(selected()).toBeUndefined();
});

it("lets only the selected plugin release a personal view back to Built-in", async () => {
  const descriptors = [pluginDescriptor(), { ...pluginDescriptor(), pluginId: "peer" }];
  const runtime = runtimeForRequest(async (method) =>
    method === "plugins.controlUi.list" ? catalog(descriptors) : { ok: true },
  );
  initializeWith((host) => {
    host.ui.registerReplacement({ ...view("custom"), surface: "workspace" });
  });
  runtime.start();
  await vi.waitFor(() => expect(runtime.registrations("replacements")).toHaveLength(2));
  const views = runtime.registrations("replacements");
  const peer = views.find((entry) => entry.pluginId === "peer")!.host;
  runtime.selectReplacement("workspace", "review/custom");
  peer.ui.selectReplacement("workspace", null);
  expect(runtime.selectedReplacement("workspace")?.key).toBe("review/custom");
  runtime.selectedReplacement("workspace")!.host.ui.selectReplacement("workspace", null);
  expect(runtime.selectedReplacement("workspace")).toBeUndefined();
  peer.ui.selectReplacement("workspace", "custom");
  expect(runtime.selectedReplacement("workspace")).toBeUndefined();
});

it("clears a plugin view when a Gateway module replaces its bundled owner", async () => {
  const bundledDistribution = { packageName: "@example/review", packageVersion: "1.0.0" };
  const bundled = { ...pluginDescriptor(), bundledDistribution };
  packaged.push({ ...bundled, entry: "/assets/review.js", imports: [] });
  let descriptor: PluginsControlUiCatalog["plugins"][number] = bundled;
  const runtime = runtimeForRequest(async (method) =>
    method === "plugins.controlUi.list" ? catalog([descriptor]) : { ok: true },
  );
  initializeWith((host) => {
    host.ui.registerReplacement({ ...view("personal"), surface: "workspace" });
    host.ui.registerReplacement({ ...view("standard"), surface: "workspace" });
    host.ui.selectReplacement("workspace", "standard");
  });
  runtime.start();
  const selected = () => runtime.selectedReplacement("workspace");
  await vi.waitFor(() => expect(selected()?.key).toBe("review/standard"));
  runtime.selectReplacement("workspace", "review/personal");
  const original = selected()!;
  expect(original.key).toBe("review/personal");
  descriptor = pluginDescriptor("two");
  await runtime.refresh();
  expect(original.signal.aborted).toBe(true);
  expect(selected()?.key).toBe("review/standard");
});

it.each([
  "sign-in is refused",
  "access is lost",
  "the plugin is removed",
  "the plugin is removed and the settings refresh fails",
])("keeps a plugin's page through a reconnect until %s", async (ending) => {
  let plugins = [pluginDescriptor()];
  const request = vi.fn(async (method: string) =>
    method === "plugins.controlUi.list" ? catalog(plugins) : { ok: true },
  );
  const context = connectedContext(clientFor(request));
  const onConnection = notifyGatewayListeners(context);
  let abort: AbortController | undefined;
  initializeWith((host, owner) => {
    abort = owner.abort;
    host.subscribe(() => {});
    host.ui.registerNavigation(navigation());
  });
  const runtime = runtimeFor(context);
  runtime.start();
  await vi.waitFor(() => expect(runtime.registrations("navigation")).toHaveLength(1));
  const [page] = runtime.registrations("navigation");
  const { snapshot } = context.gateway;
  Object.assign(snapshot, { phase: "reconnecting" });
  onConnection(snapshot);
  expect(runtime.registrations("navigation")).toEqual([page]);
  request.mockClear();
  Object.assign(snapshot, { phase: "connected" });
  onConnection(snapshot);
  await vi.waitFor(() =>
    expect(request).toHaveBeenCalledWith("plugins.controlUi.list", expect.anything()),
  );
  expect(runtime.registrations("navigation")).toEqual([page]);
  expect(abort?.signal.aborted).toBe(false);
  if (ending === "sign-in is refused") {
    Object.assign(snapshot, { phase: "reconnecting", hello: null });
    onConnection(snapshot);
  } else if (ending === "access is lost") {
    Object.assign(snapshot, { phase: "reconnecting", accessLost: true });
    onConnection(snapshot);
  } else {
    plugins = [];
    const refresh = vi.spyOn(context.config, "refresh");
    if (ending.endsWith("fails")) {
      refresh.mockRejectedValue(new Error("settings unavailable"));
    }
    Object.assign(snapshot, { phase: "reconnecting" });
    onConnection(snapshot);
    Object.assign(snapshot, { phase: "connected" });
    onConnection(snapshot);
    await vi.waitFor(() => expect(abort?.signal.aborted).toBe(true));
    expect(refresh).toHaveBeenCalled();
  }
  expect(runtime.registrations("navigation")).toEqual([]);
  expect(abort?.signal.aborted).toBe(true);
});

it("rebuilds a plugin that does not follow connection changes once the connection returns", async () => {
  const request = vi.fn(async (method: string) =>
    method === "plugins.controlUi.list" ? catalog([pluginDescriptor()]) : { ok: true },
  );
  const context = connectedContext(clientFor(request));
  let onConnection: Parameters<ApplicationContext["gateway"]["subscribe"]>[0] = () => {};
  context.gateway.subscribe = (listener) => {
    onConnection = listener;
    return () => {};
  };
  const aborts: AbortController[] = [];
  initializeWith((host, owner) => {
    aborts.push(owner.abort);
    host.ui.registerNavigation(navigation());
  });
  const runtime = runtimeFor(context);
  runtime.start();
  await vi.waitFor(() => expect(runtime.registrations("navigation")).toHaveLength(1));
  const [page] = runtime.registrations("navigation");
  const { snapshot } = context.gateway;
  Object.assign(snapshot, { phase: "reconnecting" });
  onConnection(snapshot);
  expect(runtime.registrations("navigation")).toEqual([page]);
  Object.assign(snapshot, { phase: "connected" });
  onConnection(snapshot);
  expect(aborts[0]?.signal.aborted).toBe(true);
  await vi.waitFor(() => expect(aborts).toHaveLength(2));
  await vi.waitFor(() => expect(runtime.registrations("navigation")).toHaveLength(1));
  expect(runtime.registrations("navigation")[0]?.signal).not.toBe(page?.signal);
  expect(aborts[1]?.signal.aborted).toBe(false);
});

it("retires a plugin without a listener as soon as the connection returns while a reply is pending", async () => {
  const request = vi.fn(async (method: string) =>
    method === "plugins.controlUi.list" ? catalog([pluginDescriptor()]) : { ok: true },
  );
  const context = connectedContext(clientFor(request));
  const onConnection = notifyGatewayListeners(context);
  const aborts: AbortController[] = [];
  initializeWith((host, owner) => {
    aborts.push(owner.abort);
    host.ui.registerNavigation(navigation());
  });
  const runtime = runtimeFor(context);
  runtime.start();
  await vi.waitFor(() => expect(runtime.registrations("navigation")).toHaveLength(1));
  const reply = createDeferred<boolean>();
  reconnectReply.current = reply.promise;
  onTestFinished(() => {
    reconnectReply.current = undefined;
  });
  const { snapshot } = context.gateway;
  Object.assign(snapshot, { phase: "reconnecting" });
  onConnection(snapshot);
  expect(runtime.registrations("navigation")).toHaveLength(1);
  Object.assign(snapshot, { phase: "connected" });
  onConnection(snapshot);
  expect(aborts[0]?.signal.aborted).toBe(true);
  expect(runtime.registrations("navigation")).toEqual([]);
  reply.resolve(true);
  await vi.waitFor(() => expect(runtime.registrations("navigation")).toHaveLength(1));
  expect(aborts).toHaveLength(2);
  expect(aborts[1]?.signal.aborted).toBe(false);
});

it("keeps the mounted plugin when its update is still loading as the connection drops", async () => {
  let plugins = [pluginDescriptor("one")];
  const request = async (method: string) =>
    method === "plugins.controlUi.list" ? catalog(plugins) : { ok: true };
  const context = connectedContext(clientFor(request));
  let onConnection: Parameters<ApplicationContext["gateway"]["subscribe"]>[0] = () => {};
  context.gateway.subscribe = (listener) => {
    onConnection = listener;
    return () => {};
  };
  const aborts: AbortController[] = [];
  const update = createDeferred();
  initializeWith(async (host, owner) => {
    aborts.push(owner.abort);
    if (owner.descriptor.revision === "two") {
      await update.promise;
    }
    host.ui.registerNavigation(navigation(owner.descriptor.revision));
  });
  const runtime = runtimeFor(context);
  runtime.start();
  await vi.waitFor(() => expect(runtime.registrations("navigation")).toHaveLength(1));
  const [page] = runtime.registrations("navigation");
  plugins = [pluginDescriptor("two")];
  void runtime.refresh();
  await vi.waitFor(() => expect(aborts).toHaveLength(2));
  Object.assign(context.gateway.snapshot, { phase: "reconnecting" });
  onConnection(context.gateway.snapshot);
  update.resolve();
  await vi.waitFor(() => expect(aborts[1]?.signal.aborted).toBe(true));
  expect(aborts[0]?.signal.aborted).toBe(false);
  expect(runtime.registrations("navigation")).toEqual([page]);
});

it("keeps an explicit Built-in workspace until the client is replaced", async () => {
  let revision = "one";
  const request = async (method: string) =>
    method === "plugins.controlUi.list" ? catalog([pluginDescriptor(revision)]) : { ok: true };
  const context = connectedContext(clientFor(request));
  let onConnection: Parameters<ApplicationContext["gateway"]["subscribe"]>[0] = () => {};
  context.gateway.subscribe = (listener) => {
    onConnection = listener;
    return () => {};
  };
  initializeWith((host) => {
    host.ui.registerReplacement({ ...view("custom"), surface: "workspace" });
    host.ui.selectReplacement("workspace", "custom");
  });
  const runtime = runtimeFor(context);
  const selected = () => runtime.selectedReplacement("workspace");
  runtime.start();
  await vi.waitFor(() => expect(selected()?.key).toBe("review/custom"));
  const active = selected()!.host;
  runtime.selectReplacement("workspace", null);
  active.ui.selectReplacement("workspace", null);
  active.ui.selectReplacement("workspace", "custom");
  expect(selected()).toBeUndefined();
  revision = "two";
  await runtime.refresh();
  expect(runtime.errors).toEqual([]);
  expect(selected()).toBeUndefined();
  Object.assign(context.gateway.snapshot, { client: clientFor(request) });
  onConnection(context.gateway.snapshot);
  await vi.waitFor(() => expect(selected()?.key).toBe("review/custom"));
  selected()!.host.ui.selectReplacement("workspace", null);
  revision = "three";
  await runtime.refresh();
  expect(selected()?.key).toBe("review/custom");
});

it.each(["plugins.changed", "plugins.controlUi.changed"] as const)(
  "reconciles native UI on %s without retiring the unchanged connection",
  async (event) => {
    let revision: string | null = "one";
    const descriptor = (version: string): PluginsControlUiCatalog["plugins"][number] => ({
      ...pluginDescriptor(version),
      uiCapabilities: ["replacement", "widget", "navigation"],
    });
    const request = async (method: string) => {
      if (method === "plugins.controlUi.list") {
        return catalog(revision ? [descriptor(revision)] : []);
      }
      if (method === "plugins.controlUi.report") {
        return { ok: true };
      }
      throw new Error(`Unexpected request: ${method}`);
    };
    const context = connectedContext(clientFor(request));
    let onConnection: Parameters<ApplicationContext["gateway"]["subscribe"]>[0] = () => {};
    let onEvent: Parameters<ApplicationContext["gateway"]["subscribeEvents"]>[0] = () => {};
    context.gateway.subscribe = (listener) => {
      onConnection = listener;
      return () => {};
    };
    context.gateway.subscribeEvents = (listener) => {
      onEvent = listener;
      return () => {};
    };
    const page = navigation();
    initializeWith((host, owner) => {
      host.ui.registerNavigation(page);
      host.ui.registerReplacement({
        ...view("composer", owner.descriptor.revision),
        surface: "composer",
      });
    });
    const runtime = runtimeFor(context);
    expect(runtime.revision).toBe(0);
    const changed = async (next: string | null) => {
      revision = next;
      onEvent(createGatewayEvent(event, {}));
      await vi.waitFor(() => expect(runtime.isLoading("review")).toBe(false));
    };
    try {
      runtime.start();
      await vi.waitFor(() => expect(runtime.registrations("replacements")).toHaveLength(1));
      runtime.selectReplacement("composer", "review/composer");
      const first = runtime.selectedReplacement("composer")!;
      const revisionBeforeMutation = runtime.revision;
      const observed: [number, string | undefined][] = [];
      const stopObserving = runtime.subscribe(() => {
        observed.push([runtime.revision, runtime.registrations("navigation")[0]?.value.label]);
      });
      page.label = "Updated board";
      first.host.ui.invalidate();
      stopObserving();
      expect(runtime.registrations("navigation")[0]?.value).toBe(page);
      expect(observed).toEqual([[revisionBeforeMutation + 1, "Updated board"]]);

      expect(runtime.errors).toEqual([]);
      first.host.ui.registerWidget(view("late"));
      expect(runtime.registrations("widgets")).toHaveLength(1);
      expect(runtime.errors).toEqual([]);
      const removePanel = first.host.ui.registerPanel(view("undeclared"));
      expect(runtime.registrations("panels")).toHaveLength(1);
      const warning = diagnostic(
        'Registered UI capability "panel" is missing from uiCapabilities in openclaw.plugin.json.',
      );
      expect(runtime.errors).toContainEqual(warning);
      runtime.reportError("review", "Activation receipt unavailable");
      expect(runtime.errors).toContainEqual(warning);
      expect(runtime.errors).toContainEqual(diagnostic("Activation receipt unavailable"));

      await changed("one");
      expect(runtime.selectedReplacement("composer")?.signal).toBe(first.signal);
      expect(runtime.registrations("replacements")[0]?.host).toBe(first.host);
      expect(first.signal.aborted).toBe(false);
      expect(runtime.errors).toContainEqual(warning);
      removePanel();
      expect(runtime.errors).toEqual([]);

      await changed("two");
      const second = runtime.selectedReplacement("composer")!;
      expect(second).toMatchObject({ value: { label: "two" }, signal: { aborted: false } });
      expect(first.signal.aborted).toBe(true);

      await changed(null);
      expect(runtime.registrations("replacements")).toEqual([]);
      expect(runtime.selectedReplacement("composer")).toBeUndefined();
      expect(second.signal.aborted).toBe(true);
      await expect(second.host.request("plugins.uiDescriptors", {})).rejects.toThrow(
        "This plugin UI activation has ended",
      );

      await changed("two");
      expect(runtime.registrations("replacements")).toHaveLength(1);
      expect(runtime.selectedReplacement("composer")).toBeUndefined();
      runtime.selectReplacement("composer", "review/composer");
      const reinstalled = runtime.selectedReplacement("composer")!;
      Object.assign(context.gateway.snapshot, { client: clientFor(request) });
      onConnection(context.gateway.snapshot);
      await vi.waitFor(() => {
        expect(runtime.registrations("replacements")).toHaveLength(1);
        expect(runtime.isLoading("review")).toBe(false);
      });
      expect(reinstalled.signal.aborted).toBe(true);
      expect(runtime.selectedReplacement("composer")).toBeUndefined();
    } finally {
      runtime.dispose();
    }
  },
);

it.each(["session", "header", "composer"] as const)(
  "localizes missing %s actions with complete recovery copy",
  async (placement) => {
    const runtime = runtimeForRequest(async () => catalog([]));
    const translate = vi.spyOn(i18n, "t").mockReturnValue("localized action failure");
    onTestFinished(() => translate.mockRestore());
    await expect(
      runControlUiPluginAction({
        runtime,
        id: "review/missing",
        placement,
        sessionKey: "agent:main:test",
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("localized action failure");
    expect(translate).toHaveBeenCalledWith(
      placement === "session" ? "pluginUi.actionSessionUnavailable" : "pluginUi.actionInactiveView",
    );
  },
);

it.each(["header", "session"] as const)("localizes unavailable %s actions", async (placement) => {
  initializeWith((host) => {
    host.ui.registerAction({
      id: "blocked",
      label: "Plugin label",
      placement,
      resolve: () => ({ disabled: true }),
      run: vi.fn(),
    });
  });
  const runtime = runtimeForRequest(async () => catalog([pluginDescriptor()]));
  runtime.start();
  await runtime.refresh();
  const translate = vi.spyOn(i18n, "t").mockReturnValue("localized unavailable action");
  onTestFinished(() => translate.mockRestore());
  await expect(
    runControlUiPluginAction({
      runtime,
      id: "review/blocked",
      placement,
      sessionKey: "agent:main:test",
      session: { key: "agent:main:test", kind: "direct", updatedAt: 1 },
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow("localized unavailable action");
  expect(translate).toHaveBeenCalledWith(
    placement === "session"
      ? "pluginUi.actionUnavailableSession"
      : "pluginUi.actionUnavailableView",
  );
});

it.each([true, false])(
  "localizes activation timeouts (catalog available=%s)",
  async (catalogAvailable) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const message = catalogAvailable ? "localized activation timeout" : "localized recovery";
    const translate = vi
      .spyOn(i18n, "t")
      .mockImplementation((key) =>
        key === "pluginUi.activationTimedOut" && !catalogAvailable ? key : message,
      );
    onTestFinished(() => translate.mockRestore());
    initializeWith(() => new Promise<void>(() => {}));
    const runtime = runtimeForRequest(async () => catalog([pluginDescriptor()]));
    runtime.start();
    const pending = runtime.refresh();
    await vi.waitFor(() => expect(controlUiLoader.initializeControlUiPlugin).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(15_000);
    await pending;
    expect(runtime.errors).toContainEqual(expect.objectContaining({ message }));
    expect(translate).toHaveBeenCalledWith("pluginUi.activationTimedOut");
  },
);

it.each(["config publication", "grant renewal"] as const)(
  "activates a native plugin whose asset grant arrives by %s",
  async (source) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    vi.stubGlobal("isSecureContext", true);
    let granted = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          basePath: "",
          pluginAssetsRequireAuth: true,
          pluginFrameGrants: granted ? grants() : [],
        }),
      ),
    );
    const config = createApplicationConfigCapability({ resourceBasePath: "" });
    const request = vi.fn(async (method: string, _params: unknown) =>
      method === "plugins.controlUi.list"
        ? catalog([pluginDescriptor("one", `${assetPath()}index.js`)])
        : { ok: true },
    );
    initializeWith((host) => {
      host.ui.registerNavigation(navigation());
    });
    const runtime = runtimeFor(connectedContext(clientFor(request), config, "", catalogMethods));
    runtime.start();
    await runtime.refresh();
    expect(runtime.errors).toEqual([diagnostic("Native plugin asset grant unavailable: review")]);
    expect(controlUiLoader.initializeControlUiPlugin).not.toHaveBeenCalled();
    granted = true;
    if (source === "config publication") {
      await config.refresh();
    } else {
      await vi.advanceTimersByTimeAsync(150_000);
    }
    await vi.waitFor(() => expect(runtime.registrations("navigation")).toHaveLength(1));
    expect(runtime.errors).toEqual([]);
    await vi.waitFor(() =>
      expect(request.mock.calls.at(-1)).toEqual([
        "plugins.controlUi.report",
        { reports: [activationReport("review")] },
      ]),
    );
  },
);

it("publishes only registered plugin destinations to an opted-in iOS document", async () => {
  const postMessage = vi.fn().mockResolvedValue(true);
  vi.stubGlobal("webkit", { messageHandlers: { openclawDeviceSettings: { postMessage } } });
  let installed = true;
  const context = connectedContext(
    clientFor(async (method) =>
      method === "plugins.controlUi.list" ? catalog(installed ? [pluginDescriptor()] : []) : {},
    ),
  );
  Object.assign(context, { basePath: "" });
  initializeWith((host) => {
    host.ui.registerPage(view("page"));
    host.ui.registerNavigation(navigation());
    host.ui.registerNavigation({
      id: "detail",
      label: "Details",
      page: { id: "page", params: { q: "&id=evil" } },
    });
    host.ui.registerNavigation({ id: "missing", label: "Missing", page: { id: "absent" } });
  });
  const runtime = runtimeFor(context);
  runtime.start();
  await vi.waitFor(() => expect(runtime.registrations("navigation")).toHaveLength(3));
  expect(postMessage).not.toHaveBeenCalled();
  vi.stubGlobal("openclawIOSPluginPages", true);
  await runtime.refresh();
  expect(postMessage).toHaveBeenLastCalledWith({
    kind: "pluginPages",
    pages: [
      {
        pluginId: "review",
        navigationId: "detail",
        pageId: "page",
        label: "Details",
        params: { q: "&id=evil" },
      },
      { pluginId: "review", navigationId: "page", pageId: "page", label: "Page", params: {} },
    ],
  });
  installed = false;
  await runtime.refresh();
  expect(postMessage).toHaveBeenLastCalledWith({ kind: "pluginPages", pages: [] });
});
