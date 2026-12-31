import {
  isOwnerDeviceActive,
  type AuthorityState,
  type KeyFingerprint,
  type OwnerCapability,
  type SignedStatement,
} from "../../../packages/openclaw-id-protocol/src/index.js";

export type OwnerDeviceView = {
  cert: SignedStatement<"OwnerDeviceCert">;
  caps: OwnerCapability[];
  approved_by: "root" | KeyFingerprint;
};

export function describeOwnerDevices(state: AuthorityState, now: number) {
  const nodeOf = new Map<string, string>(
    Object.entries(state.nodes).flatMap(([peerKey, node]) =>
      node.owner_device ? [[node.owner_device, peerKey] as const] : [],
    ),
  );
  return Object.entries(state.owner_devices)
    .filter(([, device]) => isOwnerDeviceActive(device, now))
    .map(([deviceFp, device]) => ({
      devicePub: device.cert.body.device_pub,
      deviceFp,
      label: device.cert.body.label,
      peerKeys: device.cert.body.peer_keys,
      approvedBy: device.approved_by,
      nodePeerKey: nodeOf.get(deviceFp),
      lastSeen: device.last_seen,
      cert: device.cert,
    }));
}
