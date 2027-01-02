/* @vitest-environment jsdom */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { retainGatewayResponsePayload } from "../../../../packages/gateway-client/src/protocol-request.js";
import type { ApprovalHistoryResult } from "../../../../packages/gateway-protocol/src/schema/approvals.js";
import type {
  ExecApprovalGrantsListResult,
  ExecApprovalStandingGrant,
} from "../../../../packages/gateway-protocol/src/schema/exec-approvals.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { ApplicationContext, ApplicationGatewaySnapshot } from "../../app/context.ts";
import { i18n } from "../../i18n/index.ts";
import * as toast from "../../lib/toast.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import {
  createApplicationGateway,
  createSolidApplicationContextProvider,
} from "../../test-helpers/solid-application-context.tsx";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { ApprovalsPage } from "./approvals-page.tsx";

const historyTable = ".approval-log";
const grantsTable = ".settings-section";
const oldAutomation = "Old Gateway automation";
const currentAutomation = "Current Gateway automation";
const operatorHello = (scopes?: string[], recoveryScope?: string) =>
  ({ auth: { role: "operator", scopes, recoveryScope } }) as ApplicationGatewaySnapshot["hello"];
const grantReply = (name: string) => ({ grants: [standingGrant(name)] });
const emptyHistory = () => Promise.resolve({ items: [] });
afterEach(() => vi.restoreAllMocks());
const historyReply = (id: string, time: number, nextCursor?: string) => ({
  items: [terminal(id, time)],
  ...(nextCursor ? { nextCursor } : {}),
});

function expectButton(button: HTMLButtonElement, disabled: boolean, text: string) {
  expect(button.disabled).toBe(disabled);
  expect(button.textContent).toContain(text);
}

function replyOnce(...values: unknown[]) {
  const request = vi.fn();
  values.forEach((value) => request.mockResolvedValueOnce(value));
  return request;
}

const terminal = (id: string, resolvedAtMs: number): ApprovalHistoryResult["items"][number] => ({
  id,
  status: "denied",
  presentation: { kind: "exec", commandText: `echo ${id}`, allowedDecisions: ["deny"] },
  urlPath: `/approve/${id}`,
  createdAtMs: resolvedAtMs - 1_000,
  expiresAtMs: resolvedAtMs + 60_000,
  resolvedAtMs,
  decision: "deny",
  reason: "user",
  source: { agentId: "main", sessionKey: "agent:main:test" },
  resolver: { kind: "device", id: "reviewer-device" },
});

function createPage({
  phase = "connected",
  history = emptyHistory,
  hello,
  grants = () => Promise.resolve({ grants: [] }),
  revoke,
}: {
  phase?: ApplicationGatewaySnapshot["phase"];
  history?: (method: string, params?: unknown) => unknown;
  hello?: ApplicationGatewaySnapshot["hello"];
  grants?: () => unknown;
  revoke?: () => unknown;
} = {}) {
  const request = vi.fn((method: string, params?: unknown) =>
    method === "exec.approval.grants.list"
      ? grants()
      : method === "exec.approval.grants.revoke" && revoke
        ? revoke()
        : history(method, params),
  );
  const initial = createApplicationGateway({
    phase,
    client: createTestGatewayClient(request),
    ...(hello ? { hello } : {}),
  } as ApplicationGatewaySnapshot);
  let source = initial;
  const context = { basePath: "", gateway: source.gateway } as unknown as ApplicationContext;
  const provider = createSolidApplicationContextProvider(context);
  const view = mountSolid(() => <ApprovalsPage />, { wrapper: provider.wrapper });
  const page = view.container;
  const updateGateway = (next: Partial<ApplicationGatewaySnapshot>) => {
    source.publish({ ...source.gateway.snapshot, ...next });
    flush();
  };
  const query = (selector: string) => page.querySelector<HTMLElement>(selector);
  const text = (selector: string) => query(selector)?.textContent;
  const waitText = (selector: string, value: string) =>
    waitForSolid(() => expect(text(selector)).toContain(value));
  flush();
  return {
    page,
    view,
    query,
    text,
    button: (selector = `${grantsTable} button`) => page.querySelector<HTMLButtonElement>(selector),
    waitText,
    request,
    updateGateway,
    replaceGateway(this: void, kind: "source" | "client" | "account" | "recovery scope") {
      if (kind === "source") {
        source = createApplicationGateway(source.gateway.snapshot);
        provider.setContext({ ...context, gateway: source.gateway });
      } else if (kind === "client") {
        updateGateway({ client: createTestGatewayClient(request) });
      } else if (kind === "account") {
        updateGateway({ selfUser: { id: "second" } });
      } else {
        updateGateway({ hello: operatorHello(undefined, "scope-second") });
      }
      flush();
    },
    resolveApproval(this: void, id = "refreshed") {
      initial.publishEvent({
        event: "exec.approval.resolved",
        payload: { id, decision: "deny" },
        type: "event",
      });
    },
  };
}

