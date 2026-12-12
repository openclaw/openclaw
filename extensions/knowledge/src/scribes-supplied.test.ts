/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import { parseScribeRecipe } from "./scribe-contributions.js";
import {
  checkRunMessage,
  defaultOptions,
  ongoingSetup,
  runPrompt,
  scribeDeclarationKey,
} from "./scribes-catalog.js";
import { buttonNamed, fixture, flush } from "./scribes-view.test-support.js";

afterEach(() => document.body.replaceChildren());

const WORK = 'Follow "Daily notes" in the daily-notes skill.';
const scribe = (work = WORK, extra: Record<string, unknown> = {}) => ({
  id: "daily",
  title: "Daily notes",
  skill: "daily-notes",
  blurb: "Brings your daily notes into Knowledge.",
  work,
  counts: "notes read and claims written",
  schedule: "0 * * * *",
  tools: ["exec"],
  settings: [
    {
      id: "since",
      label: "Starting from",
      line: "Notes",
      choices: [
        { value: "30d", label: "The last 30 days", words: "from the last 30 days" },
        { value: "all", label: "Every note", words: "every note" },
      ],
    },
  ],
  ...extra,
});
const recipes = (plugin: string, ...scribes: Record<string, unknown>[]) =>
  scribes.map(({ id, ...spec }) => ({
    pluginId: plugin === "Notes B" ? "notes-b" : "notes-a",
    pluginName: plugin,
    kind: "knowledge.scribe",
    version: 1,
    id,
    spec,
  }));
const parse = (plugin: string, entry: Record<string, unknown>) =>
  parseScribeRecipe(recipes(plugin, entry)[0]);
const rows = (view: HTMLElement, title: string) =>
  [...view.querySelectorAll(".scribe-row")].filter((node) => node.textContent?.includes(title));
const writes = (calls: [string, Record<string, unknown>?][]) =>
  calls.filter(([method]) => ["cron.add", "cron.update", "cron.remove"].includes(method));

it("sets up a supplied scribe as an automation keyed by its plugin, and nothing it can't read", async () => {
  const { render, page, calls } = fixture({
    supplied: recipes(
      "Notes A",
      scribe(),
      scribe(WORK, { id: "constructor", title: "Prototype" }),
      scribe(WORK, { id: "nulls", title: "No settings", settings: null }),
      scribe(WORK, { id: "everything", title: "Every tool", tools: ["*"] }),
      scribe(WORK, { id: "group", title: "Tool group", tools: ["group:fs"] }),
      scribe(WORK, { id: "late", title: "Late", schedule: "99 * * * *" }),
      scribe(WORK, { id: "padded", title: "Padded", schedule: "05 09 * * 1" }),
      scribe(WORK, {
        id: "same",
        title: "Same words",
        settings: [
          {
            id: "since",
            label: "Starting from",
            line: "Notes",
            choices: [
              { value: "recent", label: "Recent notes", words: "every note" },
              { value: "all", label: "All notes", words: "every note" },
            ],
          },
        ],
      }),
    ),
  });
  const view = await render();
  expect(view.querySelectorAll(".scribe-row")).toHaveLength(9);
  buttonNamed(rows(view, "Daily notes")[0]!, "Set up…").click();
  const dialog = page.querySelector("dialog")!;
  expect(dialog.textContent).toContain("Every hour, on the hour");
  expect(dialog.textContent).toContain("daily-notes skill · ships with Notes A");
  expect(dialog.textContent).toContain("Can useknowledge_status, skills_read, exec");
  expect(dialog.querySelector("details")!.open).toBe(true);
  const since = dialog.querySelector("select")!;
  since.value = "all";
  since.dispatchEvent(new Event("change"));
  buttonNamed(dialog, "Start").click();
  await flush();
  const add = calls.find(([method]) => method === "cron.add")![1]!;
  expect(add).toMatchObject({
    declarationKey: "knowledge:scribe:notes-a:daily",
    name: "Knowledge scribe · Daily notes",
    description: "Follows the daily-notes skill from Notes A.",
    schedule: { kind: "cron", expr: "0 * * * *" },
  });
  expect(add.payload).toMatchObject({
    toolsAllow: ["knowledge_status", "skills_read", "exec"],
    toolsAllowExact: true,
  });
  const message = (add.payload as { message: string }).message;
  expect(message).toContain("- Notes: every note.");
  expect(message).toContain(WORK);
});

