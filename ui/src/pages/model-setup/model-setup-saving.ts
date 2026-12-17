import { createMemo, createOptimistic } from "solid-js";
import {
  createPendingAction,
  createRetirementLifetime,
  waitForSettled,
} from "../../lib/reactive/pending-action.ts";
import type { ModelSetupConnection } from "./first-run-setup.ts";

export function createModelSetupSaving(getConnection: () => ModelSetupConnection | null) {
  const connection = createMemo(getConnection);
  const presentation = createMemo(() => {
    const owner = connection();
    const [saving, setSaving] = createOptimistic(false);
    return { owner, saving, setSaving };
  });
  const lifetime = createRetirementLifetime();
  const present = createPendingAction();
  return {
    saving: () => presentation().saving(),
    retire: lifetime.retire,
    async present(pending: Promise<unknown>, isCurrent: () => boolean) {
      const view = presentation();
      const retired = lifetime.current();
      await waitForSettled(retired);
      await present({
        pending,
        retired,
        isCurrent: () => isCurrent() && view.owner === getConnection(),
        optimistic: () => view.setSaving(true),
      });
    },
  };
}
