import type { JSX } from "@solidjs/web";
import { createMemo, lazy, Loading, Show } from "solid-js";
import type { ApplicationContext } from "../../app/context-types.ts";
import { memberWelcomeOwner } from "../../lib/openclaw-id/member-welcome.ts";
import { projectApplicationConfig } from "../../lib/reactive/application.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";

const MemberWelcomeStep = lazy(() => import("./member-welcome-step.tsx"), {
  export: "MemberWelcomeStep",
});

export function createMemberWelcomeSlot(pageContext: () => ApplicationContext | undefined) {
  const config = createMemo(() => {
    const context = pageContext();
    return context?.config
      ? { context, view: projectApplicationConfig(context.config) }
      : undefined;
  });
  const enabledContext = createMemo(() => {
    const current = config();
    return current?.view.read().openclawIdEnabled ? current.context : undefined;
  });
  const view = createMemo(() => {
    const context = enabledContext();
    return context
      ? { context, owner: projectOwner(memberWelcomeOwner(context.gateway), (value) => value) }
      : undefined;
  });
  const active = () => (view()?.owner.read().state.kind ?? "none") !== "none";
  const due = createMemo(
    () => {
      const current = view();
      const owner = current?.owner.read();
      return current && owner?.state.kind === "due"
        ? { context: current.context, due: owner.state, answer: () => owner.answer() }
        : undefined;
    },
    { equals: (previous, next) => previous?.due === next?.due },
  );
  const step = () => (
    <Show when={due()} keyed>
      {(welcome) => (
        <Loading>
          <MemberWelcomeStep
            context={welcome.context}
            due={welcome.due}
            onAnswered={welcome.answer}
          />
        </Loading>
      )}
    </Show>
  );
  return {
    active,
    step,
    options: <T extends { hint?: JSX.Element; hideSecondaryContent?: boolean }>(options: T): T =>
      active() ? { ...options, hint: undefined, hideSecondaryContent: true } : options,
  };
}
