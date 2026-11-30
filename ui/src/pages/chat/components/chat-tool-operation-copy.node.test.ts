// @vitest-environment node
import { expect, it, onTestFinished } from "vitest";
import { captureI18nStateForTesting } from "../../../i18n/lib/translate.test-support.ts";
import { i18n } from "../../../i18n/lib/translate.ts";
import { de } from "../../../i18n/locales/de.ts";
import { catalogToolOperation } from "./chat-tool-operation-copy.ts";

const search = { id: "search", name: "web_search" };

it.each([
  ["create", { reused: true }, "Reused Crabbox"],
  ["stop", { stopped: true }, "No Crabbox to stop"],
  ["create", undefined, "Create Crabbox"],
  ["stop", undefined, "Stop Crabbox"],
] as const)("reports the recorded Crabbox %s outcome (%j)", (action, details, expected) => {
  expect(
    catalogToolOperation({ id: "crabbox", name: "crabbox", args: { action }, details }, "succeeded")
      ?.label,
  ).toBe(expected);
});

it.each([
  ["create", "Created Crabbox box-1.\nState: running", "Created Crabbox"],
  ["create", "Reusing Crabbox box-1.\nState: running", "Reused Crabbox"],
  ["stop", "Crabbox box-1 is detached from this conversation.\nState: stopping", "Stopped Crabbox"],
  ["stop", "No Crabbox is attached to this conversation. Nothing to stop.", "No Crabbox to stop"],
] as const)(
  "keeps the Crabbox %s outcome from the recorded result after reload",
  (action, outputText, expected) => {
    const card = { id: "crabbox", name: "crabbox", args: { action }, outputText };
    expect(catalogToolOperation(card, "succeeded")?.label).toBe(expected);
  },
);

it("does not label a model override as a status check", () => {
  const card = { id: "status", name: "session_status", args: { model: "example/model" } };
  expect(catalogToolOperation(card, "running")).toBeUndefined();
});

it("reports a download when browser navigation leaves the page unchanged", () => {
  const card = {
    id: "browser",
    name: "browser",
    args: { action: "navigate" },
    details: { download: { url: "https://example.com/report.pdf" } },
  };
  expect(catalogToolOperation(card, "succeeded")?.label).toBe("Downloaded browser file");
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
