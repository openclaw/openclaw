import { setTimeout as sleep } from "node:timers/promises";
import { password } from "@clack/prompts";
import { readByteStreamWithLimit } from "@openclaw/media-core/read-byte-stream-with-limit";
import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import type { Command } from "commander";
import {
  isEd25519PublicKey,
  isIrohEndpointKey,
  signRebind,
  type Ed25519PublicKey,
  type IrohEndpointKey,
  type RebindPreparation,
  type RebindSignRefusal,
} from "../../packages/openclaw-id-protocol/src/index.js";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import type { RebindCommitResult } from "../gateway/openclaw-id/service-rebind.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { formatRecoveryCommand } from "./command-format.js";
import { throwExpectedCliError } from "./expected-cli-error.js";
import { callGatewayFromCli, type GatewayRpcOpts } from "./gateway-rpc.js";
import { describeRebind, displayKey } from "./id-cli-rebind.js";
import { runReset } from "./id-cli-reset.js";
import { describePendingUnlinks, runUnlink } from "./id-cli-unlink.js";
import { applyParentDefaultHelpAction } from "./program/parent-default-help.js";
import { promptYesNo } from "./prompt.js";

type IdCliOpts = GatewayRpcOpts & { json?: boolean };
type RebindOpts = IdCliOpts & {
  kitStdin?: boolean;
  yes?: boolean;
  cancel?: boolean;
  code?: string;
  bindingSeq?: string;
};

const DEFAULT_TIMEOUT_MS = 60_000;
const PUBLICATION_WAIT_MS = 30_000;
const KIT_MAX_BYTES = 1024;

function addIdGatewayOptions(command: Command) {
  return command
    .option("--url <url>", "Gateway WebSocket URL (must be this machine's Gateway)")
    .option("--token <token>", "Gateway token (if required)")
    .option("--timeout <ms>", "Timeout in ms", String(DEFAULT_TIMEOUT_MS))
    .option("--json", "Output JSON", false);
}

const authority = (opts: IdCliOpts, params: Record<string, unknown>) =>
  callGatewayFromCli("openclawId.authority", opts, params, { scopes: ["operator.admin"] });

type KeysStatus = {
  protocol?: { active: string | null; offered: string };
  upgrade?: { state: string; hostname: string; reason?: string } | null;
  setupProblem?: string;
  status?: {
    state?: string;
    key?: string;
    reason?: string;
    missing?: string[];
    tunnel?: { relayOnline?: boolean; relayError?: string | null };
  };
  link?: {
    linked?: boolean;
    hostname?: string;
    pendingUnlinks?: Array<{ hostname: string; refused?: string }>;
  };
};
type PeopleLink = {
  binding?: {
    bindingSeq: number;
    kSrv: IrohEndpointKey;
    kGw: Ed25519PublicKey;
    publishedBindingSeq: number;
  };
  publication?: {
    state?: string;
    code?: string;
    superseded?: {
      bindingSeq: number;
      publishedBindingSeq: number;
      kSrv: IrohEndpointKey;
      kGw: Ed25519PublicKey;
    };
  };
};

const INVALID_STATUS_REPLY =
  "Gateway openclawId.status reply did not include a valid status and link. Try again, or contact the Gateway administrator if the problem persists.";
const INVALID_PEOPLE_REPLY =
  "Gateway openclawId.people reply did not include a valid link. Try again, or contact the Gateway administrator if the problem persists.";

const isOptionalString = (value: unknown) => value === undefined || typeof value === "string";

const isBindingKeys = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value.bindingSeq === "number" &&
  typeof value.publishedBindingSeq === "number" &&
  isIrohEndpointKey(value.kSrv) &&
  isEd25519PublicKey(value.kGw);

function isPeopleLink(value: unknown): value is PeopleLink {
  if (!isRecord(value)) {
    return false;
  }
  if (value.binding !== undefined && !isBindingKeys(value.binding)) {
    return false;
  }
  return (
    value.publication === undefined ||
    (isRecord(value.publication) &&
      isOptionalString(value.publication.state) &&
      isOptionalString(value.publication.code) &&
      (value.publication.superseded === undefined || isBindingKeys(value.publication.superseded)))
  );
}

