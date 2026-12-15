import type { IconName } from "./ui-icons.js";

export type BuiltInScribeId =
  | "claim-consolidation"
  | "conversations"
  | "granola"
  | "mail"
  | "memory"
  | "notion"
  | "slack";
export type ScribeId = string;
export type ScribeMode = "once" | "ongoing";
export type ConversationScope = "active" | "all";
export type ConversationSince = "30d" | "90d" | "all" | "today";
export type MemorySource = "memory-md" | "daily-notes" | "dreams";
export type GranolaMeetings = "mine" | "all";
export type GranolaSince = "7d" | "30d" | "today";
export type NotionCoverage = "edited" | "created";
export type NotionSince = "7d" | "30d" | "today";
export type SlackSince = "7d" | "30d" | "today";
export type MailSince = "7d" | "30d" | "today";
export type ReviewSchedule = typeof REVIEW_WEEKLY_SCHEDULE | typeof REVIEW_NIGHTLY_SCHEDULE;

export type SuppliedChoice = { value: string; label: string; words: string };

export type SuppliedSetting = {
  id: string;
  label: string;
  line: string;
  choices: readonly SuppliedChoice[];
  default: string;
};

export type SuppliedScribe = {
  plugin: string;
  blurb: string;
  work: string;
  counts: string;
  schedule: string;
  settings: readonly SuppliedSetting[];
  tools: readonly string[];
};

export type ScribeOptions = {
  "claim-consolidation": { schedule: ReviewSchedule };
  conversations: { scope: ConversationScope; since: ConversationSince; schedule?: string };
  granola: { meetings: GranolaMeetings; since: GranolaSince; schedule?: string };
  mail: { since: MailSince; sent: boolean; schedule?: string };
  memory: { sources: MemorySource[] };
  notion: { coverage: NotionCoverage; since: NotionSince; schedule?: string };
  slack: { since: SlackSince; userToken: boolean; dms: boolean; schedule?: string };
};

export type SuppliedOptions = { choices: Record<string, string>; schedule?: string };
export type AnyScribeOptions = ScribeOptions[BuiltInScribeId] | SuppliedOptions;

export type ScribeSetup<Id extends ScribeId = ScribeId> = {
  scribe: Id;
  mode: ScribeMode;
  options: Id extends BuiltInScribeId ? ScribeOptions[Id] : AnyScribeOptions;
  timezone: string;
  definition?: ScribeDefinition;
};

export type ScribePlugin = {
  id: string;
  name: string;
  catalogPath: string;
  channel?: { id: string; accountPath: string };
  checkedByRun?: string;
};

export type ScribeDefinition = {
  id: ScribeId;
  title: string;
  skill: string;
  icon: IconName;
  tone: "blue" | "teal" | "green" | "amber";
  plugin?: ScribePlugin;
  modes: readonly ScribeMode[];
  requiredTools?: { core: readonly string[]; knowledge: readonly string[] };
  supplied?: SuppliedScribe;
  drafted?: {
    agentId: string;
    pluginId?: string;
    clawhub?: { slug: string; registry: string };
    source: string;
    skills: readonly { name: string; file: string }[];
    tools: readonly { id: string; description: string }[];
  };
  unavailable?: { plugin?: string; retired?: boolean };
};

export const CONVERSATIONS_SCHEDULE = "0 4 * * *";
export const GRANOLA_SCHEDULE = "0 10,14,18 * * 1-5";
export const SLACK_SCHEDULE = "30 9,13,17 * * 1-5";
export const MAIL_SCHEDULE = "0 8,12,16 * * 1-5";
export const NOTION_SCHEDULE = "0 6 * * *";
export const REVIEW_WEEKLY_SCHEDULE = "45 3 * * 0";
export const REVIEW_NIGHTLY_SCHEDULE = "45 3 * * *";

