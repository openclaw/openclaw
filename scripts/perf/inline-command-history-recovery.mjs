import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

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
      ...input.provenance,
      messages: input.messages.length,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  };
}

export async function importRecoveryTranscript(cell, instance, client, key, transcript) {
  const { sessionId } = await client
    .request("sessions.describe", { key })
    .then((value) => value.session);
  assert.equal(typeof sessionId, "string");
  const { appendTranscriptMessages } = await import(
    pathToFileURL(path.join(cell.cwd, "src/config/sessions/session-accessor.ts")).href
  );
  const config = JSON.parse(await readFile(instance.configPath, "utf8"));
  await appendTranscriptMessages(
    { agentId: "main", sessionKey: key, sessionId, env: instance.env },
    { config, messages: transcript.messages },
  );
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
      state.holdHistoryFor = sessionKey;
      window.inlineCommandRenderCounters.beginRecovery(sessionKey);
    }, key);
    await disclosure.click();
    await page.waitForFunction(
      () =>
        window.inlineNativeProbe.historyHeldAt !== null &&
        window.inlineCommandRenderCounters.recovery()?.published === false,
    );
    await page.evaluate(
      (sessionKey) => window.inlineCommandRenderCounters.afterCommit(sessionKey),
      key,
    );
    const before = await metric();
    const releasedAt = await page.evaluate(() => {
      const state = window.inlineNativeProbe;
      const at = performance.now();
      state.releaseHistory();
      return at;
    });
    await page.waitForFunction(
      () => window.inlineCommandRenderCounters.recovery()?.actual === true,
    );
    await page.evaluate(
      (sessionKey) => window.inlineCommandRenderCounters.afterCommit(sessionKey),
      key,
    );
    const after = await metric();
    const receipt = await page.evaluate(() => window.inlineCommandRenderCounters.finishRecovery());
    const counters = workCounters
      ? await page.evaluate(() => window.inlineCommandRenderCounters.finish())
      : null;
    const settled = receipt.changes.filter((entry) => entry.settled);
    assert.equal(receipt.actual, true);
    if (candidate) {
      assert.equal(receipt.published, true, "committed recovery must publish readiness");
      assert.equal(settled.length, 1, "one changed settled receipt per recovery");
    }
    samples.push({
      phase,
      releasedAt,
      visibleMs: receipt.endAt - releasedAt,
      publishedMs: settled.length ? settled.at(-1).at - releasedAt : null,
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
