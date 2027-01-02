import { createSignal, onSettled, Show } from "solid-js";
import { pathForRoute } from "../../../app-route-paths.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { SessionLink } from "../../../components/solid/session-link.tsx";
import { watchCronJobDefinition } from "../../../lib/cron/watch-job-definition.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";

export function ForwardedAutomationLink(props: {
  jobId: string;
  runId?: string;
  sessionKey?: string;
  label: string;
  basePath?: string;
}) {
  const gateway = useOptionalApplication()?.gateway;
  const [name, setName] = createSignal<string>();
  onSettled(() => {
    if (!gateway || props.runId) {
      return undefined;
    }
    const observer = watchCronJobDefinition(
      gateway,
      props.jobId,
      ({ job }) => setName(job?.displayName ?? job?.name),
      { reuseForChat: true },
    );
    return () => observer.dispose();
  });
  return (
    <Show
      when={props.runId}
      fallback={<SessionLink sessionKey={props.sessionKey} label={name() ?? props.label} titled />}
    >
      <a
        class="markdown-session-link markdown-session-link--titled markdown-session-link--automation"
        role="link"
        tabindex="0"
        href={`${pathForRoute("cron", props.basePath)}?${new URLSearchParams({ job: props.jobId, run: props.runId! })}`}
        data-cron-run-link=""
      >
        <span class="session-link-icon" aria-hidden="true">
          <Icon name="clock" />
        </span>
        <span class="session-label" textContent={props.label} />
      </a>
    </Show>
  );
}
