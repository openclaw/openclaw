import { err, ok } from "@openclaw/normalization-core/result";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../../state/openclaw-agent-execution.js";
import {
  runOpenClawAgentWorkerWrite,
  runOpenClawAgentWriteAdmission,
} from "../../state/openclaw-agent-write-admission.js";
import {
  ConversationDeliveryInputError,
  ConversationDeliveryMissingError,
  type ConversationDeliveryRecord,
  type ConversationDeliveryInput,
  type ConversationDeliveryBegin,
  type ConversationDeliveryTransition,
  type ConversationDeliveryLookup,
} from "./conversation-delivery-store.types.js";
import {
  pinConversationDatabaseScope,
  type ConversationRegistryScope,
} from "./conversation-registry.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import { readSessionActorStorageResult } from "./session-actor-storage-result.js";
import { sessionStoreLane } from "./session-transcript-worker-resources.js";
import { withSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";
import { createSessionWorkerExecutionSource } from "./session-worker-execution-source.js";

export { ConversationDeliveryInputError, ConversationDeliveryMissingError };
export type { ConversationDeliveryRecord } from "./conversation-delivery-store.types.js";
export type ConversationDeliveryStoreScope = ConversationRegistryScope & { roomHandoff?: true };

async function deliveryResult<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof Error) {
      if (error.name === "ConversationDeliveryInputError") {
        throw new ConversationDeliveryInputError(error.message);
      }
      if (error.name === "ConversationDeliveryMissingError") {
        throw new ConversationDeliveryMissingError(error.message);
      }
    }
    throw error;
  }
}

function readConversationDelivery(
  scope: ConversationDeliveryStoreScope,
  lookup: ConversationDeliveryLookup,
) {
  const memory = captureSessionActorStorageOwner(
    {
      agentId: scope.databaseAgentId ?? scope.agentId,
      storePath: scope.storePath,
      env: scope.env,
    },
    { assertCurrent() {}, authorize() {} },
  );
  if (memory) {
    const binding =
      memory.binding &&
      memory.binding.agentId === memory.agentId &&
      memory.binding.path === memory.path
        ? memory.binding
        : undefined;
    return deliveryResult(async () =>
      binding
        ? binding.actor.storage!.read(
            { type: "session.conversation.delivery.read", input: lookup },
            memory.authority,
          )
        : memory.owner?.readConversationAfterWrites(
            { type: "session.conversation.delivery.read", input: lookup },
            memory.authority,
          ),
    );
  }
  const { options, scope: preparedScope } = pinConversationDatabaseScope(scope);
  // Reads share writer admission so they cannot overtake an accepted transition.
  return deliveryResult(() =>
    runOpenClawAgentWriteAdmission(options, () =>
      withSessionHistoryWorkerDatabase(
        options,
        (reader) => reader.readConversationDelivery({ lookup, env: preparedScope.env }),
        // Conflict cleanup retains this FIFO turn and must not drain independent readers.
        sessionStoreLane,
      ),
    ),
  );
}

export async function getConversationDeliveryOperation(
  scope: ConversationDeliveryStoreScope,
  operationId: string,
  expectedInput?: ConversationDeliveryInput,
): Promise<ConversationDeliveryRecord | undefined> {
  return readConversationDelivery(scope, {
    operationId,
    expectedInput,
    ...(scope.roomHandoff ? { roomHandoff: true } : {}),
  });
}

export async function findConversationTurnDeliveryByReplyTarget(
  scope: ConversationDeliveryStoreScope,
  params: { conversationRef: string; replyToId: string },
): Promise<ConversationDeliveryRecord | undefined> {
  return readConversationDelivery(scope, params);
}

