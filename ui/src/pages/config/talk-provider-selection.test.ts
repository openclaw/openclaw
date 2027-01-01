/* @vitest-environment jsdom */
import { afterEach, expect, it } from "vitest";
import type { SelectPicker } from "../../components/select-picker.ts";
import { cleanupSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createTalkMutationHarness, realtimeProviderPicker } from "./talk.test-support.tsx";

afterEach(() => {
  cleanupSolid();
  document.body.replaceChildren();
});

function splitProviderConfig(provider: string, providers: Record<string, unknown>) {
  return { talk: { realtime: { mode: "stt-tts" }, provider, providers } };
}

function speechProviderPicker(page: HTMLElement) {
  return () =>
    [...page.querySelectorAll<SelectPicker>("openclaw-select-picker")].find((candidate) =>
      candidate.params.options.some((option) => option.value === "tts-local-cli"),
    );
}

function editProvider(page: HTMLElement, current: string, next: string) {
  const input = page.querySelector<HTMLInputElement>('input[aria-label="Provider"]');
  expect(input?.value).toBe(current);
  input!.value = next;
  input!.dispatchEvent(new Event("change", { bubbles: true }));
}

it("blocks Voice provider choices the Gateway would reject", async () => {
  const { page, runtimeConfig } = createTalkMutationHarness();
  page.configObject = splitProviderConfig("a", { a: {}, b: {} });
  const voice = speechProviderPicker(page);
  await waitForSolid(() => expect(voice()).toBeDefined());
  const byValue = (value: string) =>
    voice()!.params.options.find((option) => option.value === value);
  expect(byValue("")?.disabled).toBe(true);
  expect(byValue("tts-local-cli")?.disabled).not.toBe(true);
  voice()!.params.onChange("tts-local-cli");
  expect(runtimeConfig.patchForm).toHaveBeenCalledWith(["talk", "providers", "tts-local-cli"], {
    args: [],
  });
  expect(runtimeConfig.patchForm).toHaveBeenCalledWith(["talk", "provider"], "tts-local-cli");
  runtimeConfig.patchForm.mockClear();
  page.configObject = {
    talk: { realtime: { mode: "stt-tts" }, providers: { "tts-local-cli": { command: "speak" } } },
  };
  await waitForSolid(() => expect(byValue("a")).toBeUndefined());
  voice()!.params.onChange("tts-local-cli");
  expect(runtimeConfig.patchForm).toHaveBeenCalledTimes(1);
  page.configObject = { talk: { realtime: { mode: "stt-tts" }, providers: { a: {} } } };
  await waitForSolid(() => expect(byValue("")?.disabled).toBe(false));
  expect(byValue("")?.description).toBeUndefined();
});

it("edits an unlisted realtime provider with a populated catalog", async () => {
  const { page, runtimeConfig } = createTalkMutationHarness({ provider: "acme-voice" });
  await waitForSolid(() =>
    expect(realtimeProviderPicker(page)?.params.options.length).toBeGreaterThan(2),
  );
  editProvider(page, "acme-voice", "acme-next");
  expect(runtimeConfig.patchForm).toHaveBeenCalledWith(
    ["talk", "realtime", "provider"],
    "acme-next",
  );
});

it("keeps a pending argument edit when the program changes", async () => {
  const { page } = createTalkMutationHarness();
  const update = (command: string) => {
    page.configObject = splitProviderConfig("tts-local-cli", {
      "tts-local-cli": { command, args: ["one"] },
    });
  };
  update("first");
  const editor = () =>
    page.querySelector<HTMLTextAreaElement>('textarea[aria-label="Arguments (one per line)"]');
  await waitForSolid(() => expect(editor()?.value).toBe("one"));
  editor()!.value = "two";
  update("second");
  await waitForSolid(() =>
    expect(page.querySelector<HTMLInputElement>('input[aria-label="Program"]')?.value).toBe(
      "second",
    ),
  );
  expect(editor()?.value).toBe("two");
});

