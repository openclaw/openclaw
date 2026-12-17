import { createMemo, createOptimistic } from "solid-js";
import { createPendingAction } from "../../lib/reactive/pending-action.ts";
import type { LogbookModel } from "./logbook-state.ts";

type Kind = "capture" | "standup" | "ask";

export function createLogbookActions(model: LogbookModel, getRetired: () => Promise<void>) {
  const statusRead = createMemo(() => model.state.status);
  const standup = createMemo(() => model.state.standup);
  const answer = createMemo(() => model.state.askAnswer);
  const [paused, setPaused] = createOptimistic(() => statusRead()?.capturePaused ?? false);
  const [capturePending, setCapturePending] = createOptimistic(false);
  const [standupPending, setStandupPending] = createOptimistic(false);
  const [askPending, setAskPending] = createOptimistic(false);
  const status = createMemo(() => {
    const current = statusRead();
    return current && { ...current, capturePaused: paused() };
  });
  const present = createPendingAction();

  async function perform(
    kind: Kind,
    run: () => Promise<unknown> | undefined,
    expectedPaused?: boolean,
  ) {
    const routeLifetime = getRetired();
    const dayLifetime = model.dayRetired;
    const isCurrent = () => getRetired() === routeLifetime && model.dayRetired === dayLifetime;
    const pending = run();
    if (!pending) {
      return;
    }
    const read = kind === "standup" ? standup : kind === "ask" ? answer : statusRead;
    const saving =
      kind === "standup" ? setStandupPending : kind === "ask" ? setAskPending : setCapturePending;
    await Promise.resolve();
    // Retire presentation without cancelling the owner's admitted write.
    return present({
      pending,
      retired: Promise.race([routeLifetime, dayLifetime]),
      isCurrent,
      targets: [read],
      optimistic: () => {
        saving(true);
        if (expectedPaused !== undefined) {
          setPaused(expectedPaused);
        }
      },
      onError: (error) => model.reportError(error),
    });
  }

  return {
    status,
    standup,
    answer,
    capturePending,
    standupPending,
    askPending,
    setCapturePaused: (value: boolean) =>
      perform("capture", () => model.setCapturePaused(value), value),
    createStandup: (update: boolean) => perform("standup", () => model.standup(update)),
    ask: (question: string) =>
      question.trim() ? perform("ask", () => model.ask(question)) : Promise.resolve(),
  };
}

export type LogbookActions = ReturnType<typeof createLogbookActions>;
