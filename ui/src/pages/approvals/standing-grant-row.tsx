import type { ExecApprovalStandingGrant } from "../../../../packages/gateway-protocol/src/schema/exec-approvals.js";
import { t } from "../../lib/reactive/i18n.ts";
import { ApprovalErrorNotice } from "./approval-error-notice.tsx";

function grantStateLabel(grant: ExecApprovalStandingGrant, nowMs: number): string {
  if (grant.revokedAtMs !== null) {
    return t("standingGrants.stateRevoked");
  }
  if (grant.expiresAtMs !== null && grant.expiresAtMs <= nowMs) {
    return t("standingGrants.stateExpired");
  }
  if (grant.expiresAtMs !== null) {
    const days = Math.max(1, Math.ceil((grant.expiresAtMs - nowMs) / 86_400_000));
    return t("standingGrants.stateExpiresIn", { count: String(days) });
  }
  return t("standingGrants.stateUntilRevoked");
}

export function GrantRow(props: {
  grant: ExecApprovalStandingGrant;
  revoking: boolean;
  error: string | null;
  disabled: boolean;
  onRevoke: () => void;
}) {
  const revokeLabel = () => t(props.revoking ? "standingGrants.revoking" : "standingGrants.revoke");
  const target = () => {
    const { command, cwd } = props.grant;
    if (cwd === null) {
      return command;
    }
    const directory = JSON.stringify(cwd).replaceAll(" ", "\\u0020");
    return `${command} — ${t("execApproval.labels.directory")}: ${directory}`;
  };
  return (
    <li class="standing-grants__row">
      <span class="standing-grants__automation">
        {props.grant.cronJobName ?? props.grant.cronJobId}
      </span>
      <code class="mono standing-grants__command">{target()}</code>
      <span class="standing-grants__meta">
        <span>
          {t("standingGrants.columns.uses")} {props.grant.useCount}
        </span>
        <span aria-live="polite">{grantStateLabel(props.grant, Date.now())}</span>
      </span>
      {props.grant.revokedAtMs === null &&
      (props.grant.expiresAtMs === null || props.grant.expiresAtMs > Date.now()) ? (
        <button
          class="btn btn--sm standing-grants__revoke"
          aria-label={`${revokeLabel()}: ${props.grant.cronJobName ?? props.grant.cronJobId} — ${target()}`}
          data-alternate-label={t(
            props.revoking ? "standingGrants.revoke" : "standingGrants.revoking",
          )}
          disabled={props.disabled || props.revoking}
          onClick={props.onRevoke}
        >
          <span>{revokeLabel()}</span>
        </button>
      ) : null}
      <ApprovalErrorNotice error={props.error} />
    </li>
  );
}
