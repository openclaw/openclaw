import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import {
  applyResolvedAssignments,
  createResolverContext,
  resolveSecretRefValues,
} from "openclaw/plugin-sdk/secret-ref-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasConfiguredSmsChannelState } from "../configured-state.js";
import { inspectSmsAccount, listSmsAccountIds, resolveSmsAccount } from "./accounts.js";
import { SmsChannelConfigSchema } from "./config-schema.js";
import { assertSmsCredentialOwnerAvailable } from "./credential-availability.js";
import { collectRuntimeConfigAssignments } from "./secret-contract.js";
import type { SmsChannelConfig } from "./types.js";

function parseSmsConfig(value: unknown): SmsChannelConfig {
  const parsed = expectDefined(SmsChannelConfigSchema.runtime, "SMS config schema").safeParse(
    value,
  );
  if (!parsed.success) {
    throw new Error(parsed.issues.map((issue) => issue.message).join("; "));
  }
  return parsed.data as SmsChannelConfig;
}

function config(sms: SmsChannelConfig) {
  return { channels: { sms } };
}

const tokenRef = (id: string) => ({ source: "env", provider: "default", id }) as const;
const sender = { enabled: true, accountSid: "AC123", fromNumber: "+15557654321" };
const accounts = {
  support: {
    ...sender,
    accountSid: "AC456",
    authToken: tokenRef("SUPPORT"),
    fromNumber: "+15558675309",
  },
};

async function resolveSecrets(sms: SmsChannelConfig, env: NodeJS.ProcessEnv) {
  const sourceConfig: OpenClawConfig = config(sms);
  const resolved = structuredClone(sourceConfig);
  const context = createResolverContext({ sourceConfig, env });
  collectRuntimeConfigAssignments({
    config: resolved,
    defaults: sourceConfig.secrets?.defaults,
    context,
  });
  const values = await resolveSecretRefValues(
    context.assignments.map(({ ref }) => ref),
    {
      config: sourceConfig,
      env: context.env,
      cache: context.cache,
    },
  );
  applyResolvedAssignments({ assignments: context.assignments, resolved: values });
  return { sms: resolved.channels?.sms, warnings: context.warnings };
}

afterEach(() => vi.unstubAllEnvs());

const signalWire = {
  provider: "signalwire",
  accountSid: "11111111-2222-4333-8444-555555555555",
  authToken: "api-fixture",
  webhookSigningKey: "signing-fixture",
  signalwireSpaceUrl: "Sample-Space.SignalWire.COM",
  fromNumber: "+12505550123",
  webhookPath: "/webhooks/signalwire",
  publicWebhookUrl: "https://gateway.example.com/webhooks/signalwire?route=sms",
} satisfies SmsChannelConfig;

