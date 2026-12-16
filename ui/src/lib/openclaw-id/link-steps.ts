import type { OpenClawIdPublication } from "./types.ts";

export const LINK_STEPS = ["sign", "pin", "reserve", "relay"] as const;
export type LinkStep = (typeof LINK_STEPS)[number];

export type LinkStepState =
  | { state: "waiting" }
  | { state: "running" }
  | { state: "done" }
  | { state: "warning"; message: string }
  | { state: "failed"; message: string };

export type LinkStepActions = {
  sign: () => Promise<void>;
  commit: () => Promise<OpenClawIdPublication | null>;
};

export type LinkStepMessages = {
  notPublished: (publication: OpenClawIdPublication | null) => string;
};

const RELAY_CHECK_INTERVAL_MS = 2_000;
const RELAY_GRACE_MS = 30_000;

export type RelayWatch = {
  relayOnline: () => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  active: () => boolean;
  now: () => number;
};

export async function runLinkSteps(
  actions: LinkStepActions,
  messages: LinkStepMessages,
  report: (step: LinkStep, state: LinkStepState) => void,
): Promise<OpenClawIdPublication | null> {
  const required = async <T>(step: LinkStep, action: () => Promise<T>): Promise<T> => {
    report(step, { state: "running" });
    try {
      const result = await action();
      return result;
    } catch (error) {
      report(step, {
        state: "failed",
        message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  };
  await required("sign", actions.sign);
  report("sign", { state: "done" });
  const publication = await required("pin", actions.commit);
  report("pin", { state: "done" });
  report("reserve", { state: "running" });
  if (publication?.state === "published") {
    report("reserve", { state: "done" });
  } else {
    report("reserve", { state: "warning", message: messages.notPublished(publication) });
  }
  return publication;
}

export async function watchRelay(
  watch: RelayWatch,
  offline: string,
  report: (step: LinkStep, state: LinkStepState) => void,
): Promise<void> {
  const started = watch.now();
  let warned = false;
  report("relay", { state: "running" });
  for (;;) {
    const online = await watch.relayOnline().catch(() => false);
    if (!watch.active()) {
      return;
    }
    if (online) {
      report("relay", { state: "done" });
      return;
    }
    if (!warned && watch.now() - started >= RELAY_GRACE_MS) {
      warned = true;
      report("relay", { state: "warning", message: offline });
    }
    await watch.sleep(RELAY_CHECK_INTERVAL_MS);
    if (!watch.active()) {
      return;
    }
  }
}