const isTunnelStatus = (value: unknown): boolean =>
  isRecord(value) &&
  (value.relayOnline === undefined || typeof value.relayOnline === "boolean") &&
  (value.relayError === undefined ||
    value.relayError === null ||
    typeof value.relayError === "string");

const isKeysStatus = (value: unknown): value is KeysStatus => {
  if (!isRecord(value) || !isRecord(value.status) || typeof value.status.state !== "string") {
    return false;
  }
  const { status, link, protocol, upgrade } = value;
  if (
    !isOptionalString(status.key) ||
    !isOptionalString(status.reason) ||
    (status.missing !== undefined && !isStringArray(status.missing)) ||
    (status.tunnel !== undefined && !isTunnelStatus(status.tunnel))
  ) {
    return false;
  }
  if (
    !isRecord(link) ||
    typeof link.linked !== "boolean" ||
    !isOptionalString(link.hostname) ||
    (link.pendingUnlinks !== undefined &&
      (!Array.isArray(link.pendingUnlinks) ||
        link.pendingUnlinks.some(
          (entry) =>
            !isRecord(entry) ||
            typeof entry.hostname !== "string" ||
            !isOptionalString(entry.refused),
        )))
  ) {
    return false;
  }
  if (
    protocol !== undefined &&
    (!isRecord(protocol) ||
      (protocol.active !== null && typeof protocol.active !== "string") ||
      typeof protocol.offered !== "string")
  ) {
    return false;
  }
  return (
    (upgrade === undefined ||
      upgrade === null ||
      (isRecord(upgrade) &&
        typeof upgrade.state === "string" &&
        typeof upgrade.hostname === "string" &&
        isOptionalString(upgrade.reason))) &&
    isOptionalString(value.setupProblem)
  );
};

async function readPeopleLink(
  opts: IdCliOpts,
  signal?: AbortSignal,
): Promise<PeopleLink | undefined> {
  const raw: unknown = await callGatewayFromCli(
    "openclawId.people",
    opts,
    {},
    { scopes: ["operator.admin"], signal },
  );
  if (!isRecord(raw) || !isPeopleLink(raw.link)) {
    throwExpectedCliError(INVALID_PEOPLE_REPLY);
  }
  return raw.link;
}

export function describeKeysState(status: KeysStatus["status"]): string {
  if (status?.state === "on" && status.tunnel?.relayOnline === false && status.tunnel.relayError) {
    return `Remote access: relay offline. ${sanitizeTerminalText(status.tunnel.relayError)}`;
  }
  if (status?.state === "standby" && status.reason === "stale") {
    return "Remote access is off: this copy of the claw is out of date. Another copy has made changes this one doesn't have, usually because this one was restored from an older backup. Stop this Gateway and keep using the current copy; running both makes chats, schedules and settings drift apart.";
  }
  if (status?.state === "standby" && status.reason === "unreachable") {
    return "Remote access is paused: this Gateway can't reach OpenClaw ID to confirm it is the only running copy of this claw. It retries automatically. Check this computer's internet connection.";
  }
  if (status?.state === "standby" && status.reason === "checking") {
    return "Remote access: starting (confirming this is the running copy of this claw)";
  }
  if (status?.state === "standby") {
    return "Remote access is off: another copy of this claw is running on another computer and is serving it. Two copies drift apart and can run scheduled work twice. Stop the copy you don't want. If you moved this claw here, stop the Gateway on the old computer. This copy takes over automatically. If the old Gateway stopped without releasing its registration, you may need to wait up to 5 minutes.";
  }
  if (status?.state === "failed" && status.reason) {
    return `Remote access is off: ${sanitizeTerminalText(status.reason)}`;
  }
  if (status?.state === "unconfigured" && status.missing?.length) {
    const keys = status.missing.map((key) => `gateway.openclawId.${sanitizeTerminalText(key)}`);
    return `Remote access isn't configured. Set ${keys.join(", ")}, then restart the Gateway.`;
  }
  if (status?.state !== "keys_refused") {
    return `Remote access: ${status?.state ?? "unknown"}`;
  }
  return status.reason === "key_mismatch"
    ? "Remote access is off: the connection key on this computer isn't the one your devices trust. Restore the original key file, or move the claw to new keys with your recovery kit: openclaw id rebind"
    : "Remote access is off: this claw's connection keys are missing from this computer, so your devices can't reach it. Move it to new keys with your recovery kit: openclaw id rebind";
}

