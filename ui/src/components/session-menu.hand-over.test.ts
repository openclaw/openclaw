/* @vitest-environment jsdom */

import { describe, expect, it, vi } from "vitest";
import type { GatewaySessionRow } from "../api/types.ts";
import {
  createContext,
  createGatewayHarness,
  createSessions,
} from "../test-helpers/app-sidebar.ts";
import { createTestGatewayClient } from "../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../test-helpers/gateway-methods.ts";
import {
  menuItemLabels,
  mountMenu,
  openSubmenu,
  selectMenuValue,
} from "../test-helpers/session-menu.ts";

const key = (name: string) => `agent:main:dashboard:${name}`;
const row = (name: string, fields: Partial<GatewaySessionRow> = {}): GatewaySessionRow => ({
  key: key(name),
  kind: "direct",
  sessionId: name,
  label: name,
  ...fields,
});
const HAND_OVER = "Hand over to another chat…";

async function menuFor(source: GatewaySessionRow, others: GatewaySessionRow[]) {
  const gateway = createGatewayHarness(createTestGatewayClient(vi.fn()));
  gateway.publish({ hello: gatewayHelloForMethods(["sessions.patch"]) });
  const sessions = createSessionsHarness("main", []);
  const list = sessions.sessions.state.result!;
  sessions.publish({ result: { ...list, sessions: [source, ...others] } });
  const onAction = vi.fn();
  const menu = await mountMenu({
    context: createContext(gateway.gateway, sessions.sessions),
    session: {
      key: source.key,
      sidebarParentKey: source.sidebarParentKey,
      target: { key: source.key, agentId: "main" },
    },
    onAction,
  });
  return { menu, onAction };
}

describe("handing a chat over from its menu", () => {
  it("offers only chats that can take it and hands over to the chosen one", async () => {
    const { menu, onAction } = await menuFor(row("source"), [
      row("supervisor"),
      row("below", { sidebarParentKey: key("source") }),
      row("further-below", { sidebarParentKey: key("below") }),
      row("archived", { archived: true }),
      row("ops", { key: "agent:ops:dashboard:ops", agentId: "ops" }),
    ]);
    expect(menuItemLabels(await openSubmenu(menu, HAND_OVER))).toEqual(["supervisor"]);
    await selectMenuValue(menu, `hand-over:${encodeURIComponent(key("supervisor"))}`);
    expect(onAction).toHaveBeenCalledWith({ kind: "hand-over", parentKey: key("supervisor") });
  });

  it("says so when no chat can take it", async () => {
    const { menu } = await menuFor(row("source"), []);
    expect((await openSubmenu(menu, HAND_OVER)).textContent).toContain("No matching chats");
  });
});
