import { createMemo, createOptimistic } from "solid-js";
import type { ApplicationContext } from "../../app/context.ts";
import {
  createPendingAction,
  createRetirementLifetime,
} from "../../lib/reactive/pending-action.ts";

export function createLoginSavingPresentation(options: {
  getScope: () => { context: ApplicationContext; connectionEpoch: number; agentId: string | null };
  observe: () => void;
  notify: () => void;
}) {
  let identity:
    | {
        client: ApplicationContext["gateway"]["snapshot"]["client"];
        epoch: number;
        agentId: string | null;
      }
    | undefined;
  const lifetime = createRetirementLifetime();
  const scope = createMemo(() => {
    options.observe();
    return identity;
  });
  function reset(): void {
    lifetime.retire();
    identity = undefined;
  }
  const presentation = createMemo(() => {
    scope();
    const [wizardSaving, setWizardSaving] = createOptimistic(false);
    const [chatSaving, setChatSaving] = createOptimistic(false);
    return { wizardSaving, setWizardSaving, chatSaving, setChatSaving };
  });
  const present = createPendingAction();

  return {
    synchronize: (): void => {
      const current = options.getScope();
      const next = {
        client: current.context.gateway.snapshot.client,
        epoch: current.connectionEpoch,
        agentId: current.agentId,
      };
      if (
        identity?.client === next.client &&
        identity.epoch === next.epoch &&
        identity.agentId === next.agentId
      ) {
        return;
      }
      reset();
      identity = next;
      options.notify();
    },
    reset,
    dispose: lifetime.dispose,
    retired: lifetime.current,
    wizardSaving: () => presentation().wizardSaving(),
    chatSaving: () => presentation().chatSaving(),
    async run(
      kind: "wizard" | "chat",
      operation: Promise<void>,
      retired: Promise<void>,
      isCurrent: () => boolean,
      failed: (error: unknown) => void,
    ): Promise<void> {
      await Promise.resolve();
      const display = presentation();
      return present({
        pending: operation,
        retired,
        isCurrent,
        optimistic: () =>
          kind === "wizard" ? display.setWizardSaving(true) : display.setChatSaving(true),
        onError: failed,
      });
    },
  };
}