export const SCRIBES: readonly ScribeDefinition[] = [
  {
    id: "claim-consolidation",
    title: "Knowledge Consolidation",
    skill: "knowledge-claim-consolidation",
    icon: "link",
    tone: "blue",
    modes: ["ongoing"],
    requiredTools: {
      core: ["skills_read"],
      knowledge: [
        "knowledge_status",
        "knowledge_ontology",
        "knowledge_records",
        "knowledge_grep",
        "knowledge_record",
        "knowledge_annotate",
        "knowledge_supersede",
        "knowledge_withdraw",
        "knowledge_edit_body",
        "knowledge_extract_section",
        "knowledge_save_page",
        "knowledge_verify",
      ],
    },
  },
  {
    id: "conversations",
    requiredTools: {
      core: ["skills_read", "sessions_list", "sessions_history"],
      knowledge: [
        "knowledge_status",
        "knowledge_plan_conversations",
        "knowledge_finish_conversation",
      ],
    },
    title: "Learn from conversations",
    skill: "knowledge-ingest",
    icon: "messageSquare",
    tone: "teal",
    modes: ["ongoing", "once"],
  },
  {
    id: "granola",
    title: "Learn from Granola",
    skill: "knowledge-meeting-ingest",
    icon: "calendarClock",
    tone: "green",
    plugin: { id: "granola", name: "Granola", catalogPath: "openclaw/granola" },
    modes: ["ongoing", "once"],
  },
  {
    id: "mail",
    title: "Learn from Mail",
    skill: "knowledge-source-ingest",
    icon: "mail",
    tone: "amber",
    plugin: {
      id: "composio",
      name: "Composio",
      catalogPath: "composio/composio",
      checkedByRun: "the Composio CLI's sign-in and its Gmail link",
    },
    modes: ["ongoing", "once"],
  },
  {
    id: "memory",
    requiredTools: {
      core: ["skills_read", "read"],
      knowledge: ["knowledge_status", "knowledge_memory_import_progress"],
    },
    title: "Learn from Memory",
    skill: "knowledge-ingest",
    icon: "brain",
    tone: "amber",
    modes: ["once"],
  },
  {
    id: "notion",
    title: "Learn from Notion",
    skill: "knowledge-source-ingest",
    icon: "fileText",
    tone: "teal",
    plugin: { id: "notion", name: "Notion", catalogPath: "openclaw/notion" },
    modes: ["ongoing", "once"],
  },
  {
    id: "slack",
    title: "Learn from Slack",
    skill: "knowledge-source-ingest",
    icon: "hash",
    tone: "blue",
    plugin: {
      id: "slack",
      name: "Slack",
      catalogPath: "openclaw/slack",
      channel: { id: "slack", accountPath: "settings/channels" },
    },
    modes: ["ongoing", "once"],
  },
];

const isBuiltIn = (id: string): id is BuiltInScribeId => SCRIBES.some((scribe) => scribe.id === id);

export const DRAFT_WORKFLOW_TOOLS = {
  status: "knowledge_status",
  checkpoint: "knowledge_scribe_checkpoint",
  grep: "knowledge_grep",
  ontology: "knowledge_ontology",
  attach: "knowledge_attach",
  createClaim: "knowledge_create_claim",
  verify: "knowledge_verify",
} as const;

export const DRAFTED_TOOLS = Object.values(DRAFT_WORKFLOW_TOOLS).toSorted();

export const SCRIBE_NAME = /^[a-z][a-z0-9-]{0,47}$/;
export const PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const SCRIBE_ID = /^([a-z0-9][a-z0-9._-]{0,63}:)?[a-z][a-z0-9-]{0,47}$/;
export const scribeById = (id: string) => SCRIBES.find((scribe) => scribe.id === id);
export const scribeLabel = (scribe: ScribeDefinition) =>
  scribe.supplied ? `Scribe · ${scribe.id} · ${scribe.title}` : `Scribe · ${scribe.title}`;
export const AUTOMATION_PREFIX = "Knowledge scribe · ";
export const suppliedDescription = (skill: string, plugin: string) =>
  `Follows the ${skill} skill from ${plugin}.`;
export const SUPPLIED_DESCRIPTION = /^Follows the (\S+) skill from (.+)\.$/;
export const scribeAutomationName = (scribe: ScribeDefinition) =>
  `${AUTOMATION_PREFIX}${scribe.title}`;
export const scribeDeclarationKey = (id: ScribeId) => `knowledge:scribe:${id}`;
export const SCRIBE_SESSION_TARGET = "current";
export const setupIdempotencyKey = (id: ScribeId, sessionKey: string, attempt: string) =>
  `knowledge:scribe:${id}:${sessionKey}:${attempt}`;

export function defaultOptions<Id extends BuiltInScribeId>(id: Id): ScribeOptions[Id];
export function defaultOptions(scribe: ScribeDefinition): AnyScribeOptions;
export function defaultOptions(ref: BuiltInScribeId | ScribeDefinition): AnyScribeOptions {
  if (typeof ref !== "string") {
    return ref.supplied || !isBuiltIn(ref.id)
      ? suppliedDefaults(ref.supplied)
      : defaultOptions(ref.id);
  }
  const id = ref;
  const defaults: ScribeOptions = {
    "claim-consolidation": { schedule: REVIEW_WEEKLY_SCHEDULE },
    conversations: { scope: "active", since: "30d", schedule: CONVERSATIONS_SCHEDULE },
    granola: { meetings: "mine", since: "7d", schedule: GRANOLA_SCHEDULE },
    mail: { since: "7d", sent: true, schedule: MAIL_SCHEDULE },
    memory: { sources: ["memory-md", "daily-notes"] },
    notion: { coverage: "edited", since: "7d", schedule: NOTION_SCHEDULE },
    slack: { since: "7d", userToken: false, dms: false, schedule: SLACK_SCHEDULE },
  };
  return defaults[id];
}

