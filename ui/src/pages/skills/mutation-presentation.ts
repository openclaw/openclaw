import { createMemo, createOptimistic, createOptimisticStore, createSignal } from "solid-js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { formatUiError } from "../../lib/format-error.ts";
import {
  createPendingAction,
  createRetirementLifetime,
  waitForSettled,
} from "../../lib/reactive/pending-action.ts";
import type { SkillsState } from "../../lib/skills/index.ts";

type MutationScope = {
  client: GatewayBrowserClient | null;
  epoch: number;
  agentId: string | null;
  agentRevision: number;
};

export function createSkillsMutationPresentation(deps: {
  state: SkillsState;
  readSkills: () => SkillsState["skillsReport"];
  scope: () => MutationScope;
  readEpoch: () => number;
  active: () => boolean;
}) {
  const lifetime = createRetirementLifetime();
  const acceptedSkills = createMemo(() => deps.readSkills()?.skills);
  const presentation = createMemo(() => {
    const scope = deps.scope();
    const [rows, setRows] = createOptimisticStore(() => acceptedSkills() ?? [], [], {
      key: "skillKey",
    });
    const [saving, setSaving] = createOptimistic(false);
    return { ...scope, rows, setRows, saving, setSaving };
  });
  const [toggle, setToggle] = createSignal<{
    view: ReturnType<typeof presentation>;
    intent: { skillKey: string; operation: SkillsState["skillOperation"] };
  } | null>(null);
  const presentMutation = createPendingAction();

  function isCurrent(view: MutationScope, retired: Promise<void>) {
    return (
      deps.active() &&
      retired === lifetime.current() &&
      view.client === deps.state.client &&
      view.epoch === deps.readEpoch() &&
      view.agentId === deps.state.skillsAgentId &&
      view.agentRevision === deps.state.skillsAgentRevision
    );
  }

  return {
    rows: () => presentation().rows,
    saving: () => presentation().saving(),
    toggle: () => {
      const current = toggle();
      return current?.view === presentation() ? current.intent : null;
    },
    retire() {
      lifetime.retire();
      setToggle(null);
    },
    async run(task: () => Promise<void>, expected?: { skillKey: string; enabled: boolean }) {
      const view = presentation();
      const retired = lifetime.current();
      let intent: ReturnType<typeof toggle> = null;
      try {
        const previous = deps.state.skillOperation;
        const pending = task();
        if (deps.state.skillOperation === previous) {
          await pending;
          return;
        }
        if (expected && isCurrent(view, retired)) {
          intent = {
            view,
            intent: { skillKey: expected.skillKey, operation: deps.state.skillOperation },
          };
          setToggle(intent);
        }
        await waitForSettled(retired);
        await presentMutation({
          pending,
          retired,
          isCurrent: () => isCurrent(view, retired),
          targets: [view.rows],
          optimistic: () => {
            view.setSaving(true);
            if (expected) {
              view.setRows((rows) => {
                const row = rows.find((skill) => skill.skillKey === expected.skillKey);
                if (row) {
                  row.disabled = !expected.enabled;
                }
              });
            }
          },
        });
        await pending;
      } catch (error) {
        if (isCurrent(view, retired)) {
          deps.state.skillsError = formatUiError(error);
        }
      } finally {
        setToggle((current) => (current === intent ? null : current));
      }
    },
  };
}
