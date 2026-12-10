/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import { updateScribe } from "./scribes-actions.js";
import {
  checkRunMessage,
  defaultOptions,
  GBRAIN_IDLE_CHECK,
  GBRAIN_SCHEDULE,
  rescheduledRunMessage,
  runPrompt,
  scribeById,
  scribeSetup,
} from "./scribes-catalog.js";
import type { ScribeJob } from "./scribes-state.js";
import { buttonNamed, fixture, reviewJob } from "./scribes-view.test-support.js";

afterEach(() => document.body.replaceChildren());

const mcpTool = (mcpServer: string, mcpToolName: string) => ({
  source: "mcp",
  mcpServer,
  mcpToolName,
});

it("starts a one-time GBrain import for only the selected brain", async () => {
  const { render, page, calls, load } = fixture({
    canAdmin: false,
    effectiveTools: {
      groups: [
        {
          tools: [
            mcpTool("personal-brain", "list_pages"),
            mcpTool("personal-brain", "get_page"),
            mcpTool("work-brain", "list_pages"),
            mcpTool("work-brain", "get_page"),
            mcpTool("not-a-brain", "list_pages"),
          ],
        },
      ],
    },
  });
  const view = await render();
  const row = [...view.querySelectorAll(".scribe-row")].find((node) =>
    node.textContent?.includes("Learn from GBrain"),
  );
  expect(row).toBeDefined();
  buttonNamed(row!, "Set up…").click();
  const dialog = page.querySelector("dialog")!;
  const start = buttonNamed(dialog, "Start");
  expect(start.disabled).toBe(true);
  const brain = (name: string) =>
    dialog.querySelector<HTMLInputElement>(`input[type="checkbox"][value="${name}"]`);
  await vi.waitFor(() => expect(brain("personal-brain")).not.toBeNull());
  expect(brain("not-a-brain")).toBeNull();
  expect(brain("work-brain")?.checked).toBe(false);
  brain("personal-brain")!.click();
  expect(start.disabled).toBe(false);
  const prompt = dialog.querySelector("textarea")!;
  expect(prompt.readOnly).toBe(true);
  expect(prompt.value).toContain('- GBrain brains: ["personal-brain"].');
  // A display-only value is not the source of authority for the submitted list.
  prompt.value = prompt.value.replace("personal-brain", "work-brain");
  start.click();
  await vi.waitFor(() => expect(load).toHaveBeenCalled());
  expect(calls.filter(([method]) => ["chat.send", "cron.add"].includes(method))).toEqual([
    [
      "chat.send",
      expect.objectContaining({
        message: expect.stringContaining('- GBrain brains: ["personal-brain"].'),
      }),
    ],
  ]);
});

it("declares a paced recurring scribe for an explicitly selected pending server", async () => {
  const { render, page, calls, load } = fixture({
    effectiveTools: { notices: [{ id: "mcp-not-yet-connected", servers: ["gbrain-team"] }] },
  });
  const view = await render();
  const row = [...view.querySelectorAll(".scribe-row")].find((node) =>
    node.textContent?.includes("Learn from GBrain"),
  )!;
  buttonNamed(row, "Set up…").click();
  const dialog = page.querySelector("dialog")!;
  const brain = () => dialog.querySelector<HTMLInputElement>('input[value="gbrain-team"]');
  await vi.waitFor(() => expect(brain()).not.toBeNull());
  expect(brain()?.checked).toBe(false);
  expect(dialog.textContent).toContain("Tools not listed yet");
  brain()!.click();
  const message = dialog.querySelector("textarea")!.value;
  buttonNamed(dialog, "Start").click();
  await vi.waitFor(() => expect(load).toHaveBeenCalled());
  expect(calls.filter(([method]) => ["cron.add", "cron.run"].includes(method))).toEqual([
    [
      "cron.add",
      expect.objectContaining({
        declarationKey: "knowledge:scribe:gbrain",
        sessionTarget: "current",
        schedule: expect.objectContaining({ kind: "cron", expr: GBRAIN_SCHEDULE }),
        pacing: { max: "1h" },
        payload: expect.objectContaining({ message }),
      }),
    ],
    ["cron.run", { id: "job-new", mode: "force" }],
  ]);
  expect(message).toContain('- GBrain brains: ["gbrain-team"].');
  expect(message).toContain("When no page is left:");
});

