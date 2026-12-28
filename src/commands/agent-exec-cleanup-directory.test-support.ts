import fs from "node:fs/promises";
import path from "node:path";
import { hasErrnoCode } from "../infra/errno.js";
import type { observeExecCleanup } from "./agent-exec-cleanup-qualification.js";

const missing = (error: unknown) => hasErrnoCode(error, "ENOENT");
async function physical(file: string, directory: boolean) {
  try {
    const stat = await fs.lstat(file, { bigint: true });
    if (
      (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) ||
      path.relative(file, await fs.realpath(file)) !== ""
    ) {
      throw new Error("Unverified fixture entry");
    }
    return stat;
  } catch (error) {
    if (missing(error)) {
      return undefined;
    }
    throw error;
  }
}
export async function witnessInvocation(temp: string, name: string) {
  const parent = await fs.realpath(temp);
  if (path.basename(name) !== name || !/^openclaw-agent-exec-[a-zA-Z0-9]+$/u.test(name)) {
    throw new Error("Unverified invocation name");
  }
  const directory = path.join(parent, name);
  const stat = await physical(directory, true);
  if (!stat?.ino) {
    throw new Error("Unverified invocation directory");
  }
  return { directory, dev: stat.dev, ino: stat.ino };
}
type Witness = Awaited<ReturnType<typeof witnessInvocation>>;

export async function remainingInvocation(witness?: Witness) {
  if (!witness) {
    return { status: "unverified" };
  }
  try {
    const { directory } = witness;
    const same = async () => {
      const stat = await physical(directory, true);
      if (!stat) {
        return false;
      }
      if (stat.dev !== witness.dev || stat.ino !== witness.ino) {
        throw new Error("Fixture invocation directory was replaced");
      }
      return true;
    };
    if (!(await same())) {
      return { status: "absent" };
    }
    // Bound all enumeration to this witnessed invocation. Only inspect metadata
    // of known DB/token layouts; no recursive walk, opens of DBs or handle claims.
    let budget = 64;
    const children = async (dir: string, name: RegExp) => {
      if (!(await physical(dir, true))) {
        return [];
      }
      const found: string[] = [];
      for await (const entry of await fs.opendir(dir)) {
        if (--budget < 0) {
          throw new Error("Fixture observation limit");
        }
        if (entry.isDirectory() && name.test(entry.name)) {
          const child = path.join(dir, entry.name);
          if (await physical(child, true)) {
            found.push(child);
          }
        }
      }
      return found;
    };
    const database = async (dir: string, name: string) => {
      const result = { database: 0, companion: 0 };
      for (const suffix of ["", "-journal", "-wal", "-shm"]) {
        if (await physical(path.join(dir, name + suffix), false)) {
          if (suffix) {
            result.companion++;
          } else {
            result.database++;
          }
        }
      }
      return result;
    };
    const ordinary = { database: 0, companion: 0 };
    const compact = { database: 0, companion: 0 };
    const tmp = path.join(directory, "tmp");
    if (await physical(tmp, true)) {
      for (const [leaf, pattern, count] of [
        ["plugin-captures", /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u, ordinary],
        ["pg", /^[a-z0-9]{25}$/u, compact],
      ] as const) {
        for (const child of await children(path.join(tmp, leaf), pattern)) {
          const observed = await database(child, "owner.sqlite");
          count.database += observed.database;
          count.companion += observed.companion;
        }
      }
    }
    const state = path.join(directory, "state");
    const stateDb = (await physical(state, true))
      ? await database(state, "openclaw.sqlite")
      : undefined;
    const agentDb = { database: 0, companion: 0 };
    for (const agent of await children(path.join(directory, "agents"), /^[a-zA-Z0-9_-]+$/u)) {
      const dir = path.join(agent, "agent");
      if (await physical(dir, true)) {
        const observed = await database(dir, "openclaw-agent.sqlite");
        agentDb.database += observed.database;
        agentDb.companion += observed.companion;
      }
    }
    return (await same())
      ? { status: "present", ordinary, compact, stateDb, agentDb }
      : { status: "changed" };
  } catch {
    return { status: "unverified" };
  }
}

export async function recordInvocationCleanup(
  meta: object,
  observed: ReturnType<typeof observeExecCleanup>,
  witness?: Witness,
) {
  // JsonReporter carries this exact assertion's metadata even if E2E console
  // output is silent or the following directory-removal assertion fails.
  Object.assign(meta, {
    agentExecCleanup: {
      version: 1,
      ...observed.receipt(),
      remaining: await remainingInvocation(witness),
    },
  });
}
