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

beforeEach(() => vi.mocked(execContainer).mockReset());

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
