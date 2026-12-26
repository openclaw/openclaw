import { expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../runtime-api.js";

const auditLoaded = vi.hoisted(() => vi.fn());
const runtimeLoaded = vi.hoisted(() => vi.fn());
vi.mock("./channel.js", async (importOriginal) => {
  runtimeLoaded();
  return importOriginal();
});
vi.mock("./security-audit.js", async (importOriginal) => {
  auditLoaded();
  return importOriginal();
});

it("loads the audit module only for audit and never loads the channel runtime", async () => {
  const { telegramSetupPlugin } = await import("../setup-plugin-api.js");
  const cfg: OpenClawConfig = {
    commands: { text: false },
    channels: {
      telegram: {
        accounts: { ops: { botToken: "fixture", groupPolicy: "open", allowFrom: ["@fixture"] } },
      },
    },
  };
  const account = telegramSetupPlugin.config.resolveAccount(cfg, "ops");
  const context = { cfg, account, accountId: "ops" };
  const security = telegramSetupPlugin.security;
  if (!security?.collectWarnings || !security.collectAuditFindings) {
    throw new Error("Missing Telegram setup security adapters");
  }
  await security.collectWarnings(context);
  expect(runtimeLoaded).not.toHaveBeenCalled();
  expect(auditLoaded).not.toHaveBeenCalled();
  await security.collectAuditFindings({
    ...context,
    sourceConfig: cfg,
    orderedAccountIds: ["ops"],
    hasExplicitAccountPath: true,
  });
  expect(runtimeLoaded).not.toHaveBeenCalled();
  expect(auditLoaded).toHaveBeenCalledOnce();
});