it("keeps each plugin's automation its own through removal and offers newer instructions", async () => {
  const a = parse("Notes A", scribe());
  const job = {
    id: "job-a",
    name: "Knowledge scribe · Daily notes",
    description: "Follows the daily-notes skill from Notes A.",
    declarationKey: scribeDeclarationKey(a!.id),
    enabled: true,
    sessionKey: "s-a",
    sessionTarget: "current",
    schedule: { kind: "cron", expr: "0 * * * *" },
    payload: { kind: "agentTurn", message: runPrompt(ongoingSetup(a!, defaultOptions(a!))) },
    state: {},
  };
  const sessions = { "Scribe · Daily notes": { key: "s-a", displayName: "Scribe · Daily notes" } };
  const history = {
    "s-a": [
      { role: "user", timestamp: 2000, content: "Run" },
      { role: "assistant", timestamp: 4000, content: "Scribe status: on — 3 notes read." },
    ],
  };
  const pluginB = recipes("Notes B", scribe());
  const both = fixture({
    jobs: [job],
    sessions,
    history,
    supplied: [...recipes("Notes A", scribe()), ...pluginB],
  });
  const [ownA, freeB] = rows(await both.render(), "Daily notes");
  expect(ownA!.textContent).not.toContain("Set up…");
  expect(freeB!.textContent).toContain("Set up…");
  both.ui.s.scribe = "notes-b:daily";
  expect((await both.render()).textContent).not.toContain("3 notes read");

  const onlyB = fixture({ jobs: [job], sessions, history, supplied: pluginB });
  const [goneA, stillB] = rows(await onlyB.render(), "Daily notes");
  expect(goneA!.textContent).toContain("Its plugin isn’t available");
  expect(stillB!.textContent).toContain("Set up…");
  onlyB.ui.s.scribe = "notes-a:daily";
  const detail = (await onlyB.render()).textContent;
  expect(detail).toContain("Every hour, on the hour");
  expect(detail).toContain("daily-notes skill · ships with Notes A");

  const newer = fixture({
    jobs: [job],
    sessions,
    history,
    supplied: recipes("Notes A", scribe("Read every note.")),
  });
  newer.ui.s.scribe = "notes-a:daily";
  expect((await newer.render()).textContent).toContain("New run instructions available");

  const older = fixture({
    jobs: [
      {
        ...job,
        payload: {
          kind: "agentTurn",
          message: job.payload.message.replace(
            '; a never-written store reports "unprovisioned" and is created by your first Knowledge call.',
            ", or the store is unprovisioned (a vault that was never written reports writes off until its first write).",
          ),
        },
      },
    ],
    sessions,
    history,
    supplied: recipes("Notes A", scribe()),
  });
  older.ui.s.scribe = "notes-a:daily";
  expect((await older.render()).textContent).toContain("New run instructions available");

  const late = fixture({ jobs: [job], sessions, history, supplied: pluginB });
  late.ui.s.scribe = "notes-a:missing";
  late.ui.live = () => false;
  await late.render();
  expect(late.ui.s.scribe).toBe("notes-a:missing");
  expect([both, onlyB, newer, older, late].flatMap((world) => writes(world.calls))).toEqual([]);
});