function parseBindingSeq(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const seq = Number(value);
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throwExpectedCliError("--binding-seq must be a positive whole number.");
  }
  return seq;
}

async function readLinkCode(opts: RebindOpts): Promise<string> {
  if (opts.code?.trim()) {
    return opts.code.trim();
  }
  if (opts.kitStdin) {
    throwExpectedCliError("--kit-stdin needs --code <link-code> from your OpenClaw ID account.");
  }
  const code = await password({
    message: "Link code from your OpenClaw ID account (Add a claw page, claws.<domain>/link)",
    mask: "",
  });
  if (typeof code === "symbol" || !code.trim()) {
    throw new Error("Cancelled.");
  }
  return code.trim();
}

export function describeSignRefusal(refusal: RebindSignRefusal, hostname: string): string {
  switch (refusal.code) {
    case "wrong_kit":
      return `This recovery kit is for another claw (${refusal.kitRoot}). Use the kit made for ${sanitizeTerminalText(hostname)}.`;
    case "published_unverifiable":
      return `${refusal.detail}. Nothing was signed. If you trust this computer's copy, pass --binding-seq with a number above every binding you know of.`;
    case "published_unavailable":
      return `Couldn't read the binding Discovery publishes (${sanitizeTerminalText(refusal.detail)}). Try again, or pass --binding-seq ${refusal.atLeast} or higher.`;
    case "binding_seq_too_low":
      return `--binding-seq must be at least ${refusal.atLeast}.`;
    default:
      return refusal satisfies never;
  }
}

async function readKit(fromStdin: boolean): Promise<string> {
  if (fromStdin) {
    const bytes = await readByteStreamWithLimit(process.stdin, { maxBytes: KIT_MAX_BYTES });
    return Buffer.from(bytes).toString("utf8");
  }
  const kit = await password({ message: "Recovery kit (OCK1-…)", mask: "" });
  if (typeof kit === "symbol") {
    throw new Error("Cancelled.");
  }
  return kit;
}

function write(opts: IdCliOpts, json: unknown, text: string) {
  process.stdout.write(opts.json ? `${JSON.stringify(json, null, 2)}\n` : `${text}\n`);
}

function describeSetupState({ status, link, protocol }: KeysStatus): string | undefined {
  if (link?.linked !== false || status?.state !== "standby" || status.reason !== "checking") {
    return undefined;
  }
  return protocol?.active
    ? "Remote access setup isn't finished. Open the Control UI and sign in with the OpenClaw ID that started it."
    : "Remote access isn't set up. To set it up, open the Control UI and choose Set up remote access.";
}

