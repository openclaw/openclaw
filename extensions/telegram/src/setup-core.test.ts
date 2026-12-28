import fs from "node:fs";
import path from "node:path";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { inspectTelegramAccount } from "./account-inspect.js";
import { telegramSetupAdapter } from "./setup-core.js";

afterEach(() => vi.unstubAllEnvs());

const ref = { source: "env", provider: "default", id: "OLD_REF" };
const work = { enabled: true, botToken: "work-token" };

it.each([
  ["file to text", { tokenFile: "old" }, "default", "text"],
  ["text to file", { botToken: "old" }, "default", "file"],
  ["reference to text", { botToken: ref }, "default", "text"],
  [
    "accounts.default text to text",
    { accounts: { default: { botToken: "old" }, work } },
    "default",
    "text",
  ],
  [
    "accounts.default file to text",
    { accounts: { default: { tokenFile: "old" }, work } },
    "default",
    "text",
  ],
  [
    "accounts.default reference to file",
    { accounts: { default: { botToken: ref }, work } },
    "default",
    "file",
  ],
  [
    "accounts.default without a token",
    { botToken: "old", accounts: { default: {}, work } },
    "default",
    "text",
  ],
  [
    "named default account",
    { botToken: "old", defaultAccount: "work", accounts: { work } },
    "default",
    "text",
  ],
  [
    "named account file to text",
    { accounts: { default: { botToken: "main" }, work: { tokenFile: "old" } } },
    "work",
    "text",
  ],
  [
    "accounts.default to environment",
    { accounts: { default: { botToken: "old" }, work } },
    "default",
    "env",
  ],
] as const)("uses the newly entered token: %s", async (_name, section, accountId, kind) => {
  await withTempDir("telegram-setup-", async (dir) => {
    const tokenFile = path.join(dir, "token");
    fs.writeFileSync(tokenFile, "new-token");
    vi.stubEnv("TELEGRAM_BOT_TOKEN", kind === "env" ? "new-token" : "");
    const cfg = { channels: { telegram: section } } as never;
    const next = telegramSetupAdapter.applyAccountConfig({
      cfg,
      accountId,
      input:
        kind === "env"
          ? { useEnv: true }
          : kind === "file"
            ? { tokenFile }
            : { token: "new-token" },
    });
    const readToken = (config: typeof next, id: string) =>
      inspectTelegramAccount({ cfg: config, accountId: id }).token;
    expect(readToken(next, accountId)).toBe("new-token");
    const other = accountId === "work" ? "default" : "work";
    if ("accounts" in section) {
      expect(next.channels?.telegram?.accounts?.[other]).toEqual(
        (section.accounts as Record<string, unknown>)[other],
      );
    }
  });
});

it.each([
  ["it would still win", { botToken: "shared", accounts: { default: { botToken: "old" }, work } }],
  [
    "it points to another variable",
    { botToken: ref, accounts: { default: { botToken: "old" }, work } },
  ],
])("refuses the environment for a shared token when %s", (_name, section) => {
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "new-token");
  const cfg = { channels: { telegram: section } } as never;
  expect(() =>
    telegramSetupAdapter.applyAccountConfig({ cfg, accountId: "default", input: { useEnv: true } }),
  ).toThrow("Nothing was changed.");
});

it.each([
  ["alone", { botToken: "shared" }, ""],
  ["other accounts have their own", { botToken: "shared", accounts: { work } }, ""],
  [
    "one account shares it",
    { botToken: "shared", accounts: { alerts: {}, work } },
    "config set channels.telegram.accounts.alerts.tokenFile <path>",
  ],
  [
    "other accounts share it",
    { botToken: "shared", accounts: { alerts: {}, ops: {}, work } },
    "is also used by: alerts, ops. Give each its own first",
  ],
])("switches the default account to the environment: %s", (_name, section, error) => {
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "new-token");
  const cfg = { channels: { telegram: section } } as never;
  const apply = () =>
    telegramSetupAdapter.applyAccountConfig({ cfg, accountId: "default", input: { useEnv: true } });
  if (error) {
    expect(apply).toThrow(error);
    return;
  }
  const next = apply();
  expect(inspectTelegramAccount({ cfg: next, accountId: "default" }).tokenSource).toBe("env");
});
