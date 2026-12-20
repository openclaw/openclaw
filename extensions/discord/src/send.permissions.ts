import type {
  APIChannel,
  APIGuildForumChannel,
  APIGuild,
  APIGuildMember,
  APIRole,
  APITextChannel,
  APIThreadChannel,
} from "discord-api-types/v10";
import { ChannelType, PermissionFlagsBits, RESTJSONErrorCodes } from "discord-api-types/v10";
import { isDiscordThreadChannelType } from "./channel-type.js";
import { resolveDiscordRest } from "./client.js";
import { getGuild, getGuildMember } from "./internal/api.guild.js";
import { getChannel, getThreadMember } from "./internal/api.messages.js";
import { getCurrentUser } from "./internal/api.users.js";
import { DiscordError, type RequestClient } from "./internal/rest.js";
import type { DiscordPermissionsSummary, DiscordReactOpts } from "./send.types.js";

const PERMISSION_ENTRIES = Object.entries(PermissionFlagsBits).filter(
  ([, value]) => typeof value === "bigint",
);
const ALL_PERMISSIONS = PERMISSION_ENTRIES.reduce((acc, [, value]) => acc | value, 0n);
const ADMINISTRATOR_BIT = PermissionFlagsBits.Administrator;

function addPermissionBits(base: bigint, add?: string) {
  return base | BigInt(add || "0");
}

function removePermissionBits(base: bigint, deny?: string) {
  return base & ~BigInt(deny || "0");
}

function bitfieldToPermissions(bitfield: bigint) {
  return PERMISSION_ENTRIES.filter(([, value]) => (bitfield & value) === value)
    .map(([name]) => name)
    .toSorted();
}

function hasAdministrator(bitfield: bigint) {
  return (bitfield & ADMINISTRATOR_BIT) === ADMINISTRATOR_BIT;
}

function hasPermissionBit(bitfield: bigint, permission: bigint) {
  return (bitfield & permission) === permission;
}

async function fetchBotUserId(rest: RequestClient) {
  const me = await getCurrentUser(rest);
  if (!me?.id) {
    throw new Error("Failed to resolve bot user id");
  }
  return me.id;
}

function resolveMemberGuildPermissionBits(params: {
  guildId: string;
  roles: ReadonlyMap<string, APIRole>;
  member: Pick<APIGuildMember, "roles">;
}) {
  let permissions = addPermissionBits(0n, params.roles.get(params.guildId)?.permissions);
  for (const roleId of params.member.roles ?? []) {
    permissions = addPermissionBits(permissions, params.roles.get(roleId)?.permissions);
  }
  return permissions;
}

function rolesById(guild: Pick<APIGuild, "roles">) {
  return new Map<string, APIRole>((guild.roles ?? []).map((role) => [role.id, role]));
}

function rolePosition(role: Pick<APIRole, "position"> | undefined) {
  return typeof role?.position === "number" ? role.position : -1;
}

function highestMemberRolePosition(
  roles: ReadonlyMap<string, APIRole>,
  member: Pick<APIGuildMember, "roles">,
) {
  return Math.max(...(member.roles ?? []).map((roleId) => rolePosition(roles.get(roleId))), 0);
}

function resolveMemberChannelPermissionBits(params: {
  guildId: string;
  userId: string;
  guild: Pick<APIGuild, "id" | "roles">;
  member: Pick<APIGuildMember, "roles" | "communication_disabled_until">;
  channel: APIChannel;
  requireOverwrites?: boolean;
}) {
  let permissions = resolveMemberGuildPermissionBits({
    guildId: params.guildId,
    roles: rolesById(params.guild),
    member: params.member,
  });

  if (hasAdministrator(permissions)) {
    return ALL_PERMISSIONS;
  }

  const provided =
    "permission_overwrites" in params.channel ? params.channel.permission_overwrites : undefined;
  if (
    params.requireOverwrites &&
    (!Array.isArray(provided) || provided.some(({ id, allow, deny }) => !id || !allow || !deny))
  ) {
    throw new Error("Discord omitted private thread parent permissions.");
  }
  const overwrites = provided ?? [];
  for (const overwrite of overwrites) {
    if (overwrite.id === params.guildId) {
      permissions = removePermissionBits(permissions, overwrite.deny);
      permissions = addPermissionBits(permissions, overwrite.allow);
    }
  }
  let roleDeny = 0n;
  let roleAllow = 0n;
  for (const overwrite of overwrites) {
    if (params.member.roles?.includes(overwrite.id)) {
      roleDeny = addPermissionBits(roleDeny, overwrite.deny);
      roleAllow = addPermissionBits(roleAllow, overwrite.allow);
    }
  }
  permissions = (permissions & ~roleDeny) | roleAllow;
  for (const overwrite of overwrites) {
    if (overwrite.id === params.userId) {
      permissions = removePermissionBits(permissions, overwrite.deny);
      permissions = addPermissionBits(permissions, overwrite.allow);
    }
  }

  const until = params.member.communication_disabled_until;
  return !until || Date.parse(until) <= Date.now()
    ? permissions
    : permissions & (PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory);
}

