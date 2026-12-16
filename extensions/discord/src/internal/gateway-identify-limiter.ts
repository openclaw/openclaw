const IDENTIFY_WINDOW_MS = 5_000;

class GatewayIdentifyLimiter {
  private nextAllowedAt = 0;

  async schedule(identify: () => boolean): Promise<void> {
    for (;;) {
      const waitMs = this.nextAllowedAt - performance.now();
      if (waitMs <= 0) {
        break;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, waitMs).unref();
      });
    }
    if (identify()) {
      this.nextAllowedAt = performance.now() + IDENTIFY_WINDOW_MS;
    }
  }

  reset(): void {
    this.nextAllowedAt = 0;
  }
}

export const sharedGatewayIdentifyLimiter = new GatewayIdentifyLimiter();
