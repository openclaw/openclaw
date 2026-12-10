import { For, Show, createSignal } from "solid-js";
import { Icon, type IconName } from "./icon.tsx";

export type PluginSvgIconProps = {
  icon: IconName;
  iconSvg?: string;
  class?: string;
  size?: number;
  filled?: boolean;
};

function SvgMaskIcon(props: PluginSvgIconProps & { source: string }) {
  const [failed, setFailed] = createSignal(false);
  return (
    <Show
      when={!failed()}
      fallback={<Icon name={props.icon} class={props.class} filled={props.filled} />}
    >
      <i
        class={["session-css-icon", props.class]}
        aria-hidden="true"
        style={{
          width: `${props.size ?? 15}px`,
          height: `${props.size ?? 15}px`,
          "mask-image": `url("${props.source}")`,
        }}
      >
        {/* Image context never inserts plugin markup into the document. Its error
            event also supplies a fallback for malformed XML or unrenderable SVG. */}
        <img src={props.source} alt="" hidden onError={() => setFailed(true)} />
      </i>
    </Show>
  );
}

/** Host-admitted plugin SVG artwork drawn in currentColor, falling back to a registry icon. */
export function PluginSvgIcon(props: PluginSvgIconProps) {
  return (
    <For
      each={props.iconSvg ? [props.iconSvg] : []}
      fallback={<Icon name={props.icon} class={props.class} filled={props.filled} />}
    >
      {(source) => <SvgMaskIcon {...props} source={source} />}
    </For>
  );
}
