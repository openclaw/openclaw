/* @vitest-environment jsdom */

import { afterEach, expect, it } from "vitest";
import { parseScribesAnswer } from "./scribe-contributions.js";
import { runPrompt, scribeSetup, setSuppliedScribes } from "./scribes-catalog.js";
import { buttonNamed, fixture, flush } from "./scribes-view.test-support.js";

afterEach(() => document.body.replaceChildren());

const gbrain = (work: string, earlier: unknown[] = []) => ({
  id: "gbrain",
  title: "Learn from GBrain",
  skill: "knowledge-gbrain-ingest",
  blurb: "Brings the pages of your GBrain brains into Knowledge.",
  purpose: "This scribe reads the owner's GBrain pages and saves what they say to Knowledge.",
  work,
  counts: "pages read, imported and left pending",
  modes: ["ongoing", "once"],
  schedule: "0 * * * *",
  settings: [
    {
      id: "since",
      label: "Starting from",
      line: "GBrain pages",
      choices: [
        { value: "30d", label: "The last 30 days", words: "changed in the last 30 days" },
        { value: "all", label: "Every page", words: "every page, whenever it last changed" },
      ],
    },
  ],
  scheduledLines: ["Each run: read 15 pages with the model."],
  earlier,
});
const answer = (...scribes: unknown[]) => ({
  version: 1,
  plugin: { id: "gbrain-scribe", name: "Learn from GBrain" },
  scribes,
});
const WORK = 'Follow "Learn from GBrain" in the knowledge-gbrain-ingest skill.';

it("lists, starts and schedules a scribe another plugin supplies, and nothing it can't read", async () => {
  const { render, page, calls } = fixture({
    supplied: answer(
      gbrain(WORK),
      { ...gbrain(WORK), id: "slack" },
      { ...gbrain(WORK), id: "broken", schedule: undefined },
      { ...gbrain(WORK), id: "late", schedule: "99 * * * *" },
      { ...gbrain(WORK), id: "nulls", scheduledLines: null },
    ),
  });
  const view = await render();
  const row = [...view.querySelectorAll(".scribe-row")].find((node) =>
    node.textContent?.includes("Learn from GBrain"),
  )!;
  expect(row.textContent).toContain("Brings the pages of your GBrain brains into Knowledge.");
  expect(view.querySelectorAll(".scribe-row")).toHaveLength(7);
  buttonNamed(row, "Set up…").click();
  const dialog = page.querySelector("dialog")!;
  const since = dialog.querySelector("select")!;
  since.value = "all";
  since.dispatchEvent(new Event("change"));
  buttonNamed(dialog, "Start").click();
  await flush();
  const add = calls.find(([method]) => method === "cron.add")![1]!;
  expect(add).toMatchObject({
    declarationKey: "knowledge:scribe:gbrain",
    name: "Knowledge scribe · Learn from GBrain",
    description: "Follows the knowledge-gbrain-ingest skill from Learn from GBrain.",
    schedule: { kind: "cron", expr: "0 * * * *" },
  });
  const message = (add.payload as { message: string }).message;
  expect(message).toContain("- GBrain pages: every page, whenever it last changed.");
  expect(message).toContain("- Each run: read 15 pages with the model.");
  expect(message).toContain(WORK);
  expect(message).toContain("Scribe status: on");
  expect(calls.some(([method]) => method === "cron.run")).toBe(true);
});

it("keeps a supplied scribe's automation while its plugin is gone and upgrades it when it is back", async () => {
  const OLD = 'Follow "Learn from GBrain" in the gbrain skill.';
  setSuppliedScribes(parseScribesAnswer(answer(gbrain(OLD))));
  const saved = runPrompt(scribeSetup("gbrain", "ongoing", { choices: { since: "30d" } }));
  const job = {
    id: "job-gbrain",
    name: "Knowledge scribe · Learn from GBrain",
    description: "Follows the knowledge-gbrain-ingest skill from Learn from GBrain.",
    declarationKey: "knowledge:scribe:gbrain",
    enabled: true,
    sessionKey: "s-gbrain",
    sessionTarget: "current",
    schedule: { kind: "cron", expr: "0 * * * *" },
    payload: { kind: "agentTurn", message: saved },
    state: {},
  };
  const sessions = {
    "Scribe · Learn from GBrain": { key: "s-gbrain", displayName: "Scribe · Learn from GBrain" },
  };
  const gone = fixture({ jobs: [job], sessions });
  const view = await gone.render();
  const row = [...view.querySelectorAll(".scribe-row")].find((node) =>
    node.textContent?.includes("Learn from GBrain"),
  )!;
  expect(row.textContent).toContain("Its plugin is off or removed");
  expect(
    gone.calls.filter(
      ([method]) => method.startsWith("cron.") && method !== "cron.list" && method !== "cron.runs",
    ),
  ).toEqual([]);
  gone.ui.s.scribe = "gbrain";
  const detail = (await gone.render()).textContent;
  expect(detail).toContain("Every hour, on the hour");
  expect(detail).toContain("knowledge-gbrain-ingest skill · ships with Learn from GBrain");

  const back = fixture({
    jobs: [job],
    sessions,
    supplied: answer(gbrain(WORK, [{ work: OLD }])),
  });
  await back.render();
  const update = back.calls.find(([method]) => method === "cron.update")![1]!;
  const message = (update.patch as { payload: { message: string } }).payload.message;
  expect(message).toContain(WORK);
  expect(message).toContain("- GBrain pages: changed in the last 30 days.");
  expect(message).not.toContain(OLD);
});
