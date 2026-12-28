import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import { getSystemErrorMap } from "node:util";
import { getWindowsPowerShellExePath } from "../infra/windows-install-roots.js";
import { buildEncodedPowerShellArgs } from "../infra/windows-powershell-spawn.js";
import { hasChildProcessExited } from "../process/child-process.js";
import { CommandProcessCleanupError } from "../process/exec-result.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  ABSOLUTE_DEADLINE_EXPIRED,
  awaitWithinDeadline,
  scheduleAbsoluteDeadline,
} from "../utils/absolute-deadline.js";
import { normalizeWindowsTaskIdentity } from "./constants.js";
import {
  decodeScheduledTaskList,
  MISSING_TASK_HRESULTS,
  readSchedulerTaskScript,
  READ_SCHEDULER_FOLDER,
  ScheduledTaskInspectionError,
} from "./schtasks-state-probe.js";
import type { ServiceInspectionDiagnostic } from "./service-inspection-error.js";
import { resolveServiceManagerEnv } from "./service-process-env.js";

const MAX_FRAME_BYTES = 1024 * 1024;
const CHILD_CLOSE_GRACE_MS = 1_000;

function snapshotScript(taskName?: string) {
  const selection =
    taskName === undefined
      ? READ_SCHEDULER_FOLDER
      : [
          `$taskName=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(taskName, "utf8").toString("base64")}'))`,
          "function Read-SelectedTask {",
          "$folder=$service.GetFolder('\\')",
          "try { $task=$folder.GetTask($taskName) } catch {",
          "$cause=$_.Exception; while($null -ne $cause.InnerException){$cause=$cause.InnerException}",
          `if($cause.HResult -in @(${[...MISSING_TASK_HRESULTS].join(",")})){return}; throw`,
          "}; Read-Task $task }",
        ].join("\n");
  const read =
    taskName === undefined ? "Read-Folder ($service.GetFolder('\\'))" : "Read-SelectedTask";
  return [
    "$ErrorActionPreference='Stop'",
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
    readSchedulerTaskScript(true),
    selection,
    `function Write-Snapshot($tag) { $rows=@(${read}); $json=ConvertTo-Json -InputObject $rows -Depth 4 -Compress; [Console]::Out.WriteLine($tag+' '+$json); [Console]::Out.Flush() }`,
    "try {",
    "$service=New-Object -ComObject 'Schedule.Service'; $service.Connect()",
    "Write-Snapshot 'OPEN'",
    "$ack=[Console]::In.ReadLine(); if($ack -cnotmatch '^CLOSE [0-9a-f-]{36}$'){ exit 3 }",
    "Write-Snapshot $ack; exit 0",
    "} catch { [Console]::Out.WriteLine('ERROR '+[int]$_.Exception.HResult); exit 2 }",
  ].join("\n");
}

function inspectionFailure(diagnostic: ServiceInspectionDiagnostic) {
  return new ScheduledTaskInspectionError({ status: "unknown", detail: "", diagnostic });
}

const invalid = () => inspectionFailure({ kind: "invalid-response" });
const outputLimit = () =>
  inspectionFailure({
    kind: "spawn",
    errno: [...getSystemErrorMap()].find(([, [name]]) => name === "ENOBUFS")?.[0],
  });

async function* readFrames(stdout: Readable) {
  let chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of stdout) {
    if (!Buffer.isBuffer(chunk)) {
      throw invalid();
    }
    length += chunk.length;
    if (length > MAX_FRAME_BYTES) {
      throw outputLimit();
    }
    const newline = chunk.indexOf(10);
    if (newline < 0) {
      chunks.push(chunk);
      continue;
    }
    if (newline !== chunk.length - 1) {
      throw invalid();
    }
    chunks.push(chunk.subarray(0, newline));
    const bytes = Buffer.concat(chunks, length - 1);
    length = 0;
    chunks = [];
    try {
      yield new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r$/u, "");
    } catch {
      throw invalid();
    }
  }
  if (length !== 0) {
    throw invalid();
  }
}

