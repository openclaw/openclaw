import { DiscordError, RESTJSONErrorCodes, type Client } from "../internal/discord.js";
import { resolveDiscordOwnerAccess } from "../monitor/allow-list.js";
import { formatDiscordUserTag } from "../monitor/format.js";

type VoiceSpeakerIdentity = {
  id: string;
  label: string;
  name?: string;
  tag?: string;
  memberRoleIds: string[];
};

type VoiceSpeakerContext = VoiceSpeakerIdentity & {
  senderIsOwner: boolean;
};

export class DiscordVoiceSpeakerContextResolver {
  constructor(
    private readonly params: {
      client: Client;
      ownerAllowFrom?: string[];
    },
  ) {}

  async resolveContext(guildId: string, userId: string): Promise<VoiceSpeakerContext> {
    const identity = await this.resolveIdentity(guildId, userId);
    return {
      ...identity,
      senderIsOwner: resolveDiscordOwnerAccess({
        allowFrom: this.params.ownerAllowFrom,
        sender: identity,
        allowNameMatching: false,
      }).ownerAllowed,
    };
  }

  async resolvePolicyIdentity(guildId: string | undefined, userId: string) {
    const member = guildId
      ? await this.params.client.fetchMember(guildId, userId).catch((error: unknown) => {
          // A routed speaker need not belong to the destination guild. Other lookup failures
          // cannot establish which nickname-based tool policy applies.
          if (
            error instanceof DiscordError &&
            error.discordCode === RESTJSONErrorCodes.UnknownMember
          ) {
            return undefined;
          }
          throw error;
        })
      : undefined;
    const user = member?.user ?? (await this.params.client.fetchUser(userId));
    return {
      senderName: member?.nickname ?? user.globalName ?? user.username,
      senderUsername: user.username,
    };
  }

  async resolveIdentity(guildId: string, userId: string): Promise<VoiceSpeakerIdentity> {
    try {
      const member = await this.params.client.fetchMember(guildId, userId);
      const username = member.user?.username;
      return {
        id: userId,
        label: member.nickname ?? member.user?.globalName ?? username ?? userId,
        name: username,
        tag: member.user ? formatDiscordUserTag(member.user) : undefined,
        memberRoleIds: member.roles,
      };
    } catch {
      try {
        const user = await this.params.client.fetchUser(userId);
        const username = user.username;
        return {
          id: userId,
          label: user.globalName ?? username ?? userId,
          name: username,
          tag: formatDiscordUserTag(user),
          memberRoleIds: [],
        };
      } catch {
        return { id: userId, label: userId, memberRoleIds: [] };
      }
    }
  }
}
