import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { makeProxyFetch } from "openclaw/plugin-sdk/fetch-runtime";
import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { fetchWithTimeout } from "openclaw/plugin-sdk/text-utility-runtime";
import type {
  AuditTelegramGroupMembershipParams,
  TelegramGroupMembershipAudit,
  TelegramGroupMembershipAuditEntry,
} from "./audit.types.js";
import { resolveTelegramApiBase, resolveTelegramTransport } from "./fetch.js";
import { readTelegramDiagnosticJson } from "./probe.js";

type TelegramGroupMembershipAuditData = Omit<TelegramGroupMembershipAudit, "elapsedMs">;

export async function auditTelegramGroupMembershipImpl(
  params: AuditTelegramGroupMembershipParams,
): Promise<TelegramGroupMembershipAuditData> {
  const proxyFetch = params.proxyUrl ? makeProxyFetch(params.proxyUrl) : undefined;
  const transport = resolveTelegramTransport(proxyFetch, {
    network: params.network,
    cfg: params.cfg,
  });
  try {
    const apiBase = resolveTelegramApiBase(params.apiRoot);
    const base = `${apiBase}/bot${params.token}`;
    const groups: TelegramGroupMembershipAuditEntry[] = [];
    const timeoutMs = resolveTimerTimeoutMs(params.timeoutMs, 1);
    const deadlineMs = performance.now() + timeoutMs;

    for (const chatId of params.groupIds) {
      const entry: TelegramGroupMembershipAuditEntry = {
        chatId,
        ok: false,
        status: null,
        error: null,
        matchKey: chatId,
        matchSource: "id",
      };
      groups.push(entry);
      const requestTimeoutMs = Math.max(0, deadlineMs - performance.now());
      if (requestTimeoutMs === 0) {
        entry.error = `Telegram membership audit timed out after ${timeoutMs}ms`;
        continue;
      }
      try {
        const url = `${base}/getChatMember?chat_id=${encodeURIComponent(chatId)}&user_id=${encodeURIComponent(String(params.botId))}`;
        const res = await fetchWithTimeout(url, {}, requestTimeoutMs, transport.fetch);
        const json = await readTelegramDiagnosticJson(res, deadlineMs, {
          label: "Telegram membership audit",
        });
        if (!res.ok || !isRecord(json) || !json.ok) {
          entry.error =
            isRecord(json) && !json.ok && typeof json.description === "string"
              ? json.description
              : `getChatMember failed (${res.status})`;
          continue;
        }
        const status =
          isRecord(json.result) && typeof json.result.status === "string"
            ? json.result.status
            : null;
        const ok = status === "creator" || status === "administrator" || status === "member";
        Object.assign(entry, { ok, status, error: ok ? null : "bot not in group" });
      } catch (err) {
        entry.error = formatErrorMessage(err);
      }
    }

    return {
      ok: groups.every((g) => g.ok),
      checkedGroups: groups.length,
      unresolvedGroups: 0,
      hasWildcardUnmentionedGroups: false,
      groups,
    };
  } finally {
    await transport.close();
  }
}
