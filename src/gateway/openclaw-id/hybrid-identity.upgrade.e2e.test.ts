import assert from "node:assert/strict";
import { createPrivateKey, sign } from "node:crypto";
import { stat } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import {
  ConnectErrorDetailCodes,
  readConnectErrorDetailCode,
} from "../../../packages/gateway-protocol/src/connect-error-details.js";
import {
  bytesToBase64url,
  canonicalize,
  decodeKit,
  deriveRootSigner,
  ed25519SignerFromSeed,
  formatEd25519PublicKey,
  signHybridIdentityEnvelope,
  signStatement,
  type HybridIdentityKeySet,
  type HybridIdentityAlgorithm,
  type HybridIdentityMembershipBody,
  type HybridIdentitySigner,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { acquireGatewayTestClient } from "../../../test/helpers/gateway-client.js";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.js";
import { loadOrCreateDeviceIdentity } from "../../infra/device-identity.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { type GatewayClient, isGatewayProtocolResponseError } from "../client.js";
import { createGatewayHybridIdentityDeviceAuth } from "../hybrid-identity-device-auth.js";
import { startGatewayWithClient } from "../test-helpers.e2e.js";
import { createAuthorityGatewayTestEnv } from "../test-helpers.env.js";
import { readStoredClaw, writeStoredClaw } from "./claw-store.js";
import { ephemeralMlDsa87 } from "./hybrid-identity.test-support.js";
import { linkedClaw } from "./openclaw-id.test-support.js";

type Status = {
  clawId: string;
  rootPub: string;
  seq: number;
  storeId: string;
  admissionDigest: string;
  binding: HybridIdentityKeySet | null;
};

// A real Gateway and the retained SQLite owner suffice for this local identity
// contract. No issuer, Discovery, relay, operator state, or campaign supervisor
// is needed to exercise an already linked claw's owner-device upgrade.
it(
  "upgrades an existing owner through Gateway RPC and preserves recovery across restart",
  {
    timeout: 180_000,
  },
  async () => {
    await withOpenClawTestState(
      {
        label: "hybrid-identity-gateway-upgrade",
        env: {
          ...createAuthorityGatewayTestEnv(),
          OPENCLAW_SKIP_PROVIDERS: "1",
          OPENCLAW_HYBRID_IDENTITY_EVALUATION: "1",
        },
      },
      async (state) => {
        const token = "hybrid-identity-isolated-gateway-token";
        const selectedIdentity = loadOrCreateDeviceIdentity({
          path: state.path("selected-client", "client", "credentials.sqlite"),
        });
        const privateKey = createPrivateKey(selectedIdentity.privateKeyPem);
        const selected = await ed25519SignerFromSeed(
          privateKey.export({ type: "pkcs8", format: "der" }).subarray(-32),
        );
        const devicePub = formatEd25519PublicKey(selected.publicKey);
        const claw = await linkedClaw({ read: readStoredClaw, write: writeStoredClaw });
        const root = await deriveRootSigner(await decodeKit(claw.kit));
        const now = () => Math.floor(Date.now() / 1000);
        const cert = await signStatement(
          "OwnerDeviceCert",
          {
            ...claw.cert.body,
            device_pub: devicePub,
            label: "existing selected owner",
            issued_at: now(),
          },
          root,
        );
        expect(
          await claw.authority.submit(
            await claw.sign(
              {
                op: "add_owner_device",
                cert,
              },
              root,
            ),
            "local_operator",
          ),
        ).toMatchObject({ ok: true });
        await closeOpenClawStateDatabaseAsync();

        const ml = ephemeralMlDsa87();
        const providers = {
          ed25519: (message: Uint8Array<ArrayBuffer>) => selected.sign(message),
          "ml-dsa-87": async (message: Uint8Array<ArrayBuffer>) =>
            sign(null, message, ml.privateKey),
        };
        const cfg = {
          gateway: { openclawId: { enabled: true }, auth: { mode: "token", token } },
          plugins: { enabled: false, slots: { memory: "none" } },
          models: { catalogRefresh: { enabled: false } },
          cron: { enabled: false },
          update: { checkOnStart: false },
        };
        let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
        const clients = new Set<GatewayClient>();
        const start = async () => {
          assert.equal(gateway, undefined);
          gateway = await startGatewayWithClient({ cfg, configPath: state.configPath, token });
          clients.add(gateway.client);
          await gateway.server.startupSettled;
        };
        const stop = async () => {
          await Promise.all([...clients].map((client) => client.stopAndWait()));
          clients.clear();
          if (gateway) {
            await gateway.server.close({ reason: "hybrid identity upgrade restart" });
            gateway = undefined;
          }
        };
        const corruptSignature = (wire: string, algorithm: HybridIdentityAlgorithm) => {
          const envelope = JSON.parse(wire) as {
            signers: HybridIdentitySigner[];
            signatures: Array<{ kid: string; sig: string }>;
          };
          const kid = envelope.signers.find((entry) => entry.alg === algorithm)!.kid;
          const signature = envelope.signatures.find((entry) => entry.kid === kid)!;
          const bytes = Buffer.from(signature.sig, "base64url");
          bytes[0] = bytes[0]! ^ 1;
          signature.sig = bytes.toString("base64url");
          return canonicalize(envelope);
        };
        const connect = async (
          signers?: HybridIdentitySigner[],
          invalidAlgorithm?: HybridIdentityAlgorithm,
        ) => {
          assert(gateway);
          const url = `ws://127.0.0.1:${gateway.port}`;
          const client = await acquireGatewayTestClient(
            {
              url,
              token,
              deviceIdentity: selectedIdentity,
              sharedStateMode: "read-only",
              role: "operator",
              scopes: ["operator.admin"],
              ...(signers
                ? {
                    hybridIdentityDeviceAuth: async (params) => {
                      const wire = await createGatewayHybridIdentityDeviceAuth({
                        clawId: claw.clawId,
                        host: new URL(url).host,
                        signers,
                        providers,
                      })(params);
                      return invalidAlgorithm ? corruptSignature(wire, invalidAlgorithm) : wire;
                    },
                  }
                : {}),
            },
            {
              timeoutMs: 30_000,
              timeoutMessage: "hybrid identity connect timed out",
              closeMessage: "hybrid identity connect closed",
            },
          );
          clients.add(client);
          return client;
        };
        const rpc = <T>(
          client: GatewayClient,
          action: string,
          input: Record<string, unknown> = {},
        ) => client.request<T>("openclawId.authority", { action, ...input });
        const status = (client: GatewayClient) =>
          rpc<Status>(client, "identity_upgrade_status", { devicePub });
        const databaseIdentity = async () => {
          const value = await stat(resolveOpenClawStateSqlitePath());
          return { device: value.dev, inode: value.ino };
        };

        await runQaGatewayFixture(
          async () => {
            await start();
            const physical = await databaseIdentity();
            let client = await connect();
            const before = await status(client);
            expect(before).toMatchObject({ clawId: claw.clawId, binding: null });
            const preparation = await rpc<{
              signers: HybridIdentitySigner[];
              body: HybridIdentityMembershipBody;
            }>(client, "identity_upgrade_prepare", {
              devicePub,
              mlDsaPublicKey: bytesToBase64url(ml.publicKey),
              operationId: "a".repeat(32),
            });
            const wire = await signHybridIdentityEnvelope(
              "MembershipChange",
              preparation.body,
              preparation.signers,
              providers,
            );
            expect(wire[0]).toBe("{");
            const duplicateKey = `{"v":2,${wire.slice(1)}`;
            expect(JSON.parse(duplicateKey)).toEqual(JSON.parse(wire));
            await expect(
              rpc(client, "identity_upgrade_commit", { statement: duplicateKey }),
            ).rejects.toMatchObject({
              code: "INVALID_REQUEST",
              details: { code: "malformed" },
            });
            expect(await status(client)).toEqual(before);
            for (const algorithm of ["ed25519", "ml-dsa-87"] as const) {
              await expect(
                rpc(client, "identity_upgrade_commit", {
                  statement: corruptSignature(wire, algorithm),
                }),
              ).rejects.toMatchObject({
                code: "INVALID_REQUEST",
                details: { code: "bad_signature" },
              });
              expect(await status(client)).toEqual(before);
            }
            expect(await rpc(client, "identity_upgrade_commit", { statement: wire })).toMatchObject(
              { status: "applied" },
            );
            const bound = await status(client);
            expect(bound).toMatchObject({
              clawId: before.clawId,
              rootPub: before.rootPub,
              seq: before.seq + 1,
              storeId: before.storeId,
              binding: { floor: "legacy1" },
            });

            await stop();
            await start();
            expect(await databaseIdentity()).toEqual(physical);
            client = await connect();
            expect(await rpc(client, "identity_upgrade_commit", { statement: wire })).toMatchObject(
              { status: "applied", removal: null },
            );
            const reopened = await status(client);
            expect(reopened).toMatchObject({
              seq: bound.seq,
              storeId: bound.storeId,
              binding: { digest: bound.binding!.digest, floor: "legacy1" },
            });
            const recovery = await signStatement(
              "MembershipChange",
              {
                claw_id: claw.clawId,
                seq: reopened.seq + 1,
                issued_at: now(),
                target: {
                  op: "add_owner_device",
                  cert: await signStatement(
                    "OwnerDeviceCert",
                    { ...cert.body, issued_at: now() },
                    root,
                  ),
                },
              },
              root,
            );
            expect(
              await rpc(client, "identity_upgrade_recover", { statement: recovery }),
            ).toMatchObject({ status: "applied" });
            const recovered = await status(client);
            expect(recovered.binding?.recovery).toMatchObject({
              binding_seq: bound.seq,
              membership_seq: recovered.seq,
              store_id: recovered.storeId,
            });
            const floor: HybridIdentityMembershipBody = {
              claw_id: claw.clawId,
              seq: recovered.seq + 1,
              issued_at: now(),
              target: {
                ...preparation.body.target,
                op: "set_identity_floor",
                operation_id: "b".repeat(32),
                admission_digest: recovered.admissionDigest,
                recovery_source_digest: recovered.binding!.recovery!.source_digest,
              },
            };
            expect(
              await rpc(client, "identity_upgrade_floor", {
                statement: await signHybridIdentityEnvelope(
                  "MembershipChange",
                  floor,
                  preparation.signers,
                  providers,
                ),
              }),
            ).toMatchObject({ status: "applied" });
            const upgraded = await connect(preparation.signers);
            expect(await status(upgraded)).toMatchObject({
              seq: floor.seq,
              binding: { floor: "ed25519-ml-dsa-87" },
            });

            await stop();
            // Turning evaluation writes off is a compatible rollback; it cannot
            // withdraw a persisted identity floor or recreate a legacy private key.
            vi.stubEnv("OPENCLAW_HYBRID_IDENTITY_EVALUATION", "0");
            await start();
            expect(await databaseIdentity()).toEqual(physical);
            try {
              await connect();
              assert.fail("the selected legacy identity was admitted after its floor");
            } catch (error) {
              assert(isGatewayProtocolResponseError(error));
              expect(error.code).toBe("INVALID_REQUEST");
              expect(readConnectErrorDetailCode(error.details)).toBe(
                ConnectErrorDetailCodes.DEVICE_AUTH_SIGNATURE_INVALID,
              );
            }
            for (const algorithm of ["ed25519", "ml-dsa-87"] as const) {
              try {
                await connect(preparation.signers, algorithm);
                assert.fail(`Gateway accepted an invalid ${algorithm} signature`);
              } catch (error) {
                assert(isGatewayProtocolResponseError(error));
                expect(readConnectErrorDetailCode(error.details)).toBe(
                  ConnectErrorDetailCodes.DEVICE_AUTH_SIGNATURE_INVALID,
                );
              }
            }
            const current = await connect(preparation.signers);
            expect(await status(current)).toMatchObject({
              clawId: before.clawId,
              rootPub: before.rootPub,
              seq: floor.seq,
              storeId: before.storeId,
              binding: { floor: "ed25519-ml-dsa-87" },
            });
            // An unselected legacy client still has the existing operator authority.
            expect(await status(gateway!.client)).toMatchObject({ seq: floor.seq });
            expect(
              loadOrCreateDeviceIdentity({
                path: state.path("selected-client", "client", "credentials.sqlite"),
              }),
            ).toEqual(selectedIdentity);
          },
          stop,
          () => vi.unstubAllEnvs(),
        );
      },
    );
  },
);
