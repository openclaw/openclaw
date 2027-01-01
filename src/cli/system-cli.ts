import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { Command } from "commander";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { danger } from "../globals.js";
import { formatErrorMessage } from "../infra/errors.js";
import { defaultRuntime } from "../runtime.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { formatCliCommand } from "./command-format.js";
import { throwExpectedCliError } from "./expected-cli-error.js";
import { formatCliJsonFailure, rethrowExpectedCliError } from "./failure-output.js";
import type { GatewayRpcOpts } from "./gateway-rpc.js";
import { addGatewayClientOptions, callGatewayFromCli } from "./gateway-rpc.js";
import { formatDocsHelp } from "./help-format.js";
import { setCommandJsonMode } from "./program/json-mode.js";
import { applyParentDefaultHelpAction } from "./program/parent-default-help.js";
import { isSystemMachineOutput } from "./system-output-mode.js";

type SystemEventOpts = GatewayRpcOpts & {
  text?: string;
  mode?: string;
  sessionKey?: string;
  json?: boolean;
};
type SystemGatewayOpts = GatewayRpcOpts & { json?: boolean };

async function runSystemGatewayCommand(
  opts: SystemGatewayOpts,
  action: () => Promise<unknown>,
  successText?: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    return;
  }
  const machineOutput = opts.json || successText === undefined;
  try {
    const result = await action();
    if (signal?.aborted) {
      return;
    }
    if (machineOutput) {
      defaultRuntime.writeJson(result);
    } else {
      defaultRuntime.log(successText);
    }
  } catch (err) {
    if (signal?.aborted) {
      return;
    }
    rethrowExpectedCliError(err);
    const message = formatErrorMessage(err);
    if (machineOutput) {
      defaultRuntime.writeJson(formatCliJsonFailure(message));
    } else {
      defaultRuntime.error(danger(message));
    }
    defaultRuntime.exit(1);
  }
}

export function registerSystemCli(program: Command) {
  const system = program
    .command("system")
    .description("System tools (events, heartbeat, presence)")
    .addHelpText("after", () => formatDocsHelp("/cli/system"));
  applyParentDefaultHelpAction(system.helpCommand(true));
  setCommandJsonMode(system, "output", ({ argv }) => isSystemMachineOutput(argv));

  addGatewayClientOptions(
    system
      .command("event")
      .description("Enqueue a system event and optionally trigger a heartbeat")
      .requiredOption("--text <text>", "System event text")
      .option("--mode <mode>", "Wake mode (now|next-heartbeat)", "next-heartbeat")
      .option(
        "--session-key <sessionKey>",
        "Target a specific session for the event (defaults to the agent's main session)",
      )
      .option("--json", "Output JSON", false),
  ).action(async (opts: SystemEventOpts) => {
    await runSystemGatewayCommand(
      opts,
      async () => {
        const text = normalizeOptionalString(opts.text) ?? "";
        if (!text) {
          throwExpectedCliError(
            `--text is required. Example: ${formatCliCommand('openclaw system event --text "deploy finished"')}.`,
          );
        }
        const mode = normalizeOptionalString(opts.mode) ?? "next-heartbeat";
        if (mode !== "now" && mode !== "next-heartbeat") {
          throwExpectedCliError("--mode must be now or next-heartbeat");
        }
        const sessionKey = normalizeOptionalString(opts.sessionKey);
        const result = await callGatewayFromCli(
          "wake",
          opts,
          sessionKey ? { mode, text, sessionKey } : { mode, text },
          { expectFinal: false },
        );
        if (typeof result?.ok !== "boolean") {
          throwExpectedCliError(
            "The Gateway returned an invalid wake response. The event may already be queued. Check the target session before retrying.",
          );
        }
        if (!result.ok) {
          const reason =
            "reason" in result && typeof result.reason === "string"
              ? result.reason
              : "Gateway did not accept the system event";
          throw new Error(reason);
        }
        return result;
      },
      "ok",
    );
  });

  const heartbeat = system.command("heartbeat").description("Heartbeat controls");
  applyParentDefaultHelpAction(heartbeat.helpCommand(true));

  for (const [parent, name, description, method, params] of [
    [heartbeat, "last", "Show the last heartbeat event", "last-heartbeat", undefined],
    [heartbeat, "enable", "Enable heartbeats", "set-heartbeats", { enabled: true }],
    [heartbeat, "disable", "Disable heartbeats", "set-heartbeats", { enabled: false }],
    [system, "presence", "List system presence entries", "system-presence", undefined],
  ] as const) {
    addGatewayClientOptions(
      parent.command(name).description(description).option("--json", "Output JSON", false),
    ).action(async (opts: SystemGatewayOpts) => {
      const signal = method === "set-heartbeats" ? undefined : getAsyncWorkSignal();
      await runSystemGatewayCommand(
        opts,
        async () => {
          const res = await callGatewayFromCli(method, opts, params, { expectFinal: false });
          const ok = params && isRecord(res) && res.ok === true && res.enabled === params.enabled;
          if (method !== "set-heartbeats" || ok) {
            return res;
          }
          const inspectCommand = formatCliCommand("openclaw automations list --all --json");
          if (isRecord(res) && res.ok === false) {
            const rawReason = normalizeOptionalString(res.reason);
            const reason = rawReason
              ? normalizeOptionalString(sanitizeTerminalText(rawReason))
              : undefined;
            const change = params.enabled ? "enable" : "disable";
            return throwExpectedCliError(
              `The Gateway rejected the request to ${change} heartbeats${reason ? ` (${reason})` : ""}. Run \`${inspectCommand}\` against the same Gateway to check heartbeat automations before retrying.`,
            );
          }
          return throwExpectedCliError(
            `The Gateway didn’t confirm the requested heartbeat state. Some automations may already have changed. Before retrying, run \`${inspectCommand}\` against the same Gateway.`,
          );
        },
        undefined,
        signal,
      );
    });
  }
}
