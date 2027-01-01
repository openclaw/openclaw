import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolveGlobalMap } from "openclaw/plugin-sdk/global-singleton";
import { safeEqualSecret } from "openclaw/plugin-sdk/security-runtime";
import type { ResolvedMattermostAccount } from "./accounts.js";
import { collectMattermostCallbackPaths } from "./callback-host.js";
import {
  createWebhookInFlightLimiter,
  sendHttpRequestRejection,
  type OpenClawPluginApi,
} from "./runtime-api.js";
import {
  normalizeSlashCommandTrigger,
  parseSlashCommandPayload,
  type MattermostRegisteredCommand,
} from "./slash-commands.js";
import {
  clearMattermostSlashCommandValidationCacheForAccount,
  createSlashCommandHttpHandler,
  sendSlashCommandResponse,
  readSlashCommandBody,
} from "./slash-http.js";

const slashRouteInFlightLimiter = createWebhookInFlightLimiter();
const SLASH_ROUTE_IN_FLIGHT_KEY = "mattermost:slash";
const SLASH_AUTHENTICATED_IN_FLIGHT_KEY = `${SLASH_ROUTE_IN_FLIGHT_KEY}:authenticated`;
type SlashHandler = ReturnType<typeof createSlashCommandHttpHandler>;
type SlashHandlerMatchSource = "token" | "command";
type SlashHandlerMatch =
  | { kind: "none" }
  | {
      kind: "single";
      handler: SlashHandler;
    }
  | {
      kind: "ambiguous";
      source: SlashHandlerMatchSource;
      accountIds: string[];
    };

type SlashCommandAccountState = {
  commandTokens: Set<string>;
  registeredCommands: MattermostRegisteredCommand[];
  handler: SlashHandler | null;
};

const accountStates = resolveGlobalMap<string, SlashCommandAccountState>(
  Symbol.for("openclaw.mattermost.slash-account-states"),
);

function resolveSlashRouteInFlightKey(authorization: string | undefined): string {
  const token = authorization?.match(/^Token ([^,\s]+)$/iu)?.[1];
  if (!token) {
    return SLASH_ROUTE_IN_FLIGHT_KEY;
  }

  let matched = false;
  for (const state of accountStates.values()) {
    for (const commandToken of state.commandTokens) {
      matched = safeEqualSecret(token, commandToken) || matched;
    }
  }

  return matched
    ? `${SLASH_AUTHENTICATED_IN_FLIGHT_KEY}:${createHash("sha256")
        .update(`${SLASH_AUTHENTICATED_IN_FLIGHT_KEY}:${token}`)
        .digest("hex")}`
    : SLASH_ROUTE_IN_FLIGHT_KEY;
}

function resolveSlashHandler(
  source: SlashHandlerMatchSource,
  matchesState: (state: SlashCommandAccountState) => boolean,
): SlashHandlerMatch {
  const matches: Array<{
    accountId: string;
    handler: SlashHandler;
  }> = [];

  for (const [accountId, state] of accountStates) {
    if (state.handler && matchesState(state)) {
      matches.push({ accountId, handler: state.handler });
    }
  }

  if (matches.length === 0) {
    return { kind: "none" };
  }
  if (matches.length === 1) {
    const match = matches[0];
    if (!match) {
      return { kind: "none" };
    }
    return {
      kind: "single",
      handler: match.handler,
    };
  }

  return {
    kind: "ambiguous",
    source,
    accountIds: matches.map((entry) => entry.accountId),
  };
}

function resolveSlashHandlerForCommand(params: {
  teamId: string;
  command: string;
}): SlashHandlerMatch {
  const trigger = normalizeSlashCommandTrigger(params.command);
  if (!trigger) {
    return { kind: "none" };
  }

  return resolveSlashHandler("command", (state) =>
    state.registeredCommands.some((cmd) => cmd.teamId === params.teamId && cmd.trigger === trigger),
  );
}

export function getSlashCommandState(accountId: string): SlashCommandAccountState | null {
  return accountStates.get(accountId) ?? null;
}

