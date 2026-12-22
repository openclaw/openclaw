import { Repeat, Show } from "solid-js";

export function SessionSkeletonRows(props: { grouped?: boolean }) {
  return (
    <div class="session-list session-list--skeleton" aria-hidden="true">
      <Show when={props.grouped}>
        <div class="session-list__heading" />
      </Show>
      <Repeat count={4}>
        {(index) => (
          <div class="session-row session-row--skeleton">
            <span class="session-row__lead">
              <span class="session-skeleton session-skeleton--avatar" />
            </span>
            <span class="session-row__main">
              <span
                class="session-skeleton session-skeleton--title"
                style={{ "animation-delay": index * 120 + "ms" }}
              />
              <span
                class="session-skeleton session-skeleton--facts"
                style={{ "animation-delay": index * 120 + "ms" }}
              />
            </span>
          </div>
        )}
      </Repeat>
    </div>
  );
}
