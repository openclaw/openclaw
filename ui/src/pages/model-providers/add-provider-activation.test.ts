/* @vitest-environment jsdom */
import { expect, it } from "vitest";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../../test-helpers/gateway-client.ts";
import { activateAddedKey } from "./add-provider-activation.ts";
import { createHarness } from "./model-providers-page.test-support.tsx";

registerSettingsEnglish();

it.each([
  {
    status: "billing",
    kind: "error",
    reason: "The account has no available credits.",
    feedback:
      "API key saved, but setup reported a billing issue. The account has no available credits. Check the provider’s billing or quota, then save again.",
  },
  {
    status: "auth",
    kind: "error",
    reason: "The provider rejected this credential.",
    feedback: "OpenClaw couldn’t verify access with this key. Check the key and its permissions.",
  },
  {
    status: "auth",
    kind: "error",
    reason:
      'The inference run used profile "xai:other" instead of the configured profile "xai:manual-api-key".',
    feedback: "OpenClaw couldn’t verify access with this key. Check the key and its permissions.",
  },
  {
    status: "timeout",
    kind: "warning",
    reason: "The check timed out.",
    feedback: "check didn’t finish",
  },
] as const)(
  "keeps activation feedback specific to $status",
  async ({ status, kind, reason, feedback }) => {
    const { context } = createHarness("main");
    const request = createGatewayRequestMock(async () => ({ ok: false, status, error: reason }));
    const client = createTestGatewayClient(request);
    const result = await activateAddedKey({
      context,
      client,
      agentId: "main",
      profileId: "xai:manual-api-key",
      provider: "xai",
    });
    expect(result.message.kind).toBe(kind);
    expect(result.message.text).toContain(feedback);
    expect(result.model).toBeUndefined();
    if (status !== "auth") {
      expect(result.message.text).toContain(reason);
      expect(result.message.text).not.toContain("Check the key and its permissions.");
    } else {
      expect(result.message.text).not.toContain(reason);
    }
  },
);

it.each([
  [["Inference verified: local/nemo"], undefined],
  [
    [
      "Inference verified: local/nemo",
      "local/nemo has an effective context window of 8192 tokens.",
    ],
    "local/nemo has an effective context window of 8192 tokens.",
  ],
])("shows activation notices with a successful key (%j)", async (lines, warning) => {
  const { context } = createHarness("main");
  const request = createGatewayRequestMock(async () => ({
    ok: true,
    modelRef: "local/nemo",
    lines,
  }));
  const result = await activateAddedKey({
    context,
    client: createTestGatewayClient(request),
    agentId: "main",
    profileId: "local:manual-api-key",
    provider: "local",
  });
  expect(result.message.kind).toBe("success");
  expect(result.message.warning).toBe(warning);
  expect(result.model).toMatchObject({ provider: "local", id: "nemo" });
});

it("shows a pending restart instead of a ready model", async () => {
  const { context } = createHarness("main");
  const result = await activateAddedKey({
    context,
    client: createTestGatewayClient(async () => ({
      ok: true,
      modelRef: "local/nemo",
      lines: ["Inference verified: local/nemo"],
      gatewayRestartRequired: true,
    })),
    agentId: "main",
    profileId: "local:manual-api-key",
    provider: "local",
  });
  expect(result.message).toEqual({
    kind: "success",
    text: "Added local",
    warning: "Gateway restart required.",
  });
  expect(result.model).toBeUndefined();
});

it("retains the diagnostic when activation cannot be checked", async () => {
  const { context } = createHarness("main");
  const client = createTestGatewayClient(async () => {
    throw new Error("Activation reply unavailable");
  });
  const result = await activateAddedKey({
    context,
    client,
    agentId: "main",
    profileId: "xai:manual-api-key",
    provider: "xai",
  });
  expect(result.message.kind).toBe("warning");
  expect(result.message.warning).toContain("Activation reply unavailable");
  expect(result.message.text).toContain("couldn’t check it");
  expect(result.model).toBeUndefined();
});
