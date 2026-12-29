import { stripVTControlCharacters } from "node:util";
import { parseFiniteNumber } from "openclaw/plugin-sdk/number-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/security-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { BrowserActionError, BrowserError } from "./errors.js";
import { parseRoleRef } from "./pw-role-snapshot.js";

let nextUploadArmId = 0;
let nextDownloadArmId = 0;

const LOCATOR_STATE_DIAGNOSTICS: Partial<Record<string, string>> = {
  editable: "is not editable (for example, read-only). Use an editable control.",
  enabled: "is not enabled. Complete any prerequisites that enable the control.",
  stable: "is not stable. Wait for movement or animation to finish before interacting.",
};

export function bumpUploadArmId(): number {
  nextUploadArmId += 1;
  return nextUploadArmId;
}

export function bumpDownloadArmId(): number {
  nextDownloadArmId += 1;
  return nextDownloadArmId;
}

export function requireRef(value: unknown): string {
  const raw = normalizeOptionalString(value) ?? "";
  const roleRef = raw ? parseRoleRef(raw) : null;
  const ref = roleRef ?? (raw.startsWith("@") ? raw.slice(1) : raw);
  if (!ref) {
    throw new Error("ref is required");
  }
  return ref;
}

export function normalizeTimeoutMs(timeoutMs: number | undefined, fallback: number): number {
  const parsed = parseFiniteNumber(timeoutMs);
  return Math.max(
    resolveTimeoutMs("plugin.browser.interaction.min", Math.min(500, fallback)),
    Math.min(
      resolveTimeoutMs("plugin.browser.wait.max", Math.max(120_000, fallback)),
      Math.floor(parsed ?? fallback),
    ),
  );
}

export function toAIFriendlyError(error: unknown, selector: string): Error {
  if (error instanceof BrowserError) {
    return error;
  }
  const message = stripVTControlCharacters(formatErrorMessage(error));
  const headline = (message.split("\n", 1)[0] ?? message).replace(
    /^(?:Error:\s*)?(?:(?:locator\.)?\w+:\s*)?(?:Error:\s*)?/,
    "",
  );
  const locatorTimeout = /^Timeout \d+ms exceeded\./.test(headline);
  const label = truncateUtf16Safe(selector, 200);
  const failure = (detail: string) => new BrowserActionError(detail, 500, { cause: error });

  if (headline.startsWith("strict mode violation")) {
    const countMatch = headline.match(/resolved to (\d+) elements/);
    const count = countMatch ? countMatch[1] : "multiple";
    return failure(
      `Selector "${label}" matched ${count} elements. ` +
        `Run a new snapshot to get updated refs, or use a different ref.`,
    );
  }

  const fillFailures: Array<[RegExp, string]> = [
    [
      /^Element is not an <input>/i,
      "is not editable: this control does not support text input. Use an editable input, textarea, or contenteditable element.",
    ],
    [
      /^Cannot type text into input\[type=number\]/i,
      "requires a numeric value. Use a valid number instead of text.",
    ],
    [
      /^Input of type "[^"]+" cannot be filled/i,
      "has an input type that cannot be filled. Use the interaction appropriate for this control.",
    ],
    [/^Malformed value/i, "rejected the value format. Use a value supported by this input type."],
  ];
  for (const [pattern, detail] of fillFailures) {
    if (pattern.test(headline)) {
      return failure(`Element "${label}" ${detail}`);
    }
  }

  for (const line of locatorTimeout ? message.split("\n").toReversed() : [headline]) {
    const diagnostic = line.trim().replace(/^(?:-\s*|\d+\s*×\s*)/, "");
    const state = diagnostic
      .match(/^element is not (editable|enabled|visible|stable)$/i)?.[1]
      ?.toLowerCase();
    const stateDiagnostic = state ? LOCATOR_STATE_DIAGNOSTICS[state] : undefined;
    if (stateDiagnostic) {
      return failure(`Element "${label}" ${stateDiagnostic}`);
    }
    if (
      state === "visible" ||
      /^<.*>.*intercepts pointer events$/.test(diagnostic) ||
      /^Element is not (?:receiving|receive) pointer events/i.test(diagnostic)
    ) {
      return failure(
        `Element "${label}" is not interactable (${state === "visible" ? "not visible" : "covered; another element intercepts pointer events"}). ` +
          `Try scrolling it into view, closing overlays, or re-snapshotting.`,
      );
    }
  }

  if (
    locatorTimeout &&
    !message.includes("locator resolved to") &&
    (message.includes("to be visible") ||
      message.includes("waiting for locator(") ||
      message.includes("waiting for getByRole("))
  ) {
    return failure(
      `Element "${label}" not found or not visible. ` +
        `Run a new snapshot to see current page elements.`,
    );
  }

  return error instanceof Error ? error : new Error(message);
}
