import type { MSTeamsConfig } from "openclaw/plugin-sdk/config-contracts";
import { afterEach, expect, it, vi } from "vitest";
import { MSTeamsConfigSchema } from "../config-api.js";
import { MSTEAMS_SHAREPOINT_FOLDER_ERROR } from "./sharepoint-folder.js";

function account(overrides: MSTeamsConfig = {}): MSTeamsConfig {
  return {
    appId: "support-app-id",
    appPassword: "support-secret",
    webhook: { path: "/hooks/3979" },
    ...overrides,
  };
}
function named(overrides: MSTeamsConfig = {}, root: MSTeamsConfig = {}): MSTeamsConfig {
  return { tenantId: "tenant-id", accounts: { support: account(overrides) }, ...root };
}
function identities(accounts: MSTeamsConfig["accounts"], root: MSTeamsConfig = {}): MSTeamsConfig {
  return { tenantId: "tenant-id", ...root, accounts };
}
const sibling = (appId: string, path: string, enabled = true) =>
  account({ appId, webhook: { path }, enabled });
const expectValid = (config: unknown, valid: boolean) =>
  expect(MSTeamsConfigSchema.safeParse(config).success).toBe(valid);

afterEach(() => vi.unstubAllEnvs());

it.each([
  [
    "SSO inheritance",
    named({ sso: { enabled: true } }, { sso: { connectionName: "graph" } }),
    true,
  ],
  [
    "SSO empty override",
    named({ sso: { connectionName: "" } }, { sso: { enabled: true, connectionName: "graph" } }),
    false,
  ],
  ["missing tenant", named({}, { tenantId: undefined }), false],
  ["blank secret", named({ appPassword: "   " }), false],
  ["federation without identity", named({ authType: "federated", appPassword: undefined }), false],
  [
    "disabled duplicate route",
    identities({
      default: sibling("primary-app-id", "/hooks/3978"),
      secondary: sibling("secondary-app-id", "/hooks/3978", false),
    }),
    true,
  ],
  [
    "logical id matching appId",
    named({}, { appId: "support", appPassword: "primary-secret" }),
    true,
  ],
  [
    "inherited certificate",
    named(
      { appPassword: undefined },
      {
        authType: "federated",
        certificatePath: "/secure/secondary.pem",
      },
    ),
    true,
  ],
  ["unsupported host", { cloud: "USGovDoD", serviceUrl: "https://dod.example.mil/teams" }, false],
  [
    "China with public host",
    { cloud: "China", serviceUrl: "https://smba.trafficmanager.net/teams" },
    false,
  ],
  ["public with China host", { serviceUrl: "https://msteams.botframework.azure.cn/teams" }, false],
  ["non-public without URL", { cloud: "USGov" }, false],
  ["SharePoint folder with spaces", { sharePointFolder: " Team Reports " }, true],
  ["SharePoint folder with Unicode letters", { sharePointFolder: "Équipe Données" }, true],
  ["SharePoint folder with an emoji", { sharePointFolder: "Reports \u{1F4C1}" }, true],
  ["SharePoint folder with an unpaired surrogate", { sharePointFolder: "Reports\uD800" }, false],
  ["blank SharePoint folder", { sharePointFolder: "   " }, true],
  ["SharePoint folder of 255 characters", { sharePointFolder: "a".repeat(255) }, true],
  ["SharePoint folder over 255 characters", { sharePointFolder: "a".repeat(256) }, false],
  ["SharePoint folder of 255 emoji", { sharePointFolder: "\u{1F4C1}".repeat(255) }, true],
  ["SharePoint folder over 255 emoji", { sharePointFolder: "\u{1F4C1}".repeat(256) }, false],
  ["SharePoint folder with a colon", { sharePointFolder: "Team:Reports" }, false],
  ["SharePoint folder with a hash", { sharePointFolder: "Reports#2026" }, false],
  ["SharePoint folder with a percent sign", { sharePointFolder: "Reports%2026" }, false],
  ["SharePoint folder path", { sharePointFolder: "Team/Reports" }, false],
  ["SharePoint folder with a trailing period", { sharePointFolder: "Reports." }, false],
  ["reserved SharePoint folder", { sharePointFolder: "Con" }, false],
  ["account SharePoint folder with _vti_", named({ sharePointFolder: "a_vti_b" }), false],
] as const)("validates %s", (_name, config, valid) => expectValid(config, valid));

