import { expect, it } from "vitest";
import {
  bytesToBase64url,
  createBrowserDevice,
  formatIrohEndpointKey,
  joinCode,
  nativeMlDsa87,
  proveJoin,
  randomBytes,
  verifyJoin,
  type JoinTarget,
} from "../index.js";
it("binds both signing keys, role, target, invitation, gateway and peer before approval", async () => {
  const { signer } = await createBrowserDevice(nativeMlDsa87);
  const targets: JoinTarget[] = [
    { role: "member", accountId: "member", label: "Work browser" },
    {
      role: "node",
      description: {
        display_name: "Mac",
        platform: "macos",
        commands: ["system.run"],
        caps: ["system"],
      },
    },
  ];
  const digest = () => bytesToBase64url(randomBytes(32));
  for (const target of targets) {
    const secret = digest();
    const request = {
      clawId: "c",
      generation: "g",
      bindingDigest: digest(),
      inviteId: crypto.randomUUID(),
      peerKey: formatIrohEndpointKey(randomBytes(32)),
      keys: signer.keys,
      target,
    };
    const join = await proveJoin(request, secret, signer.sign.bind(signer));
    expect(await verifyJoin(join, nativeMlDsa87)).toBe(true);
    expect(await verifyJoin(join, nativeMlDsa87, secret)).toBe(true);
    expect(await verifyJoin(join, nativeMlDsa87, digest())).toBe(false);
    for (const device of [{ ed25519: join.device.ed25519 }, { mlDsa87: join.device.mlDsa87 }]) {
      expect(await verifyJoin({ ...join, device }, nativeMlDsa87)).toBe(false);
    }
    for (const patch of [
      { inviteId: "other" },
      { bindingDigest: digest() },
      { generation: "another" },
      { peerKey: formatIrohEndpointKey(randomBytes(32)) },
      { target: { role: "owner" } },
      { unknown: true },
    ]) {
      expect(await verifyJoin({ ...join, request: { ...request, ...patch } }, nativeMlDsa87)).toBe(
        false,
      );
    }
    expect(await joinCode(request)).not.toBe(await joinCode({ ...request, inviteId: "another" }));
  }
});
