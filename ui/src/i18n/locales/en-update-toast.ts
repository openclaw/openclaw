import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

export const enUpdateToast = {
  updates: {
    failureReasons: {
      dirty: "Git couldn’t confirm a clean checkout.",
      noUpstream:
        "Check this branch’s update source. OpenClaw skipped the update because it couldn’t use a Git source.",
      notGitInstall: "Use the original install method to update OpenClaw.",
      notOpenclawRoot: "Ask the maintainer to locate OpenClaw on the Gateway host.",
      installationUnclassified:
        "OpenClaw couldn’t tell which copy is running. Check the link to the current version. If it’s missing, restore it and retry. Find its location in Settings → Updates → Show details → Error output.",
      prefixNotWritable:
        "Check that the drive isn’t read-only. Give the account running OpenClaw write access to the folder listed in Settings → Updates → Show details → Error output, then retry.",
      depsInstallFailed: "Couldn’t install dependencies. Fix the install error and retry.",
      buildFailed: "Couldn’t build the update. Fix the build error and retry.",
      buildDirty: "Git reported changes after the build.",
      uiBuildFailed:
        "OpenClaw couldn’t rebuild the Control UI. Fix the build error before trying the update again.",
      globalInstallFailed:
        "Check the update details. OpenClaw couldn’t complete the package update. If no failed step is shown, ask whoever maintains this installation to investigate.",
      restartDisabled:
        "The update was not applied because Gateway restarts are disabled. Enable restarts in config, then retry.",
      launcherNodeUnavailable:
        "The Gateway launcher's Node.js is missing or can't run OpenClaw. Restart the Gateway with a supported Node.js installation, then retry the update.",
      restartUnavailable:
        "Ask whoever runs this Gateway for help. OpenClaw skipped this update because automatic restart wasn’t available.",
      externalSupervisorUpdateRequired:
        "Ask whoever manages this deployment to update OpenClaw. The Gateway skipped this attempt because it was externally managed.",
      restartUnhealthy:
        "OpenClaw couldn’t verify that the expected Gateway was running and healthy. To check its current status, run `openclaw gateway status --deep` on the computer running OpenClaw.",
      restartRevisionMismatch:
        "The Gateway is running a different Git commit. Check the service install root and retry.",
      restartRevisionUnavailable:
        "OpenClaw couldn’t identify the Gateway’s Git commit. Check the service install root and logs before retrying.",
      homebrew: "Homebrew manages this installation. Run brew upgrade openclaw.",
      nix: "Nix manages this installation. Update OpenClaw through Nix.",
      confirmDowngrade:
        "This may be a downgrade to an older version, so nothing was changed. To do it on purpose, run the update in a terminal with the same target and profile, then confirm it. If a command was recorded, it is under Step details in the update window.",
      pinnedService:
        "Restore the absolute path to openclaw-launcher.mjs in the service command, keeping the runtime and Gateway arguments. Reload the systemd manager and retry.",
      packageOwner: "Run the update as the user who owns the installation.",
      alreadyCurrent: "The requested version is already installed.",
      managedServiceHandoffAlreadyRunning:
        "Another managed update is already running. Wait for it to complete, then refresh update status.",
      managedServiceHandoffUnavailable:
        "No safe Gateway restart path was confirmed. Ask whoever manages this installation how to update it.",
      doctorFailed: "The Doctor step failed. Run `openclaw doctor --non-interactive`, then retry.",
      managedServiceHandoffFailed:
        "The result of this update is unknown. Check its status before trying again.",
      managedServiceHandoffSpawnFailed:
        "The update command didn’t start. Ask whoever manages this Gateway to check this installation’s update logs.",
      managedServiceHandoffParentTimeout:
        "Check this installation and profile. The updater timed out waiting for the old Gateway to exit.",
      default: "Open Step details to review the recorded update output.",
    },
    run: {
      toast: {
        preparing: "Preparing OpenClaw update…",
        processing: "Updating OpenClaw…",
        failed: "OpenClaw couldn’t finish the update.",
        skipped: "OpenClaw update skipped",
        "rolled-back": "OpenClaw update rolled back",
        reviewOutcome: "Open Settings → Updates to review the result.",
      },
      reconnecting: "Reconnecting automatically. Update progress is saved on the gateway.",
      phase: {
        requested: "Requested",
        staging: "Staging",
        validating: "Validating",
        repairing: "Repairing",
        activating: "Activating",
        restarting: "Restarting",
        verifying: "Verifying",
        finished: "Finished",
      },
    },
    dialog: { reconnecting: "Reconnecting…" },
  },
} satisfies TranslationMap;

export function registerUpdateToastEnglish(): void {
  mergeCatalog(en, enUpdateToast);
}
