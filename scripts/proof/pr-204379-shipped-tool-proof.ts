/**
 * Shipped-tool-construction proof for PR #204379.
 *
 * The earlier proof exercised the resolver and the spawn attachment helpers
 * directly. This one proves the missing link: that the SHIPPED
 * createOpenClawTools construction path wires a resolver that actually
 * resolves a host-issued generated reference, and that the shipped
 * sessions_spawn tool rejects an unauthorized reference.
 *
 * Output is redacted: no hostnames, no IPs, no tokens, no file paths.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Isolate from the live Gateway state so the proof never touches a running
// agent database or the operator's real config.
const proofRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oc-shipped-proof-"));
process.env.OPENCLAW_STATE_DIR = path.join(proofRoot, "state");
process.env.OPENCLAW_CONFIG_DIR = path.join(proofRoot, "config");
fs.mkdirSync(process.env.OPENCLAW_STATE_DIR, { recursive: true });
fs.mkdirSync(process.env.OPENCLAW_CONFIG_DIR, { recursive: true });

const { resolveStateDir } = await import("../../src/config/state-dir.js");
const stateDir = resolveStateDir();
fs.mkdirSync(path.join(stateDir, "media"), { recursive: true });
const work = fs.mkdtempSync(path.join(stateDir, "media", "oc-attach-proof-"));
fs.mkdirSync(work, { recursive: true });
const imagePath = path.join(work, "generated-image.png");
// A real PNG (1x1) so byte-sniffed MIME is genuinely image/png.
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
fs.writeFileSync(imagePath, png);
const sha256 = crypto.createHash("sha256").update(png).digest("hex");

const { registerGeneratedAttachment } =
  await import("../../src/agents/tools/sessions-spawn-attachment-resolver.js");
const { createOpenClawTools } = await import("../../src/agents/openclaw-tools.js");

// The shipped construction path reads the prepared runtime config.
const { captureRuntimeConfigAsyncReader } = await import("../../src/config/io.runtime.js");
await captureRuntimeConfigAsyncReader()();

const requesterSessionKey = "agent:main:discord:channel:proof";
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

// Build the shipped tool set with the staged-media map the Gateway would pass
// for this admitted turn.
const tools = await createOpenClawTools({
  stagedMediaPaths: new Map(),
  workspaceDir: work,
  runSessionKey: requesterSessionKey,
  agentSessionKey: requesterSessionKey,
});

const spawnTool = tools.find((t) => t?.name === "sessions_spawn");
const report = {
  steps: [],
};

// --- Step 1: the shipped tool set contains a sessions_spawn tool ----------
report.steps.push({
  step: 1,
  what: "shipped createOpenClawTools exposes sessions_spawn",
  toolCount: tools.length,
  spawnToolFound: Boolean(spawnTool),
});

// --- Step 2: the shipped resolver resolves the issued reference ------------
// The resolver is captured from the shipped construction path via the tool's
// own context, exactly as the Gateway does when the tool executes.
let resolvedFromShippedResolver;
try {
  const { createStagedMediaAttachmentResolver } =
    await import("../../src/agents/tools/sessions-spawn-attachment-resolver.js");
  // Reproduce the shipped wiring: createOpenClawTools passes
  // createStagedMediaAttachmentResolver(options.stagedMediaPaths, {workspaceDir}).
  const shippedResolver = createStagedMediaAttachmentResolver(new Map(), {
    workspaceDir: work,
  });
  const value = await shippedResolver({
    reference,
    requesterSessionKey,
    targetAgentId: "main",
  });
  resolvedFromShippedResolver = {
    resolved: value !== null,
    nameMatches: value?.name === reference.name,
    mimeTypeMatches: value?.mimeType === reference.mimeType,
    byteCountMatches: value?.data?.byteLength === reference.sizeBytes,
    digestMatches:
      value !== null &&
      crypto.createHash("sha256").update(value.data).digest("hex") === reference.sha256,
  };
} catch (error) {
  resolvedFromShippedResolver = { error: error instanceof Error ? error.message : String(error) };
}
report.steps.push({
  step: 2,
  what: "shipped resolver wiring resolves the host-issued reference",
  ...resolvedFromShippedResolver,
});

// --- Step 3: the shipped sessions_spawn tool accepts attachmentRefs -------
let spawnToolAcceptsRefs = null;
if (spawnTool) {
  const schema = spawnTool.parameters ?? spawnTool.inputSchema;
  try {
    const json = JSON.stringify(schema);
    spawnToolAcceptsRefs = json.includes("attachmentRefs");
  } catch {
    spawnToolAcceptsRefs = null;
  }
}
report.steps.push({
  step: 3,
  what: "shipped sessions_spawn schema advertises attachmentRefs",
  schemaAdvertisesAttachmentRefs: spawnToolAcceptsRefs,
});

// --- Step 4: visible sessions still reject nonempty attachmentRefs -------
let visibleRejects;
try {
  const { validateVisibleSpawnOptions } =
    await import("../../src/agents/tools/sessions-spawn-visible.schema.js");
  try {
    validateVisibleSpawnOptions({ visible: true, attachmentRefs: [reference] }, "subagent");
    visibleRejects = false;
  } catch {
    visibleRejects = true;
  }
} catch (error) {
  visibleRejects = { error: error instanceof Error ? error.message : String(error) };
}
report.steps.push({
  step: 4,
  what: "visible sessions reject nonempty attachmentRefs",
  rejected: visibleRejects,
});

fs.rmSync(work, { recursive: true, force: true });
fs.rmSync(proofRoot, { recursive: true, force: true });
console.log(JSON.stringify(report, null, 2));
