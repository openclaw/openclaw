/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  ApprovalPresentation,
  PendingApprovalSnapshot,
  TerminalApprovalSnapshot,
} from "../../../../packages/gateway-protocol/src/index.js";
import { i18n } from "../../i18n/index.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { HistoryRow } from "../approvals/approval-history-row.tsx";
import { ApprovalContent } from "./approval-presentation.tsx";

beforeEach(async () => {
  await i18n.setLocale("en");
});
afterEach(() => cleanupSolid());

const presentation: ApprovalPresentation = {
  kind: "plugin",
  title: "Carol wants to use write",
  description: "Carol is a participant in this session.",
  severity: "warning",
  scope: { kind: "participant-session-grant", participant: "Carol", tool: "write" },
  allowedDecisions: ["allow-once", "allow-always", "deny"],
};
const page = {
  read: () => ({
    resolutionOrigin: "observed" as const,
    requestError: null,
    pluginReviewEvidence: null,
    systemAgentEvidence: null,
    systemAgentEvidenceUnavailable: false,
  }),
  setHeading: () => {},
  hasApprovalGrantAccess: () => true,
  hasGatewayConnection: () => true,
  resolvingDecision: () => null,
  resolveApproval: vi.fn(async () => {}),
};

it("labels a participant session grant on the approval page and in approval history", () => {
  const pending: PendingApprovalSnapshot = {
    id: "plugin:grant",
    urlPath: "/approve/plugin%3Agrant",
    status: "pending",
    createdAtMs: 1_000,
    expiresAtMs: 60_000,
    presentation,
  };
  const view = mountSolid(() => (
    <ApprovalContent approval={pending} page={page} retry={() => null} />
  ));
  const labels = view.getAllByRole("button").map((button) => button.textContent?.trim());
  expect(labels).toContain("Allow for this session");
  expect(labels).not.toContain("Always allow");
  cleanupSolid();

  const allowed: TerminalApprovalSnapshot = {
    ...pending,
    status: "allowed",
    decision: "allow-always",
    reason: "user",
    resolvedAtMs: 2_000,
  };
  const resolved = mountSolid(() => (
    <ApprovalContent approval={allowed} page={page} retry={() => null} />
  ));
  expect(
    resolved.getByText(
      "The call was allowed, and this participant can use the tool on their later messages in this session.",
    ),
  ).toBeDefined();
  cleanupSolid();

  const history = mountSolid(() => <HistoryRow item={allowed} time="now" fullTime="now" />);
  expect(history.container.textContent).toContain("Allow for this session");
  expect(history.container.textContent).not.toContain("Always allow");
});
