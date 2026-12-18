import { createHash, randomUUID } from "node:crypto";
import { listAgentIds } from "openclaw/plugin-sdk/agent-scope-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { getGatewayRequestAuthorityV1 } from "openclaw/plugin-sdk/gateway-request-authority";
import { ErrorCodes, errorShape } from "openclaw/plugin-sdk/gateway-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

class MemorySwitchRefusal extends Error {}

type ImportPlan = { text: string; displayName: string; sources: string[] };
type SwitchIntent = {
  id: string;
  requester: string;
  agentId: string;
  agents: string[];
  completed: string[];
  baseHash: string;
  target: string;
  restore: string | null;
  hash?: string;
  plan?: ImportPlan;
  failure?: string;
  finished?: boolean;
};
function publicIntent(intent: SwitchIntent) {
  const { requester: _requester, target: _target, ...visible } = intent;
  return visible;
}

function fingerprint(config: OpenClawConfig): string {
  const copy = structuredClone(config);
  if (copy.meta) {
    delete copy.meta.lastTouchedVersion;
    if (!Object.keys(copy.meta).length) {
      delete copy.meta;
    }
  }
  const order = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(order)
      : isRecord(value)
        ? Object.fromEntries(
            Object.keys(value)
              .toSorted()
              .map((key) => [key, order(value[key])]),
          )
        : value;
  return createHash("sha256")
    .update(JSON.stringify(order(copy)))
    .digest("hex");
}

