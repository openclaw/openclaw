import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { createCliTtyMock } from "../cli/test-runtime-capture.js";
import { withDoctorProgress } from "../flows/doctor-health-startup.js";
import { createNonExitingRuntime } from "../runtime.js";
import { createDoctorPrompter } from "./doctor-prompter.js";

const confirmMock = vi.fn();
const selectMock = vi.fn();
const textMock = vi.fn();

vi.mock("@clack/prompts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@clack/prompts")>()),
  confirm: (options: unknown) => confirmMock(options),
  select: (options: unknown) => selectMock(options),
  text: (options: unknown) => textMock(options),
}));

const ttyMock = createCliTtyMock([process.stdin]);
const repairPrompt = { message: "Repair fixture?", initialValue: false };
const interactivePrompt = {
  ...repairPrompt,
  initialValue: true,
  requiresInteractiveConfirmation: true,
};

function makePrompter(
  options: Parameters<typeof createDoctorPrompter>[0]["options"],
  terminal = true,
  signal?: AbortSignal,
) {
  ttyMock.set(terminal);
  return createDoctorPrompter({ runtime: createNonExitingRuntime(), options, signal });
}

afterEach(() => {
  vi.resetAllMocks();
  ttyMock.restore();
  vi.unstubAllEnvs();
});

it.each([false, true])(
  "cancels maintenance approval without waiting for input (already aborted=%s)",
  async (alreadyAborted) => {
    const controller = new AbortController();
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    const clack = await vi.importActual<typeof import("@clack/prompts")>("@clack/prompts");
    confirmMock.mockImplementation(clack.confirm);
    const prompter = makePrompter({ repair: true }, true, controller.signal);
    if (alreadyAborted) {
      controller.abort();
    }
    try {
      const pending = prompter.confirmRuntimeRepair({
        message: "Repair fixture service?",
        requiresInteractiveConfirmation: true,
        input,
        output,
      });
      controller.abort();
      await expect(pending).resolves.toBe(false);
      if (alreadyAborted) {
        expect(confirmMock).not.toHaveBeenCalled();
      }
    } finally {
      input.destroy();
      output.destroy();
    }
  },
);

it.each([
  [false, false, true, false],
  [true, false, true, true],
  [false, true, false, false],
])(
  "applies non-interactive repair policy (force=%s, update=%s)",
  async (force, update, runtimeRepair, aggressive) => {
    if (update) {
      vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", "1");
    }
    const prompter = makePrompter({ repair: true, nonInteractive: true, force }, false);
    expect([
      await prompter.confirm(repairPrompt),
      await prompter.confirmAutoFix(repairPrompt),
      await prompter.confirmRuntimeRepair({ ...repairPrompt, initialValue: update }),
      await prompter.confirmAggressiveAutoFix({ ...repairPrompt, initialValue: !force }),
    ]).toEqual([true, true, runtimeRepair, aggressive]);
    expect(confirmMock).not.toHaveBeenCalled();
  },
);

it("refuses interactive-only repairs without a terminal even with --yes", async () => {
  const repair = makePrompter({ yes: true }, false);
  await expect(repair.confirmRuntimeRepair(interactivePrompt)).resolves.toBe(false);
  expect(confirmMock).not.toHaveBeenCalled();
});

it("requires an explicit interactive choice for an ambiguous repair under --fix", async () => {
  const prompt = {
    message: "Select the default cron partition",
    options: [{ value: "old", label: "Old partition" }],
  };
  const choose = (options: Parameters<typeof makePrompter>[0]) =>
    makePrompter(options).selectRuntimeRepair(prompt, undefined);
  selectMock.mockResolvedValueOnce("old");
  await expect(choose({ repair: true })).resolves.toBe("old");
  for (const options of [{ yes: true }, { repair: true, nonInteractive: true }]) {
    await expect(choose(options)).resolves.toBeUndefined();
  }
  vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", "1");
  await expect(choose({ repair: true })).resolves.toBeUndefined();
});

it("collects a typed identity only from an interactive repair", async () => {
  textMock.mockResolvedValueOnce("123");
  await expect(makePrompter({ repair: true }).requestRepairText("Server ID")).resolves.toBe("123");
  for (const options of [{ yes: true }, { repair: true, nonInteractive: true }]) {
    await expect(makePrompter(options).requestRepairText("Server ID")).resolves.toBeUndefined();
  }
  await expect(
    makePrompter({ repair: true }, false).requestRepairText("Server ID"),
  ).resolves.toBeUndefined();
  vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", "1");
  await expect(
    makePrompter({ repair: true }).requestRepairText("Server ID"),
  ).resolves.toBeUndefined();
  expect(textMock).toHaveBeenCalledTimes(1);
});

it.each([false, true])("honors interactive consent with force alone: %s", async (approved) => {
  confirmMock.mockResolvedValueOnce(approved);
  const repair = makePrompter({ force: true });
  await expect(repair.confirmRuntimeRepair(interactivePrompt)).resolves.toBe(approved);
});

it.each(["Yes", "No", "cancel"] as const)(
  "keeps nested progress off the terminal until an interactive answer (%s)",
  async (choice) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const rendered: string[] = [];
    output.on("data", (chunk: Buffer) => rendered.push(chunk.toString()));
    const clack = await vi.importActual<typeof import("@clack/prompts")>("@clack/prompts");
    confirmMock.mockImplementation(clack.confirm);
    const controller = new AbortController();
    const prompter = makePrompter({}, true, controller.signal);
    using stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    const finish = Promise.withResolvers<void>();
    const repair = vi.fn();
    try {
      const outer = withDoctorProgress("contributions", () => finish.promise, true);
      const decision = withDoctorProgress(
        "Auth profiles",
        async () => {
          const accepted = await prompter.confirmAutoFix({ ...repairPrompt, input, output });
          if (accepted) {
            repair();
          }
          return accepted;
        },
        true,
      );
      expect(rendered.join("")).toContain("Repair fixture?");
      expect(rendered.join("")).toMatch(/Yes.*No/su);
      stderr.mockClear();
      // Another check may start and finish without appending its label to the prompt.
      await expect(withDoctorProgress("independent", () => 42, true)).resolves.toBe(42);
      await vi.advanceTimersByTimeAsync(20_000);
      expect.soft(stderr).not.toHaveBeenCalled();
      expect(repair).not.toHaveBeenCalled();
      if (choice === "cancel") {
        controller.abort();
      } else {
        input.write(choice === "Yes" ? "y" : "n");
      }
      await expect(decision).resolves.toBe(choice === "Yes");
      expect(repair).toHaveBeenCalledTimes(choice === "Yes" ? 1 : 0);
      stderr.mockClear();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(stderr.mock.calls.map(([line]) => line)).toEqual([
        "Doctor: contributions (30s elapsed)\n",
      ]);
      finish.resolve();
      await outer;
    } finally {
      controller.abort();
      finish.resolve();
      input.destroy();
      output.destroy();
      vi.useRealTimers();
    }
  },
);
