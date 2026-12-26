import { Icon } from "../../components/solid/icon.tsx";

export function ExternalPanelLink(props: {
  href: string;
  label: string;
  actionRef?: (element: HTMLAnchorElement) => void;
}) {
  return (
    <a
      ref={props.actionRef}
      class="oc-icon-button oc-icon-button--28 rail-header__action"
      href={props.href}
      target="_blank"
      rel="noopener"
      aria-label={props.label}
      title={props.label}
    >
      <Icon name="externalLink" />
    </a>
  );
}
