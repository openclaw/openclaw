import type { RuntimeLogger } from "openclaw/plugin-sdk/core";
import type { z } from "zod";
import type { resolveTeamReportsConfig, TeamReportsConfig } from "./config.js";
import type { reportDocumentSchema, summaryDocumentSchema } from "./store-schema.js";

export type { Period, PeriodDescriptor } from "./periods.js";

export type ActivityWindow = { sinceMs: number; untilMs: number };

export type ActivityEntry<T> = { key: string; value: T };

export type Person = NonNullable<TeamReportsConfig["people"]>[number];

export type Roster = {
  members: Person[];
  byLogin: Map<string, Person>;
  byDiscordId: Map<string, Person>;
};

export type GithubItemKind = GithubItem["kind"];

export type GithubItem = PersonReport["github"]["items"][number];

export type GithubCounts = ReportDocument["totals"]["github"];

export type DiscordMessage = {
  channelId: string;
  channelName: string;
  parentChannelId: string;
  authorId: string;
  authorIsBot: boolean;
  atMs: number;
  content: string;
};

export type PersonReport = ReportDocument["members"][number];

export type OtherActor = ReportDocument["otherActors"][number];

export type SourceStatus = ReportDocument["sources"]["github"];

export type ReportDocument = z.infer<typeof reportDocumentSchema>;

export type SummaryDocument = z.infer<typeof summaryDocumentSchema>;

export type SourceRuntime = {
  requestTimeoutMs?: number;
  logger: RuntimeLogger;
};

export type GithubSourceConfig = Awaited<ReturnType<typeof resolveTeamReportsConfig>>["github"];

export type DiscordSourceConfig = NonNullable<
  Awaited<ReturnType<typeof resolveTeamReportsConfig>>["discord"]
>;

export interface GithubSource {
  loadRoster(config: GithubSourceConfig): Promise<{ people: Person[]; status: SourceStatus }>;
  collect(
    config: GithubSourceConfig,
    window: ActivityWindow,
    roster: Roster,
    emit: (entries: ActivityEntry<GithubItem>[]) => Promise<void>,
  ): Promise<SourceStatus>;
}

export interface DiscordSource {
  collect(
    config: DiscordSourceConfig,
    window: ActivityWindow,
    emit: (entries: ActivityEntry<DiscordMessage>[]) => Promise<void>,
  ): Promise<SourceStatus>;
}
