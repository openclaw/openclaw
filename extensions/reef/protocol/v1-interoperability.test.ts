import { createHash } from "node:crypto";
import { appendFile, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { validateJsonSchemaValue, type JsonSchemaObject } from "openclaw/plugin-sdk/json-schema-runtime";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuditStore } from "./audit.js";
import { canonicalBytes, sha256Hex } from "./canonical.js";
import {
  bodyHash,
  openClaimed,
  seal,
  type Envelope,
  type MessageBody,
  type ReplayStore,
} from "./envelope.js";
import type { IdentityKeyPair } from "./identity.js";
import { confirmDelivery, signReceipt, verifyReceipt, type SignedReceipt } from "./receipts.js";

type FileIdentity = { path: string; sha256: string; bytes: number };
type SourceIdentity = {
  repository: string;
  commit: string;
  baselineCommit: string;
  tree: string;
  sourceManifest: FileIdentity;
  compilerReceipt: FileIdentity;
  buildReceipt: FileIdentity;
  installedManifest: FileIdentity;
};
type Vector = {
  producer: "standalone" | "bundled";
  sender: IdentityKeyPair;
  recipient: IdentityKeyPair;
  wrongRecipient: IdentityKeyPair;
  body: MessageBody;
  envelope: Envelope;
  canonicalEnvelopeBase64: string;
  bodyHash: string;
  receipt: SignedReceipt;
  canonicalReceiptBase64: string;
  producerReceipt: FileIdentity;
};
type Fixture = {
  standalone: SourceIdentity;
  bundled: SourceIdentity;
  files: FileIdentity[];
  entrypoints: { protocol: string; node: string };
  vectors: Vector[];
  baselines: Array<{
    case: string;
    sourceCommit: string;
    commandReceipt: FileIdentity;
    stdout: FileIdentity;
    stderr: FileIdentity;
    independentAcceptance: FileIdentity;
  }>;
};
type Protocol = {
  seal: typeof seal;
  openClaimed: typeof openClaimed;
  canonicalBytes: typeof canonicalBytes;
  bodyHash: typeof bodyHash;
  signReceipt: typeof signReceipt;
  verifyReceipt: typeof verifyReceipt;
  confirmDelivery: typeof confirmDelivery;
};
type DurableReplay = ReplayStore & {
  readonly path: string;
  consume(peer: string, id: string): Promise<void>;
};
type NodeProtocol = {
  FileReplayStore: new (file: string, key: Uint8Array) => DurableReplay;
  JsonlAuditStore: new (file: string, key: Uint8Array) => AuditStore;
};
const bundled: Protocol = {
  seal,
  openClaimed,
  canonicalBytes,
  bodyHash,
  signReceipt,
  verifyReceipt,
  confirmDelivery,
};
const fixturePath = process.env.OPENCLAW_REEF_V1_FIXTURE;
const fixtureDigest = process.env.OPENCLAW_REEF_V1_FIXTURE_SHA256;
let fixture: Fixture;
let standalone: Protocol;
let durable: NodeProtocol;
let temporary = "";
let sequence = 0;

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function admittedFixture() {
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
  const value: unknown = JSON.parse(manifest.toString("utf8"));
  const validation = validateJsonSchemaValue({ schema, value, applyDefaults: false });
  if (!validation.ok) {
    throw new Error(JSON.stringify(validation.errors));
  }
  const selected = validation.value as Fixture;
  const root = await realpath(path.dirname(fixturePath));
  const files = new Map<string, FileIdentity>();
  for (const entry of selected.files) {
    if (files.has(entry.path)) {
      throw new Error("Duplicate fixture file: " + entry.path);
    }
    const resolved = await realpath(path.resolve(root, entry.path));
    if (!resolved.startsWith(root + path.sep)) {
      throw new Error("Fixture file escapes custody");
    }
    const bytes = await readFile(resolved);
    expect(bytes.length, entry.path).toBe(entry.bytes);
    expect(digest(bytes), entry.path).toBe(entry.sha256);
    files.set(entry.path, entry);
  }
  const requireFile = (entry: FileIdentity) => expect(files.get(entry.path)).toEqual(entry);
  for (const source of [selected.standalone, selected.bundled]) {
    for (const entry of [
      source.sourceManifest,
      source.compilerReceipt,
      source.buildReceipt,
      source.installedManifest,
    ]) {
      requireFile(entry);
    }
  }
  expect(selected.standalone.repository).toBe("openclaw/reef");
  expect(selected.bundled.repository).toBe("openclaw/openclaw");
  expect(selected.vectors.map((entry) => entry.producer).toSorted()).toEqual(["bundled", "standalone"]);
  expect(selected.baselines.map((entry) => entry.case).toSorted()).toEqual(["B01", "B02", "B03", "B04"]);
  for (const baseline of selected.baselines) {
    expect(baseline.sourceCommit).toBe(
      baseline.case === "B04"
        ? selected.bundled.baselineCommit
        : selected.standalone.baselineCommit,
    );
    for (const entry of [
      baseline.commandReceipt,
      baseline.stdout,
      baseline.stderr,
      baseline.independentAcceptance,
    ]) {
      requireFile(entry);
    }
  }
  for (const vector of selected.vectors) {
    requireFile(vector.producerReceipt);
  }
  for (const entrypoint of Object.values(selected.entrypoints)) {
    if (!files.has(entrypoint) || !entrypoint.endsWith(".js")) {
      throw new Error("Unadmitted emitted entrypoint");
    }
  }
  const protocol: Protocol = await import(
    pathToFileURL(path.resolve(root, selected.entrypoints.protocol)).href
  );
  const node: NodeProtocol = await import(
    pathToFileURL(path.resolve(root, selected.entrypoints.node)).href
  );
  for (const name of Object.keys(bundled) as Array<keyof Protocol>) {
    expect(typeof protocol[name], name).toBe("function");
  }
  expect(typeof node.FileReplayStore).toBe("function");
  expect(typeof node.JsonlAuditStore).toBe("function");
  return { fixture: selected, standalone: protocol, durable: node };
}

