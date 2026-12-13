import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import {
  createDefaultWorkboardSessionsBoardSpec,
  type WorkboardSessionsBoardSpec,
} from "@openclaw/workboard-contract";
import { expect, it, vi } from "vitest";
import { requireButton, type SelectPicker } from "./view.test-support.ts";
import { mountSessionsBoardPage, openBoardEditor } from "./workboard-page.test-support.ts";

const retry = "agent:main:retry";
const docs = "agent:main:docs";
const settle = () => vi.advanceTimersByTimeAsync(0);

async function mountScope(scope?: WorkboardSessionsBoardSpec["scope"]) {
  const { page, board } = await mountSessionsBoardPage(
    createDefaultWorkboardSessionsBoardSpec(scope),
  );
  Object.assign(page.fixture.host.sessions, {
    rows: [
      { key: retry, label: "Fix retries", kind: "direct", updatedAt: 1 },
      { key: docs, displayName: "Write docs", kind: "direct", updatedAt: 1 },
    ],
  });
  page.fixture.notify();
  await settle();
  return { page, board };
}

const boardForm = (root: Element) =>
  expectDefined(root.querySelector<HTMLFormElement>(".workboard-board-draft"), "board form");
const inputField = (form: Element, selector: string) =>
  expectDefined(form.querySelector<HTMLInputElement>(selector), selector);
