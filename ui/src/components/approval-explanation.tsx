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
        <dl class="approval-explanation">
          <Show when={explanation().agentPurpose}>
            {(purpose) => (
              <div>
                <dt>{t("execApproval.explanation.agentPurpose")}</dt>
                <dd>
                  <bdi>{purpose()}</bdi>
                </dd>
              </div>
            )}
          </Show>
          <div>
            <dt>{t("execApproval.explanation.origin")}</dt>
            <dd>
              <bdi>{explanation().origin}</bdi>
            </dd>
          </div>
          <div>
            <dt>{t("execApproval.explanation.action")}</dt>
            <dd>{explanation().actionClass}</dd>
          </div>
          <Show when={props.pending}>
            <div>
              <dt>{t("execApproval.explanation.deny")}</dt>
              <dd>
                <bdi>{explanation().denyConsequence}</bdi>
              </dd>
            </div>
          </Show>
        </dl>
      )}
    </Show>
  );
}