it("keeps a saved choice whose words begin with another choice's when the instructions change", () => {
  const settings = [
    {
      id: "notes",
      label: "Notes",
      line: "Notes",
      choices: [
        { value: "plain", label: "Every note", words: "every note" },
        { value: "archived", label: "With archived", words: "every note. Include archived notes" },
      ],
    },
  ];
  const saved = parse("Notes A", scribe(WORK, { settings }));
  const next = parse("Notes A", scribe("Read every note.", { settings }));
  const message = runPrompt(
    ongoingSetup(saved!, { choices: { notes: "archived" }, schedule: "0 * * * *" }),
  );
  const check = checkRunMessage(next!, message, { kind: "cron", expr: "0 * * * *" });
  expect(check.state === "differs" && check.current).toContain("Include archived notes");
});

it("keeps each saved choice when two settings share a line and the instructions change", () => {
  const setting = (id: string, choices: [string, string][]) => ({
    id,
    label: id,
    line: "Notes",
    choices: choices.map(([value, words]) => ({ value, label: value, words })),
  });
  const settings = [
    setting("dates", [
      ["all", "all dates"],
      ["recent", "recent dates"],
    ]),
    setting("who", [
      ["everyone", "all dates"],
      ["mine", "only my notes"],
    ]),
  ];
  const saved = parse("Notes A", scribe(WORK, { settings }));
  const next = parse("Notes A", scribe("Read every note.", { settings }));
  const options = { choices: { dates: "all", who: "mine" }, schedule: "0 * * * *" };
  const check = checkRunMessage(next!, runPrompt(ongoingSetup(saved!, options)), {
    kind: "cron",
    expr: "0 * * * *",
  });
  expect(check.state === "differs" && check.current).toBe(runPrompt(ongoingSetup(next!, options)));
});

const savedJob = (
  saved: NonNullable<ReturnType<typeof parse>>,
  toolsAllow: string[],
  toolsAllowExact = true,
) => ({
  id: "job-a",
  name: "Knowledge scribe · Daily notes",
  declarationKey: scribeDeclarationKey(saved.id),
  enabled: true,
  sessionKey: "s-a",
  sessionTarget: "current",
  schedule: { kind: "cron", expr: "0 * * * *" },
  payload: {
    kind: "agentTurn",
    message: runPrompt(ongoingSetup(saved, defaultOptions(saved))),
    toolsAllow,
    ...(toolsAllowExact && { toolsAllowExact }),
  },
  state: {},
});

it.each([false, true])(
  "repairs a supplied scribe with its saved tools (exact: %s)",
  async (exact) => {
    const saved = parse("Notes A", scribe())!;
    const prior = savedJob(saved, ["read"], exact);
    const job = {
      ...prior,
      payload: { ...prior.payload, ...(exact && { toolsAllowIsDefault: true }) },
    };
    const world = fixture({
      jobs: [{ ...job, scheduledToolPolicy: { mode: "account" } }],
      supplied: recipes("Notes A", scribe()),
    });
    world.ui.s.scribe = "notes-a:daily";
    buttonNamed(await world.render(), "Repair…").click();
    buttonNamed(world.page.querySelector("dialog")!, "Repair").click();
    await vi.waitFor(() =>
      expect(writes(world.calls).some(([method]) => method === "cron.add")).toBe(true),
    );
    const created = writes(world.calls).find(([method]) => method === "cron.add")![1]!;
    expect(created.payload).toEqual({
      kind: "agentTurn",
      message: job.payload.message,
      toolsAllow: ["read"],
      ...(exact && { toolsAllowExact: true }),
    });
  },
);

it("keeps a saved grant current when the recipe lists the same tools in another order", async () => {
  const saved = parse("Notes A", scribe())!;
  const world = fixture({
    jobs: [savedJob(saved, saved.supplied!.tools.toReversed())],
    supplied: recipes("Notes A", scribe()),
  });
  world.ui.s.scribe = "notes-a:daily";
  expect((await world.render()).textContent).not.toContain("Replace with new");
});