beforeEach(() => i18n.setLocale("en"));

it("refreshes retained timestamps with locale and accepted history, not grants or loading", async () => {
  const NativeDateTimeFormat = Intl.DateTimeFormat;
  let timeZone = "UTC";
  vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (locales, options) {
    return new NativeDateTimeFormat(locales, { ...options, timeZone });
  });
  vi.spyOn(Date.prototype, "toLocaleString").mockImplementation(function (
    this: Date,
    locales,
    options,
  ) {
    return new NativeDateTimeFormat(locales, { ...options, timeZone }).format(this);
  });
  try {
    const retained = terminal("retained", Date.UTC(2026, 0, 2, 15, 4));
    const older = terminal("older", retained.resolvedAtMs - 60_000);
    const appended = createDeferred<ApprovalHistoryResult>();
    const refreshed = createDeferred<ApprovalHistoryResult>();
    const grants = createDeferred<ExecApprovalGrantsListResult>();
    const p = createPage({
      history: replyOnce(
        { items: [retained], nextCursor: "next" },
        appended.promise,
        refreshed.promise,
      ),
      grants: replyOnce(grants.promise, { grants: [] }),
    });
    const dates = () =>
      [...p.page.querySelectorAll(`${historyTable} time`)].map((cell) => cell.textContent);
    const expected = (locale: string, zone: string, items = [retained, older]) => {
      const formatter = new NativeDateTimeFormat(locale, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZone: zone,
      });
      return items.map((item) => formatter.format(item.resolvedAtMs));
    };
    await p.waitText(historyTable, "echo retained");
    const row = p.query(`${historyTable} li`);
    expect(dates()).toEqual(expected("en", "UTC", [retained]));

    timeZone = "America/Los_Angeles";
    grants.resolve(grantReply("Independent automation"));
    await p.waitText(grantsTable, "Independent automation");
    expect(dates()).toEqual(expected("en", "UTC", [retained]));
    p.button(".data-table-pagination button")!.click();
    flush();
    expect(dates()).toEqual(expected("en", "UTC", [retained]));
    appended.resolve({ items: [older] });
    await waitForSolid(() => expect(dates()).toEqual(expected("en", timeZone)));
    expect(p.query(`${historyTable} li`)).toBe(row);

    await i18n.setLocale("fr");
    await waitForSolid(() => expect(dates()).toEqual(expected("fr", timeZone)));
    timeZone = "Asia/Tokyo";
    p.resolveApproval();
    refreshed.resolve({ items: [retained, older] });
    await waitForSolid(() => expect(dates()).toEqual(expected("fr", timeZone)));
    expect(p.query(`${historyTable} li`)).toBe(row);
  } finally {
    vi.restoreAllMocks();
    await i18n.setLocale("en");
  }
});

