import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGateway, ApplicationGatewayPhase } from "../../app/gateway.ts";
import { openClawIdAccount, subscribeOpenClawIdAccount } from "./account.ts";
import { subscribeOwnerDeviceKey } from "./device-key.ts";
import { usesMembership } from "./membership.ts";
import {
  createOwnerApproval,
  type OwnerApproval,
  type OwnerApprovalRequest,
} from "./owner-approval.ts";
import { thisOwnerDevice } from "./owner-devices.ts";
import type {
  OpenClawIdPeopleLink,
  OpenClawIdRecoveryUse,
  OpenClawIdStatusResult,
} from "./types.ts";

const owners = new WeakMap<GatewayBrowserClient, OwnerApproval>();
const RECONNECTING = new Set<ApplicationGatewayPhase>([
  "connecting",
  "starting",
  "reconnecting",
  "offline",
]);

export function ownerApprovalFor(client: GatewayBrowserClient): OwnerApproval | undefined {
  return owners.get(client);
}

export function bindOwnerApproval(
  gateway: ApplicationGateway,
  onRequest: (client: GatewayBrowserClient, request: OwnerApprovalRequest) => void,
  onKitUsed: (client: GatewayBrowserClient, device: string | undefined) => void,
  onMemberDeviceAdded: (recoveryUse: OpenClawIdRecoveryUse | undefined) => void,
  onSuppressed?: (paused: boolean) => void,
) {
  let client: GatewayBrowserClient | null = null;
  let reader: {
    owner: OwnerApproval;
    client: GatewayBrowserClient;
    clawId: string;
    paused: boolean;
  } | null = null;
  let account = openClawIdAccount();
  let generation = 0;
  let disposed = false;
  const retire = () => {
    generation += 1;
    if (reader) {
      reader.owner.stop();
      owners.delete(reader.client);
      reader = null;
    }
  };
  const stop = () => {
    retire();
    client = null;
  };
  const suspend = () => {
    if (reader && !reader.paused) {
      reader.owner.suspend();
      reader.paused = true;
    }
  };
  const admit = (next: GatewayBrowserClient, changed = false) => {
    const epoch = ++generation;
    void (async () => {
      const status = await next.request<OpenClawIdStatusResult>("openclawId.status", {});
      if (disposed || epoch !== generation || client !== next) {
        return;
      }
      const upgrading = Boolean(
        status.upgrade && status.upgrade.state !== "available" && status.upgrade.state !== "failed",
      );
      const retired = status.protocol?.active === "v2" || status.link.version === 2;
      onSuppressed?.(upgrading || retired);
      if (retired) {
        retire();
        return;
      }
      if (upgrading) {
        suspend();
        return;
      }
      if (
        changed &&
        reader?.client === next &&
        !reader.paused &&
        reader.clawId === status.link.clawId &&
        status.owner &&
        status.channel === "local_operator"
      ) {
        return;
      }
      const link =
        status.channel === "local_operator" &&
        status.owner &&
        status.link.linked &&
        !usesMembership(status.link)
          ? (await next.request<{ link: OpenClawIdPeopleLink }>("openclawId.people", {})).link
          : null;
      const owned = Boolean(link && (await thisOwnerDevice(link)));
      if (disposed || epoch !== generation || client !== next) {
        return;
      }
      if (reader) {
        if (!owned || link?.clawId !== reader.clawId) {
          retire();
          return;
        }
        owners.delete(reader.client);
        reader.client = next;
        owners.set(next, reader.owner);
        reader.owner.resume(next);
        reader.paused = false;
        return;
      }
      if (!owned || !link?.clawId) {
        return;
      }
      const owner = createOwnerApproval(
        next,
        (request) => onRequest(reader?.client ?? next, request),
        (device) => onKitUsed(reader?.client ?? next, device),
        onMemberDeviceAdded,
      );
      reader = { owner, client: next, clawId: link.clawId, paused: false };
      owners.set(next, owner);
      owner.start();
    })().catch(() => {});
  };
  const reconcile = () => {
    if (disposed) {
      return;
    }
    const snapshot = gateway.snapshot;
    const next = snapshot.phase === "connected" && account ? snapshot.client : null;
    const sameGateway = (candidate: GatewayBrowserClient | null) =>
      Boolean(reader && candidate?.gatewayUrl === reader.client.gatewayUrl);
    const keep =
      account &&
      (next ? sameGateway(next) : RECONNECTING.has(snapshot.phase) && sameGateway(snapshot.client));
    if (reader && !keep) {
      retire();
    }
    if (next === client) {
      return;
    }
    suspend();
    client = next;
    if (next) {
      admit(next);
    }
  };
  const restart = () => {
    stop();
    reconcile();
  };
  const stops = [
    gateway.subscribe(reconcile),
    gateway.subscribeEvents(({ event, payload }) => {
      if (
        client &&
        event === "openclawId.people.changed" &&
        asNullableRecord(payload)?.activityOnly !== true
      ) {
        admit(client, true);
      }
    }),
    subscribeOpenClawIdAccount((next) => {
      const same = next && account && next.sub === account.sub;
      account = next;
      if (!same) {
        restart();
      }
    }),
    subscribeOwnerDeviceKey(restart),
  ];
  reconcile();
  return () => {
    disposed = true;
    stops.forEach((dispose) => dispose());
    stop();
  };
}
