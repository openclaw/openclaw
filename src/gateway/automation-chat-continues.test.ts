import { afterEach, expect, it, vi } from "vitest";
import * as handoff from "../auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { loadTranscriptEvents, replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { assignSessionOwner } from "../config/sessions/session-accessor.sqlite-owner.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { chatRef } from "../sessions/chat-ref.js";
import { owe } from "../sessions/owed.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { linkCanonicalOpenClawIdUserProfile } from "../state/user-profile-writes.js";
import { setUserProfileRole, syncGitHubIdentity } from "../state/user-profile-writes.worker.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { setOpenClawIdMemberAccountLookup } from "./openclaw-id/tunnel-principal.js";
import { gatewayWithRole } from "./operator-role.test-support.js";
import { recoveryFixture } from "./operator-run-recovery.test-support.js";
import { continueSessionQueuedInputs } from "./queued-chat-inputs.js";
import { recordSessionOperatorSource } from "./session-operator-sources.js";
import { prepareSessionPrincipalRunAuthority } from "./session-sharing-authorization-async.js";

const automationRun = "agent:main:cron:daily:run:first";
const createdAt = 1_000;

afterEach(() => setOpenClawIdMemberAccountLookup(undefined));
const agent = { type: "agent", id: "main" } as const;

type Role = Parameters<typeof gatewayWithRole>[1];

function role(
  scopes: Role["scopes"],
  others: Role["sessions"]["others"] = "write",
): OpenClawConfig {
  return { gateway: gatewayWithRole("member", { scopes, agents: "*", sessions: { others } }) };
}

type Case = {
  name: string;
  creator?: string;
  startedByAutomation?: true;
  scopeLimit?: string[];
  assignedBy?: "agent" | "person";
  assignedAt?: number;
  config?: OpenClawConfig;
  assignedRole?: string;
  linkedAccount?: string;
  profileDeleted?: true;
  continuesWith?: string[];
  stopsWith?: { refusal: string } | { name: string };
};

const githubLogin = "automation-owner";

function administratorRoles(selected: {
  githubLogin?: string;
  withoutDefault?: boolean;
}): OpenClawConfig {
  const sessions = { others: "write" } as const;
  return {
    gateway: {
      roles: {
        ...(selected.withoutDefault ? {} : { default: "reader" }),
        definitions: {
          reader: { scopes: ["operator.read"], agents: "*", sessions },
          administrator: { scopes: ["operator.admin"], agents: "*", sessions },
        },
        ...(selected.githubLogin
          ? { assignments: { byGithubLogin: { [selected.githubLogin]: "administrator" } } }
          : {}),
      },
    },
  };
}

async function startedChat(stateDir: string, chat: Omit<Case, "name">) {
  setRuntimeConfigSnapshot({});
  const profile = syncGitHubIdentity({
    identity: { accountId: 12345, login: githubLogin },
    authenticationAlias: { kind: "email", email: "owner@example.test" },
  });
  if (chat.assignedRole) {
    setUserProfileRole(profile.id, chat.assignedRole);
  }
  if (chat.linkedAccount) {
    await linkCanonicalOpenClawIdUserProfile({
      profileId: profile.id,
      accountId: chat.linkedAccount,
      email: null,
    });
  }
  const owner = { type: "human", id: profile.id } as const;
  const fixture = await recoveryFixture(stateDir, profile.id, {});
  const target = { ...fixture.target, sessionKey: "agent:main:dashboard:started" };
  await replaceSessionEntry(target, {
    sessionId: target.sessionId,
    updatedAt: createdAt,
    createdAt,
    $creatorSession: {
      sessionKey: chat.creator ?? automationRun,
      sessionId: "creator",
      requesterSenderIsOwner: true,
      spawnDepth: 1,
      ...(chat.startedByAutomation && { startedByAutomation: true }),
      ...(chat.scopeLimit && { scopeLimit: chat.scopeLimit }),
    },
  });
  assignSessionOwner(target, {
    owner,
    assignedBy: chat.assignedBy === "person" ? owner : agent,
    assignedAt: chat.assignedAt ?? createdAt,
  });
  if (chat.linkedAccount) {
    setOpenClawIdMemberAccountLookup((accountId) => accountId === chat.linkedAccount);
  }
  return { fixture, profile, target };
}

