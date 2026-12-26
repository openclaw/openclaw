import { createMemo, Show } from "solid-js";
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
  const lastResult = createMemo<ReturnType<typeof status.result>>((previous) => {
    const current = status.result() ?? previous;
    return status.client() && current?.isCurrent() ? current : undefined;
  });
  const preparation = () => lastResult()?.status.sandboxWorkspacePreparation;
  const refresh = () => {
    if (!status.pending()) {
      status.refresh();
    }
  };
  useVisiblePoll(5_000, refresh, {
    enabled: () => preparation()?.state === "pending" || preparation()?.state === "running",
  });
  useVisiblePoll(60_000, refresh, { enabled: () => preparation()?.state === "blocked" });
  return { preparation, refresh: status.refresh };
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
    <Show
      when={
        props.status?.state === "completed" ||
        (props.status?.state === "pending" && !props.status.completed && !props.status.remaining)
          ? undefined
          : props.status
      }
    >
      {(current) => (
        <SettingsSection title={t("updates.workspacePreparation.title")}>
          <SettingsRow
            info
            title={t("updates.workspacePreparation.description")}
            description={<span role="status">{describe(current())}</span>}
          />
        </SettingsSection>
      )}
    </Show>
  );
}
