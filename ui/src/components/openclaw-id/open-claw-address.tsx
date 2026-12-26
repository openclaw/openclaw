import { t } from "../../lib/reactive/i18n.ts";

export function OpenClawAddress(props: { hostname: string }) {
  return (
    <div class="remote-setup__binding">
      <span>{t("openclawId.remoteKitHelp")}</span>
      <a
        class="btn primary"
        href={`https://${props.hostname}/`}
        target="_blank"
        rel="noopener noreferrer"
      >
        {t("openclawId.remoteOpenAddress")}
      </a>
    </div>
  );
}
