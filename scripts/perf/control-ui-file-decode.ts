/// <reference lib="es2026.typedarrays" />
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import type { SkillsLibraryReceipt } from "../../packages/gateway-protocol/src/schema/skill-library.ts";
import {
  MAX_TIMER_TIMEOUT_MS,
  parseStrictPositiveInteger,
} from "../../packages/normalization-core/src/number-coercion.ts";
import { resolveSandboxHostPort } from "../../src/agents/sandbox-host.ts";
import type { OpenClawConfig } from "../../src/config/types.openclaw.ts";
import {
  resolveGatewayLaunchAgentLabel,
  resolveGatewaySystemdServiceName,
  resolveGatewayWindowsTaskName,
} from "../../src/daemon/constants.ts";
import { evaluateControlUiContext } from "../../ui/src/test-helpers/control-ui-e2e-context.ts";
import { waitForControlUiGatewayReady } from "../../ui/src/test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../../ui/src/test-helpers/control-ui-e2e-session-urls.ts";
import { applyMockOpenAiModelConfig } from "../e2e/lib/fixtures/mock-openai-config.mjs";
import { createGatewayBenchEnv, summarizeTraceStats } from "../lib/gateway-bench-runtime.ts";
import { loadManagedChildSpawner } from "../lib/managed-child-process.mts";
import { parseStrictIntegerOption } from "../lib/strict-integer-option.ts";
import { freeProofPort, startWarmReloadAdmission } from "./warm-reload-admission.ts";
import { createWarmReloadGatewayOwner } from "./warm-reload-lifecycle.ts";

const { values } = parseArgs({
  options: {
    baseline: { type: "string" },
    candidate: { type: "string", default: "." },
    gateway: { type: "string" },
    pairs: { type: "string" },
    "ready-timeout-ms": { type: "string" },
    "probe-timeout-ms": { type: "string" },
    "poll-ms": { type: "string" },
    output: { type: "string" },
    chromium: { type: "string" },
  },
});
assert(
  values.baseline && values.output,
  "Supply --baseline <built checkout> --output <new JSON file>",
);
function readinessMs(name: "ready-timeout-ms" | "probe-timeout-ms" | "poll-ms", fallback: number) {
  const ms = parseStrictPositiveInteger(values[name] ?? fallback);
  assert(
    ms !== undefined && ms <= MAX_TIMER_TIMEOUT_MS,
    `--${name} must be an integer from 1 to ${MAX_TIMER_TIMEOUT_MS}`,
  );
  return ms;
}

const readyTimeoutMs = readinessMs("ready-timeout-ms", 180_000);
const probeTimeoutMs = readinessMs("probe-timeout-ms", 1_000);
const pollMs = readinessMs("poll-ms", 200);
const pairs = parseStrictIntegerOption({ label: "pairs", raw: values.pairs, min: 5, fallback: 11 });
const catalogId = "file-proof";
const notice = "Binary attachment retained with this revision.";
const unicode = Buffer.from("é".repeat(524288));
const binary = Buffer.alloc(1048576, 0x80);

