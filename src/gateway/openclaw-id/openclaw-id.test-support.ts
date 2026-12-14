import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { afterAll, expect, onTestFinished, vi } from "vitest";
import {
  computeRedemptionProof,
  deriveInviteProofKey,
  deriveRootSigner,
  ed25519SignerFromSeed,
  encodeKit,
  formatEd25519PublicKey,
  formatIrohEndpointKey,
  generateEd25519Signer,
  generateInviteSecret,
  generateKitSecret,
  inviteSecretHash,
  OWNER_CAPABILITIES,
  ROOT_EPOCH,
  randomBytes,
  signStatement,
  type IrohEndpointKey,
  type MailboxMessage,
  type MembershipTarget,
  type StatementSigner,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import {
  closeHttpServer,
  listenLoopback,
  readRequestText,
} from "../../../test/helpers/gateway-integration-fixtures.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { GatewayOpenClawIdConfig } from "../../config/types.gateway.js";
import { serializePluginStoreJson } from "../../plugin-state/plugin-store-validation.js";
import { createOpenClawIdAuthority } from "./authority.js";
import type { LinkCommit } from "./authority.js";
import type { StoredClaw } from "./claw-store.js";
import type { PreparedMemberRole } from "./member-profile-role-contract.js";
import type { OpenClawIdMemberProfiles } from "./member-profiles.js";
import { createOpenClawIdService, type OpenClawIdEffects } from "./service.js";

export const TEST_K_SRV = formatIrohEndpointKey(randomBytes(32)) as IrohEndpointKey;

const clawStateDirs = new WeakMap<object, string>();
const stateDirs = createTempDirTracker();
afterAll(stateDirs.cleanup);
export const nowSeconds = () => Math.floor(Date.now() / 1000);

export function memoryStore() {
  let record: StoredClaw | undefined;
  const profiles = new Map<string, Awaited<ReturnType<OpenClawIdMemberProfiles["read"]>>[string]>();
  const placeholders = new Map<string, { displayName: string; role: string }>();
  return {
    placeholders,
    profiles: {
      inviteProfiles: async () => [],
      ensureInvitePlaceholder: async (input: {
        name: string;
        role: string;
        reuseProfileIds: readonly string[];
      }) => {
        const reused = input.reuseProfileIds.find((id) => placeholders.has(id));
        const id = reused ?? `placeholder:${placeholders.size + 1}`;
        placeholders.set(id, { displayName: input.name, role: input.role });
        return { id, displayName: placeholders.get(id)!.displayName };
      },
      deleteInvitePlaceholders: async (profileIds: readonly string[]) => {
        for (const id of profileIds) {
          placeholders.delete(id);
        }
      },
      link: async () => ({ ok: false, code: "profile_changed" }) as const,
      save: async (input: { accountId: string; name?: string | null; email?: string | null }) => {
        const previous = profiles.get(input.accountId);
        profiles.set(input.accountId, {
          id: previous?.id ?? `profile:${input.accountId}`,
          displayName: previous?.displayName ?? input.name ?? null,
          email: input.email ?? previous?.email ?? null,
          effectiveRole: previous?.effectiveRole,
        });
      },
      prepareRole: async (
        accountId: string,
        role: string,
        onlyIfUnassigned: boolean,
        _membership: Parameters<OpenClawIdMemberProfiles["prepareRole"]>[3],
        isCurrent = () => true,
      ): Promise<PreparedMemberRole | undefined> => {
        const profile = profiles.get(accountId);
        if (!profile || (onlyIfUnassigned && profile.effectiveRole)) {
          return undefined;
        }
        return {
          assignment: { accountId, profileId: profile.id, role, onlyIfUnassigned },
          assertCurrent() {
            if (!isCurrent()) {
              throw new Error("Member profile changed; retry the role assignment.");
            }
          },
          onRoleCommitted() {},
          async settle() {},
        };
      },
      read: async (accountIds: readonly string[]) =>
        Object.fromEntries(
          accountIds.flatMap((id) => {
            const profile = profiles.get(id);
            return profile ? [[id, profile]] : [];
          }),
        ),
    },
    read: async () => record,
    write: async (
      next: StoredClaw,
      assertCurrent?: () => void,
      roles: readonly PreparedMemberRole[] = [],
      onCommitted?: () => void,
    ) => {
      assertCurrent?.();
      serializePluginStoreJson({
        value: next,
        label: "plugin state value",
        errors: {
          invalid: (message) => new Error(message),
          limit: (message) => new Error(message),
        },
      });
      for (const role of roles) {
        role.assertCurrent();
      }
      for (const { assignment } of roles) {
        const profile = profiles.get(assignment.accountId);
        if (profile && (!assignment.onlyIfUnassigned || !profile.effectiveRole)) {
          profile.effectiveRole = assignment.role;
        }
      }
      record = structuredClone(next);
      onCommitted?.();
    },
  };
}

export async function linkedClaw(
  store: {
    read: () => Promise<StoredClaw | undefined>;
    write: (
      record: StoredClaw,
      assertCurrent?: () => void,
      roles?: readonly PreparedMemberRole[],
      onCommitted?: () => void,
    ) => Promise<void>;
    profiles?: OpenClawIdMemberProfiles;
  } = memoryStore(),
  commit?: (
    authority: ReturnType<typeof createOpenClawIdAuthority>,
    stateDir: string,
    input: LinkCommit,
  ) => Promise<{ ok: boolean }>,
) {
  const authority = createOpenClawIdAuthority(store);
  const stateDir = stateDirs.make("openclaw-id-claw-");
  const gatewayKeySeed = Buffer.from(randomBytes(32));
  fs.mkdirSync(path.join(stateDir, "openclaw-id"), { mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, "openclaw-id", "gateway.key"), gatewayKeySeed, {
    mode: 0o600,
  });
  clawStateDirs.set(authority, stateDir);
  const kGw = formatEd25519PublicKey((await ed25519SignerFromSeed(gatewayKeySeed)).publicKey);
  const prep = await authority.prepareLink({
    kSrv: TEST_K_SRV,
    kGw,
    hostname: "studio-k7x2q.claws.example.test",
  });
  if ("ok" in prep) {
    throw new Error(prep.detail);
  }
  const kitSecret = generateKitSecret();
  const root = await deriveRootSigner(kitSecret);
  const device = await generateEd25519Signer();
  const w1 = formatIrohEndpointKey(randomBytes(32));
  const cert = await signStatement(
    "OwnerDeviceCert",
    {
      device_pub: formatEd25519PublicKey(device.publicKey),
      peer_keys: [w1],
      label: "phone",
      scope: "owner",
      caps: [...OWNER_CAPABILITIES],
      issued_at: nowSeconds(),
      expires_at: null,
      root_epoch: ROOT_EPOCH,
    },
    root,
  );
  const change = await signStatement(
    "MembershipChange",
    {
      claw_id: prep.claw_id,
      seq: 1,
      target: { op: "add_owner_device", cert },
      issued_at: nowSeconds(),
    },
    root,
  );
  const binding = await signStatement("ServerBinding", { ...prep, issued_at: nowSeconds() }, root);
  const input = { root_pub: formatEd25519PublicKey(root.publicKey), owner_device: change, binding };
  const linked = commit
    ? await commit(authority, stateDir, input)
    : await authority.commitLink(input, "local_operator", { kSrv: TEST_K_SRV, kGw });
  expect(linked.ok).toBe(true);
  const seq = async () => (await authority.load())?.authority?.seq ?? 0;
  const sign = async (target: MembershipTarget, signer: StatementSigner = device) =>
    signStatement(
      "MembershipChange",
      { claw_id: prep.claw_id, seq: (await seq()) + 1, target, issued_at: nowSeconds() },
      signer,
    );
  return {
    authority,
    store,
    cert,
    device,
    root,
    w1,
    prep,
    sign,
    clawId: prep.claw_id,
    stateDir,
    kit: await encodeKit(kitSecret),
  };
}

export type LinkedClaw = Awaited<ReturnType<typeof linkedClaw>>;

export async function inviteIssuer(status: (body: string) => number | Promise<number> = () => 204) {
  const requests: { body: string; signature: string | null; path: string }[] = [];
  const issuer = createServer((request, response) => {
    void readRequestText(request)
      .then(async (body) => {
        requests.push({
          body,
          signature: request.headers["openclaw-signature"]?.toString() ?? null,
          path: request.url ?? "",
        });
        response.writeHead(await status(body)).end();
      })
      .catch(() => response.destroy());
  });
  const issuerUrl = (await listenLoopback(issuer)) + "/api/auth";
  onTestFinished(() => closeHttpServer(issuer));
  return { config: { enabled: true, issuerUrl }, requests };
}

export function acknowledgedInviteIssuer(): GatewayOpenClawIdConfig {
  const issuerUrl = "https://issuer.example.test/api/auth";
  const originalFetch = globalThis.fetch;
  const send = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (
      request.method === "PUT" &&
      url.origin === new URL(issuerUrl).origin &&
      url.pathname.startsWith("/invite-recipients/")
    ) {
      return new Response(null, { status: 204 });
    }
    return await originalFetch(input, init);
  });
  onTestFinished(() => send.mockRestore());
  return { enabled: true, issuerUrl };
}

