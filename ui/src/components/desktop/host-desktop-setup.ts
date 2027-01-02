import type { EnvironmentSummary } from "@openclaw/gateway-protocol";
import { registerSystemsEnglish } from "../../i18n/locales/en-systems.ts";
import type { RuntimeConfigCapability } from "../../lib/config/runtime-config-capability.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";

registerEnglishCatalog(registerSystemsEnglish);

export type HostDesktopRuntimeConfig = Pick<
  RuntimeConfigCapability,
  "canPatch" | "ensureLoaded" | "patch"
> & { state: Pick<RuntimeConfigCapability["state"], "lastError"> };

export function hostDesktopSetupCopy(
  setup: EnvironmentSummary["desktopSetup"],
  mac: boolean,
  enabled: boolean,
): { titleKey: string; hintKey: string } {
  if (setup?.transport === "native" && !enabled) {
    return {
      titleKey: "systems.nativeDesktopSharing",
      hintKey: mac ? "systems.nativeDesktopMacHint" : "systems.nativeDesktopHint",
    };
  }
  const state = setup?.state;
  const ready = state === "ready" || state === "managed";
  return {
    titleKey: enabled
      ? "systems.desktopSetupEnabled"
      : ([
          ["managed", "systems.managedDesktopConfigured"],
          ["ready", mac ? "systems.screenSharingDetected" : "systems.desktopDetected"],
          ["needs-server", mac ? "systems.screenSharingNeeded" : "systems.desktopServerNeeded"],
        ].find(([kind]) => kind === state)?.[1] ?? "systems.desktopSetupAttention"),
    hintKey: enabled
      ? "systems.desktopSetupConnecting"
      : ready
        ? "systems.desktopSetupEnableHint"
        : mac && state === "needs-server"
          ? "systems.screenSharingSetupHint"
          : "systems.desktopServerSetupHint",
  };
}

export async function enableHostDesktop(
  runtimeConfig: HostDesktopRuntimeConfig,
  note: string,
  canDispatch: () => boolean,
): Promise<string | null | undefined> {
  try {
    await runtimeConfig.ensureLoaded();
    if (!canDispatch()) {
      return undefined;
    }
    const patched = await runtimeConfig.patch({
      raw: { desktop: { host: { enabled: true } } },
      note,
      canDispatch,
    });
    return patched ? null : (runtimeConfig.state.lastError ?? t("systems.desktopSetupFailed"));
  } catch (error) {
    return formatUiError(error);
  }
}

export type DesktopHostSetup = {
  environment: EnvironmentSummary;
  canEnable: boolean;
  busy: boolean;
  error: string | null;
  onEnable: () => void;
  onCheckAgain: () => void;
};

export function createDesktopHostSetupOwner(
  host: { readonly runtimeConfig: HostDesktopRuntimeConfig | null },
  notify: () => void,
  recheck: () => void,
) {
  let environment: EnvironmentSummary | null = null;
  let busy = false;
  let error: string | null = null;
  let generation = 0;

  async function enable(): Promise<void> {
    const runtimeConfig = host.runtimeConfig;
    if (!runtimeConfig || runtimeConfig.canPatch !== true || busy) {
      return;
    }
    const current = generation;
    const isCurrent = () => current === generation && host.runtimeConfig === runtimeConfig;
    busy = true;
    error = null;
    notify();
    const failure = await enableHostDesktop(
      runtimeConfig,
      "desktop: enable host desktop",
      isCurrent,
    );
    if (!isCurrent()) {
      return;
    }
    busy = false;
    error = typeof failure === "string" ? failure : null;
    notify();
    if (failure === null) {
      recheck();
    }
  }

  return {
    set(next: EnvironmentSummary | null): void {
      environment = next;
    },
    clear(): void {
      generation += 1;
      environment = null;
      busy = false;
      error = null;
    },
    view(): DesktopHostSetup | null {
      return environment
        ? {
            environment,
            canEnable: host.runtimeConfig?.canPatch === true,
            busy,
            error,
            onEnable: () => void enable(),
            onCheckAgain: recheck,
          }
        : null;
    },
  };
}