it.each<Case>([
  { name: "started by an automation", continuesWith: ["operator.write"] },
  {
    name: "started by an automation of a member",
    config: role(["operator.write"]),
    continuesWith: ["operator.write"],
  },
  {
    name: "started by an automation of an administrator",
    config: role(["operator.admin"]),
    continuesWith: ["operator.admin"],
  },
  {
    name: "started by an automation of an assigned administrator",
    config: administratorRoles({}),
    assignedRole: "administrator",
    continuesWith: ["operator.admin"],
  },
  {
    name: "started by an automation of a GitHub administrator",
    config: administratorRoles({ githubLogin }),
    continuesWith: ["operator.admin"],
  },
  {
    name: "started by an automation when no default role is set",
    config: administratorRoles({ githubLogin, withoutDefault: true }),
    continuesWith: ["operator.write"],
  },
  { name: "started by an automation of a reader", config: role(["operator.read"]) },
  {
    name: "started by an automation of a member whose role is empty",
    config: role([]),
    stopsWith: { refusal: "role-denies" },
  },
  {
    name: "started by an automation of a linked member without configured roles",
    linkedAccount: "linked-member",
    stopsWith: { refusal: "agent-not-in-role" },
  },
  {
    name: "started by an automation of a linked member without a default role",
    linkedAccount: "linked-member",
    config: administratorRoles({ withoutDefault: true }),
    stopsWith: { refusal: "agent-not-in-role" },
  },
  {
    name: "started by an automation of a member who only sees their own chats",
    config: role(["operator.write"], "none"),
  },
  { name: "handed to someone else later", assignedAt: createdAt + 1 },
  { name: "assigned by a person", assignedBy: "person" },
  {
    name: "started by an automation that runs in another chat",
    creator: "agent:main:dashboard:other",
    startedByAutomation: true,
    continuesWith: ["operator.write"],
  },
  {
    name: "started by an automation of a member that runs in another chat",
    creator: "agent:main:dashboard:other",
    startedByAutomation: true,
    config: role([]),
    stopsWith: { refusal: "role-denies" },
  },
  {
    name: "started by an automation that runs in another chat and handed over later",
    creator: "agent:main:dashboard:other",
    startedByAutomation: true,
    assignedAt: createdAt + 1,
  },
  {
    name: "started by an automation saved with fewer scopes",
    scopeLimit: ["operator.cron", "operator.sessions.write"],
    continuesWith: ["operator.cron", "operator.sessions.write"],
  },
  {
    name: "started by an automation saved with fewer scopes that runs in another chat",
    creator: "agent:main:dashboard:other",
    startedByAutomation: true,
    scopeLimit: ["operator.cron", "operator.sessions.write"],
    continuesWith: ["operator.cron", "operator.sessions.write"],
  },
  {
    name: "started by an administrator's automation saved with fewer scopes",
    config: role(["operator.admin"]),
    scopeLimit: ["operator.write"],
    continuesWith: ["operator.write"],
  },
  {
    name: "started from another chat",
    creator: "agent:main:dashboard:other",
    stopsWith: { refusal: "role-denies" },
  },
  {
    name: "whose owner's profile was deleted",
    profileDeleted: true,
    stopsWith: { name: "UserProfileNotFoundError" },
  },
  { name: "started from the automation's own chat", creator: "agent:main:cron:daily" },
  {
    name: "whose owner was removed from the Gateway",
    stopsWith: { refusal: "requester-access-ended" },
    config: {
      gateway: {
        auth: {
          mode: "trusted-proxy",
          trustedProxy: { userHeader: "x-forwarded-user", allowUsers: ["bob@example.test"] },
        },
      },
    },
  },
])("a chat $name", async (chat) => {
  await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const { fixture, profile, target } = await startedChat(stateDir, chat);
    if (chat.config) {
      setRuntimeConfigSnapshot(chat.config);
      fixture.setConfig(chat.config);
    }
    if (chat.profileDeleted) {
      openOpenClawStateDatabase()
        .db.prepare("DELETE FROM user_profiles WHERE id = ?")
        .run(profile.id);
    }
    const turn = prepareSessionPrincipalRunAuthority({
      context: fixture.context,
      profileId: profile.id,
      ...target,
      sessionPrincipal: true,
    }).then((admitted) => {
      admitted.release();
      return admitted.authority;
    });
    if (chat.continuesWith) {
      expect(await turn).toMatchObject({ scopes: chat.continuesWith, roleOnly: true });
    } else {
      const stopped = await turn.then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(stopped).toBeInstanceOf(Error);
      if (chat.stopsWith) {
        expect(stopped).toMatchObject(chat.stopsWith);
      }
    }
  });
});

const noSource = { kind: "unavailable", reason: "no-source" } as const;

it.each<{
  startedBy: string;
  creator?: string;
  source?: typeof noSource;
  ownerWrote?: true;
  hidden: boolean;
}>([
  { startedBy: "an automation", source: noSource, hidden: false },
  {
    startedBy: "an automation after its owner wrote there",
    source: noSource,
    ownerWrote: true,
    hidden: false,
  },
  { startedBy: "an automation before the requester was recorded", hidden: true },
  {
    startedBy: "another chat",
    creator: "agent:main:dashboard:other",
    source: noSource,
    hidden: true,
  },
])(
  "shows a command result from before a restart without a turn in a chat started by $startedBy",
  async ({ creator, source, ownerWrote, hidden }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const { fixture, profile, target } = await startedChat(stateDir, { creator });
      if (ownerWrote) {
        await recordSessionOperatorSource({
          ...target,
          authority: fixture.sourceAuthority,
          keepExisting: true,
          log: { warn() {} },
        });
        expect(
          (await readSessionEntryReadOnlyInWorker(target))?.operatorSources?.[profile.id],
        ).toBeDefined();
      }
      await owe({
        id: "exec:finished",
        to: chatRef(target),
        kind: "exec",
        text: "Exec completed (finished, code 0)",
        originFacts: { operatorSource: source },
      });
      using turns = vi.spyOn(handoff, "enqueueSessionEventForHost");
      await continueSessionQueuedInputs(fixture.context, target, {
        signal: new AbortController().signal,
        assertCurrent() {},
      });
      expect(await loadTranscriptEvents(target)).toContainEqual(
        expect.objectContaining({
          type: "custom_message",
          content: expect.stringContaining("Exec completed (finished, code 0)"),
          display: true,
          excludeFromContext: hidden,
        }),
      );
      expect(turns).not.toHaveBeenCalled();
    });
  },
);
