import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { verifyInlineCommandSource } from "./inline-command-build-verification.mjs";

export async function readRecoveryTranscript(filename) {
  try {
    return await readRecoveryTranscriptInput(filename);
  } catch {
    throw new Error("Private recovery transcript could not be loaded");
  }
}

async function readRecoveryTranscriptInput(filename) {
  const bytes = await readFile(filename);
  const input = JSON.parse(bytes);
  assert.equal(input.provenance?.source, "sessions_history");
  assert.equal(typeof input.provenance.sessionKey, "string");
  assert.equal(typeof input.provenance.sanitization, "string");
  assert(Array.isArray(input.messages) && input.messages.length > 0);
  assert(input.messages.every((entry) => entry.message && typeof entry.message.role === "string"));
  return {
    messages: input.messages,
    receipt: {
      source: "sessions_history",
      pages: Array.isArray(input.provenance.pages)
        ? input.provenance.pages.map((page) => ({
            returned:
              Number.isSafeInteger(page.returned) && page.returned >= 0 ? page.returned : null,
            bytes: Number.isSafeInteger(page.bytes) && page.bytes >= 0 ? page.bytes : null,
            truncated: page.truncated === true,
            contentTruncated: page.contentTruncated === true,
            contentRedacted: page.contentRedacted === true,
          }))
        : [],
      messages: input.messages.length,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  };
}

export async function importRecoveryTranscript(cell, instance, client, key, transcript) {
  assert.deepEqual(
    await verifyInlineCommandSource(cell),
    cell.seeder,
    "seeder build or dependencies changed after verification",
  );
  const { sessionId } = await client
    .request("sessions.describe", { key })
    .then((value) => value.session);
  assert.equal(typeof sessionId, "string");
  const { appendSessionTranscriptMessagesByIdentity } = await import(
    pathToFileURL(path.join(cell.cwd, "dist/plugin-sdk/session-transcript-runtime.js")).href
  );
  const config = JSON.parse(await readFile(instance.configPath, "utf8"));
  await appendSessionTranscriptMessagesByIdentity({
    agentId: "main",
    sessionKey: key,
    sessionId,
    env: instance.env,
    config,
    messages: transcript.messages,
  });
}

export async function captureInlineCommandScreenshot(target, options, privateInput) {
  if (!privateInput) {
    await target.screenshot(options);
  }
}

const privateFailureMessage =
  "Private-input benchmark failed; content-bearing diagnostics withheld";

export function inlineCommandFailureError(privateInput, error) {
  return privateInput ? new Error(privateFailureMessage) : error;
}

export function inlineCommandFailureDetails(privateInput, details) {
  return privateInput
    ? {
        message: privateFailureMessage,
        pageErrorCount: details.errors.length,
        providerErrorCount: details.providerErrors.length,
        completedOperations: details.prewarmOperations.filter(
          (entry) => entry.status === "complete",
        ).length,
      }
    : details;
}

const metricKeys = [
  "Timestamp",
  "Documents",
  "Frames",
  "JSEventListeners",
  "Nodes",
  "LayoutCount",
  "RecalcStyleCount",
  "LayoutDuration",
  "RecalcStyleDuration",
  "ScriptDuration",
  "TaskDuration",
  "TaskOtherDuration",
  "V8CompileDuration",
  "ThreadTime",
  "ProcessTime",
  "JSHeapUsedSize",
  "JSHeapTotalSize",
];
const counterKeys = [
  "runPublications",
  "runAnimationFramesScheduled",
  "paneRenderCalls",
  "paneInvalidations",
  "paneCommits",
  "paneDomMutationRecords",
  "composerDomMutationRecords",
  "commandRowDomMutationRecords",
  "previewDomMutationRecords",
];
const number = (value) => (Number.isFinite(value) ? value : null);
const numbers = (value, keys) => Object.fromEntries(keys.map((key) => [key, number(value?.[key])]));
const digest = (value, length = 40) =>
  typeof value === "string" && new RegExp(`^[a-f0-9]{${length}}$`, "u").test(value) ? value : null;
const shareableCounters = (value) =>
  value
    ? {
        counts: numbers(value.counts, counterKeys),
        paneOwners: number(value.paneOwners),
        runOwners: number(value.runOwners),
        outputOnly: value.outputOnly
          ? {
              startAt: number(value.outputOnly.startAt),
              endAt: number(value.outputOnly.endAt),
              counts: numbers(value.outputOnly.counts, counterKeys),
              definiteNativeWrites: number(value.outputOnly.definiteNativeWrites),
            }
          : null,
      }
    : null;

function shareableRecoverySample(sample) {
  assert(["upstream-inline", "candidate-inline"].includes(sample.label));
  if (sample.status === "complete") {
    assert.deepEqual(
      sample.historyRecovery?.map((row) => row.phase),
      ["cold", "warm"],
    );
    for (const row of sample.historyRecovery) {
      assert(row.receipt.marker.startsWith(`inline-recovery-${row.phase}-`));
      const measurement = historyRecoveryMeasurement(
        row.receipt,
        sample.label === "candidate-inline",
      );
      for (const key of ["visibleMs", "readyMs", "publishedMs"]) {
        assert.equal(row[key], measurement[key]);
      }
      assert.equal(
        row.producer.sha256,
        createHash("sha256").update(`${row.receipt.marker}\n`).digest("hex"),
      );
      assert.equal(row.producer.bytes, Buffer.byteLength(`${row.receipt.marker}\n`));
      assert(Number.isFinite(row.producer.gatewayReceivedAt));
    }
  }
  return {
    label: sample.label,
    pair: number(sample.pair),
    status: sample.status === "complete" ? "complete" : "provisional",
    attribution: sample.attribution === true,
    commit: digest(sample.commit),
    sourceCommit: digest(sample.sourceCommit),
    tree: digest(sample.tree),
    before: numbers(sample.before, metricKeys),
    after: numbers(sample.after, metricKeys),
    retained: numbers(sample.retained, metricKeys),
    renderCounters: shareableCounters(sample.renderCounters),
    producerReceipt: {
      chunks: number(sample.producerReceipt?.chunks),
      chunkBytes: number(sample.producerReceipt?.chunkBytes),
      intervalMs: number(sample.producerReceipt?.intervalMs),
      sha256: digest(sample.producerReceipt?.sha256, 64),
    },
    browserReceipt: {
      startAt: number(sample.browserReceipt?.startAt),
      endAt: number(sample.browserReceipt?.endAt),
      previewFinalAt: number(sample.browserReceipt?.previewFinalAt),
      startup: {
        sendAt: number(sample.browserReceipt?.startup?.sendAt),
        ready: { at: number(sample.browserReceipt?.startup?.ready?.at) },
      },
    },
    resources: {
      cpus: number(sample.resources?.cpus),
      load: (sample.resources?.load ?? []).slice(0, 3).map(number),
    },
    diagnostics: {
      providerRequestCount: sample.providerRequests?.length ?? 0,
      providerErrorCount: sample.providerErrors?.length ?? 0,
      browserErrorCount: sample.errors?.length ?? 0,
    },
    historyRecovery: (sample.historyRecovery ?? []).map((row) => {
      assert(["cold", "warm"].includes(row.phase));
      return {
        phase: row.phase,
        producer: {
          bytes: number(row.producer?.bytes),
          sha256: digest(row.producer?.sha256, 64),
          gatewayReceivedAt: number(row.producer?.gatewayReceivedAt),
          gatewaySeq: number(row.producer?.gatewaySeq),
        },
        releasedAt: number(row.releasedAt),
        visibleMs: number(row.visibleMs),
        readyMs: number(row.readyMs),
        publishedMs: number(row.publishedMs),
        before: numbers(row.before, metricKeys),
        after: numbers(row.after, metricKeys),
        counters: shareableCounters(row.counters),
        receipt: {
          startAt: number(row.receipt?.startAt),
          endAt: number(row.receipt?.endAt),
          releasedAt: number(row.receipt?.releasedAt),
          visibleAt: number(row.receipt?.visibleAt),
          readyAt: number(row.receipt?.readyAt),
          actual: row.receipt?.actual === true,
          published: row.receipt?.published === true,
          actualBeforeRelease:
            typeof row.receipt?.actualBeforeRelease === "boolean"
              ? row.receipt.actualBeforeRelease
              : null,
          publishedBeforeRelease:
            typeof row.receipt?.publishedBeforeRelease === "boolean"
              ? row.receipt.publishedBeforeRelease
              : null,
          renderedBeforeRelease: row.receipt?.renderedBeforeRelease === true,
          visibleBeforeRelease: row.receipt?.visibleBeforeRelease === true,
          repeatedTrue: number(row.receipt?.repeatedTrue),
          repeatedFalse: number(row.receipt?.repeatedFalse),
          response: {
            method: "chat.history",
            ok: row.receipt?.response?.ok === true,
            hasFinalMarker: row.receipt?.response?.hasFinalMarker === true,
            receivedAt: number(row.receipt?.response?.receivedAt),
          },
          changes: (row.receipt?.changes ?? []).map((entry) => ({
            at: number(entry.at),
            settled: entry.settled === true,
          })),
        },
      };
    }),
  };
}

export function projectInlineCommandArtifact(privateInput, kind, value) {
  if (!privateInput) {
    return value;
  }
  if (kind === "sample") {
    return shareableRecoverySample(value);
  }
  if (kind === "samples") {
    return value.map(shareableRecoverySample);
  }
  if (kind === "summary") {
    return summarizeHistoryRecovery(value.map(shareableRecoverySample));
  }
  if (kind === "failure") {
    return inlineCommandFailureDetails(true, value);
  }
  throw new Error("Unknown private-input artifact kind");
}

export function historyRecoveryMeasurement(receipt, candidate) {
  assert.match(receipt.marker ?? "", /^inline-recovery-(?:cold|warm)-[a-f0-9]{32}:$/u);
  assert.equal(
    receipt.response?.marker,
    receipt.marker,
    "held response must match the phase marker",
  );
  assert.equal(receipt.response?.method, "chat.history");
  assert.equal(receipt.response?.ok, true, "held history response must succeed");
  assert.equal(receipt.response?.hasFinalMarker, true, "held history must contain final stdout");
  assert.equal(
    receipt.actualBeforeRelease,
    false,
    "current position must be unsettled before release",
  );
  assert.equal(
    receipt.publishedBeforeRelease,
    false,
    "unsettled readiness must be published before release",
  );
  assert.equal(
    receipt.renderedBeforeRelease,
    false,
    "already-rendered stdout is not recovery latency",
  );
  assert.equal(receipt.visibleBeforeRelease, false, "previsible stdout is not recovery latency");
  assert(Number.isFinite(receipt.releasedAt));
  assert(
    Number.isFinite(receipt.visibleAt) && receipt.visibleAt >= receipt.releasedAt,
    "expanded running command must visibly render final stdout",
  );
  assert(
    Number.isFinite(receipt.readyAt) && receipt.readyAt >= receipt.releasedAt,
    "current position must settle after response release",
  );
  assert.equal(receipt.actual, true);
  const settled = receipt.changes.filter(
    (entry) => entry.settled && entry.at >= receipt.releasedAt,
  );
  if (candidate) {
    assert.equal(receipt.published, true, "committed recovery must publish readiness");
    assert.equal(settled.length, 1, "one changed settled receipt per recovery");
  }
  return {
    visibleMs: receipt.visibleAt - receipt.releasedAt,
    readyMs: receipt.readyAt - receipt.releasedAt,
    publishedMs: settled.length ? settled.at(-1).at - receipt.releasedAt : null,
  };
}

async function toggleInline(page, pane) {
  await pane.locator(".chat-header-session-menu__trigger").click();
  await page.getByRole("menuitem", { name: "View", exact: true }).click();
  await page
    .getByRole("menuitemcheckbox", { name: "Inline command trail (this browser)", exact: true })
    .click();
  await page.keyboard.press("Escape");
  if (await page.locator(".chat-header-session-menu__panel:visible").count()) {
    await page.keyboard.press("Escape");
  }
}

export async function measureHistoryRecovery({
  page,
  pane,
  key,
  metric,
  workCounters,
  candidate,
  produceMarker,
}) {
  await page.evaluate(() => {
    window.inlineNativeProbe.recoveryActive = true;
  });
  await toggleInline(page, pane);
  await page.waitForFunction(
    (sessionKey) =>
      window.inlineNativeProbe.recoveryRequests.some(
        (request) =>
          request.key === sessionKey &&
          request.method === "sessions.messages.subscribe" &&
          !request.includeLiveToolOutput &&
          window.inlineNativeProbe.recoveryResponses.some(
            (response) => response.id === request.id && response.ok,
          ),
      ),
    key,
  );
  const activity = pane.locator(".chat-activity-group__summary").last();
  if ((await activity.getAttribute("aria-expanded")) !== "true") {
    await activity.click();
  }
  const disclosure = pane.locator(".chat-tool-row--running").last();
  if ((await disclosure.getAttribute("aria-expanded")) === "true") {
    await disclosure.click();
  }
  const samples = [];
  for (const phase of ["cold", "warm"]) {
    await page.waitForFunction((sessionKey) => {
      const state = window.inlineNativeProbe;
      const latest = state.recoveryRequests.findLast(
        (request) => request.key === sessionKey && request.method === "sessions.messages.subscribe",
      );
      return (
        latest &&
        !latest.includeLiveToolOutput &&
        state.recoveryResponses.some((response) => response.id === latest.id && response.ok)
      );
    }, key);
    const native = await produceMarker(phase);
    const marker = native.marker;
    await page.waitForFunction(
      (sessionKey) => window.inlineCommandRenderCounters.isSettled(sessionKey),
      key,
    );
    if (workCounters) {
      await page.evaluate(() => window.inlineCommandRenderCounters.start());
    }
    await page.evaluate(
      ({ sessionKey, marker: phaseMarker }) => {
        const state = window.inlineNativeProbe;
        state.recoveryMarker = phaseMarker;
        state.historyHeldAt = null;
        state.heldHistory = null;
        state.holdHistoryFor = sessionKey;
        window.inlineCommandRenderCounters.beginRecovery(sessionKey, phaseMarker);
      },
      { sessionKey: key, marker },
    );
    await disclosure.click();
    await page.waitForFunction(() => window.inlineNativeProbe.historyHeldAt !== null);
    const held = await page.evaluate(() => window.inlineNativeProbe.heldHistory);
    assert.equal(held?.ok, true, "held history response must succeed");
    assert.equal(held?.marker, marker, "held history must match this recovery phase");
    assert.equal(held?.hasFinalMarker, true, "held history must contain final stdout");
    await page.waitForFunction(
      () => window.inlineCommandRenderCounters.recovery()?.published === false,
    );
    await page.evaluate(
      (sessionKey) => window.inlineCommandRenderCounters.afterCommit(sessionKey),
      key,
    );
    const before = await metric();
    const releasedAt = await page.evaluate(() => {
      const state = window.inlineNativeProbe;
      return window.inlineCommandRenderCounters.releaseRecovery(
        state.heldHistory,
        state.releaseHistory,
      );
    });
    await page.waitForFunction(() => {
      const state = window.inlineNativeProbe;
      const receipt = window.inlineCommandRenderCounters.recovery();
      return (
        receipt?.actual === true &&
        receipt.visibleAt !== null &&
        receipt.readyAt !== null &&
        state.recoveryResponses.some(
          (response) =>
            response.id === state.heldHistory.id && response.ok && response.hasFinalMarker,
        )
      );
    });
    await page.evaluate(
      (sessionKey) => window.inlineCommandRenderCounters.afterCommit(sessionKey),
      key,
    );
    const after = await metric();
    const receipt = await page.evaluate(() => window.inlineCommandRenderCounters.finishRecovery());
    const counters = workCounters
      ? await page.evaluate(() => window.inlineCommandRenderCounters.finish())
      : null;
    const measurement = historyRecoveryMeasurement(receipt, candidate);
    samples.push({
      phase,
      producer: {
        bytes: native.receipt.bytes,
        sha256: native.receipt.sha256,
        beforeNs: native.receipt.beforeNs,
        afterNs: native.receipt.afterNs,
        gatewayReceivedAt: native.gateway.receivedAt,
        gatewaySeq: native.gateway.seq,
      },
      releasedAt,
      ...measurement,
      before,
      after,
      receipt,
      counters,
    });
    await disclosure.click();
    await page.waitForFunction(
      ({ sessionKey, after: releasedAfter }) =>
        window.inlineNativeProbe.recoveryRequests.some(
          (request) =>
            request.key === sessionKey &&
            request.at >= releasedAfter &&
            request.method === "sessions.messages.subscribe" &&
            !request.includeLiveToolOutput &&
            window.inlineNativeProbe.recoveryResponses.some(
              (response) => response.id === request.id && response.ok,
            ),
        ),
      { sessionKey: key, after: receipt.endAt },
    );
  }
  await page.evaluate(() => {
    window.inlineNativeProbe.recoveryActive = false;
  });
  return samples;
}

export function summarizeHistoryRecovery(samples) {
  const summarize = (values) => {
    const sorted = values.filter(Number.isFinite).toSorted((a, b) => a - b);
    return sorted.length
      ? {
          count: sorted.length,
          median: sorted[Math.ceil(sorted.length / 2) - 1],
          p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
          min: sorted[0],
          max: sorted.at(-1),
        }
      : null;
  };
  return Object.fromEntries(
    [...new Set(samples.map((sample) => sample.label))].map((label) => {
      const selected = samples.filter(
        (sample) => sample.label === label && sample.status === "complete",
      );
      const delta = (sample, key) =>
        Number.isFinite(sample.after?.[key]) && Number.isFinite(sample.before?.[key])
          ? (sample.after[key] - sample.before[key]) * 1000
          : Number.NaN;
      const phases = Object.fromEntries(
        ["cold", "warm"].map((phase) => {
          const rows = selected.flatMap(
            (sample) => sample.historyRecovery?.filter((row) => row.phase === phase) ?? [],
          );
          return [
            phase,
            {
              visibleMs: summarize(rows.map((row) => row.visibleMs)),
              readyMs: summarize(rows.map((row) => row.readyMs)),
              publishedMs: summarize(rows.map((row) => row.publishedMs)),
              missingPublications: rows.filter((row) => !row.receipt.published).length,
              changedTrue: summarize(
                rows.map((row) => row.receipt.changes.filter((entry) => entry.settled).length),
              ),
              repeatedTrue: summarize(rows.map((row) => row.receipt.repeatedTrue)),
              scriptMs: summarize(rows.map((row) => delta(row, "ScriptDuration"))),
              taskMs: summarize(rows.map((row) => delta(row, "TaskDuration"))),
              layoutMs: summarize(rows.map((row) => delta(row, "LayoutDuration"))),
              styleMs: summarize(rows.map((row) => delta(row, "RecalcStyleDuration"))),
            },
          ];
        }),
      );
      return [
        label,
        {
          samples: selected.length,
          startupReadyMs: summarize(
            selected.map((sample) =>
              Number.isFinite(sample.browserReceipt.startup.ready.at) &&
              Number.isFinite(sample.browserReceipt.startup.sendAt)
                ? sample.browserReceipt.startup.ready.at - sample.browserReceipt.startup.sendAt
                : Number.NaN,
            ),
          ),
          stdoutScriptMs: summarize(selected.map((sample) => delta(sample, "ScriptDuration"))),
          stdoutTaskMs: summarize(selected.map((sample) => delta(sample, "TaskDuration"))),
          hostLoad: selected.map((sample) => sample.resources.load),
          phases,
        },
      ];
    }),
  );
}