async function resolveChannelPermissionSubject(rest: RequestClient, channel: APIChannel) {
  const channelType = "type" in channel ? channel.type : undefined;
  const parentId = "parent_id" in channel ? channel.parent_id : undefined;
  if (isDiscordThreadChannelType(channelType) && parentId) {
    return await getChannel(rest, parentId);
  }
  return channel;
}

const MISSING_MEMBER = Symbol("missingMember");

function missingMember(error: unknown): typeof MISSING_MEMBER {
  if (
    error instanceof DiscordError &&
    error.status === 404 &&
    error.discordCode === RESTJSONErrorCodes.UnknownMember
  ) {
    return MISSING_MEMBER;
  }
  throw error;
}

async function readGuildMembership(rest: RequestClient, guildId: string, userId: string) {
  const [guild, member] = await Promise.all([
    getGuild(rest, guildId),
    getGuildMember(rest, guildId, userId).catch(missingMember),
  ]);
  return member === MISSING_MEMBER ? null : { guild, member };
}

export async function fetchMemberGuildPermissionsDiscord(
  guildId: string,
  userId: string,
  opts: DiscordReactOpts,
): Promise<bigint | null> {
  const rest = resolveDiscordRest(opts);
  try {
    const membership = await readGuildMembership(rest, guildId, userId);
    if (!membership) {
      return null;
    }
    const { guild, member } = membership;
    if (guild.owner_id === userId) {
      return ALL_PERMISSIONS;
    }
    return resolveMemberGuildPermissionBits({ guildId, roles: rolesById(guild), member });
  } catch {
    return null;
  }
}

async function checkMemberChannelPermissions(
  guildId: string,
  channelId: string,
  userId: string,
  opts: DiscordReactOpts,
  check: (
    permissions: bigint,
    channel: APIChannel,
    rest: RequestClient,
  ) => boolean | Promise<boolean>,
): Promise<boolean> {
  const rest = resolveDiscordRest(opts);
  try {
    const channel = await getChannel(rest, channelId);
    const permissionChannel = await resolveChannelPermissionSubject(rest, channel);
    if (!("guild_id" in permissionChannel) || permissionChannel.guild_id !== guildId) {
      return false;
    }
    const membership = await readGuildMembership(rest, guildId, userId);
    if (!membership) {
      return false;
    }
    const { guild, member } = membership;
    if (guild.owner_id === userId) {
      return true;
    }
    return await check(
      resolveMemberChannelPermissionBits({
        guildId,
        userId,
        guild,
        member,
        channel: permissionChannel,
      }),
      channel,
      rest,
    );
  } catch {
    return false;
  }
}

async function canViewChannel(
  permissions: bigint,
  channel: Pick<APIChannel, "id" | "type">,
  rest: RequestClient,
  userId: string,
  verifyMembership = false,
): Promise<boolean> {
  if (!hasPermissionBit(permissions, PermissionFlagsBits.ViewChannel)) {
    return false;
  }
  if (
    channel.type === ChannelType.PrivateThread &&
    !hasPermissionBit(permissions, PermissionFlagsBits.ManageThreads)
  ) {
    const member = await getThreadMember(rest, channel.id, userId).catch(missingMember);
    if (member === MISSING_MEMBER) {
      return false;
    }
    if (verifyMembership && (member.id !== channel.id || member.user_id !== userId)) {
      throw new Error("Discord returned inconsistent private thread membership.");
    }
  }
  return true;
}

export async function canViewDiscordGuildChannel(
  guildId: string,
  channelId: string,
  userId: string,
  opts: DiscordReactOpts,
): Promise<boolean> {
  return checkMemberChannelPermissions(
    guildId,
    channelId,
    userId,
    opts,
    (permissions, channel, rest) => canViewChannel(permissions, channel, rest, userId),
  );
}