it("keeps a standalone automation untouched until its owner saves a source selection", async () => {
  const own = "Scribe · Learn from GBrain";
  const schedule = { kind: "cron", expr: GBRAIN_SCHEDULE, tz: "UTC" };
  const { ui, render, page, calls, load } = fixture({
    effectiveTools: {
      groups: [{ tools: [mcpTool("archive", "list_pages"), mcpTool("archive", "get_page")] }],
    },
    sessions: { [own]: { key: "s-gbrain", displayName: own } },
    jobs: [
      {
        ...reviewJob,
        id: "job-gbrain",
        declarationKey: "knowledge:scribe:gbrain",
        sessionTarget: "current",
        sessionKey: "s-gbrain",
        schedule,
        payload: { kind: "agentTurn", message: "Original standalone run prompt" },
      },
    ],
  });
  ui.s.scribe = "gbrain";
  const view = await render();
  expect(calls.some(([method]) => method === "cron.update")).toBe(false);
  buttonNamed(view, "Choose sources…").click();
  const dialog = page.querySelector("dialog")!;
  const save = buttonNamed(dialog, "Save settings");
  expect(save.disabled).toBe(true);
  const brain = () => dialog.querySelector<HTMLInputElement>('input[value="archive"]');
  await vi.waitFor(() => expect(brain()).not.toBeNull());
  brain()!.click();
  save.click();
  await vi.waitFor(() => expect(load).toHaveBeenCalled());
  expect(calls.filter(([method]) => method === "cron.update")).toEqual([
    [
      "cron.update",
      expect.objectContaining({
        id: "job-gbrain",
        patch: expect.objectContaining({
          sessionKey: "s-gbrain",
          schedule,
          payload: {
            kind: "agentTurn",
            message: expect.stringContaining('- GBrain brains: ["archive"].'),
          },
        }),
      }),
    ],
  ]);
});

it("updates cadence instructions only for generated prompts and preserves the exact source list", () => {
  const options = { ...defaultOptions("gbrain"), brains: ["archive", "gbrain-team"] };
  const schedule = { kind: "cron", expr: GBRAIN_SCHEDULE };
  const message = runPrompt(scribeSetup("gbrain", "ongoing", options, "UTC"));
  expect(checkRunMessage("gbrain", message, schedule)).toEqual({ state: "current", options });
  const custom = { kind: "cron", expr: "0 12 * * *" };
  const rescheduled = rescheduledRunMessage("gbrain", message, schedule, custom);
  expect(rescheduled).not.toContain("When no page is left:");
  expect(checkRunMessage("gbrain", rescheduled, custom)).toEqual({
    state: "current",
    options: { ...options, schedule: custom.expr },
  });
  const edited = message + "\nExtra owner instructions.";
  expect(rescheduledRunMessage("gbrain", edited, schedule, custom)).toBe(edited);
});

const customSchedule = "0 12 * * *";

it.each([
  { from: GBRAIN_SCHEDULE, to: customSchedule, pacing: { max: GBRAIN_IDLE_CHECK }, next: null },
  {
    from: customSchedule,
    to: GBRAIN_SCHEDULE,
    pacing: undefined,
    next: { max: GBRAIN_IDLE_CHECK },
  },
  { from: GBRAIN_SCHEDULE, to: customSchedule, pacing: { min: "10m", max: "2h" }, next: undefined },
])(
  "keeps the scheduler pacing contract when changing from $from to $to ($pacing)",
  async ({ from, to, pacing, next }) => {
    const session = { key: "s-gbrain", displayName: "Scribe · Learn from GBrain" };
    const options = { ...defaultOptions("gbrain"), brains: ["archive"], schedule: from };
    const job = {
      id: "job-gbrain",
      declarationKey: "knowledge:scribe:gbrain",
      enabled: true,
      configRevision: "rev-7",
      state: {},
      sessionTarget: "current",
      sessionKey: session.key,
      schedule: { kind: "cron", expr: from, tz: "UTC" },
      pacing,
      payload: {
        kind: "agentTurn",
        message: runPrompt(scribeSetup("gbrain", "ongoing", options, "UTC")),
      },
    } satisfies ScribeJob;
    const { ui, calls } = fixture({});
    const schedule = { ...job.schedule, expr: to };
    await updateScribe(
      ui.s.context.host,
      {
        scribe: scribeById("gbrain")!,
        status: "on",
        session,
        job,
        jobs: [job],
      },
      job,
      "main",
      { schedule },
    );
    expect(calls).toEqual([
      [
        "cron.update",
        expect.objectContaining({
          patch: expect.objectContaining({
            schedule,
            ...(next === undefined ? {} : { pacing: next }),
            payload: {
              kind: "agentTurn",
              message: runPrompt(
                scribeSetup("gbrain", "ongoing", { ...options, schedule: to }, "UTC"),
              ),
            },
          }),
        }),
      ],
    ]);
    if (next === undefined) {
      const [call] = calls;
      expect(call?.[1]).toHaveProperty("patch");
      expect(call?.[1]).not.toHaveProperty("patch.pacing");
    }
  },
);