function writeConversationDelivery(
  scope: ConversationDeliveryStoreScope,
  type: "conversation.delivery.begin",
  input: ConversationDeliveryBegin,
  assertCurrent?: () => void,
): Promise<{ created: boolean; record: ConversationDeliveryRecord }>;
function writeConversationDelivery(
  scope: ConversationDeliveryStoreScope,
  type: "conversation.delivery.transition",
  input: ConversationDeliveryTransition,
  assertCurrent?: () => void,
): Promise<ConversationDeliveryRecord>;
function writeConversationDelivery(
  scope: ConversationDeliveryStoreScope,
  ...[type, input, assertCurrent = () => {}]:
    | ["conversation.delivery.begin", ConversationDeliveryBegin, (() => void)?]
    | ["conversation.delivery.transition", ConversationDeliveryTransition, (() => void)?]
): Promise<ConversationDeliveryRecord | { created: boolean; record: ConversationDeliveryRecord }> {
  const memory = captureSessionActorStorageOwner(
    {
      agentId: scope.databaseAgentId ?? scope.agentId,
      storePath: scope.storePath,
      env: scope.env,
    },
    { assertCurrent() {}, authorize() {} },
  );
  if (memory) {
    return deliveryResult(async () => {
      const authority = {
        ...memory.authority,
        assertCurrent() {
          memory.authority.assertCurrent();
          assertCurrent();
        },
      };
      const binding =
        memory.binding &&
        memory.binding.agentId === memory.agentId &&
        memory.binding.path === memory.path
          ? memory.binding
          : undefined;
      if (!binding) {
        if (!memory.owner) {
          throw new ConversationDeliveryMissingError("Conversation delivery owner is missing");
        }
        return type === "conversation.delivery.begin"
          ? memory.owner.mutateConversation(
              { type: "session.conversation.delivery.begin", input },
              authority,
            )
          : memory.owner.mutateConversation(
              { type: "session.conversation.delivery.transition", input },
              authority,
            );
      }
      const outcome =
        type === "conversation.delivery.begin"
          ? await binding.actor.storage!.mutate(
              { type: "session.conversation.delivery.begin", input },
              authority,
            )
          : await binding.actor.storage!.mutate(
              { type: "session.conversation.delivery.transition", input },
              authority,
            );
      return readSessionActorStorageResult<
        ConversationDeliveryRecord | { created: boolean; record: ConversationDeliveryRecord }
      >(outcome);
    });
  }
  const { options } = pinConversationDatabaseScope(scope);
  const captured = captureOpenClawAgentDatabaseExecutionAsync(options).then(
    (execution) => ok(execution),
    (error: unknown) => err<never, unknown>(error),
  );
  return deliveryResult(async () => {
    try {
      const result = await runOpenClawAgentWorkerWrite(options, async () => {
        const acquired = await captured;
        if (!acquired.ok) {
          throw acquired.error;
        }
        const execution = acquired.value;
        return execution.runExisting(
          createSessionWorkerExecutionSource(
            assertCurrent,
            "Conversation delivery authority expired",
          ),
          (worker) => worker.execute({ type, input }),
        );
      });
      if (!result) {
        throw new ConversationDeliveryMissingError("Conversation delivery database is missing");
      }
      return result;
    } finally {
      const acquired = await captured;
      if (acquired.ok) {
        await acquired.value.release();
      }
    }
  });
}

export async function beginConversationDeliveryOperation(
  scope: ConversationDeliveryStoreScope,
  params: ConversationDeliveryBegin,
  assertCurrent?: () => void,
): Promise<{ created: boolean; record: ConversationDeliveryRecord }> {
  return writeConversationDelivery(
    scope,
    "conversation.delivery.begin",
    scope.roomHandoff ? { ...params, roomHandoff: true } : params,
    assertCurrent,
  );
}

export async function markConversationDeliveryQueued(
  scope: ConversationDeliveryStoreScope,
  operationId: string,
  queueId: string,
): Promise<ConversationDeliveryRecord> {
  return writeConversationDelivery(scope, "conversation.delivery.transition", {
    ...(scope.roomHandoff ? { roomHandoff: true } : {}),
    operationId,
    status: "queued",
    queueId,
    allowedFrom: ["created"],
  });
}

export async function markConversationDeliverySent(
  scope: ConversationDeliveryStoreScope,
  operationId: string,
  platformMessageId?: string,
): Promise<ConversationDeliveryRecord> {
  return writeConversationDelivery(scope, "conversation.delivery.transition", {
    ...(scope.roomHandoff ? { roomHandoff: true } : {}),
    operationId,
    status: "sent",
    ...(platformMessageId ? { platformMessageId } : {}),
    allowedFrom: ["created", "queued"],
  });
}

export async function markConversationDeliverySuppressed(
  scope: ConversationDeliveryStoreScope,
  operationId: string,
): Promise<ConversationDeliveryRecord> {
  return writeConversationDelivery(scope, "conversation.delivery.transition", {
    ...(scope.roomHandoff ? { roomHandoff: true } : {}),
    operationId,
    status: "suppressed",
    allowedFrom: ["created", "queued"],
  });
}

export async function markConversationDeliveryRejected(
  scope: ConversationDeliveryStoreScope,
  operationId: string,
  rejectionError: string,
): Promise<ConversationDeliveryRecord> {
  const normalizedError = rejectionError.trim();
  if (!normalizedError) {
    throw new Error("Conversation delivery rejection error is required");
  }
  return writeConversationDelivery(scope, "conversation.delivery.transition", {
    ...(scope.roomHandoff ? { roomHandoff: true } : {}),
    operationId,
    status: "rejected",
    rejectionError: normalizedError,
    allowedFrom: ["created", "queued"],
  });
}

export async function markConversationDeliveryUnknown(
  scope: ConversationDeliveryStoreScope,
  operationId: string,
): Promise<ConversationDeliveryRecord> {
  return writeConversationDelivery(scope, "conversation.delivery.transition", {
    ...(scope.roomHandoff ? { roomHandoff: true } : {}),
    operationId,
    status: "unknown",
    allowedFrom: ["created", "queued"],
  });
}

export async function markConversationDeliveryReplied(
  scope: ConversationDeliveryStoreScope,
  params: {
    operationId: string;
    reply: NonNullable<ConversationDeliveryRecord["reply"]>;
    session?: ConversationDeliveryTransition["session"];
  },
  assertCurrent?: () => void,
): Promise<ConversationDeliveryRecord> {
  return writeConversationDelivery(
    scope,
    "conversation.delivery.transition",
    {
      operationId: params.operationId,
      status: "replied",
      reply: params.reply,
      allowedFrom: ["queued", "sent"],
      session: params.session,
    },
    assertCurrent,
  );
}
