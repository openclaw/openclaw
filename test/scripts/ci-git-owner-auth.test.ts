import { readFileSync } from "node:fs";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { runAuthFixture } from "./ci-checkout-auth.test-support.js";

it.skipIf(process.platform === "win32").each(["fetch-only", "checkout"])(
  "keeps checkout HTTP authentication transient and scoped (%s)",
  async (mode) => {
    expect(await runAuthFixture(mode)).toMatchObject({
      mode,
      fetchAuthenticated: true,
      missingBlobBeforeCheckout: true,
      lazyCheckoutSucceeded: mode === "checkout",
      credentialPersisted: false,
    });
  },
  50_000,
);

function workflowScript(file: string, job: string, name: string) {
  const workflow = parse(readFileSync(`.github/workflows/${file}`, "utf8")) as {
    jobs: Record<string, { steps: { name: string; run?: string }[] }>;
  };
  const script = workflow.jobs[job]?.steps.find((step) => step.name === name)?.run;
  return expectDefined(script, "workflow script");
}

it.skipIf(process.platform === "win32").each([
  { mode: "qa-main", code: 0, reason: "main-ancestor" },
  { mode: "qa-main-no-dotgit", code: 0, reason: "main-ancestor" },
  { mode: "qa-exact", code: 0, reason: "repository-branch" },
  { mode: "qa-tag", code: 0, reason: "release-tag" },
  { mode: "qa-branch", code: 0, reason: "release-branch-head" },
  { mode: "qa-mismatch", code: 1, reason: "" },
  { mode: "qa-untrusted", code: 1, reason: "" },
  { mode: "qa-pr", code: 1, reason: "" },
  { mode: "qa-foreign-origin", code: 125, reason: "" },
])(
  "QA selected-ref validation owns authenticated fetches without changing trust ($mode)",
  async ({ mode, code, reason }) => {
    const report = await runAuthFixture(
      mode,
      workflowScript(
        "qa-live-transports-convex.yml",
        "validate_selected_ref",
        "Validate selected ref",
      ),
    );
    expect(report.exitCode, report.stderr).toBe(code);
    expect(report).toMatchObject({ credentialPersisted: false, trustedReason: reason });
    expect(report.selectedRevisionMatched).toBe(code === 0);
    if (mode === "qa-mismatch" || mode === "qa-foreign-origin") {
      expect(report.requests).toHaveLength(0);
    } else {
      expect(report.requests.length).toBeGreaterThan(0);
      expect(report.fetchAuthenticated).toBe(true);
    }
  },
  50_000,
);

it.skipIf(process.platform === "win32").each([
  { mode: "performance-harness", failures: 0, succeeds: true, backoffs: [] },
  { mode: "performance-harness-retry", failures: 2, succeeds: true, backoffs: [5, 5] },
  { mode: "performance-harness-exhausted", failures: 3, succeeds: false, backoffs: [5, 5] },
])(
  "QA harness authenticates source fetch and checkout with bounded retries ($mode)",
  async ({ mode, failures, succeeds, backoffs }) => {
    const report = await runAuthFixture(
      mode,
      workflowScript("openclaw-performance.yml", "qa_lab", "Prepare trusted QA harness"),
    );
    expect(report.exitCode === 0, report.stderr).toBe(succeeds);
    expect(report).toMatchObject({
      checkoutComplete: succeeds,
      sessions: failures + (succeeds ? 2 : 0),
      transientFailures: failures,
      backoffs,
      filteredFetch: succeeds,
      shallowCheckout: succeeds,
      credentialPersisted: false,
    });
    expect(report.requests.length).toBeGreaterThan(0);
    expect(
      report.requests.every((request: { authenticated: boolean }) => request.authenticated),
    ).toBe(true);
  },
  50_000,
);