export function suppliedDefaults(supplied: SuppliedScribe | undefined): SuppliedOptions {
  return {
    choices: Object.fromEntries(
      (supplied?.settings ?? []).map((setting) => [setting.id, setting.default]),
    ),
    ...(supplied && { schedule: supplied.schedule }),
  };
}

export function scribeSetup<Id extends ScribeId>(
  id: Id,
  mode: ScribeMode,
  options: ScribeSetup<Id>["options"],
  timezone = Intl.DateTimeFormat().resolvedOptions().timeZone,
): ScribeSetup<Id> {
  const opts =
    mode === "once" && "schedule" in options ? { ...options, schedule: undefined } : options;
  return { scribe: id, mode, options: opts, timezone };
}

export const ongoingSetup = (
  scribe: ScribeDefinition,
  options: AnyScribeOptions,
  timezone = Intl.DateTimeFormat().resolvedOptions().timeZone,
): ScribeSetup => ({ scribe: scribe.id, mode: "ongoing", options, timezone, definition: scribe });

const SCHEDULE_WORDS: Record<string, string> = {
  [REVIEW_WEEKLY_SCHEDULE]: "weekly, Sundays at 3:45 AM",
  [REVIEW_NIGHTLY_SCHEDULE]: "nightly at 3:45 AM",
  [CONVERSATIONS_SCHEDULE]: "daily at 4:00 AM",
  [GRANOLA_SCHEDULE]: "weekdays at 10:00 AM, 2:00 PM and 6:00 PM",
  [SLACK_SCHEDULE]: "weekdays at 9:30 AM, 1:30 PM and 5:30 PM",
  [MAIL_SCHEDULE]: "weekdays at 8:00 AM, 12:00 PM and 4:00 PM",
  [NOTION_SCHEDULE]: "daily at 6:00 AM",
};
const SINCE_WORDS: Record<ConversationSince, string> = {
  "30d": "from the last 30 days",
  "90d": "from the last 90 days",
  all: "from any time",
  today: "from today on (new conversations only)",
};
const GRANOLA_SINCE_WORDS: Record<GranolaSince, string> = {
  "7d": "from the last 7 days",
  "30d": "from the last 30 days",
  today: "from today on (new meetings only)",
};
const GRANOLA_MEETING_WORDS: Record<GranolaMeetings, string> = {
  mine: "the owner's (recorded by them or with them invited)",
  all: "every meeting the Granola account can read, including notes others shared",
};
const SLACK_SINCE_WORDS: Record<SlackSince, string> = {
  "7d": "from the last 7 days",
  "30d": "from the last 30 days",
  today: "from today on (new messages only)",
};
const MAIL_SINCE_WORDS: Record<MailSince, string> = {
  "7d": "from the last 7 days",
  "30d": "from the last 30 days",
  today: "from today on (new mail only)",
};
const MAIL_SENT_WORDS = {
  off: "list only threads with mail the owner received; the owner's replies in them are still read.",
  on: "also list threads with mail the owner sent, so their own requests and promises are read.",
} as const;
const NOTION_SINCE_WORDS: Record<NotionSince, string> = {
  "7d": "from the last 7 days",
  "30d": "from the last 30 days",
  today: "from today on",
};
const NOTION_COVERAGE_WORDS: Record<NotionCoverage, string> = {
  edited:
    "pages the owner edited (needs a Notion Business or Enterprise plan; on another plan, stop and say so)",
  created:
    "pages the owner created, chosen by the owner (misses pages others created that the owner only edited)",
};
const SLACK_USER_TOKEN_WORDS = {
  off: "not used; read only channels the Slack bot is a member of.",
  on: "also read every channel the owner's Slack user token can access, when one is configured.",
} as const;
const SLACK_DM_WORDS = {
  off: "skipped.",
  on: "included.",
} as const;
const MEMORY_WORDS: Record<MemorySource, string> = {
  "memory-md": "MEMORY.md",
  "daily-notes": "daily notes (memory/YYYY-MM-DD.md) and reset notes (memory/YYYY-MM-DD-slug.md)",
  dreams: "the Dreaming diary (DREAMS.md)",
};

