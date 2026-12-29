// @vitest-environment jsdom
import { expect, it } from "vitest";
import type { ModelAuthStatusResult } from "../../api/types.ts";
import { loginOption } from "../../test-helpers/model-providers.ts";
import { createHarness } from "./model-providers-page.test-support.tsx";
import { readModelProviderSettingsAction } from "./settings-action.ts";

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
  const resolveAction = () =>
    readModelProviderSettingsAction(context, "writer", "acme", authStatus);
  const action = resolveAction();
  expect(action).toBeTypeOf("function");
  request.mockClear();
  action?.();
  expect(settingsAgentSelection.set).toHaveBeenCalledExactlyOnceWith("writer");
  expect(context.navigate).toHaveBeenCalledExactlyOnceWith("model-providers", {
    hash: "#providers.acme",
  });
  expect(request).not.toHaveBeenCalled();
  readModelProviderSettingsAction(context, "writer", "missing-row", authStatus)?.();
  expect(context.navigate).toHaveBeenLastCalledWith("model-providers", undefined);
  expect(request).not.toHaveBeenCalled();
  gatewaySource.publish({
    ...snapshot,
    hello: { ...hello, auth: { ...hello.auth, scopes: ["operator.sessions.read"] } },
  });
  expect(resolveAction()).toBeUndefined();
  gatewaySource.publish({
    ...snapshot,
    hello: { ...readOnlyHello, features: { ...hello.features, methods: [] } },
  });
  expect(resolveAction()).toBeUndefined();
  gatewaySource.publish({ ...snapshot, phase: "stopped", client: null });
  expect(resolveAction()).toBeUndefined();
});

it("leaves a provider target for Models to resolve while Chat refreshes its snapshot", () => {
  const { context, request, settingsAgentSelection } = createHarness("main");
  readModelProviderSettingsAction(context, "writer", "fixture", null)?.();
  expect(settingsAgentSelection.set).toHaveBeenCalledExactlyOnceWith("writer");
  expect(context.navigate).toHaveBeenCalledExactlyOnceWith("model-providers", {
    hash: "#providers.fixture",
  });
  readModelProviderSettingsAction(context, "writer", "fixture", {
    ts: 1,
    providers: [],
  })?.();
  expect(context.navigate).toHaveBeenLastCalledWith("model-providers", undefined);
  expect(request).not.toHaveBeenCalled();
});

it("focuses a verified configured provider without launching its connection wizard", () => {
  const { context, request, settingsAgentSelection } = createHarness("main");
  const action = readModelProviderSettingsAction(context, "writer", "fixture", {
    ts: 1,
    providers: [{ provider: "fixture", displayName: "Fixture", status: "ok", profiles: [] }],
  });
  expect(action).toBeTypeOf("function");
  action?.();
  expect(settingsAgentSelection.set).toHaveBeenCalledExactlyOnceWith("writer");
  expect(context.navigate).toHaveBeenCalledExactlyOnceWith("model-providers", {
    search: "?provider=fixture",
  });
  expect(request).not.toHaveBeenCalled();
});
