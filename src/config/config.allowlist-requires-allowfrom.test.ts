import { describe, expect, it } from "vitest";
import type { WhatsAppConfig } from "./types.whatsapp.js";
import { validateConfigObjectWithPlugins } from "./validation.js";
import { WhatsAppConfigSchema } from "./zod-schema.providers-whatsapp.js";

function whatsAppWarnings(whatsapp: WhatsAppConfig) {
  const result = validateConfigObjectWithPlugins({ channels: { whatsapp } });
  expect(result.ok).toBe(true);
  return result.warnings.filter((issue) => issue.path.startsWith("channels.whatsapp."));
}

describe("WhatsApp DM policy and effective allowFrom", () => {
  it("rejects an allowlist without allowFrom", () => {
    const result = WhatsAppConfigSchema.safeParse({ dmPolicy: "allowlist" });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toContainEqual(expect.objectContaining({ path: ["allowFrom"] }));
    }
  });

  it("accepts an account allowlist when parent allowFrom exists", () => {
    expect(
      WhatsAppConfigSchema.safeParse({
        allowFrom: ["+15550001111"],
        accounts: { work: { dmPolicy: "allowlist" } },
      }).success,
    ).toBe(true);
  });

  it.each(["default", "Default"])(
    "warns only for the empty override when accounts.%s supplies the WhatsApp allowlist",
    (key) => {
      const warnings = whatsAppWarnings({
        accounts: {
          [key]: { allowFrom: ["+15550001111"] },
          work: { dmPolicy: "allowlist" },
          empty: { dmPolicy: "allowlist", allowFrom: [] },
        },
      });
      expect(warnings.map((issue) => issue.path)).toEqual([
        "channels.whatsapp.accounts.empty.allowFrom",
      ]);
      expect(warnings[0]?.message).toContain(`inherit channels.whatsapp.accounts.${key}.allowFrom`);
    },
  );

  it("suggests adding a wildcard only to the named account that wants open DMs", () => {
    const warnings = whatsAppWarnings({
      accounts: {
        Default: { dmPolicy: "allowlist", allowFrom: ["+15550001111"] },
        work: { dmPolicy: "open" },
        other: { dmPolicy: "allowlist" },
      },
    });
    const work = "channels.whatsapp.accounts.work";
    expect(warnings).toEqual([
      {
        path: `${work}.allowFrom`,
        message: expect.stringContaining(`Add "*" to ${work}.allowFrom or set ${work}.dmPolicy`),
      },
    ]);
  });

  it("checks the inherited DM policy and empty list before the channel defaults", () => {
    const warnings = whatsAppWarnings({
      allowFrom: ["+15550001111"],
      accounts: {
        Default: { dmPolicy: "allowlist", allowFrom: [] },
        work: {},
        explicit: { allowFrom: ["+15550002222"] },
      },
    });
    expect(warnings).toHaveLength(2);
    expect(warnings.map((issue) => issue.path)).toContain(
      "channels.whatsapp.accounts.Default.allowFrom",
    );
    expect(warnings).toContainEqual({
      path: "channels.whatsapp.accounts.work.allowFrom",
      message: expect.stringContaining("channels.whatsapp.accounts.Default.allowFrom is empty"),
    });
  });

  it.each(["allowlist", "open"] as const)(
    "does not suggest removing an override when the default list fails the inherited %s policy",
    (dmPolicy) => {
      const warnings = whatsAppWarnings({
        allowFrom: ["*"],
        accounts: {
          default: { dmPolicy, allowFrom: dmPolicy === "open" ? ["+15550001111"] : [] },
          work: { allowFrom: [] },
        },
      });
      expect(warnings).toContainEqual({
        path: "channels.whatsapp.accounts.work.allowFrom",
        message: expect.not.stringContaining("remove "),
      });
    },
  );
});
