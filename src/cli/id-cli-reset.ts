import { setTimeout as sleep } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import {
  resetInProgress,
  type ResetImpact,
  type ResetReplies,
  type ResetStatus,
} from "../shared/openclaw-id-reset.js";
import { throwExpectedCliError } from "./expected-cli-error.js";
import { callGatewayFromCliWithTransport, type GatewayRpcOpts } from "./gateway-rpc.js";
import { PromptInputClosedError, promptText } from "./prompt.js";

type ResetOpts = GatewayRpcOpts & { yes?: boolean; cancel?: boolean; status?: boolean };

function describeImpact(impact: ResetImpact) {
  return [
    `Reset remote access for ${sanitizeTerminalText(impact.hostname ?? "unknown")}?`,
    "All OpenClaw ID devices, including yours, lose access. Memberships, recovery kits, invites, pending approvals, nodes and ID sessions become invalid.",
    "Scheduled work that relies on these permissions stops. The claw keeps its address, data and local access.",
    `Members: ${impact.members ?? "unknown"} · Owner devices: ${impact.ownerDevices ?? "unknown"} · Member devices: ${impact.memberDevices ?? "unknown"}`,
    `Nodes: ${impact.nodes ?? "unknown"} · Open invites: ${impact.openInvites ?? "unknown"} · Pending approvals: ${impact.pendingApprovals ?? "unknown"}`,
    `Scheduled work: ${impact.scheduledWork?.suspended ?? "unknown"} suspended, ${impact.scheduledWork?.retained ?? "unknown"} retained`,
  ].join("\n");
}

const messages = {
  idle: "No reset in progress.",
  waiting_keys: "Waiting for the owner to save the new recovery kit.",
  keys: "Preparing the reset for approval.",
  planned: "Waiting for the owner to approve the reset.",
  approved: "Reset approved.",
  committing: "Applying the reset…",
  publication_pending:
    "Reset complete locally, publication pending. Remote access stays closed until publication is confirmed.",
  published: "Reset complete. Set up a device again with your new recovery kit.",
  expired: "Reset expired.",
  cancelled: "Reset cancelled.",
  failed: "Reset failed.",
};

function describeStatus(status: ResetStatus) {
  const lines = [messages[status.state]];
  if (status.state === "waiting_keys" && status.approveUrl && status.code) {
    lines.push(
      "On another device, sign in with the owner’s OpenClaw ID. Open this address, enter the code, save the new recovery kit and approve the reset:",
      sanitizeTerminalText(status.approveUrl),
      `Code: ${sanitizeTerminalText(status.code)}`,
    );
  }
  if (status.unknownCommands) {
    const { count } = status.unknownCommands;
    lines.push(
      count === null
        ? "OpenClaw couldn't check for background commands that are still running. Restart the Gateway, then check them."
        : count === 1
          ? "1 background command is still running. OpenClaw can't tell who started it, so ending remote access didn't stop it."
          : `${count} background commands are still running. OpenClaw can't tell who started them, so ending remote access didn't stop them.`,
      "Check them: https://docs.openclaw.ai/cli/id#check-commands-that-are-still-running",
    );
  }
  if (status.error) {
    lines.push(sanitizeTerminalText(status.error));
  }
  return lines.join("\n");
}

export async function runReset(opts: ResetOpts) {
  if (opts.status && opts.cancel) {
    throwExpectedCliError("Use either --status or --cancel, not both.");
  }
  const signal = getAsyncWorkSignal();
  const request = async <A extends keyof ResetReplies>(action: A): Promise<ResetReplies[A]> => {
    const reply = await callGatewayFromCliWithTransport<ResetReplies[A]>(
      "openclawId.reset",
      opts,
      { action },
      { scopes: ["operator.admin"], progress: false, signal },
    );
    const field = action === "preview" ? "impact" : action === "cancel" ? "cancelled" : "state";
    const ok =
      isRecord(reply) &&
      (action === "start"
        ? true
        : action === "preview"
          ? isRecord(reply.impact)
          : action === "cancel"
            ? typeof reply.cancelled === "boolean"
            : typeof reply.state === "string" && reply.state.length > 0);
    if (!ok) {
      throwExpectedCliError(`Invalid openclawId.reset response: missing ${field}`);
    }
    return reply as ResetReplies[A];
  };
  const write = (data: unknown, text: string) =>
    process.stdout.write(`${opts.json ? JSON.stringify(data) : text}\n`);
  if (opts.cancel) {
    const result = await request("cancel");
    write(
      result,
      result.cancelled
        ? messages.cancelled
        : "Nothing cancelled. Check openclaw id reset --status.",
    );
    process.exitCode = result.cancelled ? 2 : 1;
    return;
  }
  let status = await request("status");
  if (!opts.status && !resetInProgress(status.state)) {
    if (opts.json && !opts.yes) {
      throwExpectedCliError("Starting a reset with --json requires --yes.");
    }
    const preview = await request("preview");
    write(preview, describeImpact(preview.impact));
    const host = preview.impact.hostname;
    if (!opts.yes) {
      if (!host) {
        throwExpectedCliError("The hostname is unknown. Check this claw before using --yes.");
      }
      let answer: string;
      try {
        answer = await promptText(`Type ${sanitizeTerminalText(host)} to continue: `);
      } catch (error) {
        if (!(error instanceof PromptInputClosedError)) {
          throw error;
        }
        throwExpectedCliError(
          "Resetting this claw asks you to type its address, but stdin closed before an answer was received. Re-run in an interactive terminal, or add `--yes` to your original command after reviewing the impact above.",
        );
      }
      if (answer.trim() !== host) {
        write({ state: "cancelled" }, "Hostname did not match. No reset started.");
        process.exitCode = 2;
        return;
      }
    }
    status = { state: "waiting_keys", ...(await request("start")) };
  }
  write(status, describeStatus(status));
  while (!opts.status && resetInProgress(status.state)) {
    await sleep(3_000, undefined, { signal });
    const next = await request("status");
    if (next.state === "idle") {
      throwExpectedCliError(
        "The reset outcome is unknown. Check openclaw id reset --status before retrying.",
      );
    }
    if (
      next.state !== status.state ||
      next.error !== status.error ||
      (next.code && next.code !== status.code) ||
      (next.approveUrl && next.approveUrl !== status.approveUrl)
    ) {
      write(next, describeStatus(next));
    }
    status = next;
  }
  process.exitCode =
    status.state === "failed"
      ? 1
      : status.state === "expired" || status.state === "cancelled"
        ? 2
        : 0;
}
