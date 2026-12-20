import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import type { Client } from "pg";
import { z } from "zod";
import { agentDatabaseLeaseProvenanceForIdentity } from "../state/openclaw-agent-db-lease-provenance.js";
import { readBackupEngineImage } from "./database-engine/physical-store-inspection.js";
import {
  assertDatabasePortNamespaceOwner,
  readPostgresStoreMetadata,
} from "./database-engine/postgres-store-metadata.js";
import { quoteSqliteIdentifier as quote } from "./sqlite-schema-sql.js";
import {
  type CaptureGatewayOwner,
  type GatewayReleaseProof,
  MAX_GATEWAY_RELEASE_CLAIMS,
} from "./update-postgres-gateway-release.js";

const claimSchema = z
  .object({
    lease_id: z.string().uuid(),
    agent_id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    path: z.string(),
    owner_pid: z.number().int().positive(),
    owner_start_time: z.number().int().nonnegative(),
    opened_at: z.number().int().positive().safe(),
    provenance: z.string().regex(/^process-v1:[a-f0-9]{64}$/),
  })
  .strict();

type AgentReleaseClaim = NonNullable<GatewayReleaseProof["agentRelease"]>["claims"][number];

async function bindAgentClaim(
  client: Client,
  namespace: string,
  owner: CaptureGatewayOwner,
  row: z.infer<typeof claimSchema>,
  digest: string,
  expected?: AgentReleaseClaim,
): Promise<AgentReleaseClaim | undefined> {
  const relative = path.join("agents", row.agent_id, "agent", "openclaw-agent.sqlite");
  const file = path.join(owner.stateDir, relative);
  if (
    row.path !== file ||
    row.owner_pid !== owner.pid ||
    row.owner_start_time !== owner.startTime
  ) {
    return undefined;
  }
  const registered = await client.query<{ agent_id: string; path: string }>(
    `SELECT agent_id,path FROM ${quote(namespace)}.agent_databases WHERE agent_id=$1 OR path=ANY($2::text[]) LIMIT 2`,
    [row.agent_id, [relative, file]],
  );
  if (
    registered.rows.length !== 1 ||
    registered.rows[0]?.agent_id !== row.agent_id ||
    ![relative, file].includes(registered.rows[0].path)
  ) {
    return undefined;
  }
  if (fs.realpathSync(file) !== file) {
    return undefined;
  }
  const st = fs.lstatSync(file, { bigint: true });
  const identity = `${st.dev}:${st.ino}`;
  if (
    !st.isFile() ||
    st.nlink !== 1n ||
    (expected
      ? identity !== expected.fileIdentity
      : agentDatabaseLeaseProvenanceForIdentity(identity) !== row.provenance)
  ) {
    return undefined;
  }
  const anchor = readBackupEngineImage(file, file);
  if (
    anchor.engine !== "postgres" ||
    anchor.namespace === namespace ||
    !z.string().uuid().safeParse(anchor.storeId).success
  ) {
    return undefined;
  }
  await assertDatabasePortNamespaceOwner(client, anchor.namespace);
  if ((await readPostgresStoreMetadata(client, anchor)).store !== "agent") {
    return undefined;
  }
  const meta = await client.query<{ agent_id: string; role: string }>(
    `SELECT agent_id,role FROM ${quote(anchor.namespace)}.schema_meta WHERE meta_key='primary'`,
  );
  const end = fs.lstatSync(file, { bigint: true });
  if (
    meta.rows.length !== 1 ||
    meta.rows[0]?.agent_id !== row.agent_id ||
    meta.rows[0].role !== "agent" ||
    st.dev !== end.dev ||
    st.ino !== end.ino ||
    end.nlink !== 1n ||
    fs.realpathSync(file) !== file
  ) {
    return undefined;
  }
  return {
    leaseId: row.lease_id,
    digest,
    storeId: anchor.storeId,
    namespace: anchor.namespace,
    fileIdentity: identity,
  };
}

export async function matchesBoundAgentClaim(
  client: Client,
  namespace: string,
  owner: CaptureGatewayOwner,
  raw: string,
  expected: AgentReleaseClaim,
) {
  const digest = sha256Hex(raw);
  if (digest !== expected.digest) {
    return false;
  }
  const row = claimSchema.safeParse(JSON.parse(raw)).data;
  return (
    row !== undefined &&
    isDeepStrictEqual(
      await bindAgentClaim(client, namespace, owner, row, digest, expected),
      expected,
    )
  );
}

export function observePostgresAgentClaimRelease(owner: CaptureGatewayOwner) {
  const claims = new Map<string, { row: z.infer<typeof claimSchema>; digest: string }>();
  const remaining = createHash("sha256");
  let rows = 0;
  let valid = true;
  return {
    read(this: void, raw: string) {
      if (!valid) {
        return;
      }
      const value = JSON.parse(raw) as { owner_pid?: unknown };
      if (value.owner_pid !== owner.pid) {
        remaining.update(raw).update("\n");
        rows++;
        return;
      }
      const row = claimSchema.safeParse(value).data;
      if (
        !row ||
        row.owner_start_time !== owner.startTime ||
        claims.has(row.agent_id) ||
        claims.size >= MAX_GATEWAY_RELEASE_CLAIMS ||
        row.opened_at > Date.now()
      ) {
        valid = false;
        return;
      }
      claims.set(row.agent_id, { row, digest: sha256Hex(raw) });
    },
    async bind(client: Client, namespace: string, total?: number) {
      if (!valid || !claims.size || total !== rows + claims.size) {
        return undefined;
      }
      await client.query("SAVEPOINT capture_agent_claims");
      try {
        const bound: AgentReleaseClaim[] = [];
        for (const { row, digest } of claims.values()) {
          const binding = await bindAgentClaim(client, namespace, owner, row, digest);
          if (!binding) {
            return undefined;
          }
          bound.push(binding);
        }
        return { claims: bound, remaining: { rows, sha256: remaining.digest("hex") } };
      } catch {
        await client.query("ROLLBACK TO SAVEPOINT capture_agent_claims");
        return undefined;
      } finally {
        await client.query("RELEASE SAVEPOINT capture_agent_claims");
      }
    },
  };
}
