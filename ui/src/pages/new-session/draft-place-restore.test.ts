/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupSolid } from "../../test-helpers/mount-solid.ts";
import { mount as mountPaletteDraft } from "../../test-helpers/palette-session-draft.tsx";
import { DraftEnvironmentInventory } from "./draft-environment-inventory.ts";
import { createRepositoryFixture } from "./draft-place-state.test-support.ts";
import { PREFS_MIGRATION_KEY } from "./preferences.ts";

afterEach(() => {
  cleanupSolid();
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

async function createInventoryFixture(params: {
  environments: unknown[];
  nodeList?: () => Promise<unknown>;
  canVerifyPairing?: boolean;
  skip?: boolean;
}) {
  const fixture = createRepositoryFixture();
  const nodeList = params.nodeList ?? vi.fn(async () => ({ nodes: [] }));
  const inventoryRequest = vi.fn(async (method: string) => {
    if (method === "environments.list") {
      return { environments: params.environments };
    }
    if (method === "node.list") {
      return nodeList();
    }
    throw new Error(`unexpected method: ${method}`);
  });
  const inventory = new DraftEnvironmentInventory(
    () => ({
      client: {
        request: inventoryRequest as <T = unknown>(method: string, params?: unknown) => Promise<T>,
      },
      runtimeId: undefined,
      skip: params.skip ?? false,
      canVerifyPairing: params.canVerifyPairing ?? true,
    }),
    () => {
      fixture.state.restorePreferenceSelections();
    },
  );
  Object.defineProperty(fixture.gateway, "environments", {
    configurable: true,
    get: () => inventory.environments,
  });
  Object.assign(fixture.gateway, { inventory });
  await inventory.start();
  return { ...fixture, inventory, inventoryRequest, nodeList };
}

describe("restoreDraftPlacePreferences deleted device recovery", () => {
  it("falls back to local and clears stale preference only after authoritative node.list confirms deletion", async () => {
    const deletedDeviceId = "816a0573a94b2b24785bfb4206453c7606cfe352d8668bde36f987f7f6bdbb7d";
    const { state, readPreference, persistPreference, inventoryRequest } =
      await createInventoryFixture({
        environments: [{ id: "gateway", type: "local", status: "available" }],
        nodeList: vi.fn(async () => ({ nodes: [] })),
      });
    readPreference.mockReturnValue({
      where: { kind: "device", id: deletedDeviceId },
      thinkingLevel: "medium",
      workspace: "/workspace",
      folder: "/workspace",
    });

    state.adoptAgentDefaults();
    state.restorePreferenceSelections();

    await vi.waitFor(() =>
      expect(persistPreference).toHaveBeenCalledWith("main", "/workspace", {
        where: { kind: "local" },
      }),
    );
    expect(inventoryRequest).toHaveBeenCalledWith("node.list", {});
    expect(state.deviceId).toBe("");
    expect(state.autoDevice).toBe(false);
    expect(state.devicePlacement()).toMatchObject({
      ready: true,
      disabledReason: undefined,
    });
  });

  it("preserves a still-paired device when an incomplete environments.list omits all nodes", async () => {
    const pairedDeviceId = "paired-hidden-by-corrupt-worker";
    const { state, readPreference, persistPreference, inventoryRequest } =
      await createInventoryFixture({
        // Mirrors listGatewayEnvironments when a worker inventory row is unreadable:
        // environments.list succeeds with gateway + error worker row and omits every node.
        environments: [
          { id: "gateway", type: "local", status: "available" },
          {
            id: "worker-corrupt",
            type: "worker",
            status: "error",
            label: "worker-corrupt: Saved environment JSON is malformed.",
          },
        ],
        nodeList: vi.fn(async () => ({
          nodes: [{ nodeId: pairedDeviceId, paired: true, connected: false }],
        })),
      });
    readPreference.mockReturnValue({
      where: { kind: "device", id: pairedDeviceId },
      workspace: "/workspace",
      folder: "/workspace",
    });

    state.adoptAgentDefaults();
    state.restorePreferenceSelections();

    await vi.waitFor(() => expect(state.deviceId).toBe(pairedDeviceId));
    expect(inventoryRequest).toHaveBeenCalledWith("node.list", {});
    expect(persistPreference).not.toHaveBeenCalledWith("main", "/workspace", {
      where: { kind: "local" },
    });
  });

  it("preserves the saved device when authoritative pairing completeness is unavailable", async () => {
    const savedDeviceId = "paired-unverifiable-device";
    const { state, readPreference, persistPreference } = await createInventoryFixture({
      environments: [{ id: "gateway", type: "local", status: "available" }],
      nodeList: vi.fn(async () => {
        throw new Error("node.list unavailable");
      }),
    });
    readPreference.mockReturnValue({
      where: { kind: "device", id: savedDeviceId },
      workspace: "/workspace",
      folder: "/workspace",
    });

    state.adoptAgentDefaults();
    state.restorePreferenceSelections();

    await vi.waitFor(() => expect(state.deviceId).toBe(savedDeviceId));
    expect(persistPreference).not.toHaveBeenCalledWith("main", "/workspace", {
      where: { kind: "local" },
    });
  });

  it("preserves a still-paired offline device present in environments.list without querying node.list", async () => {
    const offlineDeviceId = "paired-offline-device";
    const { state, readPreference, persistPreference, inventoryRequest } =
      await createInventoryFixture({
        environments: [
          { id: "gateway", type: "local", status: "available" },
          {
            id: `node:${offlineDeviceId}`,
            type: "node",
            label: "Offline Mac",
            status: "unavailable",
            sessionHost: true,
          },
        ],
      });
    readPreference.mockReturnValue({
      where: { kind: "device", id: offlineDeviceId },
      workspace: "/workspace",
      folder: "/workspace",
    });

    state.adoptAgentDefaults();
    state.restorePreferenceSelections();

    expect(state.deviceId).toBe(offlineDeviceId);
    expect(state.devicePlacement().ready).toBe(false);
    expect(inventoryRequest).not.toHaveBeenCalledWith("node.list", expect.anything());
    expect(persistPreference).not.toHaveBeenCalledWith("main", "/workspace", {
      where: { kind: "local" },
    });
  });

  it("recovers Ctrl+K Compose with Remember unchecked, submits to Local, and reopens unblocked", async () => {
    const deletedDeviceId = "816a0573a94b2b24785bfb4206453c7606cfe352d8668bde36f987f7f6bdbb7d";
    const { host, context, request } = await mountPaletteDraft({
      selfUser: { id: "alice" },
      methods: [
        "agents.list",
        "environments.list",
        "node.list",
        "sessions.create",
        "sessions.send",
        "users.prefs.get",
        "users.prefs.set",
      ],
      request: async (method) => {
        if (method === "users.prefs.get") {
          return {
            status: "ok",
            entries: {
              [PREFS_MIGRATION_KEY]: true,
              "new-session.v1:main": {
                where: { kind: "device", id: deletedDeviceId },
                thinkingLevel: "medium",
                workspace: "/workspace",
                folder: "/workspace",
              },
            },
          };
        }
        if (method === "environments.list") {
          return { environments: [{ id: "gateway", type: "local", status: "available" }] };
        }
        if (method === "node.list") {
          return { nodes: [] };
        }
        return {};
      },
    });
    const create = vi.mocked(context.sessions.createResult);
    create.mockResolvedValue({
      key: "agent:main:dashboard:compose-recovered",
      initialRun: { status: "idle" },
    });

    host.draft.setMessage("Ship after deleted device recovery");
    await vi.waitFor(() => {
      expect(request).toHaveBeenCalledWith("node.list", {});
      expect(host.draft.canSubmit).toBe(true);
    });
    expect(host.draft.blockedSubmitNotice).toBeUndefined();
    await host.draft.submit();

    expect(create).toHaveBeenCalledWith(
      expect.not.objectContaining({ nodeId: deletedDeviceId }),
      expect.anything(),
    );

    // Reopen Ctrl+K Compose (still Remember unchecked): remains recovered to Local and unblocked.
    host.paletteOpen = true;
    host.draft.open();
    await host.updateComplete;
    host.draft.setMessage("Second prompt after reopen");
    await vi.waitFor(() => expect(host.draft.canSubmit).toBe(true));
    expect(host.draft.blockedSubmitNotice).toBeUndefined();
    expect(request).not.toHaveBeenCalledWith("users.prefs.set", expect.anything());
    host.remove();
  });

  it("retains a still-paired device in Ctrl+K Compose when incomplete environments.list hides nodes", async () => {
    const pairedDeviceId = "paired-hidden-compose-device";
    const { host, request } = await mountPaletteDraft({
      selfUser: { id: "alice" },
      methods: [
        "agents.list",
        "environments.list",
        "node.list",
        "sessions.create",
        "sessions.send",
        "users.prefs.get",
        "users.prefs.set",
      ],
      request: async (method) => {
        if (method === "users.prefs.get") {
          return {
            status: "ok",
            entries: {
              [PREFS_MIGRATION_KEY]: true,
              "new-session.v1:main": {
                where: { kind: "device", id: pairedDeviceId },
                workspace: "/workspace",
                folder: "/workspace",
              },
            },
          };
        }
        if (method === "environments.list") {
          return {
            environments: [
              { id: "gateway", type: "local", status: "available" },
              {
                id: "worker-corrupt",
                type: "worker",
                status: "error",
                label: "worker-corrupt: Saved environment JSON is malformed.",
              },
            ],
          };
        }
        if (method === "node.list") {
          return {
            nodes: [{ nodeId: pairedDeviceId, paired: true, connected: false }],
          };
        }
        return {};
      },
    });

    host.draft.setMessage("Wait for paired device");
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith("node.list", {}));
    await host.updateComplete;
    await host.updateComplete;
    expect(host.draft.canSubmit).toBe(false);
    expect(request).not.toHaveBeenCalledWith("users.prefs.set", expect.anything());
    host.remove();
  });
});
