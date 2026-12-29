export type MemoryFlushToolRunContext = {
  flushId: string;
  resolveUserMessageExcerpt?: (excerpt: string) => string | undefined;
  ownerPluginId: string;
  persistenceToolNames: readonly string[];
  lookupToolNames?: readonly string[];
  recordPersistenceToolSuccess: () => void;
};
