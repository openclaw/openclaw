import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { raceWithTimeout } from "@openclaw/retry";
import { observeExecCaptureHolder } from "../src/commands/agent-exec-capture-holder-qualification.ts";
import {
  targetClass,
  witnessExecCaptureRoot,
} from "../src/commands/agent-exec-cleanup-qualification.ts";
import { retainPluginSourceCaptureInstance } from "../src/plugins/plugin-source-capture-directory.ts";

async function check() {
  if (process.platform !== "win32") {
    return { status: "unsupported-platform" };
  }
  const created = await fs.mkdtemp(path.join(os.tmpdir(), "ocx-holder-"));
  let observer: ReturnType<typeof observeExecCaptureHolder> | undefined;
  let token: ReturnType<typeof retainPluginSourceCaptureInstance> | undefined;
  let released = false;
  try {
    const root = await fs.realpath(created);
    observer = observeExecCaptureHolder(await witnessExecCaptureRoot(root));
    if (!(await observer.prepare())) {
      return {
        status: "preparation-unavailable",
        ...observer.preparationFailure(),
        tool: observer.toolFacts(),
      };
    }
    token = retainPluginSourceCaptureInstance(root, "state");
    const capture = token.createDirectory();
    const generation = path.dirname(path.dirname(capture));
    const db = path.join(generation, "owner.sqlite");
    const journal = db + "-journal";
    if (targetClass(root, db) !== "ordinary" || !(await fs.lstat(journal)).isFile()) {
      return { status: "missing-staging-pair" };
    }
    const allocation = observer.waitForAllocationForTest(generation);
    if (
      !(await raceWithTimeout(
        () => allocation,
        5_000,
        () => false,
      ))
    ) {
      return { status: "allocation-unconfirmed" };
    }
    observer.beforeRemoval();
    let busy;
    let syscall;
    try {
      // Exercise a real failed unlink without partially removing the enclosing
      // fixture the staging owner still needs in order to retire its transaction.
      await fs.unlink(db);
      return { status: "unlink-succeeded" };
    } catch (error) {
      const failure = asOptionalRecord(error);
      const codes = new Set(["EBUSY", "EPERM", "EACCES"]);
      if (typeof failure?.code !== "string" || !codes.has(failure.code) || failure.path !== db) {
        return { status: "different-unlink-result" };
      }
      busy = failure.code;
      syscall = failure.syscall;
    }
    const holder = await observer.inspect(db, Date.now() + 10_000, syscall);
    if (holder.status !== "leaf-listed" || holder.worker !== 1 || holder.localReferences !== 1) {
      return { status: "holder-unconfirmed", busy, holder, tool: observer.toolFacts() };
    }
    await token.releaseAsync();
    released = true;
    try {
      await fs.lstat(generation);
      return { status: "retirement-unconfirmed", busy };
    } catch (error) {
      if (asOptionalRecord(error)?.code !== "ENOENT") {
        return { status: "retirement-unconfirmed", busy };
      }
    }
    return { status: "complete", busy, holder, generation: "absent", tool: observer.toolFacts() };
  } finally {
    observer?.close();
    if (!released) {
      await token?.releaseAsync();
    }
    await fs.rm(created, { recursive: true, force: true });
  }
}

const result = await check().catch(() => ({ status: "unavailable" }));
console.log("[agent-exec-capture-holder-control] " + JSON.stringify(result));
if (result.status !== "complete") {
  process.exitCode = 1;
}
