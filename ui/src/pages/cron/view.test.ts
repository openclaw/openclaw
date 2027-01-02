import { describe, expect, it, vi } from "vitest";
import { jobToForm } from "../../lib/cron/form.ts";
import type { CronFormState } from "../../lib/cron/types.ts";
import { DEFAULT_CRON_FORM } from "../../test-helpers/cron.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { updatePickers, openPicker } from "../../test-helpers/select-picker.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { text, testId } from "./cron-assertions.test-support.ts";
import { createGateway } from "./cron-page.test-support.tsx";
import type { CronProps } from "./view-types.ts";
import {
  createCronViewJob as createJob,
  findToggleByLabel,
  getButtonByText,
  getElement,
  chooseSchedule,
  renderCronView as renderView,
} from "./view.test-support.ts";

function renderEditor(form: Partial<CronFormState> = {}, props: Partial<CronProps> = {}) {
  return renderView({ ...props, createOpen: true, form: { ...DEFAULT_CRON_FORM, ...form } });
}

function picker(container: Element, id: string) {
  return getElement(container, `openclaw-select-picker:has(#${id})`, HTMLElement);
}

function selectSchedule(container: Element, kind: string) {
  chooseSchedule(container, kind);
}

function expectInvalidField(container: Element, id: string, errorId: string, message: string) {
  const field = getElement(container, `#cron-${id}`, HTMLElement);
  expect(field.getAttribute("aria-invalid")).toBe("true");
  expect(field.getAttribute("aria-describedby")).toBe(`cron-error-${errorId}`);
  expect(text(container, `#cron-error-${errorId}`)).toContain(message);
}

describe("cron view activity", () => {
  it("reserves the detail column instead of offering to create a task during startup", async () => {
    const gateway = createGateway(createTestGatewayClient(vi.fn()), false);
    gateway.emitSnapshot({ phase: "connecting" });
    const pending = await renderView({
      gateway,
      unresolvedJob: true,
      connected: false,
      jobsLoaded: false,
    });
    expect(
      pending.querySelector('.settings-page [role="status"]')?.getAttribute("aria-label"),
    ).toBe("Connecting");
    expect(pending.querySelector(".cron-overview-empty")).toBeNull();
  });

  it("names runs when loading more activity instead of automations", async () => {
    const pending = await renderView({ activityOpen: true, runsState: "pending" });
    expect(text(pending, testId("cron-runs-loading"))).toBe("Loading runs…");
    const container = await renderView({
      activityOpen: true,
      runsHasMore: true,
      runsLoadingMore: true,
    });
    const loading = getButtonByText(container, "Loading runs…");
    expect(loading.disabled).toBe(true);
    expect(container.textContent).not.toContain("Loading automations…");
  });
});