export function serviceFor(
  authority: LinkedClaw["authority"],
  config: GatewayOpenClawIdConfig = { enabled: true },
  stateDir = clawStateDirs.get(authority) ?? "/nonexistent/openclaw-id-test",
  options: Pick<Parameters<typeof createOpenClawIdService>[0], "onOwnerAttention"> = {},
) {
  const effects: OpenClawIdEffects = {
    captureConnections: vi.fn((keys: readonly string[]) =>
      keys.map((key) => `conn-${key.slice(5, 9)}`),
    ),
    cancelRuns: vi.fn(async (connections: readonly string[]) => connections.length),
    closeConnections: vi.fn(),
    removeNodePairings: vi.fn(async () => {}),
    reconcileNodePairings: vi.fn(async () => {}),
    revokeDeviceTokens: vi.fn(async (tokens) => [...tokens]),
    describeActivity: vi.fn((keys: readonly string[]) =>
      Object.fromEntries(
        keys.map((key) => [
          key,
          {
            connections: 1,
            lastSeenAt: 1_700_000_000_000,
            runs: [{ runId: "r1", sessionKey: "s1" }],
          },
        ]),
      ),
    ),
  };
  const log = { info: vi.fn(), warn: vi.fn() };
  const service = createOpenClawIdService({
    getConfig: () => config,
    getStateDir: () => stateDir,
    getGatewayServer: () => undefined,
    log,
    createAuthority: async () => authority,
    ...options,
  });
  service.bindEffects(async () => effects);
  onTestFinished(() => service.stop());
  return { service, effects, log };
}