export const SCHEDULE_CHOICES: Partial<Record<ScribeId, readonly string[]>> = {
  "claim-consolidation": [REVIEW_WEEKLY_SCHEDULE, REVIEW_NIGHTLY_SCHEDULE],
  conversations: [CONVERSATIONS_SCHEDULE],
  granola: [GRANOLA_SCHEDULE],
  mail: [MAIL_SCHEDULE],
  notion: [NOTION_SCHEDULE],
};
export const scheduleWords = (expr: string): string | undefined => SCHEDULE_WORDS[expr];

export const listWords = (items: string[]) =>
  items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : (items[0] ?? "none");

const CONSOLIDATION_AMOUNTS: Record<ReviewSchedule, { timelines: number; pages: number }> = {
  [REVIEW_WEEKLY_SCHEDULE]: { timelines: 15, pages: 6 },
  [REVIEW_NIGHTLY_SCHEDULE]: { timelines: 10, pages: 5 },
};
const GRANOLA_MEETINGS_PER_RUN = 4;
const SLACK_CHANNELS_PER_RUN = 6;
const MAIL_THREADS_PER_RUN = 10;
const MAIL_TRIAGE_PER_RUN = 80;
const NOTION_CONNECTION = "notion";
const NOTION_PAGES_PER_RUN = 8;
const NOTION_FETCHES_PER_RUN = 40;
const EACH_RUN = "Each run:";

function workSettings(setup: ScribeSetup, wording = CURRENT_WORDING, amounts = true) {
  const { options } = setup;
  const supplied = setup.definition?.supplied;
  if (supplied) {
    const choices = "choices" in options ? options.choices : {};
    return supplied.settings.map((setting) => {
      const value = choices[setting.id] ?? setting.default;
      const words = setting.choices.find((option) => option.value === value)?.words ?? value;
      return `${setting.line}: ${words}.`;
    });
  }
  const scheduled = amounts && wording.amounts && setup.mode === "ongoing";
  if ("scope" in options) {
    const which = options.scope === "all" ? "active and archived" : "active only";
    return [`Conversations: ${which}, ${SINCE_WORDS[options.since] ?? options.since}.`];
  }
  if ("meetings" in options) {
    const since = GRANOLA_SINCE_WORDS[options.since] ?? options.since;
    return [
      `Granola meetings: ${GRANOLA_MEETING_WORDS[options.meetings]}, ${since}.`,
      ...(scheduled ? [`${EACH_RUN} ingest ${GRANOLA_MEETINGS_PER_RUN} meetings.`] : []),
    ];
  }
  if ("sources" in options) {
    return [`Memory sources: ${listWords(options.sources.map((source) => MEMORY_WORDS[source]))}.`];
  }
  if ("sent" in options) {
    return [
      `Gmail threads: the Gmail account linked in Composio, ${MAIL_SINCE_WORDS[options.since] ?? options.since}, leaving out promotions, social and forums mail.`,
      `Sent mail: ${MAIL_SENT_WORDS[options.sent ? "on" : "off"]}`,
      ...(scheduled
        ? [
            `${EACH_RUN} ingest ${MAIL_THREADS_PER_RUN} threads, triaging at most ${MAIL_TRIAGE_PER_RUN}.`,
          ]
        : []),
    ];
  }
  if ("userToken" in options) {
    return [
      `Slack channels: every channel the Slack bot is a member of, ${SLACK_SINCE_WORDS[options.since] ?? options.since}.`,
      `Slack user token: ${SLACK_USER_TOKEN_WORDS[options.userToken ? "on" : "off"]}`,
      `Direct messages and group DMs: ${SLACK_DM_WORDS[options.dms ? "on" : "off"]}`,
      ...(scheduled
        ? [`${EACH_RUN} ingest ${SLACK_CHANNELS_PER_RUN} channels with new messages.`]
        : []),
    ];
  }
  if ("choices" in options) {
    return [];
  }
  if ("coverage" in options) {
    return [
      `Notion connection: the MCP server named ${NOTION_CONNECTION} (the Notion plugin's account).`,
      `Notion pages: ${NOTION_COVERAGE_WORDS[options.coverage]}, ${NOTION_SINCE_WORDS[options.since] ?? options.since}.`,
      ...(scheduled
        ? [
            `${EACH_RUN} ingest ${NOTION_PAGES_PER_RUN} pages, fetching at most ${NOTION_FETCHES_PER_RUN}.`,
          ]
        : []),
    ];
  }
  const amount = scheduled ? CONSOLIDATION_AMOUNTS[options.schedule] : undefined;
  return amount
    ? [`${EACH_RUN} retire ${amount.timelines} written Timelines and review ${amount.pages} pages.`]
    : [];
}