export async function openScheduledTaskDefinitionSession(deadline: number, taskName?: string) {
  const executable = getWindowsPowerShellExePath(process.env, deadline);
  const budgetMs = Math.floor(deadline - performance.now());
  const timeout = () => inspectionFailure({ kind: "timeout", timeoutMs: Math.max(0, budgetMs) });
  if (budgetMs < 1) {
    throw timeout();
  }
  const child = spawn(executable, buildEncodedPowerShellArgs(snapshotScript(taskName)), {
    env: resolveServiceManagerEnv(),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let failure: Error | undefined;
  const aborted = createDeferredCore<never>();
  void aborted.promise.catch(() => {});
  let didClose = false;
  let stopping = false;
  const closed = new Promise<number | null>((resolve) => {
    child.once("close", (code) => {
      didClose = true;
      resolve(code);
    });
  });
  const stop = () => {
    if (stopping) {
      return;
    }
    stopping = true;
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    if (!didClose && child.pid && !hasChildProcessExited(child) && !child.killed) {
      child.kill();
    }
  };
  const fail = (error: Error) => {
    failure ??= error;
    aborted.reject(failure);
    stop();
  };
  child.on("error", (error: NodeJS.ErrnoException) =>
    fail(inspectionFailure({ kind: "spawn", errno: error.errno })),
  );
  child.stdin.on("error", () => fail(invalid()));
  let stderrBytes = 0;
  child.stderr.on("data", (chunk: Buffer) => {
    stderrBytes += chunk.length;
    if (stderrBytes > MAX_FRAME_BYTES) {
      fail(outputLimit());
    }
  });
  child.stderr.on("error", () => fail(invalid()));
  const cancelDeadline = scheduleAbsoluteDeadline(
    deadline,
    () => fail(timeout()),
    () => performance.now(),
  );
  const frames = readFrames(child.stdout);
  const dispose = async () => {
    cancelDeadline();
    stop();
    // Node's child close event follows stdio closure. This grace settles only the owned child.
    if (
      !didClose &&
      (await awaitWithinDeadline(
        () => closed,
        performance.now() + CHILD_CLOSE_GRACE_MS,
        () => performance.now(),
      )) === ABSOLUTE_DEADLINE_EXPIRED
    ) {
      throw new CommandProcessCleanupError();
    }
  };
  const read = async (pass: "opening" | "closing") => {
    try {
      if (performance.now() >= deadline) {
        throw timeout();
      }
      // A fresh echo distinguishes the post-read traversal from buffered output of an earlier pass.
      const tag = pass === "opening" ? "OPEN" : "CLOSE " + randomUUID();
      if (pass === "closing") {
        child.stdin.end(tag + "\n");
      }
      const frame = await Promise.race([frames.next(), aborted.promise]);
      if (failure) {
        throw failure;
      }
      const native = frame.done ? undefined : /^ERROR (-?\d{1,11})$/u.exec(frame.value);
      if (frame.done || native) {
        const code = await Promise.race([closed, aborted.promise]);
        const value = Number(native?.[1]);
        throw code === 0
          ? invalid()
          : inspectionFailure({
              kind: "native",
              exitCode: code,
              ...(native && code === 2 && value >= -0x80000000 && value <= 0x7fffffff
                ? { hresult: value }
                : {}),
            });
      }
      if (!frame.value.startsWith(tag + " ")) {
        throw invalid();
      }
      let value: unknown;
      try {
        value = JSON.parse(frame.value.slice(tag.length + 1));
      } catch {
        throw invalid();
      }
      const batch = decodeScheduledTaskList(value);
      if (
        !batch ||
        (taskName !== undefined &&
          (batch.length > 1 ||
            batch.some(
              (task) =>
                normalizeWindowsTaskIdentity(task.taskPath ?? "") !==
                normalizeWindowsTaskIdentity(taskName),
            )))
      ) {
        throw invalid();
      }
      if (pass === "closing") {
        if (!(await Promise.race([frames.next(), aborted.promise])).done) {
          throw invalid();
        }
        const code = await Promise.race([closed, aborted.promise]);
        if (code !== 0) {
          throw inspectionFailure({ kind: "native", exitCode: code });
        }
      }
      if (performance.now() >= deadline) {
        throw timeout();
      }
      return batch;
    } catch (error) {
      throw failure ?? error;
    }
  };
  try {
    const tasks = await read("opening");
    const readClosing = async () => {
      try {
        return await read("closing");
      } finally {
        await dispose();
      }
    };
    return { tasks, readClosing, [Symbol.asyncDispose]: dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
