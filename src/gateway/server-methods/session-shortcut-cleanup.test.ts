import path from "node:path";
import { expect, it, vi } from "vitest";
import { UI_RAIL_SHORTCUTS_PREFERENCE_KEY as PREF } from "../../../packages/gateway-protocol/src/schema/ui-navigation-preferences.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "../server-methods.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import {
  identifiedClient,
  initializeSessionReadContext,
} from "./sessions-read-cache.test-support.js";
import type { GatewayClient, RespondFn } from "./types.js";

const key = (index: number, agentId = "main") =>
  `agent:${agentId}:dashboard:00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const pin = (sessionKey: string) => `session:${sessionKey}`;
const keys = Array.from({ length: 60 }, (_, index) => key(index));
const next = key(60);

async function withPins(
  run: (fixture: {
    alice: GatewayClient;
    bob: GatewayClient;
    rpc: (
      client: GatewayClient,
      method: string,
      params: Record<string, unknown>,
    ) => Promise<unknown>;
    save: (client: GatewayClient, entries: unknown[], expected?: unknown[]) => Promise<unknown>;
    shortcuts: (client: GatewayClient) => Promise<unknown>;
    isAbsent: (sessionKey: string) => boolean;
  }) => Promise<void>,
  storeMode?: "loaded" | "missing" | "global" | "shared",
) {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async (state) => {
      const store =
        storeMode === "shared"
          ? path.join(state.root, "chats", "shared.sqlite")
          : path.join(state.root, "chats", "{agentId}", "sessions.sqlite");
      const cfg: OpenClawConfig =
        storeMode === "global"
          ? {
              agents: {
                ownership: "explicit",
                entries: { main: {}, work: {} },
                defaults: { systemAgent: { agentId: "main" }, sessionStore: { agentId: "main" } },
              },
              session: { scope: "global", store },
            }
          : { agents: { entries: { main: {} } }, ...(storeMode ? { session: { store } } : {}) };
      setRuntimeConfigSnapshot(cfg);
      const alice = identifiedClient(ensureProfileForEmail("alice@pins.test").id);
      const bob = identifiedClient(ensureProfileForEmail("bob@pins.test").id);
      for (const client of [alice, bob]) {
        client.connect.caps = ["personal-session-pins"];
        client.connect.scopes = ["operator.admin", "operator.read", "operator.write"];
      }
      const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
      if (storeMode === "global") {
        for (const agentId of ["main", "work"]) {
          replaceSessionEntrySync(
            { agentId, sessionKey: "global", storePath: store.replace("{agentId}", agentId) },
            { sessionId: `global-${agentId}`, updatedAt: 1 },
          );
        }
      } else {
        const storePath =
          storeMode === "loaded" || storeMode === "shared"
            ? store.replace("{agentId}", "main")
            : undefined;
        for (const sessionKey of [...keys, next]) {
          replaceSessionEntrySync(
            { agentId: "main", sessionKey, storePath },
            { sessionId: sessionKey.slice(-36), updatedAt: 1 },
          );
        }
      }
      await initializeSessionReadContext(context);
      async function rpc(client: GatewayClient, method: string, params: Record<string, unknown>) {
        const respond = vi.fn<RespondFn>();
        await handleGatewayRequest({
          req: { type: "req", id: "pins", method, params },
          client,
          context,
          respond,
          isWebchatConnect: () => false,
        });
        const [ok, value, error] = respond.mock.calls[0]!;
        if (!ok) {
          throw new Error(error?.message ?? "RPC failed");
        }
        return value;
      }
      await run({
        alice,
        bob,
        rpc,
        isAbsent: (sessionKey) =>
          getSessionRowProjection(context)!.isConfirmedAbsent({ agentId: "main", key: sessionKey }),
        save: (client, entries, expected) =>
          rpc(client, "users.prefs.set", {
            entries: { [PREF]: entries },
            ...(expected ? { expectedEntries: { [PREF]: expected } } : {}),
          }),
        shortcuts: async (client) =>
          (
            (await rpc(client, "users.prefs.get", { keys: [PREF] })) as {
              entries: Record<string, unknown>;
            }
          ).entries[PREF],
      });
    },
  );
}

it("frees a deleted session's pin and rail shortcut for every person", async () => {
  await withPins(async ({ alice, bob, rpc, save, shortcuts }) => {
    const deleted = keys[0]!;
    await save(alice, keys.map(pin));
    await save(bob, ["route:usage", `session-rail:${deleted}`, pin(keys[1]!)]);
    await expect(rpc(alice, "sessions.patch", { key: next, pinned: true })).rejects.toThrow(
      /sidebar is full/,
    );

    await expect(rpc(alice, "sessions.delete", { key: deleted })).resolves.toMatchObject({
      deleted: true,
    });

    await expect(shortcuts(bob)).resolves.toEqual(["route:usage", pin(keys[1]!)]);
    await rpc(alice, "sessions.patch", { key: next, pinned: true });
    await expect(shortcuts(alice)).resolves.toEqual([...keys.slice(1), next].map(pin));
  });
});

it("keeps the default global shortcuts when deleting a different agent's global chat", async () => {
  await withPins(async ({ alice, bob, rpc, save, shortcuts }) => {
    await rpc(alice, "sessions.patch", {
      key: "main",
      agentId: "main",
      pinned: true,
      expectedSessionId: "global-main",
    });
    await save(bob, ["session-rail:global"]);
    await expect(shortcuts(alice)).resolves.toContain("session:global");
    await expect(
      rpc(alice, "sessions.delete", { key: "global", agentId: "work", deleteTranscript: false }),
    ).resolves.toMatchObject({ deleted: true });
    await expect(shortcuts(alice)).resolves.toContain("session:global");
    await expect(shortcuts(bob)).resolves.toEqual(["session-rail:global"]);
  }, "global");
});

it("rebases an oversized pin request if another tab already freed the slot", async () => {
  await withPins(async ({ alice, rpc, save, shortcuts }) => {
    const full = keys.map(pin);
    const wanted = [...full, pin(next)];
    await save(alice, full);
    await expect(save(alice, wanted, full)).rejects.toThrow(/value-too-large/);
    await rpc(alice, "sessions.delete", { key: keys[0]! });
    const remaining = full.slice(1);
    await expect(shortcuts(alice)).resolves.toEqual(remaining);
    await expect(save(alice, wanted, full)).resolves.toEqual({ status: "conflict" });
    await expect(shortcuts(alice)).resolves.toEqual(remaining);
    const retry = [...remaining, pin(next)];
    await expect(save(alice, retry, remaining)).resolves.toEqual({ status: "ok" });
    await expect(shortcuts(alice)).resolves.toEqual(retry);
  });
});

it("recovers a list already filled by deleted sessions and keeps every other shortcut", async () => {
  await withPins(async ({ alice, bob, rpc, save, shortcuts, isAbsent }) => {
    const [deleted, archived] = keys as [string, string];
    await rpc(alice, "sessions.delete", { key: deleted });
    expect(isAbsent(deleted)).toBe(true);
    await rpc(alice, "sessions.patch", {
      key: archived,
      expectedSessionId: archived.slice(-36),
      archived: true,
    });
    const kept = ["route:usage", `session-rail:${archived}`, pin(key(1, "unavailable"))];
    const full = [
      ...kept,
      pin(deleted),
      ...Array.from({ length: 56 }, (_, index) => pin(key(100 + index))),
    ];

    await save(alice, full);
    await rpc(alice, "sessions.patch", { key: next, pinned: true });
    await expect(shortcuts(alice)).resolves.toEqual([...kept, pin(next)]);

    await save(bob, full);
    const wanted = [...full, pin(next), pin(keys[2]!)];
    await expect(save(bob, wanted)).rejects.toThrow(/value-too-large/);
    await expect(shortcuts(bob)).resolves.toEqual(full);
    await expect(save(bob, wanted, full)).resolves.toEqual({ status: "conflict" });
    await expect(shortcuts(bob)).resolves.toEqual(kept);
    await expect(save(bob, [...kept, pin(next)], kept)).resolves.toEqual({ status: "ok" });
  });
});

it("keeps pins for an unavailable agent even when its configured store is shared", async () => {
  await withPins(async ({ alice, rpc, save, shortcuts }) => {
    const keep = [...keys.slice(0, 58).map(pin), pin(key(1, "unavailable"))];
    await save(alice, [...keep, pin(key(100))]);
    await rpc(alice, "sessions.patch", { key: next, pinned: true });
    await expect(shortcuts(alice)).resolves.toEqual([...keep, pin(next)]);
  }, "shared");
});

it.each([
  { customStore: "loaded", recovers: true },
  { customStore: "missing", recovers: false },
] as const)(
  "drops absent sessions only while the configured store is $customStore",
  async ({ customStore, recovers }) => {
    await withPins(async ({ alice, rpc, save, shortcuts }) => {
      const full = Array.from({ length: 60 }, (_, index) => pin(key(100 + index)));
      await save(alice, full);
      const pinning = rpc(alice, "sessions.patch", { key: next, pinned: true });
      if (recovers) {
        await pinning;
      } else {
        await expect(pinning).rejects.toThrow(/sidebar is full/);
      }
      await expect(shortcuts(alice)).resolves.toEqual(recovers ? [pin(next)] : full);
    }, customStore);
  },
);
