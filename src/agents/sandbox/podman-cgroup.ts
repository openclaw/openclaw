import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { execContainer, type SandboxContainerEngine } from "./container-engine.js";

export async function capturePodmanBuilderCgroup(engine: SandboxContainerEngine, id: string) {
  if (
    process.platform !== "linux" ||
    engine.id !== "podman" ||
    engine.globalArgs?.[0] !== "--remote=false"
  ) {
    return undefined;
  }
  let events: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    const root = "/sys/fs/cgroup";
    if ((await fs.statfs(root)).type !== 0x63677270) {
      return undefined;
    }
    const inspected = await execContainer(
      engine,
      ["inspect", "--format", "{{.Id}}\n{{.State.CgroupPath}}", id],
      {
        signal: AbortSignal.timeout(
          resolveTimeoutMs("agents.podman-cgroup.capture-podman-builder-cgroup", 5_000),
        ),
      },
    );
    const [recordedId, relative] = inspected.stdout.trim().split("\n");
    if (
      recordedId !== id ||
      !relative?.startsWith("/") ||
      !relative.endsWith(`/libpod-${id}.scope`) ||
      path.posix.normalize(relative) !== relative
    ) {
      return undefined;
    }
    events = await fs.open(path.join(root, relative, "cgroup.events"), "r");
    const handle = events;
    const buffer = Buffer.alloc(4096);
    const populated = async () => {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const value = /^populated ([01])$/mu.exec(buffer.toString("utf8", 0, bytesRead))?.[1];
      if (value === undefined) {
        throw new Error("Dependency builder cgroup population is unreadable; template retained");
      }
      return value === "1";
    };
    if (!(await populated())) {
      await handle.close();
      return undefined;
    }
    return {
      close: () => handle.close(),
      async waitStopped() {
        const deadline =
          performance.now() + resolveTimeoutMs("agents.podman-cgroup.wait-stopped", 5_000);
        while (true) {
          try {
            if (!(await populated())) {
              return;
            }
          } catch (error) {
            if (hasErrnoCode(error, "ENODEV")) {
              return;
            }
            throw error;
          }
          if (performance.now() >= deadline) {
            throw new Error("Dependency builder cgroup is still populated; template retained");
          }
          await delay(25);
        }
      },
    };
  } catch {
    await events?.close();
    return undefined;
  }
}
