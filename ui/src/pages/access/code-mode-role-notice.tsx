import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { createApprovalAgentLabel } from "../../components/approval-agent.tsx";
import "../../components/modal-dialog.tsx";
import { useOptionalApplication } from "../../lib/reactive/context.ts";
import { getLocale } from "../../lib/reactive/i18n.ts";
import { roleText } from "./access-text.ts";
import { guestCodeModeAgents, switchableQuickjsAgents } from "./people-roles.ts";
import type { Role } from "./types.ts";

export type QuickjsSwitch = (
  agentIds: readonly string[],
) => Promise<{ saved: true } | { saved: false; error?: string; unavailable?: true }>;

function listNames(names: readonly string[]) {
  return new Intl.ListFormat(getLocale(), { type: "conjunction" }).format(names);
}

function namedText(single: string, plural: string, names: readonly string[]) {
  return names.length === 1
    ? roleText(single, { agent: names[0]! })
    : roleText(plural, { agents: listNames(names) });
}

export function CodeModeRoleNotice(props: { roles: Role[]; switchToQuickjs?: QuickjsSwitch }) {
  const app = useOptionalApplication();
  const label = createApprovalAgentLabel();
  const agents = createMemo(() => guestCodeModeAgents(props.roles));
  const switchable = createMemo(() => switchableQuickjsAgents(props.roles));
  createEffect(
    () => agents().map((agent) => agent.agentId),
    (agentIds) => void app?.agentIdentity.ensure(agentIds),
  );
  const names = (agentIds: readonly string[]) =>
    agentIds.map((agentId) => {
      const name = label(agentId);
      return name === agentId ? agentId.charAt(0).toUpperCase() + agentId.slice(1) : name;
    });
  const unavailableReasons = createMemo(() => [
    ...new Set(
      agents().flatMap((agent) =>
        agent.reason === "quickjs_unavailable"
          ? [agent.detail]
          : agent.quickjsUnavailable === undefined
            ? []
            : [agent.quickjsUnavailable],
      ),
    ),
  ]);
  const [confirming, setConfirming] = createSignal<readonly string[] | null>(null);
  const [saving, setSaving] = createSignal(false);
  const [refused, setRefused] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const open = () => {
    setError(null);
    setRefused(false);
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
        setRefused(result.unavailable === true);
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
                agent: listNames(names(agents().map((agent) => agent.agentId))),
              })}
            </strong>
          </p>
          <Show when={switchable().length > 0}>
            <p class="ocid-access__hint">
              {namedText("codeModeOffBody", "codeModeOffBodyPlural", names(switchable()))}
            </p>
          </Show>
          <Show when={unavailableReasons().length > 0}>
            <p class="ocid-access__hint">{roleText("codeModeRunnerUnavailable")}</p>
            <details class="ocid-access__details">
              <summary>{roleText("codeModeDetails")}</summary>
              <For each={unavailableReasons()}>{(reason) => <p>{reason}</p>}</For>
            </details>
          </Show>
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
                  <p>
                    {namedText("codeModeSwitchBody", "codeModeSwitchBodyPlural", names(agentIds()))}
                  </p>
                  <details class="ocid-access__details">
                    <summary>{roleText("codeModeSwitchShowChange")}</summary>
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
                  </details>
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
                      disabled={saving() || refused()}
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