it("explains how to fix an invalid SharePoint folder", () => {
  const result = MSTeamsConfigSchema.safeParse({ sharePointFolder: "Team:Reports" });
  expect(result.success).toBe(false);
  if (!result.success) {
    expect(result.error.issues).toContainEqual(
      expect.objectContaining({
        path: ["sharePointFolder"],
        message: MSTEAMS_SHAREPOINT_FOLDER_ERROR,
      }),
    );
  }
});

it.each([
  [
    "canonical account id",
    identities(
      {
        "Support Bot": account(),
        "support-bot": sibling("support-shadow-app-id", "/hooks/3980"),
      },
      { webhook: { path: "/api/messages" } },
    ),
    "support-bot",
    'duplicate canonical account id "support-bot"',
  ],
  [
    "root/default identity",
    identities(
      {
        Default: sibling("default-app-id", "/hooks/3978"),
      },
      { appId: "root-app-id", appPassword: "root-secret" },
    ),
    "Default",
    "default Teams identity",
  ],
] as const)("rejects conflicting %s", (_name, config, key, message) => {
  const result = MSTeamsConfigSchema.safeParse(config);
  expect(result.success).toBe(false);
  if (!result.success) {
    expect(result.error.issues).toContainEqual(
      expect.objectContaining({
        path: ["accounts", key],
        message: expect.stringContaining(message),
      }),
    );
  }
});

it("does not reserve a partial environment default app ID", () => {
  vi.stubEnv("MSTEAMS_APP_ID", "support-app-id");
  expectValid(named(), true);
});

it("honors a managed identity opt-out when detecting an environment default", () => {
  vi.stubEnv("MSTEAMS_APP_ID", "support-app-id");
  vi.stubEnv("MSTEAMS_TENANT_ID", "environment-tenant-id");
  vi.stubEnv("MSTEAMS_AUTH_TYPE", "federated");
  vi.stubEnv("MSTEAMS_USE_MANAGED_IDENTITY", "true");
  expectValid(named({ webhook: { path: "/hooks/3978" } }, { useManagedIdentity: false }), true);
});

it("rejects named accounts that collide with an environment-backed default route", () => {
  vi.stubEnv("MSTEAMS_APP_ID", "env-default-app");
  vi.stubEnv("MSTEAMS_APP_PASSWORD", "env-default-password");
  vi.stubEnv("MSTEAMS_TENANT_ID", "env-tenant-id");
  expectValid(
    named({ webhook: { path: "/api/messages" } }, { tenantId: "shared-tenant-id" }),
    false,
  );
  expectValid(
    named(
      { appId: "env-default-app" },
      {
        tenantId: "shared-tenant-id",
        webhook: { path: "/hooks/3980" },
      },
    ),
    false,
  );
});

it("accepts named account display names", () => {
  expectValid(
    identities({
      support: {
        name: "Support Teams bot",
        appId: "app-id",
        appPassword: "app-password",
        webhook: { path: "/api/messages/support" },
      },
    }),
    true,
  );
});

it("preserves omitted named-account policies so they inherit from the channel root", () => {
  const result = MSTeamsConfigSchema.safeParse(
    named(
      { appPassword: "support-password", webhook: { path: "/api/messages/support" } },
      { dmPolicy: "open", allowFrom: ["*"], groupPolicy: "open", groupAllowFrom: ["*"] },
    ),
  );
  expect(result.success).toBe(true);
  if (result.success) {
    const support = result.data.accounts?.support;
    expect(support?.dmPolicy).toBeUndefined();
    expect(support?.groupPolicy).toBeUndefined();
  }
});

it("allows draft named accounts when the channel is globally disabled", () => {
  expectValid(
    {
      enabled: false,
      accounts: {
        support: {},
        legal: { webhook: { path: "/api/messages/support" } },
      },
    },
    true,
  );
});
