/* @vitest-environment jsdom */

import { createSignal, Show } from "solid-js";
import { expect, it, vi } from "vitest";
import { gatewayHelloForMethods } from "../../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../../test-helpers/solid-application-context.tsx";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { pluginInstallOperations } from "../../plugins/install-progress.ts";
import {
  createClient,
  createContext,
  createGateway,
} from "../../plugins/plugins-page.test-support.ts";
import { createTranscriptPluginCards, TranscriptPluginCards } from "./chat-clawhub-card-updates.ts";
import { ChatClawHubCard } from "./chat-clawhub-card.tsx";

function setup(lazy = false) {
  const recommendation = {
    type: "clawhub",
    kind: "plugin",
    id: "ch_calendar",
    name: "Calendar",
    official: true,
    installed: false,
    ...(lazy ? { loadOn: "interaction" as const } : {}),
  } as const;
  const detail = (installed: boolean, official = true) => ({
    plugin: {
      id: recommendation.id,
      catalog: { name: "Trail Calendar", official },
      local: { installed, action: installed ? "manage" : "install" },
    },
    detail: { packageName: "@openclaw/calendar" },
  });
  const { client, request } = createClient(async () => detail(true));
  const harness = createGateway(client);
  const context = createContext(harness.gateway);
  const provider = createSolidApplicationContextProvider(context);
  const subscribe = vi.spyOn(harness.gateway, "subscribe");
  const [scope, setScope] = createSignal<{ sessionKey: string; agentId: string }>();
  const view = mountSolid(
    () => {
      const cards = createTranscriptPluginCards(harness.gateway);
      return (
        <TranscriptPluginCards value={cards}>
          <Show when={scope()} keyed>
            {(target) => <ChatClawHubCard {...target} recommendation={recommendation} />}
          </Show>
        </TranscriptPluginCards>
      );
    },
    { wrapper: provider.wrapper },
  );
  const show = (sessionKey = "trip", agentId = "main") => {
    setScope({ sessionKey, agentId });
    flush();
  };
  const hide = () => {
    setScope(undefined);
    flush();
    expect(view.container.querySelector(".chat-clawhub-card")).toBeNull();
  };
  const button = (action: string) =>
    view.container.querySelector<HTMLButtonElement>(`.chat-clawhub-card__${action}`);
  return { show, hide, view, button, client, harness, request, detail, subscribe, context };
}

it("retains only installed presentation in the same session and agent until invalidated", async () => {
  const { show, hide, view, button, harness, request, detail, subscribe, client, context } =
    setup();
  show();
  await waitForSolid(() => expect(button("manage")).not.toBeNull());
  hide();
  const subscriptions = subscribe.mock.calls.length;
  async function returning(retained: boolean, sessionKey = "trip", agentId = "main") {
    const refresh = Promise.withResolvers<ReturnType<typeof detail>>();
    request.mockReturnValueOnce(refresh.promise);
    const reads = request.mock.calls.length;
    show(sessionKey, agentId);
    await waitForSolid(() => expect(request).toHaveBeenCalledTimes(reads + 1));
    expect(Boolean(button("manage"))).toBe(retained);
    if (retained) {
      button("manage")!.click();
      expect(context.navigate).toHaveBeenCalledWith("plugins", {
        pathname: "/plugins/ch_calendar",
        search: "",
      });
      expect(request).toHaveBeenCalledTimes(reads + 1);
    }
    refresh.resolve(detail(true));
    await waitForSolid(() => expect(button("manage")).not.toBeNull());
    hide();
  }
  await returning(false, "other");
  await returning(false, "trip", "research");
  await returning(true);
  request.mockResolvedValueOnce(detail(false));
  show();
  await waitForSolid(() => expect(button("install")).not.toBeNull());
  hide();
  await returning(false);
  harness.publishPlugins();
  await returning(false);
  await pluginInstallOperations(harness.gateway).run(
    client,
    { source: "clawhub", packageName: "@openclaw/calendar" },
    "install:ch_calendar",
  );
  await returning(false);
  harness.emit(client, true, {
    hello: gatewayHelloForMethods(["plugins.catalog.get"], ["operator.read"]),
  });
  await returning(false);
  window.dispatchEvent(new Event("focus"));
  await returning(false);
  harness.emit(client, false);
  show();
  await waitForSolid(() => expect(button("retry")).not.toBeNull());
  hide();
  harness.emit(client, true);
  await returning(false);
  expect(subscribe).toHaveBeenCalledTimes(subscriptions);
  view.unmount();
});

it("rechecks official installation on return and retires clicks on permission loss", async () => {
  const { show, hide, view, button, harness, request, detail, client, context } = setup();
  request.mockResolvedValueOnce(detail(false));
  show();
  await waitForSolid(() => expect(button("install")).not.toBeNull());
  const previous = button("install")!;
  hide();
  const refresh = Promise.withResolvers<ReturnType<typeof detail>>();
  request.mockReturnValueOnce(refresh.promise);
  show();
  await waitForSolid(() => expect(request).toHaveBeenCalledTimes(2));
  expect(button("install")).toBeNull();
  previous.click();
  refresh.resolve(detail(false, false));
  await waitForSolid(() => expect(button("install")).not.toBeNull());
  button("install")!.click();
  expect(context.navigate).toHaveBeenCalledWith(
    "plugins",
    expect.objectContaining({ search: "?action=install" }),
  );
  hide();
  request.mockResolvedValueOnce(detail(false));
  show();
  await waitForSolid(() => expect(button("install")).not.toBeNull());
  const retired = button("install")!;
  harness.emit(client, true, { hello: gatewayHelloForMethods([], []) });
  retired.click();
  await waitForSolid(() => expect(view.container.textContent).toContain("Permission required"));
  expect(button("install")).toBeNull();
  expect(request.mock.calls.map(([method]) => method)).toEqual(
    Array(3).fill("plugins.catalog.get"),
  );
  view.unmount();
});

it("keeps a clicked welcome card on live status when it returns to view", async () => {
  const { show, hide, view, button, request } = setup(true);
  show();
  await waitForSolid(() => expect(button("install")).not.toBeNull());
  expect(request).not.toHaveBeenCalled();
  button("install")!.click();
  await waitForSolid(() => expect(button("manage")).not.toBeNull());
  hide();
  show();
  await waitForSolid(() => expect(button("manage")).not.toBeNull());
  expect(button("install")).toBeNull();
  hide();
  show("other");
  await waitForSolid(() => expect(button("install")).not.toBeNull());
  view.unmount();
});