describe("cron view editor", () => {
  it("previews agent-turn Markdown safely while preserving the editable prompt", async () => {
    const payloadText =
      '# Weekly digest\n\n- **Garden**\n\n<script>alert(1)</script>\n<img src=x onerror="alert(1)">\n[unsafe](javascript:alert(1))';
    const job = createJob("markdown-prompt", {
      sessionTarget: "isolated",
      payload: { kind: "agentTurn", message: payloadText },
    });
    const container = await renderView({
      editingJob: job,
      form: { ...DEFAULT_CRON_FORM, payloadKind: "agentTurn", payloadText },
    });
    getElement(container, ".cron-prompt__preview summary", HTMLElement).click();
    const preview = await waitForSolid(() =>
      getElement(container, ".cron-prompt-preview .chat-text", HTMLDivElement),
    );
    expect(preview.querySelector("h1")?.textContent).toBe("Weekly digest");
    expect(preview.querySelector("li strong")?.textContent).toBe("Garden");
    expect(preview.querySelector('script, [onerror], a[href^="javascript:"]')).toBeNull();
    expect(getElement(container, "#cron-payload-text", HTMLTextAreaElement).value).toBe(
      payloadText,
    );
    for (const form of [
      { payloadKind: "agentTurn" as const, payloadText: "  " },
      { payloadKind: "systemEvent" as const, payloadText: "# Event" },
      { payloadKind: "script" as const, payloadLocked: true, payloadText: "# Source" },
      { payloadKind: "command" as const, payloadLocked: true, payloadText: "# Source" },
    ]) {
      expect((await renderEditor(form)).querySelector(".cron-prompt__preview")).toBeNull();
    }
  });

  it("falls back to configured channel labels when metadata has no label", async () => {
    const container = await renderEditor(
      {
        failureAlertMode: "custom",
      },
      {
        channels: ["telegram"],
        channelMeta: [{ id: "telegram", label: "", detailLabel: "Telegram" }],
        channelLabels: { telegram: "Telegram fallback" },
      },
    );
    await updatePickers(container);
    const channel = picker(container, "cron-failure-alert-channel");
    await openPicker(channel);
    expect(text(channel, '[data-value="telegram"] .picker-select__label')?.trim()).toBe(
      "Telegram fallback",
    );
  });

  it("switches schedule inputs by segmented kind and wires kind changes", async () => {
    const onFormChange = vi.fn();
    const everyContainer = await renderEditor({ scheduleKind: "every" }, { onFormChange });
    expect(everyContainer.querySelector("#cron-every-amount")).not.toBeNull();
    expect(everyContainer.querySelector("#cron-cron-expr")).toBeNull();
    expect(
      getElement(everyContainer, '[data-test-id="cron-schedule-frequency"]', HTMLElement)
        .textContent,
    ).toBe("Every");
    selectSchedule(everyContainer, "cron");
    expect(onFormChange).toHaveBeenCalledWith({ scheduleKind: "cron", deleteAfterRun: false });
    selectSchedule(everyContainer, "at");
    expect(onFormChange).toHaveBeenCalledWith({ scheduleKind: "at", deleteAfterRun: true });
    expect(
      (await renderEditor({ scheduleKind: "at" })).querySelector("#cron-schedule-at"),
    ).not.toBeNull();
    const cronContainer = await renderEditor(
      { scheduleKind: "cron", cronExpr: "*/15 * * * *", deleteAfterRun: true },
      { onFormChange },
    );
    expect(cronContainer.querySelector("#cron-cron-expr")).not.toBeNull();
    expect(findToggleByLabel(cronContainer, "Delete after it runs")).toBeNull();
    selectSchedule(cronContainer, "every");
    expect(onFormChange).toHaveBeenCalledWith({ scheduleKind: "every", deleteAfterRun: false });
    const onExitFormChange = vi.fn();
    const onExitContainer = await renderEditor(
      { scheduleKind: "on-exit" },
      { onFormChange: onExitFormChange },
    );
    expect(text(onExitContainer, testId("cron-schedule-frequency"))).toBe("On exit");
    expect(findToggleByLabel(onExitContainer, "Delete after it runs")).not.toBeNull();

    selectSchedule(onExitContainer, "at");
    expect(onExitFormChange).toHaveBeenCalledWith({ scheduleKind: "at" });
  });

  it("adds to the schedule controls only the time zone they cannot show", async () => {
    const note = (container: Element) => text(container, testId("cron-schedule-note"));
    expect(note(await renderEditor({ scheduleKind: "every", everyAmount: "30" }))).toBeUndefined();
    expect(
      note(await renderEditor({ scheduleKind: "cron", cronExpr: "0 9 * * *" })),
    ).toBeUndefined();
    expect(
      note(
        await renderEditor({
          scheduleKind: "cron",
          cronExpr: "0 6,18 * * *",
          cronTz: "America/Los_Angeles",
        }),
      ),
    ).toBe("Time zone: America/Los_Angeles");
  });

  it("shows announce channel/to rows and webhook URL row per delivery mode", async () => {
    const owner = await renderEditor({ deliveryMode: "announce", deliveryTarget: "owner" });
    await updatePickers(owner);
    expect(text(owner, "#cron-delivery-mode")).toContain("The owner’s direct messages");
    const announce = await renderEditor({ deliveryMode: "announce" }, { channels: ["telegram"] });
    await updatePickers(announce);
    expect(announce.querySelector("#cron-delivery-channel")).not.toBeNull();
    expect(announce.querySelector("#cron-delivery-to")).not.toBeNull();
    const webhook = await renderEditor(
      { deliveryMode: "webhook" },
      { fieldErrors: { deliveryTo: "cron.errors.webhookUrlRequired" }, canSubmit: false },
    );
    expectInvalidField(
      webhook,
      "delivery-to",
      "deliveryTo",
      "Enter the URL where OpenClaw should send results.",
    );
  });

  it("announces field validation errors as alerts", async () => {
    const container = await renderEditor(
      { payloadText: "", everyAmount: "0" },
      {
        fieldErrors: {
          payloadText: "cron.errors.agentMessageRequired",
          everyAmount: "cron.errors.everyAmountInvalid",
        },
        canSubmit: false,
      },
    );
    const alerts = Array.from(container.querySelectorAll('[role="alert"]'), (alert) =>
      alert.textContent?.trim(),
    );
    expect(alerts).toEqual([
      "Enter a prompt telling the agent what to do.",
      "Enter a number greater than 0 for the time between runs, such as 30.",
    ]);
    const prompt = getElement(container, "#cron-payload-text", HTMLTextAreaElement);
    expect(prompt.getAttribute("aria-invalid")).toBe("true");
    expect(prompt.getAttribute("aria-describedby")).toContain("cron-error-payloadText");
  });

  it("waits for scheduler status before presenting trigger capability", async () => {
    const pending = await renderEditor({}, { status: null });
    expect(findToggleByLabel(pending, "Check a condition first")).toBeNull();
    expect(pending.textContent).not.toContain(
      "turned off for this Gateway (cron.triggers.enabled)",
    );
  });

  it("omits the empty Conditions section on a script copy", async () => {
    const copy = await renderEditor({ payloadKind: "script", payloadLocked: true });
    expect(copy.textContent).not.toContain("Conditions");
  });

  it("keeps an existing trigger clearable when the operator disabled triggers", async () => {
    const onFormChange = vi.fn();
    const status = { enabled: true, triggersEnabled: false, jobs: 0 };
    const configured = await renderEditor(
      { triggerEnabled: true, triggerScript: "json({ fire: true })" },
      { status, onFormChange },
    );
    getButtonByText(configured, "Clear check").click();
    expect(onFormChange).toHaveBeenCalledWith({ triggerEnabled: false });
  });

  it("keeps an incompatible existing script condition trigger visible and explicitly clearable", async () => {
    const onFormChange = vi.fn();
    const script = "const result = await agent('check status')";
    const job = createJob("job-script-trigger", {
      payload: { kind: "script", script },
      trigger: { script: "json({ fire: true })" },
    });
    const container = await renderView({
      jobs: [job],
      editingJob: job,
      onFormChange,
      form: jobToForm(job, DEFAULT_CRON_FORM),
      fieldErrors: { triggerScript: "cron.errors.triggerScriptPayloadUnsupported" },
      canSubmit: false,
    });
    expect(findToggleByLabel(container, "Check a condition first")).toBeNull();
    expect(container.querySelector("#cron-trigger-script")).toBeNull();
    expect(container.textContent).toContain(
      "Script automations can’t use a separate condition check. Select “Clear check” before saving.",
    );
    const payload = getElement(container, "#cron-payload-text", HTMLPreElement);
    expect(payload.textContent).toBe(script);
    await waitForSolid(() => expect(text(payload, ".hljs-keyword")).toBe("const"));
    expect(text(payload, ".hljs-string")).toBe("'check status'");
    expect(container.querySelector("textarea#cron-payload-text")).toBeNull();
    getButtonByText(container, "Clear check").click();
    expect(onFormChange).toHaveBeenCalledWith({ triggerEnabled: false });
  });
});
