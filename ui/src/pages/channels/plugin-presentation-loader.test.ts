import { createRoot } from "solid-js";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { ApplicationContext } from "../../app/context.ts";
import type { PluginListResult } from "../../lib/plugins/index.ts";
import { createApplicationGateway } from "../../test-helpers/application-context.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import * as iconLoader from "../plugins/icon-loader.ts";
import { createChannelPluginPresentation } from "./plugin-presentation-loader.ts";

function setup(client: ReturnType<typeof createTestGatewayClient>, getChannelIds: () => string[]) {
  const { gateway } = createApplicationGateway();
  Object.assign(gateway.snapshot, {
    client,
    phase: "connected",
    hello: gatewayHelloForMethods(["plugins.list"], ["operator.read"]),
  });
  // SAFETY: the loader only consumes the Gateway and resource path from this application fixture.
  const context = { gateway, resourceBasePath: "" } as ApplicationContext;
  let dispose!: () => void;
  const presentation = createRoot((stop) => {
    dispose = stop;
    return createChannelPluginPresentation({
      getContext: () => context,
      getProps: () => {
        throw new Error("This metadata fixture does not mount a Settings view");
      },
      getConnection: () => {
        throw new Error("This metadata fixture does not start a Settings operation");
      },
      getChannelIds,
      isConnected: () => gateway.snapshot.phase === "connected",
    });
  });
  return { gateway, presentation, dispose };
}

it.each(["pending", "loaded"] as const)(
  "retires %s channel plugin metadata when read access is revoked",
  async (phase) => {
    const pending = createDeferred<PluginListResult>();
    const result: PluginListResult = {
      plugins: [
        {
          id: "slack",
          name: "Private workspace",
          installed: true,
          enabled: true,
          state: "enabled",
        },
      ],
      diagnostics: [],
      mutationAllowed: false,
    };
    const client = createTestGatewayClient(
      vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(result),
    );
    const request = vi.spyOn(client, "request");
    const { gateway, presentation, dispose } = setup(client, () => []);
    try {
      presentation.ensure(client);
      expect(request).toHaveBeenCalledOnce();
      if (phase === "loaded") {
        pending.resolve(result);
        await waitForSolid(() =>
          expect(presentation.pluginCatalog?.plugins[0]?.name).toBe("Private workspace"),
        );
      }

      gateway.snapshot.hello = gatewayHelloForMethods(["plugins.list"], []);
      presentation.ensure(client);
      expect(presentation.pluginCatalog).toBeNull();
      pending.resolve(result);
      await request.mock.results[0]!.value;
      expect(presentation.pluginCatalog).toBeNull();
      expect(request).toHaveBeenCalledOnce();

      gateway.snapshot.hello = gatewayHelloForMethods(["plugins.list"], ["operator.read"]);
      presentation.ensure(client);
      await waitForSolid(() =>
        expect(presentation.pluginCatalog?.plugins[0]?.name).toBe("Private workspace"),
      );
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      dispose();
    }
  },
);

it("uses direct artwork before the first eligible alias without rescanning on refresh", async () => {
  let visits = 0;
  const plugin = (id: string, channelIds: string[], hasIcon = true) => ({
    id,
    name: id,
    installed: true,
    enabled: true,
    state: "enabled" as const,
    channelIds,
    get hasIcon() {
      visits++;
      return hasIcon;
    },
  });
  const result: PluginListResult = {
    plugins: [
      plugin("first", ["direct", "shared", "other"]),
      plugin("second", ["shared", "later"]),
      plugin("shared", [], false),
      plugin("direct", []),
    ],
    diagnostics: [],
    mutationAllowed: false,
  };
  const client = createTestGatewayClient(async () => result);
  const channels = ["direct", "shared", "other"];
  const { presentation, dispose } = setup(client, () => channels);
  const fetchIcon = vi
    .spyOn(iconLoader, "fetchPluginIconBlobUrl")
    .mockResolvedValueOnce(null)
    .mockImplementation(async ({ pluginId }) => `blob:${pluginId}`);
  try {
    presentation.ensure(client);
    await waitForSolid(() =>
      expect(presentation.pluginIconUrls).toEqual({ shared: "blob:first", other: "blob:first" }),
    );
    expect(fetchIcon).toHaveBeenCalledTimes(2);
    const loadedVisits = visits;
    channels.push("later");
    presentation.ensure(client);
    await waitForSolid(() =>
      expect(presentation.pluginIconUrls).toEqual({
        direct: "blob:direct",
        shared: "blob:first",
        other: "blob:first",
        later: "blob:second",
      }),
    );
    presentation.ensure(client);
    expect(fetchIcon).toHaveBeenCalledTimes(4);
    expect(visits).toBe(loadedVisits);
  } finally {
    fetchIcon.mockRestore();
    dispose();
  }
});
