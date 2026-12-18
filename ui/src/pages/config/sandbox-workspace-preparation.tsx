import { Show } from "solid-js";
import type { SandboxWorkspacePreparation } from "../../../../src/shared/sandbox-workspace-preparation.ts";
import type { ApplicationContext } from "../../app/context-types.ts";
import { hasOperatorAdminAccess } from "../../app/operator-access.ts";
import { SettingsRow, SettingsSection } from "../../components/solid/settings-ui.tsx";
import { registerUpdateActionsEnglish } from "../../i18n/locales/en-update-actions.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { useVisiblePoll } from "../../lib/reactive/visible-poll.ts";
import { createSettingsStatus } from "./settings-status.ts";

registerEnglishCatalog(registerUpdateActionsEnglish);

export function createSandboxWorkspacePreparationStatus(context: ApplicationContext) {
  const status = createSettingsStatus<{
    sandboxWorkspacePreparation?: SandboxWorkspacePreparation;
  }>(context, {
    method: "status",
    params: { includeChannelSummary: false },
    access: hasOperatorAdminAccess,
    configHash: "appliedConfigHash",
  });
  const preparation = () =>
    status.client() ? status.result()?.status.sandboxWorkspacePreparation : undefined;
  useVisiblePoll(
    5_000,
    () => {
      if (!status.pending()) {
        status.refresh();
      }
    },
    { enabled: () => Boolean(status.client()) },
  );
  return preparation;
}

export function SandboxWorkspacePreparationStatus(props: { status?: SandboxWorkspacePreparation }) {
  const describe = (status: SandboxWorkspacePreparation) =>
    [
      t(`updates.workspacePreparation.${status.state}`, {
        completed: String(status.completed),
        remaining: String(status.remaining),
      }),
      status.operation,
      ...status.warnings,
      ...(status.state === "blocked" ? [t("updates.workspacePreparation.retry")] : []),
    ]
      .filter(Boolean)
      .join("\n");
  return (
    <Show when={props.status}>
      {(current) => (
        <Show when={current().state !== "completed" || current().warnings.length > 0}>
          <SettingsSection title={t("updates.workspacePreparation.title")}>
            <SettingsRow
              info
              title={t(
                current().state === "completed"
                  ? "updates.workspacePreparation.recoveryDescription"
                  : "updates.workspacePreparation.description",
              )}
              description={<span role="status">{describe(current())}</span>}
            />
          </SettingsSection>
        </Show>
      )}
    </Show>
  );
}
