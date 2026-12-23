export const CHAT_WORK_CONTEXT_LIMITS = {
  page: 64,
  title: 96,
  sessionKey: 192,
  sessionId: 64,
  agentId: 64,
  workspace: 224,
  file: 224,
  selection: 640,
} as const;

export const CHAT_WORK_CONTEXT_DETAIL_LIMITS = { fields: 4, key: 32, value: 128 } as const;

export type ChatWorkContext = {
  page: string;
  automatic?: boolean;
  detail?: Readonly<Record<string, string>>;
} & Partial<Record<Exclude<keyof typeof CHAT_WORK_CONTEXT_LIMITS, "page">, string>>;