function blankPdf() {
  let source = "%PDF-1.4\n";
  const offsets = [
    "/Type /Catalog /Pages 2 0 R",
    "/Type /Pages /Kids [3 0 R] /Count 1",
    "/Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >>",
  ].map((body, index) => {
    const offset = source.length;
    source += `${index + 1} 0 obj\n<< ${body} >>\nendobj\n`;
    return `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  source += ("%".padEnd(99, " ") + "\n").repeat(5236);
  const xref = source.length;
  return Buffer.from(
    `${source}xref\n0 4\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
  );
}

const pdf = blankPdf();
assert(pdf.length >= 511 * 1024 && pdf.length <= 512 * 1024);
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const attachment = {
  name: "brief.pdf",
  mimeType: "application/pdf",
  sizeBytes: pdf.length,
  digest: "sha256:" + sha256(pdf),
};

async function writeCatalog(directory: string) {
  await mkdir(directory);
  await writeFile(
    path.join(directory, "openclaw.plugin.json"),
    JSON.stringify({
      id: catalogId,
      activation: { onStartup: true },
      configSchema: { type: "object", additionalProperties: false },
    }),
  );
  await writeFile(
    path.join(directory, "package.json"),
    JSON.stringify({
      name: "@openclaw/" + catalogId,
      type: "module",
      version: "1.0.0",
      private: true,
      openclaw: { extensions: ["./index.mjs"] },
    }),
  );
  await writeFile(path.join(directory, attachment.name), pdf);
  await writeFile(
    path.join(directory, "index.mjs"),
    `
import { readFileSync } from "node:fs";
const file = ${JSON.stringify(attachment)};
const data = readFileSync(new URL("./brief.pdf", import.meta.url)).toString("base64");
export default {
  id: "file-proof", name: "File proof",
  register(api) {
    api.registerSessionCatalog({
      id: "file-proof", label: "File proof", audience: "gateway-operators", supportsProcessHomeIsolation: true,
      async list() {
        return [{ hostId: "gateway", label: "Gateway", kind: "gateway", connected: true,
          sessions: [{ threadId: "proof", name: "File proof", status: "idle", updatedAt: Date.now(),
                       archived: false, canContinue: false, canArchive: false }] }];
      },
      async read({ hostId, threadId, downloadAttachmentDigest }) {
        return { hostId, threadId, items: [{ type: "agentMessage", text: "Synthetic attachment" }],
          attachments: [file], ...(downloadAttachmentDigest === file.digest
            ? { downloadedAttachment: { digest: file.digest, data } } : {}) };
      },
    });
  },
};`,
  );
}

async function startGateway(checkout: string, cleanup: AsyncDisposableStack) {
  const root = path.resolve(values.gateway ?? checkout);
  const bundle = path.resolve(checkout, "dist/control-ui");
  const entry = path.join(root, "dist/entry.js");
  await access(entry);
  const index = await readFile(path.join(bundle, "index.html"), "utf8");
  const port = await freeProofPort([], true);
  const admission = await startWarmReloadAdmission({
    gatewayPort: port,
    port: await freeProofPort([port, resolveSandboxHostPort(port)]),
  });
  cleanup.defer(() => admission.close());
  const owner = await createWarmReloadGatewayOwner(cancellation.signal);
  const state = await mkdtemp(path.join(tmpdir(), "file-proof-"));
  cleanup.defer(async () => {
    if (owner.joined()) {
      await rm(state, { recursive: true, force: true });
    }
  });
  cleanup.defer(() => owner.close());
  const home = path.join(state, "home");
  const workspace = path.join(state, "workspace");
  const temp = path.join(state, "tmp");
  await Promise.all([home, workspace, temp].map((dir) => mkdir(dir)));
  const plugin = path.join(state, catalogId);
  await writeCatalog(plugin);
  const configPath = path.join(state, "openclaw.json");
  const config: OpenClawConfig = {
    gateway: {
      mode: "local",
      bind: "loopback",
      port,
      auth: admission.gatewayAuth,
      trustedProxies: ["127.0.0.1", "::1"],
      controlUi: { enabled: true, root: bundle, allowedOrigins: [admission.origin] },
      uploads: { enabled: true },
      tailscale: { mode: "off" },
    },
    agents: {
      ownership: "explicit",
      defaults: { systemAgent: { agentId: "main" } },
      entries: { main: { workspace } },
    },
    plugins: {
      enabled: true,
      allow: [catalogId, "openai"],
      load: { paths: [plugin] },
      slots: { memory: "none" },
      entries: { [catalogId]: { enabled: true }, openai: { enabled: true } },
    },
    discovery: { mdns: { mode: "off" } },
    models: { catalogRefresh: { enabled: false } },
    cron: { enabled: false },
    update: { checkOnStart: false },
    browser: { enabled: false },
    logging: { file: path.join(state, "gateway.log") },
  };
  applyMockOpenAiModelConfig(config, { mockPort: 1 });
  await writeFile(configPath, JSON.stringify(config));
  const profile = "file-proof-" + randomUUID();
  const env = {
    ...createGatewayBenchEnv(home, configPath, { startupTrace: false }),
    USERPROFILE: home,
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_PROFILE: profile,
    OPENCLAW_SKIP_CHANNELS: "1",
    OPENAI_API_KEY: "synthetic-file-proof",
    OPENCLAW_LAUNCHD_LABEL: resolveGatewayLaunchAgentLabel(profile),
    OPENCLAW_SYSTEMD_UNIT: resolveGatewaySystemdServiceName(profile),
    OPENCLAW_WINDOWS_TASK_NAME: resolveGatewayWindowsTaskName(profile),
  };
  const spawnManagedChild = await loadManagedChildSpawner();
  const child = owner.start(() =>
    spawnManagedChild(
      process.execPath,
      [entry, "gateway", "run", "--bind", "loopback", "--port", String(port)],
      { cwd: root, env, stdio: "ignore", detached: process.platform !== "win32" },
    ),
  );
  await once(child, "spawn");
  const signal = AbortSignal.any([cancellation.signal, AbortSignal.timeout(readyTimeoutMs)]);
  while (child.exitCode === null && child.signalCode === null) {
    signal.throwIfAborted();
    const ready = await fetch(`http://127.0.0.1:${port}/readyz`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(probeTimeoutMs)]),
    }).catch(() => null);
    signal.throwIfAborted();
    if (ready?.ok) {
      return { ...admission, index };
    }
    await delay(pollMs, undefined, { signal });
  }
  throw new Error("Isolated foreground Gateway did not become ready");
}

