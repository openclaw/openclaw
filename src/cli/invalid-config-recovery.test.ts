import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime } from "../commands/test-runtime-config-helpers.js";
import { createInvalidConfigError } from "../config/io.invalid-config.js";
import { ExitError } from "../runtime.js";
import { withEnvAsync } from "../test-utils/env.js";
import { offerInvalidConfigRecovery } from "./invalid-config-recovery.js";

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  isInteractive: vi.fn(),
  runDoctor: vi.fn(),
}));
vi.mock("./prompt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./prompt.js")>()),
  promptYesNo: mocks.confirm,
}));
vi.mock("./terminal-interactivity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./terminal-interactivity.js")>()),
  isTerminalInteractive: mocks.isInteractive,
}));
// mock-isolation: Consent and retry tests must not initialize Doctor migrations or state admission.
vi.mock("../commands/doctor.js", () => ({ doctorCommand: mocks.runDoctor }));

beforeEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  mocks.confirm.mockReset().mockResolvedValue(true);
  mocks.isInteractive.mockReset().mockReturnValue(true);
  mocks.runDoctor.mockReset().mockResolvedValue(undefined);
});

describe("offerInvalidConfigRecovery", () => {
  it("runs doctor and retries once after interactive consent", async () => {
    const runtime = createTestRuntime();
    const retry = vi.fn(async () => {});
    await expect(offerInvalidConfigRecovery({ runtime, retry })).resolves.toBe(true);
    expect(mocks.runDoctor).toHaveBeenCalledExactlyOnceWith(runtime, { repair: true });
    expect(retry).toHaveBeenCalledOnce();
  });

  it("prints the command without running doctor when consent is declined", async () => {
    const runtime = createTestRuntime();
    mocks.confirm.mockResolvedValue(false);
    const retry = vi.fn(async () => {});
    await expect(offerInvalidConfigRecovery({ runtime, retry })).resolves.toBe(false);
    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("openclaw doctor --fix"));
    expect(mocks.runDoctor).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
  });

  it("prints only the command in non-interactive mode", async () => {
    const runtime = createTestRuntime();
    mocks.isInteractive.mockReturnValue(false);
    const retry = vi.fn(async () => {});
    await expect(offerInvalidConfigRecovery({ runtime, retry })).resolves.toBe(false);
    expect(runtime.error).toHaveBeenCalledTimes(1);
    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("openclaw doctor --fix"));
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.runDoctor).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
  });

  it("gives a launcher child's unanswered prompt back to the launcher after 30 seconds", async () => {
    vi.useFakeTimers();
    vi.stubEnv("OPENCLAW_LAUNCHER_IPC", "1");
    mocks.confirm.mockImplementation(
      (_question: string, _defaultYes: boolean, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("prompt aborted")));
        }),
    );
    const runtime = createTestRuntime();
    const recovery = offerInvalidConfigRecovery({ runtime, retry: vi.fn() });
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(recovery).resolves.toBe(false);
    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("openclaw doctor --fix"));
    expect(mocks.runDoctor).not.toHaveBeenCalled();
  });

  it("keeps an explicit default profile in the printed repair command", async () => {
    const profile = await import("./profile.js");
    using _ = vi.spyOn(profile, "getSelectedCliProfile").mockReturnValue("default");
    const runtime = createTestRuntime();
    mocks.isInteractive.mockReturnValue(false);
    await withEnvAsync(
      { OPENCLAW_PROFILE: "default", OPENCLAW_CONTAINER_HINT: undefined },
      async () => {
        await expect(offerInvalidConfigRecovery({ runtime, retry: vi.fn() })).resolves.toBe(false);
      },
    );
    expect(runtime.error).toHaveBeenCalledWith(
      'Run "openclaw --profile default doctor --fix" to repair the config, then retry.',
    );
  });

  it("runs doctor when a launcher child answers before the deadline", async () => {
    vi.useFakeTimers();
    vi.stubEnv("OPENCLAW_LAUNCHER_IPC", "1");
    const retry = vi.fn(async () => {});
    await expect(offerInvalidConfigRecovery({ runtime: createTestRuntime(), retry })).resolves.toBe(
      true,
    );
    expect(mocks.runDoctor).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for an answer without a deadline outside the launcher", async () => {
    vi.useFakeTimers();
    const answer = Promise.withResolvers<boolean>();
    mocks.confirm.mockReturnValue(answer.promise);
    const recovery = offerInvalidConfigRecovery({ runtime: createTestRuntime(), retry: vi.fn() });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(mocks.confirm).toHaveBeenCalledWith(expect.stringContaining("doctor --fix"), true);
    expect(vi.getTimerCount()).toBe(0);
    answer.resolve(true);
    await expect(recovery).resolves.toBe(true);
  });

  it("reports one failed retry without running doctor again", async () => {
    const runtime = createTestRuntime();
    const retry = vi.fn(async () => {
      throw createInvalidConfigError("/tmp/openclaw.json", "- gateway.port: invalid");
    });
    await expect(offerInvalidConfigRecovery({ runtime, retry })).resolves.toBe(false);
    expect(mocks.runDoctor).toHaveBeenCalledOnce();
    expect(retry).toHaveBeenCalledOnce();
    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("Config is still invalid"));
  });

  it("reports doctor failures without retrying the command", async () => {
    const runtime = createTestRuntime();
    const retry = vi.fn(async () => {});
    mocks.runDoctor.mockRejectedValue(new Error("repair unavailable"));
    await expect(offerInvalidConfigRecovery({ runtime, retry })).resolves.toBe(false);
    expect(retry).not.toHaveBeenCalled();
    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("repair unavailable"));
  });

  it("preserves intentional doctor exits", async () => {
    const runtime = createTestRuntime();
    mocks.runDoctor.mockRejectedValue(new ExitError(2));
    await expect(
      offerInvalidConfigRecovery({ runtime, retry: vi.fn(async () => {}) }),
    ).rejects.toMatchObject({ code: 2 });
  });
});
