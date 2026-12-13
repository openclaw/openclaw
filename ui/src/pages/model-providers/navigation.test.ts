// @vitest-environment jsdom
import { expect, it } from "vitest";
import type { ModelAuthStatusResult } from "../../api/types.ts";
import { loginOption } from "../../test-helpers/model-providers.ts";
import { createHarness } from "./model-providers-page.test-support.tsx";
import { readModelProviderSettingsLink } from "./settings-link.ts";

it("navigates from cold read-only chat to the existing credential row without starting sign-in", () => {
  const { context, request, settingsAgentSelection, snapshot, gatewaySource } =
    createHarness("main");
  const hello = snapshot.hello;
  expect.assert(hello);
  const readOnlyHello = { ...hello, auth: { ...hello.auth, scopes: ["operator.read"] } };
  gatewaySource.publish({ ...snapshot, hello: readOnlyHello });
  expect(context.runtimeConfig.canPatch).toBe(false);
  expect(context.runtimeConfig.state.configSnapshot).toBeNull();
  const authStatus: ModelAuthStatusResult = {
    ts: 1,
    providers: [{ provider: "acme", displayName: "Acme", status: "missing", profiles: [] }],
    providerCapabilities: [
      {
        provider: "acme",
        apiKeySupported: false,
        quickApiKeySetup: false,
        loginOptions: [loginOption("acme-login", "acme", "Sign in to Acme", "oauth")],
      },
    ],
  };
  const settings = { ...context, basePath: "/control" };
  const resolveLink = () => readModelProviderSettingsLink(settings, "writer", "acme", authStatus);
  expect(readModelProviderSettingsLink(settings, "writer", "missing-row", authStatus)?.href).toBe(
    "/control/settings/model-providers",
  );
  const link = resolveLink();
  expect(link?.href).toBe("/control/settings/model-providers#providers.acme");
  request.mockClear();
  link?.open();
  expect(settingsAgentSelection.set).toHaveBeenCalledExactlyOnceWith("writer");
  expect(context.navigate).toHaveBeenCalledExactlyOnceWith("model-providers", {
    hash: "#providers.acme",
  });
  expect(request).not.toHaveBeenCalled();
  gatewaySource.publish({
    ...snapshot,
    hello: { ...hello, auth: { ...hello.auth, scopes: ["operator.sessions.read"] } },
  });
  expect(resolveLink()).toBeUndefined();
  gatewaySource.publish({
    ...snapshot,
    hello: { ...readOnlyHello, features: { ...hello.features, methods: [] } },
  });
  expect(resolveLink()).toBeUndefined();
  gatewaySource.publish({ ...snapshot, phase: "stopped", client: null });
  expect(resolveLink()).toBeUndefined();
});

it("focuses a verified configured provider without launching its connection wizard", () => {
  const { context, request, settingsAgentSelection } = createHarness("main");
  const link = readModelProviderSettingsLink(context, "writer", "fixture", {
    ts: 1,
    providers: [{ provider: "fixture", displayName: "Fixture", status: "ok", profiles: [] }],
  });
  expect(link?.href).toBe("/settings/model-providers?provider=fixture");
  link?.open();
  expect(settingsAgentSelection.set).toHaveBeenCalledExactlyOnceWith("writer");
  expect(context.navigate).toHaveBeenCalledExactlyOnceWith("model-providers", {
    search: "?provider=fixture",
  });
  expect(request).not.toHaveBeenCalled();
});
