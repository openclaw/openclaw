import { renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { DiscordApiError, requestDiscord } from "@openclaw/discord/api.js";
import { z } from "zod";
import type { DiscordE2eChannel } from "./channel-e2e-doctor.js";
import type { DiscordE2eNativeMessage } from "./channel-e2e-recorder.js";
import type { DiscordQaRuntimeEnv } from "./discord-live.runtime.js";

const snowflake = z.string().regex(/^\d{17,20}$/u);
const cleanupReceiptsSchema = z.strictObject({
  guildId: snowflake,
  channelId: snowflake,
  driverId: snowflake,
  sutId: snowflake,
  messages: z.array(
    z.strictObject({ id: snowflake, channelId: snowflake, actor: z.enum(["driver", "sut"]) }),
  ),
  threads: z.array(snowflake),
  reactions: z.array(
    z.strictObject({ messageId: snowflake, channelId: snowflake, emoji: z.string().min(1) }),
  ),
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
  receipts: DiscordCleanupReceipts;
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
  for (const { channelId, messageId, emoji } of receipts.reactions) {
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

export async function recoverDiscordChannelE2eCleanup(params: {
  receiptFile: string;
  env: DiscordQaRuntimeEnv;
  assertActive: () => void;
}) {
  const { env } = params;
  const receipts = cleanupReceiptsSchema.parse(
    JSON.parse(await readFile(params.receiptFile, "utf8")),
  );
  if (
    receipts.guildId !== env.guildId ||
    receipts.channelId !== env.channelId ||
    receipts.sutId !== env.sutApplicationId ||
    receipts.driverId === receipts.sutId
  ) {
    throw new Error("Discord cleanup receipts do not match the original QA fixture");
  }
  const request: CleanupRequest = async <T>(
    route: string,
    options?: Parameters<CleanupRequest>[1],
  ) => {
    params.assertActive();
    const result = await requestDiscord<T>(route, options?.token ?? env.driverBotToken, {
      method: options?.method,
      body: options?.body,
      timeoutMs: 15_000,
      retry: { attempts: 1 },
    });
    params.assertActive();
    return result;
  };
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
    const identity = await request<{ id: string; bot?: boolean }>("/users/@me", { token });
    const parent = await request<DiscordE2eChannel>(`/channels/${env.channelId}`, { token });
    if (
      identity.id !== id ||
      !identity.bot ||
      parent.id !== env.channelId ||
      parent.guild_id !== env.guildId ||
      parent.type !== 0
    ) {
      throw new Error("Discord cleanup requires the original two bots and guild text channel");
    }
  }
  const threads = new Map<string, CleanupThread | undefined>();
  for (const threadId of receipts.threads) {
    const thread = await read<CleanupThread>(`/channels/${threadId}`);
    if (
      thread &&
      (thread.id !== threadId ||
        thread.parent_id !== env.channelId ||
        thread.guild_id !== env.guildId ||
        thread.type !== 11 ||
        thread.owner_id !== receipts.driverId)
    ) {
      throw new Error("Discord cleanup refuses a thread outside the original driver and parent");
    }
    threads.set(threadId, thread);
  }
  const present = new Set<string>();
  const readOwnedMessage = ({ id, channelId, actor }: DiscordCleanupReceipts["messages"][number]) =>
    read<DiscordE2eNativeMessage>(
      messageRoute(channelId, id),
      actor === "sut" ? env.sutBotToken : env.driverBotToken,
    );
  for (const message of receipts.messages) {
    if (message.channelId !== env.channelId && !threads.has(message.channelId)) {
      throw new Error("Discord cleanup refuses a message outside the receipt-owned channels");
    }
    const value = await readOwnedMessage(message);
    if (value) {
      if (
        value.id !== message.id ||
        value.channel_id !== message.channelId ||
        value.author?.id !== (message.actor === "sut" ? receipts.sutId : receipts.driverId)
      ) {
        throw new Error("Discord cleanup refuses a message with a different author or channel");
      }
      present.add(messageRoute(message.channelId, message.id));
    }
  }
  const { failures } = await cleanDiscordOwnedObjects({
    env,
    receipts: {
      ...receipts,
      messages: receipts.messages.filter(({ channelId, id }) =>
        present.has(messageRoute(channelId, id)),
      ),
      reactions: receipts.reactions.filter(({ channelId, messageId }) =>
        present.has(messageRoute(channelId, messageId)),
      ),
      threads: receipts.threads.filter(
        (id) => threads.get(id) && !threads.get(id)?.thread_metadata?.archived,
      ),
    },
    // Replay must not cascade-delete unreceipted activity in the thread.
    canDeleteThreads: false,
    request,
  });
  for (const message of receipts.messages) {
    if (await readOwnedMessage(message)) {
      failures.push(new Error("A receipt-owned Discord message remains"));
    }
  }
  const threadDispositions = [];
  for (const threadId of receipts.threads) {
    const thread = await read<CleanupThread>(`/channels/${threadId}`);
    if (thread && !thread.thread_metadata?.archived) {
      failures.push(new Error("A receipt-owned Discord thread remains open"));
    }
    threadDispositions.push(thread ? "archived" : "absent");
  }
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
  return { messagesAbsent: receipts.messages.length, threadDispositions };
}