const PURPOSE: Record<BuiltInScribeId, string> = {
  "claim-consolidation":
    "This scribe keeps Knowledge consolidated: it files each claim that names no page on the right page (creating pages for subjects that deserve one), retires duplicates and replaced claims, retires written Timelines, and reviews a few pages each run, folding outcomes into page State.",
  conversations:
    "This scribe reads the owner's conversations and saves the decisions, preferences, commitments and lessons in them to Knowledge.",
  granola:
    "This scribe reads the owner's Granola meetings through the Granola plugin and turns each one into a meeting page, updated people and project pages, and the decisions and commitments in it.",
  mail: "This scribe reads the owner's Gmail, read-only, through the Composio CLI, decides which threads are worth remembering (with the agent's decision model when one is set), and saves their decisions, commitments in both directions and news to Knowledge, keeping the people and projects in them up to date.",
  memory:
    "This scribe brings what Memory already knows into Knowledge. Memory itself is left as it is.",
  notion:
    "This scribe reads the owner's Notion pages, read-only, through one Notion connection of this Gateway (the settings name it; a connection belongs to the Gateway, not to one person), and saves the decisions, commitments and project state in them to Knowledge, keeping the people and projects in them up to date.",
  slack:
    "This scribe reads Slack channels through the Slack plugin's message actions and saves the decisions, commitments and project news discussed there to Knowledge, keeping the people and projects in them up to date.",
};

const WORK: Record<BuiltInScribeId, string> = {
  "claim-consolidation":
    'Follow every step of the "Scribe runs" section of the knowledge-claim-consolidation skill: link and retire unlinked claims, retire written Timelines, and review pages. Do each step even when no claim is left to link.',
  conversations:
    'Follow "Learn from conversations" in the "Scribe runs" section of the knowledge-ingest skill, for the conversations in the settings.',
  granola:
    'Follow "Learn from Granola" in the "Scribe runs" section of the knowledge-meeting-ingest skill, for the Granola meetings in the settings.',
  mail: 'Follow "Learn from Mail" in the "Scribe runs" section of the knowledge-source-ingest skill, for the Gmail threads in the settings. Read Gmail only through the skill\'s gmail-read.mjs script; never send, draft, label, archive or delete mail.',
  memory:
    'Start with knowledge_memory_import_progress using {"operation":"check"}. This tool enforces access and lists the selected workspace files and hashes. Follow its nextAction for each pending source and nextCursor for additional pages. Save each source with its returned path, hash, verbatim excerpt and the facts from that source. Use "Learn from Memory" in the knowledge-ingest skill for details. Leave the originals unchanged.',
  notion:
    'Follow "Learn from Notion" in the "Scribe runs" section of the knowledge-source-ingest skill, for the Notion connection and pages in the settings. Read Notion only with that connection\'s notion-get-self, notion-get-tool-access, notion-search and notion-fetch tools; never create, edit, move, comment on or delete anything in Notion.',
  slack:
    'Follow "Learn from Slack" in the "Scribe runs" section of the knowledge-source-ingest skill, for the Slack channels in the settings. Never post, react or change anything in Slack.',
};

const COUNTS: Record<BuiltInScribeId, string> = {
  "claim-consolidation":
    "claims examined, linked, superseded, withdrawn and left; Timelines retired and left; pages reviewed, changed and left unchanged",
  conversations: "conversations learned and skipped, claims and pages written",
  granola:
    "meetings ingested, already in Knowledge, left pending and without a transcript, pages and claims written",
  mail: "threads listed, left out by the prefilter, triaged, skipped, ingested and left for a later run, pages and claims written",
  memory: "files read, items saved, already known and skipped",
  notion:
    "pages listed, already read, left out, ingested, failed and left for a later run, days listed only in part, pages and claims written",
  slack:
    "channels read, channels left for a later run, messages read, discussions ingested, pages and claims written",
};

const ownText = (
  table: Record<BuiltInScribeId, string>,
  part: "work" | "counts",
  scribe: ScribeDefinition,
) => (isBuiltIn(scribe.id) ? table[scribe.id] : (scribe.supplied?.[part] ?? ""));

const UNATTENDED = "Don't ask questions: nobody is watching this turn.";

type RunWording = {
  access: string;
  work?: Partial<Record<ScribeId, string>>;
  counts?: Partial<Record<ScribeId, string>>;
  rules?: Partial<Record<ScribeId, string>>;
  amounts?: true;
};

