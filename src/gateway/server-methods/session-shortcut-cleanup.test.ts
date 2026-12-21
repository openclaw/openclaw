import { expect, it, vi } from "vitest";
import { UI_RAIL_SHORTCUTS_PREFERENCE_KEY as PREF } from "../../../packages/gateway-protocol/src/schema/ui-navigation-preferences.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "../server-methods.js";
import {
  identifiedClient,
  initializeSessionReadContext,
} from "./sessions-read-cache.test-support.js";
import type { GatewayClient, RespondFn } from "./types.js";

it("frees a deleted session's pin and rail shortcut for every person", async () => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const alice = identifiedClient(ensureProfileForEmail("alice@pins.test").id);
    const bob = identifiedClient(ensureProfileForEmail("bob@pins.test").id);
    for (const client of [alice, bob]) {
      client.connect.caps = ["personal-session-pins"];
      client.connect.scopes = ["operator.admin", "operator.read", "operator.write"];
    }
    const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
    const key = (index: number) =>
      `agent:main:dashboard:00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
    const pinned = Array.from({ length: 60 }, (_, index) => key(index));
    const next = key(60);
    for (const sessionKey of [...pinned, next]) {
      replaceSessionEntrySync(
        { agentId: "main", sessionKey },
        { sessionId: sessionKey, updatedAt: 1 },
      );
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
    const shortcuts = async (client: GatewayClient) =>
      (
        (await rpc(client, "users.prefs.get", { keys: [PREF] })) as {
          entries: Record<string, unknown>;
        }
      ).entries[PREF];
    const deleted = pinned[0]!;
    await rpc(alice, "users.prefs.set", {
      entries: { [PREF]: pinned.map((sessionKey) => `session:${sessionKey}`) },
    });
    await rpc(bob, "users.prefs.set", {
      entries: { [PREF]: ["route:usage", `session-rail:${deleted}`, `session:${pinned[1]}`] },
    });
    await expect(rpc(alice, "sessions.patch", { key: next, pinned: true })).rejects.toThrow(
      /sidebar is full/,
    );

    await expect(rpc(alice, "sessions.delete", { key: deleted })).resolves.toMatchObject({
      deleted: true,
    });

    await expect(shortcuts(bob)).resolves.toEqual(["route:usage", `session:${pinned[1]}`]);
    await rpc(alice, "sessions.patch", { key: next, pinned: true });
    await expect(shortcuts(alice)).resolves.toEqual(
      [...pinned.slice(1), next].map((sessionKey) => `session:${sessionKey}`),
    );
  });
});
