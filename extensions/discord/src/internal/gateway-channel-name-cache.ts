import { GatewayDispatchEvents, type GatewayDispatchPayload } from "discord-api-types/v10";

export class DiscordGatewayChannelNameCache {
  private readonly namesByGuild = new Map<string, Map<string, string>>();

  get(channelId: string): string | undefined {
    for (const names of this.namesByGuild.values()) {
      const name = names.get(channelId);
      if (name) {
        return name;
      }
    }
    return undefined;
  }

  apply(payload: GatewayDispatchPayload): void {
    switch (payload.t) {
      case GatewayDispatchEvents.Ready:
        this.namesByGuild.clear();
        return;
      case GatewayDispatchEvents.GuildCreate: {
        const guild = payload.d;
        if (guild.unavailable) {
          this.namesByGuild.delete(guild.id);
        } else {
          this.namesByGuild.set(
            guild.id,
            new Map((guild.channels ?? []).map((channel) => [channel.id, channel.name] as const)),
          );
        }
        return;
      }
      case GatewayDispatchEvents.GuildDelete:
        // Also sent when a server becomes unavailable. A new GUILD_CREATE brings its names back.
        this.namesByGuild.delete(payload.d.id);
        return;
      case GatewayDispatchEvents.ChannelCreate:
      case GatewayDispatchEvents.ChannelUpdate:
        this.namesByGuild.get(payload.d.guild_id)?.set(payload.d.id, payload.d.name);
        return;
      case GatewayDispatchEvents.ChannelDelete:
        this.namesByGuild.get(payload.d.guild_id)?.delete(payload.d.id);
        break;
      default:
    }
  }
}