describe("SignalWire SMS account config", () => {
  it("uses only the explicitly selected provider's default-account environment", () => {
    const env = {
      SIGNALWIRE_PROJECT_ID: signalWire.accountSid,
      SIGNALWIRE_API_TOKEN: signalWire.authToken,
      SIGNALWIRE_SIGNING_KEY: signalWire.webhookSigningKey,
      SIGNALWIRE_SPACE_URL: signalWire.signalwireSpaceUrl,
      SIGNALWIRE_PHONE_NUMBER: signalWire.fromNumber,
      SMS_PUBLIC_WEBHOOK_URL: signalWire.publicWebhookUrl,
      TWILIO_ACCOUNT_SID: "AC-env",
      TWILIO_AUTH_TOKEN: "twilio-env",
      TWILIO_PHONE_NUMBER: "+15550001111",
      TWILIO_MESSAGING_SERVICE_SID: "MG-env",
    };
    for (const [key, value] of Object.entries(env)) {
      vi.stubEnv(key, value);
    }

    expect(resolveSmsAccount(config({}))).toMatchObject({
      provider: "twilio",
      accountSid: "AC-env",
      authToken: "twilio-env",
      messagingServiceSid: "MG-env",
    });
    expect(
      hasConfiguredSmsChannelState({
        cfg: {},
        env: {
          SIGNALWIRE_PROJECT_ID: env.SIGNALWIRE_PROJECT_ID,
          SIGNALWIRE_API_TOKEN: env.SIGNALWIRE_API_TOKEN,
          SIGNALWIRE_SIGNING_KEY: env.SIGNALWIRE_SIGNING_KEY,
          SIGNALWIRE_SPACE_URL: env.SIGNALWIRE_SPACE_URL,
          SIGNALWIRE_PHONE_NUMBER: env.SIGNALWIRE_PHONE_NUMBER,
          SMS_PUBLIC_WEBHOOK_URL: env.SMS_PUBLIC_WEBHOOK_URL,
        },
      }),
    ).toBe(false);
    const cfg = config({
      provider: "signalwire",
      authToken: "explicit-api-fixture",
      accounts: { support: { provider: "signalwire", webhookPath: "/support" } },
      defaultAccount: "support",
    });
    expect(resolveSmsAccount(cfg, "default")).toMatchObject({
      provider: "signalwire",
      accountSid: signalWire.accountSid,
      authToken: "explicit-api-fixture",
      webhookSigningKey: signalWire.webhookSigningKey,
      fromNumber: signalWire.fromNumber,
      signalwireSpaceUrl: "sample-space.signalwire.com",
      messagingServiceSid: "",
      publicWebhookUrl: signalWire.publicWebhookUrl,
    });
    expect(hasConfiguredSmsChannelState({ cfg, env })).toBe(true);
    expect(inspectSmsAccount(cfg)).toMatchObject({ accountId: "support", configured: false });
    expect(() => resolveSmsAccount(cfg)).toThrow("accounts.support.accountSid");
    vi.stubEnv("SMS_DANGEROUSLY_DISABLE_SIGNATURE_VALIDATION", "true");
    expect(() => resolveSmsAccount(cfg, "default")).toThrow(
      "requires webhook signature validation",
    );
  });

  it.each([
    ["provider", "other"],
    ["accountSid", "AC123"],
    ["authToken", " "],
    ["signalwireSpaceUrl", "https://sample.signalwire.com"],
    ["signalwireSpaceUrl", "sample.signalwire.com.evil.example"],
    ["signalwireSpaceUrl", "user@sample.signalwire.com"],
    ["signalwireSpaceUrl", "sample.signalwire.com:443"],
    ["signalwireSpaceUrl", "sample.signalwire.com/path"],
    ["signalwireSpaceUrl", "child.sample.signalwire.com"],
    ["signalwireSpaceUrl", "127.0.0.1"],
    ["signalwireSpaceUrl", "sample.signalwire.com\n"],
    ["fromNumber", "12505550123"],
    ["fromNumber", "sms:+12505550123"],
    ["publicWebhookUrl", "http://gateway.example.com/webhooks/sms"],
    ["publicWebhookUrl", "https://user@gateway.example.com/webhooks/sms"],
    ["publicWebhookUrl", "https://gateway.example.com/webhooks/sms#"],
    ["publicWebhookUrl", "https://gateway.example.com/webhooks/sms?openclaw_sms_event=status"],
    ["webhookSigningKey", " "],
    ["webhookSigningKey", { source: "unknown", provider: "default", id: "SIGNING_KEY" }],
    ["messagingServiceSid", "MG-other"],
    ["dangerouslyDisableSignatureValidation", true],
  ])("rejects a SignalWire config with %s=%j", (field, value) => {
    const cfg = expectDefined(SmsChannelConfigSchema.runtime, "SMS config schema").safeParse({
      ...signalWire,
      [field]: value,
    });
    expect(cfg.success).toBe(false);
    if (!cfg.success) {
      expect(cfg.issues.some((issue) => issue.path[0] === field)).toBe(true);
    }
  });

  it("accepts partial config but does not resolve an enabled account without its own valid sender", () => {
    expect(parseSmsConfig({ provider: "signalwire" })).toMatchObject({
      provider: "signalwire",
    });
    const cfg = config({
      ...sender,
      authToken: "twilio-fixture",
      messagingServiceSid: "MG-parent",
      accounts: { support: { ...signalWire, fromNumber: undefined } },
    });
    expect(inspectSmsAccount(cfg, "support")).toMatchObject({
      provider: "signalwire",
      configured: false,
    });
    expect(() => resolveSmsAccount(cfg, "support")).toThrow(
      "channels.sms.accounts.support.fromNumber",
    );
    expect(resolveSmsAccount(cfg, "default")).toMatchObject({
      provider: "twilio",
      accountSid: sender.accountSid,
      fromNumber: sender.fromNumber,
      messagingServiceSid: "MG-parent",
    });
  });

  it("rejects mixed accounts that share a canonical webhook path without disabling Twilio", () => {
    const cfg = config({
      ...sender,
      authToken: "twilio-fixture",
      webhookPath: "/webhooks/SMS",
      accounts: { support: { ...signalWire, webhookPath: "/webhooks/sms/" } },
    });
    expect(() => resolveSmsAccount(cfg, "support")).toThrow("distinct webhookPath");
    expect(resolveSmsAccount(cfg, "default").provider).toBe("twilio");
  });

  it("inspects and resolves the API token and Signing Key independently within their provider", async () => {
    const sms = parseSmsConfig({
      ...signalWire,
      authToken: tokenRef("SIGNALWIRE_API"),
      webhookSigningKey: tokenRef("SIGNALWIRE_SIGNING"),
      accounts: {
        support: { webhookPath: "/support" },
        legacy: {
          ...sender,
          provider: "twilio",
          authToken: tokenRef("TWILIO_TOKEN"),
          webhookPath: "/legacy",
        },
        paused: { enabled: false, webhookSigningKey: tokenRef("UNUSED") },
      },
    });
    const cfg = config(sms);
    const inspected = inspectSmsAccount(cfg, "support");
    expect(inspected).toMatchObject({
      configured: true,
      tokenStatus: "configured_unavailable",
      signingKeyStatus: "configured_unavailable",
    });
    expect(inspected).not.toHaveProperty("authToken");
    expect(inspected).not.toHaveProperty("webhookSigningKey");
    expect(() => resolveSmsAccount(cfg, "support")).toThrow("unresolved SecretRef");
    expect(resolveSmsAccount(cfg, "paused").enabled).toBe(false);
    const resolved = await resolveSecrets(sms, {
      SIGNALWIRE_API: "resolved-api",
      SIGNALWIRE_SIGNING: "resolved-signing",
      TWILIO_TOKEN: "resolved-twilio",
    });
    const resolvedCfg = { channels: { sms: resolved.sms } };
    expect(resolveSmsAccount(resolvedCfg, "support")).toMatchObject({
      authToken: "resolved-api",
      webhookSigningKey: "resolved-signing",
    });
    const twilio = resolveSmsAccount(resolvedCfg, "legacy");
    expect(twilio.authToken).toBe("resolved-twilio");
    expect(twilio).not.toHaveProperty("webhookSigningKey");
    expect(twilio).not.toHaveProperty("signalwireSpaceUrl");
    expect(resolved.warnings.map(({ path }) => path)).toEqual([
      "channels.sms.accounts.paused.webhookSigningKey",
    ]);
  });

  it("does not resolve root SignalWire refs when only an explicit Twilio default is active", async () => {
    const result = await resolveSecrets(
      {
        ...signalWire,
        authToken: tokenRef("UNUSED_API"),
        webhookSigningKey: tokenRef("UNUSED_KEY"),
        accounts: { default: { ...sender, provider: "twilio", authToken: "legacy" } },
      },
      {},
    );
    expect(result.sms?.authToken).toEqual(tokenRef("UNUSED_API"));
    expect(result.sms?.webhookSigningKey).toEqual(tokenRef("UNUSED_KEY"));
    expect(result.warnings.map(({ path }) => path)).toEqual([
      "channels.sms.authToken",
      "channels.sms.webhookSigningKey",
    ]);
  });

  it.each([
    { webhookSigningKey: "rotated-key" },
    { signalwireSpaceUrl: "different.signalwire.com" },
    { webhookPath: "/other" },
    { publicWebhookUrl: "https://gateway.example.com/other" },
    {
      provider: "twilio" as const,
      signalwireSpaceUrl: undefined,
      webhookSigningKey: undefined,
    },
  ])("does not use a stale credential owner after %j changes", (update) => {
    const account = resolveSmsAccount(config(signalWire));
    try {
      setRuntimeConfigSnapshot(config(signalWire));
      expect(() => assertSmsCredentialOwnerAvailable(account)).not.toThrow();
      setRuntimeConfigSnapshot(config({ ...signalWire, ...update }));
      expect(() => assertSmsCredentialOwnerAvailable(account)).toThrow("SMS credentials changed");
    } finally {
      clearRuntimeConfigSnapshot();
    }
  });
});

