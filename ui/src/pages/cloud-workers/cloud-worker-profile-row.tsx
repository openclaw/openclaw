import { Show } from "solid-js";
import type { EnvironmentsListResult } from "../../../../packages/gateway-protocol/src/index.js";
import {
  SettingsNavRow,
  SettingsRow,
  SettingsStatus,
} from "../../components/solid/settings-ui.tsx";
import { t } from "../../lib/reactive/i18n.ts";
import type { ConfiguredCloudWorkerProfile } from "./cloud-worker-config.ts";

type ProfileSummary = NonNullable<EnvironmentsListResult["profiles"]>[number];
export function profileDescription(
  profile: ConfiguredCloudWorkerProfile,
  advertised?: ProfileSummary,
): string {
  if (profile.providerId !== "crabbox") {
    return t("cloudWorkersPage.providerFact", {
      provider: profile.providerId || t("common.unknown"),
    });
  }
  const os =
    profile.target !== "linux" && profile.target
      ? (advertised?.operatingSystems?.find((system) => system.id === profile.target)?.label ??
        profile.target)
      : "";
  return [profile.backend, profile.machineClass, os].filter(Boolean).join(" · ");
}

export function CloudWorkerProfileRow(props: {
  profile: ConfiguredCloudWorkerProfile;
  advertised: ReadonlyMap<string, ProfileSummary> | undefined;
  editable: boolean;
  onEdit: (profile: ConfiguredCloudWorkerProfile) => void;
}) {
  const description = () =>
    profileDescription(props.profile, props.advertised?.get(props.profile.id));
  const status = () => (
    <Show when={props.advertised}>
      {(profiles) => (
        <Show
          when={profiles().has(props.profile.id)}
          fallback={<SettingsStatus kind="warn" label={t("cloudWorkersPage.unavailable")} />}
        >
          <SettingsStatus kind="ok" label={t("cloudWorkersPage.available")} />
        </Show>
      )}
    </Show>
  );
  return (
    <Show
      when={props.editable}
      fallback={
        <SettingsRow info title={props.profile.id} description={description()} control={status()} />
      }
    >
      <SettingsNavRow
        setting={`cloudWorkers.profiles.${props.profile.id}`}
        title={props.profile.id}
        description={description()}
        control={status()}
        onClick={() => props.onEdit(props.profile)}
      />
    </Show>
  );
}
