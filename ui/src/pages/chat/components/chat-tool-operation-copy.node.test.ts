// @vitest-environment node
import { expect, it, onTestFinished } from "vitest";
import { captureI18nStateForTesting } from "../../../i18n/lib/translate.test-support.ts";
import { i18n } from "../../../i18n/lib/translate.ts";
import { de } from "../../../i18n/locales/de.ts";
import { catalogToolOperation } from "./chat-tool-operation-copy.ts";

const search = { id: "search", name: "web_search" };

it("labels the project move handoff, not the end of the tool call", () => {
  const move = {
    id: "move",
    name: "session_project",
    args: { action: "move", projectId: "garden" },
  };
  for (const [status, label] of [
    ["started", "Requested project move"],
    ["deferred", "Move chat to project"],
    ["moved", "Moved chat to project"],
  ]) {
    for (const receipt of [{ details: { status } }, { outputText: JSON.stringify({ status }) }]) {
      expect(catalogToolOperation({ ...move, ...receipt }, "succeeded")?.label).toBe(label);
    }
  }
});

it.each([{ download: { path: "/tmp/report.pdf" } }, { browserDownload: true }])(
  "keeps the browser download label live and after history projection (%j)",
  (details) => {
    expect(
      catalogToolOperation(
        {
          id: "browser",
          name: "browser",
          args: { action: "navigate" },
          details,
        },
        "succeeded",
      )?.label,
    ).toBe("Downloaded browser file");
  },
);

it("keeps the recorded search terms and the blocked outcome in a batched search", () => {
  const card = { ...search, args: { query: "parks ...", queries: ["parks", "walking trails"] } };
  const operation = catalogToolOperation(card, "blocked");
  expect(operation?.label).toContain("walking trails");
  expect(operation?.showOutcome).toBe(true);
});

it("uses the same Crabbox result wording after structured details are omitted", () => {
  const card = { id: "crabbox", name: "crabbox", args: { action: "create" } };
  for (const result of [
    { details: { reused: true } },
    { outputText: "Reusing Crabbox box-1.\nState: ready" },
  ]) {
    expect(catalogToolOperation({ ...card, ...result }, "succeeded")?.label).toBe("Reused Crabbox");
  }
});

it("describes the recorded automation without guessing when arguments are missing", () => {
  const card = { id: "automation", name: "automations" };
  expect(catalogToolOperation(card, "succeeded")?.label).toBe("Automation action completed");
  expect(catalogToolOperation({ ...card, args: { action: "list" } }, "succeeded")?.label).toBe(
    "Listed automations",
  );
  expect(catalogToolOperation({ ...card, args: '{"action":"add"}' }, "running")?.label).toBe(
    "Creating automation",
  );
});

it.each([{ count: 5 }, { query: " \n ", count: 5 }, { query: 7, count: 5 }])(
  "keeps the phase label when there is no search text: %j",
  (args) => {
    expect(catalogToolOperation({ ...search, args }, "succeeded")?.label).toBe("Searched the web");
  },
);

it("recognizes a single-token device name only when the description confirms it", () => {
  const args = { action: "describe", node: "Studio" };
  const details = { nodeId: "a".repeat(64), displayName: "Studio" };
  const direct = { id: "device", name: "nodes", args, details };
  const dispatched = {
    id: "device",
    name: "tool_call",
    args: { id: "nodes", args },
    details: { tool: { name: "nodes" }, result: { details } },
  };
  for (const card of [direct, dispatched]) {
    expect(catalogToolOperation(card, "succeeded")?.label).toBe("Described node · Studio");
  }
  for (const input of [
    { node: "Studio" },
    { nodeId: "Lab Mac" },
    { node: "192.0.2.4" },
    { node: "abc123" },
    { node: "https://demo:example@host.invalid/report" },
  ]) {
    expect(
      catalogToolOperation(
        { ...direct, details: undefined, args: { action: "describe", ...input } },
        "running",
      )?.label,
    ).toBe("Describing node");
  }
});

it("lets the active locale place and quote running and blocked web search queries", async () => {
  const restore = captureI18nStateForTesting();
  onTestFinished(async () => {
    i18n.registerTranslation("de", de);
    await restore();
  });
  i18n.registerTranslation("de", {
    chat: {
      toolCards: {
        operationLabels: {
          web_search: {
            default: {
              actionWithQuery: "„{query}“ im Web suchen",
              running: "Websuche läuft",
              runningWithQuery: "Nach „{query}“ wird im Web gesucht",
            },
          },
        },
      },
    },
  });
  await i18n.setLocale("de");
  const card = { ...search, args: { query: "API docs", count: 5 } };
  expect(catalogToolOperation(card, "running")?.label).toBe("Nach „API docs“ wird im Web gesucht");
  expect(catalogToolOperation(card, "blocked")?.label).toBe("„API docs“ im Web suchen");
});

it.each([false, true])("uses the dismissal receipt for completed task copy (%s)", (dismissed) => {
  const card = { id: "dismiss", name: "dismiss_task", args: { task_id: "task_example" } };
  const details = { task_id: "task_example", dismissed, futureField: "accepted" };
  for (const receipt of [
    { details },
    { details: { result: { details } } },
    { outputText: JSON.stringify(details) },
  ]) {
    expect(catalogToolOperation({ ...card, ...receipt }, "succeeded")?.label).toBe(
      dismissed ? "Dismissed task" : "Dismiss task",
    );
    expect(catalogToolOperation({ ...card, ...receipt }, "running")?.label).toBe("Dismissing task");
    expect(catalogToolOperation({ ...card, ...receipt }, "failed")?.label).toBe("Dismiss task");
  }
  expect(
    catalogToolOperation(
      { ...card, details: { ...details, dismissed: true }, outputText: '{"dismissed":false}' },
      "succeeded",
    )?.label,
  ).toBe("Dismissed task");
});

it("keeps the action label when a completed dismissal has no receipt", () => {
  const card = { id: "dismiss", name: "dismiss_task" };
  expect(catalogToolOperation(card, "succeeded")?.label).toBe("Dismiss task");
});