function enter(form: Element, selector: string, value: string) {
  const input = inputField(form, selector);
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
function picker(form: Element, label: string) {
  return expectDefined(
    [...form.querySelectorAll<SelectPicker>("[data-test-select-picker]")].find(
      (p) => p.accessibleLabel === label,
    ),
    label,
  );
}
function choose(form: Element, label: string, option: string) {
  const control = picker(form, label);
  control.onSelect(
    expectDefined(
      control.options.find((o) => o.label === option),
      option,
    ).value,
  );
}
function mode(form: Element, label: string) {
  return expectDefined(
    [...form.querySelectorAll<HTMLInputElement>('input[name="sessions-scope-mode"]')].find(
      (input) => input.parentElement?.textContent?.trim() === label,
    ),
    label,
  );
}
const advanced = (root: Element) =>
  expectDefined(
    root.querySelector<HTMLDetailsElement>("details.workboard-sessions-scope"),
    "Advanced",
  );
const title = ".workboard-sessions-scope__filters input";

it("keeps the directory with a new Sessions draft until cancelled, even before board metadata arrives", async () => {
  const { page } = await mountSessionsBoardPage();
  page.navigate("pending");
  await settle();
  const release = vi.fn();
  const refresh = vi.fn(async () => undefined);
  const observe = vi
    .mocked(page.fixture.host.sessions.observe)
    .mockImplementation((_query, listener) => {
      listener({ result: null, loading: false, error: "Session list unavailable" });
      return { refresh, dispose: release };
    });
  requireButton(page.container, "New board").click();
  await settle();
  const form = boardForm(page.container);
  expect(inputField(form, 'input[name="board-kind"][value="cards"]').checked).toBe(true);
  expect(observe).not.toHaveBeenCalled();
  inputField(form, 'input[name="board-kind"][value="sessions"]').click();
  await settle();
  advanced(form).open = true;
  mode(form, "Only selected sessions").click();
  await settle();
  const choices = expectDefined(picker(form, "Add session").closest("fieldset"), "session choices");
  expect(choices.querySelector('[role="alert"]')?.textContent).toBe("Session list unavailable");
  enter(form, ".workboard-board-draft__name input", "Retry work");
  requireButton(choices, "Retry").click();
  await settle();
  expect(refresh).toHaveBeenCalledOnce();
  expect(observe).toHaveBeenCalledOnce();
  const publish = expectDefined(observe.mock.calls[0]?.[1], "draft window listener");
  publish({
    result: {
      sessions: [{ key: retry, kind: "direct", updatedAt: 1, derivedTitle: "Fix retries" }],
    },
    loading: false,
    error: null,
  });
  await settle();
  expect(choices.querySelector('[role="alert"]')).toBeNull();
  expect(boardForm(page.container)).toBe(form);
  expect(inputField(form, ".workboard-board-draft__name input").value).toBe("Retry work");
  choose(form, "Add session", "Fix retries");
  await settle();
  page.fixture.connection.connected = false;
  page.fixture.notify();
  await settle();
  requireButton(form, "Remove Fix retries");
  expect(release).not.toHaveBeenCalled();
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await settle();
  expect(observe).toHaveBeenCalledOnce();
  publish({ result: null, loading: false, error: null });
  await settle();
  requireButton(form, `Remove ${retry}`);
  requireButton(form, "Cancel").click();
  await settle();
  expect(release).toHaveBeenCalledOnce();
});

it("creates a board with the filters chosen under Advanced", async () => {
  const { page } = await mountScope();
  requireButton(page.container, "New board").click();
  await settle();
  const form = boardForm(page.container);
  inputField(form, 'input[name="board-kind"][value="sessions"]').click();
  await settle();
  const disclosure = advanced(form);
  expect(disclosure.open).toBe(false);
  const summary = expectDefined(disclosure.querySelector("summary"), "Advanced summary");
  expect(summary.textContent).toBe("Advanced");
  summary.click();
  enter(form, ".workboard-board-draft__name input", "Retry work");
  choose(form, "Group", "Design");
  choose(form, "Project", "OpenClaw");
  enter(form, title, "  retry ");
  mode(form, "Only selected sessions").click();
  await settle();
  choose(form, "Add session", "Fix retries");
  form.requestSubmit();
  await settle();
  expect(page.request).toHaveBeenCalledWith("workboard.boards.upsert", {
    id: expect.stringMatching(/^board-/),
    kind: "sessions",
    name: "Retry work",
    scope: {
      group: "Design",
      projectId: "openclaw",
      titleContains: "retry",
      includeSessionKeys: [retry],
    },
  });
});

it("removes the last pick without widening the scope or losing keyboard focus", async () => {
  const { board, page } = await mountScope({ group: "Design", includeSessionKeys: [retry, docs] });
  const form = await openBoardEditor(page);
  const disclosure = advanced(form);
  expect(disclosure.open).toBe(false);
  const summary = expectDefined(disclosure.querySelector("summary"), "Advanced summary");
  expect(summary.textContent).toContain("Design · 2 selected");
  summary.click();
  requireButton(form, "Remove Fix retries").click();
  await settle();
  expect(document.activeElement).toBe(requireButton(form, "Remove Write docs"));
  requireButton(form, "Remove Write docs").click();
  await settle();
  expect(document.activeElement).toBe(mode(form, "Only selected sessions"));
  form.requestSubmit();
  await settle();
  expect(page.request).toHaveBeenCalledWith("workboard.sessionsBoard.update", {
    boardId: board.id,
    patch: { scopeChanges: { includeSessionKeys: [] } },
  });
});

it("clears only the chosen filters when switching back to all sessions", async () => {
  const { board, page } = await mountScope({
    agentIds: ["writer"],
    group: "",
    titleContains: "retry",
    includeSessionKeys: [retry],
  });
  const form = await openBoardEditor(page);
  choose(form, "Group", "Any group");
  enter(form, title, "");
  mode(form, "All matching sessions").click();
  mode(form, "Only selected sessions").click();
  await settle();
  requireButton(form, "Remove Fix retries");
  mode(form, "All matching sessions").click();
  form.requestSubmit();
  await settle();
  expect(page.request).toHaveBeenCalledWith("workboard.sessionsBoard.update", {
    boardId: board.id,
    patch: { scopeChanges: { group: null, titleContains: null, includeSessionKeys: null } },
  });
});

it("recovers both choice lists on reconnect without losing the open draft", async () => {
  const { page } = await mountScope();
  const request = expectDefined(page.request.getMockImplementation(), "request");
  let unavailable = true;
  page.request.mockImplementation((method, params) =>
    unavailable && (method === "projects.list" || method === "sessions.groups.list")
      ? Promise.reject(new Error("Disconnected"))
      : request(method, params),
  );
  const form = await openBoardEditor(page);
  await settle();
  expect(picker(form, "Project").options).toHaveLength(1);
  mode(form, "Only selected sessions").click();
  page.fixture.connection.connected = false;
  page.fixture.notify();
  await settle();
  unavailable = false;
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await settle();
  const reopened = boardForm(page.container);
  expect(mode(reopened, "Only selected sessions").checked).toBe(true);
  choose(reopened, "Project", "OpenClaw");
  choose(reopened, "Group", "Design");
});

it("discards unsaved filters on cancel", async () => {
  const { page } = await mountScope({ group: "Design" });
  const form = await openBoardEditor(page);
  choose(form, "Group", "Any group");
  requireButton(form, "Cancel").click();
  await settle();
  expect(picker(await openBoardEditor(page), "Group").value).toBe("group:Design");
  expect(page.request.mock.calls.map(([method]) => method)).not.toContain(
    "workboard.sessionsBoard.update",
  );
});

it.each([
  { scope: { includeSessionKeys: [] }, heading: "No sessions selected", action: "Select sessions" },
  {
    scope: { group: "Design", projectId: "openclaw" },
    heading: "Design · OpenClaw",
    action: "Edit filters",
  },
])(
  "opens Advanced directly from the empty board's $action button",
  async ({ scope, heading, action }) => {
    const { page } = await mountScope(scope);
    requireButton(page.container, `Board filters: ${heading}`);
    requireButton(page.container, action).click();
    await settle();
    expect(advanced(page.container).open).toBe(true);
  },
);