async function openPin(page: Page, origin: string) {
  const sessionKey = "agent:main:file-proof";
  const skillId = await evaluateControlUiContext(
    page,
    async (app, args) => {
      const client = app.gateway.snapshot.client;
      if (!client) {
        throw new Error("Gateway disconnected");
      }
      await client.request("sessions.create", { agentId: "main", key: args.sessionKey });
      const { entry } = await client.request<SkillsLibraryReceipt>("skills.library.save", {
        slug: "proof-files",
        expectedRevision: null,
        content:
          "---\nname: proof-files\ndescription: Synthetic file previews\n---\n# File proof\n",
        files: args.files,
      });
      await client.request("skills.library.activate", {
        sessionKey: args.sessionKey,
        action: "attach",
        skillId: entry.skillId,
        revision: entry.revision,
      });
      return entry.skillId;
    },
    {
      sessionKey,
      files: [
        { path: "assets/unicode.txt", encoding: "base64", content: unicode.toString("base64") },
        { path: "assets/binary.bin", encoding: "base64", content: binary.toString("base64") },
      ],
    },
  );
  await page.goto(controlUiSessionUrl(origin, sessionKey));
  await waitForControlUiGatewayReady(page);
  const pane = page.locator('openclaw-chat-pane[aria-hidden="false"]');
  const menu = pane.locator(".agent-chat__capability-menu");
  await pane.getByRole("button", { name: "Add attachment", exact: true }).click();
  await menu.getByRole("menuitem", { name: "Skills", exact: true }).click();
  await menu.locator(`[data-value="library-selected:${skillId}"]`).click();
  const read = menu.getByRole("menuitem", { name: "Read skill", exact: true });
  await markClick(read);
  await read.click();
  await page.getByLabel("SKILL.md", { exact: true }).waitFor();
  return page.evaluate(() => performance.measure("read-pin", "click").duration);
}

async function markClick(button: Locator) {
  await button.evaluate((node) => {
    node.addEventListener(
      "click",
      () => {
        performance.mark("click");
      },
      { capture: true, once: true },
    );
  });
}

function downloadButton(page: Page) {
  return page.locator(".chat-thread").getByRole("button", { name: "Download brief.pdf" });
}