export async function ownerInvite(
  claw: LinkedClaw,
  params: { email: string; role?: string; expiresIn?: number },
) {
  const { invite_id, secret } = generateInviteSecret();
  const proofKey = await deriveInviteProofKey(secret);
  const cap = await signStatement(
    "InviteCap",
    {
      claw_id: claw.clawId,
      invite_id,
      role: params.role ?? "operator",
      audience: { kind: "email", value: params.email },
      label: params.email,
      created_at: nowSeconds(),
      expires_at: nowSeconds() + (params.expiresIn ?? 7 * 86400),
      single_use: true,
      secret_hash: await inviteSecretHash(proofKey),
    },
    claw.device,
  );
  return { inviteId: invite_id, secret, proofKey, cap };
}

export async function redemptionMail(params: {
  clawId: string;
  inviteId: string;
  proofKey: Uint8Array;
  accountId: string;
  email: string;
}) {
  const signer = await generateEd25519Signer();
  const peerKey = formatIrohEndpointKey(randomBytes(32)) as IrohEndpointKey;
  const parts = {
    claw_id: params.clawId,
    invite_id: params.inviteId,
    account_id: params.accountId,
    device_pub: formatEd25519PublicKey(signer.publicKey),
    peer_key: peerKey,
  };
  const redemption = await signStatement(
    "InviteRedemption",
    {
      ...parts,
      label: "Bob browser",
      proof: await computeRedemptionProof(params.proofKey, parts),
      requested_at: nowSeconds(),
    },
    signer,
  );
  return {
    signer,
    peerKey,
    message: {
      message_id: `m-${params.inviteId.slice(0, 6)}`,
      claw_id: params.clawId,
      to: "gateway",
      from: {
        account_id: params.accountId,
        email: params.email,
        display_name: "Bob",
        device_fp: null,
        reported_by: "openclaw-id",
      },
      location_hint: "Lisbon, PT",
      payload: { kind: "invite_redemption", redemption },
      received_at: nowSeconds(),
      expires_at: nowSeconds() + 86400,
    } satisfies MailboxMessage,
  };
}
