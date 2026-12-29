/** Provider-attested source facts for one live inbound request, not an authorization grant. */
export type VerifiedDiscordRequesterSource = Readonly<{
  version: 1;
  provider: "discord";
  accountId: string;
  senderId: string;
  channelId: string;
  guildId: string;
  /** Exact Discord API channel type, not OpenClaw's normalized chat kind. */
  channelType: number;
}>;

/** Match the exact admitted requester, not the normalized destination or a saved sender. */
export function bindVerifiedDiscordRequesterSource(params: {
  source?: VerifiedDiscordRequesterSource;
  trigger?: string;
  provider?: string;
  accountId?: string;
  senderId?: string;
  nativeChannelId?: string;
  liveDispatch: boolean;
}): VerifiedDiscordRequesterSource | undefined {
  const { source } = params;
  if (
    !params.liveDispatch ||
    params.trigger !== "user" ||
    params.provider !== "discord" ||
    source?.version !== 1 ||
    source.provider !== params.provider ||
    source.accountId !== params.accountId ||
    source.senderId !== params.senderId ||
    source.channelId !== params.nativeChannelId
  ) {
    return undefined;
  }
  return source;
}

/** One attempt owns the facts. Before it attaches, or after it loses custody, disclose nothing. */
export function createVerifiedDiscordSourceScope(source: VerifiedDiscordRequesterSource) {
  const snapshot = Object.freeze({ ...source });
  let isCurrent: (() => boolean) | undefined;
  let closed = false;
  return {
    attach(checkCurrent: () => boolean) {
      if (!closed && !isCurrent) {
        isCurrent = checkCurrent;
      }
    },
    read: () => (!closed && isCurrent?.() ? snapshot : undefined),
    close() {
      closed = true;
      isCurrent = undefined;
    },
  };
}

export type VerifiedDiscordSourceScope = ReturnType<typeof createVerifiedDiscordSourceScope>;
