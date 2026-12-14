export type BootstrapMode = "full" | "limited" | "none";
export type BootstrapContextRunKind = "default" | "cron";

export function resolveBootstrapMode(params: {
  bootstrapPending: boolean;
  runKind?: BootstrapContextRunKind;
  isInteractiveUserFacing: boolean;
  isPrimaryRun: boolean;
  isCanonicalWorkspace: boolean;
  hasBootstrapFileAccess: boolean;
}): BootstrapMode {
  if (!params.bootstrapPending) {
    return "none";
  }
  if (params.runKind === "cron") {
    return "none";
  }
  if (!params.isPrimaryRun || !params.isInteractiveUserFacing) {
    return "none";
  }
  return params.hasBootstrapFileAccess && params.isCanonicalWorkspace ? "full" : "limited";
}
