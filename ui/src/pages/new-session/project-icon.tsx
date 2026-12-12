import { createMemo, createSignal, Show } from "solid-js";
import type { ApplicationContext } from "../../app/context.ts";
import { resolveWorkspaceIconSource } from "../../components/workspace-icon-source.ts";
import { WorkspaceIcon } from "../../components/workspace-icon.tsx";
import { createIntersectionObserver } from "../../lib/reactive/observers.ts";
import { ProjectFolderIcon } from "./project-folder-icon.tsx";

/** A registered project's own icon, served by the Gateway's workspace icon scanner. */
export function ProjectIcon(props: { context: ApplicationContext | undefined; projectId: string }) {
  const fallbackIcon = <ProjectFolderIcon />;
  const source = createMemo(() => {
    const context = props.context;
    return context
      ? resolveWorkspaceIconSource({
          route: "projectIcon",
          value: props.projectId,
          resourceBasePath: context.resourceBasePath,
          hello: context.gateway.snapshot.hello,
          token: context.gateway.connection.token,
          password: context.gateway.connection.password,
        })
      : null;
  });
  return (
    <Show when={source()} fallback={<ProjectFolderIcon />}>
      {(current) => (
        <WorkspaceIcon
          routeUrl={current().routeUrl}
          authTokens={current().authTokens}
          authReady={current().authReady}
          connectionId={current().connectionId}
          fallbackIcon={fallbackIcon}
        />
      )}
    </Show>
  );
}

export function ProjectRowIcon(props: Parameters<typeof ProjectIcon>[0]) {
  const [visible, setVisible] = createSignal(typeof IntersectionObserver === "undefined");
  let glyph!: HTMLSpanElement;
  createIntersectionObserver(
    () => (visible() ? [] : [glyph]),
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true);
      }
    },
  );
  return (
    <span
      class="project-picker-icon"
      ref={(element) => {
        glyph = element;
      }}
    >
      <Show when={visible()} fallback={<ProjectFolderIcon />}>
        <ProjectIcon context={props.context} projectId={props.projectId} />
      </Show>
    </span>
  );
}