const standingGrant = (name: string): ExecApprovalStandingGrant => ({
  grantId: "grant-1",
  mintedByApprovalId: "approval-1",
  agentId: "main",
  cronJobId: "job-1",
  cronJobName: name,
  command: "id -un",
  cwd: null,
  createdAtMs: 1_000,
  expiresAtMs: null,
  revokedAtMs: null,
  revokedBy: null,
  lastUsedAtMs: null,
  useCount: 3,
});

it("loads and revokes standing grants while approval history is unavailable", async () => {
  const history = createDeferred<ApprovalHistoryResult>();
  const p = createPage({
    history: () => history.promise,
    grants: () => Promise.resolve(grantReply("Independent automation")),
    revoke: () => Promise.resolve({ outcome: "revoked" }),
  });

  await p.waitText(grantsTable, "Independent automation");
  history.reject(new Error("History unavailable"));
  await p.waitText('[role="alert"]', "History unavailable");
  p.button()!.click();
  flush();
  await p.waitText(grantsTable, "Revoked");
  expect(p.request).toHaveBeenCalledWith("exec.approval.grants.revoke", { grantId: "grant-1" });
  expect(p.button()).toBeNull();
});

it("identifies the exact directory before revoking a standing grant", async () => {
  const grant = standingGrant("Daily report");
  const p = createPage({
    grants: () => ({
      grants: [
        { ...grant, grantId: "symbol", cwd: "/reports␠" },
        { ...grant, grantId: "space", cwd: "/reports\\u0020" },
        { ...grant, grantId: "plain", cwd: "/reports" },
        { ...grant, grantId: "literal", cwd: "/reports\\\\u0020" },
        { ...grant, grantId: "tab", cwd: "/reports\\u{9}" },
        { ...grant, grantId: "literal-tab", cwd: "/reports\\\\u{9}" },
      ],
    }),
    revoke: () => Promise.resolve({ outcome: "revoked" }),
  });
  await p.waitText(grantsTable, "Daily report");
  const action = (directory: string) =>
    p.view.getByRole("button", {
      name: `Revoke: Daily report — Directory: "${directory}" — id -un`,
    });
  for (const directory of [
    "/reports",
    "/reports␠",
    "/reports\\u0020",
    "/reports\\\\u0020",
    "/reports\\u{9}",
    "/reports\\\\u{9}",
  ]) {
    const row = action(directory).closest("li");
    expect(row?.querySelector("code")?.textContent).toBe("id -un");
    expect(row?.textContent).toContain(`Directory: "${directory}"`);
  }
  action("/reports\\u0020").click();
  await p.waitText(grantsTable, "Revoked");
  expect(
    p.request.mock.calls.filter(([method]) => method === "exec.approval.grants.revoke"),
  ).toEqual([["exec.approval.grants.revoke", { grantId: "space" }]]);
  expect(action("/reports").hasAttribute("disabled")).toBe(false);
});

it("keeps revocations and retry feedback independent for different grants", async () => {
  const first = createDeferred<unknown>();
  const second = createDeferred<unknown>();
  const revoke = replyOnce(first.promise, second.promise, { outcome: "revoked" });
  const p = createPage({
    grants: () => ({
      grants: [
        standingGrant("Daily report"),
        { ...standingGrant("Weekly digest"), grantId: "grant-2" },
      ],
    }),
    revoke,
  });
  await p.waitText(grantsTable, "Weekly digest");
  const [a, b] = p.page.querySelectorAll<HTMLButtonElement>(".standing-grants__revoke");
  a!.click();
  a!.click();
  flush();
  expectButton(a!, true, "Revoking");
  expectButton(b!, false, "Revoke");
  b!.click();
  flush();
  expect(revoke).toHaveBeenCalledTimes(2);
  expect(p.request).toHaveBeenCalledWith("exec.approval.grants.revoke", { grantId: "grant-2" });
  second.reject(new Error("Weekly digest failed"));
  await p.waitText(".standing-grants__row:nth-child(2)", "Weekly digest failed");
  expectButton(a!, true, "Revoking");
  first.resolve({ outcome: "revoked" });
  await p.waitText(".standing-grants__row:first-child", "Revoked");
  expect(b!.closest("li")?.textContent).toContain("Weekly digest failed");
  expectButton(b!, false, "Revoke");
  b!.click();
  await p.waitText(".standing-grants__row:nth-child(2)", "Revoked");
  expect(p.page.querySelector('[role="alert"]')).toBeNull();
});

