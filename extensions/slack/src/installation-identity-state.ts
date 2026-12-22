import { normalizeAccountId } from "openclaw/plugin-sdk/account-resolution";
import { resolveGlobalMap } from "openclaw/plugin-sdk/global-singleton";

type SlackInstallationKind = "workspace" | "enterprise" | "degraded";

type SlackInstallationStateEntry = {
  kind: SlackInstallationKind;
  teamId?: string;
  owner: symbol;
};

type SlackInstallationStateRegistration = {
  isCurrent: () => boolean;
  update: (kind: SlackInstallationKind, teamId?: string) => void;
  release: () => void;
};

const slackInstallationStates = resolveGlobalMap<string, SlackInstallationStateEntry>(
  Symbol.for("openclaw.slack.installation-identities"),
  "close-and-restart",
);

export function registerSlackInstallationState(
  accountId: string,
  kind: SlackInstallationKind,
  teamId?: string,
): SlackInstallationStateRegistration {
  const normalizedAccountId = normalizeAccountId(accountId);
  const owner = Symbol(`slack-installation:${normalizedAccountId}`);
  slackInstallationStates.set(normalizedAccountId, { kind, teamId, owner });
  const isCurrent = () => slackInstallationStates.get(normalizedAccountId)?.owner === owner;
  return {
    isCurrent,
    update: (nextKind, nextTeamId) => {
      if (isCurrent()) {
        slackInstallationStates.set(normalizedAccountId, {
          kind: nextKind,
          teamId: nextTeamId,
          owner,
        });
      }
    },
    release: () => {
      if (isCurrent()) {
        slackInstallationStates.delete(normalizedAccountId);
      }
    },
  };
}

export function getSlackInstallationKind(accountId: string): SlackInstallationKind | undefined {
  return slackInstallationStates.get(normalizeAccountId(accountId))?.kind;
}

export function getSlackInstallationTeamId(accountId: string): string | undefined {
  const state = slackInstallationStates.get(normalizeAccountId(accountId));
  return state?.kind === "workspace" ? state.teamId : undefined;
}

export function captureSlackWorkspaceInstallation(accountId: string) {
  const key = normalizeAccountId(accountId);
  const captured = slackInstallationStates.get(key);
  if (captured?.kind !== "workspace") {
    return null;
  }
  const teamId = captured.teamId;
  return {
    assertCurrent: () => {
      const current = slackInstallationStates.get(key);
      if (
        current?.owner !== captured.owner ||
        current.kind !== "workspace" ||
        current.teamId !== teamId
      ) {
        throw new Error("The Slack workspace installation changed; send a new /fork request.");
      }
    },
  };
}

export function isSlackWorkspaceInstallation(accountId: string): boolean {
  return getSlackInstallationKind(accountId) === "workspace";
}
