import { inferControlUiPublicAssetPath } from "../../app/public-assets.ts";

const sidebarArtwork = import.meta.glob<string>(
  [
    "../../assets/brand/sidebar-{openclaw,telegram}.svg",
    "../../../../extensions/beam/assets/activity.svg",
  ],
  {
    eager: true,
    import: "default",
    query: "?inline",
  },
);

export default function SessionSourceArtwork(props: {
  artwork?: string;
  channelMark?: string;
  fallback: string;
}) {
  const source = () => {
    if (props.artwork) {
      return props.artwork === "beam"
        ? sidebarArtwork["../../../../extensions/beam/assets/activity.svg"]
        : inferControlUiPublicAssetPath(`provider-icons/ProviderIcon-${props.artwork}.svg`);
    }
    if (props.channelMark === "telegram") {
      return sidebarArtwork["../../assets/brand/sidebar-telegram.svg"];
    }
    return props.channelMark ?? sidebarArtwork["../../assets/brand/sidebar-openclaw.svg"];
  };
  return <span class="session-css-icon" style={{ "mask-image": `url("${source()}")` }} />;
}
