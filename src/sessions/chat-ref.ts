declare const chatRefBrand: unique symbol;

export type ChatRef = Readonly<{ agentId: string; storePath: string; sessionKey: string }> & {
  readonly [chatRefBrand]: true;
};

export function chatRef(value: {
  agentId: string;
  storePath: string;
  sessionKey: string;
}): ChatRef {
  const address = Object.freeze({
    agentId: value.agentId,
    storePath: value.storePath,
    sessionKey: value.sessionKey,
  });
  // SAFETY: the brand marks a value built here from exactly these three fields.
  return address as ChatRef;
}
