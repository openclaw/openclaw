import { beforeEach, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { GatewayOperatorRoleDefinition } from "../../../config/types.gateway.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { CronStoredJob } from "../../../cron/types.js";
import type { PluginDoctorCronJob } from "../../../plugins/doctor-contract-module.js";

type ProfileFact = {
  role: string | null;
  openclawIdAccountIds?: readonly string[];
  invitePlaceholder?: boolean;
};

const mocks = vi.hoisted(() => ({
  jobs: [] as Pick<PluginDoctorCronJob, "id" | "definition" | "invalidReason">[],
  sessions: new Map<string, unknown>(),
  profiles: new Map<string, string | null | ProfileFact>(),
  readSession: vi.fn(),
  note: vi.fn<(message: string, title?: string) => void>(),
}));

vi.mock("../../../../packages/terminal-core/src/note.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../packages/terminal-core/src/note.js")>()),
  note: mocks.note,
}));

vi.mock("./store-repair.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store-repair.js")>()),
  inspectCronJobsForDoctor: async () => ({ jobs: mocks.jobs }),
}));

vi.mock("../../../config/sessions/session-entry-read-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../config/sessions/session-entry-read-runtime.js")
  >()),
  readSessionEntryReadOnlyInWorker: mocks.readSession,
}));

vi.mock("../../../state/openclaw-state-db-readonly.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../state/openclaw-state-db-readonly.js")>()),
  executeExistingOpenClawStateRead: async (_options: unknown, command: { profileId: string }) => {
    const entry = mocks.profiles.get(command.profileId);
    return {
      type: "userProfiles.reconcile",
      profile:
        entry === undefined
          ? undefined
          : typeof entry === "object"
            ? { id: command.profileId, ...entry }
            : { id: command.profileId, role: entry },
    };
  },
}));

const { noteScheduledContextReport } = await import("./execution-context-check.js");

const PARENT = "agent:main:dashboard:parent";
const GONE = { sessionKey: "agent:main:dashboard:gone", sessionId: "gone-session" };

function jobRow(id: string, overrides: Partial<CronStoredJob> = {}) {
  return {
    id,
    definition: {
      id,
      agentId: "main",
      name: id,
      enabled: true,
      schedule: { kind: "every", everyMs: 60_000 },
      sessionTarget: "isolated",
      payload: { kind: "agentTurn", message: "run", toolsAllow: ["read"] },
      sourceConversation: { sessionKey: PARENT, sessionId: "parent-session" },
      ...overrides,
    },
  };
}

const parent: Partial<SessionEntry> = { sessionId: "parent-session", chatType: "direct" };

beforeEach(() => {
  mocks.sessions = new Map([[PARENT, parent]]);
  mocks.profiles = new Map([["profile-1", null]]);
  mocks.readSession.mockReset();
  mocks.note.mockReset();
  mocks.readSession.mockImplementation(async ({ sessionKey }: { sessionKey: string }) =>
    mocks.sessions.get(sessionKey),
  );
});

const member: GatewayOperatorRoleDefinition = {
  sessions: { others: "none" },
  agents: "*",
  scopes: ["operator.write"],
};
const roleConfig: OpenClawConfig = {
  gateway: {
    roles: {
      default: "member",
      definitions: {
        member,
        contractor: { ...member, sandbox: "required" },
        admin: { ...member, scopes: ["operator.admin"] },
      },
    },
  },
};

const profileActor = { type: "human", source: "profile", id: "profile-1" } as const;

async function noteText(cfg: OpenClawConfig): Promise<string | null> {
  await noteScheduledContextReport({ cfg });
  return mocks.note.mock.calls[0]?.[0] ?? null;
}

const ownerTools = "owner-only tools such as nodes and portal";

it.each([
  ["owner", null, {}, false],
  [
    "catalog-only nonmember",
    "contractor",
    { gateway: { roles: { definitions: roleConfig.gateway!.roles!.definitions } } },
    false,
  ],
  ["member", null, roleConfig, true],
  ["removed", undefined, {}, true],
  ["sandboxed", "contractor", roleConfig, true],
] as const)("checks a %s profile requester", async (_kind, role, cfg, losesAccess) => {
  mocks.jobs = [jobRow("current", { createdActor: profileActor })];
  mocks.profiles = new Map(role === undefined ? [] : [["profile-1", role]]);
  const text = await noteText(cfg);
  expect(text).toEqual(losesAccess ? expect.stringContaining(ownerTools) : null);
  expect(text ?? "").not.toMatch(
    /Doctor could not verify the requester's owner status offline|could not be evaluated|unsandboxed execution/,
  );
});

