import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  hasCommandProcessCleanupError,
  readCommandProcessFailure,
} from "../process/exec-result.js";
import { isPidAlive } from "../shared/pid-alive.js";
import { ignoreMissingPath } from "./errno.js";

/** Isolate transport refs/config while publishing packs directly into the existing store. */
export async function withGitObjectStoreTransport<T>(
  cwd: string,
  command: (cwd: string, args: string[]) => Promise<string>,
  run: (staging: string, objects: string) => Promise<T>,
): Promise<T> {
  const [objects, metadata] = await Promise.all([
    command(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]),
    command(cwd, [
      "rev-parse",
      "--show-object-format",
      "--path-format=absolute",
      "--git-path",
      "shallow",
    ]),
  ]);
  const separator = metadata.indexOf("\n");
  const format = metadata.slice(0, separator);
  const shallow = metadata.slice(separator + 1);
  const staging = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-project-fetch-"));
  let retainStaging = false;
  try {
    await command(staging, ["init", "--bare", "--template=", `--object-format=${format}`]);
    await fs.copyFile(shallow, path.join(staging, "shallow")).catch(ignoreMissingPath);
    return await run(staging, objects);
  } catch (error) {
    retainStaging =
      hasCommandProcessCleanupError(error) ||
      readCommandProcessFailure(error)?.cleanup === "uncertain";
    throw error;
  } finally {
    if (!retainStaging) {
      await fs.rm(staging, { recursive: true, force: true });
    }
  }
}

export async function withGitFetchQuarantine<T>(
  objects: string,
  run: (env: {
    GIT_OBJECT_DIRECTORY: string;
    GIT_ALTERNATE_OBJECT_DIRECTORIES: string;
  }) => Promise<T>,
): Promise<T> {
  for (const name of await fs.readdir(objects)) {
    const dead = /^tmp_objdir-openclaw-fetch-(\d+)-/u.exec(name);
    if (dead && !isPidAlive(Number(dead[1]))) {
      const claimed = path.join(
        objects,
        `tmp_objdir-openclaw-fetch-${process.pid}-${name.slice(dead[0].length)}`,
      );
      if (await fs.rename(path.join(objects, name), claimed).then(() => true, ignoreMissingPath)) {
        await publishFetchedObjects(claimed, objects);
        await fs.rm(claimed, { recursive: true, force: true });
      }
    }
  }
  const quarantine = await fs.mkdtemp(
    path.join(objects, `tmp_objdir-openclaw-fetch-${process.pid}-`),
  );
  let retainQuarantine = false;
  try {
    const result = await run({
      GIT_OBJECT_DIRECTORY: quarantine,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects),
    });
    await publishFetchedObjects(quarantine, objects);
    return result;
  } catch (error) {
    retainQuarantine =
      hasCommandProcessCleanupError(error) ||
      readCommandProcessFailure(error)?.cleanup === "uncertain";
    throw error;
  } finally {
    if (!retainQuarantine) {
      await fs.rm(quarantine, { recursive: true, force: true });
    }
  }
}

async function publishFetchedObjects(quarantine: string, objects: string) {
  for (const directory of await fs.readdir(quarantine)) {
    const pack = directory === "pack";
    if (!pack && !/^[0-9a-f]{2}$/u.test(directory)) {
      continue;
    }
    const entries = await fs.readdir(path.join(quarantine, directory));
    const names = entries
      .filter((name) =>
        pack
          ? /^pack-[0-9a-f]+\.(?!keep$)\w+$/u.test(name) &&
            entries.includes(name.replace(/\.\w+$/u, ".idx"))
          : /^[0-9a-f]+$/u.test(name),
      )
      .toSorted((left, right) => Number(left.endsWith(".idx")) - Number(right.endsWith(".idx")));
    await fs.mkdir(path.join(objects, directory), { recursive: true });
    for (const name of names) {
      await fs.rename(path.join(quarantine, directory, name), path.join(objects, directory, name));
    }
  }
}
