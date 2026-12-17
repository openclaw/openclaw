export function createQaLeaseHealth(leaseTtlMs: number, acquiredAt: number) {
  let confirmedAt = acquiredAt;
  let closed = false;
  let failure: Error | undefined;
  const assertHealthy = () => {
    if (closed) {
      throw new Error("QA credential lease has been released.");
    }
    if (!failure) {
      if (Date.now() - confirmedAt >= leaseTtlMs) {
        failure = new Error("QA credential lease expired before its owner could renew it.");
      }
    }
    if (failure) {
      throw failure;
    }
  };
  return {
    assertHealthy,
    confirm(requestStartedAt: number) {
      assertHealthy();
      confirmedAt = requestStartedAt;
      assertHealthy();
    },
    close() {
      closed = true;
    },
  };
}