const ACCESS_UNPROVISIONED = `Call ${DRAFT_WORKFLOW_TOOLS.status}. Go on when the scope is private and writes are enabled, or the store is unprovisioned (a vault that was never written reports writes off until its first write). Otherwise stop: this conversation lacks the owner's private Knowledge access.`;
const ACCESS_NEVER_WRITTEN = `Call ${DRAFT_WORKFLOW_TOOLS.status}. Go on when the scope is private and writes are enabled; a never-written store reports "unprovisioned" and is created by your first Knowledge call. Otherwise stop: this conversation lacks the owner's private Knowledge access.`;
const CLAIMS_ONLY = {
  work: {
    "claim-consolidation":
      'Follow the "Scribe runs" section of the knowledge-claim-consolidation skill: consolidate every claim that names no page until none is left to decide.',
  },
  counts: { "claim-consolidation": "claims examined, linked, superseded, withdrawn and left" },
};
const GRANOLA_ATTENTION = {
  rules: {
    granola:
      "If meetings are left pending and none was ingested, and nothing outside this run held them back (still recording, no transcript yet, or verification that still fails after a fix attempt), end with `Scribe status: needs attention — <why>` instead.",
  },
};

const RUN_WORDINGS: readonly RunWording[] = [
  { access: ACCESS_UNPROVISIONED, ...CLAIMS_ONLY },
  { access: ACCESS_NEVER_WRITTEN, ...CLAIMS_ONLY },
  { access: ACCESS_NEVER_WRITTEN },
  { access: ACCESS_NEVER_WRITTEN, ...GRANOLA_ATTENTION },
  { access: ACCESS_NEVER_WRITTEN, ...GRANOLA_ATTENTION, amounts: true },
  {
    access: ACCESS_NEVER_WRITTEN,
    amounts: true,
    ...GRANOLA_ATTENTION,
    work: {
      conversations:
        'Read references/learning.md from the knowledge-ingest skill with skills_read. The skill is a document, not a tool to execute. List the sources in the settings with sessions_list. Submit those eligible rows to knowledge_plan_conversations (even an empty list) before reading. Process each returned pending key with sessions_history. "No session found" skips only that key: immediately read the next pending key. For readable messages call knowledge_finish_conversation with their source key, last processed timestamp, and excerpt-backed lessons. Its published receipt saves the lessons and checkpoint together. Do not finish while any readable window lacks its checkpoint.',
    },
  },
  {
    access: ACCESS_NEVER_WRITTEN,
    amounts: true,
    work: {
      conversations:
        "Read references/learning.md from the knowledge-ingest skill with skills_read; it is a document, not a tool. List the selected sources with sessions_list and submit every eligible page to knowledge_plan_conversations, even an empty list. Read each pending key with sessions_history using conversationOnly: true and offset pagination. Follow the skill for bounded recovery of narrowed or clipped pages. A missing or still-incomplete source leaves its checkpoint unchanged; continue the other pending keys. Only a completely read window may call knowledge_finish_conversation with its source key, last processed timestamp and excerpt-backed lessons. Its published receipt saves lessons and checkpoint together.",
    },
    counts: {
      conversations: "conversations learned, skipped and incomplete, claims and pages written",
    },
    rules: {
      ...GRANOLA_ATTENTION.rules,
      conversations:
        "Incomplete history is not a failed step. Finish the other pending sources before ending. If any history remains incomplete after the skill's bounded retry, keep its checkpoint unchanged and end with `Scribe status: needs attention — <counts and incomplete history needs a later retry>` instead of on or done. Do not include source identifiers or content.",
    },
  },
];

const wordingParts = (scribe: ScribeDefinition, wording: RunWording) => [
  wording.access,
  wording.work?.[scribe.id] ?? ownText(WORK, "work", scribe),
  wording.counts?.[scribe.id] ?? ownText(COUNTS, "counts", scribe),
  wording.rules?.[scribe.id] ?? "",
];
const CURRENT_WORDING = RUN_WORDINGS.at(-1)!;

const accessStep = (fix: string, wording = CURRENT_WORDING) => `${wording.access} ${fix}`;

const endStep = (state: "on" | "done", what: string) =>
  `End your reply with one line: \`Scribe status: ${state} — <${what}>\`.`;
const FAILED =
  "If a step fails, stop and end with `Scribe status: failed — <why>` instead. The status line is shown outside the vault: give counts, never vault content.";

const numbered = (steps: string[]) =>
  steps.map((step, i) => `${i + 1}. ${step.replaceAll("\n", "\n   ")}`);

