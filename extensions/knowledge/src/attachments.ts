import { createHash } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { runSqliteImmediateTransactionSync } from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { Check } from "typebox/value";
import { AttachInput, ATTACHMENT_CHUNK_BYTES, type AttachOutput } from "./attachment-contract.js";
import { inspectEvidence } from "./evidence-files.js";
import type { Evidence } from "./model.js";
import { type FileChange, PublicationFiles } from "./publication-files.js";
import { publicationRequestId } from "./publication-request-id.js";
import { describeSource, expandEvidence } from "./source-descriptors.js";
import { readSourceDescriptor } from "./source-records.js";

export class AttachmentReplayMismatch extends Error {}

function chunkIntent(input: AttachInput, bytes: Buffer) {
  return {
    metadata: JSON.stringify({
      filename: input.filename,
      mediaType: input.mediaType || "application/octet-stream",
      attribution: input.attribution,
    }),
    hash: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
  };
}

function findUpload(db: DatabaseSync, scope: string, requestId: string) {
  return db
    .prepare("SELECT * FROM attachment_uploads WHERE scope=? AND request=?")
    .get(scope, requestId);
}

function verifyOriginal(directory: string, evidence: Evidence) {
  expandEvidence(evidence, (p) => readSourceDescriptor(directory, p));
  inspectEvidence(directory, evidence);
}

export function resolveExcerptUpload(
  db: DatabaseSync,
  root: string,
  scope: string,
  initialId: string,
) {
  let id = initialId;
  for (;;) {
    const upload = findUpload(db, scope, id);
    if (!upload?.receipt) {
      return { id, pending: upload?.receipt === null };
    }
    const receipt: AttachOutput = JSON.parse(String(upload.receipt));
    try {
      verifyOriginal(path.join(root, scope), receipt.evidence!);
      return { id, pending: false };
    } catch {
      id = publicationRequestId(id);
    }
  }
}

function checkedChunk(
  db: DatabaseSync,
  scope: string,
  input: AttachInput,
  originalMetadata: unknown,
  intent: ReturnType<typeof chunkIntent>,
) {
  if (originalMetadata !== intent.metadata) {
    throw new AttachmentReplayMismatch("Attachment request ID belongs to different metadata");
  }
  const prior = db
    .prepare(
      "SELECT hash,size,final FROM attachment_chunks WHERE scope=? AND request=? AND offset=?",
    )
    .get(scope, input.requestId, input.offset);
  if (
    prior &&
    (prior.hash !== intent.hash ||
      prior.size !== intent.size ||
      prior.final !== Number(input.final))
  ) {
    throw new AttachmentReplayMismatch("Attachment chunk differs from its original request");
  }
  return prior;
}

export function verifyRetainedChunk(db: DatabaseSync, scope: string, input: AttachInput): void {
  const upload = findUpload(db, scope, input.requestId);
  const intent = chunkIntent(input, Buffer.from(input.data, "base64"));
  if (!upload || !checkedChunk(db, scope, input, upload.metadata, intent)) {
    throw new Error("Original attachment chunk is unavailable");
  }
}

function prepareChunk(input: AttachInput) {
  if (
    !Check(AttachInput, input) ||
    [".", "..", ".git", ".knowledge-history"].includes(input.filename.toLowerCase()) ||
    !input.attribution.trim()
  ) {
    throw new Error("Invalid attachment request");
  }
  const bytes = Buffer.from(input.data, "base64");
  if (
    bytes.toString("base64") !== input.data ||
    bytes.length > ATTACHMENT_CHUNK_BYTES ||
    (!bytes.length && !input.final)
  ) {
    throw new Error("Send a nonempty base64 chunk of at most 48 KiB, or a final empty chunk");
  }
  const intent = chunkIntent(input, bytes);
  return { input, bytes, intent };
}

