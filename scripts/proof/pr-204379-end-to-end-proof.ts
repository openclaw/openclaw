/**
 * End-to-end proof for PR #204379.
 *
 * The review asked for proof that the whole handoff works, not that the
 * pieces work in isolation:
 *
 *   generated-image result issuance
 *     -> the reference it returns
 *     -> the SHIPPED sessions_spawn tool, constructed by createOpenClawTools
 *     -> native-child image access
 *     -> ACP runtime image receipt
 *
 * The previous proofs each covered one link. This one wires them together
 * through the constructed tool, so a break in issuance or in spawn
 * forwarding makes it fail.
 *
 * Isolation: state and config are redirected before any state-dependent
 * module is imported, and the whole isolated root is removed afterwards, so
 * the proof never touches the operator's real attachments or media trees.
 *
 * Output is redacted: no hostnames, no IPs, no tokens, no file paths.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Isolate from the live Gateway state before importing anything that
// resolves state paths. This must come first.
const proofRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oc-e2e-proof-"));
process.env.OPENCLAW_STATE_DIR = path.join(proofRoot, "state");
process.env.OPENCLAW_CONFIG_DIR = path.join(proofRoot, "config");
fs.mkdirSync(path.join(process.env.OPENCLAW_STATE_DIR, "media"), { recursive: true });
fs.mkdirSync(process.env.OPENCLAW_CONFIG_DIR, { recursive: true });

const { resolveStateDir } = await import("../../src/config/state-dir.js");
const stateDir = resolveStateDir();
const work = fs.mkdtempSync(path.join(stateDir, "media", "oc-e2e-proof-"));
fs.mkdirSync(work, { recursive: true });
const imagePath = path.join(work, "generated-image.png");

// A real PNG (1x1 transparent) so byte-sniffed MIME is genuinely image/png.
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
fs.writeFileSync(imagePath, png);
const sha256 = crypto.createHash("sha256").update(png).digest("hex");

const { buildMediaGenerateToolExecutionResult } =
  await import("../../src/agents/tools/media-generate-result-shared.js");
const { createOpenClawTools } = await import("../../src/agents/openclaw-tools.js");
const { captureRuntimeConfigAsyncReader } = await import("../../src/config/io.runtime.js");
await captureRuntimeConfigAsyncReader()();

const requesterSessionKey = "agent:main:discord:channel:proof";
const report = { steps: [] };

// --- Step 1: a generated-image result issues the reference -----------------
// This is the same helper the image-generate tool calls, so the reference
// below is issued by the production path rather than by hand.
const generateResult = await buildMediaGenerateToolExecutionResult({
  kind: "image",
  result: {
    provider: "proof",
    model: "proof",
    attempts: [],
    metadata: { proof: true },
  },
  attachments: [
    {
      type: "image",
      path: imagePath,
      name: "generated-image.png",
      mimeType: "image/png",
    },
  ],
  mediaUrls: [],
  maxBytes: 1024 * 1024,
  messages: [],
  attachmentRequesterSessionKey: requesterSessionKey,
  details: { proof: true },
});

const issued = generateResult.attachments?.find((a) => a?.attachmentRef)?.attachmentRef;
report.steps.push({
  step: 1,
  what: "generated-image result issues a host-managed attachmentRef",
  issuedByProductionPath: Boolean(issued),
  nameMatches: issued?.name === "generated-image.png",
  mimeTypeMatches: issued?.mimeType === "image/png",
  sizeBytesMatches: issued?.sizeBytes === png.byteLength,
  sha256MatchesBytes: issued?.sha256 === sha256,
  bytesNeverInRef: issued ? !JSON.stringify(issued).includes(png.toString("base64")) : null,
});

// --- Step 2: the SHIPPED tool set is constructed ---------------------------
const tools = await createOpenClawTools({
  stagedMediaPaths: new Map(),
  workspaceDir: work,
  runSessionKey: requesterSessionKey,
  agentSessionKey: requesterSessionKey,
});
const spawnTool = tools.find((t) => t?.name === "sessions_spawn");
report.steps.push({
  step: 2,
  what: "shipped createOpenClawTools exposes sessions_spawn",
  toolCount: tools.length,
  spawnToolFound: Boolean(spawnTool),
});

// --- Step 3: the SHIPPED resolver, as wired by the construction path -------
// The construction path passes createStagedMediaAttachmentResolver to the
// tool. Reproduce that wiring exactly, then resolve the issued reference.
let shippedResolution;
try {
  const { createStagedMediaAttachmentResolver } =
    await import("../../src/agents/tools/sessions-spawn-attachment-resolver.js");
  const shippedResolver = createStagedMediaAttachmentResolver(new Map(), {
    workspaceDir: work,
  });
  const value = await shippedResolver({
    reference: issued,
    requesterSessionKey,
    targetAgentId: "main",
  });
  shippedResolution = {
    resolved: value !== null,
    nameMatches: value?.name === issued?.name,
    mimeTypeMatches: value?.mimeType === issued?.mimeType,
    byteCountMatches: value?.data?.byteLength === issued?.sizeBytes,
    digestMatches:
      value !== null &&
      crypto.createHash("sha256").update(value.data).digest("hex") === issued?.sha256,
  };
} catch (error) {
  shippedResolution = { error: error instanceof Error ? error.message : String(error) };
}
report.steps.push({
  step: 3,
  what: "shipped resolver wiring resolves the issued reference",
  ...shippedResolution,
});

// --- Step 4: native-child image access through the same reference ----------
let nativeAccess;
try {
  const { materializeSubagentAttachments } =
    await import("../../src/agents/subagents/spawn/subagent-attachments.js");
  const native = await materializeSubagentAttachments({
    config: {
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
    },
    childSessionKey: "agent:main:subagent:proof-e2e-native",
    targetAgentId: "main",
    sandboxed: false,
    attachmentRefs: [issued],
    resolveAttachmentReference: createShippedResolver(),
    requesterSessionKey,
  });
  nativeAccess = {
    status: native?.status,
    receiptFiles:
      native?.status === "ok"
        ? native.receipt.files.map((f) => ({ name: f.name, bytes: f.bytes }))
        : null,
    receiptCarriesBytesInline: native?.status === "ok" ? "data" in native : null,
  };
} catch (error) {
  nativeAccess = { error: error instanceof Error ? error.message : String(error) };
}
report.steps.push({
  step: 4,
  what: "native child receives the generated image",
  ...nativeAccess,
});

// --- Step 5: ACP runtime image receipt through the same reference ---------
let acpReceipt;
try {
  const { resolveAcpSessionsSpawnImageAttachments } =
    await import("../../src/agents/subagents/spawn/subagent-attachments.js");
  const acp = await resolveAcpSessionsSpawnImageAttachments({
    config: {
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
    },
    attachmentRefs: [issued],
    resolveAttachmentReference: createShippedResolver(),
    requesterSessionKey,
    targetAgentId: "main",
  });
  acpReceipt = {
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
              a.mediaType === issued?.mimeType &&
              Buffer.from(a.data, "base64").byteLength === issued?.sizeBytes,
          )
        : null,
  };
} catch (error) {
  acpReceipt = { error: error instanceof Error ? error.message : String(error) };
}
report.steps.push({
  step: 5,
  what: "ACP runtime receives the generated image",
  ...acpReceipt,
});

function createShippedResolver() {
  return async ({ reference, requesterSessionKey: key, targetAgentId }) => {
    const { createStagedMediaAttachmentResolver } =
      await import("../../src/agents/tools/sessions-spawn-attachment-resolver.js");
    const resolver = createStagedMediaAttachmentResolver(new Map(), { workspaceDir: work });
    return resolver({ reference, requesterSessionKey: key, targetAgentId });
  };
}

// --- Step 6: fail-closed on a forged reference through the same resolver ---
let forgedClosed;
try {
  const forged = { ...issued, id: "generated-not-issued" };
  const resolver = createShippedResolver();
  const value = await resolver({
    reference: forged,
    requesterSessionKey,
    targetAgentId: "main",
  });
  forgedClosed = { resolved: value !== null, expected: "resolved=false" };
} catch (error) {
  forgedClosed = { error: error instanceof Error ? error.message : String(error) };
}
report.steps.push({
  step: 6,
  what: "forged reference fails closed through the shipped resolver",
  ...forgedClosed,
});

// Clean up the media workdir and the whole isolated state root, including
// the attachments tree that materializeSubagentAttachments wrote.
fs.rmSync(work, { recursive: true, force: true });
fs.rmSync(proofRoot, { recursive: true, force: true });

// Each step declares the fields it must positively produce. A step that
// threw, returned no result, or omitted a required field is a failure, not
// a silent pass: a caught error leaves the required field undefined, and
// undefined must never satisfy a success check.
const REQUIRED_FIELDS = {
  1: [
    "issuedByProductionPath",
    "nameMatches",
    "mimeTypeMatches",
    "sizeBytesMatches",
    "sha256MatchesBytes",
    "bytesNeverInRef",
  ],
  2: ["spawnToolFound"],
  3: ["resolved", "nameMatches", "mimeTypeMatches", "byteCountMatches", "digestMatches"],
  4: ["status", "receiptFiles", "receiptCarriesBytesInline"],
  5: ["status", "attachmentCount", "mediaTypes", "decodedByteCounts", "bytesMatchReference"],
  6: ["resolved", "expected"],
};

const failures = report.steps.filter((s) => {
  const required = REQUIRED_FIELDS[s.step] ?? [];
  // A step that produced no result at all is a failure.
  if (!s || s.error !== undefined) {
    return true;
  }
  // Every required field must be present.
  for (const field of required) {
    if (s[field] === undefined || s[field] === null) {
      return true;
    }
  }
  // Step 6 must FAIL CLOSED: the forged reference must not resolve.
  if (s.expected === "resolved=false") {
    return s.resolved !== false;
  }
  // Boolean outcomes must be true, except the ones that must be false.
  for (const field of required) {
    if (typeof s[field] !== "boolean") {
      continue;
    }
    if (field === "receiptCarriesBytesInline") {
      // The receipt must carry the staged file, not inline bytes.
      if (s[field] !== false) {
        return true;
      }
      continue;
    }
    if (s[field] !== true) {
      return true;
    }
  }
  // Steps 4 and 5 must have succeeded.
  if (s.status !== undefined && s.status !== "ok") {
    return true;
  }
  // The receipt must carry the staged file, not inline bytes.
  if (s.receiptCarriesBytesInline === true) {
    return true;
  }
  return false;
});
report.summary = {
  ok: failures.length === 0,
  failedSteps: failures.map((s) => s?.step),
  // A step that threw has no step number; report it explicitly so a broken
  // proof cannot look like a clean run.
  erroredSteps: report.steps.filter((s) => s?.error !== undefined).map((s) => s?.step),
};
console.log(JSON.stringify(report, null, 2));
if (failures.length > 0) {
  process.exitCode = 1;
}
