import type { AuthorityEvent } from "../../../packages/openclaw-id-protocol/src/index.js";
import type { GatewayOpenClawIdConfig } from "../../config/types.gateway.js";
import type { OpenClawIdAuthority } from "./authority.js";
import type { DiscoveryClient } from "./discovery-client.js";
import type { createServiceGatewayKey } from "./service-gateway-key.js";

type NoticeEvent = Extract<AuthorityEvent, { type: "notify_owners" }>;

type NoticeLogger = { info: (message: string) => void; warn: (message: string) => void };

export async function discoveryNoticeTarget(params: {
  config: GatewayOpenClawIdConfig | undefined;
  getAuthority: () => Promise<OpenClawIdAuthority>;
  gatewayKey: Pick<ReturnType<typeof createServiceGatewayKey>, "tryLoad">;
  signal: AbortSignal;
}) {
  const { config, signal } = params;
  const record = (await params.getAuthority()).current();
  if (!config?.discoveryUrl || !record?.discovery.owner_account_id) {
    return undefined;
  }
  const { createDiscoveryClient } = await import("./discovery-client.js");
  const key = await params.gatewayKey.tryLoad();
  if (signal.aborted || !key.ok) {
    return undefined;
  }
  return {
    clawId: record.claw_id,
    client: createDiscoveryClient({ baseUrl: config.discoveryUrl, signer: key.signer, signal }),
  };
}

export async function sendOwnerNotices(params: {
  events: readonly AuthorityEvent[];
  target: () => Promise<
    { clawId: string; client: Pick<DiscoveryClient, "sendOwnerNotice"> } | undefined
  >;
  log: NoticeLogger;
}): Promise<void> {
  const notices = params.events.filter(
    (event): event is NoticeEvent => event.type === "notify_owners",
  );
  if (notices.length === 0) {
    return;
  }
  const target = await params.target();
  for (const notice of notices) {
    if (!target) {
      params.log.info(
        `openclaw-id: owner notice ${notice.event} not mailed (not registered with Discovery)`,
      );
      continue;
    }
    try {
      await target.client.sendOwnerNotice(target.clawId, {
        kind: "notice",
        event: notice.event,
        ref: notice.ref,
      });
      params.log.info(`openclaw-id: mailed owner notice ${notice.event}`);
    } catch (error) {
      params.log.warn(
        `openclaw-id: could not mail owner notice ${notice.event}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
