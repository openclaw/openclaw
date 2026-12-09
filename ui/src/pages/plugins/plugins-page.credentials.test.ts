/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import {
  createClient,
  createContext,
  createGateway,
  createInspectResult,
  createResult,
  resetPluginsPageTestState,
} from "./plugins-page.test-support.ts";
import { createPluginsPage } from "./plugins-page.ts";

afterEach(resetPluginsPageTestState);

it.each(["clean", "mixed"])("settles the exact %s credential write", async (draft) => {
  const { client } = createClient(async () => createResult());
  const { gateway } = createGateway(client);
  const context = createContext(gateway);
  context.runtimeConfig.state.connected = true;
  context.runtimeConfig.state.configFormDirty = draft === "mixed";
  const write = Promise.withResolvers<boolean>();
  vi.mocked(context.runtimeConfig.flushFormChanges).mockReturnValue(write.promise);
  let page!: ReturnType<typeof createPluginsPage>;
  const host = document.createElement("div");
  mountSolid(() => {
    page = createPluginsPage({
      context,
      element: () => host,
      routeData: () => undefined,
      surface: () => "settings",
    });
    return null;
  });
  const path = ["plugins", "entries", "workboard", "config", "apiKey"];
  page.setState({
    installedDetailTab: "configuration",
    detail: {
      pluginId: "workboard",
      inspection: createInspectResult({
        credentials: [{ path, label: "API key", envVars: ["SERVICE_KEY"], status: "missing" }],
      }),
    },
  });
  const credential = page.settings.resolveCredential({
    path,
    label: "API key",
    property: "apiKey",
    schema: { type: "string" },
    value: undefined,
    hints: {},
    unsupported: new Set(),
    disabled: false,
    onPatch: page.settings.patch,
  })!;
  const reportFailure = vi.fn(() => true);
  const submitted = credential.context.onCommit(path, "synthetic-draft", reportFailure);
  expect(context.runtimeConfig.patchForm).toHaveBeenCalledExactlyOnceWith(path, "synthetic-draft");
  expect(context.runtimeConfig.flushFormChanges).toHaveBeenCalledTimes(1);
  const reportWriteFailure = vi.mocked(context.runtimeConfig.flushFormChanges).mock.calls[0]?.[0];
  expect(reportWriteFailure?.("unconfirmed")).toBe(draft === "clean");
  expect(reportFailure.mock.calls).toEqual(draft === "clean" ? [["unconfirmed"]] : []);
  write.resolve(false);
  await expect(submitted).resolves.toBe(false);
});