it("keeps history and grants through a blip without allowing offline actions", async () => {
  const refreshedHistory = createDeferred<ApprovalHistoryResult>();
  const p = createPage({
    history: replyOnce(historyReply("retained", 2_000, "next")).mockReturnValue(
      refreshedHistory.promise,
    ),
    hello: operatorHello(["operator.approvals"]),
    grants: () => Promise.resolve(grantReply("Retained automation")),
  });
  await p.waitText(grantsTable, "Retained automation");
  p.updateGateway({ phase: "reconnecting", hello: null });
  expect(p.text(historyTable)).toContain("echo retained");
  expect(p.text(grantsTable)).toContain("Retained automation");
  expect(p.button()?.disabled).toBe(true);
  expect(p.query(".data-table-pagination button")).toMatchObject({ disabled: true });
  p.updateGateway({ phase: "connected", hello: operatorHello(["operator.approvals"]) });
  expect(p.text(historyTable)).toContain("echo retained");
  refreshedHistory.resolve(historyReply("fresh", 3_000));
  await p.waitText(historyTable, "echo fresh");
  p.updateGateway({ client: createTestGatewayClient(p.request), phase: "reconnecting" });
  expect(p.page.textContent).not.toContain("echo fresh");
  expect(p.page.textContent).not.toContain("Retained automation");
});

it("offers reconnection after a failed first connection, not a slow one", () => {
  const p = createPage({ phase: "connecting" });
  expect(p.query("#standing-grants-title")?.closest("section")?.textContent).toContain("Loading…");
  expect(p.query("#approval-history-title")?.closest("section")?.textContent).toContain("Loading…");
  expect(p.page.textContent).not.toContain("Reconnect to load approval history.");
  p.updateGateway({ offlineStable: true });
  expect(p.page.textContent).not.toContain("Reconnect to load approval history.");
  p.updateGateway({ lastError: "Connection interrupted" });
  expect(p.page.textContent).toContain("Reconnect to load approval history.");
});

it("keeps a confirmed empty history while a resolved approval refreshes it", async () => {
  const pending = createDeferred<ApprovalHistoryResult>();
  const p = createPage({ history: replyOnce({ items: [] }, pending.promise) });
  const message = "No resolved approvals in the last 30 days.";
  await waitForSolid(() => expect(p.page.textContent).toContain(message));
  p.resolveApproval();
  flush();
  expect(p.page.textContent).toContain(message);
  expect(p.query(".settings-loading-skeleton")).toBeNull();
  pending.resolve(historyReply("fresh", 2_000));
  await p.waitText(historyTable, "echo fresh");
});

it("does not claim an empty history when the load failed", async () => {
  const p = createPage({ history: vi.fn().mockRejectedValueOnce(new Error("boom")) });
  await p.waitText('[role="alert"]', "boom");
  expect(p.text(historyTable) ?? "").not.toContain("No resolved approvals");
});

