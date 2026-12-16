import { createMemo, createSignal, For, Show } from "solid-js";
import "../../components/modal-dialog.tsx";
import { roleText } from "./access-text.ts";
import { guestCodeModeAgents, switchableQuickjsAgents } from "./people-roles.ts";
import type { Role } from "./types.ts";

export type QuickjsSwitch = (
  agentIds: readonly string[],
) => Promise<{ saved: true } | { saved: false; error?: string }>;

export function CodeModeRoleNotice(props: { roles: Role[]; switchToQuickjs?: QuickjsSwitch }) {
  const agents = createMemo(() => guestCodeModeAgents(props.roles));
  const nodeAgents = createMemo(() =>
    agents().flatMap((agent) => (agent.reason === "node_executor" ? [agent] : [])),
  );
  const switchable = createMemo(() => switchableQuickjsAgents(props.roles));
  const quickjsUnavailable = createMemo(
    () => nodeAgents().find((agent) => agent.quickjsUnavailable !== undefined)?.quickjsUnavailable,
  );
  const [confirming, setConfirming] = createSignal<readonly string[] | null>(null);
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const open = () => {
    setError(null);
    setConfirming(switchable());
  };
  const close = (event?: Event) => {
    if (saving()) {
      event?.preventDefault();
    } else {
      setConfirming(null);
    }
  };
  const confirm = async (switchToQuickjs: QuickjsSwitch, agentIds: readonly string[]) => {
    setSaving(true);
    setError(null);
    try {
      const result = await switchToQuickjs(agentIds);
      if (result.saved) {
        setConfirming(null);
      } else {
        setError(result.error || roleText("codeModeSwitchFailed"));
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : roleText("codeModeSwitchFailed"));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Show when={agents().length > 0}>
      <div class="ocid-access__role-notice ocid-access__code-mode-notice" role="status">
        <div class="ocid-access__code-mode-text">
          <p>
            <strong>
              {roleText("codeModeOff", {
                agents: agents()
                  .map((agent) => agent.agentId)
                  .join(", "),
              })}
            </strong>
          </p>
          <Show when={nodeAgents().length > 0}>
            <p class="ocid-access__hint">{roleText("codeModeNodeBody")}</p>
          </Show>
          <Show when={quickjsUnavailable()}>
            {(detail) => (
              <p class="ocid-access__hint">
                {roleText("codeModeQuickjsCannotLoad", { detail: detail() })}
              </p>
            )}
          </Show>
          <For each={agents()} keyed={(agent) => agent.agentId}>
            {(agent) => {
              const unavailable = () => {
                const current = agent();
                return current.reason === "quickjs_unavailable" ? current : undefined;
              };
              return (
                <Show when={unavailable()}>
                  {(blocked) => (
                    <p class="ocid-access__hint">
                      {roleText("codeModeQuickjsUnavailable", {
                        agent: blocked().agentId,
                        detail: blocked().detail,
                      })}
                    </p>
                  )}
                </Show>
              );
            }}
          </For>
        </div>
        <Show when={props.switchToQuickjs && switchable().length > 0}>
          <button type="button" class="btn btn--sm" onClick={open}>
            {roleText("codeModeSwitch")}
          </button>
        </Show>
      </div>
      <Show when={props.switchToQuickjs}>
        {(switchToQuickjs) => (
          <Show when={confirming()}>
            {(agentIds) => (
              <openclaw-modal-dialog
                label={roleText("codeModeSwitchTitle")}
                style={{ "--openclaw-modal-width": "560px" }}
                onModal-cancel={close}
              >
                <div class="exec-approval-card ocid-code-mode-dialog">
                  <div class="exec-approval-title">{roleText("codeModeSwitchTitle")}</div>
                  <p>{roleText("codeModeSwitchBody")}</p>
                  <ul class="ocid-code-mode-dialog__changes">
                    <For each={agentIds()}>
                      {(agentId) => (
                        <li>
                          <code>{`agents.entries.${agentId}.tools.codeMode.executor`}</code> →{" "}
                          <code>quickjs</code>
                        </li>
                      )}
                    </For>
                  </ul>
                  <p class="ocid-access__hint">{roleText("codeModeSwitchActivation")}</p>
                  <Show when={error()}>
                    <p class="callout danger" role="alert">
                      {error()}
                    </p>
                  </Show>
                  <openclaw-modal-actions class="exec-approval-actions">
                    <button type="button" class="btn" disabled={saving()} onClick={() => close()}>
                      {roleText("cancel")}
                    </button>
                    <button
                      type="button"
                      class="btn primary"
                      disabled={saving()}
                      aria-busy={saving() ? "true" : undefined}
                      onClick={() => void confirm(switchToQuickjs(), agentIds())}
                    >
                      {roleText(saving() ? "codeModeSwitching" : "codeModeSwitchConfirm")}
                    </button>
                  </openclaw-modal-actions>
                </div>
              </openclaw-modal-dialog>
            )}
          </Show>
        )}
      </Show>
    </Show>
  );
}
