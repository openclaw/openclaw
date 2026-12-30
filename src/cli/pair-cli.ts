import { redactSensitiveUrlLikeString } from "@openclaw/net-policy/redact-sensitive-url";
import { asSafeIntegerInRange, hasNonEmptyString, isRecord } from "@openclaw/normalization-core";
import type { Command } from "commander";
import type {
  DevicePairCodeParams,
  DevicePairCodeResult,
} from "../../packages/gateway-protocol/src/index.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { ADMIN_SCOPE } from "../gateway/method-scopes.js";
import { defaultRuntime } from "../runtime.js";
import {
  formatBrowserPairCode,
  formatBrowserPairDeviceId,
  normalizeBrowserPairCode,
  splitBrowserPairCodeProfile,
} from "../shared/browser-pair.js";
import { formatRecoveryCommand } from "./command-format.js";
import { throwExpectedCliError } from "./expected-cli-error.js";
import { addGatewayClientOptions, callGatewayFromCliWithTransport } from "./gateway-rpc.js";
import type { GatewayRpcOpts } from "./gateway-rpc.types.js";
import { formatDocsHelp } from "./help-format.js";
import { normalizeProfileName } from "./profile-utils.js";
import { promptYesNo } from "./prompt.js";
import { quoteCliArg } from "./quote-cli-arg.js";

type PairOpts = GatewayRpcOpts & { yes?: boolean; json?: boolean };

const PAIR_DEFAULT_TIMEOUT_MS = 10_000;

async function callPairCode(opts: PairOpts, params: DevicePairCodeParams) {
  try {
    return await callGatewayFromCliWithTransport<DevicePairCodeResult>(
      "device.pair.code",
      opts,
      params,
      {
        label: "Pair device.pair.code",
        defaultTimeoutMs: PAIR_DEFAULT_TIMEOUT_MS,
        scopes: [ADMIN_SCOPE],
        sharedStateMode: "read-only",
      },
    );
  } catch (error) {
    return throwExpectedCliError(error instanceof Error ? error.message : String(error));
  }
}

function formatMinutesAgo(atMs: number): string {
  const minutes = Math.max(0, Math.round((Date.now() - atMs) / 60_000));
  if (minutes === 0) {
    return "just now";
  }
  return minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`;
}

function logRequest(request: DevicePairCodeResult): void {
  const rows: [string, string | undefined][] = [
    ["Gateway profile", normalizeProfileName(process.env.OPENCLAW_PROFILE) ?? "default"],
    ["Code", formatBrowserPairCode(request.code)],
    ["Browser (reported)", request.userAgent],
    ["Address", request.remoteIp],
    ["Page (reported)", request.origin],
    ["Browser ID", formatBrowserPairDeviceId(request.deviceId)],
    ["Requested", formatMinutesAgo(request.createdAtMs)],
  ];
  defaultRuntime.log("A browser is asking to pair with administrator access to this Gateway.");
  defaultRuntime.log("");
  for (const [label, value] of rows) {
    if (value) {
      defaultRuntime.log(terminalText`  ${label.padEnd(18)} ${value}`);
    }
  }
  defaultRuntime.log("");
  defaultRuntime.log("Approve only if you opened this page yourself and it shows this code.");
  defaultRuntime.log(
    "If someone sent you this code or command, answer no: approving gives their browser administrator control of this Gateway.",
  );
}

async function decisionRecovery({ url: endpoint, port, token, password }: PairOpts) {
  let url = endpoint?.trim();
  const localPortOverride = Number(port);
  if (localPortOverride) {
    url = await import("../gateway/call.js")
      .then((gateway) => gateway.buildGatewayConnectionDetails({ localPortOverride }).url)
      .catch(() => `ws://127.0.0.1:${localPortOverride}`);
  }
  const target = url ? ` --url ${quoteCliArg(redactSensitiveUrlLikeString(url))}` : "";
  const check = `Check \`${formatRecoveryCommand("openclaw devices list" + target)}\``;
  const flags = [token?.trim() && "`--token`", password?.trim() && "`--password`"].filter(Boolean);
  const hint = url ? " (pass `--token` or `--password` if required)" : "";
  return flags.length ? `${check} with the same ${flags.join(" and ")}.` : `${check}${hint}.`;
}

export async function runPairCommand(rawCode: string, opts: PairOpts): Promise<void> {
  const code = normalizeBrowserPairCode(splitBrowserPairCodeProfile(rawCode).code);
  if (!code) {
    throwExpectedCliError(
      "That is not a pairing code. Copy the code shown in the browser, for example work:ABCD-EFGH or ABCD-EFGH.",
    );
  }
  const request = await callPairCode(opts, { code });
  const optionalText = (value: unknown) => value === undefined || typeof value === "string";
  if (
    !isRecord(request) ||
    request.status !== "pending" ||
    request.code !== code ||
    ![request.deviceId, request.requestId].every(hasNonEmptyString) ||
    asSafeIntegerInRange(request.createdAtMs, { min: 0 }) === undefined ||
    ![request.remoteIp, request.userAgent, request.origin].every(optionalText)
  ) {
    throwExpectedCliError(
      "Couldn’t read the pairing request. Cancel it in the browser, then get a new code.",
    );
  }
  if (!opts.json) {
    logRequest(request);
  }
  if (!opts.yes && (opts.json || !process.stdin.isTTY)) {
    throwExpectedCliError(
      "Nothing was approved because this run cannot answer a prompt. Use `ssh -t`, or rerun with --yes after checking the request details.",
    );
  }
  const { requestId } = request;
  const matchesDecisionReply = (reply: unknown, status: "approved" | "rejected") =>
    isRecord(reply) &&
    reply.status === status &&
    (["requestId", "deviceId", "code"] as const).every((key) => reply[key] === request[key]);
  if (!opts.yes && !(await promptYesNo("Approve this browser?", false))) {
    const rejected = await callPairCode(opts, { code, requestId, decision: "reject" });
    if (!matchesDecisionReply(rejected, "rejected")) {
      throwExpectedCliError(`Couldn’t confirm the decline. ${await decisionRecovery(opts)}`);
    }
    defaultRuntime.log("Declined. The browser was told it was not approved.");
    return;
  }
  const approved = await callPairCode(opts, { code, requestId, decision: "approve" });
  if (!matchesDecisionReply(approved, "approved")) {
    throwExpectedCliError(`Couldn’t confirm approval. ${await decisionRecovery(opts)}`);
  }
  if (opts.json) {
    defaultRuntime.writeJson({ approved: true, deviceId: approved.deviceId });
    return;
  }
  defaultRuntime.log("Approved. The waiting browser connects by itself.");
  defaultRuntime.log(
    `It is listed in \`openclaw devices list\`; remove it with \`openclaw devices remove ${approved.deviceId}\` to end its access.`,
  );
}

export function registerPairCli(program: Command) {
  const pair = program
    .command("pair")
    .description("Approve a browser showing a pairing code")
    .argument("<code>", "Code shown in the browser, for example work:ABCD-EFGH or ABCD-EFGH")
    .option("--yes", "Approve without asking; details are still printed", false)
    .option("--json", "Output JSON (requires --yes)", false)
    .addHelpText("after", () => formatDocsHelp("/cli/pair"))
    .action(async (code: string, opts: PairOpts) => {
      await runPairCommand(code, opts);
    });
  addGatewayClientOptions(pair, { timeoutMs: PAIR_DEFAULT_TIMEOUT_MS });
}
