type TopicLabelSession = {
  sessionId?: string;
  lifecycleRevision?: string;
  label?: string;
  displayName?: string;
  topicName?: string;
};

export function canGenerateTelegramTopicLabel(
  entry: TopicLabelSession | undefined,
  topicName: string | undefined,
  implicitName?: string,
  hasObservedTopic = false,
): boolean {
  return (
    !entry?.label?.trim() &&
    !entry?.displayName?.trim() &&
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
    !current.label?.trim() &&
    !current.displayName?.trim(),
  );
}