function replay() {
  return new durable.FileReplayStore(
    path.join(temporary, String(sequence++) + ".jsonl"),
    new Uint8Array(32).fill(19),
  );
}

function options(vector: Vector, store: ReplayStore, envelope = vector.envelope) {
  return {
    envelope,
    self: vector.envelope.to,
    recipientEncryptionSecretKey: vector.recipient.encryption.secretKey,
    senderSigningPublicKey: vector.sender.signing.publicKey,
    replayStore: store,
    now: vector.envelope.ts,
  };
}

function flip(value: string): string {
  return (value[0] === "A" ? "B" : "A") + value.slice(1);
}

describe.skipIf(!fixturePath && !fixtureDigest)("Reef v1 admitted interoperability", () => {
  beforeAll(async () => {
    ({ fixture, standalone, durable } = await admittedFixture());
    temporary = await mkdtemp(path.join(os.tmpdir(), "openclaw-reef-v1-"));
  });
  afterAll(async () => {
    if (temporary) {
      await rm(temporary, { recursive: true, force: true });
    }
  });

  it("V1-01 and V1-02 open authentic opposite-implementation bytes and receipts", async () => {
    for (const vector of fixture.vectors) {
      const consumer = vector.producer === "standalone" ? bundled : standalone;
      expect(Buffer.from(consumer.canonicalBytes(vector.envelope)).toString("base64")).toBe(
        vector.canonicalEnvelopeBase64,
      );
      expect(consumer.bodyHash(vector.body)).toBe(vector.bodyHash);
      const store = replay();
      await expect(consumer.openClaimed(options(vector, store))).resolves.toEqual({
        claim: "new",
        body: vector.body,
        envelopeHash: sha256Hex(canonicalBytes(vector.envelope)),
      });
      expect(consumer.verifyReceipt(vector.receipt, vector.recipient.signing.publicKey)).toBe(true);
      expect(Buffer.from(consumer.canonicalBytes(vector.receipt)).toString("base64")).toBe(
        vector.canonicalReceiptBase64,
      );
      const { signature: _signature, ...receiptBody } = vector.receipt;
      expect(consumer.signReceipt(receiptBody, vector.recipient.signing.secretKey)).toEqual(vector.receipt);
      expect(vector.receipt.id).toBe(vector.envelope.id);
      expect(vector.receipt.bodyHash).toBe(vector.bodyHash);
      expect(vector.receipt.status).toBe("accepted");
      await store.complete(
        vector.envelope.from.split("#")[0]!,
        vector.envelope.id,
        vector.receipt,
        vector.body,
      );
      await expect(consumer.openClaimed(options(vector, store))).resolves.toEqual({
        claim: "duplicate",
        receipt: vector.receipt,
        body: vector.body,
      });
    }
  });

  it("V1-02 crosses both real writers and opposite receivers with fresh ciphertext", async () => {
    for (const [producer, consumer] of [[bundled, standalone], [standalone, bundled]] as const) {
      const vector = fixture.vectors[0]!;
      const envelope = producer.seal({
        id: vector.envelope.id,
        from: vector.envelope.from,
        to: vector.envelope.to,
        ts: vector.envelope.ts,
        body: vector.body,
        senderSigningSecretKey: vector.sender.signing.secretKey,
        recipientEncryptionPublicKey: vector.recipient.encryption.publicKey,
      });
      await expect(consumer.openClaimed(options(vector, replay(), envelope))).resolves.toMatchObject({
        claim: "new",
        body: vector.body,
      });
      const receipt = consumer.signReceipt(
        {
          id: envelope.id,
          bodyHash: consumer.bodyHash(vector.body),
          auditHead: vector.receipt.auditHead,
          status: "accepted",
        },
        vector.recipient.signing.secretKey,
      );
      expect(producer.verifyReceipt(receipt, vector.recipient.signing.publicKey)).toBe(true);
      expect(producer.verifyReceipt(receipt, vector.wrongRecipient.signing.publicKey)).toBe(false);
    }
  });

  it("V1-03 rejects changed signed fields before claiming and releases failed decryption", async () => {
    for (const consumer of [bundled, standalone]) {
      const vector = fixture.vectors[0]!;
      const envelope = vector.envelope;
      const changes = [
        { v: 2 },
        { id: envelope.id.slice(0, -1) + (envelope.id.endsWith("1") ? "2" : "1") },
        { from: envelope.from === "changed#1" ? "other#1" : "changed#1" },
        { to: envelope.to === "changed#1" ? "other#1" : "changed#1" },
        { ts: envelope.ts + 1 },
        { epk: flip(envelope.epk) },
        { n: flip(envelope.n) },
        { ct: flip(envelope.ct) },
        { sig: flip(envelope.sig) },
      ];
      for (const change of changes) {
        const store = replay();
        await expect(
          consumer.openClaimed({
            ...options(vector, store),
            envelope: { ...envelope, ...change },
          }),
        ).rejects.toMatchObject({ code: "bad_signature" });
        await expect(readFile(store.path)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(consumer.openClaimed(options(vector, store))).resolves.toMatchObject({
          claim: "new",
          body: vector.body,
        });
      }
      const rejectedOptions = [
        [{ senderSigningPublicKey: undefined }, "not_pinned"],
        [{ senderSigningPublicKey: vector.wrongRecipient.signing.publicKey }, "bad_signature"],
        [{ self: envelope.to === "changed#1" ? "other#1" : "changed#1" }, "wrong_recipient"],
        [{ now: envelope.ts + 40 * 24 * 60 * 60 }, "expired"],
        [{ recipientEncryptionSecretKey: vector.wrongRecipient.encryption.secretKey }, "malformed"],
      ] as const;
      for (const [change, code] of rejectedOptions) {
        const store = replay();
        await expect(
          consumer.openClaimed({ ...options(vector, store), ...change }),
        ).rejects.toMatchObject({ code });
        await expect(consumer.openClaimed(options(vector, store))).resolves.toMatchObject({
          claim: "new",
          body: vector.body,
        });
      }
      const malformedStore = replay();
      await expect(
        consumer.openClaimed({
          ...options(vector, malformedStore),
          envelope: Object.assign({}, envelope, { extra: true }),
        }),
      ).rejects.toMatchObject({ code: "malformed" });
      await expect(readFile(malformedStore.path)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("V1-05 keeps receipt authenticity and bundled binding independent of retransmission", async () => {
    const vector = fixture.vectors[0]!;
    const expected = {
      id: vector.envelope.id,
      bodyHash: vector.bodyHash,
      status: "accepted" as const,
    };
    for (const consumer of [bundled, standalone]) {
      const audit = new durable.JsonlAuditStore(
        path.join(temporary, String(sequence++) + ".audit.jsonl"),
        new Uint8Array(32).fill(23),
      );
      await expect(
        consumer.confirmDelivery(
          vector.receipt,
          vector.wrongRecipient.signing.publicKey,
          audit,
        ),
      ).rejects.toThrow();
      expect(await audit.entries()).toEqual([]);
      if (consumer === bundled) {
        for (const mismatch of [
          { ...expected, bodyHash: "0".repeat(64) },
          {
            ...expected,
            id:
              vector.envelope.id === "01JZ0000000000000000000999"
                ? "01JZ0000000000000000000998"
                : "01JZ0000000000000000000999",
          },
          { ...expected, status: "rejected" as const },
        ]) {
          await expect(
            consumer.confirmDelivery(
              vector.receipt,
              vector.recipient.signing.publicKey,
              audit,
              mismatch,
            ),
          ).rejects.toThrow();
        }
        expect(await audit.entries()).toEqual([]);
      }
      await consumer.confirmDelivery(
        vector.receipt,
        vector.recipient.signing.publicKey,
        audit,
        expected,
      );
      expect((await audit.entries()).map((entry) => entry.event.type)).toEqual([
        "confirm_delivery",
      ]);
    }
  });

  it("V1-06 reopens genuine JSONL stores and distinguishes torn tails from corrupt records", async () => {
    const vector = fixture.vectors[0]!;
    const peer = vector.envelope.from.split("#")[0]!;
    const replayFile = path.join(temporary, String(sequence++) + ".recovery.jsonl");
    const bodyKey = new Uint8Array(32).fill(29);
    const envelopeHash = sha256Hex(canonicalBytes(vector.envelope));
    const original = new durable.FileReplayStore(replayFile, bodyKey);
    expect(await original.claim(peer, vector.envelope.id, envelopeHash)).toBe("new");
    const interrupted = new durable.FileReplayStore(replayFile, bodyKey);
    expect(await interrupted.claim(peer, vector.envelope.id, envelopeHash)).toBe("new");
    await interrupted.complete(peer, vector.envelope.id, vector.receipt, vector.body);
    const completeBytes = await readFile(replayFile);
    await appendFile(replayFile, '{"op":');
    const recovered = new durable.FileReplayStore(replayFile, bodyKey);
    expect(await recovered.claim(peer, vector.envelope.id, envelopeHash)).toBe("duplicate");
    expect(await recovered.completed(peer, vector.envelope.id)).toEqual({
      receipt: vector.receipt,
      body: vector.body,
    });
    expect(await readFile(replayFile)).toEqual(completeBytes);
    expect(await recovered.claim(peer, vector.envelope.id, "0".repeat(64))).toBe("mismatch");
    const wrongKey = new durable.FileReplayStore(replayFile, new Uint8Array(32).fill(30));
    await expect(wrongKey.completed(peer, vector.envelope.id)).rejects.toThrow();
    const corruptFile = path.join(temporary, String(sequence++) + ".corrupt.jsonl");
    await writeFile(corruptFile, Buffer.concat([completeBytes, Buffer.from('{"op":\n')]));
    await expect(
      new durable.FileReplayStore(corruptFile, bodyKey).completed(peer, vector.envelope.id),
    ).rejects.toThrow();
    const auditFile = path.join(temporary, String(sequence++) + ".recovery.audit.jsonl");
    const auditKey = new Uint8Array(32).fill(31);
    const audit = new durable.JsonlAuditStore(auditFile, auditKey);
    await audit.appendEvent("confirm_delivery", { receipt: vector.receipt }, vector.envelope.ts);
    const entries = await audit.entries();
    const auditBytes = await readFile(auditFile);
    await appendFile(auditFile, '{"event":');
    expect(await new durable.JsonlAuditStore(auditFile, auditKey).entries()).toEqual(entries);
    expect(await readFile(auditFile)).toEqual(auditBytes);
  });
});