function retainChunk(
  db: DatabaseSync,
  scope: string,
  { input, bytes, intent }: ReturnType<typeof prepareChunk>,
) {
  const { metadata, hash } = intent;
  let upload = findUpload(db, scope, input.requestId);
  if (!upload) {
    if (input.offset !== 0) {
      throw new Error("Attachment must start at byte offset 0");
    }
    db.prepare("INSERT INTO attachment_uploads VALUES (?,?,?,0,NULL)").run(
      scope,
      input.requestId,
      metadata,
    );
    upload = { metadata, received: 0, receipt: null };
  }
  if (!checkedChunk(db, scope, input, upload.metadata, intent)) {
    const last = db
      .prepare(
        "SELECT final FROM attachment_chunks WHERE scope=? AND request=? ORDER BY offset DESC LIMIT 1",
      )
      .get(scope, input.requestId);
    if (upload.receipt || last?.final || input.offset !== upload.received) {
      throw new Error("Attachment offset does not match received bytes");
    }
    db.prepare("INSERT INTO attachment_chunks VALUES (?,?,?,?,?,?,?)").run(
      scope,
      input.requestId,
      input.offset,
      hash,
      bytes.length,
      Number(input.final),
      bytes,
    );
    upload.received = input.offset + bytes.length;
    db.prepare("UPDATE attachment_uploads SET received=? WHERE scope=? AND request=?").run(
      upload.received!,
      scope,
      input.requestId,
    );
  }
  return upload;
}

function installChunk(
  db: DatabaseSync,
  files: PublicationFiles,
  descriptors: FileChange[],
  scope: string,
  { input, intent }: ReturnType<typeof prepareChunk>,
  row: ReturnType<typeof retainChunk>,
  current: () => void,
  hook: (stage: string) => void,
  recoveryFileId?: string,
): AttachOutput {
  const { metadata } = intent;
  current();
  if (row.receipt) {
    // SAFETY: the receipt column only holds AttachOutput JSON written when this upload completed.
    return JSON.parse(String(row.receipt)) as AttachOutput;
  }
  if (!input.final) {
    return { requestId: input.requestId, state: "uploading", receivedBytes: Number(row.received) };
  }
  const destination = files.guard(`${scope}/artifacts/${input.requestId}/${input.filename}`, true);
  for (const name of fs
    .readdirSync(path.dirname(destination))
    .filter((n) => n.startsWith(".upload-"))) {
    const stageRelative = `${scope}/artifacts/${input.requestId}/${name}/original`;
    try {
      const staged = files.guard(stageRelative),
        a = fs.lstatSync(staged),
        b = fs.lstatSync(destination);
      if (
        a.isFile() &&
        !a.isSymbolicLink() &&
        a.dev === b.dev &&
        a.ino === b.ino &&
        a.nlink === 2
      ) {
        fs.unlinkSync(staged);
        fs.rmdirSync(path.dirname(staged));
        files.sync(path.dirname(destination));
      }
    } catch (e) {
      // SAFETY: Node filesystem calls reject with errno exceptions.
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        throw e;
      }
    }
  }
  const fileId =
    recoveryFileId && fs.lstatSync(destination, { throwIfNoEntry: false })
      ? recoveryFileId
      : input.requestId;
  const relative = `artifacts/${fileId}/${input.filename}`;
  const target =
    fileId === input.requestId ? destination : files.guard(`${scope}/${relative}`, true);
  const stageDir = fs.mkdtempSync(path.join(path.dirname(target), ".upload-"));
  const staging = path.join(stageDir, "original"),
    fd = fs.openSync(staging, "wx", 0o600);
  const digest = createHash("sha256");
  try {
    const next = db.prepare(
      "SELECT offset,data FROM attachment_chunks WHERE scope=? AND request=? AND offset>? ORDER BY offset LIMIT 1",
    );
    let offset = -1;
    for (;;) {
      const chunk = next.get(scope, input.requestId, offset);
      if (!chunk) {
        break;
      }
      current();
      // SAFETY: data is a BLOB; only acknowledged completion discards chunk bytes.
      const data = chunk.data as Uint8Array;
      digest.update(data);
      fs.writeFileSync(fd, data);
      offset = Number(chunk.offset);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  hook("attachment-after-stage");
  const evidence: Evidence = {
    path: relative,
    sha256: digest.digest("hex"),
    ...JSON.parse(metadata),
    size: Number(row.received),
  };
  current();
  let exists = false;
  try {
    fs.linkSync(staging, files.guard(`${scope}/${relative}`));
  } catch (e) {
    // SAFETY: Node filesystem calls reject with errno exceptions.
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
      throw e;
    }
    exists = true;
  }
  hook("attachment-after-link");
  fs.unlinkSync(staging);
  fs.rmdirSync(stageDir);
  if (exists) {
    inspectEvidence(path.join(files.root, scope), evidence);
  }
  const source = describeSource(evidence),
    descriptorPath = `${scope}/${source.path}`;
  current();
  descriptors.push({
    path: descriptorPath,
    before: null,
    after: source.raw,
    backup: `${scope}/artifacts/${fileId}/.descriptor-before`,
    stage: `${scope}/artifacts/${fileId}/.descriptor-stage`,
  });
  evidence.source = source.id;
  return {
    requestId: input.requestId,
    state: "complete",
    receivedBytes: Number(row.received),
    evidence,
  };
}