export function activateSlashCommands(params: {
  account: ResolvedMattermostAccount;
  registeredCommands: MattermostRegisteredCommand[];
  triggerMap?: Map<string, string>;
  api: {
    cfg: import("./runtime-api.js").OpenClawConfig;
    readConfig?: () => import("./runtime-api.js").OpenClawConfig;
    runtime: import("./runtime-api.js").RuntimeEnv;
  };
  log?: (msg: string) => void;
}) {
  const { account, registeredCommands, triggerMap, api, log } = params;
  const accountId = account.accountId;

  const handler = createSlashCommandHttpHandler({
    account,
    cfg: api.cfg,
    readConfig: api.readConfig,
    runtime: api.runtime,
    registeredCommands,
    triggerMap,
    log,
  });

  accountStates.set(accountId, {
    commandTokens: new Set(registeredCommands.map((command) => command.token).filter(Boolean)),
    registeredCommands,
    handler,
  });

  log?.(
    `mattermost: slash commands activated for account ${accountId} (${registeredCommands.length} commands)`,
  );
}

export function deactivateSlashCommands(accountId?: string) {
  for (const stateAccountId of accountStates.keys()) {
    if (accountId && stateAccountId !== accountId) {
      continue;
    }
    clearMattermostSlashCommandValidationCacheForAccount(stateAccountId);
    accountStates.delete(stateAccountId);
  }
}

export function registerSlashCommandRoute(api: OpenClawPluginApi) {
  const dispatchRoute = async (
    req: IncomingMessage,
    res: ServerResponse,
    onRequestAuthenticated: () => void,
  ) => {
    if (accountStates.size === 0) {
      sendSlashCommandResponse(
        res,
        503,
        "Slash commands are not yet initialized. Please try again in a moment.",
      );
      return;
    }

    if (accountStates.size === 1) {
      const state = accountStates.values().next().value;
      if (!state?.handler) {
        sendSlashCommandResponse(
          res,
          503,
          "Slash commands are not yet initialized. Please try again in a moment.",
        );
        return;
      }
      await state.handler(req, res, undefined, onRequestAuthenticated);
      return;
    }

    const bodyStr = await readSlashCommandBody(req, res);
    if (bodyStr === undefined) {
      return;
    }

    let token: string | null = null;
    const ct = req.headers["content-type"] ?? "";
    try {
      if (ct.includes("application/json")) {
        token = (JSON.parse(bodyStr) as { token?: string }).token ?? null;
      } else {
        token = new URLSearchParams(bodyStr).get("token");
      }
    } catch {}

    let match: SlashHandlerMatch = token
      ? resolveSlashHandler("token", (state) => state.commandTokens.has(token))
      : { kind: "none" };
    if (match.kind === "none") {
      const payload = parseSlashCommandPayload(bodyStr, ct);
      if (payload) {
        match = resolveSlashHandlerForCommand({
          teamId: payload.team_id,
          command: payload.command,
        });
      }
    }

    if (match.kind === "none") {
      sendSlashCommandResponse(res, 401, "Unauthorized: invalid command token.");
      return;
    }

    if (match.kind === "ambiguous") {
      api.logger.warn?.(
        `mattermost: slash callback matched multiple accounts via ${match.source} (${match.accountIds.join(", ")})`,
      );
      const conflictText =
        match.source === "token"
          ? "Conflict: command token is not unique across accounts."
          : "Conflict: slash command is not unique across accounts.";
      sendSlashCommandResponse(res, 409, conflictText);
      return;
    }

    await match.handler(req, res, bodyStr, onRequestAuthenticated);
  };

  const routeHandler = async (req: IncomingMessage, res: ServerResponse) => {
    const inFlightKey = resolveSlashRouteInFlightKey(req.headers.authorization);
    if (!slashRouteInFlightLimiter.tryAcquire(inFlightKey)) {
      await sendHttpRequestRejection(req, res, 429, "Too Many Requests");
      return;
    }

    let released = false;
    const release = () => {
      if (released) {
        return;
      }
      released = true;
      slashRouteInFlightLimiter.release(inFlightKey);
    };
    try {
      await dispatchRoute(req, res, release);
    } finally {
      release();
    }
  };

  for (const callbackPath of collectMattermostCallbackPaths(api.config.channels?.mattermost)) {
    api.registerHttpRoute({
      path: callbackPath,
      auth: "plugin",
      handler: routeHandler,
    });
  }
}
