import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { expect, it, vi } from "vitest";
import plugin from "./index.js";

it("advertises only a native tab and keeps the separate gateway-authenticated HTTP route", () => {
  const api = createTestPluginApi({ id: "docreview", registerHttpRoute: vi.fn() });
  const register = vi.spyOn(api.session.controls, "registerControlUiDescriptor");
  plugin.register(api);
  expect(register).toHaveBeenCalledWith(
    expect.objectContaining({
      surface: "tab",
      id: "docreview",
      slug: "openreview",
      requiredScopes: ["operator.read"],
    }),
  );
  expect(register.mock.calls[0]?.[0]).not.toHaveProperty("path");
  expect(register.mock.calls[0]?.[0]).not.toHaveProperty("placement");
  expect(api.registerHttpRoute).toHaveBeenCalledWith(
    expect.objectContaining({
      path: "/plugins/docreview",
      match: "prefix",
      auth: "gateway",
    }),
  );
});
