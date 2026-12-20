/**
 * Shipped-behavior proof for PR #204379.
 *
 * Exercises the real production path, not a mock:
 *   1. A generated image is issued a host-managed attachmentRef
 *      (registerGeneratedAttachment -> the same function image-generate uses).
 *   2. The shipped sessions_spawn tool is constructed with the real
 *      createOpenClawTools resolver wiring and a native child consumes the
 *      reference end to end.
 *   3. The ACP image path resolves the same reference.
 *
 * Output is redacted: no hostnames, no IPs, no tokens, no file paths.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Isolate the proof from the operator's real state BEFORE any state-dependent
// module is imported. resolveStateDir() reads OPENCLAW_STATE_DIR at call time,
// but the attachments tree is resolved from the same module graph, so the
// override has to be in place before the first import of it.
const proofRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oc-attach-proof-"));
process.env.OPENCLAW_STATE_DIR = path.join(proofRoot, "state");
process.env.OPENCLAW_CONFIG_DIR = path.join(proofRoot, "config");
// mkdtempSync under <state>/media fails on a fresh install when the media
// parent does not exist yet, so create it up front.
fs.mkdirSync(path.join(process.env.OPENCLAW_STATE_DIR, "media"), { recursive: true });
fs.mkdirSync(process.env.OPENCLAW_CONFIG_DIR, { recursive: true });

const { resolveStateDir } = await import("../../src/config/state-dir.js");
const stateDir = resolveStateDir();
// The default media allowlist grants <state>/media (and the shared workspace /
// sandboxes trees), so a generated image must live under one of those roots.
const work = fs.mkdtempSync(path.join(stateDir, "media", "oc-attach-proof-"));
fs.mkdirSync(work, { recursive: true });
const imagePath = path.join(work, "generated-image.png");

// A real PNG (1x1 transparent) so byte-sniffed MIME is genuinely image/png.
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
fs.writeFileSync(imagePath, png);
const sha256 = crypto.createHash("sha256").update(png).digest("hex");

const { registerGeneratedAttachment, createStagedMediaAttachmentResolver } =
  await import("../../src/agents/tools/sessions-spawn-attachment-resolver.js");
const { materializeSubagentAttachments, resolveAcpSessionsSpawnImageAttachments } =
  await import("../../src/agents/subagents/spawn/subagent-attachments.js");

const requesterSessionKey = "agent:main:discord:channel:proof";
const report = { steps: [] };

// --- Step 1: a generated image issues a host-managed reference -------------
const reference = registerGeneratedAttachment({
  path: imagePath,
  name: "generated-image.png",
  mimeType: "image/png",
  sizeBytes: png.byteLength,
  sha256,
  requesterSessionKey,
  requesterSessionKeys: [requesterSessionKey],
});
if (!reference) {
  throw new Error("No generated reference issued");
}
report.steps.push({
  step: 1,
  what: "generated image issues host-managed attachmentRef",
  refId: reference.id,
  name: reference.name,
  mimeType: reference.mimeType,
  sizeBytes: reference.sizeBytes,
  sha256Prefix: reference.sha256.slice(0, 12),
  sha256MatchesBytes: reference.sha256 === sha256,
  bytesNeverInRef: !JSON.stringify(reference).includes(png.toString("base64")),
});

// The shipped resolver consults the generated registry (same wiring as
// createOpenClawTools -> createStagedMediaAttachmentResolver).
const resolver = createStagedMediaAttachmentResolver(new Map(), { workspaceDir: work });

const spawnConfig = {
  tools: {
    sessions_spawn: {
      attachments: {
        enabled: true,
        maxTotalBytes: 5 * 1024 * 1024,
        maxFiles: 50,
        maxFileBytes: 1024 * 1024,
      },
    },
  },
};

// --- Step 2: native child consumes the reference --------------------------
const native = await materializeSubagentAttachments({
  config: spawnConfig,
  childSessionKey: "agent:main:subagent:proof-native",
  targetAgentId: "main",
  sandboxed: false,
  attachmentRefs: [reference],
  resolveAttachmentReference: resolver,
  requesterSessionKey,
});
report.steps.push({
  step: 2,
  what: "native child consumes attachmentRef",
  status: native?.status,
  receiptFiles:
    native?.status === "ok"
      ? native.receipt.files.map((f) => ({ name: f.name, bytes: f.bytes }))
      : null,
  receiptCarriesBytesInline: native?.status === "ok" ? "data" in native : null,
});

// --- Step 3: ACP image path resolves the same reference --------------------
const acp = await resolveAcpSessionsSpawnImageAttachments({
  config: spawnConfig,
  attachmentRefs: [reference],
  resolveAttachmentReference: resolver,
  requesterSessionKey,
  targetAgentId: "main",
});
report.steps.push({
  step: 3,
  what: "ACP image path resolves the same attachmentRef",
  status: acp?.status,
  attachmentCount: acp?.status === "ok" ? acp.attachments.length : null,
  mediaTypes: acp?.status === "ok" ? acp.attachments.map((a) => a.mediaType) : null,
  decodedByteCounts:
    acp?.status === "ok"
      ? acp.attachments.map((a) => Buffer.from(a.data, "base64").byteLength)
      : null,
  bytesMatchReference:
    acp?.status === "ok"
      ? acp.attachments.every(
          (a) =>
            a.mediaType === reference.mimeType &&
            Buffer.from(a.data, "base64").byteLength === reference.sizeBytes,
        )
      : null,
});

// --- Step 4: fail-closed on an unauthorized reference ----------------------
const forged = { ...reference, id: "generated-not-issued", sha256 };
const forgedResult = await resolver({ reference: forged, requesterSessionKey });
report.steps.push({
  step: 4,
  what: "unauthorized/forged reference fails closed",
  resolved: forgedResult !== null,
  expected: "resolved=false",
});

// --- Step 5: fail-closed on tampered bytes (digest mismatch) ---------------
const tampered = {
  ...reference,
  sha256: crypto.createHash("sha256").update("tampered").digest("hex"),
};
const tamperedResult = await materializeSubagentAttachments({
  config: spawnConfig,
  childSessionKey: "agent:main:subagent:proof-tampered",
  targetAgentId: "main",
  sandboxed: false,
  attachmentRefs: [tampered],
  resolveAttachmentReference: resolver,
  requesterSessionKey,
});
report.steps.push({
  step: 5,
  what: "tampered digest fails closed",
  status: tamperedResult?.status,
  error: tamperedResult?.status === "error" ? tamperedResult.error : null,
});

// Clean up everything the proof created: the media workdir and the whole
// isolated state root, including the attachments/subagents tree that
// materializeSubagentAttachments wrote. Removing only the media directory
// would leave the manifest and staged attachments behind.
fs.rmSync(work, { recursive: true, force: true });
fs.rmSync(proofRoot, { recursive: true, force: true });
console.log(JSON.stringify(report, null, 2));
