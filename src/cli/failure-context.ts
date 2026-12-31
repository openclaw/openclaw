import { AsyncLocalStorage } from "node:async_hooks";
import type { ProcessEventMap } from "node:process";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

type FailureEvent = "uncaughtException" | "unhandledRejection";
type FailureHandler = (reason: unknown) => void;
type FailureContext = Partial<Record<FailureEvent, FailureHandler>> & {
  argv?: string[];
  explicitProfile?: string | null;
};
type Invocation = { active?: FailureContext };

const failureContext = resolveGlobalSingleton(
  Symbol.for("openclaw.cliFailureContext"),
  () => new AsyncLocalStorage<Invocation>(),
);

export const getCliFailureContext = () => failureContext.getStore()?.active;

export function setCliInvocationProfile(profile: string | null) {
  const context = getCliFailureContext();
  if (context) {
    context.explicitProfile = profile;
  }
}

export function installProcessFailureListener(event: FailureEvent, handle: FailureHandler) {
  const registration = resolveGlobalSingleton(
    Symbol.for(`openclaw.processFailureListener.${event}`),
    () => {
      const owner = {
        handle,
        listener: (...[reason]: ProcessEventMap[FailureEvent]): void => {
          (getCliFailureContext()?.[event] ?? owner.handle)(reason);
        },
      };
      return owner;
    },
  );
  registration.handle = handle;
  const context = getCliFailureContext();
  if (context) {
    context[event] = handle;
  }
  if (!process.listeners(event).includes(registration.listener)) {
    process.on(event, registration.listener);
  }
  return registration.listener;
}

export async function withCliFailureContext<T>(run: () => Promise<T>): Promise<T> {
  const invocation: Invocation = { active: {} };
  try {
    return await failureContext.run(invocation, run);
  } finally {
    invocation.active = undefined;
  }
}
