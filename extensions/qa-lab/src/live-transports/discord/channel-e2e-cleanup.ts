import { renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { DiscordApiError, requestDiscord } from "@openclaw/discord/api.js";
import { z } from "zod";
import type { DiscordE2eChannel } from "./channel-e2e-doctor.js";
import type { DiscordE2eNativeMessage } from "./channel-e2e-recorder.js";
import type { DiscordQaRuntimeEnv } from "./discord-live.runtime.js";

const snowflake = z.string().regex(/^\d{17,20}$/u);
const cleanupReceiptsSchema = z.object({
  guildId: snowflake,
  channelId: snowflake,
  driverId: snowflake,
  sutId: snowflake,
  messages: z.array(
    z.strictObject({ id: snowflake, channelId: snowflake, actor: z.enum(["driver", "sut"]) }),
  ),
  threads: z.array(snowflake),
  unresolvedOperations: z.array(z.uuid()),
});
export type DiscordCleanupReceipts = z.infer<typeof cleanupReceiptsSchema>;

export function writeDiscordCleanupReceipts(file: string, receipts: DiscordCleanupReceipts) {
  const next = `${file}.next`;
  writeFileSync(next, JSON.stringify(receipts), { mode: 0o600 });
  renameSync(next, file);
}

type CleanupRequest = <T>(
  route: string,
  options?: { method?: string; body?: unknown; token?: string },
) => Promise<T>;

export async function cleanDiscordOwnedObjects(params: {
  env: DiscordQaRuntimeEnv;
  receipts: Pick<DiscordCleanupReceipts, "threads" | "messages">;
  reactions?: Iterable<{ channelId: string; messageId: string; emoji: string }>;
  canDeleteThreads: boolean;
  request: CleanupRequest;
}) {
  const { env, receipts, request } = params;
  const failures: unknown[] = [];
  const remove = async (route: string, method: string, body?: unknown, token?: string) => {
    try {
      await request(route, { method, body, token });
      return "removed";
    } catch (error) {
      if (error instanceof DiscordApiError && error.status === 404) {
        return "already-absent";
      }
      failures.push(error);
      return "failed";
    }
  };
  for (const { channelId, messageId, emoji } of params.reactions ?? []) {
    await remove(
      `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`,
      "DELETE",
    );
  }
  // Remove thread messages before parent anchors, then dispose only receipt-owned threads.
  const messages = receipts.messages.toSorted(
    (a, b) => Number(a.channelId === env.channelId) - Number(b.channelId === env.channelId),
  );
  for (const message of messages) {
    await remove(
      messageRoute(message.channelId, message.id),
      "DELETE",
      undefined,
      message.actor === "sut" ? env.sutBotToken : env.driverBotToken,
    );
  }
  const action = params.canDeleteThreads ? "delete" : "archive";
  const threadDispositions = [];
  for (const threadId of receipts.threads) {
    const result = params.canDeleteThreads
      ? await remove(`/channels/${threadId}`, "DELETE")
      : await remove(`/channels/${threadId}`, "PATCH", { archived: true });
    threadDispositions.push({ threadId, action, result });
  }
  return { failures, threadDispositions };
}

function messageRoute(channelId: string, id: string) {
  return `/channels/${channelId}/messages/${id}`;
}

type CleanupThread = DiscordE2eChannel & {
  owner_id?: string;
  thread_metadata?: { archived: boolean };
};

export async function recoverDiscordChannelE2eCleanup(
  receiptFile: string,
  env: DiscordQaRuntimeEnv,
) {
  const receipts = cleanupReceiptsSchema.parse(JSON.parse(await readFile(receiptFile, "utf8")));
  if (
    receipts.guildId !== env.guildId ||
    receipts.channelId !== env.channelId ||
    receipts.sutId !== env.sutApplicationId ||
    receipts.driverId === receipts.sutId
  ) {
    throw new Error("Discord cleanup receipts do not match the original QA fixture");
  }
  const request: CleanupRequest = (route, { token = env.driverBotToken, ...options } = {}) =>
    requestDiscord(route, token, {
      ...options,
      timeoutMs: 15_000,
      retry: { attempts: 1 },
    });
  const read = async <T>(route: string, token?: string) => {
    try {
      return await request<T>(route, { token });
    } catch (error) {
      if (!(error instanceof DiscordApiError && error.status === 404)) {
        throw error;
      }
      return undefined;
    }
  };
  for (const [id, token] of [
    [receipts.driverId, env.driverBotToken],
    [receipts.sutId, env.sutBotToken],
  ] as const) {
    const bot = await request<{ id: string; bot?: boolean }>("/users/@me", { token });
    requireFields(bot, { id, bot: true });
  }
  const parent = await request<DiscordE2eChannel>(`/channels/${env.channelId}`);
  requireFields(parent, { id: env.channelId, guild_id: env.guildId, type: 0 });
  const threads = new Set<string>();
  const openThreads = [];
  for (const id of receipts.threads) {
    const thread = await read<CleanupThread>(`/channels/${id}`);
    if (!thread) {
      continue;
    }
    requireFields(thread, {
      id,
      parent_id: env.channelId,
      guild_id: env.guildId,
      type: 11,
      owner_id: receipts.driverId,
    });
    threads.add(id);
    if (!thread.thread_metadata?.archived) {
      openThreads.push(id);
    }
  }
  const messages = [];
  for (const message of receipts.messages) {
    const { id, channelId, actor } = message;
    if (channelId !== env.channelId && !receipts.threads.includes(channelId)) {
      throw new Error("Discord cleanup refuses a message outside the receipt-owned channels");
    }
    const sut = actor === "sut";
    const actual = await read<DiscordE2eNativeMessage>(
      messageRoute(channelId, id),
      sut ? env.sutBotToken : env.driverBotToken,
    );
    if (actual) {
      if (
        actual.id !== id ||
        actual.channel_id !== channelId ||
        actual.author?.id !== (sut ? receipts.sutId : receipts.driverId) ||
        (channelId !== env.channelId && !threads.has(channelId))
      ) {
        throw new Error("Discord cleanup refuses a message with a different author or channel");
      }
      messages.push(message);
    }
  }
  const { failures, threadDispositions } = await cleanDiscordOwnedObjects({
    env,
    receipts: { messages, threads: openThreads },
    // Message deletion removes its reactions. Archive threads to retain unreceipted activity.
    canDeleteThreads: false,
    request,
  });
  if (receipts.unresolvedOperations.length) {
    failures.push(
      new Error(
        "Discord receipts contain ambiguous writes; reconcile them without resending or sweeping",
      ),
    );
  }
  if (failures.length) {
    throw new AggregateError(failures, "Discord cleanup incomplete; retain the private receipts");
  }
  return {
    messagesAbsent: receipts.messages.length,
    threadDispositions: receipts.threads.map((id) =>
      !threads.has(id) ||
      threadDispositions.some((entry) => entry.threadId === id && entry.result === "already-absent")
        ? "absent"
        : "archived",
    ),
  };
}

function requireFields<T extends object>(value: T, expected: Partial<T>) {
  if (!Object.entries(expected).every(([field, match]) => Reflect.get(value, field) === match)) {
    throw new Error("Discord cleanup refuses an object with a different author or channel");
  }
}
