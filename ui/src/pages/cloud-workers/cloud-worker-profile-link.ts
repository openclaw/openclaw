import { createSignal, onSettled } from "solid-js";
import { CLOUD_WORKERS_SETTINGS } from "../../../../src/shared/control-ui-settings/pages/cloud-workers.ts";
import type { ApplicationContext } from "../../app/context-types.ts";
import { configSettingId } from "../../lib/config-setting-id.ts";
import { configTargetIdFromHash } from "../config/route-data.ts";

/** Consume a field link once its editor is available; later config reads must not undo Cancel. */
export function createCloudWorkerProfileLink(
  context: Pick<ApplicationContext, "router" | "replace" | "navigate">,
  reveal: () => boolean,
) {
  const [target, setTarget] = createSignal<string | null>(null);
  function follow() {
    const id = configTargetIdFromHash(context.router.getState().location.hash);
    if (
      !id?.startsWith("cloudWorkersPage.profile.") ||
      !Object.hasOwn(CLOUD_WORKERS_SETTINGS.settings, id)
    ) {
      setTarget(null);
    } else if (id !== target() && reveal()) {
      setTarget(id);
    }
  }
  function dismiss() {
    const location = context.router.getState().location;
    if (target() && configTargetIdFromHash(location.hash) === target()) {
      context.replace("cloud-workers", { ...location, hash: "" });
    }
  }
  function openInAdvanced(profileId: string) {
    const id = configSettingId(["cloudWorkers", "profiles", profileId]);
    context.navigate("advanced", { search: "?section=cloudWorkers", hash: id && `#${id}` });
  }
  onSettled(() => context.router.subscribe(follow));
  return { target, follow, dismiss, openInAdvanced };
}
