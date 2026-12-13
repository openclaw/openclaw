import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { verifyInlineCommandSource } from "./inline-command-build-verification.mjs";

export async function readRecoveryTranscript(filename) {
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

export function inlineCommandFailureDetails(privateInput, details) {
  return privateInput
    ? {
        message: "Private-input benchmark failed; content-bearing diagnostics withheld",
        pageErrorCount: details.errors.length,
        providerErrorCount: details.providerErrors.length,
        completedOperations: details.prewarmOperations.filter(
          (entry) => entry.status === "complete",
        ).length,
      }
    : details;
}

export function historyRecoveryMeasurement(receipt, candidate) {
  assert.equal(receipt.response?.method, "chat.history");
  assert.equal(receipt.response?.ok, true, "held history response must succeed");
  assert.equal(receipt.response?.hasFinalMarker, true, "held history must contain final stdout");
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

export async function measureHistoryRecovery({ page, pane, key, metric, workCounters, candidate }) {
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
    await page.waitForFunction(
      (sessionKey) => window.inlineCommandRenderCounters.isSettled(sessionKey),
      key,
    );
    if (workCounters) {
      await page.evaluate(() => window.inlineCommandRenderCounters.start());
    }
    await page.evaluate((sessionKey) => {
      const state = window.inlineNativeProbe;
      state.historyHeldAt = null;
      state.heldHistory = null;
      state.holdHistoryFor = sessionKey;
      window.inlineCommandRenderCounters.beginRecovery(sessionKey);
    }, key);
    await disclosure.click();
    await page.waitForFunction(() => window.inlineNativeProbe.historyHeldAt !== null);
    const held = await page.evaluate(() => window.inlineNativeProbe.heldHistory);
    assert.equal(held?.ok, true, "held history response must succeed");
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
      const delta = (sample, key) => (sample.after[key] - sample.before[key]) * 1000;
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
            selected.map(
              (sample) =>
                sample.browserReceipt.startup.ready.at - sample.browserReceipt.startup.sendAt,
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
