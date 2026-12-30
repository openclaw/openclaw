type MSTeamsActivity = {
  type: string;
  id?: string;
  timestamp?: string;
  localTimestamp?: string;
  channelId?: string;
  from?: { id?: string; name?: string; aadObjectId?: string; role?: string };
  conversation?: {
    id?: string;
    conversationType?: string;
    tenantId?: string;
    name?: string;
    isGroup?: boolean;
  };
  recipient?: { id?: string; name?: string; isTargeted?: boolean };
  text?: string;
  textFormat?: string;
  locale?: string;
  serviceUrl?: string;
  channelData?: {
    team?: { id?: string; aadGroupId?: string; name?: string };
    channel?: { id?: string; name?: string };
    tenant?: { id?: string };
    [key: string]: unknown;
  };
  attachments?: Array<{
    contentType?: string;
    contentUrl?: string;
    content?: unknown;
    name?: string;
    thumbnailUrl?: string;
  }>;
  entities?: Array<Record<string, unknown>>;
  value?: unknown;
  name?: string;
  membersAdded?: Array<{ id?: string; name?: string }>;
  membersRemoved?: Array<{ id?: string; name?: string }>;
  reactionsAdded?: Array<{ type?: string }>;
  reactionsRemoved?: Array<{ type?: string }>;
  replyToId?: string;
  [key: string]: unknown;
};

type MSTeamsActivityParams = { type?: string; [key: string]: unknown };
export type MSTeamsActivityLike = MSTeamsActivityParams | string;

type MSTeamsStreamer = {
  emit(activity: MSTeamsActivityParams | string): void;
  update(text: string): void;
  clearText(): void;
  close(): Promise<unknown>;
  readonly canceled: boolean;
};

export type MSTeamsTurnContext = {
  activity: MSTeamsActivity;
  sendActivity: (activity: MSTeamsActivityLike) => Promise<unknown>;
  updateActivity: (activity: MSTeamsActivityParams) => Promise<{ id?: string } | void>;
  getTeamDetails?: (teamId: string) => Promise<{ aadGroupId?: string }>;
  stream?: MSTeamsStreamer;
};