it.each(["failure", "resolved event"])("retains history during %s", async (outcome) => {
  const firstRead = createDeferred<ApprovalHistoryResult>();
  const moreRead = createDeferred<ApprovalHistoryResult>();
  const retryRead = createDeferred<ApprovalHistoryResult>();
  const request = replyOnce(firstRead.promise, moreRead.promise, retryRead.promise);
  const p = createPage({ history: request });
  await waitForSolid(() =>
    expect(p.text('[role="status"][aria-label="Loading approval history…"]')).toBe("Loading…"),
  );
  firstRead.resolve(historyReply("retained", 2_000, "next"));
  await p.waitText(historyTable, "echo retained");
  const table = p.query(historyTable)!;
  const retainedRow = () =>
    [...table.querySelectorAll("li")].find((row) => row.textContent?.includes("echo retained"));
  const row = retainedRow();
  const more = p.button(".data-table-pagination button")!;
  const expectRow = (busy: string) => {
    expect(table.getAttribute("aria-busy")).toBe(busy);
    expect(retainedRow()).toBe(row);
  };
  more.click();
  more.click();
  flush();
  expect(request).toHaveBeenCalledTimes(2);
  expectRow("true");
  expectButton(more, true, "Loading");
  if (outcome === "failure") {
    moreRead.reject(new Error("History unavailable"));
    await waitForSolid(() => {
      expect(p.text('.data-table-pagination [role="alert"]')).toContain("History unavailable");
      expectRow("false");
      expectButton(more, false, "Retry");
    });
    more.click();
    expect(request).toHaveBeenLastCalledWith(
      "approval.history",
      expect.objectContaining({ cursor: "next" }),
    );
  } else {
    p.resolveApproval("newest");
    expect(request).toHaveBeenCalledTimes(2);
    moreRead.resolve(historyReply("older", 1_000));
    await waitForSolid(() => expect(request).toHaveBeenCalledTimes(3));
  }
  flush();
  expect(p.query('[role="alert"]')).toBeNull();
  if (outcome === "failure") {
    retryRead.resolve(historyReply("older", 1_000));
    await p.waitText(historyTable, "echo older");
    expect(table.querySelector("li")).toBe(row);
  } else {
    retryRead.resolve({ items: [terminal("newest", 3_000), terminal("retained", 2_000)] });
    await p.waitText(historyTable, "echo newest");
    expect(table.querySelector("li")?.textContent).toContain("echo newest");
  }
  await waitForSolid(() => expectRow("false"));
  expect(p.query(historyTable)).toBe(table);
});

it("keeps a failed initial grants read unknown until an accepted refresh", async () => {
  const refreshedGrants = createDeferred<ExecApprovalGrantsListResult>();
  const grants = vi
    .fn()
    .mockRejectedValueOnce(new Error("Ledger unavailable"))
    .mockReturnValue(refreshedGrants.promise);
  const p = createPage({ grants });
  await p.waitText('[role="alert"]', "Ledger unavailable");
  const table = p.query(grantsTable);
  expect(p.text(grantsTable)).toContain("Unknown");
  expect(p.text(grantsTable)).not.toContain("No standing grants");
  expect(p.query('[role="alert"] button')).toBeNull();
  p.resolveApproval();
  refreshedGrants.resolve({ grants: [] });
  await p.waitText(grantsTable, "No standing grants");
  expect(p.query('[role="alert"]')).toBeNull();
  expect(p.query(grantsTable)).toBe(table);
});

it("discards stale history when approval access changes on the same gateway", async () => {
  const staleHistory = createDeferred<ApprovalHistoryResult>();
  const request = replyOnce(staleHistory.promise, historyReply("current", 2_000));
  const p = createPage({ history: request, hello: operatorHello(["operator.read"]) });
  expect(request).not.toHaveBeenCalled();
  expect(p.query(historyTable)).toBeNull();
  expect(p.text('[role="status"]')).toContain("operator.approvals");
  p.updateGateway({ hello: operatorHello(["operator.approvals"]) });
  expect(request).toHaveBeenCalledOnce();

  p.updateGateway({ hello: operatorHello(["operator.read"]) });
  p.resolveApproval("inaccessible");
  flush();
  expect(request).toHaveBeenCalledOnce();
  expect(p.query(historyTable)).toBeNull();
  p.updateGateway({ hello: operatorHello(["operator.admin"]) });
  await p.waitText(historyTable, "echo current");

  staleHistory.resolve(historyReply("stale", 1_000));
  await staleHistory.promise;
  flush();
  expect(p.text(historyTable)).toContain("echo current");
  expect(p.text(historyTable)).not.toContain("echo stale");
});

