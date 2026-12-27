import type { ClawdbotConfig } from "../runtime-api.js";
import { resolveFeishuRuntimeAccount } from "./accounts.js";
import { createFeishuClient } from "./client.js";

export function createConfiguredFeishuClient(params: {
  cfg: ClawdbotConfig;
  accountId?: string;
  timeoutMs?: number;
}): ReturnType<typeof createFeishuClient> {
  const account = resolveFeishuRuntimeAccount(params);
  if (!account.configured) {
    throw new Error(`Feishu account "${account.accountId}" not configured`);
  }
  return params.timeoutMs === undefined
    ? createFeishuClient(account)
    : createFeishuClient(account, params.timeoutMs);
}
