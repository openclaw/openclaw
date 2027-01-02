import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Command } from "commander";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { throwExpectedCliError } from "./expected-cli-error.js";
import { callGatewayFromCli, type GatewayRpcOpts } from "./gateway-rpc.js";
import { applyParentDefaultHelpAction } from "./program/parent-default-help.js";

type UsersCliOpts = GatewayRpcOpts & { to?: string; into?: string };

const DEFAULT_USERS_TIMEOUT_MS = 10_000;

function addUsersGatewayOptions(command: Command) {
  return command
    .option("--url <url>", "Gateway WebSocket URL (defaults to gateway.remote.url when configured)")
    .option("--token <token>", "Gateway token (if required)")
    .option("--timeout <ms>", "Timeout in ms", String(DEFAULT_USERS_TIMEOUT_MS))
    .option("--json", "Output JSON", false);
}

type UserProfile = { id?: string; displayName?: string | null; emails?: string[] };
type UsersListResult = { profiles?: UserProfile[]; profile?: UserProfile };

function writeUsersList(result: unknown, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  const response = result as UsersListResult;
  const profiles = response.profiles ?? (response.profile ? [response.profile] : []);
  if (profiles.length === 0) {
    process.stdout.write("No user profiles found.\n");
    return;
  }
  for (const profile of profiles) {
    process.stdout.write(
      `${sanitizeTerminalText(profile.id ?? "")}\t${sanitizeTerminalText(profile.displayName ?? "")}\t${sanitizeTerminalText((profile.emails ?? []).join(","))}\n`,
    );
  }
}

export function registerUsersCli(program: Command) {
  const users = program
    .command("users")
    .description("Manage durable user profiles and email aliases");

  addUsersGatewayOptions(
    users
      .command("list")
      .description("List durable user profiles")
      .action(async (opts: UsersCliOpts) => {
        const signal = getAsyncWorkSignal();
        try {
          const result = await callGatewayFromCli(
            "users.list",
            opts,
            {},
            { scopes: ["operator.read"] },
          );
          if (!signal?.aborted) {
            if (!Array.isArray(result?.profiles)) {
              throwExpectedCliError(
                "Gateway users.list reply did not include a profiles array. Try again, or contact the Gateway administrator if the problem persists.",
              );
            }
            writeUsersList(result, opts.json === true);
          }
        } catch (error) {
          if (!signal?.aborted) {
            throw error;
          }
        }
      }),
  );

  addUsersGatewayOptions(
    users
      .command("link-email <email>")
      .description("Link an email alias to a user profile")
      .requiredOption("--to <profileId>", "Target profile id")
      .action(async (email: string, opts: UsersCliOpts) => {
        const result = await callGatewayFromCli(
          "users.linkEmail",
          opts,
          { email, targetProfileId: opts.to },
          { scopes: ["operator.admin"] },
        );
        const profile = isRecord(result) && isRecord(result.profile) ? result.profile : null;
        const idOk = typeof profile?.id === "string" && profile.id.trim().length > 0;
        const nameOk = profile?.displayName == null || typeof profile.displayName === "string";
        const emailsOk =
          profile?.emails === undefined ||
          (Array.isArray(profile.emails) &&
            profile.emails.every((entry) => typeof entry === "string" && entry.length > 0));
        if (!idOk || !nameOk || !emailsOk) {
          throwExpectedCliError(
            "Gateway users.linkEmail reply did not include a linked profile. Check whether the email was linked before retrying.",
          );
        }
        writeUsersList(opts.json === true ? result : { profile }, opts.json === true);
      }),
  );

  addUsersGatewayOptions(
    users
      .command("merge <sourceProfileId>")
      .description("Merge a duplicate user profile into a surviving profile")
      .requiredOption("--into <targetProfileId>", "Surviving profile id")
      .action(async (sourceProfileId: string, opts: UsersCliOpts) => {
        const result = await callGatewayFromCli(
          "users.merge",
          opts,
          { sourceProfileId, targetProfileId: opts.into },
          { scopes: ["operator.admin"] },
        );
        if (
          !isRecord(result) ||
          !isRecord(result.profile) ||
          typeof result.profile.id !== "string" ||
          result.profile.id.trim().length === 0
        ) {
          throwExpectedCliError("Invalid users.merge response: missing survivor profile ID");
        }
        if (opts.json === true) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
          return;
        }
        process.stdout.write(
          `Survivor: ${sanitizeTerminalText(result.profile.id)}\n` +
            `Retired profile: ${sanitizeTerminalText(sourceProfileId)}\n` +
            "History keeps its original attribution; logins, links, and accounts follow the survivor.\n",
        );
      }),
  );

  applyParentDefaultHelpAction(users);
}
