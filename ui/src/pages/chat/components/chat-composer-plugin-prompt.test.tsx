/* @vitest-environment jsdom */
import { createSignal } from "solid-js";
import { expect, it } from "vitest";
import { ContentPresentation } from "../../../lib/solid/presentation.ts";
import { gatewayHelloForMethods } from "../../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../../test-helpers/solid-application-context.tsx";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import {
  createClient,
  createContext,
  createGateway,
  createPlugin,
  createResult,
} from "../../plugins/plugins-page.test-support.ts";
import { ComposerPluginPromptSlot } from "./chat-composer-plugin-prompt-slot.tsx";

function mountDraft(client: Parameters<typeof createGateway>[0]) {
  const [presented, setPresented] = createSignal(true);
  const [text, setText] = createSignal("@workboard Review");
  const { gateway, emit, publishPlugins } = createGateway(client);
  const provider = createSolidApplicationContextProvider(createContext(gateway));
  const view = mountSolid(
    () => (
      <ContentPresentation value={presented}>
        <ComposerPluginPromptSlot text={text()} input={() => undefined} disabled={false} />
      </ContentPresentation>
    ),
    { wrapper: provider.wrapper },
  );
  const present = (visible: boolean) => {
    setPresented(visible);
    flush();
  };
  return { view, present, setText, emit, publishPlugins };
}

it("refreshes a parked plugin draft once on return after repeated reconnects", async () => {
  let name = "Project board";
  const { client, request } = createClient(async () => createResult(createPlugin({ name })));
  const { view, present, emit, publishPlugins } = mountDraft(client);
  const reconnect = () => {
    emit(client, false);
    flush();
    emit(client, true);
    flush();
  };
  await waitForSolid(() => expect(view.getByText("Project board")).toBeTruthy());
  expect(request).toHaveBeenCalledWith("plugins.list", {});
  present(false);
  present(true);
  expect(request).toHaveBeenCalledOnce();

  present(false);
  reconnect();
  name = "Current board";
  reconnect();
  expect(request).toHaveBeenCalledOnce();
  present(true);
  await waitForSolid(() => expect(view.getByText("Current board")).toBeTruthy());
  expect(request).toHaveBeenCalledTimes(2);

  name = "Renamed board";
  publishPlugins();
  await waitForSolid(() => expect(view.getByText("Renamed board")).toBeTruthy());
  expect(request).toHaveBeenCalledTimes(3);
});

it("ignores a retired client's late reply and checks access before restoring the label", async () => {
  const pending = Promise.withResolvers<ReturnType<typeof createResult>>();
  const first = createClient(() => pending.promise);
  const next = createClient(async () => createResult(createPlugin({ name: " " })));
  const { view, present, emit } = mountDraft(first.client);
  await waitForSolid(() => expect(first.request).toHaveBeenCalledOnce());
  present(false);
  present(true);
  expect(first.request).toHaveBeenCalledOnce();
  present(false);
  emit(next.client, true);
  flush();
  expect(next.request).not.toHaveBeenCalled();
  emit(next.client, true, { hello: gatewayHelloForMethods(["plugins.list"], []) });
  present(true);
  expect(next.request).not.toHaveBeenCalled();
  emit(next.client, true);
  await waitForSolid(() => expect(view.getByText("workboard")).toBeTruthy());
  expect(next.request).toHaveBeenCalledOnce();

  pending.resolve(createResult(createPlugin({ name: "Retired board" })));
  await pending.promise;
  flush();
  expect(view.getByText("workboard")).toBeTruthy();
  expect(view.queryByText("Retired board")).toBeNull();
  emit(next.client, true, { hello: gatewayHelloForMethods([]) });
  flush();
  expect(view.queryByText("workboard")).toBeNull();
});

it("drops a parked catalog refresh when the plugin draft is cleared", async () => {
  const { client, request } = createClient(async () => createResult());
  const { view, present, setText, publishPlugins } = mountDraft(client);
  await waitForSolid(() => expect(view.getByText("Workboard")).toBeTruthy());
  present(false);
  publishPlugins();
  flush();
  setText("");
  flush();
  present(true);
  expect(view.queryByText("Workboard")).toBeNull();
  expect(request).toHaveBeenCalledOnce();
});
