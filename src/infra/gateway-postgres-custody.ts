import {
  acquireConfiguredGatewayPostgresOwner,
  type GatewayPostgresOwner,
} from "./gateway-postgres-owner.js";

export function createGatewayPostgresCustody() {
  let owner: GatewayPostgresOwner | undefined;
  let custody: AbortController | undefined;
  return {
    signal(): AbortSignal {
      custody = new AbortController();
      return custody.signal;
    },
    async acquire(onContention: (target: string) => void = () => undefined): Promise<void> {
      const lost = custody;
      if (!owner && lost) {
        owner = await acquireConfiguredGatewayPostgresOwner({
          onContention,
          onLost: (error) => lost.abort(error),
        });
      }
    },
    async release(): Promise<void> {
      const held = owner;
      owner = undefined;
      custody = undefined;
      await held?.release();
    },
  };
}
