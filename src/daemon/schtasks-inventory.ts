import { isDeepStrictEqual } from "node:util";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isErrno } from "../infra/errno.js";
import { decodeWindowsLauncherScript } from "../infra/windows-launcher-encoding.js";
import { normalizeWindowsTaskIdentity } from "./constants.js";
import { assertTaskInspectionDeadline, readTaskFileBytes } from "./schtasks-inspection-deadline.js";
import { readInventoriedScheduledTaskCommand, resolveTaskName } from "./schtasks-layout.js";
import { listScheduledTasks, type ScheduledTaskSnapshot } from "./schtasks-state-probe.js";
import type { GatewayServiceEnv } from "./service-types.js";

function taskDefinitions(tasks: readonly ScheduledTaskSnapshot[]) {
  const result = new Map<string, ScheduledTaskSnapshot["actions"]>();
  for (const task of tasks) {
    const key = normalizeWindowsTaskIdentity(task.taskPath?.trim() ?? "");
    if (!key || result.has(key)) {
      return undefined;
    }
    result.set(
      key,
      task.actions?.map(({ type, path, arguments: args, workingDirectory }) => ({
        type,
        path,
        arguments: args,
        workingDirectory,
      })),
    );
  }
  return result;
}

export function observeScheduledTaskInventory(
  tasks: readonly ScheduledTaskSnapshot[],
  deadline: number,
) {
  const definitions = taskDefinitions(tasks);
  const files = new Map<string, string>();
  let readRegistration = false;
  let changed = false;
  const record = (file: string, observation: string) => {
    const prior = files.get(file);
    changed ||= prior !== undefined && prior !== observation;
    files.set(file, observation);
  };
  const readBytes = async (file: string) => {
    let bytes: Buffer;
    try {
      bytes = await readTaskFileBytes(file, deadline);
    } catch (error) {
      record(file, `error:${isErrno(error) ? error.code : "unavailable"}`);
      throw error;
    }
    record(file, sha256Hex(bytes));
    return bytes;
  };
  return {
    readCommand(env: GatewayServiceEnv, onContent: (content: string) => void) {
      readRegistration = true;
      const taskPath = resolveTaskName(env);
      const actions = definitions?.get(normalizeWindowsTaskIdentity(taskPath));
      if (!actions) {
        throw new Error("Scheduled Task actions were not observed in this inventory.");
      }
      return readInventoriedScheduledTaskCommand(
        env,
        { taskPath, actions, state: null },
        deadline,
        async (file) => decodeWindowsLauncherScript({ buffer: await readBytes(file) }),
        onContent,
      );
    },
    async verify() {
      if (!definitions) {
        throw new Error("Scheduled Task inventory identity is missing or duplicated.");
      }
      if (!readRegistration) {
        return;
      }
      // Classification depends on the ordered actions and the actual wrapper/script
      // bytes. State and last-run time may advance while those definitions stay fixed.
      assertTaskInspectionDeadline(deadline);
      const current = listScheduledTasks(deadline - performance.now(), {
        deadline,
        definitionsOnly: true,
      });
      assertTaskInspectionDeadline(deadline);
      if (!isDeepStrictEqual(definitions, taskDefinitions(current))) {
        throw new Error("Scheduled Task registrations changed during inspection.");
      }
      for (const file of files.keys()) {
        try {
          await readBytes(file);
        } catch {
          // The classifier can ignore an unrelated, inaccessible launcher. It must
          // still observe the same failure; disappearance or new content is a change.
          assertTaskInspectionDeadline(deadline);
        }
      }
      assertTaskInspectionDeadline(deadline);
      if (changed) {
        throw new Error("Scheduled Task launcher contents changed during inspection.");
      }
    },
  };
}