it.each([
  { replacement: "source", outcome: "resolve" },
  { replacement: "client", outcome: "reject" },
  { replacement: "account", outcome: "resolve" },
  { replacement: "recovery scope", outcome: "reject" },
] as const)(
  "clears a replaced $replacement ledger and ignores its late revoke $outcome",
  async ({ replacement, outcome }) => {
    const oldRevoke = createDeferred<{ outcome: string }>();
    const currentRevoke = createDeferred<{ outcome: string }>();
    const nextGrants = createDeferred<ExecApprovalGrantsListResult>();
    const revoke = replyOnce(oldRevoke.promise).mockReturnValue(currentRevoke.promise);
    const p = createPage({
      hello: operatorHello(undefined, "scope-first"),
      grants: replyOnce(grantReply(oldAutomation)).mockReturnValue(nextGrants.promise),
      revoke,
    });
    p.updateGateway({ selfUser: { id: "first" } });
    await p.waitText(grantsTable, oldAutomation);
    p.button()!.click();
    flush();
    p.replaceGateway(replacement);
    expect(p.text(grantsTable)).not.toContain(oldAutomation);
    expect(p.button()).toBeNull();
    nextGrants.resolve(grantReply(currentAutomation));
    await p.waitText(grantsTable, currentAutomation);
    const currentButton = p.button()!;
    expect(currentButton.disabled).toBe(false);
    currentButton.click();
    flush();
    expectButton(currentButton, true, "Revoking");
    if (outcome === "resolve") {
      oldRevoke.resolve({ outcome: "revoked" });
    } else {
      oldRevoke.reject(new Error("Old Gateway revoke failed"));
    }
    await Promise.allSettled([oldRevoke.promise]);
    flush();
    expect(p.text(grantsTable)).toContain("Until revoked");
    expect(p.page.textContent).not.toContain("Old Gateway revoke failed");
    expectButton(currentButton, true, "Revoking");
    currentRevoke.resolve({ outcome: "revoked" });
    await p.waitText(grantsTable, "Revoked");
    expect(p.button()).toBeNull();
  },
);

it.each([
  { kind: "confirmed pre-dispatch refusal", correlated: true, startTimeout: true },
  { kind: "uncorrelated lookalike", correlated: false, startTimeout: true },
  { kind: "correlated reply without a start receipt", correlated: true, startTimeout: false },
])("separates revoke feedback for $kind", async ({ correlated, startTimeout }) => {
  const notify = vi.spyOn(toast, "showToast").mockReturnValue(true);
  const message = "The server could not start the request within 30 seconds. Please try again.";
  const error = new GatewayRequestError({
    code: "UNAVAILABLE",
    message,
    retryable: true,
    ...(startTimeout ? { details: { reason: "request-start-timeout" } } : {}),
  });
  if (correlated) {
    retainGatewayResponsePayload(error, undefined);
  }
  const pending = createDeferred<never>();
  const page = createPage({
    grants: async () => grantReply("Display grant"),
    revoke: () => pending.promise,
  });
  await page.waitText(".standing-grants__row", "Display grant");
  const revoke = page.button(".standing-grants__revoke")!;
  revoke.click();
  flush();
  expectButton(revoke, true, "Revoking");
  expect(notify).not.toHaveBeenCalled();
  pending.reject(error);
  await waitForSolid(() => expectButton(revoke, false, "Revoke"));

  if (correlated && startTimeout) {
    expect(notify).toHaveBeenCalledExactlyOnceWith({ severity: "error", message });
    expect(page.query('.standing-grants__row [role="alert"]')).toBeNull();
  } else {
    expect(notify).not.toHaveBeenCalled();
    expect(page.text('.standing-grants__row [role="alert"]')).toContain(message);
  }
  expect(page.text(".standing-grants__row")).toContain("Until revoked");
  expect(
    page.request.mock.calls.filter(([method]) => method === "exec.approval.grants.revoke"),
  ).toEqual([["exec.approval.grants.revoke", { grantId: "grant-1" }]]);
});

