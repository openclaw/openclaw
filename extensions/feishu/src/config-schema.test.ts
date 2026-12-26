import { validateJsonSchemaValue } from "openclaw/plugin-sdk/json-schema-runtime";
import { describe, expect, it } from "vitest";
import { feishuPlugin } from "../channel-plugin-api.js";
import { FeishuConfigSchema } from "./config-schema.js";

const topLevelWebhookBase = {
  connectionMode: "webhook",
  appId: "cli_top",
  appSecret: "secret_top", // pragma: allowlist secret
};
const accountWebhookBase = { ...topLevelWebhookBase, appId: "cli_main" };

function expectSchemaIssue(value: unknown, issuePath: string) {
  const result = FeishuConfigSchema.safeParse(value);
  expect(result.success).toBe(false);
  if (!result.success) {
    expect(result.error.issues.map((issue) => issue.path.join("."))).toContain(issuePath);
  }
}

describe("FeishuConfigSchema", () => {
  it("normalizes legacy groupPolicy allowall to open and accepts documented markdown.tables", () => {
    expect(FeishuConfigSchema.parse({ groupPolicy: "allowall" }).groupPolicy).toBe("open");
    expectCatalogValidation({ markdown: { tables: "code" } }, true);
    expectCatalogValidation({ accounts: { work: { markdown: { tables: "bullets" } } } }, true);
  });

  it.each([
    [topLevelWebhookBase, "verificationToken"],
    [{ ...topLevelWebhookBase, verificationToken: "token_top" }, "encryptKey"],
    [{ accounts: { main: accountWebhookBase } }, "accounts.main.verificationToken"],
    [
      { accounts: { main: { ...accountWebhookBase, verificationToken: "token_main" } } },
      "accounts.main.encryptKey",
    ],
    [{ markdown: { tables: "ascii" } }, "markdown.tables"],
    [{ accounts: { work: { markdown: { tables: "ascii" } } } }, "accounts.work.markdown.tables"],
    [{ markdown: { mode: "native" } }, "markdown"],
  ] as const)("rejects invalid config %j at %s", (value, issuePath) => {
    expectSchemaIssue(value, issuePath);
  });

  it("accepts SecretRef encryptKey in webhook mode", () => {
    const result = FeishuConfigSchema.safeParse({
      connectionMode: "webhook",
      verificationToken: { source: "env", provider: "default", id: "FEISHU_VERIFICATION_TOKEN" },
      encryptKey: { source: "env", provider: "default", id: "FEISHU_ENCRYPT_KEY" },
      appId: "cli_top",
      appSecret: { source: "env", provider: "default", id: "FEISHU_APP_SECRET" },
    });

    expect(result.success).toBe(true);
  });
  const entry = { file_received: ["thumbs up", "赞", "👍"] };

  function expectCatalogValidation(value: Record<string, unknown>, accepted: boolean) {
    expect(FeishuConfigSchema.safeParse(value).success, "Zod validation").toBe(accepted);
    const result = validateJsonSchemaValue({
      schema: feishuPlugin.configSchema!.schema,
      cacheKey: "feishu-sticker-catalog-test",
      value,
      applyDefaults: true,
    });
    expect(result.ok, "exported JSON Schema validation").toBe(accepted);
    if (result.ok) {
      expect(result.value).toMatchObject(value);
    }
  }

  it("accepts bounded bot catalogs only at channel scope", () => {
    const stickerSets = {
      "bot-without-prefix": entry,
      ["a".repeat(128)]: Object.fromEntries(
        Array.from({ length: 256 }, (_, index) => [
          `file_${index}`.padEnd(512, "界"),
          Array.from({ length: 8 }, () => "赞".repeat(64)),
        ]),
      ),
      ...Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`bot_${index}`, {}])),
    };
    expectCatalogValidation({ stickerSets }, true);
    expect(FeishuConfigSchema.parse({ stickerSets }).stickerSets).toEqual(stickerSets);
    expect(FeishuConfigSchema.parse({}).stickerSets).toBeUndefined();
    expectCatalogValidation({ accounts: { work: { stickerSets } } }, false);
  });
  it("rejects defaultAccount when it does not match an account key", () => {
    expectSchemaIssue(
      {
        defaultAccount: "router-d",
        accounts: {
          backup: { appId: "cli_backup", appSecret: "secret_backup" }, // pragma: allowlist secret
        },
      },
      "defaultAccount",
    );
  });
});
