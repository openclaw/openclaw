import { afterEach, beforeAll, describe, expect, it } from "vitest";
import vector from "../../../packages/openclaw-id-protocol/fixtures/v2/grant-publication.json" with { type: "json" };
import {
  formatIrohEndpointKey,
  prepareClawBinding,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { checkGatewayWsBrowserOrigin } from "../origin-check.js";
import { createOpenClawIdAuthority } from "./authority.js";
import {
  clawOriginOfRecord,
  isOpenClawIdClawOrigin,
  setOpenClawIdClawOriginResolver,
} from "./claw-origin.js";
import type { ClientTrust, DeliveryHead } from "./client-trust.js";
import { linkedClaw, memoryStore, TEST_K_SRV } from "./openclaw-id.test-support.js";

const CLAW = "https://studio-k7x2q.claws.example.test";

afterEach(() => setOpenClawIdClawOriginResolver(undefined));

describe("OpenClaw ID claw origin", () => {
  it("is the hostname of the linked claw's owner-signed binding", async () => {
    const claw = await linkedClaw();
    expect(claw.authority.current()?.binding?.body.hostname).toBe(
      "studio-k7x2q.claws.example.test",
    );
    expect(clawOriginOfRecord(claw.authority.current())).toBe(CLAW);
  });

  it("follows a re-link: the new binding's hostname replaces the old one", async () => {
    const claw = await linkedClaw();
    const record = claw.authority.current()!;
    const relinked = {
      ...record,
      binding: {
        ...record.binding!,
        body: { ...record.binding!.body, hostname: "lab-k7x2q.claws.example.test" },
      },
    };
    setOpenClawIdClawOriginResolver(() => clawOriginOfRecord(relinked));
    expect(isOpenClawIdClawOrigin("https://lab-k7x2q.claws.example.test")).toBe(true);
    expect(isOpenClawIdClawOrigin(CLAW)).toBe(false);
  });

  it("does not exist after an unlink (no authority)", async () => {
    const claw = await linkedClaw();
    expect(clawOriginOfRecord({ ...claw.authority.current()!, authority: null })).toBeUndefined();
  });

  it("does not exist for a hostname that is only prepared", async () => {
    const authority = createOpenClawIdAuthority(memoryStore());
    const prep = await authority.prepareLink({
      kSrv: TEST_K_SRV,
      kGw: `ed25519:${"11".repeat(32)}`,
      hostname: "studio-k7x2q.claws.example.test",
    });
    expect("ok" in prep).toBe(false);
    expect(authority.current()?.hostname).toBe("studio-k7x2q.claws.example.test");
    expect(clawOriginOfRecord(authority.current())).toBeUndefined();
  });

  it("matches the published origin only, case-insensitively", () => {
    setOpenClawIdClawOriginResolver(() => CLAW);
    expect(isOpenClawIdClawOrigin("https://STUDIO-k7x2q.claws.example.test")).toBe(true);
    expect(isOpenClawIdClawOrigin("https://team-k7x2q.claws.example.test")).toBe(false);
    expect(isOpenClawIdClawOrigin("http://studio-k7x2q.claws.example.test")).toBe(false);
    expect(isOpenClawIdClawOrigin(undefined)).toBe(false);
    setOpenClawIdClawOriginResolver(undefined);
    expect(isOpenClawIdClawOrigin(CLAW)).toBe(false);
  });
});

describe("OpenClaw ID v2 claw origin", () => {
  const serverKey = formatIrohEndpointKey(new Uint8Array(32).fill(1));
  const bindingOf = (bindingDigest: string): ClientTrust["binding"] => ({
    clawId: "claw",
    generation: "g1",
    rootPin: "root",
    bindingDigest,
  });
  const head = (
    membershipRevision: number,
    bindingDigest = "binding",
    routeDigest = "route",
  ): DeliveryHead => ({
    checkpoint: {
      ...vector.checkpoint,
      projectionDigest: "projection",
      bindingDigest,
      membershipRevision,
    },
    route: { revision: 1, bindingDigest, routeDigest },
    serverKey,
  });
  const publishing = (target: DeliveryHead, accepted: DeliveryHead | null = head(4)) => ({
    accepted,
    pending: { target, evidence: { publication: "publication", projection: "projection" } },
  });
  const pendingReset: ClientTrust["pendingReset"] = {
    operationId: "reset",
    predecessor: bindingOf("old"),
    predecessorRevision: 3,
    predecessorDigest: "digest",
    lineage: { v: 2, clawId: "claw", generation: "g0" },
    storeKey: "store",
  };
  let publicBinding: ClientTrust["publicBinding"];
  beforeAll(async () => {
    const { binding } = await prepareClawBinding({
      ...vector.request,
      kind: "setup",
      initial: { ...vector.request.initial, role: "owner" },
    });
    publicBinding = { ...binding, hostname: "studio-k7x2q.claws.example.test" };
  });
  type OriginRecord = NonNullable<Parameters<typeof clawOriginOfRecord>[0]>;
  const originOf = (trust: Partial<ClientTrust>, record: Partial<OriginRecord> = {}) =>
    clawOriginOfRecord({
      authority: null,
      binding: null,
      client_trust: {
        revision: 4,
        digest: "digest",
        binding: bindingOf("binding"),
        publicBinding,
        delivery: { accepted: head(4), pending: null },
        subjects: [],
        notices: [],
        ...trust,
      },
      ...record,
    });

  it.each([
    ["everything is published", {}],
    ["a membership change is not published yet", { revision: 5 }],
    ["a membership change is being published", { revision: 5, delivery: publishing(head(5)) }],
    [
      "another change follows one that is being published",
      { revision: 6, delivery: publishing(head(5)) },
    ],
  ])("stays while %s", (_state, trust) => {
    expect(originOf(trust)).toBe(CLAW);
  });

  it.each([
    ["nothing was ever published", { delivery: publishing(head(4), null) }],
    ["there is no publication state", { delivery: undefined }],
    ["a reset is in progress", { pendingReset }],
    [
      "the published membership belongs to another binding",
      {
        delivery: {
          accepted: { ...head(4), checkpoint: head(4, "old").checkpoint },
          pending: null,
        },
      },
    ],
    [
      "the published route belongs to another binding",
      {
        delivery: { accepted: { ...head(4), route: head(4, "old").route }, pending: null },
      },
    ],
    ["the claw has a new binding", { binding: bindingOf("next") }],
    ["the published membership is newer than this copy", { revision: 3 }],
    [
      "the address is moving to another Gateway",
      {
        delivery: publishing({
          ...head(4),
          serverKey: formatIrohEndpointKey(new Uint8Array(32).fill(2)),
        }),
      },
    ],
    [
      "the route is being replaced",
      {
        delivery: publishing(head(4, "binding", "next")),
      },
    ],
    [
      "the route has a newer revision",
      { delivery: publishing({ ...head(4), route: { ...head(4).route, revision: 2 } }) },
    ],
    [
      "the pending route is for another binding",
      { delivery: publishing({ ...head(5), route: head(5, "next").route }) },
    ],
    [
      "the pending publication is for another binding",
      {
        delivery: publishing({ ...head(5, "next"), route: head(4).route }),
      },
    ],
  ])("does not exist while %s", (_state, trust) => {
    expect(originOf(trust)).toBeUndefined();
  });

  it("does not exist after an unlink or while the claw still runs on v1", async () => {
    expect(originOf({}, { client_trust: undefined })).toBeUndefined();
    const v1 = (await linkedClaw()).authority.current()!;
    expect(originOf({}, { authority: v1.authority })).toBeUndefined();
    expect(originOf({}, { binding: v1.binding })).toBeUndefined();
  });
});

describe("WebSocket origin policy for a linked claw", () => {
  const tunnel = {
    origin: CLAW,
    requestHost: "localhost",
    isLocalClient: false,
    openclawIdTunnel: true,
  };

  it("accepts the claw's own origin over the tunnel without allowedOrigins", () => {
    setOpenClawIdClawOriginResolver(() => CLAW);
    expect(checkGatewayWsBrowserOrigin(tunnel, {})).toEqual({
      ok: true,
      matchedBy: "openclaw-id-claw",
    });
  });

  it("refuses it before the claw is linked and after OpenClaw ID stops", () => {
    expect(checkGatewayWsBrowserOrigin(tunnel, {}).ok).toBe(false);
    setOpenClawIdClawOriginResolver(() => undefined);
    expect(checkGatewayWsBrowserOrigin(tunnel, {}).ok).toBe(false);
  });

  it("refuses the claw origin on a connection that did not come through the tunnel", () => {
    setOpenClawIdClawOriginResolver(() => CLAW);
    const { openclawIdTunnel: _tunnel, ...direct } = tunnel;
    expect(checkGatewayWsBrowserOrigin(direct, {}).ok).toBe(false);
  });

  it("refuses a different claw address under the same loader domain over the tunnel", () => {
    setOpenClawIdClawOriginResolver(() => "https://studio-e61zr.crabd.xyz");
    const own = { ...tunnel, origin: "https://studio-e61zr.crabd.xyz" };
    expect(checkGatewayWsBrowserOrigin(own, {}).ok).toBe(true);
    for (const origin of [
      "https://team-e61zr.crabd.xyz",
      "https://studio-q9w4k.crabd.xyz",
      "https://crabd.xyz",
      "https://studio-e61zr.crabd.xyz.evil.example",
      "https://studio-e61zr.crabd.xyz:8443",
    ]) {
      expect(checkGatewayWsBrowserOrigin({ ...tunnel, origin }, {}).ok, origin).toBe(false);
    }
  });

  it("leaves direct loopback unchanged: local rules still decide, the claw origin is not special", () => {
    setOpenClawIdClawOriginResolver(() => CLAW);
    const local = {
      origin: "http://localhost:18790",
      requestHost: "localhost:18790",
      isLocalClient: true,
    };
    expect(checkGatewayWsBrowserOrigin(local, {}).ok).toBe(true);
    const claw = { origin: CLAW, requestHost: "localhost:18790", isLocalClient: true };
    expect(checkGatewayWsBrowserOrigin(claw, {}).ok).toBe(false);
  });

  it("keeps the configured allowlist working over the tunnel", () => {
    const other = { ...tunnel, origin: "https://team-k7x2q.claws.example.test" };
    const cfg = { gateway: { controlUi: { allowedOrigins: [other.origin] } } };
    expect(checkGatewayWsBrowserOrigin(other, cfg).ok).toBe(true);
  });
});
