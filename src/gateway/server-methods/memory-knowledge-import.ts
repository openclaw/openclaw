import { createHash, randomUUID } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { listAgentIds } from "../../agents/agent-scope.js";
import { readConfigFileSnapshotForWrite } from "../../config/io.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createPluginStateKeyedStoreV2 } from "../../plugin-state/plugin-state-store.js";
import { rejectControlPlaneWrite } from "../control-plane-rate-limit.js";
import { patchGatewayConfig } from "./config.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandler, RespondFn } from "./types.js";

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

export const memoryKnowledgeImportHandler: GatewayRequestHandler = async (options) => {
  const { params, client, context, respond } = options;
  try {
    const authority = readGatewayRequestMutationAuthority(options);
    const principal = client?.authenticatedUserProfile?.profileId ?? client?.authenticatedUserId;
    const device = client?.connect.device?.id;
    const requester = principal ? `person:${principal}` : device ? `device:${device}` : undefined;
    if (!requester) {
      throw new MemorySwitchRefusal("A current authenticated requester is required.");
    }
    const store = createPluginStateKeyedStoreV2<SwitchIntent>(
      "memory-core",
      { namespace: "knowledge-switch", maxEntries: 1, overflowPolicy: "reject-new" },
      { assertCurrent: authority.assertCurrent },
    );
    const settle = async (id: string, hash?: string, failure?: string) => {
      while (true) {
        const latest = await store.observe("pending");
        const current = latest.value;
        if (!current || current.id !== id || current.requester !== requester) {
          throw new MemorySwitchRefusal("This memory switch is no longer pending.");
        }
        if (current.finished) {
          return current;
        }
        const next = {
          ...current,
          ...(hash && !current.hash ? { hash } : {}),
          ...(failure && !current.failure ? { failure } : {}),
        };
        const settled = await store.compareAndApply("pending", latest.comparison, {
          operation: "update",
          action: "set",
          value: next,
        });
        if (settled.status !== "conflict") {
          return next;
        }
      }
    };
    const reconcile = async (id: string, rejected = false) => {
      while (true) {
        const latest = await store.observe("pending");
        const current = latest.value;
        if (!current || current.id !== id || current.requester !== requester) {
          throw new MemorySwitchRefusal("This memory switch is no longer pending.");
        }
        if (current.finished || current.failure) {
          return { intent: current, applyInitial: false };
        }
        const { snapshot } = await readConfigFileSnapshotForWrite();
        const hash = snapshot.hash && context.configRevisionProjector.projectRawHash(snapshot.hash);
        if (!snapshot.valid || !hash) {
          return { intent: current, applyInitial: false };
        }
        let next = current;
        let applyInitial = false;
        if (
          snapshot.sourceConfig.plugins?.slots?.memory === "knowledge" &&
          (current.hash === hash || fingerprint(snapshot.sourceConfig) === current.target)
        ) {
          next = { ...current, hash: current.hash ?? hash };
        } else if (!current.hash && hash === current.baseHash) {
          if (rejected) {
            next = { ...current, failure: "The Knowledge settings could not be applied." };
          } else {
            applyInitial = true;
          }
        } else {
          next = {
            ...current,
            failure:
              "Memory settings changed while switching. Your newer settings were left unchanged.",
          };
        }
        const result = await store.compareAndApply("pending", latest.comparison, {
          operation: "update",
          action: "set",
          value: next,
        });
        if (result.status !== "conflict") {
          return { intent: next, applyInitial };
        }
      }
    };
    const observed = await store.observe("pending");
    let intent = observed.value;
    const operation = params.operation ?? "read";
    let applyInitial = false;
    if (operation === "read") {
      respond(true, {
        intent: intent?.requester === requester && !intent.finished ? publicIntent(intent) : null,
      });
      return;
    }
    if (operation === "prepare") {
      if (intent && !intent.finished) {
        if (intent.requester !== requester) {
          throw new MemorySwitchRefusal("Another person is already switching memory.");
        }
      } else {
        const { snapshot } = await readConfigFileSnapshotForWrite();
        const hash = snapshot.hash && context.configRevisionProjector.projectRawHash(snapshot.hash);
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
          throw new MemorySwitchRefusal("Memory settings changed. Reload them before switching.");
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
        ({ intent, applyInitial } = await reconcile(intent.id));
        if (!applyInitial) {
          respond(true, { intent: publicIntent(intent) });
          return;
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
        intent = await settle(intent.id, undefined, params.reason);
        respond(true, { intent: publicIntent(intent) });
        return;
      } else if (operation === "finish") {
        if (!intent.failure && intent.completed.length !== intent.agents.length) {
          throw new MemorySwitchRefusal("Not all agents have finished importing.");
        }
        intent = { ...intent, finished: true };
      } else {
        throw new MemorySwitchRefusal("Unknown memory switch operation.");
      }
    }
    if (!applyInitial) {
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
    }
    if (applyInitial) {
      const rateError = rejectControlPlaneWrite({ client, context, method: "config.patch" });
      if (rateError) {
        respond(false, undefined, rateError);
        return;
      }
      const id = intent.id;
      const receipt: { reply?: Parameters<RespondFn> } = {};
      let committed = false;
      try {
        await patchGatewayConfig(options, {
          params: {
            baseHash: intent.baseHash,
            raw: JSON.stringify({ plugins: { slots: { memory: "knowledge" } } }),
          },
          respond: (...args) => {
            receipt.reply = args;
          },
          onCommitted: async ({ hash, application }) => {
            committed = true;
            intent = await settle(
              id,
              hash,
              application === "failed"
                ? "The Knowledge settings could not be applied."
                : application === "stopped"
                  ? "The memory switch was stopped."
                  : application === "superseded"
                    ? "Memory settings changed while switching. Your newer settings were left unchanged."
                    : undefined,
            );
          },
        });
      } catch {
        const latest = (await store.observe("pending")).value;
        if (!latest || latest.id !== id || latest.requester !== requester) {
          throw new MemorySwitchRefusal("This memory switch is no longer pending.");
        }
        intent = latest;
      }
      if (
        !committed &&
        receipt.reply?.[0] === false &&
        receipt.reply[2]?.code === ErrorCodes.INVALID_REQUEST
      ) {
        ({ intent } = await reconcile(id, true));
      }
    }
    respond(true, { intent: publicIntent(intent) });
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
