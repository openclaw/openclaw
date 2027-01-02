import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isClawId } from "../../packages/openclaw-id-protocol/src/index.js";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import type { UnlinkResult } from "../gateway/openclaw-id/service-unlink.js";
import type { UnlinkPreview } from "../gateway/openclaw-id/unlink-operations.js";
import { throwExpectedCliError } from "./expected-cli-error.js";
import { callGatewayFromCli, type GatewayRpcOpts } from "./gateway-rpc.js";
import { PromptInputClosedError, promptYesNo } from "./prompt.js";

type UnlinkOpts = GatewayRpcOpts & { json?: boolean; yes?: boolean };

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

function clawNameOf(hostname: string): string {
  return (hostname.split(".")[0] ?? hostname).replace(/-[0-9a-hjkmnp-tv-z]{5}$/, "");
}

function describeUnlinkWarning(preview: UnlinkPreview): string {
  const host = sanitizeTerminalText(preview.hostname);
  const parts = [
    preview.ownerDevices ? plural(preview.ownerDevices, "owner device", "owner devices") : "",
    preview.memberDevices ? plural(preview.memberDevices, "member device", "member devices") : "",
    preview.nodes ? plural(preview.nodes, "node", "nodes") : "",
  ].filter(Boolean);
  return [
    `Unlink ${host} from OpenClaw ID?`,
    `  - ${plural(preview.people, "person", "people")} and ${plural(preview.devices, "device", "devices")} lose access now${parts.length ? ` (${parts.join(", ")})` : ""}. Members are removed; linking again starts with no one.`,
    `  - https://${host} stops working at once.`,
    `  - The name "${sanitizeTerminalText(clawNameOf(preview.hostname))}" can never be used again, by any account.`,
    "  - Conversations and everything else on this computer stay. You can link it again later as a new claw.",
  ].join("\n");
}

function describeUnlinkResult(result: UnlinkResult): string {
  const host = sanitizeTerminalText(result.hostname);
  const lines = [`Unlinked ${host}.`];
  if (result.discovery === "confirmed") {
    lines.push("OpenClaw ID retired the address. Its name can't be used again.");
  } else if (result.discovery === "local_only") {
    lines.push(
      "OpenClaw ID never registered this claw, so it had no address to retire. It is unlinked on this computer.",
    );
  } else if (result.discovery === "pending") {
    lines.push(
      "OpenClaw ID couldn't be reached. This computer sends the unlink as soon as it can; until then the address may still be listed (openclaw id status).",
    );
  } else if (result.discovery === "refused") {
    lines.push(
      `OpenClaw ID refused the unlink (${sanitizeTerminalText(result.discoveryCode ?? "unknown")}), so the address may still be listed. This computer no longer accepts anyone through it.`,
    );
  }
  if (result.followUpError !== undefined) {
    lines.push(
      `A step after unlinking failed: ${sanitizeTerminalText(result.followUpError)}`,
      "The claw stays unlinked. Restart the Gateway to finish closing remote sessions.",
    );
  }
  return lines.join("\n");
}

export function describePendingUnlinks(
  pending: ReadonlyArray<{ hostname: string; refused?: string }>,
): string[] {
  return pending.map(({ hostname, refused }) => {
    const host = sanitizeTerminalText(hostname);
    return refused
      ? `Unlink refused: ${host} is unlinked here, but OpenClaw ID refused to retire it (${sanitizeTerminalText(refused)}).`
      : `Unlink pending: ${host} is unlinked here; OpenClaw ID gets the unlink when it can be reached.`;
  });
}

const previewCountKeys = ["people", "devices", "ownerDevices", "memberDevices", "nodes"];
const discoveryOutcomes = new Set([
  "confirmed",
  "local_only",
  "pending",
  "refused",
  "unconfigured",
]);

function isAccountUnlinkUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    return false;
  }
  try {
    const url = new URL(value);
    return url.protocol === "https:" && (url.searchParams.get("unlink") ?? "").trim().length > 0;
  } catch {
    return false;
  }
}

function isUnlinkPreview(value: unknown): value is UnlinkPreview {
  if (!isRecord(value)) {
    return false;
  }
  return (
    isClawId(value.claw_id) &&
    typeof value.hostname === "string" &&
    previewCountKeys.every((key) => Number.isFinite(value[key]))
  );
}

function isUnlinkResult(value: unknown): value is UnlinkResult {
  if (!isRecord(value)) {
    return false;
  }
  return (
    value.ok === true &&
    value.unlinked === true &&
    typeof value.hostname === "string" &&
    typeof value.discovery === "string" &&
    discoveryOutcomes.has(value.discovery) &&
    (value.discoveryCode === undefined || typeof value.discoveryCode === "string") &&
    (value.followUpError === undefined || typeof value.followUpError === "string")
  );
}

export async function runUnlink(
  opts: UnlinkOpts,
  write: (json: unknown, text: string) => void,
): Promise<void> {
  if (opts.json && !opts.yes) {
    throwExpectedCliError("--json needs --yes: unlinking asks for confirmation otherwise.");
  }
  const authority = (params: Record<string, unknown>) =>
    callGatewayFromCli("openclawId.authority", opts, params, { scopes: ["operator.admin"] });
  const rawPreview: unknown = await authority({ action: "unlink_preview" });
  if (!isRecord(rawPreview)) {
    throwExpectedCliError("Invalid openclawId.authority unlink_preview response");
  }
  if ("accountUnlinkUrl" in rawPreview) {
    const accountUnlinkUrl = rawPreview.accountUnlinkUrl;
    if (!isAccountUnlinkUrl(accountUnlinkUrl)) {
      throwExpectedCliError(
        "Invalid openclawId.authority unlink_preview response: missing accountUnlinkUrl",
      );
    }
    write(
      { unlinked: false, accountUnlinkUrl },
      `Sign in to OpenClaw ID and confirm Unlink: ${sanitizeTerminalText(accountUnlinkUrl)}`,
    );
    return;
  }
  if (!isUnlinkPreview(rawPreview)) {
    throwExpectedCliError("Invalid openclawId.authority unlink_preview response");
  }
  const preview = rawPreview;
  if (!opts.json) {
    process.stdout.write(`${describeUnlinkWarning(preview)}\n`);
  }
  if (!opts.yes) {
    let confirmed: boolean;
    try {
      confirmed = await promptYesNo("Unlink this claw?");
    } catch (error) {
      if (!(error instanceof PromptInputClosedError)) {
        throw error;
      }
      throwExpectedCliError(
        "Unlinking this claw asks for confirmation, but stdin closed before an answer was received. Re-run in an interactive terminal, or add `--yes` to your original command after checking the details above.",
      );
    }
    if (!confirmed) {
      write({ unlinked: false }, "Not unlinked. Nothing changed.");
      return;
    }
  }
  const rawResult: unknown = await authority({ action: "unlink", clawId: preview.claw_id });
  if (!isUnlinkResult(rawResult)) {
    throwExpectedCliError(
      "Invalid openclawId.authority unlink response: unconfirmed outcome; check `openclaw id status` on the same Gateway (with your original connection options) before retrying",
    );
  }
  write(rawResult, describeUnlinkResult(rawResult));
  if (rawResult.followUpError !== undefined || rawResult.discovery === "refused") {
    process.exitCode = 2;
  }
}
