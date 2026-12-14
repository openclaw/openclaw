import { expect, it } from "vitest";
import { resolveIMessageAccount } from "./accounts.js";
import { imessageSetupContract } from "./setup-core.js";

it.each([
  { key: "default", settings: {} },
  { key: "Default", settings: { enabled: false } },
])("updates the active iMessage paths in accounts.$key", ({ key, settings }) => {
  const account = { cliPath: "/old/imsg", dbPath: "/old/chat.db", ...settings };
  const work = { cliPath: "/work/imsg" };
  const input = { cliPath: "/new/imsg", dbPath: "/new/chat.db" };
  const cfg = imessageSetupContract.applyAccountConfig({
    cfg: { channels: { imessage: { accounts: { [key]: account, work } } } },
    accountId: "default",
    input,
  });
  expect(resolveIMessageAccount({ cfg, accountId: "default" }).config).toMatchObject(input);
  expect(cfg.channels?.imessage?.accounts).toEqual({ [key]: { ...account, ...input }, work });
  expect(resolveIMessageAccount({ cfg, accountId: "work" }).config.dbPath).toBeUndefined();
});
