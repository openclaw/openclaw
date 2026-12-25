import { afterEach, expect, it, vi } from "vitest";
import { execContainer } from "./container-engine.js";
import {
  bindSharedWorkspaceDockerTarget,
  captureSharedWorkspaceDockerTarget,
  validateSharedWorkspaceEngineTarget,
} from "./shared-workspace-engine.js";

vi.mock("./container-engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./container-engine.js")>()),
  execContainer: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.mocked(execContainer).mockReset();
});

it.each([
  ["context", "caller"],
  ["context", "deadline"],
  ["info", "caller"],
  ["info", "deadline"],
] as const)("cancels the initial Docker %s query on %s abort", async (query, cause) => {
  vi.stubEnv("DOCKER_CONTEXT", "");
  vi.stubEnv("DOCKER_HOST", query === "info" ? "unix:///tmp/docker.sock" : "");
  const caller = new AbortController();
  const deadline = new AbortController();
  const failure = new Error(`${cause} stopped discovery`);
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  vi.mocked(execContainer).mockImplementation(async (_engine, _args, options) => {
    const signal = options?.signal;
    return await new Promise<Awaited<ReturnType<typeof execContainer>>>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(failure), { once: true });
    });
  });
  const capture = captureSharedWorkspaceDockerTarget(caller.signal);
  expect(timeout).toHaveBeenCalledWith(30_000);
  await vi.waitFor(() => expect(vi.mocked(execContainer).mock.calls[0]?.[1][0]).toBe(query));
  expect(vi.mocked(execContainer).mock.calls[0]?.[2]?.signal).toBeInstanceOf(AbortSignal);
  const rejected =
    cause === "caller"
      ? expect(capture).rejects.toBe(failure)
      : expect(capture).rejects.toMatchObject({
          message: expect.stringContaining("Docker discovery timed out"),
          cause: failure,
        });
  (cause === "caller" ? caller : deadline).abort(failure);
  await rejected;
  expect(execContainer).toHaveBeenCalledTimes(1);
});

it.each([
  "unix:///tmp/docker.sock",
  "npipe:////./pipe/docker_engine",
  "tcp://127.0.0.1:2375",
  "tcp://[::1]:2375",
  "tcp://docker:2375",
  "ssh://docker-user@host1.example.test",
  "ssh://docker-user@host1.example.test:2222",
])("pins and revalidates a selected Docker endpoint: %s", async (endpoint) => {
  vi.stubEnv("DOCKER_CONTEXT", "");
  vi.stubEnv("DOCKER_HOST", endpoint);
  vi.mocked(execContainer).mockResolvedValue({ code: 0, stdout: "original-daemon", stderr: "" });
  const target = await captureSharedWorkspaceDockerTarget();
  expect(target).toEqual({ key: "docker:original-daemon", globalArgs: ["--host", endpoint] });
  expect(execContainer).toHaveBeenCalledTimes(1);
  const engine = bindSharedWorkspaceDockerTarget(target);
  vi.mocked(execContainer).mockResolvedValue({ code: 0, stdout: "replacement-daemon", stderr: "" });
  await expect(validateSharedWorkspaceEngineTarget(engine, target)).rejects.toThrow(
    "Original Docker daemon changed",
  );
});

it.each(["tcp://127.0.0.1:2376", "ssh://docker-user@host1.example.test"])(
  "keeps the selected Docker context for its transport credentials: %s",
  async (endpoint) => {
    vi.stubEnv("DOCKER_CONTEXT", "original");
    vi.stubEnv("DOCKER_HOST", "tcp://127.0.0.1:9999");
    vi.mocked(execContainer).mockImplementation(async (_engine, args) => ({
      code: 0,
      stderr: "",
      stdout: args[0] === "context" ? JSON.stringify({ Host: endpoint }) : "original-daemon",
    }));
    const target = await captureSharedWorkspaceDockerTarget();
    expect(target).toEqual({
      key: "docker:original-daemon",
      globalArgs: ["--context", "original"],
    });
    expect(bindSharedWorkspaceDockerTarget(target).baseEnv?.DOCKER_CONTEXT).toBeUndefined();
  },
);