it("accepts an admin-role profile requester", async () => {
  mocks.jobs = [jobRow("current", { createdActor: profileActor })];
  mocks.profiles = new Map([["profile-1", "admin"]]);
  expect(await noteText(roleConfig)).toBeNull();
});

it("checks a transferred job's requester by its own role, not its creator's", async () => {
  mocks.jobs = [jobRow("transferred", { createdActor: profileActor, ownerProfileId: "profile-2" })];
  mocks.profiles = new Map([
    ["profile-1", "admin"],
    ["profile-2", null],
  ]);
  expect(await noteText(roleConfig)).toEqual(expect.stringContaining(ownerTools));
});

const unverified = "Doctor could not verify the requester's owner status offline";
const nextStep =
  ". To do the work now, run the tools in an interactive owner turn; if you are not an owner, ask the Gateway owner";
const recordedLimit =
  "the automation's recorded access limit does not include operator admin access";
const notOwner = "the requester is not currently an owner";
it.each<[string, OpenClawConfig, { scopeLimit?: string[]; role?: string }, string | null]>([
  ["an owner without roles", {}, {}, null],
  ["a limited owner", {}, { scopeLimit: ["operator.write"] }, recordedLimit],
  ["a demoted admin", roleConfig, {}, notOwner],
  ["an admin-role owner", roleConfig, { role: "admin" }, null],
  [
    "a limited admin-role owner",
    roleConfig,
    { role: "admin", scopeLimit: ["operator.write"] },
    recordedLimit,
  ],
])("checks a job of %s", async (_name, cfg, { role, scopeLimit }, expected) => {
  mocks.profiles = new Map([["profile-1", role ?? null]]);
  const owned = { ownerProfileId: "profile-1", ...(scopeLimit ? { scopeLimit } : {}) };
  mocks.jobs = [
    jobRow("chat", owned),
    jobRow("shell", { ...owned, sourceConversation: undefined }),
  ];
  const text = await noteText(cfg);
  if (expected === null) {
    expect(text).toBeNull();
    return;
  }
  expect(text).toContain(`- chat (chat): ${ownerTools} (${expected})${nextStep}`);
  expect(text).toContain(`- shell (shell): ${ownerTools} (${expected})${nextStep}`);
  expect(text).not.toContain(unverified);
});

it("accepts a configured channel owner", async () => {
  mocks.jobs = [
    jobRow("channel", {
      toolsAllowProvenance: {
        version: 1,
        source: "authenticated-requester",
        channelRequester: {
          version: 1,
          channel: "telegram",
          accountId: "default",
          senderId: "42",
        },
      },
    }),
  ];
  expect(await noteText({ commands: { ownerAllowFrom: ["telegram:42"] } })).toBeNull();
});

it("accepts the built-in Shared owner without a saved profile row", async () => {
  const sharedOwner = {
    createdActor: { type: "human", source: "profile", id: "gateway-owner" } as const,
    ownerProfileId: "gateway-owner",
  };
  mocks.jobs = [
    jobRow("shared-owner-parent", sharedOwner),
    jobRow("shared-owner-isolated", { ...sharedOwner, sourceConversation: undefined }),
  ];
  mocks.profiles = new Map();
  expect(await noteText(roleConfig)).toBeNull();
});

it("checks a parentless job's recorded channel requester", async () => {
  mocks.jobs = [
    jobRow("channel", {
      sourceConversation: undefined,
      toolsAllowProvenance: {
        version: 1,
        source: "authenticated-requester",
        channelRequester: { version: 1, channel: "telegram", accountId: "default", senderId: "42" },
      },
    }),
  ];
  expect(await noteText({ commands: { ownerAllowFrom: ["telegram:42"] } })).toBeNull();
  const text = await noteText({});
  expect(text).toContain(`- channel (channel): ${ownerTools}`);
  expect(text?.includes(unverified)).toBe(false);
});