it("keeps empty Custom command arguments when the editor is committed", async () => {
  const { page, runtimeConfig } = createTalkMutationHarness();
  const args = ["--voice", "", "--text", "{{Text}}"];
  page.configObject = splitProviderConfig("tts-local-cli", { "tts-local-cli": { args } });
  const editor = () =>
    page.querySelector<HTMLTextAreaElement>('textarea[aria-label="Arguments (one per line)"]');
  await waitForSolid(() => expect(editor()?.value).toBe(args.join("\n")));
  editor()!.dispatchEvent(new Event("change", { bubbles: true }));
  expect(runtimeConfig.patchForm).not.toHaveBeenCalled();
  editor()!.value = "--voice\n\n--text\nHello\n";
  editor()!.dispatchEvent(new Event("change", { bubbles: true }));
  expect(runtimeConfig.patchForm).toHaveBeenCalledWith(
    ["talk", "providers", "tts-local-cli", "args"],
    ["--voice", "", "--text", "Hello", ""],
  );
});

it.each(["x\ny", "x\r\ny", "x\ry"])(
  "keeps multiline command arguments in Raw settings (%j)",
  async (first) => {
    const { page, runtimeConfig } = createTalkMutationHarness();
    const args = [first, "x", "y"];
    page.configObject = splitProviderConfig("tts-local-cli", { "tts-local-cli": { args } });
    const editor = () =>
      page.querySelector<HTMLTextAreaElement>('textarea[aria-label="Arguments (one per line)"]');
    await waitForSolid(() => expect(editor()?.value).toBeTruthy());
    const box = editor()!;
    expect(box.readOnly).toBe(true);
    expect(box.value).toBe(args.map((arg) => JSON.stringify(arg)).join("\n"));
    expect(page.textContent).toContain("Raw tab of Advanced settings");
    for (const edit of ["x\nchanged\nx\ny", "x\ny", "x\ny\nx\ny\nz", ""]) {
      box.value = edit;
      box.dispatchEvent(new Event("change", { bubbles: true }));
    }
    expect(runtimeConfig.patchForm).not.toHaveBeenCalled();
  },
);

function mountSplitProvider(provider: string) {
  const harness = createTalkMutationHarness({
    catalogRequest: (_, catalog) => ({
      ...catalog,
      speech: {
        providers: [
          { id: "microsoft", label: "Microsoft", aliases: ["edge"], configured: true },
          { id: "openai", label: "OpenAI", configured: false },
        ],
      },
    }),
  });
  harness.page.configObject = { talk: { realtime: { mode: "stt-tts" }, provider } };
  return { ...harness, picker: speechProviderPicker(harness.page) };
}

it("displays a saved speech provider alias without patching the draft", async () => {
  const { page, picker, runtimeConfig } = mountSplitProvider("edge");
  await waitForSolid(() => expect(picker()?.params.value).toBe("microsoft"));
  expect(picker()?.params.options.find(({ value }) => value === "microsoft")?.label).toBe(
    "Microsoft",
  );
  expect(page.configObject?.talk).toMatchObject({ provider: "edge" });
  expect(runtimeConfig.patchForm).not.toHaveBeenCalled();
  expect(runtimeConfig.removeFormValue).not.toHaveBeenCalled();
});

it("retains and edits a speech provider ID outside the catalog", async () => {
  const { page, picker, runtimeConfig } = mountSplitProvider("example-voice");
  await waitForSolid(() =>
    expect(
      picker()?.params.options.find(({ value }) => value === picker()?.params.value)?.label,
    ).toMatch(/Custom/),
  );
  editProvider(page, "example-voice", "example-voice-next");
  expect(runtimeConfig.patchForm).toHaveBeenCalledWith(["talk", "provider"], "example-voice-next");
});

it("writes the chosen catalog speech provider", async () => {
  const { picker, runtimeConfig } = mountSplitProvider("edge");
  await waitForSolid(() => expect(picker()?.params.value).toBe("microsoft"));
  picker()!.params.onChange("openai");
  expect(runtimeConfig.patchForm).toHaveBeenCalledExactlyOnceWith(["talk", "provider"], "openai");
});