async function runStatus(opts: IdCliOpts, signal?: AbortSignal) {
  const raw: unknown = await callGatewayFromCli(
    "openclawId.status",
    opts,
    {},
    { scopes: ["operator.read"], signal },
  );
  if (!isKeysStatus(raw)) {
    throwExpectedCliError(INVALID_STATUS_REPLY);
  }
  const status = raw;
  const link = status.link?.linked ? await readPeopleLink(opts, signal) : undefined;
  const lines = [
    status.setupProblem
      ? `Remote access can't be set up yet: ${sanitizeTerminalText(status.setupProblem)}`
      : (describeSetupState(status) ?? describeKeysState(status.status)),
  ];
  if (status.link?.hostname) {
    lines.push(`Claw: ${sanitizeTerminalText(status.link.hostname)}`);
  }
  if (status.protocol) {
    lines.push(
      `Protocol: ${sanitizeTerminalText(status.protocol.active ?? "none")} active, ${sanitizeTerminalText(status.protocol.offered)} offered`,
    );
  }
  if (status.upgrade) {
    const { state, hostname, reason } = status.upgrade;
    lines.push(
      `Remote access upgrade: ${sanitizeTerminalText(state)} (${sanitizeTerminalText(hostname)})`,
    );
    if (reason) {
      lines.push(sanitizeTerminalText(reason));
    }
    if (state === "available") {
      lines.push("Open the local Control UI to upgrade remote access at the same address.");
    }
  }
  lines.push(...describePendingUnlinks(status.link?.pendingUnlinks ?? []));
  if (link?.binding) {
    lines.push(
      `Binding: ${link.binding.bindingSeq} (Discovery has ${link.binding.publishedBindingSeq})`,
      `Endpoint key: ${await displayKey(link.binding.kSrv)}`,
      `Gateway key: ${await displayKey(link.binding.kGw)}`,
    );
  }
  const superseded = link?.publication?.superseded;
  if (link?.publication?.code === "binding_superseded" && superseded) {
    lines.push(
      `Publication: Discovery lists newer keys for this claw (binding ${superseded.publishedBindingSeq}; this computer has ${superseded.bindingSeq}) that this computer doesn't have.`,
      `  Published endpoint key: ${await displayKey(superseded.kSrv)}`,
      `  Published Gateway key: ${await displayKey(superseded.kGw)}`,
      "  If you restored this computer from a backup, run openclaw id rebind.",
      "  If you didn't, someone may have your recovery kit: run openclaw id rebind now. If that fails because your account is also compromised, relink this claw as a new claw from this computer.",
    );
  } else if (link?.publication?.code === "needs_link_code") {
    lines.push(
      "Publication: the new keys wait for a link code from your OpenClaw ID account: openclaw id publish --code <link-code>",
    );
  } else if (link?.publication?.state) {
    lines.push(
      `Publication: ${link.publication.state}${link.publication.code ? ` (${link.publication.code})` : ""}`,
    );
  }
  if (!signal?.aborted) {
    write(opts, { ...status, people: link ?? null }, lines.join("\n"));
  }
}

async function waitForPublication(opts: IdCliOpts, bindingSeq: number) {
  const deadline = Date.now() + PUBLICATION_WAIT_MS;
  while (Date.now() < deadline) {
    const link = await readPeopleLink(opts);
    if ((link?.binding?.publishedBindingSeq ?? 0) >= bindingSeq) {
      return true;
    }
    await sleep(1_000);
  }
  return false;
}

function writeCommittedWarning(
  opts: IdCliOpts,
  bindingSeq: number,
  error: unknown,
  stage: "follow-up" | "publication",
) {
  const reason = sanitizeTerminalText(error instanceof Error ? error.message : String(error));
  write(
    opts,
    {
      moved: true,
      bindingSeq,
      published: null,
      [stage === "follow-up" ? "followUpError" : "publicationError"]: reason,
      nextStep: "openclaw id status",
    },
    [
      "Moved to new keys (committed).",
      `${stage === "follow-up" ? "Follow-up failed" : "Publication check failed"}: ${reason}`,
      "Run openclaw id status to check remote access and publication. Do not repeat rebind: it rotates keys again.",
    ].join("\n"),
  );
  process.exitCode = 2;
}

