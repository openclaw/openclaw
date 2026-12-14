/* @vitest-environment jsdom */

import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import {
  createTestGatewayClient,
  createGatewayRequestMock,
} from "../../test-helpers/gateway-client.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import {
  agentsCapability,
  createAgentsPage,
  gateway,
  pageContext,
  snapshot,
} from "./agents-page.test-support.ts";

function identityContext() {
  const request = createGatewayRequestMock();
  const client = createTestGatewayClient(request);
  const agents = agentsCapability(async () => ({ agentId: "main", workspace: "main", files: [] }));
  const context = pageContext(gateway(snapshot(client)), agents);
  context.agentIdentity.invalidate = vi.fn();
  context.runtimeConfig.runExternalMutation = async (task) => ({
    ok: true as const,
    value: await task(client),
    refresh: { ok: true as const },
  });
  return { request, context };
}

it("debounces identity edits and automatically saves the latest name", async () => {
  const { request, context } = identityContext();
  const page = createAgentsPage(context);
  page.read().overview.onIdentityFieldChange("name", "First name");
  page.read().overview.onIdentityFieldChange("name", "Second name");

  await waitForFast(() =>
    expect(request).toHaveBeenCalledWith("agents.update", {
      agentId: "main",
      name: "Second name",
    }),
  );
  expect(request).toHaveBeenCalledOnce();
});

it("saves a newer edit after route teardown while an older save is in flight", async () => {
  const firstUpdate = createDeferred<object>();
  const { request, context } = identityContext();
  request.mockReturnValueOnce(firstUpdate.promise);
  const firstPage = createAgentsPage(context);
  firstPage.read().overview.onIdentityFieldChange("name", "First name");
  firstPage.read().overview.onIdentitySave();
  await waitForFast(() =>
    expect(request).toHaveBeenCalledExactlyOnceWith("agents.update", {
      agentId: "main",
      name: "First name",
    }),
  );

  firstPage.read().overview.onIdentityFieldChange("name", "Second name");
  firstPage.dispose();
  const secondPage = createAgentsPage(context);
  expect(secondPage.read().readData().identityDraft.name).toBe("Second name");
  expect(request).toHaveBeenCalledTimes(1);

  firstUpdate.resolve({});
  await waitForFast(() =>
    expect(request).toHaveBeenCalledWith("agents.update", {
      agentId: "main",
      name: "Second name",
    }),
  );
});

it.each(["Gateway", "operator profile"])(
  "does not restore a retained draft after a %s change",
  (change) => {
    const { request, context } = identityContext();
    if (change === "operator profile") {
      context.gateway.snapshot.selfUser = { id: "first-operator" };
    }
    const firstPage = createAgentsPage(context);
    firstPage.read().overview.onIdentityFieldChange("name", "Private draft");
    firstPage.dispose();

    const nextRequest = change === "Gateway" ? createGatewayRequestMock() : request;
    if (change === "Gateway") {
      Object.assign(context, { gateway: gateway(snapshot(createTestGatewayClient(nextRequest))) });
    } else {
      context.gateway.snapshot.selfUser = { id: "second-operator" };
    }
    const secondPage = createAgentsPage(context);
    expect(secondPage.read().readData().identityDraft.name).toBeNull();
    expect(nextRequest).not.toHaveBeenCalledWith("agents.update", expect.anything());
  },
);
