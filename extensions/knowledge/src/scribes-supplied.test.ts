/* @vitest-environment jsdom */

import { afterEach, expect, it } from "vitest";
import { parseScribesAnswer } from "./scribe-contributions.js";
import { DRAFTED_TOOLS } from "./scribe-suggestions.js";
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
const answer = (plugin: string, ...scribes: unknown[]) => ({
  version: 1,
  plugin: { name: plugin },
  scribes,
});
const rows = (view: HTMLElement, title: string) =>
  [...view.querySelectorAll(".scribe-row")].filter((node) => node.textContent?.includes(title));
const writes = (calls: [string, Record<string, unknown>?][]) =>
  calls.filter(([method]) => ["cron.add", "cron.update", "cron.remove"].includes(method));

it("sets up a supplied scribe as an automation keyed by its plugin, and nothing it can't read", async () => {
  const { render, page, calls } = fixture({
    supplied: {
      "notes-a.knowledgeScribes.v1": answer(
        "Notes A",
        scribe(),
        scribe(WORK, { id: "constructor", title: "Prototype" }),
        scribe(WORK, { id: "nulls", title: "No settings", settings: null }),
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
    },
  });
  const view = await render();
  expect(view.querySelectorAll(".scribe-row")).toHaveLength(9);
  buttonNamed(rows(view, "Daily notes")[0]!, "Set up…").click();
  const dialog = page.querySelector("dialog")!;
  expect(dialog.textContent).toContain("Every hour, on the hour");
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
  const message = (add.payload as { message: string }).message;
  expect(message).toContain("- Notes: every note.");
  expect(message).toContain(WORK);
});

it("keeps each plugin's automation its own through removal and offers newer instructions", async () => {
  const [a] = parseScribesAnswer(answer("Notes A", scribe()), "notes-a");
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
  const pluginB = { "notes-b.knowledgeScribes.v1": answer("Notes B", scribe()) };
  const both = fixture({
    jobs: [job],
    sessions,
    history,
    supplied: { "notes-a.knowledgeScribes.v1": answer("Notes A", scribe()), ...pluginB },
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
    supplied: { "notes-a.knowledgeScribes.v1": answer("Notes A", scribe("Read every note.")) },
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
    supplied: { "notes-a.knowledgeScribes.v1": answer("Notes A", scribe()) },
  });
  older.ui.s.scribe = "notes-a:daily";
  expect((await older.render()).textContent).toContain("New run instructions available");

  const taken = fixture({
    jobs: [job],
    sessions,
    history,
    supplied: { "notes-a.knowledgeScribes.v1": answer("Notes C", scribe()) },
    owners: { "notes-a.knowledgeScribes.v1": "notes-c" },
  });
  const [heldA, freeC] = rows(await taken.render(), "Daily notes");
  expect(heldA!.textContent).toContain("Its plugin isn’t available");
  expect(freeC!.textContent).toContain("Set up…");

  const reloaded = fixture({
    jobs: [job],
    sessions,
    history,
    supplied: { "notes-a.knowledgeScribes.v1": answer("Notes C", scribe("Read every note.")) },
    reowned: { "notes-a.knowledgeScribes.v1": "notes-c" },
  });
  reloaded.ui.s.scribe = "notes-a:daily";
  const reloadedDetail = (await reloaded.render()).textContent;
  expect(reloadedDetail).toContain("isn’t available right now");
  expect(reloadedDetail).not.toContain("New run instructions available");

  const late = fixture({ jobs: [job], sessions, history, supplied: pluginB });
  late.ui.s.scribe = "notes-a:missing";
  late.ui.live = () => false;
  await late.render();
  expect(late.ui.s.scribe).toBe("notes-a:missing");
  expect(
    [both, onlyB, newer, older, taken, reloaded, late].flatMap((world) => writes(world.calls)),
  ).toEqual([]);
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
  const [saved] = parseScribesAnswer(answer("Notes A", scribe(WORK, { settings })), "notes-a");
  const [next] = parseScribesAnswer(
    answer("Notes A", scribe("Read every note.", { settings })),
    "notes-a",
  );
  const message = runPrompt(
    ongoingSetup(saved!, { choices: { notes: "archived" }, schedule: "0 * * * *" }),
  );
  const check = checkRunMessage(next!, message, { kind: "cron", expr: "0 * * * *" });
  expect(check.state === "differs" && check.current).toContain("Include archived notes");
});

const FILE_OR_ANY = new Set(["*", "read", "exec", "write", "knowledge_attach_file"]);
const usable = { eligible: true, disabled: false, blockedByAllowlist: false };
const clawhub = { status: "linked", valid: true };

it("suggests installed sources this agent can read; Set up asks whether each is worth learning from", async () => {
  const { render, page, calls, ui } = fixture({
    supplied: { "notes-a.knowledgeScribes.v1": answer("Notes A", scribe()) },
    plugins: [
      { id: "notes-a", name: "Notes A", enabled: true, origin: "global" },
      { id: "field.notes", name: "Field Notes", enabled: true, origin: "global" },
      { id: "field-notes", name: "Field notes", enabled: true, origin: "global" },
      { id: "brain", name: "Brain", enabled: true, origin: "global" },
      { id: "hidden", name: "Hidden", enabled: true, origin: "global" },
      { id: "crm", name: "CRM", enabled: true, origin: "global" },
    ],
    components: {
      "field.notes": { skills: ["dot-notes"] },
      "field-notes": { skills: ["dash-notes"] },
      brain: { skills: [], mcpServers: ["brain"] },
      hidden: { skills: ["hidden-notes"] },
      crm: { mcpServers: ["crm"] },
    },
    effective: [
      {
        id: "crm__search",
        source: "mcp",
        mcpServer: "crm",
        mcpReadOnly: true,
        description: "Find deals.",
      },
      { id: "crm__delete", source: "mcp", mcpServer: "crm", description: "Delete a deal." },
      { id: "brain__write", source: "mcp", mcpServer: "brain", description: "Write a note." },
    ],
    assess: ({ source, skills, tools }) =>
      source === "recipes"
        ? { worth: false, reason: "It only sets a cooking style." }
        : {
            worth: true,
            reason: `Holds ${source}.`,
            recipe: `Read ${skills[0]?.content ?? tools.map((tool) => tool.description).join(" ")}.`,
          },
    skills: [
      { name: "dot-notes", source: "openclaw-extra", ...usable },
      { name: "dash-notes", source: "openclaw-extra", ...usable },
      { name: "hidden-notes", source: "openclaw-extra", ...usable, blockedByAgentFilter: true },
      { name: "recipes", source: "openclaw-workspace", ...usable, clawhub },
      { name: "drafts", source: "openclaw-managed", ...usable },
      { name: "forged", source: "openclaw-workspace", ...usable, clawhub: { valid: false } },
      {
        name: "blocked",
        source: "openclaw-managed",
        ...usable,
        clawhub,
        blockedByAgentFilter: true,
      },
    ].map((skill) => Object.assign(skill, { filePath: `/skills/${skill.name}/SKILL.md` })),
  });
  const view = await render();
  expect(view.textContent).toContain("Suggested for what you installed · 5");
  for (const title of ["Notes A", "Brain", "Hidden", "drafts", "forged", "blocked"]) {
    expect(rows(view, `Learn from ${title}`)).toHaveLength(0);
  }
  for (const [started, [title, read]] of [
    ["Field Notes", "Notes kept in /skills/dot-notes/SKILL.md"],
    ["Field notes", "Notes kept in /skills/dash-notes/SKILL.md"],
    ["CRM", "Find deals."],
  ].entries()) {
    ui.s.scribe = "";
    buttonNamed(rows(await render(), `Learn from ${title}`)[0]!, "Set up…").click();
    await flush();
    const dialog = [...page.querySelectorAll("dialog")].at(-1)!;
    expect(dialog.textContent).toContain(`Holds ${title}.`);
    expect(dialog.querySelector("textarea")!.value).toContain(`Read ${read}.`);
    expect(writes(calls).filter(([method]) => method === "cron.add")).toHaveLength(started);
    buttonNamed(dialog, "Start").click();
    await flush();
  }
  ui.s.scribe = "";
  const dialogs = page.querySelectorAll("dialog").length;
  const recipes = rows(await render(), "Learn from recipes")[0]!;
  buttonNamed(recipes, "Set up…").click();
  await flush();
  expect(recipes.textContent).toContain(
    "Nothing to learn from recipes. It only sets a cooking style.",
  );
  expect(page.querySelectorAll("dialog")).toHaveLength(dialogs);
  const adds = calls.filter(([method]) => method === "cron.add").map(([, add]) => add!);
  expect(adds.map((add) => add.declarationKey)).toEqual([
    "knowledge:scribe:knowledge:p-field-dnotes",
    "knowledge:scribe:knowledge:p-field--notes",
    "knowledge:scribe:knowledge:p-crm",
  ]);
  for (const add of adds) {
    const { toolsAllow } = add.payload as { toolsAllow: string[] };
    expect(toolsAllow).toContain("skills_read");
    expect(toolsAllow.filter((tool) => FILE_OR_ANY.has(tool))).toEqual([]);
  }
  expect(
    adds.map(({ payload }) =>
      (payload as { toolsAllow: string[] }).toolsAllow.filter((tool) => tool.includes("__")),
    ),
  ).toEqual([[], [], ["crm__search"]]);
});

it("pauses a drafted scribe whose source is gone, keeping its history", async () => {
  const job = {
    id: "job-d",
    name: "Knowledge scribe · Learn from Field Notes",
    description: "Follows the knowledge-source-ingest skill from Knowledge.",
    declarationKey: "knowledge:scribe:knowledge:p-field-dnotes",
    enabled: true,
    sessionKey: "s-d",
    sessionTarget: "current",
    schedule: { kind: "cron", expr: "0 7 * * *" },
    payload: { kind: "agentTurn", message: "x", toolsAllow: DRAFTED_TOOLS },
    state: {},
  };
  const gone = fixture({ jobs: [job] });
  gone.ui.s.scribe = "knowledge:p-field-dnotes";
  const detail = await gone.render();
  expect(writes(gone.calls)).toEqual([["cron.update", { id: "job-d", patch: { enabled: false } }]]);
  expect(detail.textContent).toContain("so Knowledge paused it");
  expect(buttonNamed(detail, "Run now")).toBeUndefined();
});

it("keeps a connection's drafted scribe running while its tools are not listed yet", async () => {
  const job = {
    id: "job-c",
    name: "Knowledge scribe · Learn from CRM",
    description: "Follows the knowledge-source-ingest skill from Knowledge.",
    declarationKey: "knowledge:scribe:knowledge:p-crm",
    enabled: true,
    sessionKey: "s-c",
    sessionTarget: "current",
    schedule: { kind: "cron", expr: "0 7 * * *" },
    payload: { kind: "agentTurn", message: "x", toolsAllow: [...DRAFTED_TOOLS, "crm__search"] },
    state: {},
  };
  const cold = fixture({
    jobs: [job],
    plugins: [{ id: "crm", name: "CRM", enabled: true, origin: "global" }],
    components: { crm: { mcpServers: ["crm"] } },
  });
  cold.ui.s.scribe = "knowledge:p-crm";
  const detail = await cold.render();
  expect(writes(cold.calls)).toEqual([]);
  expect(detail.textContent).not.toContain("so Knowledge paused it");
});
