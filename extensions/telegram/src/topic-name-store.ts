export type TelegramTopicNameSource = "automatic" | "created" | "explicit" | "quoted";

export type TopicEntry = {
  name?: string;
  nameSource?: TelegramTopicNameSource;
  creatorUserId?: number;
  iconColor?: number;
  iconCustomEmojiId?: string;
  closed?: boolean;
  hidden?: boolean;
  observedAt?: number;
  botUserId?: number;
  observedByBotId?: number;
  topicEndpoint?: string;
  contentRevision?: string;
  updatedAt: number;
};

export type CachedTopic = TopicEntry & { retiredOn?: string[] };