export function attachChunks(
  db: DatabaseSync,
  root: string,
  scope: string,
  inputs: AttachInput[],
  current: () => void,
  hook: (stage: string) => void,
  validate: () => void,
  recoveryFileIds?: ReadonlyMap<string, string>,
): AttachOutput[] {
  const chunks = inputs.map(prepareChunk);
  current();
  const rows = runSqliteImmediateTransactionSync(
    db,
    () => {
      validate();
      return chunks.map((chunk) => retainChunk(db, scope, chunk));
    },
    { operationLabel: "knowledge.attach" },
  );
  hook("attachment-after-chunk");
  const files = new PublicationFiles(root);
  const descriptors: FileChange[] = [];
  const results = chunks.map((chunk, index) =>
    installChunk(
      db,
      files,
      descriptors,
      scope,
      chunk,
      rows[index]!,
      current,
      hook,
      recoveryFileIds?.get(chunk.input.requestId),
    ),
  );
  files.publishGroup(descriptors, false, current, (stage) =>
    hook("attachment-descriptor-" + stage),
  );
  const directory = path.join(root, scope);
  for (const receipt of results) {
    if (receipt.state === "complete") {
      current();
      verifyOriginal(directory, receipt.evidence!);
    }
  }
  const completed = results.flatMap((receipt, index) =>
    receipt.state === "complete" && !rows[index]!.receipt
      ? [{ index, serialized: JSON.stringify(receipt) }]
      : [],
  );
  if (!completed.length) {
    return results;
  }
  hook("attachment-before-receipt");
  current();
  runSqliteImmediateTransactionSync(
    db,
    () => {
      validate();
      for (const { index, serialized } of completed) {
        const {
          input,
          intent: { metadata },
        } = chunks[index]!;
        const row = rows[index]!;
        const latest = db
          .prepare(
            "SELECT metadata,received,receipt FROM attachment_uploads WHERE scope=? AND request=?",
          )
          .get(scope, input.requestId);
        if (!latest || latest.metadata !== metadata || latest.received !== row.received) {
          throw new Error("Attachment changed during publication; retry the original request");
        }
        if (latest.receipt) {
          // SAFETY: completed uploads contain the storage owner's AttachOutput JSON.
          results[index] = JSON.parse(String(latest.receipt)) as AttachOutput;
          continue;
        }
        db.prepare("UPDATE attachment_uploads SET receipt=? WHERE scope=? AND request=?").run(
          serialized,
          scope,
          input.requestId,
        );
        db.prepare("UPDATE attachment_chunks SET data=NULL WHERE scope=? AND request=?").run(
          scope,
          input.requestId,
        );
      }
    },
    { operationLabel: "knowledge.attach.settle" },
  );
  hook("attachment-after-receipt");
  return results;
}
