import { Show } from "solid-js";
import type { ApprovalExplanation as Explanation } from "../../../packages/gateway-protocol/src/schema/approvals.ts";
import { registerApprovalsEnglish } from "../i18n/locales/en-approvals.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import "../styles/approval-explanation.css";

registerEnglishCatalog(registerApprovalsEnglish);

export function ApprovalExplanation(props: { explanation?: Explanation; pending: boolean }) {
  return (
    <Show when={props.explanation}>
      {(explanation) => (
        <dl class="approval-explanation stack">
          <Show when={explanation().agentPurpose}>
            {(purpose) => (
              <div>
                <dt class="muted">{t("execApproval.explanation.agentPurpose")}</dt>
                <dd class="markdown-plain-text-fallback">
                  <bdi>{purpose()}</bdi>
                </dd>
              </div>
            )}
          </Show>
          <div>
            <dt class="muted">{t("execApproval.explanation.origin")}</dt>
            <dd class="markdown-plain-text-fallback">
              <bdi>{explanation().origin}</bdi>
            </dd>
          </div>
          <div>
            <dt class="muted">{t("execApproval.explanation.action")}</dt>
            <dd class="markdown-plain-text-fallback">{explanation().actionClass}</dd>
          </div>
          <Show when={props.pending}>
            <div>
              <dt class="muted">{t("execApproval.explanation.deny")}</dt>
              <dd class="markdown-plain-text-fallback">
                <bdi>{explanation().denyConsequence}</bdi>
              </dd>
            </div>
          </Show>
        </dl>
      )}
    </Show>
  );
}
