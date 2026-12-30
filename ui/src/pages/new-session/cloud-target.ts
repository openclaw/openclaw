import type {
  EnvironmentsListParams,
  EnvironmentsListResult,
} from "../../../../packages/gateway-protocol/src/index.js";
import type {
  WorkerMachineOption,
  WorkerOperatingSystem,
} from "../../../../packages/gateway-protocol/src/schema/environments.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { t } from "../../i18n/index.ts";
import { registerNewSessionSetupEnglish } from "../../i18n/locales/en-new-session-setup.ts";
import { registerSessionPlacementEnglish } from "../../i18n/locales/en-session-placement.ts";
import type { DraftCloudProfile, DraftEnvironment } from "./discovery.ts";

registerNewSessionSetupEnglish();
registerSessionPlacementEnglish();

export type DraftSuggestedCloudProfiles = NonNullable<EnvironmentsListResult["suggestedProfiles"]>;

export async function requestPlaceCatalog(
  client: Pick<GatewayBrowserClient, "request">,
  runtimeId?: string,
  projection: Pick<EnvironmentsListParams, "includeProfiles" | "projection" | "agentId"> = {},
): Promise<{
  profiles: DraftCloudProfile[];
  environments: DraftEnvironment[];
  suggestedProfiles: DraftSuggestedCloudProfiles;
  suggestedProfilesChecking: boolean;
}> {
  const result = await client.request<EnvironmentsListResult>("environments.list", {
    ...(runtimeId ? { runtimeId } : {}),
    ...projection,
  });
  return {
    profiles: (result.profiles ?? [])
      .filter((profile) => result.dispatchableProfileIds?.includes(profile.id) ?? true)
      .toSorted((left, right) => left.id.localeCompare(right.id)),
    suggestedProfiles: result.suggestedProfiles ?? [],
    suggestedProfilesChecking: result.suggestedProfilesChecking === true,
    environments: result.environments
      .filter((environment) => ["local", "node", "worker"].includes(environment.type))
      .toSorted((left, right) => left.id.localeCompare(right.id)),
  };
}

export type CloudChoiceMenuItemsOptions = {
  kind: "machine" | "os";
  choices: readonly (WorkerMachineOption & WorkerOperatingSystem)[];
  selectedId: string;
  suggestedId?: string;
  submitting: boolean;
  onSelect: (id: string) => void;
};

export function machineShapeText(machine: WorkerMachineOption): string | undefined {
  const cpu = machine.cpu === undefined ? undefined : String(machine.cpu);
  const memory = machine.memoryGb === undefined ? undefined : String(machine.memoryGb);
  if (cpu && memory) {
    return t("newSession.machineShape", { cpu, memory });
  }
  if (cpu) {
    return t("newSession.machineCpu", { cpu });
  }
  return memory ? t("newSession.machineMemory", { memory }) : undefined;
}
