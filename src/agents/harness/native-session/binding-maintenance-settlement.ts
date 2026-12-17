import type { PluginStateNativeBindingPlan } from "../../../plugin-state/plugin-state-native-binding.types.js";
import { runWriteTransaction } from "../../../plugin-state/plugin-state-store.database.js";
import {
  deletePluginStateNativeBinding,
  restorePluginStateNativeBinding,
} from "../../../plugin-state/plugin-state-store.mutations.js";
import type { AgentHarnessSessionDeletionMutation } from "../types.js";
import type { NativeSessionBindingRecord } from "./binding-leases.js";
import type { NativeSessionDeletionParticipant } from "./deletion-participant.js";

export function createNativeSessionBindingMaintenanceSettlement(params: {
  plan: PluginStateNativeBindingPlan;
  env?: NodeJS.ProcessEnv;
  readRecord(value: unknown): NativeSessionBindingRecord | undefined;
  participant: NativeSessionDeletionParticipant;
}): AgentHarnessSessionDeletionMutation {
  const { plan, env, participant } = params;
  let committed = false;
  let removed: Record<string, unknown> | undefined;
  return {
    commit() {
      participant.assertCurrent();
      if (committed) {
        return;
      }
      participant.quiesce();
      removed = runWriteTransaction(
        "delete",
        (database) => {
          const deletion = deletePluginStateNativeBinding(database, plan, params.readRecord);
          if (deletion.status === "conflict") {
            throw new Error(plan.deletionChanged);
          }
          return deletion.status === "deleted" ? deletion.value : undefined;
        },
        { env },
      );
      committed = true;
      participant.settle("committed");
    },
    rollback() {
      participant.assertCurrent();
      const value = removed;
      if (value) {
        runWriteTransaction(
          "register",
          (database) => {
            if (!restorePluginStateNativeBinding(database, plan, value)) {
              throw new Error(plan.rollbackChanged);
            }
          },
          { env },
        );
      }
      removed = undefined;
      committed = false;
      participant.settle("rolled-back");
    },
  };
}
