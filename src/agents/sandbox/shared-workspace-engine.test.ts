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
  vi.mocked(execContainer).mockReset();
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
