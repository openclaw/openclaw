import { expect, it } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { gatewayEventFrame } from "../../test-helpers/gateway-frames.test-support.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { ChannelAccounts } from "./channel-accounts.tsx";
import { createConnectedContext } from "./profile-page.test-support.tsx";
import { mockRpc } from "./profile-rpc.test-support.ts";

it("disambiguates channel labels in linear work and updates retained rows", async () => {
  let reads = 0;
  let accounts = Array.from({ length: 20 }, (_, index) => ({
    get channelId() {
      reads++;
      return "slack";
    },
    label: "Slack",
    accountId: String(index),
    available: true,
    senderIds: [],
  }));
  const request = mockRpc({ "users.channelIdentity": () => ({ status: "ok", accounts }) });
  const fixture = createConnectedContext(request as GatewayBrowserClient["request"], {
    id: "alice",
  });
  fixture.emitHello(gatewayHelloForMethods(["users.channelIdentity"], ["operator.sessions.read"]));
  const { wrapper } = createSolidApplicationContextProvider(fixture.context);
  const { container } = mountSolid(() => <ChannelAccounts />, { wrapper });
  const title = () => container.querySelector(".settings-subrows .settings-row__title");
  await waitForSolid(() => expect(title()?.textContent).toBe("Slack · 0"));
  expect(reads).toBeLessThan(10 * accounts.length);
  const retained = title();
  accounts = accounts.slice(0, 1);
  fixture.emitEvent(gatewayEventFrame("sessions.changed", { reason: "profile-identity" }));
  await waitForSolid(() => expect(title()?.textContent).toBe("Slack"));
  expect(title()).toBe(retained);
});
