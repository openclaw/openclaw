import { createControlUiMockSessionRow as sessionRow } from "../ui/src/test-helpers/control-ui-mock-session-row.ts";

/** Sessions hub fixture: realistic work sessions across agents, people, groups and origins. */
function portrait(sky: string, ground: string, figure: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x2="0" y2="1"><stop offset="0" stop-color="${sky}"/><stop offset="1" stop-color="${ground}"/></linearGradient></defs><rect width="64" height="64" fill="url(#g)"/><circle cx="32" cy="26" r="11" fill="${figure}"/><path d="M10 64c2-14 11-21 22-21s20 7 22 21Z" fill="${figure}"/></svg>`;
}

export const SESSIONS_HUB_AVATAR_IMAGES: Readonly<Record<string, string>> = {
  "/avatar/lumen": portrait("#d9b48c", "#8a5f3f", "#3b2a20"),
  "/api/users/profile-priya/avatar": portrait("#d6ae86", "#93653f", "#42302a"),
  "/api/users/profile-maya/avatar": portrait("#9cc3d8", "#3f6d8a", "#1f3442"),
};

const AGENTS = [
  { id: "main", name: "Molty", emoji: "🦞", theme: "Your everyday coordinator" },
  {
    id: "lumen",
    name: "Lumen",
    emoji: "🎨",
    theme: "Designs and reviews interfaces",
    avatar: "/avatar/lumen",
  },
  { id: "scout", name: "Scout", emoji: "🔍", theme: "Finds answers and connects ideas" },
  { id: "beaker", name: "Beaker", emoji: "🧪", theme: "Investigates and fixes problems" },
  { id: "pine", name: "Pine", emoji: "🌲", theme: "Prepares releases and digests" },
  { id: "relay", name: "Relay", emoji: "📮", theme: "Handles channel inboxes" },
] as const;

const photo = (id: string) => ({
  avatarUrl: `/api/users/${id}/avatar`,
  identity: { type: "profile" as const, id },
});

const PEOPLE = {
  maya: { type: "human" as const, id: "profile-maya", label: "Maya", ...photo("profile-maya") },
  jonas: { type: "human" as const, id: "profile-jonas", label: "Jonas" },
  priya: { type: "human" as const, id: "profile-priya", label: "Priya", ...photo("profile-priya") },
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function worktree(branch: string) {
  return { id: "wt-" + branch.replaceAll("/", "-"), branch, repoRoot: "~/Code/openclaw" };
}

export const SESSIONS_HUB_ROLES = {
  design: {
    agents: ["lumen"],
    scopes: ["operator.sessions.write"],
    projects: ["carapace", "openclaw", "openclaw-ai"],
  },
  family: { agents: ["main"], scopes: ["operator.sessions.write"] },
  maintainers: {
    agents: ["beaker", "pine"],
    scopes: ["operator.sessions.write"],
    projects: ["clawhub", "openclaw"],
  },
  research: {
    agents: ["scout"],
    scopes: ["operator.sessions.write"],
    projects: ["clawhub", "openclaw"],
  },
};

const HOME = "/Users/maya";
const PROJECTS = [
  {
    id: "carapace",
    displayName: "carapace",
    repositoryIdentity: "openclaw/carapace",
    repoRoot: HOME + "/.openclaw/projects/carapace",
    source: "cloned",
  },
  {
    id: "clawhub",
    displayName: "clawhub",
    repositoryIdentity: "openclaw/clawhub",
    repoRoot: HOME + "/Code/clawhub",
    source: "registered",
  },
  {
    id: "openclaw",
    displayName: "openclaw",
    repositoryIdentity: "openclaw/openclaw",
    repoRoot: HOME + "/Code/openclaw",
    source: "registered",
  },
  {
    id: "openclaw-ai",
    displayName: "openclaw.ai",
    repositoryIdentity: "openclaw/openclaw.ai",
    repoRoot: HOME + "/.openclaw/projects/openclaw.ai",
    source: "cloned",
  },
  ...(["main", "lumen", "scout"] as const).map((agentId) => {
    const folder = agentId === "main" ? "workspace" : "workspace-" + agentId;
    return {
      id: "workspace:" + agentId,
      displayName: folder,
      repoRoot: HOME + "/.openclaw/" + folder,
      source: "workspace",
      agentId,
    };
  }),
] as const;

export function buildSessionsHubFixture(now: number) {
  const by = (person: keyof typeof PEOPLE) => ({
    createdActor: PEOPLE[person],
    owner: { actor: PEOPLE[person] },
  });
  const opus = {
    model: "claude-opus-5-5",
    modelProvider: "anthropic",
    modelDisplayName: "Claude Opus 5.5",
  };
  const sol = { model: "gpt-6.2-sol", modelProvider: "openai", modelDisplayName: "GPT-6.2 Sol" };
  const parentKey = "agent:lumen:ui-inventory";
  const sessions = [
    sessionRow(
      "agent:main:whatsapp:group:lisbon-trip",
      "Family trip to Lisbon: flights, stays and the dinner list",
      now - 12 * MINUTE,
      {
        kind: "group",
        channel: "whatsapp",
        category: "Personal",
        unread: true,
        ...by("jonas"),
      },
    ),
    sessionRow("agent:main:cron:morning-briefing", "Morning briefing", now - 2 * HOUR, {
      category: "Personal",
      createdVia: "cron",
      ...by("maya"),
    }),
    sessionRow(parentKey, "Control UI page inventory and interaction patterns", now - 4 * MINUTE, {
      category: "Design",
      worktree: worktree("design/control-ui-inventory"),
      status: "running",
      hasActiveRun: true,
      childSessions: [
        "agent:lumen:subagent:inventory-sessions",
        "agent:lumen:subagent:inventory-agents",
        "agent:lumen:subagent:inventory-channels",
      ],
      ...by("maya"),
    }),
    sessionRow(
      "agent:lumen:subagent:inventory-sessions",
      "Inventory Sessions, Activity and Workboard",
      now - 3 * MINUTE,
      {
        spawnedBy: parentKey,
        parentSessionKey: parentKey,
        ...opus,
        status: "running",
        hasActiveRun: true,
      },
    ),
    sessionRow(
      "agent:lumen:subagent:inventory-agents",
      "Inventory Agents, Automations and Skills",
      now - 9 * MINUTE,
      {
        spawnedBy: parentKey,
        parentSessionKey: parentKey,
        ...opus,
        status: "done",
        runtimeMs: 401_000,
      },
    ),
    sessionRow(
      "agent:lumen:subagent:inventory-channels",
      "Inventory Channels, Devices and Knowledge",
      now - 11 * MINUTE,
      {
        spawnedBy: parentKey,
        parentSessionKey: parentKey,
        ...sol,
        status: "failed",
      },
    ),
    sessionRow(
      "agent:scout:nav-labels",
      "Research journal: navigation labels and information architecture",
      now - 40 * MINUTE,
      {
        category: "Research",
        repository: { url: "https://github.com/openclaw/openclaw", branch: "research/nav-labels" },
        execNode: "linux-build-02",
        ...by("jonas"),
      },
    ),
    sessionRow(
      "agent:beaker:activity-reconnect",
      "Investigate inconsistent rows in activity after reconnect",
      now - HOUR,
      {
        category: "Operations",
        worktree: worktree("fix/activity-reconnect"),
        status: "failed",
        ...by("priya"),
      },
    ),
    sessionRow(
      "agent:lumen:changelog",
      "Prepare the design systems changelog for the next release",
      now - 2 * HOUR,
      {
        category: "Release",
        unread: true,
        ...by("maya"),
      },
    ),
    sessionRow(
      "agent:relay:discord:channel:support-escalations",
      "Triage #support-escalations for the week",
      now - 3 * HOUR,
      {
        kind: "group",
        channel: "discord",
        category: "Operations",
        ...by("priya"),
      },
    ),
    sessionRow(
      "agent:pine:cron:support-digest",
      "Weekly support digest: pairing, access and onboarding",
      now - 5 * HOUR,
      {
        category: "Release",
        createdVia: "cron",
      },
    ),
    sessionRow(
      "agent:lumen:notification-badges",
      "Audit notification badges across active and archived sessions",
      now - 20 * HOUR,
      {
        category: "Design",
        ...by("priya"),
      },
    ),
    sessionRow(
      "agent:beaker:empty-states",
      "Review empty state components for grouped lists",
      now - DAY - 2 * HOUR,
      {
        category: "Design",
        worktree: worktree("ui/empty-states"),
        ...by("jonas"),
      },
    ),
    sessionRow(
      "agent:scout:channel-accounts",
      "Compare channel account behavior in isolated environments",
      now - 3 * DAY,
      {
        category: "Research",
        execNode: "mac-mini-office",
        ...by("maya"),
      },
    ),
    sessionRow(
      "agent:main:config-migration",
      "Plan the migration for older workspace configs",
      now - 4 * DAY,
      {
        category: "Operations",
        ...by("priya"),
      },
    ),
    sessionRow(
      "agent:lumen:onboarding-credentials",
      "Desktop onboarding: simplify the credential choice screen",
      now - 5 * DAY,
      {
        category: "Design",
        worktree: worktree("design/onboarding-credentials"),
        ...by("jonas"),
      },
    ),
    // The agent's main chat exists in every install; it sits with older work.
    sessionRow("agent:main:main", "Molty", now - 9 * DAY, { isMain: true }),
  ];
  const checkout = (
    name: string,
    branch: string,
    repo: string,
    lastActiveAt: number,
    owner: { ownerKind: "session" | "workboard" | "manual"; ownerId?: string },
    extra: { removedAt?: number; cleanup?: { reason: string } } = {},
  ) => ({
    id: "wt-" + name,
    name,
    repoFingerprint: "a1b2c3d4e5f6" + String(repo.length).padStart(4, "0"),
    repoRoot: "/Users/demo/Code/" + repo,
    path: "/Users/demo/.openclaw/worktrees/" + repo + "/" + name,
    branch,
    baseRef: "origin/main",
    ...owner,
    createdAt: lastActiveAt - DAY,
    lastActiveAt,
    ...(extra.removedAt
      ? { removedAt: extra.removedAt, snapshotRef: "refs/openclaw/" + name }
      : {}),
    ...(extra.cleanup
      ? {
          cleanup: {
            state: "preserved" as const,
            reason: extra.cleanup.reason,
            attempts: 1,
            nextAttemptAt: null,
          },
        }
      : {}),
  });
  const session = (ownerId: string) => ({ ownerKind: "session" as const, ownerId });
  const worktrees = [
    checkout(
      "control-ui-inventory",
      "design/control-ui-inventory",
      "openclaw",
      now - MINUTE,
      session(parentKey),
    ),
    checkout(
      "nav-labels",
      "research/nav-labels",
      "openclaw",
      now - 40 * MINUTE,
      session("agent:scout:nav-labels"),
    ),
    checkout(
      "activity-reconnect",
      "fix/activity-reconnect",
      "openclaw",
      now - HOUR,
      session("agent:beaker:activity-reconnect"),
    ),
    checkout("wb-card-1187", "workboard/card-1187-search-ranking", "clawhub", now - 3 * HOUR, {
      ownerKind: "workboard",
      ownerId: "card-1187",
    }),
    checkout("release-2026-12", "release/2026.12", "openclaw", now - 19 * HOUR, {
      ownerKind: "manual",
    }),
    checkout(
      "gpui-shell-spike",
      "spike/gpui-shell",
      "openclaw",
      now - 2 * DAY,
      { ownerKind: "manual" },
      {
        cleanup: {
          reason:
            "Checkout preserved: nested-repository; move the nested repository out of the worktree.",
        },
      },
    ),
    checkout(
      "onboarding-credentials",
      "design/onboarding-credentials",
      "openclaw",
      now - 5 * DAY,
      session("agent:lumen:onboarding-credentials"),
      { removedAt: now - 4 * DAY },
    ),
    checkout(
      "site-hero",
      "design/site-hero",
      "openclaw.ai",
      now - 6 * DAY,
      { ownerKind: "manual" },
      { removedAt: now - 5 * DAY },
    ),
  ];
  return {
    agents: AGENTS,
    models: [opus, sol].map(({ model, modelDisplayName, modelProvider }) => ({
      id: model,
      name: modelDisplayName,
      provider: modelProvider,
      available: true,
    })),
    projects: PROJECTS,
    sessions,
    worktrees,
    owners: Object.values(PEOPLE),
    groups: ["Personal", "Design", "Research", "Operations", "Release"],
    pins: [
      "session:agent:main:whatsapp:group:lisbon-trip",
      "session:agent:main:cron:morning-briefing",
    ],
  };
}
