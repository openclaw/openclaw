/* @vitest-environment jsdom */

import { expect, it, vi } from "vitest";
import { presentResult as inspectionFixture } from "../../e2e/activity-run-inspector.test-fixtures.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import type { RunInspectorResult, RunInspectorState } from "./run-inspector-model.ts";
import { renderRunInspector } from "./run-inspector-view.tsx";

const hmacRef = `hmac-sha256:v1:${"a".repeat(32)}:${"b".repeat(64)}`;
const missingEvidence = ["identity.context"];
const presentResult = inspectionFixture("run-1", "execution-1");

const unavailableResult = (
  reasonCode: string,
  remediation: { code: string; text: string }[] = [],
) =>
  ({
    schemaVersion: 1,
    run: { runId: "run-1", status: "known" },
    identity: { state: "unsupported", reasonCode, missingEvidence, remediation },
    decisionDisplays: [],
    coverage: { state: "unsupported", missingEvidence },
  }) satisfies RunInspectorResult;

const ready = (result: RunInspectorResult): Extract<RunInspectorState, { status: "ready" }> => ({
  status: "ready",
  result,
  receiptPageCursors: new Map(),
});

function renderState(state: RunInspectorState, selectorId: string | null = null) {
  const { container } = mountSolid(() =>
    renderRunInspector({
      basePath: "/operator",
      state,
      selector: { kind: "run" as const, id: "run-1" },
      selectorId,
      onLoadMoreDecisions: vi.fn(),
      onLoadMoreExecutions: vi.fn(),
      onRestart: vi.fn(),
      onRetry: vi.fn(),
    }),
  );
  flush();
  return container;
}

it("renders recorded identity, admission evidence, and the mounted parent link", () => {
  const container = renderState(ready(presentResult));
  for (const label of [
    "Agent definition",
    hmacRef,
    "Not applicable",
    "run_admission_identity_not_evaluated",
    "run-admission",
  ]) {
    expect(container.textContent).toContain(label);
  }
  expect(
    container.querySelector<HTMLAnchorElement>('a[href*="view=run"]')?.getAttribute("href"),
  ).toBe("/operator/activity?view=run&run=parent-safe-ref");
});

it("names the first-page link when the selected receipt is missing from the displayed page", () => {
  const container = renderState(ready(presentResult), "receipt-on-another-page");
  const notice = container.querySelector(".run-inspector__result-state");
  expect(notice?.querySelector("p")?.textContent).toBe(
    "This page doesn’t show the selected receipt. Select Decision receipts to return to the first page, or open a current receipt link.",
  );
  const link = notice?.querySelector("a");
  expect(link?.textContent).toBe("Decision receipts");
  expect(link?.getAttribute("href")).toBe("/operator/activity?view=run&run=run-1");
  expect(container.querySelector("[data-receipt-selector-id]")).toBeNull();
});

it("labels a generic receipt's selected authority without claiming human intent or verification", () => {
  const result = structuredClone(presentResult);
  const receipt = result.decisionDisplays[0]!;
  receipt.provenance = { state: "unverified" };
  receipt.decision = { outcome: "unknown", reasonCode: "decision_fact_display_unverified" };
  receipt.representedSubject = {
    state: "present",
    principal: { kind: "person", domainRef: hmacRef, principalRef: "recorded-person" },
  };
  const text = renderState(ready(result)).textContent;
  expect(text).toContain("Recorded authority subject");
  expect(text).toContain("recorded-person");
  expect(text).toContain("It does not prove that the person requested or approved it");
  expect(text).not.toContain("Verified producer");
});

it("offers a check for evidence without promising a result or showing a reconnect button", () => {
  const container = renderState({ status: "disconnected" });
  const panel = container.querySelector('.run-inspector__panel[role="status"]');
  expect(panel?.querySelector("h3")?.textContent).toBe("Disconnected");
  expect(panel?.querySelector("p")?.textContent).toBe(
    "Reconnect to the Gateway to check for identity evidence for this run.",
  );
  expect(panel?.querySelector("button")).toBeNull();
});

it("names the retry control when more matching executions fail to load", () => {
  const result: RunInspectorResult = {
    ...unavailableResult("execution_selection_required"),
    identity: {
      state: "ambiguous",
      reasonCode: "execution_selection_required",
      candidates: [{ executionId: "execution-1", contextId: "context-1", createdAt: 1 }],
      missingEvidence: ["execution.selection"],
      remediation: [],
    },
    coverage: { state: "unknown", missingEvidence: ["execution.selection"] },
    nextExecutionCursor: "50",
  };
  const pager = renderState({ ...ready(result), executionPageStatus: "error" }).querySelector(
    ".run-inspector__pagination",
  );
  expect(pager?.querySelector('[role="alert"]')?.textContent).toBe(
    "Couldn’t load more executions. Choose Load more executions to try again.",
  );
  expect(pager?.querySelector("button:enabled")?.textContent).toBe("Load more executions");
});

