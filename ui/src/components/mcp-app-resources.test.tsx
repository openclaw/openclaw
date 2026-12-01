/* @vitest-environment jsdom */
import { createSignal } from "solid-js";
import { expect, it, vi } from "vitest";
import type {
  McpAppDiscoveredServer,
  McpAppMentionResult,
} from "../../../src/shared/mcp-app-extensions.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { GatewayBrowserClient } from "../api/gateway.ts";
import { createAgentSelectionCapability } from "../app/agent-selection.ts";
import { registerMcpAppEnglish } from "../i18n/locales/en-mcp-app.ts";
import { createMcpAppCatalog } from "../lib/mcp-app-catalog.ts";
import { createInitializationContext } from "../pages/chat/chat-application-context.test-support.ts";
import { makeMenu } from "../pages/chat/components/chat-composer-menu.test-support.ts";
import { ChatComposerPlusMenu } from "../pages/chat/components/chat-composer-plus-menu.tsx";
import type { ChatComposerPlusMenuView } from "../pages/chat/composer-capability-types.ts";
import { createApplicationGateway } from "../test-helpers/application-context.ts";
import { gatewayHelloForMethods } from "../test-helpers/gateway-methods.ts";
import { mountSolid } from "../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../test-helpers/solid-application-context.tsx";
import { flush, waitForSolid } from "../test-helpers/solid-settle.ts";
import {
  MCP_APP_RESOURCE_MENTION_EVENT,
  type McpAppResourceMentionDetail,
} from "./mcp-app-resource-mention.ts";

registerMcpAppEnglish();
const parts: McpAppDiscoveredServer = {
  serverName: "parts",
  label: "Parts",
  entrypoints: [],
  mentionTool: "search",
};
const manuals = { ...parts, serverName: "manuals", label: "Manuals" };
const gear = {
  type: "resource_link" as const,
  uri: "file:///parts/gear.txt",
  name: "Gear",
  description: "Brass gear",
};

