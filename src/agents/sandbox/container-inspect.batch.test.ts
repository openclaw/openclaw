import { beforeEach, expect, it, vi } from "vitest";
import { DOCKER_SANDBOX_ENGINE, execContainer } from "./container-engine.js";
import { inspectContainerStates } from "./container-inspect.js";

vi.mock("./container-engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./container-engine.js")>()),
  execContainer: vi.fn(),
}));

const first = "1".repeat(64);
const second = "2".repeat(64);
const inspected = (id: string) =>
  JSON.stringify({
    Id: id,
    State: { Running: false, Paused: false },
    Labels: {},
    Mounts: [],
  });
const success = (stdout: string) => ({ stdout, stderr: "", code: 0 });

beforeEach(() => {
  vi.mocked(execContainer).mockReset();
});

it("reconciles a container that disappears during a batch", async () => {
  vi.mocked(execContainer)
    .mockResolvedValueOnce({
      stdout: inspected(first),
      stderr: `No such container: ${second}`,
      code: 1,
    })
    .mockResolvedValueOnce(success(inspected(first)))
    .mockResolvedValueOnce({ stdout: "", stderr: `No such container: ${second}`, code: 1 });
  const states = await inspectContainerStates(DOCKER_SANDBOX_ENGINE, [first, second]);
  expect(states.get(first)).toMatchObject({ exists: true, id: first });
  expect(states.get(second)).toEqual({ exists: false, running: false });
  expect(vi.mocked(execContainer).mock.calls.map(([, args]) => args.slice(3))).toEqual([
    [first, second],
    [first],
    [second],
  ]);
});

it.each([
  [inspected(first), "every requested runtime"],
  [`${inspected(first)}\n${inspected(first)}`, "unexpected or duplicate runtime"],
  [`${inspected(first)}\n${inspected("3".repeat(64))}`, "unexpected or duplicate runtime"],
])("rejects incomplete or mismatched inventory: %s", async (stdout, message) => {
  vi.mocked(execContainer).mockResolvedValue(success(stdout));
  await expect(inspectContainerStates(DOCKER_SANDBOX_ENGINE, [first, second])).rejects.toThrow(
    message,
  );
});

it("preserves an engine failure when individual inspection cannot reconcile it", async () => {
  vi.mocked(execContainer).mockResolvedValue({ stdout: "", stderr: "permission denied", code: 1 });
  await expect(inspectContainerStates(DOCKER_SANDBOX_ENGINE, [first, second])).rejects.toThrow(
    "permission denied",
  );
});

it("rejects an individual fallback that resolves to a different immutable ID", async () => {
  vi.mocked(execContainer)
    .mockResolvedValueOnce({ stdout: "", stderr: "No such container", code: 1 })
    .mockResolvedValueOnce(success(inspected(second)));
  await expect(inspectContainerStates(DOCKER_SANDBOX_ENGINE, [first, second])).rejects.toThrow(
    "different runtime identity",
  );
});

it("splits an expired batch with fresh probe deadlines", async () => {
  const probes: AbortController[] = [];
  vi.mocked(execContainer).mockImplementation(async (_engine, args, options) => {
    expect(options?.signal).toBe(probes.at(-1)?.signal);
    if (args.length > 4) {
      probes.at(-1)!.abort();
      throw new Error("probe expired");
    }
    expect(options?.signal?.aborted).toBe(false);
    return success(inspected(args[3]!));
  });
  const states = await inspectContainerStates(DOCKER_SANDBOX_ENGINE, [first, second], {
    createProbeSignal: () => {
      const probe = new AbortController();
      probes.push(probe);
      return probe.signal;
    },
  });
  expect([...states.keys()]).toEqual([first, second]);
  expect(probes).toHaveLength(3);
});

it("does not split a batch when the caller cancels admission", async () => {
  const caller = new AbortController();
  vi.mocked(execContainer).mockImplementation(async () => {
    caller.abort(new Error("caller cancelled"));
    throw new Error("inspection interrupted");
  });
  await expect(
    inspectContainerStates(DOCKER_SANDBOX_ENGINE, [first, second], {
      signal: caller.signal,
      createProbeSignal: () => AbortSignal.any([caller.signal, AbortSignal.timeout(30_000)]),
    }),
  ).rejects.toThrow("caller cancelled");
  expect(execContainer).toHaveBeenCalledTimes(1);
});
