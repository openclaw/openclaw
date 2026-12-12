import { Show } from "solid-js";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { t } from "../../lib/reactive/i18n.ts";

export function BackfillNotices(props: { hasLegacyMatches?: boolean; truncated?: boolean }) {
  return (
    <>
      <Show when={props.hasLegacyMatches}>
        <InlineAlert tone="warning">{t("memoryImport.backfill.legacyMatches")}</InlineAlert>
      </Show>
      <Show when={props.truncated}>
        <InlineAlert tone="warning">{t("memoryImport.backfill.previewTruncated")}</InlineAlert>
      </Show>
    </>
  );
}
