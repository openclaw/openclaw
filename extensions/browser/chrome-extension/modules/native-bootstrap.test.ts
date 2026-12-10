import { afterEach, describe, expect, it, vi } from "vitest";
import { chromeEvent, storageArea } from "./browser.test-support.js";
import {
  createNativeBootstrapController,
  discardRetiredCopilotState,
  inspectRelayHost,
  prepareRetiredCopilotState,
  requestRelayEnsure,
} from "./native-bootstrap.js";

const olderHostProof = vi.hoisted(() => ({ v2: vi.fn(), owner: vi.fn() }));
vi.mock("./relay-connection.js", () => ({
  verifyRelayAuthV2: olderHostProof.v2,
  verifyLegacyRelayOwner: olderHostProof.owner,
}));

const CUSTODY_BLOCKED_KEY = "retiredCopilotCustodyBlockedV1";
const RETAINED_LOCAL = {
  relayUrl: "ws://127.0.0.1:18789/extension",
  token: "test-relay-key",
  accessMode: "selected",
  deniedTabIdsV1: [7],
  nativeBootstrapDisabled: true,
};

const cleanupStages = [
  "marker_set",
  "session_remove",
  "retired_local_remove",
  "marker_remove",
] as const;
type CleanupFailureStage = (typeof cleanupStages)[number];

type EnsurePortScript = (request: { nonce: string }) => unknown;

function nativePort(script?: EnsurePortScript | "disconnect") {
  const onMessage = chromeEvent<[unknown]>();
  const onDisconnect = chromeEvent<[]>();
  return {
    disconnect: vi.fn(() => onDisconnect.emit()),
    onMessage,
    onDisconnect,
    postMessage: vi.fn((request: { nonce: string }) => {
      if (script) {
        queueMicrotask(() => {
          if (script === "disconnect") {
            onDisconnect.emit();
          } else {
            onMessage.emit(script(request));
          }
        });
      }
    }),
  };
}

function cleanupStorage(params: { registry?: unknown; failureStage?: CleanupFailureStage }) {
  let failureStage = params.failureStage;
  const failAt = (stage: CleanupFailureStage) => {
    if (failureStage === stage) {
      throw new Error(`${stage} failed`);
    }
  };
  const local = storageArea(
    {
      ...RETAINED_LOCAL,
      copilotDeviceIdentitiesV1: { device: "identity" },
      copilotDeviceTokensV1: { device: "token" },
      copilotSessionRegistryV1: params.registry,
    },
    (operation, keys) => {
      if (operation === "get") {
        return;
      }
      const removal = keys.includes(CUSTODY_BLOCKED_KEY) ? "marker_remove" : "retired_local_remove";
      failAt(operation === "set" ? "marker_set" : removal);
    },
  );
  const session = storageArea(
    {
      copilotBrowserInstanceV1: "browser-instance",
      copilotPanelBindingsV1: { 7: "panel-binding" },
    },
    () => failAt("session_remove"),
  );
  const chromeApi = { storage: { local, session } };
  return {
    local,
    session,
    prepare: () => {
      vi.stubGlobal("chrome", chromeApi);
      return prepareRetiredCopilotState();
    },
    discard: () => {
      vi.stubGlobal("chrome", chromeApi);
      return discardRetiredCopilotState();
    },
    retry: () => {
      failureStage = undefined;
    },
    expectClean: () => {
      expect(local.values).toEqual(RETAINED_LOCAL);
      expect(session.values).toEqual({});
    },
  };
}

