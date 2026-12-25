import { formatCliCommand } from "../cli/command-format.js";
import type { PairingChannel } from "./pairing-store.types.js";

export function buildPairingReply(params: {
  channel: PairingChannel;
  idLine: string;
  code: string;
}): string {
  const { channel, idLine, code } = params;
  const approveCommand = formatCliCommand(`openclaw pairing approve ${channel} ${code}`);
  return [
    "OpenClaw: You need approval to continue.",
    "Share this pairing code privately with the bot owner.",
    "",
    idLine,
    "Pairing code:",
    "```",
    code,
    "```",
    "",
    "For the bot owner: Review the request in Settings → Channels → DM access requests, or approve DM access with:",
    "```",
    approveCommand,
    "```",
  ].join("\n");
}