async function prepare(browser: Browser, checkout: string, cleanup: AsyncDisposableStack) {
  const { origin, browserCookie, index } = await startGateway(checkout, cleanup);
  const context = await browser.newContext({ locale: "en-US", acceptDownloads: true });
  cleanup.defer(() => context.close());
  await context.addCookies([browserCookie]);
  await context.addInitScript({ content: "globalThis.__name ??= (fn) => fn;" });
  const skill = await context.newPage();
  const catalog = await context.newPage();
  const rpc = { pinReads: 0, downloads: 0 };
  for (const page of [skill, catalog]) {
    page.on("websocket", (socket) => {
      socket.on("framesent", ({ payload }) => {
        if (typeof payload !== "string") {
          return;
        }
        if (payload.includes('"skills.library.read"')) {
          rpc.pinReads++;
        }
        if (
          payload.includes('"sessions.catalog.read"') &&
          payload.includes('"downloadAttachmentDigest"')
        ) {
          rpc.downloads++;
        }
      });
    });
  }
  await skill.bringToFront();
  await skill.goto(origin + "/chat/main");
  await waitForControlUiGatewayReady(skill);
  const { buildId, revision } = await skill.evaluate(() => ({
    buildId: globalThis.OPENCLAW_CONTROL_UI_BUILD_INFO?.buildId,
    revision: globalThis.OPENCLAW_CONTROL_UI_BUILD_INFO?.commit,
  }));
  assert(buildId && index.includes(buildId), "Gateway served a different Control UI bundle");
  const indexSha256 = sha256(Buffer.from(index));
  const pinOpenMs = await openPin(skill, origin);
  assert.equal(rpc.pinReads, 1);
  await catalog.bringToFront();
  await catalog.goto(origin + "/chat/main?catalog=file-proof&host=gateway&thread=proof");
  await downloadButton(catalog).waitFor();
  return { skill, catalog, rpc, revision, indexSha256, pinOpenMs };
}

async function preview(page: Page, name: "unicode.txt" | "binary.bin") {
  const select = page.locator(".skill-library-dialog select");
  await select.selectOption("SKILL.md");
  await select.evaluate((node) => {
    node.addEventListener(
      "change",
      () => {
        performance.mark("selection");
      },
      { capture: true, once: true },
    );
  });
  await select.selectOption("assets/" + name);
  return page.evaluate(
    (expected) => {
      const duration = performance.measure("preview", "selection").duration;
      const dialog = document.querySelector(".skill-library-dialog");
      const text = dialog?.querySelector("textarea");
      const exact =
        expected.name === "unicode.txt"
          ? text?.readOnly && text.value === "é".repeat(524288)
          : !text &&
            [...(dialog?.querySelectorAll("p.muted") ?? [])].some(
              (p) => p.textContent === expected.notice,
            );
      if (!exact) {
        throw new Error("Preview mismatch for " + expected.name);
      }
      return duration;
    },
    { name, notice },
  );
}

async function download(page: Page) {
  const button = downloadButton(page);
  await markClick(button);
  const [file] = await Promise.all([page.waitForEvent("download"), button.click()]);
  const filepath = await file.path();
  const elapsed = await page.evaluate(() => performance.measure("file-ready", "click").duration);
  assert.equal(file.suggestedFilename(), attachment.name);
  assert((await readFile(filepath)).equals(pdf), "Downloaded PDF differs from fixture");
  await file.delete();
  return elapsed;
}

type Rig = Awaited<ReturnType<typeof prepare>>;

async function measure({ skill, catalog, rpc }: Rig) {
  await skill.bringToFront();
  const unicodeMs = await preview(skill, "unicode.txt");
  const binaryMs = await preview(skill, "binary.bin");
  await catalog.bringToFront();
  const before = rpc.downloads;
  const pdfMs = await download(catalog);
  assert.equal(rpc.downloads, before + 1);
  return { unicodeMs, binaryMs, pdfMs };
}