export function runPrompt(setup: ScribeSetup, wording = CURRENT_WORDING, amounts = true) {
  const scribe = setup.definition ?? scribeById(setup.scribe)!;
  const settings = workSettings(setup, wording, amounts);
  return [
    `Scheduled run of the Knowledge scribe "${scribe.title}". ${UNATTENDED}`,
    ...(settings.length ? ["", "Settings:", ...settings.map((line) => `- ${line}`)] : []),
    "",
    "Steps:",
    ...numbered([
      accessStep("A repair from the Scribes page fixes it.", wording),
      `${wording.work?.[scribe.id] ?? ownText(WORK, "work", scribe)} This run can't change automations: if its setup looks broken, say a repair is needed.`,
      endStep(
        "on",
        `one sentence with counts: ${wording.counts?.[scribe.id] ?? ownText(COUNTS, "counts", scribe)}`,
      ),
    ]),
    "",
    FAILED,
    ...(wording.rules?.[scribe.id] ? ["", wording.rules[scribe.id]!] : []),
  ].join("\n");
}

export function setupPrompt(setup: ScribeSetup) {
  const scribe = setup.definition ?? scribeById(setup.scribe)!;
  return [
    `Run the Knowledge scribe "${scribe.title}" once, in this conversation. ${UNATTENDED}`,
    "",
    `${isBuiltIn(scribe.id) ? PURPOSE[scribe.id] : ""} The ${scribe.skill} skill does the work.`,
    "",
    "Settings:",
    ...[
      scribe.id === "memory"
        ? "Runs once. Gateway restart recovery continues eligible turns. Nothing is scheduled."
        : "Runs once, now, in this turn. Nothing is scheduled.",
      ...workSettings(setup),
    ].map((line) => `- ${line}`),
    "",
    "Steps:",
    ...numbered([
      ...(scribe.id === "memory"
        ? []
        : [accessStep("Starting the scribe again from the Scribes page fixes it.")]),
      CURRENT_WORDING.work?.[scribe.id] ?? ownText(WORK, "work", scribe),
      endStep("done", `one sentence with counts: ${ownText(COUNTS, "counts", scribe)}`),
    ]),
    "",
    FAILED,
    ...(CURRENT_WORDING.rules?.[scribe.id] ? ["", CURRENT_WORDING.rules[scribe.id]!] : []),
  ].join("\n");
}

const choicesOf = <K extends string>(table: Record<K, unknown>) =>
  // SAFETY: `table` is a Record<K, …> literal, so its own keys are exactly K.
  Object.keys(table) as K[];

const EDITABLE_SETTINGS: ReadonlySet<ScribeId> = new Set([
  "conversations",
  "granola",
  "mail",
  "notion",
  "slack",
]);
export const hasEditableSettings = (scribe: ScribeDefinition) =>
  EDITABLE_SETTINGS.has(scribe.id) || Boolean(scribe.supplied?.settings.length);

export function settingsSummary(options: AnyScribeOptions, scribe?: ScribeDefinition) {
  if ("choices" in options) {
    const labels = (scribe?.supplied?.settings ?? []).map(
      (setting) =>
        setting.choices.find((option) => option.value === options.choices[setting.id])?.label,
    );
    return labels.filter(Boolean).join(", ") || undefined;
  }
  if ("scope" in options) {
    return options.scope === "all" ? "Active and archived conversations" : "Active conversations";
  }
  if ("meetings" in options) {
    return options.meetings === "all" ? "Every meeting you can read" : "Your meetings";
  }
  if ("sent" in options) {
    return options.sent ? "Mail you received and sent" : "Mail you received";
  }
  if ("coverage" in options) {
    return options.coverage === "created"
      ? "Pages you created (misses pages others created that you only edited)"
      : "Pages you edited (Business or Enterprise plan)";
  }
  if ("userToken" in options) {
    return [
      options.userToken ? "Bot and user token channels" : "Bot channels",
      options.dms ? "direct messages included" : "no direct messages",
    ].join(", ");
  }
  return undefined;
}

function settingsChoices(scribe: ScribeDefinition): AnyScribeOptions[] {
  const { id, supplied } = scribe;
  if (supplied) {
    return supplied.settings
      .reduce<Record<string, string>[]>(
        (combos, setting) =>
          combos.flatMap((combo) =>
            setting.choices.map((option) => ({ ...combo, [setting.id]: option.value })),
          ),
        [{}],
      )
      .map((choices) => ({ choices }));
  }
  if (id === "conversations") {
    return (["active", "all"] as const).flatMap((scope) =>
      choicesOf(SINCE_WORDS).map((since) => ({ scope, since })),
    );
  }
  if (id === "granola") {
    return choicesOf(GRANOLA_MEETING_WORDS).flatMap((meetings) =>
      choicesOf(GRANOLA_SINCE_WORDS).map((since) => ({ meetings, since })),
    );
  }
  if (id === "mail") {
    return choicesOf(MAIL_SINCE_WORDS).flatMap((since) =>
      [true, false].map((sent) => ({ since, sent })),
    );
  }
  if (id === "notion") {
    return choicesOf(NOTION_COVERAGE_WORDS).flatMap((coverage) =>
      choicesOf(NOTION_SINCE_WORDS).map((since) => ({ coverage, since })),
    );
  }
  if (id === "slack") {
    return choicesOf(SLACK_SINCE_WORDS).flatMap((since) =>
      [false, true].flatMap((userToken) => [false, true].map((dms) => ({ since, userToken, dms }))),
    );
  }
  if (id === "claim-consolidation") {
    return choicesOf(CONSOLIDATION_AMOUNTS).map((schedule) => ({ schedule }));
  }
  return [defaultOptions(scribe)];
}

