import { afterEach, expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../../packages/gateway-protocol/src/schema/users.ts";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { createApplicationGatewaySnapshot } from "../../test-helpers/application-context-fixtures.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { ChannelAccountsState } from "./channel-accounts-state.ts";

const states: ChannelAccountsState[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const owner of states.splice(0)) {
    owner.dispose();
  }
});

function setup(request: Parameters<typeof createTestGatewayClient>[0], profileId = "alice") {
  const owner = new ChannelAccountsState(vi.fn());
  states.push(owner);
  owner.sync(
    createApplicationGatewaySnapshot({
      client: createTestGatewayClient(request),
      phase: "connected",
      selfUser: { id: profileId },
      hello: gatewayHelloForMethods(["users.channelIdentity"], ["operator.sessions.read"]),
    }),
  );
  return owner;
}

const slack = {
  channelId: "slack",
  label: "Slack",
  accountId: "default",
  available: false,
  senderIds: [] as string[],
};

it("lists every channel, shows an issued code until it expires, and clears it once linked", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(1_000);
  let accounts = [slack];
  const request = vi.fn(async (_method: string, params?: unknown) => {
    const action = (params as { action: string }).action;
    return action === "code"
      ? { status: "pending", code: "ABCD-EFGH", expiresAt: 61_000 }
      : { status: "ready", accounts };
  });
  const owner = setup(request);
  await vi.waitFor(() => expect(owner.accounts).toEqual([slack]));
  expect(request).toHaveBeenCalledWith("users.channelIdentity", { action: "status" });

  await owner.mutate("code", slack);
  expect(request).toHaveBeenLastCalledWith("users.channelIdentity", {
    action: "code",
    channelId: "slack",
    accountId: "default",
  });
  expect(owner.pending).toMatchObject({ code: "ABCD-EFGH" });
  vi.advanceTimersByTime(60_000);
  expect(owner.pending).toBeNull();

  await owner.mutate("code", slack);
  accounts = [{ ...slack, senderIds: ["U0123456789"] }];
  await owner.load();
  expect(owner.pending).toBeNull();
  expect(owner.accounts[0]?.senderIds).toEqual(["U0123456789"]);
});

it("does not load for the shared Owner profile", () => {
  const request = vi.fn();
  const owner = setup(request, GATEWAY_OWNER_PROFILE_ID);
  expect(owner.available).toBe(false);
  expect(request).not.toHaveBeenCalled();
});

it("keeps a removal visible when an older status read finishes later", async () => {
  const linked = { ...slack, senderIds: ["U0123456789"] };
  const stale = createDeferred<unknown>();
  let reads = 0;
  const request = vi.fn(async (_method: string, params?: unknown) => {
    if ((params as { action: string }).action === "disconnect") {
      return { status: "ready" };
    }
    reads += 1;
    return reads === 1
      ? { status: "ready", accounts: [linked] }
      : reads === 2
        ? stale.promise
        : { status: "ready", accounts: [slack] };
  });
  const owner = setup(request);
  await vi.waitFor(() => expect(owner.accounts).toEqual([linked]));
  const background = owner.load();
  await owner.mutate("disconnect", linked);
  expect(owner.accounts).toEqual([slack]);
  stale.resolve({ status: "ready", accounts: [linked] });
  await background;
  expect(owner.accounts).toEqual([slack]);
});