it("continues a read-only parent review after errors and reports only applicable job warnings", async () => {
  const archivedKey = "agent:main:dashboard:archived";
  const main = { sessionTarget: "main", payload: { kind: "systemEvent", text: "x" } } as const;
  const command = {
    payload: { kind: "command", argv: ["true"] },
  } satisfies Partial<CronStoredJob>;
  mocks.sessions.set(archivedKey, { ...parent, archivedAt: 1 });
  mocks.sessions.set(PARENT, { sessionId: "parent-session" });
  mocks.jobs = [
    jobRow("unreadable", { createdActor: profileActor }),
    jobRow("archived", {
      sourceConversation: { sessionKey: archivedKey, sessionId: "parent-session" },
    }),
    jobRow("no-chat-type", { createdActor: profileActor }),
    jobRow("other"),
    { id: "broken", definition: null, invalidReason: "invalid-definition-json" },
    jobRow("main-removed", { ...main, sourceConversation: GONE }),
    jobRow("main-live", main),
    jobRow("command-removed", { ...command, sourceConversation: GONE }),
    jobRow("command-live", command),
  ];
  mocks.readSession.mockRejectedValueOnce(new Error("store locked"));
  const text = await noteText({});
  expect(text).toContain("- unreadable (unreadable): store locked");
  expect(text).toContain(`- archived (archived): \`${archivedKey}\` is archived`);
  expect(text).toContain("a creating conversation with no stored chat type");
  expect(text).toContain(`- no-chat-type (no-chat-type): \`${PARENT}\``);
  expect(text).toContain(
    `- other (other): ${ownerTools} (the automation has no recorded requester)${nextStep}`,
  );
  expect(text?.split("\n").filter((line) => line.includes("main-"))).toEqual([
    "- main-removed (main-removed): `agent:main:dashboard:gone` was removed",
  ]);
  expect(text).not.toMatch(/broken|command-/);
  expect(mocks.note).toHaveBeenCalledWith(expect.any(String), "Cron");
  expect(mocks.readSession).toHaveBeenCalledWith(
    expect.objectContaining({ agentId: "main", sessionKey: PARENT, readConsistency: "latest" }),
  );
});

it.each([
  ["no roles", {}, false],
  [
    "catalog only",
    { gateway: { roles: { definitions: roleConfig.gateway!.roles!.definitions } } },
    false,
  ],
  ["enforced roles", roleConfig, true],
  [
    "identity scopes",
    { gateway: { auth: { identityScopes: { "owner@example.test": ["operator.admin"] } } } },
    true,
  ],
  [
    "an OpenClaw ID role catalog",
    {
      gateway: {
        openclawId: { enabled: true },
        roles: { definitions: roleConfig.gateway!.roles!.definitions },
      },
    },
    true,
  ],
] as const)("checks an unlinked channel requester with %s", async (_name, cfg, cannotVerify) => {
  mocks.jobs = [
    jobRow("channel", {
      toolsAllowProvenance: {
        version: 1,
        source: "authenticated-requester",
        channelRequester: { version: 1, channel: "telegram", accountId: "default", senderId: "42" },
      },
    }),
  ];
  const text = await noteText(cfg as OpenClawConfig);
  expect(text).toContain(ownerTools);
  expect(text?.includes(unverified)).toBe(cannotVerify);
});

it("reports an OpenClaw ID member's owner status as unverified when a role catalog has no default", async () => {
  mocks.jobs = [
    jobRow("member-requester", { createdActor: profileActor, sourceConversation: undefined }),
  ];
  mocks.profiles = new Map([
    ["profile-1", { role: "contractor", openclawIdAccountIds: ["acct-1"] }],
  ]);
  const text = await noteText({
    gateway: {
      openclawId: { enabled: true },
      roles: { definitions: roleConfig.gateway!.roles!.definitions },
    },
  });
  expect(text).toContain(ownerTools);
  expect(text).toContain(unverified);
  expect(text).not.toContain(notOwner);
});

it("does not treat a saved account link as membership when OpenClaw ID is disabled", async () => {
  mocks.jobs = [
    jobRow("account-link-disabled", { createdActor: profileActor, sourceConversation: undefined }),
  ];
  mocks.profiles = new Map([
    ["profile-1", { role: "contractor", openclawIdAccountIds: ["acct-1"] }],
  ]);
  const text = await noteText({
    gateway: { roles: { definitions: roleConfig.gateway!.roles!.definitions } },
  });
  expect(text).toBeNull();
});

it("enforces a member-only role catalog for an invited OpenClaw ID profile", async () => {
  mocks.jobs = [
    jobRow("invited-requester", { createdActor: profileActor, sourceConversation: undefined }),
  ];
  mocks.profiles = new Map([["profile-1", { role: "contractor", invitePlaceholder: true }]]);
  const text = await noteText({
    gateway: { roles: { definitions: roleConfig.gateway!.roles!.definitions } },
  });
  expect(text).toContain(ownerTools);
  expect(text).toContain(notOwner);
  expect(text).not.toContain(unverified);
});

it("keeps checking an OpenClaw ID member's role under a default-role catalog", async () => {
  mocks.jobs = [
    jobRow("member-default", { createdActor: profileActor, sourceConversation: undefined }),
  ];
  mocks.profiles = new Map([
    ["profile-1", { role: "contractor", openclawIdAccountIds: ["acct-1"] }],
  ]);
  const text = await noteText(roleConfig);
  expect(text).toContain(ownerTools);
  expect(text).toContain(notOwner);
  expect(text).not.toContain(unverified);
});