async function countWork(page: Page, byteLength: number, action: () => Promise<number>) {
  await page.bringToFront();
  const counter = await page.evaluateHandle((size) => {
    const counts = { atob: 0, fromBase64: 0, byteCallbacks: 0 };
    const decode = Uint8Array.fromBase64;
    const from = Reflect.get(Uint8Array, "from");
    const atob = window.atob;
    const length = Math.ceil(size / 3) * 4;
    window.atob = (value) => {
      if (value.length === length) {
        counts.atob++;
      }
      return atob(value);
    };
    Uint8Array.fromBase64 = (value, opts) => {
      if (value.length === length) {
        counts.fromBase64++;
      }
      return decode(value, opts);
    };
    Uint8Array.from = new Proxy(from, {
      apply(target, receiver, args: unknown[]) {
        const callback = args[1];
        if (
          typeof args[0] === "string" &&
          args[0].length === size &&
          typeof callback === "function"
        ) {
          args[1] = (...params: unknown[]) => {
            counts.byteCallbacks++;
            return Reflect.apply(callback, args[2], params);
          };
        }
        return Reflect.apply(target, receiver, args);
      },
    });
    return () => {
      Uint8Array.from = from;
      Uint8Array.fromBase64 = decode;
      window.atob = atob;
      return counts;
    };
  }, byteLength);
  await action();
  const counts = await counter.evaluate((restore) => restore());
  await counter.dispose();
  assert.equal(counts.atob + counts.fromBase64, 1);
  return counts;
}

async function summarize(rig: Rig, samples: Awaited<ReturnType<typeof measure>>[]) {
  const { skill, catalog, revision, indexSha256, rpc } = rig;
  const work = {
    unicode: await countWork(skill, unicode.length, () => preview(skill, "unicode.txt")),
    binary: await countWork(skill, binary.length, () => preview(skill, "binary.bin")),
    pdf: await countWork(catalog, pdf.length, () => download(catalog)),
  };
  return {
    revision,
    indexSha256,
    pinOpenMs: rig.pinOpenMs,
    rpc,
    work,
    warm: summarizeTraceStats(samples, (sample) => sample),
  };
}

const cleanup = new AsyncDisposableStack();
const cancellation = new AbortController();
process.once("SIGINT", () => cancellation.abort());
process.once("SIGTERM", () => cancellation.abort());
try {
  const home = await mkdtemp(path.join(tmpdir(), "file-browser-"));
  cleanup.defer(() => rm(home, { recursive: true, force: true }));
  const browser = await chromium.launch({
    headless: true,
    executablePath: values.chromium,
    handleSIGINT: false,
    handleSIGTERM: false,
    env: {
      HOME: home,
      USERPROFILE: home,
      TMPDIR: home,
      TMP: home,
      TEMP: home,
      PATH: process.env.PATH ?? "",
    },
  });
  cleanup.defer(() => browser.close());
  cancellation.signal.addEventListener("abort", () => void browser.close(), { once: true });
  const rigs = {
    baseline: await prepare(browser, values.baseline, cleanup),
    candidate: await prepare(browser, values.candidate, cleanup),
  };
  assert.notEqual(
    rigs.baseline.indexSha256,
    rigs.candidate.indexSha256,
    "Identical Control UI builds",
  );
  const trace: Array<{
    round: number;
    side: keyof typeof rigs;
    timing: Awaited<ReturnType<typeof measure>>;
  }> = [];
  for (let round = 0; round <= pairs; round++) {
    const order = ["baseline", "candidate"] as const;
    for (const side of round % 2 ? order.toReversed() : order) {
      trace.push({ round, side, timing: await measure(rigs[side]) });
    }
  }
  const samples = (side: keyof typeof rigs) =>
    trace.filter((row) => row.side === side && row.round > 0).map((row) => row.timing);
  const report = {
    chromium: browser.version(),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    pairs,
    warmupRound: 0,
    timing:
      "Browser change to DOM read or click to Playwright download completion, including automation round trips. Work probes run separately.",
    verified: {
      unicode: { bytes: unicode.length, sha256: sha256(unicode), exactReadOnlyValue: "é × 524288" },
      binary: { bytes: binary.length, sha256: sha256(binary), notice, textarea: false },
      downloaded: { ...attachment, byteForByte: true },
    },
    baseline: await summarize(rigs.baseline, samples("baseline")),
    candidate: await summarize(rigs.candidate, samples("candidate")),
    trace,
  };
  await writeFile(values.output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
} finally {
  await cleanup.disposeAsync();
}
