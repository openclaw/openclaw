import { createMemo } from "@solidjs/signals";
import { pathForRoute } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { hasOperatorAdminAccess } from "../../app/operator-access.ts";
import {
  confirmAndStartUpdate,
  createUpdateProgressWatcher,
} from "../../app/update-confirmation.ts";
import { canReportUpdateFailure } from "../../app/update-failure-report-owner.ts";
import { CONTROL_UI_BUILD_INFO } from "../../build-info.ts";
import { canCallGatewayMethod, isGatewayMethodAdvertised } from "../../lib/gateway-methods.ts";
import {
  projectApplicationConfig,
  projectGateway,
  projectOverlays,
} from "../../lib/reactive/application.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { createSandboxWorkspacePreparationStatus } from "./sandbox-workspace-preparation.tsx";
import type { UpdatesCommandPresentation } from "./updates-types.ts";
import { Updates } from "./updates.tsx";

export function UpdatesPage(props: {
  context: ApplicationContext;
  configObject: Record<string, unknown>;
  configBusy: boolean;
  updateBusy: boolean;
  statusRead: Promise<boolean> | null;
  onCheckStatus: () => Promise<boolean>;
  captureCommandPresentation: () => UpdatesCommandPresentation;
  nowMs?: number;
  full?: boolean;
}) {
  const workspacePreparation = createSandboxWorkspacePreparationStatus(useApplication());
  const gateway = createMemo(() => projectGateway(props.context.gateway));
  const overlays = createMemo(() => projectOverlays(props.context.overlays));
  const config = createMemo(() => projectApplicationConfig(props.context.config));
  const snapshot = () => gateway().read().snapshot;
  return (
    <Updates
      full={props.full}
      sandboxWorkspacePreparation={workspacePreparation.preparation()}
      historyHref={`${pathForRoute("updates", props.context.basePath)}?tab=history`}
      update={overlays().read()}
      statusRead={props.statusRead}
      commandScope={snapshot().client ?? props.context.overlays}
      historyClient={
        canCallGatewayMethod(snapshot(), "update.runs.list", "operator.admin")
          ? snapshot().client
          : null
      }
      captureCommandPresentation={props.captureCommandPresentation}
      nativeDeviceSettings={props.context.nativeDeviceSettings}
      configObject={props.configObject}
      gatewayVersion={snapshot().hello?.server?.version ?? config().read().serverVersion ?? null}
      gatewayBuildId={snapshot().hello?.server?.buildId}
      controlUiCommit={CONTROL_UI_BUILD_INFO.commit}
      connected={snapshot().phase === "connected"}
      configBusy={props.configBusy}
      canAdmin={hasOperatorAdminAccess(snapshot().hello?.auth ?? null)}
      canUpdate={isGatewayMethodAdvertised(snapshot(), "update.run") === true}
      canCheckStatus={canCallGatewayMethod(snapshot(), "update.status", "operator.admin")}
      canHoldUpdate={canCallGatewayMethod(snapshot(), "update.hold", "operator.admin")}
      canReport={canReportUpdateFailure(snapshot())}
      canDiagnose={canCallGatewayMethod(snapshot(), "openclaw.chat", "operator.admin")}
      updateBusy={props.updateBusy}
      nowMs={props.nowMs}
      onChannelChange={(channel) =>
        props.context.runtimeConfig.patchForm(["update", "channel"], channel)
      }
      onUpdateChecksChange={(enabled) =>
        props.context.runtimeConfig.patchForm(["update", "checkOnStart"], enabled)
      }
      onAutomaticUpdatesChange={(enabled) =>
        props.context.runtimeConfig.patchForm(["update", "auto", "enabled"], enabled)
      }
      onAutomaticScheduleChange={(expression) =>
        props.context.runtimeConfig.patchForm(["update", "auto", "schedule"], expression)
      }
      onUpdateNow={() => {
        const context = props.context;
        const update = overlays().read();
        return confirmAndStartUpdate({
          isCurrentTarget: context.overlays.captureUpdateTarget(),
          startGatewayUpdate: () => void context.overlays.runUpdate(),
          watchUpdateProgress: createUpdateProgressWatcher(context),
          onCheckStatus: () => context.overlays.refreshUpdateStatus(),
          onAcknowledge: () => context.overlays.acknowledgeUpdateRun(),
          updateAvailable: update.updateAvailable,
          updateSchedule: update.updateSchedule,
          viaNativeApp: false,
        });
      }}
      onHoldUpdate={() => props.context.overlays.holdUpdate()}
      onCheckStatus={() => {
        workspacePreparation.refresh();
        return props.onCheckStatus();
      }}
      onReportFailure={(attemptId) => props.context.overlays.reportUpdateFailure(attemptId)}
      onDiagnoseFailure={(attemptId) => props.context.overlays.diagnoseUpdateFailure(attemptId)}
    />
  );
}