it("asks to restore a saved grant that is no longer exact", async () => {
  const saved = parse("Notes A", scribe())!;
  const tools = [...saved.supplied!.tools];
  const sessions = { "Scribe · Daily notes": { key: "s-a", displayName: "Scribe · Daily notes" } };
  const world = fixture({
    jobs: [savedJob(saved, tools, false)],
    sessions,
    supplied: recipes("Notes A", scribe()),
  });
  world.ui.s.scribe = "notes-a:daily";
  buttonNamed(await world.render(), "Replace with new…").click();
  const confirm = [...world.page.querySelectorAll("dialog")].at(-1)!;
  expect(confirm.textContent).toContain(`Later runs can use only ${tools.join(", ")}.`);
  buttonNamed(confirm, "Replace with new").click();
  await flush();
  const update = writes(world.calls).find(([method]) => method === "cron.update")![1]!;
  expect((update.patch as { payload: unknown }).payload).toMatchObject({
    toolsAllow: tools,
    toolsAllowExact: true,
  });
});

it.each([
  ["only its tools", WORK],
  ["its tools and instructions", "Read every note."],
])("asks before a recipe that changes %s replaces the saved grant", async (_change, work) => {
  const saved = parse("Notes A", scribe())!;
  const job = savedJob(saved, [...saved.supplied!.tools]);
  const sessions = { "Scribe · Daily notes": { key: "s-a", displayName: "Scribe · Daily notes" } };
  const next = scribe(work, { tools: ["exec", "web_fetch"] });
  const world = fixture({ jobs: [job], sessions, supplied: recipes("Notes A", next) });
  world.ui.s.scribe = "notes-a:daily";
  const view = await world.render();
  if (work === WORK) {
    expect(view.textContent).not.toContain("edited by hand");
  }
  buttonNamed(view, "Replace with new…").click();
  const confirm = [...world.page.querySelectorAll("dialog")].at(-1)!;
  expect(confirm.textContent).toContain("web_fetch");
  expect(confirm.querySelector("pre") === null).toBe(work === WORK);
  buttonNamed(confirm, "Replace with new").click();
  await flush();
  const update = writes(world.calls).find(([method]) => method === "cron.update")![1]!;
  expect((update.patch as { payload: unknown }).payload).toMatchObject({
    toolsAllow: parse("Notes A", next)!.supplied!.tools,
    toolsAllowExact: true,
  });
});

it("separates a supplied conversation from the built-in Memory scribe", async () => {
  const w = fixture({ supplied: recipes("Notes A", scribe(WORK, { title: "Learn from Memory" })) });
  w.ui.s.scribe = "notes-a:daily";
  buttonNamed(await w.render(), "Set up…").click();
  buttonNamed(w.page.querySelector("dialog")!, "Start").click();
  await flush();
  expect(w.create).toHaveBeenCalledWith(
    expect.objectContaining({ displayName: expect.stringContaining("notes-a") }),
  );
});

it("keeps the approved skill on the detail and when rescheduling a pending replacement", async () => {
  const saved = parse("Notes A", scribe())!;
  const job = {
    ...savedJob(saved, [...saved.supplied!.tools]),
    description: "Follows the daily-notes skill from Notes A.",
  };
  const w = fixture({
    jobs: [job],
    sessions: { "Scribe · Daily notes": { key: "s-a", displayName: "Scribe · Daily notes" } },
    supplied: recipes("Notes A", scribe("Follow weekly-notes.", { skill: "weekly-notes" })),
  });
  w.ui.s.scribe = saved.id;
  const detail = await w.render();
  expect.soft(detail.textContent).toContain("daily-notes skill · ships with Notes A");
  detail.querySelector<HTMLButtonElement>('[aria-label="Change schedule"]')!.click();
  const dialog = w.page.querySelector("dialog")!;
  dialog.querySelector<HTMLInputElement>("#scribe-schedule-custom")!.click();
  buttonNamed(dialog, "Save schedule").click();
  await flush();
  const patch = w.calls.find(([method]) => method === "cron.update")?.[1]?.patch;
  expect(patch).toMatchObject({
    schedule: { expr: "0 9 * * *" },
    payload: { message: job.payload.message },
  });
  expect(patch).toMatchObject({ description: job.description });
});