export function createDiscordPrivateThreadVisibility(
  guildId: string,
  userId: string,
  opts: DiscordReactOpts & { parent?: APIChannel },
) {
  const byParent = new Map<string, bigint>();
  let membership: Awaited<ReturnType<typeof readGuildMembership>> | undefined;
  let rest: RequestClient | undefined;
  return async (channelId: string, parentId: string): Promise<boolean> => {
    try {
      opts.callerSignal?.throwIfAborted();
      opts.signal?.throwIfAborted();
      if (membership === null) {
        return false;
      }
      rest ??= resolveDiscordRest(opts);
      let permissions = byParent.get(parentId);
      if (permissions === undefined) {
        const parent = opts.parent ?? (await getChannel(rest, parentId));
        if (
          parent.id !== parentId ||
          parent.type !== ChannelType.GuildText ||
          parent.guild_id !== guildId
        ) {
          throw new Error("Discord returned inconsistent private thread parent metadata.");
        }
        membership ??= await readGuildMembership(rest, guildId, userId);
        if (!membership) {
          return false;
        }
        const { guild, member } = membership;
        if (
          guild.id !== guildId ||
          member.user?.id !== userId ||
          !Array.isArray(guild.roles) ||
          !Array.isArray(member.roles)
        ) {
          throw new Error("Discord returned inconsistent guild membership.");
        }
        permissions =
          guild.owner_id === userId
            ? ALL_PERMISSIONS
            : resolveMemberChannelPermissionBits({
                guildId,
                userId,
                guild,
                member,
                channel: parent,
                requireOverwrites: true,
              });
        byParent.set(parentId, permissions);
      }
      return await canViewChannel(
        permissions,
        { id: channelId, type: ChannelType.PrivateThread },
        rest,
        userId,
        true,
      );
    } catch (error) {
      opts.callerSignal?.throwIfAborted();
      opts.signal?.throwIfAborted();
      throw new Error(
        "Discord could not verify thread visibility. Check the bot's access and retry this listing.",
        { cause: error },
      );
    }
  };
}

export async function fetchThreadForkPermissionsDiscord(
  guildId: string,
  source: APIThreadChannel,
  parent: APITextChannel | APIGuildForumChannel,
  userId: string,
  opts: DiscordReactOpts,
): Promise<{ requesterCanRead: boolean; botPermissions: string[] }> {
  opts.signal?.throwIfAborted();
  const rest = resolveDiscordRest(opts);
  const [guild, requester, botId] = await Promise.all([
    getGuild(rest, guildId),
    getGuildMember(rest, guildId, userId),
    fetchBotUserId(rest),
  ]);
  opts.signal?.throwIfAborted();
  const bot = await getGuildMember(rest, guildId, botId);
  opts.signal?.throwIfAborted();
  const requesterPermissions =
    guild.owner_id === userId
      ? ALL_PERMISSIONS
      : resolveMemberChannelPermissionBits({
          guildId,
          userId,
          guild,
          member: requester,
          channel: parent,
        });
  const requesterCanRead =
    hasPermissionBit(requesterPermissions, PermissionFlagsBits.ReadMessageHistory) &&
    (await canViewChannel(requesterPermissions, source, rest, userId).catch(() => false));
  opts.signal?.throwIfAborted();
  return {
    requesterCanRead,
    botPermissions: bitfieldToPermissions(
      resolveMemberChannelPermissionBits({
        guildId,
        userId: botId,
        guild,
        member: bot,
        channel: parent,
      }),
    ),
  };
}

export async function hasAnyChannelPermissionDiscord(
  guildId: string,
  channelId: string,
  userId: string,
  requiredPermissions: bigint[],
  opts: DiscordReactOpts,
): Promise<boolean> {
  return checkMemberChannelPermissions(
    guildId,
    channelId,
    userId,
    opts,
    (permissions, channel, rest) => {
      if (!requiredPermissions.some((permission) => hasPermissionBit(permissions, permission))) {
        return false;
      }
      // Parent overwrites can hide a thread without clearing ManageThreads.
      // Check visibility and private membership against the same permission snapshot.
      return (
        !isDiscordThreadChannelType(channel.type) ||
        canViewChannel(permissions, channel, rest, userId)
      );
    },
  );
}

