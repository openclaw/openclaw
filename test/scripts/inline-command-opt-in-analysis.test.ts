import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { verifyInlineCommandSource } from "../../scripts/perf/inline-command-build-verification.mjs";
import {
  captureInlineCommandScreenshot,
  historyRecoveryMeasurement,
  inlineCommandFailureDetails,
  inlineCommandFailureError,
  projectInlineCommandArtifact,
  readRecoveryTranscript,
  summarizeHistoryRecovery,
} from "../../scripts/perf/inline-command-history-recovery.mjs";
import { comparisonPlanCells } from "../../scripts/perf/inline-command-opt-in-analysis.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.ts";

describe("inline command benchmark facts", () => {
  it("withholds private paths and values from loader failures", async () => {
    const dir = useAutoCleanupTempDirTracker(onTestFinished).make("inline-loader-");
    const filename = path.join(dir, "private-filename-secret.json");
    for (const content of [
      undefined,
      '{"private-malformed-json":',
      JSON.stringify({
        provenance: { source: "private-provenance-value", sessionKey: "private-session" },
        messages: [],
      }),
    ]) {
      if (content !== undefined) {
        await writeFile(filename, content);
      }
      const error = await readRecoveryTranscript(filename).then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(Error);
      assert(error instanceof Error);
      expect(error.message).toBe("Private recovery transcript could not be loaded");
      expect(error.cause).toBeUndefined();
      expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain("private-");
    }
  });
  it("exports only shareable provenance and suppresses private-input captures", async () => {
    const dir = useAutoCleanupTempDirTracker(onTestFinished).make("inline-provenance-");
    const filename = path.join(dir, "input.json");
    await writeFile(
      filename,
      JSON.stringify({
        provenance: {
          source: "sessions_history",
          sessionKey: "private-session",
          sanitization: "private-note",
          unknown: "private-extra",
          pages: [{ returned: 1, bytes: 9, truncated: true, private: "private-page" }],
        },
        messages: [{ message: { role: "assistant", content: "private-body" } }],
      }),
    );
    const { receipt } = await readRecoveryTranscript(filename);
    expect(receipt).toEqual({
      source: "sessions_history",
      pages: [
        { returned: 1, bytes: 9, truncated: true, contentTruncated: false, contentRedacted: false },
      ],
      messages: 1,
      bytes: expect.any(Number),
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
    const screenshot = vi.fn(async () => {});
    for (const name of ["running", "quiet-recovery", "failure"]) {
      await captureInlineCommandScreenshot({ screenshot }, { path: name }, true);
    }
    expect(screenshot).not.toHaveBeenCalled();
    await captureInlineCommandScreenshot({ screenshot }, { path: "public" }, false);
    expect(screenshot).toHaveBeenCalledExactlyOnceWith({ path: "public" });
    const runner = await readFile(
      new URL("../../scripts/perf/inline-command-gateway-measure.mjs", import.meta.url),
      "utf8",
    );
    expect(runner).not.toMatch(/\.screenshot\s*\(/u);
    const details = inlineCommandFailureDetails(true, {
      message: "private-error",
      errors: ["private-page"],
      providerErrors: ["private-provider"],
      prewarmOperations: [{ status: "complete", secret: "private-operation" }],
      unknown: "private-extra",
    });
    expect(details).toEqual({
      message: "Private-input benchmark failed; content-bearing diagnostics withheld",
      pageErrorCount: 1,
      providerErrorCount: 1,
      completedOperations: 1,
    });
    const failure = new Error("private-error", { cause: new Error("private-cause") });
    const redacted = inlineCommandFailureError(true, failure);
    expect(redacted).toBeInstanceOf(Error);
    expect(redacted.message).toBe(details.message);
    expect(redacted.cause).toBeUndefined();
    expect(JSON.stringify(redacted, Object.getOwnPropertyNames(redacted))).not.toContain(
      "private-",
    );
    expect(inlineCommandFailureError(false, failure)).toBe(failure);
  });
  it("admits only the clean pinned source and installed dependency document for seeding", async () => {
    const cwd = useAutoCleanupTempDirTracker(onTestFinished).make("inline-seeder-");
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    const dependencies = "lockfileVersion: '9.0'\nimporters: {}\n";
    await writeFile(path.join(cwd, ".gitignore"), "node_modules/\ndist/\n");
    await writeFile(
      path.join(cwd, "pnpm-lock.yaml"),
      `---\nlockfileVersion: '9.0'\n\n---\n${dependencies}`,
    );
    await writeFile(path.join(cwd, "seed.ts"), "export {};\n");
    git("init", "-q");
    git("add", ".");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    const cell = { cwd, source: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}") };
    await mkdir(path.join(cwd, "node_modules/.pnpm"), { recursive: true });
    await mkdir(path.join(cwd, "dist/plugin-sdk"), { recursive: true });
    await writeFile(path.join(cwd, "node_modules/.pnpm/lock.yaml"), dependencies);
    await writeFile(
      path.join(cwd, "dist/build-info.json"),
      JSON.stringify({ commit: cell.source }),
    );
    await writeFile(
      path.join(cwd, "dist/plugin-sdk/session-transcript-runtime.js"),
      "export {};\n",
    );
    await expect(verifyInlineCommandSource(cell)).resolves.toMatchObject({
      dependencyLockSha256: expect.any(String),
      transcriptRuntimeSha256: expect.any(String),
    });
    await writeFile(path.join(cwd, "seed.ts"), "export const changed = true;\n");
    await expect(verifyInlineCommandSource(cell)).rejects.toThrow("clean pinned checkout");
    git("restore", "seed.ts");
    await writeFile(
      path.join(cwd, "node_modules/.pnpm/lock.yaml"),
      dependencies + "packages: {}\n",
    );
    await expect(verifyInlineCommandSource(cell)).rejects.toThrow("installed dependencies differ");
  });
  it("accepts only real successful history and browser-visible output endpoints", () => {
    const marker = `inline-recovery-cold-${"1".repeat(32)}:`;
    const receipt = {
      marker,
      response: { method: "chat.history", marker, ok: true, hasFinalMarker: true },
      actualBeforeRelease: false,
      publishedBeforeRelease: false,
      renderedBeforeRelease: false,
      visibleBeforeRelease: false,
      releasedAt: 100,
      visibleAt: 103,
      readyAt: 107,
      endAt: 900,
      actual: true,
      published: true,
      changes: [{ at: 108, settled: true }],
    };
    expect(historyRecoveryMeasurement(receipt, true)).toEqual({
      visibleMs: 3,
      readyMs: 7,
      publishedMs: 8,
    });
    for (const invalid of [
      { ...receipt, response: { ...receipt.response, ok: false } },
      { ...receipt, response: { ...receipt.response, hasFinalMarker: false } },
      {
        ...receipt,
        response: { ...receipt.response, marker: `inline-recovery-warm-${"2".repeat(32)}:` },
      },
      { ...receipt, visibleBeforeRelease: true },
      { ...receipt, renderedBeforeRelease: true },
      { ...receipt, actualBeforeRelease: true },
      { ...receipt, publishedBeforeRelease: true },
      { ...receipt, visibleAt: null },
      { ...receipt, readyAt: 99 },
    ]) {
      expect(() => historyRecoveryMeasurement(invalid, true)).toThrow();
    }
    expect(
      historyRecoveryMeasurement({ ...receipt, published: false, changes: [] }, false).publishedMs,
    ).toBeNull();
  });
  it("projects provisional samples and summaries before any private diagnostics escape", () => {
    const sample = {
      label: "candidate-inline",
      pair: 0,
      providerErrors: ["private-provider-error"],
      errors: ["private-browser-error"],
      providerRequests: [{ body: "private-request" }],
      unknown: "private-extra",
      browserReceipt: {
        startup: {
          sendAt: 1,
          ready: { at: 3 },
          consumerObservations: { sources: ["private-source"] },
        },
      },
      resources: { load: [1, 2, 3] },
      before: { ScriptDuration: 1 },
      after: { ScriptDuration: 2 },
    };
    const projected = projectInlineCommandArtifact(true, "sample", sample);
    expect(projected).toMatchObject({
      status: "provisional",
      diagnostics: { providerRequestCount: 1, providerErrorCount: 1, browserErrorCount: 1 },
    });
    expect(JSON.stringify(projected)).not.toContain("private-");
    expect(JSON.stringify(projectInlineCommandArtifact(true, "samples", [sample]))).not.toContain(
      "private-",
    );
    expect(
      projectInlineCommandArtifact(true, "summary", [sample])["candidate-inline"].samples,
    ).toBe(0);
    expect(projectInlineCommandArtifact(false, "sample", sample)).toBe(sample);
  });
  it("keeps missing readiness publications out of latency samples", () => {
    const metrics = {
      ScriptDuration: 0,
      TaskDuration: 0,
      LayoutDuration: 0,
      RecalcStyleDuration: 0,
    };
    const summary = summarizeHistoryRecovery([
      {
        label: "upstream-inline",
        status: "complete",
        before: metrics,
        after: metrics,
        resources: { load: [1, 2, 3] },
        browserReceipt: { startup: { ready: { at: 4 }, sendAt: 1 } },
        historyRecovery: [
          {
            phase: "cold",
            visibleMs: 2,
            publishedMs: null,
            before: metrics,
            after: metrics,
            receipt: { published: false, changes: [], repeatedTrue: 0 },
          },
        ],
      },
    ]);
    expect(summary["upstream-inline"].phases.cold).toMatchObject({
      publishedMs: null,
      missingPublications: 1,
    });
  });
  it("binds identical inline settings for history-recovery comparisons", () => {
    const candidate = { cwd: "/proof/candidate", source: "1".repeat(40), tree: "2".repeat(40) };
    const plan = {
      contractId: "history-recovery-v1",
      mode: "history-recovery",
      cells: [
        {
          cwd: "/proof/main",
          source: "3".repeat(40),
          tree: "4".repeat(40),
          label: "upstream-inline",
          role: "upstream",
          inline: true,
        },
        { ...candidate, label: "candidate-inline", role: "candidate", inline: true },
      ],
    };
    expect(comparisonPlanCells(plan, candidate)).toMatchObject([
      { inline: true },
      { inline: true },
    ]);
    plan.cells[0]!.inline = false;
    expect(() => comparisonPlanCells(plan, candidate)).toThrow();
  });
  it("binds explicit contemporary comparisons without replacing the original control or candidate", () => {
    const candidate = { cwd: "/proof/candidate", source: "1".repeat(40), tree: "2".repeat(40) };
    type Cell = typeof candidate & { label: string; role: string; inline: boolean };
    const plan = (): { contractId: string; cells: [Cell, Cell, Cell] } => ({
      contractId: "contemporary-main-v1",
      cells: [
        {
          label: "upstream-grouped",
          role: "upstream",
          cwd: "/proof/main",
          source: "3".repeat(40),
          tree: "4".repeat(40),
          inline: false,
        },
        { ...candidate, label: "candidate-grouped", role: "candidate", inline: false },
        { ...candidate, label: "candidate-inline", role: "candidate", inline: true },
      ],
    });
    expect(comparisonPlanCells(plan(), candidate)).toMatchObject([
      { label: "upstream-grouped", integration: true },
      { label: "candidate-grouped", integration: false },
      { label: "candidate-inline", integration: false },
    ]);
    const anchored = plan();
    anchored.cells.push({
      label: "control-grouped",
      role: "control",
      cwd: "/proof/control",
      inline: false,
      source: "454004eab143e6bb25ee95f905fa650173e0c4a4",
      tree: "5".repeat(40),
    });
    expect(comparisonPlanCells(anchored, candidate).at(-1)).toMatchObject({ control: true });
    for (const change of [
      (value: ReturnType<typeof plan>) => {
        value.contractId = "";
      },
      (value: ReturnType<typeof plan>) => {
        value.cells.shift();
      },
      (value: ReturnType<typeof plan>) => {
        value.cells.push({ ...value.cells[0] });
      },
      (value: ReturnType<typeof plan>) => {
        value.cells[0].role = "candidate";
      },
      (value: ReturnType<typeof plan>) => {
        value.cells[0].inline = true;
      },
      (value: ReturnType<typeof plan>) => {
        value.cells[0].source = "floating-main";
      },
      (value: ReturnType<typeof plan>) => {
        value.cells[0].tree = "floating-tree";
      },
      (value: ReturnType<typeof plan>) => {
        value.cells[1].cwd = "relative";
      },
      (value: ReturnType<typeof plan>) => {
        value.cells[1].source = "6".repeat(40);
      },
      (value: ReturnType<typeof plan>) => {
        value.cells[2].tree = "7".repeat(40);
      },
    ]) {
      const value = plan();
      change(value);
      expect(() => comparisonPlanCells(value, candidate)).toThrow();
    }
    const originalControl = anchored.cells.at(-1);
    assert(originalControl);
    originalControl.source = "8".repeat(40);
    expect(() => comparisonPlanCells(anchored, candidate)).toThrow(
      "Original control cannot be replaced",
    );
  });
});
