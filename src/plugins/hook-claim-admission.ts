const CLAIM_ADMISSION = Symbol.for("openclaw.claimingHookAdmission");

export type ClaimingHookAdmission = Readonly<{
  [CLAIM_ADMISSION]?: Readonly<{
    prepare?: () => Promise<void>;
    assertCurrent?: () => void;
  }>;
}>;

export function withClaimingHookAdmission<T extends object>(
  context: T,
  admission: ClaimingHookAdmission[typeof CLAIM_ADMISSION],
) {
  return admission ? Object.assign(context, { [CLAIM_ADMISSION]: admission }) : context;
}

export function readClaimingHookAdmission(context: object & ClaimingHookAdmission) {
  return context[CLAIM_ADMISSION];
}

export function bindClaimingHookProgress<T extends object, R>(
  ctx: T,
  invoke: (context: T) => Promise<R>,
) {
  return async () => {
    const reportProgress = "reportProgress" in ctx ? ctx.reportProgress : undefined;
    let handlerActive = true;
    const handlerContext =
      typeof reportProgress === "function"
        ? {
            ...ctx,
            reportProgress: (detail?: string) => {
              if (handlerActive) {
                reportProgress(detail);
              }
            },
          }
        : ctx;
    try {
      return await invoke(handlerContext);
    } finally {
      // Timed-out work can continue while the chain awaits its next handler.
      // Retire progress with the host's await, not the underlying promise.
      handlerActive = false;
    }
  };
}