export type RunMessageCheck =
  | { state: "current"; options: AnyScribeOptions }
  | { state: "outdated"; current: string; options: AnyScribeOptions }
  | { state: "custom" }
  | {
      state: "differs";
      current: string;
      toolsAllow?: readonly string[];
      options?: AnyScribeOptions;
    };

export type RunSchedule = { kind: string; expr?: string };

export function checkRunMessage(
  ref: ScribeId | ScribeDefinition,
  message: string,
  schedule?: RunSchedule,
): RunMessageCheck {
  const scribe = typeof ref === "string" ? scribeById(ref)! : ref;
  const { id } = scribe;
  const all = settingsChoices(scribe);
  const expr = schedule?.kind === "cron" ? schedule.expr : undefined;
  const scheduled =
    expr === undefined
      ? undefined
      : all.find((options) => "schedule" in options && options.schedule === expr);
  const choices = scheduled ? [scheduled, ...all.filter((options) => options !== scheduled)] : all;
  const custom =
    schedule !== undefined &&
    (schedule.kind !== "cron" || (schedule.expr !== undefined && !scheduled));
  const amounts = !(id === "claim-consolidation" && custom);
  const generate = (options: AnyScribeOptions, wording?: RunWording) =>
    runPrompt(ongoingSetup(scribe, options, "UTC"), wording, amounts);
  const earlier = scribe.supplied ? [] : RUN_WORDINGS.slice(0, -1);
  for (const options of choices) {
    if (message === generate(options)) {
      return { state: "current", options };
    }
    if (earlier.some((wording) => message === generate(options, wording))) {
      return { state: "outdated", current: generate(options), options };
    }
  }
  if (scribe.supplied) {
    const block =
      message
        .split("\n\n")
        .find((part) => part.startsWith("Settings:\n"))
        ?.split("\n") ?? [];
    const named = choices.find((options) => {
      let at = 0;
      return workSettings(ongoingSetup(scribe, options), {
        access: CURRENT_WORDING.access,
      }).every((line) => (at = block.indexOf(`- ${line}`, at) + 1) > 0);
    });
    return { state: "differs", current: generate(named ?? defaultOptions(scribe)) };
  }
  const current = wordingParts(scribe, CURRENT_WORDING);
  const replaced = earlier.some((wording) =>
    wordingParts(scribe, wording).some(
      (text, part) =>
        text !== "" &&
        text !== current[part] &&
        message.includes(text) &&
        !message.includes(current[part]!),
    ),
  );
  const named = choices.find((options) =>
    workSettings(ongoingSetup(scribe, options), { access: CURRENT_WORDING.access }).every((line) =>
      message.includes(`- ${line}`),
    ),
  );
  const target = named ?? scheduled ?? defaultOptions(scribe);
  const missingAmount =
    message.includes(current[1]!) &&
    !message.includes(`- ${EACH_RUN}`) &&
    workSettings(ongoingSetup(scribe, target), CURRENT_WORDING, amounts).some((line) =>
      line.startsWith(EACH_RUN),
    );
  if (!replaced && !missingAmount) {
    return { state: "custom" };
  }
  return { state: "differs", current: generate(target) };
}

export function rescheduledRunMessage(
  id: ScribeId,
  message: string,
  from: RunSchedule,
  to: RunSchedule,
) {
  if (id !== "claim-consolidation") {
    return message;
  }
  const state = checkRunMessage(id, message, from).state;
  if (state !== "current" && state !== "outdated") {
    return message;
  }
  const options = settingsChoices(scribeById(id)!).find(
    (choice) => to.kind === "cron" && "schedule" in choice && choice.schedule === to.expr,
  );
  return runPrompt(
    { scribe: id, mode: "ongoing", options: options ?? defaultOptions(id), timezone: "UTC" },
    CURRENT_WORDING,
    options !== undefined,
  );
}