async function runRebind(opts: RebindOpts) {
  if (opts.cancel) {
    await authority(opts, { action: "rebind_cancel" });
    write(opts, { cancelled: true }, "Cancelled: the keys staged for the move were deleted.");
    return;
  }
  if (opts.yes && !opts.kitStdin) {
    throwExpectedCliError(
      "--yes needs --kit-stdin: type the recovery kit at the prompt otherwise.",
    );
  }
  const bindingSeq = parseBindingSeq(opts.bindingSeq);
  if (opts.kitStdin !== true && !process.stdin.isTTY) {
    throwExpectedCliError(
      `id rebind reads the recovery kit from a terminal prompt. To feed the kit from a file and skip the confirmation, run \`${formatRecoveryCommand("openclaw id rebind --code <link-code> --kit-stdin --yes < kit.txt")}\``,
    );
  }
  const code = await readLinkCode(opts);
  // SAFETY: rebind_prepare answers with the preparation shape (id-cli-rebind.ts).
  const prep = (await authority(opts, { action: "rebind_prepare", code })) as RebindPreparation;
  const signed = await signRebind(prep, await readKit(opts.kitStdin === true), { bindingSeq });
  if (!signed.ok) {
    throwExpectedCliError(describeSignRefusal(signed, prep.hostname));
  }
  if (!opts.yes) {
    process.stdout.write(`${await describeRebind(prep, signed.binding)}\n`);
    if (!(await promptYesNo("Move to new keys?"))) {
      write(
        opts,
        { moved: false },
        "Not moved. The staged keys stay for the next try (openclaw id rebind --cancel deletes them).",
      );
      return;
    }
  }
  const raw = await authority(opts, { action: "rebind_commit", binding: signed.binding, code });
  // SAFETY: rebind_commit answers the service's committed-result contract.
  const committed = raw as RebindCommitResult;
  if (committed.followUpError !== undefined) {
    writeCommittedWarning(opts, committed.bindingSeq, committed.followUpError, "follow-up");
    return;
  }
  let published: boolean;
  try {
    published = await waitForPublication(opts, committed.bindingSeq);
  } catch (error) {
    writeCommittedWarning(opts, committed.bindingSeq, error, "publication");
    return;
  }
  write(
    opts,
    { moved: true, bindingSeq: committed.bindingSeq, published },
    [
      "Moved to new keys. Devices reconnect by themselves.",
      published
        ? "Discovery has the new keys."
        : "Discovery doesn't have the new keys yet; the Gateway keeps publishing them (openclaw id status).",
      "If you did this because you think a key leaked, also check Signed-in devices and People.",
    ].join("\n"),
  );
}

export function registerIdCli(program: Command) {
  const id = program
    .command("id")
    .description("OpenClaw ID remote access of this machine's Gateway");

  addIdGatewayOptions(
    id.command("status").description("Show remote access, the claw's keys and publication"),
  ).action(async (opts: IdCliOpts) => {
    const signal = getAsyncWorkSignal();
    try {
      await runStatus(opts, signal);
    } catch (error) {
      if (!signal?.aborted) {
        throw error;
      }
    }
  });

  addIdGatewayOptions(
    id
      .command("reset")
      .description(
        "Reset all OpenClaw ID remote access on this Gateway with separate owner approval",
      )
      .option("--yes", "Skip typing the hostname, not owner approval")
      .option("--status", "Show the reset status once")
      .option("--cancel", "Cancel a reset before it is applied"),
  ).action(runReset);

  addIdGatewayOptions(
    id
      .command("rebind")
      .description("Move this claw to new keys with its recovery kit (on this machine only)")
      .option("--kit-stdin", "Read the recovery kit from stdin instead of a hidden prompt", false)
      .option("--code <link-code>", "One-time link code from your OpenClaw ID account")
      .option(
        "--binding-seq <n>",
        "Binding number to sign when Discovery can't be read (above every known binding)",
      )
      .option("--yes", "Skip the confirmation (needs --kit-stdin)", false)
      .option("--cancel", "Delete keys staged by an unfinished move", false),
  ).action(async (opts: RebindOpts) => await runRebind(opts));

  addIdGatewayOptions(
    id
      .command("publish")
      .description("Publish this claw to Discovery now")
      .option("--code <code>", "One-time link code from your OpenClaw ID account"),
  ).action(async (opts: IdCliOpts & { code?: string }) => {
    const result = await authority(opts, {
      action: "publish",
      ...(opts.code ? { enrollmentCode: opts.code } : {}),
    });
    write(opts, result, JSON.stringify(result));
  });

  addIdGatewayOptions(
    id
      .command("unlink")
      .description(
        "Unlink this claw from OpenClaw ID for good: members are removed and the name is retired (on this machine only)",
      )
      .option("--yes", "Skip the local v1 prompt, not v2 account confirmation", false),
  ).action(
    async (opts: IdCliOpts & { yes?: boolean }) =>
      await runUnlink(opts, (json, text) => write(opts, json, text)),
  );

  applyParentDefaultHelpAction(id);
}
