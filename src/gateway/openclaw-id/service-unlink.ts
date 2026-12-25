import type {
  AuthorityEvent,
  Channel,
  SignedStatement,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { GatewayOpenClawIdConfig } from "../../config/types.gateway.js";
import type { AuthorityRefusal } from "./authority-result.js";
import type { OpenClawIdAuthority } from "./authority.js";
import type { createPendingUnlinkSender } from "./pending-unlink.js";
import type { createServiceGatewayKey } from "./service-gateway-key.js";
import type { OpenClawIdStatus } from "./service-status.js";
import { pendingUnlinkHosts, type UnlinkPreview } from "./unlink-operations.js";

export type UnlinkResult<Removal = unknown> = {
  ok: true;
  unlinked: true;
  hostname: string;
  removed: UnlinkPreview;
  removal: Removal | null;
  discovery: "confirmed" | "local_only" | "pending" | "refused" | "unconfigured";
  discoveryCode?: string;
  followUpError?: string;
};

const refusal = (code: string, detail: string): AuthorityRefusal => ({ ok: false, code, detail });

const localOnly = () =>
  refusal("not_local_operator", "Unlink only works on the computer that runs this claw");

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createServiceUnlink<Removal>(deps: {
  getConfig: () => GatewayOpenClawIdConfig | undefined;
  getAuthority: () => Promise<OpenClawIdAuthority>;
  gatewayKey: ReturnType<typeof createServiceGatewayKey>;
  applyEvents: (events: AuthorityEvent[]) => Promise<Removal | undefined>;
  restartRemoteAccess: () => Promise<OpenClawIdStatus>;
  enabled: () => boolean;
  log: { info: (message: string) => void; warn: (message: string) => void };
}) {
  let sender: ReturnType<typeof createPendingUnlinkSender> | undefined;

  const sendPending = async (flushed?: SignedStatement<"ClawUnlink">) => {
    const owner = await deps.getAuthority();
    if (!deps.enabled() || (!sender && !owner.current()?.pending_unlinks?.length)) {
      return;
    }
    if (!sender) {
      const { createPendingUnlinkSender } = await import("./pending-unlink.js");
      sender ??= createPendingUnlinkSender({
        current: () => owner.current(),
        settle: (statement, outcome) => owner.settlePendingUnlink(statement, outcome),
        signer: async () => (await deps.gatewayKey.load()).signer,
        log: deps.log,
      });
    }
    if (deps.enabled()) {
      await (flushed ? sender.flush(flushed) : sender.start());
    }
  };

  return {
    resume: (): void => {
      void sendPending().catch((error: unknown) =>
        deps.log.warn(`openclaw-id: pending unlink failed: ${message(error)}`),
      );
    },

    pendingHosts: pendingUnlinkHosts,

    stop(): void {
      sender?.stop();
      sender = undefined;
    },

    preview: async (channel: Channel | undefined): Promise<UnlinkPreview | AuthorityRefusal> => {
      if (channel !== "local_operator") {
        return localOnly();
      }
      return await (await deps.getAuthority()).unlinkPreview();
    },

    run: async (
      channel: Channel | undefined,
      clawId: unknown,
    ): Promise<UnlinkResult<Removal> | AuthorityRefusal> => {
      if (channel !== "local_operator") {
        return localOnly();
      }
      if (typeof clawId !== "string" || !/^[0-9a-f]{32}$/.test(clawId)) {
        return refusal("malformed", "clawId from the unlink warning is required");
      }
      const owner = await deps.getAuthority();
      const key = await deps.gatewayKey.tryLoad();
      if (!key.ok) {
        return refusal(
          "keys_refused",
          `this computer's Gateway key can't sign for the claw (${key.refused.reason})`,
        );
      }
      const discoveryUrl = deps.getConfig()?.discoveryUrl;
      const result = await owner.commitUnlink(channel, clawId, key.signer, key.pub, discoveryUrl);
      if (!result.ok) {
        return result;
      }
      const failures: string[] = [];
      const attempt = async <T>(step: () => Promise<T>): Promise<T | undefined> => {
        try {
          return await step();
        } catch (error) {
          failures.push(message(error));
          return undefined;
        }
      };
      const sent = discoveryUrl ? attempt(() => sendPending(result.unlink)) : Promise.resolve();
      const removal = await attempt(() => deps.applyEvents(result.events));
      await attempt(deps.restartRemoteAccess);
      await sent;
      const entry = owner
        .current()
        ?.pending_unlinks?.find((pending) => pending.statement.sig === result.unlink.sig);
      return {
        ok: true,
        unlinked: true,
        hostname: result.removed.hostname,
        removed: result.removed,
        removal: removal ?? null,
        ...(!discoveryUrl
          ? { discovery: "unconfigured" as const }
          : result.neverRegistered
            ? { discovery: "local_only" as const }
            : !entry
              ? { discovery: "confirmed" as const }
              : entry.refused
                ? { discovery: "refused" as const, discoveryCode: entry.refused }
                : { discovery: "pending" as const }),
        ...(failures.length ? { followUpError: failures.join("; ") } : {}),
      };
    },
  };
}
