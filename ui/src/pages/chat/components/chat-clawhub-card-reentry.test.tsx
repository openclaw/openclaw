/* @vitest-environment jsdom */

import { createSignal, Show } from "solid-js";
import { expect, it } from "vitest";
import { gatewayHelloForMethods } from "../../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../../test-helpers/solid-application-context.tsx";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import {
  createClient,
  createContext,
  createGateway,
} from "../../plugins/plugins-page.test-support.ts";
import { createTranscriptPluginCards, TranscriptPluginCards } from "./chat-clawhub-card-updates.ts";
import { ChatClawHubCard } from "./chat-clawhub-card.tsx";

it("keeps catalog reads local to each chat and retires them while the plugin is offscreen", async () => {
  const recommendation = {
    type: "clawhub",
    kind: "plugin",
    id: "ch_calendar",
    name: "Calendar",
    official: true,
    installed: false,
  } as const;
  let installed = true;
  const { client, request } = createClient(async () => ({
    plugin: {
      id: recommendation.id,
      catalog: { name: "Trail Calendar", official: true },
      local: { installed, action: installed ? "manage" : "install" },
    },
    detail: { packageName: "@openclaw/calendar" },
  }));
  const harness = createGateway(client);
  const provider = createSolidApplicationContextProvider(createContext(harness.gateway));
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
  async function visit(action: string, reads: number, sessionKey = "trip", agentId = "main") {
    setScope({ sessionKey, agentId });
    await waitForSolid(() =>
      expect(view.container.querySelector(`.chat-clawhub-card__${action}`)).not.toBeNull(),
    );
    expect(request).toHaveBeenCalledTimes(reads);
    setScope(undefined);
    flush();
    expect(view.container.querySelector(".chat-clawhub-card")).toBeNull();
  }
  await visit("manage", 1);
  await visit("manage", 2, "other");
  await visit("manage", 3, "trip", "research");
  await visit("manage", 3);
  installed = false;
  harness.publishPlugins();
  await visit("install", 4);
  await visit("install", 4);
  window.dispatchEvent(new Event("focus"));
  await visit("install", 5);
  harness.emit(client, false);
  await visit("retry", 5);
  harness.emit(client, true);
  await visit("install", 6);
  setScope({ sessionKey: "trip", agentId: "main" });
  await waitForSolid(() =>
    expect(view.container.querySelector(".chat-clawhub-card__install")).not.toBeNull(),
  );
  const previous = view.container.querySelector<HTMLButtonElement>(".chat-clawhub-card__install")!;
  harness.emit(client, true, { hello: gatewayHelloForMethods([], []) });
  previous.click();
  await waitForSolid(() => expect(view.container.textContent).toContain("Permission required"));
  expect(view.container.querySelector(".chat-clawhub-card__install")).toBeNull();
  expect(request).toHaveBeenCalledTimes(6);
  view.unmount();
});
