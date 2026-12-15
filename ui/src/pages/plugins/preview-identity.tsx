import { createSignal, Show } from "solid-js";
import { Icon, type IconName } from "../../components/solid/icon.tsx";

type PreviewIconProps = { icon: IconName; iconUrl?: string };

export function PluginPreviewIcon(props: PreviewIconProps) {
  const [failed, setFailed] = createSignal<string>();
  return (
    <Show
      when={props.iconUrl !== failed() ? props.iconUrl : undefined}
      fallback={<Icon name={props.icon} />}
      keyed
    >
      {(url) => <img src={url} alt="" onError={() => setFailed(url)} />}
    </Show>
  );
}

export function PluginPreviewIdentity(
  props: PreviewIconProps & {
    title: string;
    publisher?: string;
    description?: string;
  },
) {
  return (
    <div class="plugin-catalog-row__main" style={{ gap: "12px" }}>
      <span
        class="plugin-capability__icon"
        aria-hidden="true"
        style={{
          width: "40px",
          height: "40px",
          flex: "none",
          border: "0",
          "border-radius": "calc(10px * var(--openclaw-corner-radius-scale))",
          background: "color-mix(in srgb, var(--text) 5%, transparent)",
          color: "var(--muted)",
        }}
      >
        <PluginPreviewIcon icon={props.icon} iconUrl={props.iconUrl} />
      </span>
      <div class="plugin-catalog-row__text" style={{ gap: "3px" }}>
        <div class="plugin-card-title-row" style={{ "flex-wrap": "wrap", gap: "2px 8px" }}>
          <h2
            class="oc-dialog__title"
            style={{
              "font-size": "var(--control-ui-text-lg)",
              "min-height": "0",
              "line-height": "1.2",
            }}
          >
            {props.title}
          </h2>
          <Show when={props.publisher}>
            {(publisher) => <span class="plugin-card-author">@{publisher()}</span>}
          </Show>
        </div>
        <Show when={props.description?.trim()}>
          {(description) => <p class="plugin-skill-dialog__description">{description()}</p>}
        </Show>
      </div>
    </div>
  );
}
