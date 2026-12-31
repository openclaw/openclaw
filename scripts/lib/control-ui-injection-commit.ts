type InjectionPane = HTMLElement & {
  sessionKey: string;
  transcriptLoading?: boolean;
  updateComplete: Promise<unknown>;
  state?: {
    chatMessages: unknown[];
    client: unknown;
    connectionEpoch: number;
    connected?: boolean;
  };
};

export function createControlUiInjectionCommitOwner(expectedSessionKey: string) {
  const pane = document.querySelector<InjectionPane>(
    "openclaw-chat-pane.chat-pane-cache__pane--active:not([inert])",
  );
  const state = pane?.state;
  if (
    !pane ||
    pane.sessionKey !== expectedSessionKey ||
    !state?.client ||
    state.connected !== true ||
    typeof state.connectionEpoch !== "number"
  ) {
    throw new Error("Injection has no current pane owner");
  }
  const paneClient = state.client;
  const epoch = state.connectionEpoch;
  const assertCurrent = () => {
    if (
      !pane.isConnected ||
      pane !==
        document.querySelector("openclaw-chat-pane.chat-pane-cache__pane--active:not([inert])") ||
      pane.state !== state ||
      state.client !== paneClient ||
      state.connectionEpoch !== epoch ||
      state.connected !== true ||
      pane.sessionKey !== expectedSessionKey
    ) {
      throw new Error("Injection pane owner changed before persistence settled");
    }
  };
  let commitMessages: unknown[] | undefined;
  let commitSettled = false;
  let commitFailed = false;
  let commitError: unknown;
  const isReady = (messageId: string, sequence: number) =>
    pane.transcriptLoading === false &&
    state.chatMessages.some((message) => {
      const metadata = (message as { __openclaw?: { id?: unknown; seq?: unknown } } | null)?.[
        "__openclaw"
      ];
      return metadata?.id === messageId && metadata.seq === sequence;
    });
  const assertPublication = (messageId: string, sequence: number) => {
    assertCurrent();
    if (state.chatMessages !== commitMessages || !isReady(messageId, sequence)) {
      throw new Error("Injection history publication changed before commit was observed");
    }
  };
  // Playwright treats a returned Promise as truthy; its polling predicate must stay synchronous.
  const isCommitted = (messageId: string, sequence: number) => {
    if (!commitFailed) {
      try {
        assertCurrent();
        if (!commitMessages) {
          if (!isReady(messageId, sequence)) {
            return false;
          }
          // ChatState preserves the assigned array: bind this commit to its ready publication.
          commitMessages = state.chatMessages;
          Promise.resolve(pane.updateComplete).then(
            () => {
              try {
                assertPublication(messageId, sequence);
                commitSettled = true;
              } catch (error) {
                commitFailed = true;
                commitError = error;
              }
            },
            (error: unknown) => {
              commitFailed = true;
              commitError = error;
            },
          );
        } else {
          assertPublication(messageId, sequence);
        }
      } catch (error) {
        commitFailed = true;
        commitError = error;
      }
    }
    if (commitFailed) {
      throw new Error("Injection commit fence failed", { cause: commitError });
    }
    return commitSettled;
  };
  return { assertCurrent, isCommitted };
}
