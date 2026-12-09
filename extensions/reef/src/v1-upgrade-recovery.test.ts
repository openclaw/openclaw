import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { validateJsonSchemaValue, type JsonSchemaObject } from "openclaw/plugin-sdk/json-schema-runtime";
import {
  createPluginStateKeyedStoreForTests,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import type {
  OpenKeyedStoreOptions,
  PluginDoctorStateMigrationContext,
} from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { stateMigrations } from "../doctor-contract-api.js";
import type { AuditEntry } from "../protocol/audit.js";
import { bodyHash, openClaimed, type MessageBody } from "../protocol/envelope.js";
import type { ReviewRequest } from "../protocol/pipeline.js";
import { verifyReceipt, type SignedReceipt } from "../protocol/receipts.js";
import { ReefChannelConfigSchema } from "./config-schema.js";
import { loadReefIdentityBinding, type ReefIdentityBinding } from "./registration-state.js";
import { ReefInboxCursorStore, loadKeys, openStores } from "./state.js";
import { cleanupStateTestDirectory, createRuntime, createStateTestDirectory } from "./state.test-support.js";
import { openReefTrustStore } from "./trust-store.js";
import type { ReefPeerTrust } from "./friend-types.js";
import type { ReefKeys } from "./types.js";

type FileIdentity = { path: string; sha256: string; bytes: number };
type Expected = {
  keys: ReefKeys;
  binding: ReefIdentityBinding;
  audit: AuditEntry[];
  completedReplay: {
    peer: string;
    id: string;
    envelopeHash: string;
    receipt: SignedReceipt;
    body: MessageBody;
  };
  interruptedReplay: { peer: string; id: string; envelopeHash: string };
  reviews: ReviewRequest[];
  delivered: string[];
  trust: Record<string, ReefPeerTrust>;
};
type RecoveryFixture = {
  files: FileIdentity[];
  vectors: Array<{
    envelope: Parameters<typeof openClaimed>[0]["envelope"];
    sender: { signing: { publicKey: string } };
    body: MessageBody;
  }>;
  recovery?: {
    producerReceipt: FileIdentity;
    config: FileIdentity;
    legacyFiles: Array<{ source: string; destination: string }>;
    expected: FileIdentity;
    baselinePackage: FileIdentity;
    candidatePackage: FileIdentity;
    rollbackPackage: FileIdentity;
    installedSetupReceipt: FileIdentity;
  };
};
const fixturePath = process.env.OPENCLAW_REEF_V1_FIXTURE;
const fixtureDigest = process.env.OPENCLAW_REEF_V1_FIXTURE_SHA256;
let fixture: RecoveryFixture;
let expected: Expected;
let sourceConfig: OpenClawConfig;
let custody: Map<string, Buffer>;
let stateDir = "";
let legacyDir = "";
let config: OpenClawConfig;

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readRecoveryFixture() {
  if (!fixturePath || !/^[0-9a-f]{64}$/.test(fixtureDigest ?? "")) {
    throw new Error("An independently admitted fixture path and SHA256 are required");
  }
  const manifest = await readFile(fixturePath);
  expect(digest(manifest)).toBe(fixtureDigest);
  const schema = JSON.parse(
    await readFile(
      new URL("../testdata/v1-compatibility/manifest.schema.json", import.meta.url),
      "utf8",
    ),
  ) as JsonSchemaObject;
  const validation = validateJsonSchemaValue({
    schema,
    value: JSON.parse(manifest.toString("utf8")) as unknown,
    applyDefaults: false,
  });
  if (!validation.ok) {
    throw new Error(JSON.stringify(validation.errors));
  }
  const selected = validation.value as RecoveryFixture;
  if (!selected.recovery) {
    throw new Error("Authentic released-state and installed recovery receipts are required");
  }
  const root = await realpath(path.dirname(fixturePath));
  const files = new Map<string, Buffer>();
  const identities = new Map<string, FileIdentity>();
  for (const entry of selected.files) {
    if (files.has(entry.path)) {
      throw new Error("Duplicate fixture file");
    }
    const resolved = await realpath(path.resolve(root, entry.path));
    if (!resolved.startsWith(root + path.sep)) {
      throw new Error("Fixture file escapes custody");
    }
    const bytes = await readFile(resolved);
    expect(bytes.length, entry.path).toBe(entry.bytes);
    expect(digest(bytes), entry.path).toBe(entry.sha256);
    files.set(entry.path, bytes);
    identities.set(entry.path, entry);
  }
  const requireFile = (entry: FileIdentity) => {
    expect(identities.get(entry.path)).toEqual(entry);
    return files.get(entry.path)!;
  };
  for (const receipt of [
    selected.recovery.producerReceipt,
    selected.recovery.baselinePackage,
    selected.recovery.candidatePackage,
    selected.recovery.rollbackPackage,
    selected.recovery.installedSetupReceipt,
  ]) {
    requireFile(receipt);
  }
  const expectedValue: unknown = JSON.parse(requireFile(selected.recovery.expected).toString("utf8"));
  const expectedValidation = validateJsonSchemaValue({
    schema: { $defs: schema.$defs, $ref: "#/$defs/recoveryExpected" } as JsonSchemaObject,
    value: expectedValue,
    applyDefaults: false,
  });
  if (!expectedValidation.ok) {
    throw new Error(JSON.stringify(expectedValidation.errors));
  }
  expect(selected.recovery.legacyFiles.map((entry) => entry.destination).toSorted()).toEqual([
    "audit.jsonl",
    "delivered.json",
    "identity.json",
    "keys.json",
    "replay.jsonl",
    "reviews.json",
    "setup-session.json",
  ]);
  for (const entry of selected.recovery.legacyFiles) {
    if (!files.has(entry.source)) {
      throw new Error("Missing authentic legacy file");
    }
  }
  return {
    fixture: selected,
    expected: expectedValidation.value as Expected,
    sourceConfig: JSON.parse(
      requireFile(selected.recovery.config).toString("utf8"),
    ) as OpenClawConfig,
    custody: files,
  };
}

function params() {
  const env = { OPENCLAW_STATE_DIR: stateDir };
  const context: PluginDoctorStateMigrationContext = {
    openPluginStateKeyedStore<T>(options: OpenKeyedStoreOptions) {
      return createPluginStateKeyedStoreForTests<T>("reef", { ...options, env });
    },
  };
  return { config, env, stateDir, oauthDir: path.join(stateDir, "oauth"), context };
}

async function migrate() {
  for (const migration of stateMigrations) {
    if (await migration.detectLegacyState(params())) {
      const result = await migration.migrateLegacyState(params());
      expect(result.warnings, migration.id).toEqual([]);
    }
  }
}

async function reopen() {
  await closeOpenClawStateDatabaseAsync();
  resetPluginStateStoreForTests();
  return createRuntime(stateDir);
}

async function expectPreserved() {
  const runtime = createRuntime(stateDir);
  const keys = await loadKeys(runtime);
  expect(keys).toEqual(expected.keys);
  expect(await loadReefIdentityBinding(runtime)).toEqual(expected.binding);
  const stores = await openStores(runtime, keys);
  expect(await stores.audit.entries()).toEqual(expected.audit);
  const completed = expected.completedReplay;
  expect(verifyReceipt(completed.receipt, keys.signing.publicKey)).toBe(true);
  expect(completed.receipt.bodyHash).toBe(bodyHash(completed.body));
  expect(await stores.replay.claim(completed.peer, completed.id, completed.envelopeHash)).toBe("duplicate");
  expect(await stores.replay.completed(completed.peer, completed.id)).toEqual({
    receipt: completed.receipt,
    body: completed.body,
  });
  expect(await stores.reviews.list()).toEqual(expected.reviews);
  for (const review of expected.reviews) {
    expect((await stores.reviews.observeDecision(review.approvalDigest)).value).toBe("pending");
  }
  for (const id of expected.delivered) {
    expect(await stores.delivered.status(id)).toBe("delivered");
  }
  const reef = ReefChannelConfigSchema.parse(expected.binding);
  const trust = openReefTrustStore(runtime, reef);
  for (const [peer, value] of Object.entries(expected.trust)) {
    expect(await trust.get(peer)).toEqual(value);
  }
  return { runtime, stores };
}

describe.skipIf(!fixturePath && !fixtureDigest)("Reef v1 authentic durable recovery", () => {
  beforeAll(async () => {
    ({ fixture, expected, sourceConfig, custody } = await readRecoveryFixture());
  });
  beforeEach(async () => {
    stateDir = createStateTestDirectory();
    legacyDir = path.join(stateDir, "data", "reef");
    await mkdir(legacyDir, { recursive: true });
    config = {
      ...sourceConfig,
      channels: {
        ...sourceConfig.channels,
        reef: { ...sourceConfig.channels?.reef, stateDir: legacyDir },
      },
    } as OpenClawConfig;
    for (const entry of fixture.recovery!.legacyFiles) {
      await writeFile(path.join(legacyDir, entry.destination), custody.get(entry.source)!, {
        mode: 0o600,
        flag: "wx",
      });
    }
  });
  afterEach(async () => {
    if (stateDir) {
      await cleanupStateTestDirectory(stateDir);
    }
    stateDir = "";
  });

  it("V1-06 imports authentic durable state and retains it across physical close/reopen", async () => {
    await migrate();
    await expectPreserved();
    const { stores: importedStores } = await expectPreserved();
    const interrupted = expected.interruptedReplay;
    const differentEnvelopeHash =
      (interrupted.envelopeHash.startsWith("0") ? "1" : "0") + interrupted.envelopeHash.slice(1);
    expect(await importedStores.replay.claim(interrupted.peer, interrupted.id, differentEnvelopeHash)).toBe(
      "mismatch",
    );
    await reopen();
    const { runtime, stores } = await expectPreserved();
    expect(await stores.replay.claim(interrupted.peer, interrupted.id, differentEnvelopeHash)).toBe("mismatch");
    expect(await stores.replay.claim(interrupted.peer, interrupted.id, interrupted.envelopeHash)).toBe("new");
    await stores.replay.release(interrupted.peer, interrupted.id);
    const cursor = new ReefInboxCursorStore(runtime, expected.binding);
    await cursor.advance(17);
    await reopen();
    const { stores: reopenedStores } = await expectPreserved();
    expect(await reopenedStores.replay.claim(interrupted.peer, interrupted.id, differentEnvelopeHash)).toBe(
      "mismatch",
    );
    expect(await new ReefInboxCursorStore(createRuntime(stateDir), expected.binding).load()).toBe(17);
    await migrate();
    await expectPreserved();
    for (const entry of fixture.recovery!.legacyFiles) {
      expect(await readFile(path.join(legacyDir, entry.destination + ".migrated"))).toEqual(
        custody.get(entry.source),
      );
    }
  });

  it("V1-07 retains the migration barrier after interruption and resumes from actual archived bytes", async () => {
    const first = stateMigrations.find((entry) => entry.id === "reef-keys-json-to-plugin-state");
    if (!first) {
      throw new Error("Maintained identity migration is missing");
    }
    expect((await first.migrateLegacyState(params())).warnings).toEqual([]);
    await reopen();
    await expect(loadKeys(createRuntime(stateDir))).rejects.toThrow();
    await migrate();
    await reopen();
    await expectPreserved();
    const vector = fixture.vectors.find((entry) => entry.envelope.id === expected.completedReplay.id);
    if (!vector) {
      throw new Error("Missing authentic completed envelope");
    }
    const { stores } = await expectPreserved();
    await expect(
      openClaimed({
        envelope: vector.envelope,
        self: vector.envelope.to,
        recipientEncryptionSecretKey: expected.keys.encryption.secretKey,
        senderSigningPublicKey: vector.sender.signing.publicKey,
        replayStore: stores.replay,
        now: vector.envelope.ts,
      }),
    ).resolves.toEqual({
      claim: "duplicate",
      receipt: expected.completedReplay.receipt,
      body: vector.body,
    });
  });
});
