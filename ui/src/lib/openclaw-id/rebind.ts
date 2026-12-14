import {
  decodeKit,
  displayFingerprint,
  fingerprint,
  signRebind,
  type Ed25519PublicKey,
  type IrohEndpointKey,
  type RebindPreparation,
  type RebindSignRefusal,
  type SignedStatement,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { guardOpenClawIdAccount, requestOpenClawIdLinkCode } from "./account.ts";
import type { OpenClawIdSignedIn } from "./types.ts";

export type RebindPlan = {
  assertCurrent: () => void;
  hostname: string;
  code: string;
  binding: SignedStatement<"ServerBinding">;
  root: string;
  bindingSeq: { from: number; to: number };
  endpoint: { from: string; to: string };
  gateway: { from: string; to: string };
};

export type RebindRefusal = { ok: false; code: "bad_kit" } | RebindSignRefusal;

const display = async (key: Ed25519PublicKey | IrohEndpointKey) =>
  displayFingerprint(await fingerprint(key));

export async function prepareRebind(params: {
  client: GatewayBrowserClient;
  signedIn: OpenClawIdSignedIn;
  kitText: string;
}): Promise<{ ok: true; plan: RebindPlan } | RebindRefusal> {
  const { client } = params;
  const assertCurrent = guardOpenClawIdAccount(params.signedIn);
  assertCurrent();
  const secret = await decodeKit(params.kitText).catch(() => null);
  if (!secret) {
    return { ok: false, code: "bad_kit" };
  }
  secret.fill(0);
  const code = await requestOpenClawIdLinkCode(client, params.signedIn);
  const prep = await client.request<RebindPreparation>("openclawId.authority", {
    action: "rebind_prepare",
    code,
  });
  assertCurrent();
  const signed = await signRebind(prep, params.kitText);
  assertCurrent();
  if (!signed.ok) {
    return signed;
  }
  const plan: RebindPlan = {
    assertCurrent,
    hostname: prep.hostname,
    code,
    binding: signed.binding,
    root: await display(prep.root_pub),
    bindingSeq: { from: prep.current.binding_seq, to: signed.binding.body.binding_seq },
    endpoint: { from: await display(prep.current.k_srv), to: await display(prep.k_srv) },
    gateway: { from: await display(prep.current.k_gw), to: await display(prep.k_gw) },
  };
  assertCurrent();
  return { ok: true, plan };
}

export type RebindCommitResult = { ok: true; moved: true; bindingSeq: number } & (
  | { followUpError?: never }
  | { published: null; followUpError: string; nextStep: "openclaw id status" }
);

export async function commitRebind(client: GatewayBrowserClient, plan: RebindPlan) {
  plan.assertCurrent();
  return await client.request<RebindCommitResult>("openclawId.authority", {
    action: "rebind_commit",
    binding: plan.binding,
    code: plan.code,
  });
}

export async function cancelRebind(client: GatewayBrowserClient): Promise<void> {
  await client.request("openclawId.authority", { action: "rebind_cancel" });
}

export async function publishWithLinkCode(
  client: GatewayBrowserClient,
  signedIn: OpenClawIdSignedIn,
) {
  const assertCurrent = guardOpenClawIdAccount(signedIn);
  const code = await requestOpenClawIdLinkCode(client, signedIn);
  assertCurrent();
  return await client.request<{ publication: { state: string; code?: string } | null }>(
    "openclawId.authority",
    { action: "publish", enrollmentCode: code },
  );
}
