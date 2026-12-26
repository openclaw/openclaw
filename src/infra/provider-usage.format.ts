import { clampPercent } from "./provider-usage.shared.js";
import type {
  ProviderUsageBilling,
  ProviderUsageSnapshot,
  UsageSummary,
} from "./provider-usage.types.js";

function formatResetRemaining(targetMs?: number, nowMs = Date.now()): string | null {
  if (!targetMs) {
    return null;
  }
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) {
    return "now";
  }

  const diffMins = Math.floor(diffMs / 60000);
  if (diffMins < 60) {
    return `${diffMins}m`;
  }

  const hours = Math.floor(diffMins / 60);
  const mins = diffMins % 60;
  if (hours < 24) {
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }

  const days = Math.floor(hours / 24);
  if (days < 7) {
    return `${days}d ${hours % 24}h`;
  }

  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
  }).format(new Date(targetMs));
}

function formatBillingAmount(amount: number, unit: string): string {
  const normalizedUnit = unit.trim().toUpperCase();
  if (normalizedUnit === "USD") {
    return amount < 0 ? `-$${Math.abs(amount).toFixed(2)}` : `$${amount.toFixed(2)}`;
  }
  if (normalizedUnit === "CNY" || normalizedUnit === "RMB") {
    return amount < 0 ? `-¥${Math.abs(amount).toFixed(2)}` : `¥${amount.toFixed(2)}`;
  }
  return `${amount.toFixed(2)} ${unit}`;
}

function formatBillingEntry(entry: ProviderUsageBilling): string {
  const label =
    entry.label ??
    (entry.type === "balance" ? "Balance" : entry.type === "spend" ? "Usage" : "Budget");
  if (entry.type === "budget") {
    return `${label}: ${formatBillingAmount(entry.used, entry.unit)} / ${formatBillingAmount(entry.limit, entry.unit)}`;
  }
  return `${label}: ${formatBillingAmount(entry.amount, entry.unit)}`;
}

export function formatUsageWindowSummary(snapshot: ProviderUsageSnapshot): string | null {
  if (snapshot.error) {
    return null;
  }
  const availableCount = snapshot.resetCredits?.availableCount ?? 0;
  const resetSummary =
    availableCount > 0
      ? `${availableCount} banked reset${availableCount === 1 ? "" : "s"}`
      : undefined;
  if (snapshot.windows.length === 0) {
    const billing = snapshot.billing?.[0];
    const summary = snapshot.summary?.trim() || (billing ? formatBillingEntry(billing) : null);
    return resetSummary
      ? summary
        ? `${summary} · ${resetSummary}`
        : `${resetSummary} available`
      : summary;
  }
  const windows = snapshot.windows.slice(0, 2);
  const parts = windows.map((window) => {
    const remaining = clampPercent(100 - window.usedPercent);
    const reset = formatResetRemaining(window.resetAt);
    const resetSuffix = reset ? ` ⏱${reset}` : "";
    return `${window.label} ${remaining.toFixed(0)}% left${resetSuffix}`;
  });
  if (resetSummary) {
    parts.push(resetSummary);
  }
  return parts.join(" · ");
}

export function formatUsageReportLines(summary: UsageSummary): string[] {
  if (summary.providers.length === 0) {
    return ["Usage: no provider usage available."];
  }

  const lines: string[] = ["Usage:"];
  const nowMs = Date.now();
  for (const entry of summary.providers) {
    const planSuffix = entry.plan ? ` (${entry.plan})` : "";
    if (entry.error) {
      lines.push(`  ${entry.displayName}${planSuffix}: ${entry.error}`);
      continue;
    }
    const resetCredits = entry.resetCredits;
    const hasResetCredits = resetCredits !== undefined && resetCredits.availableCount > 0;
    if (entry.windows.length === 0 && !entry.billing?.length && !hasResetCredits) {
      lines.push(`  ${entry.displayName}${planSuffix}: ${entry.summary?.trim() || "no data"}`);
      continue;
    }
    lines.push(`  ${entry.displayName}${planSuffix}`);
    if (entry.summary?.trim()) {
      lines.push(`    ${entry.summary.trim()}`);
    }
    for (const window of entry.windows) {
      const remaining = clampPercent(100 - window.usedPercent);
      const reset = formatResetRemaining(window.resetAt, nowMs);
      const resetSuffix = reset ? ` · resets ${reset}` : "";
      lines.push(`    ${window.label}: ${remaining.toFixed(0)}% left${resetSuffix}`);
    }
    for (const billing of entry.billing ?? []) {
      lines.push(`    ${formatBillingEntry(billing)}`);
    }
    if (hasResetCredits) {
      const { availableCount, earliestExpiresAt, expiryComplete } = resetCredits;
      let line = `    Banked resets: ${availableCount} available`;
      if (earliestExpiresAt !== undefined && earliestExpiresAt > nowMs) {
        const label =
          expiryComplete === false
            ? "earliest known expires"
            : availableCount === 1
              ? "expires"
              : "earliest expires";
        line += ` · ${label} ${formatResetRemaining(earliestExpiresAt, nowMs)}`;
      }
      lines.push(line);
    }
  }
  return lines;
}
