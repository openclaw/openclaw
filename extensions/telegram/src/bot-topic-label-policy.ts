type TopicLabelSession = {
  sessionId?: string;
  lifecycleRevision?: string;
  label?: string;
  displayName?: string;
  topicName?: string;
};

type TopicLabelMetadata = {
  name: string;
  nameRevision: number;
  isNameImplicit?: boolean;
  refinement?: {
    sessionId: string;
    lifecycleRevision?: string;
    generatedName: string;
    generatedNameRevision: number;
    implicitDisplayName?: string;
  };
};

/** Accept only a recorded Telegram-implicit or owned generated display mirror. */
export function hasSafeTelegramTopicDisplayName(
  entry: TopicLabelSession,
  metadata: TopicLabelMetadata | undefined,
): boolean {
  const display = entry.displayName?.trim();
  if (!display) {
    return true;
  }
  if (!metadata || entry.topicName !== metadata.name) {
    return false;
  }
  if (metadata.isNameImplicit && display === metadata.name) {
    return true;
  }
  const state = metadata.refinement;
  return Boolean(
    state &&
    state.sessionId === entry.sessionId &&
    state.lifecycleRevision === entry.lifecycleRevision &&
    state.generatedName === metadata.name &&
    state.generatedNameRevision === metadata.nameRevision &&
    (display === state.generatedName || display === state.implicitDisplayName),
  );
}

export function canGenerateTelegramTopicLabel(
  entry: TopicLabelSession | undefined,
  topicName: string | undefined,
  implicitName?: string,
  hasObservedTopic = false,
): boolean {
  return (
    !entry?.label?.trim() &&
    (!entry?.displayName?.trim() ||
      Boolean(
        hasObservedTopic &&
        implicitName &&
        entry.displayName === implicitName &&
        entry.topicName === implicitName,
      )) &&
    Boolean(hasObservedTopic && implicitName && topicName === implicitName)
  );
}

export function isCurrentTelegramTopicLabelSession(
  previous: TopicLabelSession | undefined,
  current: TopicLabelSession | undefined,
): boolean {
  return Boolean(
    previous?.sessionId &&
    current?.sessionId === previous.sessionId &&
    current.lifecycleRevision === previous.lifecycleRevision &&
    current.topicName === previous.topicName &&
    current.displayName === previous.displayName &&
    current.label === previous.label &&
    !current.label?.trim(),
  );
}
