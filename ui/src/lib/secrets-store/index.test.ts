import { describe, expect, it } from "vitest";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../../test-helpers/gateway-client.ts";
import {
  bulkSetSecretsStoreEntries,
  createInitialSecretsStoreState,
  deleteSecretsStoreEntry,
  hasSecretsStoreOwner,
  loadSecretsStore,
  parseSecretsStoreBulkInput,
  setSecretsStoreEntry,
  updateSecretsStoreAllowedHosts,
} from "./index.ts";

function storeWithSnapshots(...snapshots: unknown[][]) {
  const responses = snapshots.flatMap((entries) => [
    { ok: true, reloaded: false },
    { entries, ownerId: "owner-1" },
  ]);
  const request = createGatewayRequestMock(async () => responses.shift());
  const client = createTestGatewayClient(request);
  const state = createInitialSecretsStoreState({ client, connected: true, ownerId: "owner-1" });
  state.loaded = true;
  return {
    state,
    request,
  };
}

describe("secrets store state", () => {
  it("captures ownerId from the secrets.store.list snapshot and normalizes blank ownerIds to null", async () => {
    const request = createGatewayRequestMock(async () => ({
      entries: [],
      ownerId: "owner-live-1",
    }));
    const state = createInitialSecretsStoreState({
      client: createTestGatewayClient(request),
      connected: true,
    });
    expect(hasSecretsStoreOwner(state)).toBe(false);
    expect(await loadSecretsStore(state)).toBe(true);
    expect(state.ownerId).toBe("owner-live-1");
    expect(state.loaded).toBe(true);
    expect(hasSecretsStoreOwner(state)).toBe(true);

    request.mockResolvedValueOnce({ entries: [], ownerId: "   " });
    expect(await loadSecretsStore(state)).toBe(true);
    expect(state.ownerId).toBeNull();
    expect(hasSecretsStoreOwner(state)).toBe(false);
  });

  it("refuses bulk import and allowedHosts updates until inventory is loaded with a nonempty ownerId", async () => {
    for (const scenario of [
      { loaded: false, ownerId: null },
      { loaded: false, ownerId: "owner-1" },
      { loaded: true, ownerId: null },
      { loaded: true, ownerId: "" },
      { loaded: true, ownerId: "   " },
    ]) {
      const request = createGatewayRequestMock(async () => ({ ok: true, reloaded: false }));
      const state = createInitialSecretsStoreState({
        client: createTestGatewayClient(request),
        connected: true,
        ownerId: scenario.ownerId,
      });
      state.loaded = scenario.loaded;
      expect(hasSecretsStoreOwner(state)).toBe(false);
      expect(
        await bulkSetSecretsStoreEntries(state, [{ name: "ONE", value: "one", kind: "env" }]),
      ).toBeNull();
      expect(await updateSecretsStoreAllowedHosts(state, "API_KEY", "api.example.com")).toBeNull();
      expect(request).not.toHaveBeenCalled();
    }
  });

  it.each(["set", "delete"] as const)(
    "retains an acknowledged %s after a failed list refresh",
    async (operation) => {
      const { state, request } = storeWithSnapshots([]);
      const receipt = { ok: true, reloaded: true, warningCount: 2 };
      state.loaded = true;
      request
        .mockResolvedValueOnce(receipt)
        .mockRejectedValueOnce(new Error("Inventory unavailable"));
      const result =
        operation === "set"
          ? await setSecretsStoreEntry(state, {
              name: "SERVICE_URL",
              value: "synthetic",
              kind: "env",
              allowedHosts: "",
            })
          : await deleteSecretsStoreEntry(state, "SERVICE_URL");
      expect(result).toEqual(receipt);
      expect(state.error).toBe("Inventory unavailable");
      expect(state.loaded).toBe(false);
      expect(state.busy).toBe(false);
      expect(request.mock.calls.map(([method]) => method)).toEqual([
        "secrets.store." + operation,
        "secrets.store.list",
      ]);
    },
  );

  it.each(["set", "delete"] as const)(
    "does not turn a rejected %s into success after a list refresh",
    async (operation) => {
      const { state, request } = storeWithSnapshots([]);
      request
        .mockRejectedValueOnce(new Error("Mutation refused"))
        .mockResolvedValueOnce({ entries: [], ownerId: "owner-1" });
      const result =
        operation === "set"
          ? await setSecretsStoreEntry(state, {
              name: "SERVICE_URL",
              value: "synthetic",
              kind: "env",
              allowedHosts: "",
            })
          : await deleteSecretsStoreEntry(state, "SERVICE_URL");
      expect(result).toBeNull();
      expect(state.error).toBe("Mutation refused");
      expect(state.busy).toBe(false);
    },
  );

  it("imports bulk entries atomically with secrets.store.import and refreshes once", async () => {
    const { state, request } = storeWithSnapshots([]);
    request
      .mockResolvedValueOnce({ ok: true, reloaded: true, warningCount: 2 })
      .mockResolvedValueOnce({ entries: [], ownerId: "owner-1" });
    const result = await bulkSetSecretsStoreEntries(state, [
      { name: "ONE", value: "one", kind: "env" },
      { name: "TWO_TOKEN", value: "two", kind: "secret" },
    ]);
    expect(result).toEqual({ saved: 2, warningCount: 2 });
    expect(state.error).toBeNull();
    expect(state.busy).toBe(false);
    expect(request.mock.calls).toEqual([
      [
        "secrets.store.import",
        {
          expectedOwnerId: "owner-1",
          inheritExistingKind: true,
          entries: [
            { name: "ONE", value: "one", kind: "env" },
            { name: "TWO_TOKEN", value: "two", kind: "secret" },
          ],
        },
      ],
      ["secrets.store.list", {}],
    ]);
  });

  it("retains an acknowledged atomic import after a failed list refresh", async () => {
    const { state, request } = storeWithSnapshots([]);
    request
      .mockResolvedValueOnce({ ok: true, reloaded: true, warningCount: 1 })
      .mockRejectedValueOnce(new Error("Inventory unavailable"));
    const result = await bulkSetSecretsStoreEntries(state, [
      { name: "ONE", value: "one", kind: "env" },
      { name: "TWO", value: "two", kind: "env" },
    ]);
    expect(result).toEqual({ saved: 2, warningCount: 1 });
    expect(state.loaded).toBe(false);
    expect(state.error).toBe("Inventory unavailable");
    expect(state.busy).toBe(false);
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "secrets.store.import",
      "secrets.store.list",
    ]);
  });

  it("does not fall back to secrets.store.set when atomic import fails", async () => {
    const { state, request } = storeWithSnapshots([]);
    request
      .mockRejectedValueOnce(new Error("unknown method: secrets.store.import"))
      .mockResolvedValueOnce({ entries: [], ownerId: "owner-1" });
    expect(
      await bulkSetSecretsStoreEntries(state, [
        { name: "FIRST", value: "one", kind: "env" },
        { name: "SECOND", value: "two", kind: "env" },
      ]),
    ).toBeNull();
    expect(state.error).toBe("unknown method: secrets.store.import");
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "secrets.store.import",
      "secrets.store.list",
    ]);
  });

  it("parses quoted multiline dotenv values, classifies sensitive names, and preserves existing kinds", () => {
    const parsed = parseSecretsStoreBulkInput(
      'SERVICE_URL="https://service.test?a=b"\nSERVICE_API_KEY="line one\nline two"\nCUSTOM_HANDLE=value\nPLAIN=value',
      true,
      [{ name: "CUSTOM_HANDLE", kind: "secret" }],
    );
    expect(parsed).toEqual({
      entries: [
        {
          name: "SERVICE_URL",
          value: "https://service.test?a=b",
          kind: "env",
          preservedKind: false,
        },
        {
          name: "SERVICE_API_KEY",
          value: "line one\nline two",
          kind: "secret",
          preservedKind: false,
        },
        {
          name: "CUSTOM_HANDLE",
          value: "value",
          kind: "secret",
          existingKind: "secret",
          preservedKind: true,
        },
        { name: "PLAIN", value: "value", kind: "env", preservedKind: false },
      ],
      invalidNames: [],
    });
    expect(parseSecretsStoreBulkInput("SERVICE_API_KEY=value", false).entries[0]?.kind).toBe("env");
    expect(
      parseSecretsStoreBulkInput("CUSTOM_HANDLE=value", false, [
        { name: "CUSTOM_HANDLE", kind: "secret" },
      ]).entries[0],
    ).toEqual({
      name: "CUSTOM_HANDLE",
      value: "value",
      kind: "secret",
      existingKind: "secret",
      preservedKind: true,
    });
  });

  it("reloads the canonical list after a set", async () => {
    const entry = { name: "SERVICE_URL", value: "https://service.test", kind: "env" as const };
    const { state, request } = storeWithSnapshots([entry]);
    await setSecretsStoreEntry(state, { ...entry, value: "draft", allowedHosts: "" });
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "secrets.store.set",
      "secrets.store.list",
    ]);
    expect(state.entries).toEqual([entry]);
    expect(state.error).toBeNull();
  });

  it("updates allowed hosts via secrets.store.allowedHosts without sending a value", async () => {
    const { state, request } = storeWithSnapshots([]);
    const result = await updateSecretsStoreAllowedHosts(
      state,
      "SERVICE_API_KEY",
      "api.example.com, uploads.example.com\napi.example.com",
    );
    expect(result).toEqual({ ok: true, reloaded: false });
    expect(request).toHaveBeenNthCalledWith(1, "secrets.store.allowedHosts", {
      expectedOwnerId: "owner-1",
      name: "SERVICE_API_KEY",
      allowedHosts: ["api.example.com", "uploads.example.com"],
    });
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "secrets.store.allowedHosts",
      "secrets.store.list",
    ]);

    request.mockClear();
    request
      .mockRejectedValueOnce(new Error("unknown method: secrets.store.allowedHosts"))
      .mockResolvedValueOnce({ entries: [], ownerId: "owner-1" });
    expect(
      await updateSecretsStoreAllowedHosts(state, "SERVICE_API_KEY", "api.example.com"),
    ).toBeNull();
    expect(state.error).toBe("unknown method: secrets.store.allowedHosts");
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "secrets.store.allowedHosts",
      "secrets.store.list",
    ]);
  });

  it("sends parsed allowed hosts through the store RPC", async () => {
    const { state, request } = storeWithSnapshots([]);
    await setSecretsStoreEntry(state, {
      name: "SERVICE_API_KEY",
      value: "secret",
      kind: "secret",
      allowedHosts: "api.example.com, uploads.example.com\napi2.example.com",
    });
    expect(request).toHaveBeenNthCalledWith(1, "secrets.store.set", {
      name: "SERVICE_API_KEY",
      value: "secret",
      kind: "secret",
      allowedHosts: ["api.example.com", "uploads.example.com", "api2.example.com"],
    });
  });
});