describe("retired copilot custody", () => {
  it("preserves every retired key when the registry read fails", async () => {
    const storage = cleanupStorage({});
    storage.local.get.mockRejectedValue(new Error("storage unavailable"));
    const beforeLocal = structuredClone(storage.local.values);
    const beforeSession = structuredClone(storage.session.values);

    await expect(storage.prepare()).resolves.toEqual({ blocked: true });

    expect(storage.local.remove).not.toHaveBeenCalled();
    expect(storage.session.remove).not.toHaveBeenCalled();
    expect(storage.local.values).toEqual(beforeLocal);
    expect(storage.session.values).toEqual(beforeSession);
  });

  it.each(cleanupStages)(
    "keeps cleanup restart-safe when %s fails and an explicit retry finishes",
    async (stage) => {
      const storage = cleanupStorage({
        registry: { sessions: { 7: { creationPending: true } }, pendingArchives: [] },
        failureStage: stage,
      });

      await expect(storage.discard()).rejects.toThrow("failed");
      if (stage === "marker_set") {
        expect(storage.local.values).toHaveProperty("copilotSessionRegistryV1");
        expect(storage.local.values).not.toHaveProperty(CUSTODY_BLOCKED_KEY);
      } else {
        expect(storage.local.values[CUSTODY_BLOCKED_KEY]).toBe(true);
      }
      if (stage === "session_remove") {
        expect(storage.local.values).toHaveProperty("copilotSessionRegistryV1");
      }
      if (stage === "marker_remove") {
        expect(storage.local.values).not.toHaveProperty("copilotSessionRegistryV1");
      }

      await expect(storage.prepare()).resolves.toEqual({ blocked: true });
      storage.retry();
      await expect(storage.discard()).resolves.toBeUndefined();
      storage.expectClean();
    },
  );

  it("retries harmless cleanup after session removal fails", async () => {
    const storage = cleanupStorage({
      registry: { sessions: {}, pendingArchives: [] },
      failureStage: "session_remove",
    });

    await expect(storage.prepare()).resolves.toEqual({ blocked: true });
    expect(storage.local.values).not.toHaveProperty(CUSTODY_BLOCKED_KEY);
    expect(storage.local.values).toHaveProperty("copilotSessionRegistryV1");

    storage.retry();
    await expect(storage.prepare()).resolves.toEqual({ blocked: false });
    storage.expectClean();
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(["current", "re-enabled"])(
  "settles a stuck native call after %s ownership",
  async (ownership) => {
    vi.useFakeTimers();
    vi.stubGlobal("crypto", {
      getRandomValues: vi.fn((bytes: Uint8Array) => {
        bytes.set(Uint8Array.from({ length: 16 }, (_, index) => index * 17));
        return bytes;
      }),
    });
    const local = storageArea();
    const port = nativePort();
    const chromeApi = {
      runtime: { connectNative: vi.fn(() => port) },
      storage: { local },
    };
    vi.stubGlobal("chrome", chromeApi);
    const controller = createNativeBootstrapController({
      getPairing: async () => null,
      applyPairing: vi.fn(),
    });

    const attempt = controller.attempt();
    await vi.advanceTimersByTimeAsync(0);
    expect(port.postMessage).toHaveBeenCalledWith({
      v: 1,
      op: "bootstrap",
      nonce: "ABEiM0RVZneImaq7zN3u_w",
      authVersion: 3,
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(local.values).toEqual({});
    if (ownership !== "current") {
      await controller.disableSynchronously();
      await controller.enable({ attemptNow: false });
    }
    await vi.advanceTimersByTimeAsync(1);

    await expect(attempt).resolves.toEqual(
      ownership === "current"
        ? { status: "retrying", code: "native_host_timeout" }
        : { status: "superseded" },
    );
    await expect(controller.status()).resolves.toEqual(
      ownership === "current"
        ? { disabled: false, state: "retrying", failureCode: "native_host_timeout" }
        : { disabled: false, state: "waiting" },
    );
    expect(port.disconnect).toHaveBeenCalledOnce();
  },
);

function ensureChromeApi(script: EnsurePortScript | "disconnect") {
  vi.stubGlobal("chrome", {
    runtime: { connectNative: vi.fn(() => nativePort(script)), lastError: undefined },
  });
}

describe("requestRelayEnsure", () => {
  it("settles the exact relay wake-up request after the native host answers", async () => {
    ensureChromeApi((request) => {
      expect(request).toEqual({
        v: 1,
        op: "ensure_relay",
        nonce: expect.any(String),
        relayPort: 20123,
      });
      return { v: 1, ok: true, nonce: request.nonce, relay: "spawned" };
    });
    await expect(requestRelayEnsure(20123)).resolves.toBeUndefined();
  });

  it("reports native disconnection to the reconnect owner's failure handler", async () => {
    ensureChromeApi("disconnect");
    await expect(requestRelayEnsure(20123)).rejects.toThrow("Native messaging host disconnected.");
  });
});

describe("native relay host inspection", () => {
  it("uses the exact legacy bootstrap envelope only after invalid_request", async () => {
    const local = storageArea();
    const requests: unknown[] = [];
    vi.stubGlobal("chrome", {
      storage: { local },
      runtime: {
        connectNative: vi.fn(() =>
          nativePort((request) => {
            requests.push(request);
            return requests.length === 1
              ? { v: 1, ok: false, code: "invalid_request" }
              : {
                  v: 1,
                  ok: true,
                  nonce: request.nonce,
                  pairingString: "ws://127.0.0.1:18797/extension#" + "a".repeat(64),
                };
          }),
        ),
      },
    });
    const applyPairing = vi.fn(async () => ({ ok: true }));
    const controller = createNativeBootstrapController({
      getPairing: async () => null,
      applyPairing,
    });
    expect(await controller.attempt()).toEqual({ status: "paired" });
    expect(requests).toEqual([
      { v: 1, op: "bootstrap", nonce: expect.any(String), authVersion: 3 },
      { v: 1, op: "bootstrap", nonce: expect.any(String) },
    ]);
    expect(applyPairing).toHaveBeenCalledWith(
      expect.objectContaining({ pairing: expect.objectContaining({ authVersion: 2 }) }),
    );
  });

  it("does not attempt v2 when the inspected owner supports v3", async () => {
    const target = {
      snapshot: "1".repeat(64),
      relayUrl: "ws://127.0.0.1:18797/extension",
      gatewayUrl: "",
      owner: "2".repeat(64),
      browserProfile: "chrome",
      keyId: "a".repeat(22),
      listener: "relay:18797",
      localRelayPort: 18797,
      authVersion: 3 as const,
    };
    const websocket = vi.fn();
    vi.stubGlobal("WebSocket", websocket);
    ensureChromeApi((request) => ({
      v: 1,
      ok: true,
      nonce: request.nonce,
      pairingString: `${target.relayUrl}#${"a".repeat(64)}`,
    }));
    await expect(
      inspectRelayHost({ relayUrl: target.relayUrl, token: "a".repeat(64) }, target),
    ).rejects.toThrow("not verified");
    expect(websocket).not.toHaveBeenCalled();
  });
});

it.each([
  "wss://gateway.example/browser/extension",
  "ws://127.0.0.1:18789/browser/extension",
  "ws://127.0.0.1:17777/extension",
  "ws://localhost:18797/extension",
])("refuses rollback proof from a different saved endpoint %s", async (relayUrl) => {
  const native = vi.fn();
  vi.stubGlobal("chrome", { runtime: { connectNative: native } });
  await expect(
    inspectRelayHost(
      { relayUrl, token: "a".repeat(64) },
      {
        snapshot: "1".repeat(64),
        relayUrl,
        gatewayUrl: "",
        owner: "2".repeat(64),
        browserProfile: "chrome",
        keyId: "a".repeat(22),
        listener: "relay:18797",
        localRelayPort: 18797,
        authVersion: 3,
      },
    ),
  ).rejects.toThrow("cannot verify an older host directly");
  expect(native).not.toHaveBeenCalled();
});

it.each([false, true])(
  "requires the actual old serving owner behind a released native host (healthyV3=%s)",
  async (healthyV3) => {
    const token = "a".repeat(64);
    const pairing = { relayUrl: "ws://127.0.0.1:18797/extension", token, authVersion: 3 as const };
    const target = {
      snapshot: "1".repeat(64),
      relayUrl: pairing.relayUrl,
      gatewayUrl: "",
      owner: "2".repeat(64),
      browserProfile: "chrome",
      keyId: "a".repeat(22),
      listener: "relay:18797",
      localRelayPort: 18797,
      authVersion: 3 as const,
    };
    const requests: unknown[] = [];
    olderHostProof.v2.mockResolvedValue("E".repeat(22));
    if (healthyV3) {
      olderHostProof.owner.mockRejectedValue(new Error("modern owner"));
    } else {
      olderHostProof.owner.mockResolvedValue("E".repeat(22));
    }
    ensureChromeApi((request) => {
      requests.push(request);
      return requests.length === 1
        ? { v: 1, ok: false, code: "invalid_request" }
        : { v: 1, ok: true, nonce: request.nonce, pairingString: `${pairing.relayUrl}#${token}` };
    });
    const result = inspectRelayHost(pairing, target);
    if (healthyV3) {
      await expect(result).rejects.toThrow("modern owner");
    } else {
      await expect(result).resolves.toEqual({
        snapshot: target.snapshot,
        authVersion: 2,
        supportsV3: false,
        instanceId: "E".repeat(22),
      });
    }
    expect(requests).toEqual([
      { v: 1, op: "bootstrap", nonce: expect.any(String), authVersion: 3 },
      { v: 1, op: "bootstrap", nonce: expect.any(String) },
    ]);
    expect(olderHostProof.owner).toHaveBeenCalledWith({ token, port: 18797, profile: "chrome" });
  },
);

it("keeps a saved remote v2 pairing independent of the native host", async () => {
  const connectNative = vi.fn();
  vi.stubGlobal("chrome", { storage: { local: storageArea() }, runtime: { connectNative } });
  const controller = createNativeBootstrapController({
    getPairing: async () => ({
      relayUrl: "wss://remote.example/browser/extension",
      token: "a".repeat(64),
      authVersion: 2,
    }),
    applyPairing: vi.fn(),
  });
  await expect(controller.attempt({ refreshExisting: true })).resolves.toEqual({
    status: "existing",
  });
  expect(connectNative).not.toHaveBeenCalled();
});

describe("native local pairing migration", () => {
  const token = "a".repeat(64);
  const owner = "b".repeat(64);
  const descriptor = (kind: "relay" | "gateway", port: number) => {
    const url = new URL(
      `ws://127.0.0.1:${port}/${kind === "relay" ? "extension" : "browser/extension"}`,
    );
    for (const [key, value] of Object.entries({
      schema: "1",
      auth: "3",
      owner,
      browserProfile: "work",
      keyId: "c".repeat(22),
      relayPort: "18797",
      listener: `${kind}:${port}`,
    })) {
      url.searchParams.set(key, value);
    }
    return `${url}#${token}`;
  };
  it.each([
    ["ws://localhost:18797/extension?profile=work", "relay", 18797, true],
    ["ws://[::1]:18797/extension", "relay", 18797, true],
    ["wss://localhost:18797/extension", "relay", 18797, true],
    ["ws://127.3.2.1:18797/extension", "relay", 18797, true],
    ["ws://[::ffff:127.0.0.1]:18797/extension", "relay", 18797, true],
    ["wss://localhost:18789/browser/extension?profile=work", "gateway", 18789, true],
    ["ws://[::1]:18789/browser/extension", "gateway", 18789, true],
    ["ws://localhost:18798/extension", "relay", 18797, false],
    ["ws://localhost:18797/extension?profile=other", "relay", 18797, false],
    ["ws://localhost:18790/browser/extension", "gateway", 18789, false],
    ["wss://remote.example:18789/browser/extension", "gateway", 18789, false],
  ] as const)(
    "matches only the trusted local relationship %s",
    async (relayUrl, kind, port, matches) => {
      const pairing = { relayUrl, token, authVersion: 2 as const, accessMode: "selected" as const };
      const applyPairing = vi.fn(async () => ({ ok: true }));
      vi.stubGlobal("chrome", {
        storage: { local: storageArea() },
        runtime: {
          connectNative: vi.fn(() =>
            nativePort((request) => ({
              v: 1,
              ok: true,
              nonce: request.nonce,
              pairingString: descriptor(kind, port),
            })),
          ),
        },
      });
      const controller = createNativeBootstrapController({
        getPairing: async () => pairing,
        applyPairing,
      });
      await expect(controller.attempt({ refreshExisting: true })).resolves.toEqual({
        status: matches ? "paired" : "existing",
      });
      if (matches) {
        expect(applyPairing).toHaveBeenCalledWith(
          expect.objectContaining({
            source: "native-migration",
            accessMode: "selected",
            expectedPairing: { relayUrl, token },
            pairing: expect.objectContaining({
              relayUrl,
              authVersion: 3,
              listener: `${kind}:${port}`,
              browserProfile: "work",
            }),
          }),
        );
      } else {
        expect(applyPairing).not.toHaveBeenCalled();
      }
    },
  );
});