describe("SMS account config", () => {
  it("reports an invalid public webhook URL without unconfiguring SMS credentials", () => {
    const inspected = inspectSmsAccount(
      config({
        ...sender,
        authToken: "secret",
        publicWebhookUrl: "https://sms_gateway.example.com/webhooks/sms",
      }),
    );
    expect(inspected).toMatchObject({
      configured: true,
      signatureValidation: "invalid-public-url",
    });
  });

  it("inspects unavailable account credentials without using environment fallbacks or hiding healthy siblings", () => {
    vi.stubEnv("TWILIO_AUTH_TOKEN", "lower-precedence-token");
    const unresolvedToken = tokenRef("OPENCLAW_TEST_UNAVAILABLE_SMS_TOKEN");
    const cfg = config({
      accountSid: "AC-parent",
      authToken: unresolvedToken,
      fromNumber: "+15550000000",
      accounts: {
        support: { authToken: unresolvedToken, messagingServiceSid: "MG-support", fromNumber: "" },
        inherited: { enabled: false },
        healthy: { authToken: "healthy-token", fromNumber: "+15551112222" },
        missing: { authToken: "" },
      },
    });

    for (const accountId of ["default", "support", "inherited"]) {
      expect(() => resolveSmsAccount(cfg, accountId)).toThrow("unresolved SecretRef");
    }
    const inspected = ["default", "support", "inherited", "healthy", "missing"].map((accountId) =>
      inspectSmsAccount(cfg, accountId),
    );
    expect(
      inspected.map(({ accountId, name, enabled, configured, tokenStatus }) => [
        accountId,
        name,
        enabled,
        configured,
        tokenStatus,
      ]),
    ).toEqual([
      ["default", "+15550000000", true, true, "configured_unavailable"],
      ["support", "MG-support", true, true, "configured_unavailable"],
      ["inherited", expect.any(String), false, true, "configured_unavailable"],
      ["healthy", "+15551112222", true, true, "available"],
      ["missing", expect.any(String), true, false, "missing"],
    ]);
    for (const account of inspected) {
      expect(account).not.toHaveProperty("authToken");
      expect(account).not.toHaveProperty("accountSid");
    }
  });

  it("treats top-level enabled false as a channel kill switch", () => {
    const cfg = config({ enabled: false, accounts: { support: { enabled: true } } });

    expect(resolveSmsAccount(cfg, "support")).toMatchObject({
      accountId: "support",
      enabled: false,
    });
  });

  it("uses env fallbacks for the default account only", () => {
    const fields = [
      ["TWILIO_ACCOUNT_SID", "accountSid", "AC-env", ""],
      ["TWILIO_AUTH_TOKEN", "authToken", "env-token", ""],
      ["TWILIO_PHONE_NUMBER", "fromNumber", "+15550001111", ""],
      ["TWILIO_MESSAGING_SERVICE_SID", "messagingServiceSid", "MG-env", ""],
      ["SMS_WEBHOOK_PATH", "webhookPath", "/webhooks/sms/env", "/webhooks/sms"],
      ["SMS_PUBLIC_WEBHOOK_URL", "publicWebhookUrl", "https://sms.example.com/webhook", ""],
    ] as const;
    for (const [env, , value] of fields) {
      vi.stubEnv(env, value);
    }
    vi.stubEnv("SMS_ALLOWED_USERS", "sms:+15552223333,+15554445555");
    vi.stubEnv("SMS_DANGEROUSLY_DISABLE_SIGNATURE_VALIDATION", "true");
    vi.stubEnv("SMS_TEXT_CHUNK_LIMIT", "800");
    const cfg = config({ accounts: { support: { enabled: true } } });
    expect(listSmsAccountIds(cfg)).toEqual(["default", "support"]);
    const root = resolveSmsAccount(cfg);
    const named = resolveSmsAccount(cfg, "support");
    for (const [, field, value, fallback] of fields) {
      expect(root[field]).toBe(value);
      expect(named[field]).toBe(fallback);
    }
    expect(root).toMatchObject({
      dangerouslyDisableSignatureValidation: true,
      allowFrom: ["+15552223333", "+15554445555"],
      textChunkLimit: 800,
    });
    expect(named).toMatchObject({
      accountId: "support",
      dangerouslyDisableSignatureValidation: false,
      allowFrom: [],
      textChunkLimit: 1500,
    });
  });

  it("keeps the default text chunk limit when SMS_TEXT_CHUNK_LIMIT is zero", () => {
    vi.stubEnv("SMS_TEXT_CHUNK_LIMIT", "0");

    expect(resolveSmsAccount({}).textChunkLimit).toBe(1500);
  });

  it("coerces numeric allowFrom entries accepted by the config schema", () => {
    const parsed = parseSmsConfig({ allowFrom: [15551234567] });

    expect(resolveSmsAccount(config(parsed))).toMatchObject({ allowFrom: ["+15551234567"] });
  });

  it.each([
    ["standalone", sender, {}, false],
    ["implicit default with named accounts", { ...sender, accounts }, {}, true],
    [
      "env-backed default with named accounts",
      { enabled: true, accounts },
      { TWILIO_ACCOUNT_SID: "AC-env", TWILIO_PHONE_NUMBER: "+15550001111" },
      true,
    ],
  ] satisfies [string, SmsChannelConfig, NodeJS.ProcessEnv, boolean][])(
    "resolves the %s sender token",
    async (_name, sms, env, named) => {
      const result = await resolveSecrets(
        { ...sms, authToken: tokenRef("DEFAULT") },
        {
          DEFAULT: "resolved-default-token",
          ...(named ? { SUPPORT: "resolved-support-token" } : {}),
          ...env,
        },
      );
      expect(result.sms?.authToken).toBe("resolved-default-token");
      if (named) {
        expect(result.sms?.accounts?.support?.authToken).toBe("resolved-support-token");
      }
      expect(result.warnings).toStrictEqual([]);
    },
  );

  it("treats top-level authToken refs as inactive when all enabled accounts override them", async () => {
    const result = await resolveSecrets(
      { authToken: tokenRef("UNUSED"), accounts },
      {
        SUPPORT: "resolved-support-token",
      },
    );
    expect(result.sms?.authToken).toEqual(tokenRef("UNUSED"));
    expect(result.sms?.accounts?.support?.authToken).toBe("resolved-support-token");
    expect(result.warnings.map(({ path }) => path)).toContain("channels.sms.authToken");
  });
});
