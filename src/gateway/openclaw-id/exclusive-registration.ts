import type { ClientRecoveryTrustSource, ClientTrust } from "./client-recovery-operations.js";
import type { RegistrationLeaseState } from "./registration-lease.js";

type Binding = ClientTrust["binding"];
export type ExclusiveRegistration = {
  readonly run: symbol;
  current(
    binding: Readonly<Binding>,
  ): { run: symbol; instance: symbol; clawId: string; bindingDigest: string } | null;
};

/** The run's registration plus change notification and release on shutdown. */
export type RegistrationOwner = ExclusiveRegistration & {
  subscribe(listener: () => void): () => void;
  stop(): Promise<void>;
  status(): RegistrationLeaseState;
};

export function registrationForRun(source: ClientRecoveryTrustSource | undefined) {
  const owner = source?.exclusiveRegistration;
  const run = owner?.run;
  return (binding: Binding) => {
    function current() {
      if (
        !owner ||
        source?.exclusiveRegistration !== owner ||
        typeof run !== "symbol" ||
        owner.run !== run
      ) {
        return null;
      }
      const held = owner.current({ ...binding });
      return held?.run === run &&
        held.clawId === binding.clawId &&
        held.bindingDigest === binding.bindingDigest &&
        typeof held.instance === "symbol"
        ? held.instance
        : null;
    }
    const instance = current();
    return instance === null ? null : () => current() === instance;
  };
}
export type RegistrationForRun = ReturnType<typeof registrationForRun>;
