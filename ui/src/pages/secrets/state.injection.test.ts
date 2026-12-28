import { expect, it, vi } from "vitest";
import type { ApplicationContext } from "../../app/context-types.ts";
import { createApplicationGateway } from "../../test-helpers/application-context-fixtures.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { SecretsPageState } from "./state.ts";
import "./view.tsx";

const withSetting = ["secrets.store.list", "secrets.store.set", "secrets.store.injection"];

function connectedPage(methods: string[], entries: object[] = []) {
  const source = createApplicationGateway();
  source.publish({
    ...source.gateway.snapshot,
    phase: "connected",
    client: createTestGatewayClient(async (method) =>
      method === "secrets.store.list"
        ? { entries, ownerId: "owner" }
        : { ok: true, reloaded: true, warningCount: 0 },
    ),
    hello: gatewayHelloForMethods(methods),
  });
  // SAFETY: this unbound page state only reads the Gateway capability.
  const state = new SecretsPageState({ gateway: source.gateway } as ApplicationContext, vi.fn());
  state.resetGatewayState(source.gateway.snapshot);
  return state;
}

it.each([
  ["on request", withSetting, undefined, "gets it when it names it"],
  ["for every command", withSetting, true, "from the next reply"],
  ["on a Gateway without the setting", withSetting.slice(0, 2), undefined, "from the next reply"],
])("says who receives an entry saved %s", async (_label, methods, everyCommand, expected) => {
  const state = connectedPage(methods);
  state.dialogMode = "add";
  state.draft = { name: "REGION", value: "eu", kind: "env", allowedHosts: "", everyCommand };
  await state.submitDraft();
  expect(state.notice).toContain(expected);
});

it("reports the setting a name keeps when Add replaces its value", async () => {
  const state = connectedPage(withSetting, [{ name: "REGION", kind: "env", injection: "always" }]);
  state.dialogMode = "add";
  state.draft = { name: "REGION", value: "us", kind: "env", allowedHosts: "", everyCommand: false };
  await state.submitDraft();
  expect(state.notice).toContain("from the next reply");
});

it.each([
  [withSetting, "gets a new entry only when it names it"],
  [withSetting.slice(0, 2), "from the next reply"],
])("says who receives bulk-added entries (%#)", async (methods, expected) => {
  const state = connectedPage(methods);
  state.openBulk();
  state.bulkRaw = "REGION=eu";
  await state.submitBulk();
  expect(state.notice).toContain(expected);
});
