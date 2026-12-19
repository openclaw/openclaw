import { randomUUID } from "node:crypto";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { listAgentIds } from "../../agents/agent-scope.js";
import { readConfigFileSnapshotForWrite } from "../../config/io.js";
import { createCorePluginStateKeyedStoreV2 } from "../../plugin-state/plugin-state-store.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandler } from "./types.js";

class MemorySwitchRefusal extends Error {}

type SwitchIntent = {
  id: string;
  requester: string;
  agentId: string;
  agents: string[];
  baseHash: string;
  restore: string | null;
  hash?: string;
  rollback?: string;
  sessions?: Record<string, string>;
};

export const memoryKnowledgeImportHandler: GatewayRequestHandler = async (options) => {
  const { params, client, context, respond } = options;
  try {
    const principal = client?.authenticatedUserProfile?.profileId ?? client?.authenticatedUserId;
    const device = client?.connect.device?.id;
    const requester = principal ? `person:${principal}` : device ? `device:${device}` : undefined;
    if (!requester) {
      throw new MemorySwitchRefusal("A current authenticated requester is required.");
    }
    const store = createCorePluginStateKeyedStoreV2<SwitchIntent>(
      {
        ownerId: "core:memory",
        namespace: "knowledge-switch",
        maxEntries: 1,
        overflowPolicy: "reject-new",
      },
      readGatewayRequestMutationAuthority(options),
    );
    const observed = await store.observe("pending");
    let intent = observed.value ?? null;
    const operation = params.operation ?? "read";
    if (operation === "read") {
      intent = intent?.requester === requester ? intent : null;
    } else {
      if (intent && intent.requester !== requester) {
        throw new MemorySwitchRefusal("Another person is already switching memory.");
      }
      if (operation === "prepare") {
        if (!intent) {
          const { snapshot } = await readConfigFileSnapshotForWrite();
          const hash =
            snapshot.hash && context.configRevisionProjector.projectRawHash(snapshot.hash);
          const memory = snapshot.sourceConfig.plugins?.slots?.memory;
          const agents = listAgentIds(snapshot.sourceConfig);
          if (
            !snapshot.valid ||
            !hash ||
            hash !== params.baseHash ||
            (memory !== undefined && memory !== "memory-core") ||
            typeof params.agentId !== "string" ||
            !agents.includes(params.agentId)
          ) {
            throw new MemorySwitchRefusal("Memory settings changed. Reload them before switching.");
          }
          intent = {
            id: randomUUID(),
            requester,
            agentId: params.agentId,
            agents,
            baseHash: hash,
            restore: memory ?? null,
          };
        }
      } else if (operation === "finish" && !intent) {
        respond(true, { intent: null });
        return;
      } else if (!intent || intent.id !== params.id) {
        throw new MemorySwitchRefusal("This memory switch is no longer pending.");
      } else if (
        operation === "session" &&
        typeof params.agentId === "string" &&
        intent.agents.includes(params.agentId) &&
        typeof params.sessionId === "string" &&
        params.sessionId
      ) {
        if (intent.rollback) {
          throw new MemorySwitchRefusal("The memory switch is restoring its previous settings.");
        }
        const sessionId =
          intent.sessions && Object.hasOwn(intent.sessions, params.agentId)
            ? intent.sessions[params.agentId]
            : undefined;
        if (
          sessionId !== undefined &&
          (typeof sessionId !== "string" || sessionId !== params.sessionId)
        ) {
          throw new MemorySwitchRefusal("The original memory import conversation changed.");
        }
        if (!sessionId) {
          intent = {
            ...intent,
            sessions: { ...intent.sessions, [params.agentId]: params.sessionId },
          };
        }
      } else if (operation === "saved" && typeof params.hash === "string" && params.hash) {
        if (!intent.hash) {
          intent = { ...intent, hash: params.hash };
        }
      } else if (operation === "rollback" && typeof params.reason === "string" && params.reason) {
        if (!intent.rollback) {
          intent = { ...intent, rollback: params.reason };
        }
      } else if (operation === "finish") {
        if (Boolean(intent.rollback) !== (params.rollback === true)) {
          throw new MemorySwitchRefusal("The memory switch is restoring its previous settings.");
        }
        intent = null;
      } else {
        throw new MemorySwitchRefusal("Unknown memory switch operation.");
      }
      if (intent !== observed.value) {
        const result = await store.compareAndApply(
          "pending",
          observed.comparison,
          intent
            ? { operation: "update", action: "set", value: intent }
            : { operation: "delete", action: "delete" },
        );
        if (result.status === "conflict") {
          const current = result.current.value;
          if (
            operation === "session" &&
            current &&
            current.id === intent?.id &&
            !current.rollback &&
            typeof params.agentId === "string" &&
            current.sessions &&
            Object.hasOwn(current.sessions, params.agentId) &&
            current.sessions[params.agentId] === params.sessionId
          ) {
            intent = current;
          } else if (operation !== "finish" || current) {
            throw new MemorySwitchRefusal(
              "The memory switch changed. Reopen Memory settings to check it.",
            );
          }
        }
      }
    }
    const { requester: _requester, ...visible } = intent ?? {};
    respond(true, { intent: intent ? visible : null });
  } catch (error) {
    respond(
      false,
      undefined,
      errorShape(
        error instanceof MemorySwitchRefusal ? ErrorCodes.INVALID_REQUEST : ErrorCodes.UNAVAILABLE,
        String(error),
      ),
    );
  }
};