it("tells readers they can still view the receipts already shown when a later page fails", () => {
  const container = renderState({ ...ready(presentResult), decisionPageStatus: "error" });
  expect(container.querySelector('.run-inspector__pagination [role="alert"]')?.textContent).toBe(
    "Couldn’t load more receipts. You can still view the receipts already shown.",
  );
  expect(container.querySelector(".run-inspector__receipt-list a")?.getAttribute("href")).toBe(
    "/operator/activity?view=run&run=run-1&receipt=receipt-safe-ref",
  );
});

it.each([
  ["unknown", "OpenClaw doesn’t have enough verified evidence to classify this result."],
  ["unsupported", "OpenClaw can’t assess identity coverage for this result."],
] as const)("describes %s coverage in both the summary and the selected receipt", (state, copy) => {
  const result = structuredClone(presentResult);
  result.coverage.state = state;
  result.decisionDisplays[0]!.enforcement.coverageState = state;

  const container = renderState(ready(result));
  expect(container.querySelector(".run-inspector__coverage span")?.textContent).toBe(copy);
  expect(
    container.querySelector('[aria-labelledby="run-inspector-receipt-outcome"] p')?.textContent,
  ).toBe(copy);
});

it("describes unavailable identity evidence without inferring expiry", () => {
  const notice = renderState(
    ready(unavailableResult("identity_context_unavailable")),
  ).querySelector(".run-inspector__result-state");
  expect({
    title: notice?.querySelector("h3")?.textContent,
    description: notice?.querySelector("p")?.textContent,
  }).toEqual({
    title: "Identity evidence unavailable",
    description: "The Gateway found the run but can’t show identity evidence for it.",
  });
});

it.each([
  ["run_not_found", { runId: "run-1", status: "unknown" }],
  ["execution_not_found", { executionId: "execution-1", status: "unknown" }],
] as const)("does not infer that a run never happened from %s", (reasonCode, run) => {
  const result: RunInspectorResult = {
    ...unavailableResult(reasonCode),
    run,
    identity: { state: "unknown", reasonCode, missingEvidence, remediation: [] },
    coverage: { state: "unknown", missingEvidence },
  };

  const notice = renderState(ready(result)).querySelector(".run-inspector__result-state");
  expect(notice?.querySelector("h3")?.textContent).toBe("No matching record found");
  expect(notice?.querySelector("p")?.textContent).toBe(
    "The Gateway couldn’t find a saved record for this run or execution. That doesn’t mean it didn’t happen.",
  );
});

it.each([
  [
    "identity_context_corrupt",
    "known",
    "Identity evidence is corrupt",
    "The Gateway found a record for this run but couldn’t verify its identity evidence.",
  ],
  [
    "decision_context_link_missing",
    "known",
    "Identity evidence unknown",
    "The Gateway couldn’t read or link the records it needs to show identity evidence.",
  ],
  [
    "run_evidence_unreadable",
    "unknown",
    "Identity evidence unknown",
    "The Gateway couldn’t read or link the records it needs to show identity evidence.",
  ],
] as const)(
  "describes %s without asserting that the run did not happen",
  (reasonCode, status, title, copy) => {
    const result: RunInspectorResult = {
      ...unavailableResult(reasonCode),
      run: { runId: "run-1", status },
      identity: { state: "unknown", reasonCode, missingEvidence, remediation: [] },
      coverage: { state: "unknown", missingEvidence },
    };

    const notice = renderState(ready(result)).querySelector(".run-inspector__result-state");
    expect(notice?.querySelector("h3")?.textContent).toBe(title);
    expect(notice?.querySelector("p")?.textContent).toBe(copy);
  },
);

it("describes 30-day expiry as a limit on identity evidence, not the run", () => {
  const result = unavailableResult("identity_context_unavailable", [
    { code: "run_again_after_expiry", text: "Fixture next step" },
  ]);

  const notice = renderState(ready(result)).querySelector(".run-inspector__result-state");
  expect(notice?.querySelector("h3")?.textContent).toBe("Identity evidence expired");
  expect(notice?.querySelector("p")?.textContent).toBe(
    "The Gateway found the run, but its identity evidence is past the 30-day retention limit.",
  );
});