export async function canManageGuildMemberRoleDiscord(
  guildId: string,
  senderUserId: string,
  targetUserId: string,
  roleId: string,
  opts: DiscordReactOpts,
  requirements?: { assignablePermissionCeiling?: boolean },
): Promise<boolean> {
  const rest = resolveDiscordRest(opts);
  try {
    const [guild, senderMember, targetMember] = await Promise.all([
      getGuild(rest, guildId),
      getGuildMember(rest, guildId, senderUserId),
      getGuildMember(rest, guildId, targetUserId),
    ]);
    if (guild.owner_id === senderUserId) {
      return true;
    }
    if (guild.owner_id === targetUserId) {
      return false;
    }

    const roles = rolesById(guild);
    const targetRole = roles.get(roleId);
    const targetRolePosition = rolePosition(targetRole);
    if (targetRolePosition < 0) {
      return false;
    }
    const senderPermissions = resolveMemberGuildPermissionBits({
      guildId,
      roles,
      member: senderMember,
    });
    if (
      requirements?.assignablePermissionCeiling &&
      !hasAdministrator(senderPermissions) &&
      (BigInt(targetRole?.permissions ?? "0") & ~senderPermissions) !== 0n
    ) {
      return false;
    }
    const senderHighestRolePosition = highestMemberRolePosition(roles, senderMember);
    if (senderHighestRolePosition <= targetRolePosition) {
      return false;
    }
    return senderHighestRolePosition > highestMemberRolePosition(roles, targetMember);
  } catch {
    return false;
  }
}

export async function canManageGuildRoleDiscord(
  guildId: string,
  senderUserId: string,
  roleId: string,
  opts: DiscordReactOpts,
): Promise<boolean | null> {
  const rest = resolveDiscordRest(opts);
  try {
    const [guild, senderMember] = await Promise.all([
      getGuild(rest, guildId),
      getGuildMember(rest, guildId, senderUserId),
    ]);
    const roles = rolesById(guild);
    const targetRole = roles.get(roleId);
    if (!targetRole) {
      return null;
    }
    if (guild.owner_id === senderUserId) {
      return true;
    }
    return highestMemberRolePosition(roles, senderMember) > rolePosition(targetRole);
  } catch {
    return false;
  }
}

async function hasGuildPermissionsDiscord(
  guildId: string,
  userId: string,
  requiredPermissions: bigint[],
  match: "some" | "every",
  opts: DiscordReactOpts,
): Promise<boolean> {
  const permissions = await fetchMemberGuildPermissionsDiscord(guildId, userId, opts);
  return (
    permissions !== null &&
    (hasAdministrator(permissions) ||
      requiredPermissions[match]((permission) => hasPermissionBit(permissions, permission)))
  );
}

export async function hasAnyGuildPermissionDiscord(
  guildId: string,
  userId: string,
  requiredPermissions: bigint[],
  opts: DiscordReactOpts,
): Promise<boolean> {
  return await hasGuildPermissionsDiscord(guildId, userId, requiredPermissions, "some", opts);
}

export async function hasAllGuildPermissionsDiscord(
  guildId: string,
  userId: string,
  requiredPermissions: bigint[],
  opts: DiscordReactOpts,
): Promise<boolean> {
  return await hasGuildPermissionsDiscord(guildId, userId, requiredPermissions, "every", opts);
}

export async function fetchChannelPermissionsDiscord(
  channelId: string,
  opts: DiscordReactOpts & { includeMessagePolicyContext?: boolean },
): Promise<DiscordPermissionsSummary> {
  opts.signal?.throwIfAborted();
  const rest = resolveDiscordRest(opts);
  const channel = await getChannel(rest, channelId);
  opts.signal?.throwIfAborted();
  const channelType = "type" in channel ? channel.type : undefined;
  const permissionChannel = await resolveChannelPermissionSubject(rest, channel);
  opts.signal?.throwIfAborted();
  const guildId = "guild_id" in permissionChannel ? permissionChannel.guild_id : undefined;
  if (!guildId) {
    return {
      channelId,
      permissions: [],
      raw: "0",
      isDm: true,
      channelType,
    };
  }

  const botId = await fetchBotUserId(rest);
  opts.signal?.throwIfAborted();
  const [guild, member] = await Promise.all([
    getGuild(rest, guildId),
    getGuildMember(rest, guildId, botId),
  ]);
  opts.signal?.throwIfAborted();

  const permissions = resolveMemberChannelPermissionBits({
    guildId,
    userId: botId,
    guild,
    member,
    channel: permissionChannel,
  });

  return {
    channelId,
    guildId,
    // Operator diagnostics need these facts; ordinary permission reads retain
    // their existing public response instead of exposing diagnostic context.
    ...(opts.includeMessagePolicyContext
      ? {
          channelName: "name" in channel ? (channel.name ?? undefined) : undefined,
          guildName: guild.name,
          parentId: isDiscordThreadChannelType(channelType) ? permissionChannel.id : undefined,
          parentName:
            isDiscordThreadChannelType(channelType) && "name" in permissionChannel
              ? (permissionChannel.name ?? undefined)
              : undefined,
          threadOwnerId: "owner_id" in channel ? channel.owner_id : undefined,
          botId,
        }
      : {}),
    permissions: bitfieldToPermissions(permissions),
    raw: permissions.toString(),
    isDm: false,
    channelType,
  };
}