it("retries a failed revoke without losing the row or accepting a stale ledger refresh", async () => {
  const pendingRefresh = createDeferred<ExecApprovalGrantsListResult>();
  const grant = grantReply("Nightly backup");
  const grants = replyOnce(grant).mockReturnValue(pendingRefresh.promise);
  const failedRevoke = createDeferred<unknown>();
  const retryRevoke = createDeferred<unknown>();
  const revoke = replyOnce(failedRevoke.promise, retryRevoke.promise);
  const p = createPage({ grants, revoke });
  await p.waitText(grantsTable, "Nightly backup");
  const button = p.button()!;
  expect(p.text(grantsTable)).toContain("id -un");
  expect(button.getAttribute("aria-label")).toBe("Revoke: Nightly backup — id -un");
  p.resolveApproval("another-approval");
  await waitForSolid(() => expect(grants).toHaveBeenCalledTimes(2));
  button.click();
  button.click();
  flush();
  expect(revoke).toHaveBeenCalledOnce();
  expectButton(button, true, "Revoking");
  failedRevoke.reject(new Error("Revoke failed"));
  await waitForSolid(() => {
    expect(p.text('[role="alert"]')).toContain("Revoke failed");
    expect(button.disabled).toBe(false);
    expect(button.textContent?.trim()).toBe("Revoke");
  });
  button.click();
  flush();
  retryRevoke.resolve({ outcome: "revoked" });
  await p.waitText(grantsTable, "Revoked");
  expect(p.request).toHaveBeenCalledWith("exec.approval.grants.revoke", { grantId: "grant-1" });
  pendingRefresh.resolve(grant);
  await pendingRefresh.promise;
  flush();
  expect(p.text(grantsTable)).toContain("Revoked");
  expect(p.button()).toBeNull();
});

it("discloses one entry's fields and omits missing ones", async () => {
  const { resolver: _resolver, source: _source, ...bare } = terminal("bare", 1_000);
  const p = createPage({
    history: () =>
      Promise.resolve({
        items: [
          { ...terminal("full", 2_000), reason: "malformed-verdict" },
          { ...bare, source: {}, reason: "no-route" },
        ],
      }),
  });
  await p.waitText(historyTable, "echo bare");
  const [full, sparse] = p.page.querySelectorAll<HTMLElement>(`${historyTable} li`);
  const toggle = (row: HTMLElement) => row.querySelector("button")!;
  expect(toggle(full!).getAttribute("aria-expanded")).toBe("false");
  expect(p.page.querySelector("dl")).toBeNull();
  expect(toggle(full!).textContent).not.toContain("Deny");

  toggle(full!).click();
  flush();
  expect(toggle(full!).getAttribute("aria-expanded")).toBe("true");
  expect(document.getElementById(toggle(full!).getAttribute("aria-controls")!)).not.toBeNull();
  expect([...full!.querySelectorAll("dt")].map((label) => label.textContent)).toEqual([
    "Kind",
    "Source",
    "Session",
    "Resolver",
    "Reason",
  ]);
  expect(full!.querySelector("dl")?.textContent).toContain("agent:main:test");
  expect(full!.querySelector("dl > div:last-child dd")?.textContent).toBe(
    "Approval response not accepted",
  );
  expect(sparse!.querySelector("dl")).toBeNull();

  toggle(sparse!).click();
  flush();
  expect([...sparse!.querySelectorAll("dt")].map((label) => label.textContent)).toEqual([
    "Kind",
    "Reason",
  ]);

  expect(sparse!.querySelector("dl > div:last-child dd")?.textContent).toBe(
    "No place to send the approval request",
  );

  toggle(full!).click();
  flush();
  expect(full!.querySelector("dl")).toBeNull();
});
