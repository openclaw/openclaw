import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

export async function resolveSandboxBenchmarkDockerSocket(endpoint) {
  assert(endpoint?.startsWith("unix:///"), "Set DOCKER_HOST to the isolated test daemon");
  const socket = await fs.realpath(endpoint.slice("unix://".length));
  assert((await fs.stat(socket)).isSocket(), "Docker endpoint is not a Unix socket");
  assert(!socket.startsWith("/opt/mattermost/"), "Production Docker is forbidden");
  for (const forbidden of ["/var/run/docker.sock", "/run/docker.sock"]) {
    const resolved = await fs.realpath(forbidden).catch(() => path.resolve(forbidden));
    assert.notEqual(socket, resolved, "Use a task-owned Docker daemon");
  }
  return socket;
}

export async function verifySandboxBenchmarkDockerDaemon(docker, expectedId, expectedRoot) {
  assert(expectedId && expectedRoot, "Provide --docker-daemon-id and --docker-data-root");
  const info = JSON.parse(docker(["info", "--format", "{{json .}}"]));
  assert.equal(info.ID, expectedId, "Unexpected Docker daemon");
  assert.equal(
    await fs.realpath(info.DockerRootDir),
    await fs.realpath(expectedRoot),
    "Unexpected Docker data root",
  );
  assert.equal(docker(["ps", "-aq", "--no-trunc"]).trim(), "", "Test engine must be empty");
  return info;
}