export function registerKnowledgeImportGateway(api: OpenClawPluginApi) {
  api.registerGatewayMethod(
    "memory.knowledgeImport.state",
    async ({ params, client, context, respond }) => {
      try {
        const authority = getGatewayRequestAuthorityV1();
        const principal =
          client?.authenticatedUserProfile?.profileId ?? client?.authenticatedUserId;
        const device = client?.connect.device?.id;
        const requester = principal
          ? `person:${principal}`
          : device
            ? `device:${device}`
            : undefined;
        if (!authority || !requester) {
          throw new MemorySwitchRefusal("A current authenticated requester is required.");
        }
        const store = api.runtime.state.openKeyedStoreV2<SwitchIntent>(
          { namespace: "knowledge-switch", maxEntries: 1, overflowPolicy: "reject-new" },
          { assertCurrent: authority.assertCurrent },
        );
        const observed = await store.observe("pending");
        let intent = observed.value;
        const operation = params.operation ?? "read";
        if (operation === "read") {
          respond(true, {
            intent:
              intent?.requester === requester && !intent.finished ? publicIntent(intent) : null,
          });
          return;
        }
        if (operation === "prepare") {
          if (intent && !intent.finished) {
            if (intent.requester !== requester) {
              throw new MemorySwitchRefusal("Another person is already switching memory.");
            }
          } else {
            const { readConfigFileSnapshotForWrite } =
              await import("openclaw/plugin-sdk/config-mutation");
            const { snapshot } = await readConfigFileSnapshotForWrite();
            const hash =
              snapshot.hash && context.configRevisionProjector.projectRawHash(snapshot.hash);
            const config = snapshot.sourceConfig;
            const memory = config.plugins?.slots?.memory;
            const agents = listAgentIds(config);
            if (
              !snapshot.valid ||
              !hash ||
              hash !== params.baseHash ||
              (memory !== undefined && memory !== "memory-core") ||
              typeof params.agentId !== "string" ||
              !agents.includes(params.agentId)
            ) {
              throw new MemorySwitchRefusal(
                "Memory settings changed. Reload them before switching.",
              );
            }
            const target = structuredClone(config);
            target.plugins ??= {};
            target.plugins.slots ??= {};
            target.plugins.slots.memory = "knowledge";
            const targetHash = fingerprint(target);
            const previous =
              intent?.requester === requester &&
              intent.failure &&
              intent.plan &&
              intent.target === targetHash &&
              intent.completed.length < agents.length &&
              intent.agents.length === agents.length &&
              intent.agents.every((id, index) => id === agents[index])
                ? intent
                : undefined;
            intent = {
              id: randomUUID(),
              requester,
              agentId: params.agentId,
              agents,
              completed: previous?.completed ?? [],
              ...(previous?.plan ? { plan: previous.plan } : {}),
              baseHash: hash,
              target: targetHash,
              restore: memory ?? null,
            };
          }
        } else {
          if (!intent || intent.requester !== requester || intent.id !== params.id) {
            throw new MemorySwitchRefusal("This memory switch is no longer pending.");
          }
          if (intent.finished) {
            respond(true, { intent: publicIntent(intent) });
            return;
          }
          if (operation === "apply" && !intent.failure) {
            const { readConfigFileSnapshotForWrite } =
              await import("openclaw/plugin-sdk/config-mutation");
            const { snapshot } = await readConfigFileSnapshotForWrite();
            const hash =
              snapshot.hash && context.configRevisionProjector.projectRawHash(snapshot.hash);
            if (
              snapshot.valid &&
              hash &&
              snapshot.sourceConfig.plugins?.slots?.memory === "knowledge" &&
              (intent.hash === hash ||
                (!intent.hash && params.hash === hash) ||
                fingerprint(snapshot.sourceConfig) === intent.target)
            ) {
              intent = { ...intent, hash: intent.hash ?? hash };
            } else if (!intent.hash && hash === intent.baseHash && !params.reason) {
              respond(true, { intent: publicIntent(intent) });
              return;
            } else {
              intent = {
                ...intent,
                failure:
                  hash === intent.baseHash && typeof params.reason === "string"
                    ? params.reason
                    : "Memory settings changed while switching. Your newer settings were left unchanged.",
              };
            }
          } else if (operation === "apply") {
            respond(true, { intent: publicIntent(intent) });
            return;
          } else if (operation === "plan") {
            if (
              !intent.hash ||
              intent.failure ||
              typeof params.text !== "string" ||
              typeof params.displayName !== "string" ||
              !params.text ||
              !params.displayName ||
              !Array.isArray(params.sources) ||
              !params.sources.length ||
              !params.sources.every(
                (source): source is string =>
                  typeof source === "string" &&
                  ["memory-md", "lancedb", "daily-notes", "dreams"].includes(source),
              )
            ) {
              throw new MemorySwitchRefusal("The memory import is not ready.");
            }
            intent = {
              ...intent,
              plan: intent.plan ?? {
                text: params.text,
                displayName: params.displayName,
                sources: params.sources,
              },
            };
          } else if (operation === "advance") {
            if (intent.failure || typeof params.agentId !== "string") {
              throw new MemorySwitchRefusal("The memory import has stopped.");
            }
            if (!intent.completed.includes(params.agentId)) {
              if (intent.agents[intent.completed.length] !== params.agentId) {
                throw new MemorySwitchRefusal("The preceding memory import has not finished.");
              }
              intent = { ...intent, completed: [...intent.completed, params.agentId] };
            }
          } else if (operation === "failed") {
            if (typeof params.reason !== "string" || !params.reason) {
              throw new MemorySwitchRefusal("A confirmed import failure is required.");
            }
            intent = { ...intent, failure: intent.failure ?? params.reason };
          } else if (operation === "finish") {
            if (!intent.failure && intent.completed.length !== intent.agents.length) {
              throw new MemorySwitchRefusal("Not all agents have finished importing.");
            }
            intent = { ...intent, finished: true };
          } else {
            throw new MemorySwitchRefusal("Unknown memory switch operation.");
          }
        }
        const result = await store.compareAndApply("pending", observed.comparison, {
          operation: "update",
          action: "set",
          value: intent,
        });
        if (result.status === "conflict") {
          const current = result.current.value;
          if (!current || current.requester !== requester || current.id !== intent.id) {
            throw new MemorySwitchRefusal(
              "The memory switch changed. Reopen Memory settings to check it.",
            );
          }
          respond(true, { intent: publicIntent(current) });
          return;
        }
        respond(true, { intent: publicIntent(intent) });
      } catch (error) {
        respond(
          false,
          undefined,
          errorShape(
            error instanceof MemorySwitchRefusal
              ? ErrorCodes.INVALID_REQUEST
              : ErrorCodes.UNAVAILABLE,
            String(error),
          ),
        );
      }
    },
    { scope: "operator.admin" },
  );
}
