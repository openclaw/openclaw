import {
  extractBalancedJsonPrefix,
  safeParseJson,
  safeParseJsonRecord,
} from "@openclaw/normalization-core";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { classifyOAuthRefreshFailureReason } from "../../agents/auth-profiles/oauth-refresh-failure.js";
import { readGatewayLogTailLines } from "../../daemon/diagnostics.js";
import { hasErrnoCode } from "../../infra/errno.js";

export async function readFileTailLines(filePath: string, maxLines: number): Promise<string[]> {
  const lines = await readGatewayLogTailLines(filePath).catch((error: unknown) => {
    if (hasErrnoCode(error, "ENOENT")) {
      return [];
    }
    return ["Log unavailable; check this file's path and permissions, then retry."];
  });
  const out = lines.slice(Math.max(0, lines.length - maxLines));
  return out.map((line) => line.trimEnd()).filter((line) => line.trim().length > 0);
}

function shorten(message: string, maxLen: number): string {
  const cleaned = message.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) {
    return cleaned;
  }
  return `${truncateUtf16Safe(cleaned, Math.max(0, maxLen - 1))}…`;
}

function consumeJsonBlock(
  lines: string[],
  startIndex: number,
): { json: string; endIndex: number } | null {
  const startLine = lines[startIndex] ?? "";
  const braceAt = startLine.indexOf("{");
  if (braceAt < 0) {
    return null;
  }

  const raw = [startLine.slice(braceAt), ...lines.slice(startIndex + 1)].join("\n");
  const fragment = extractBalancedJsonPrefix(raw);
  if (!fragment) {
    return { json: raw, endIndex: lines.length - 1 };
  }
  const consumedLineOffset = fragment.json.split("\n").length - 1;
  return { json: fragment.json, endIndex: startIndex + consumedLineOffset };
}

export function summarizeLogTail(rawLines: string[], opts?: { maxLines?: number }): string[] {
  const maxLines = Math.max(6, opts?.maxLines ?? 26);

  const out: string[] = [];
  const groups = new Map<string, { count: number; index: number; base: string }>();

  const addGroup = (key: string, base: string) => {
    const existing = groups.get(key);
    if (existing) {
      existing.count += 1;
      return;
    }
    groups.set(key, { count: 1, index: out.length, base });
    out.push(base);
  };

  const lines = rawLines.map((line) => line.trimEnd()).filter(Boolean);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmedStart = line.trimStart();
    if (
      trimmedStart.startsWith('"') ||
      trimmedStart.startsWith("}") ||
      (trimmedStart.startsWith("{") && !safeParseJsonRecord(trimmedStart))
    ) {
      continue;
    }

    const tokenRefresh = line.match(
      /^\[([^\]]+)\]\s+Token refresh failed:\s*(\d+)(?:\s+(\{.*))?\s*$/,
    );
    if (tokenRefresh) {
      const tag = tokenRefresh[1] ?? "unknown";
      const status = tokenRefresh[2] ?? "unknown";
      const block = consumeJsonBlock(lines, i);
      if (block) {
        i = block.endIndex;
        const parsed = (safeParseJson(block.json) ?? null) as {
          error?: { code?: string; message?: string };
        } | null;
        const code = normalizeOptionalString(parsed?.error?.code) ?? null;
        const msg = normalizeOptionalString(parsed?.error?.message) ?? null;
        const refreshReason = classifyOAuthRefreshFailureReason(msg ?? "");
        const msgShort = msg ? (refreshReason ? "re-auth required" : shorten(msg, 52)) : null;
        const base = `[${tag}] token refresh ${status}${code ? ` ${code}` : ""}${msgShort ? ` · ${msgShort}` : ""}`;
        addGroup(`token:${tag}:${status}:${code ?? ""}:${msgShort ?? ""}`, base);
        continue;
      }
    }

    const embedded = line.match(
      /^Embedded agent failed before reply:\s+OAuth token refresh failed for ([^:]+):/,
    );
    if (embedded) {
      const provider = normalizeOptionalString(embedded[1]) || "unknown";
      addGroup(`embedded:${provider}`, `Embedded agent: OAuth token refresh failed (${provider})`);
      continue;
    }

    if (
      line.startsWith("[gws]") &&
      line.includes("errorCode=UNAVAILABLE") &&
      line.includes("OAuth token refresh failed")
    ) {
      const normalized = line
        .replace(/\s+(?:runId|conn|id)=[^\s]+/g, "")
        .replace(/\s+error=Error:.*$/g, "")
        .trim();
      addGroup(`gws:${normalized}`, normalized);
      continue;
    }

    out.push(line);
  }

  for (const g of groups.values()) {
    if (g.count <= 1) {
      continue;
    }
    out[g.index] = `${g.base} ×${g.count}`;
  }

  const deduped = out.filter((line, index) => index === 0 || line !== out[index - 1]);

  if (deduped.length <= maxLines) {
    return deduped;
  }

  const head = Math.min(6, Math.floor(maxLines / 3));
  const tail = Math.max(1, maxLines - head - 1);
  return [
    ...deduped.slice(0, head),
    `… ${deduped.length - head - tail} lines omitted …`,
    ...deduped.slice(-tail),
  ];
}