function mountResources(
  search = vi.fn<() => Promise<McpAppMentionResult>>().mockResolvedValue({ resources: [gear] }),
) {
  let servers = [parts];
  const currentSession = "agent:main:main";
  const [session, setSession] = createSignal(currentSession);
  const client = new GatewayBrowserClient({ url: "ws://gateway.example.test" });
  const request = vi
    .spyOn(client, "request")
    .mockImplementation((method) =>
      method === "mcp.app.discover" ? Promise.resolve({ servers }) : search(),
    );
  const control = createApplicationGateway();
  const gateway = control.gateway;
  control.publish({
    ...gateway.snapshot,
    client,
    phase: "connected",
    hello: gatewayHelloForMethods(["mcp.app.discover"]),
  });
  const context = {
    ...createInitializationContext(client),
    gateway,
    agentSelection: createAgentSelectionCapability(gateway, {
      state: { agentsList: null },
      subscribe: () => () => {},
    }),
  };
  const view = mountSolid(
    () => {
      const catalog = createMcpAppCatalog(context, () => ({
        sessionKey: session(),
        agentId: "main",
      }));
      const [open, setOpen] = createSignal(false);
      const [page, change] = createSignal<ChatComposerPlusMenuView>("root");
      const menu = makeMenu({
        onViewChange: change,
        onOpenChange: (next) => {
          setOpen(next);
          if (!next) {
            change("root");
          }
        },
      });
      return (
        <ChatComposerPlusMenu
          menu={{
            ...menu,
            open: open(),
            view: page(),
            resourceCatalog: catalog.snapshot().servers.length ? catalog : undefined,
          }}
        />
      );
    },
    { wrapper: createSolidApplicationContextProvider(context).wrapper },
  );
  const { container } = view;
  const item = (name: string) => view.getByRole("menuitem", { name, hidden: true });
  const click = async (name: string) => {
    const row = await waitForSolid(() => item(name));
    row.click();
    flush();
  };
  const toggle = () =>
    container.querySelector<HTMLButtonElement>(".agent-chat__input-btn--attach")!.click();
  const open = async () => {
    toggle();
    await waitForSolid(() =>
      expect(container.querySelector('[role="menu"]')?.matches(":popover-open")).toBe(true),
    );
    await vi.dynamicImportSettled();
    await click("App resources");
  };
  const edit = (value: string) => {
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const discover = (next: typeof servers) => {
    servers = next;
    control.publishEvent({ type: "event", event: "config.changed" });
    flush();
  };
  return { ...view, search, request, open, click, item, edit, toggle, discover, setSession };
}

it("only closes after the composer claims the full reference from the app that supplied it", async () => {
  const view = mountResources();
  await view.open();
  await view.click("Gear");
  expect(view.container.querySelector('[role="alert"]')?.textContent).toContain(
    "Couldn’t add this resource",
  );
  view.discover([manuals, parts]);
  await waitForSolid(() => expect(view.item("Parts")).toBeTruthy());
  const claim = vi.fn((event: Event) => event.preventDefault());
  view.container.addEventListener(MCP_APP_RESOURCE_MENTION_EVENT, claim);
  await view.click("Gear");
  const event = claim.mock.calls[0]?.[0] as CustomEvent<McpAppResourceMentionDetail>;
  expect(event.detail).toEqual({
    sessionKey: "agent:main:main",
    agentId: "main",
    serverName: "parts",
    resource: gear,
  });
  expect(view.search).toHaveBeenCalledTimes(1);
  await waitForSolid(() =>
    expect(view.container.querySelector('[role="menu"]')?.matches(":popover-open")).toBe(false),
  );
});

it("keeps the search editable while the first app response is pending", async () => {
  const pending = createDeferred<McpAppMentionResult>();
  const search = vi
    .fn<() => Promise<McpAppMentionResult>>()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue({ resources: [gear] });
  const view = mountResources(search);
  await view.open();
  await waitForSolid(() =>
    expect(view.getByRole("searchbox", { hidden: true })).toHaveProperty("disabled", false),
  );
  view.edit("brass");
  await waitForSolid(() => expect(view.item("Gear")).toBeTruthy());
  expect(view.request).toHaveBeenLastCalledWith("mcp.app.mention", {
    sessionKey: "agent:main:main",
    agentId: "main",
    serverName: "parts",
    query: "brass",
  });
  pending.resolve({ resources: [] });
  await pending.promise;
  flush();
  expect(view.item("Gear")).toBeTruthy();
});
it("explains unsupported results and retries the same search", async () => {
  const search = vi
    .fn<() => Promise<McpAppMentionResult>>()
    .mockRejectedValueOnce(
      Object.assign(new Error("internal schema detail"), {
        details: { code: "MCP_APP_UNSUPPORTED_MENTION_RESULT" },
      }),
    )
    .mockResolvedValue({ resources: [gear] });
  const view = mountResources(search);
  await view.open();
  await waitForSolid(() =>
    expect(view.container.querySelector('[role="alert"]')?.textContent).toBe(
      "This app returned a resource list OpenClaw can’t read.",
    ),
  );
  await view.click("Retry");
  await waitForSolid(() => expect(view.item("Gear")).toBeTruthy());
  expect(view.container.textContent).not.toContain("internal schema detail");
  expect(view.container.querySelector('[role="alert"]')).toBeNull();
});

it("rejects a retained row immediately on edit and ignores an answer from an earlier session", async () => {
  const pending = createDeferred<McpAppMentionResult>();
  const search = vi
    .fn<() => Promise<McpAppMentionResult>>()
    .mockResolvedValueOnce({ resources: [gear] })
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue({ resources: [] });
  const view = mountResources(search);
  await view.open();
  const retained = await waitForSolid(() => view.item("Gear"));
  const claim = vi.fn();
  view.container.addEventListener(MCP_APP_RESOURCE_MENTION_EVENT, claim);
  view.edit("second");
  retained.click();
  expect(claim).not.toHaveBeenCalled();
  await waitForSolid(() => expect(search).toHaveBeenCalledTimes(2));
  view.discover([]);
  view.setSession("agent:main:other");
  await waitForSolid(() =>
    expect(view.queryByRole("menuitem", { name: "App resources", hidden: true })).toBeNull(),
  );
  view.setSession("agent:main:main");
  view.discover([parts]);
  pending.resolve({ resources: [gear] });
  await waitForSolid(() => expect(view.container.textContent).toContain("No resources match"));
  expect(view.queryByRole("menuitem", { name: "Gear", hidden: true })).toBeNull();
});
