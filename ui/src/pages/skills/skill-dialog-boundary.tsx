import type { JSX } from "@solidjs/web";
import { t } from "../../lib/reactive/i18n.ts";
import { SkillLazyBoundary } from "./skill-page-boundary.tsx";

export function SkillDialogBoundary(props: {
  onClose: () => void;
  closeDisabled?: boolean;
  children: JSX.Element;
}) {
  return (
    <SkillLazyBoundary
      dismissLabel={t("common.close")}
      onDismiss={() => props.onClose()}
      dismissDisabled={props.closeDisabled}
      loadingFallback={
        <p class="muted" role="status">
          {t("common.loading")}{" "}
          <button class="btn" disabled={props.closeDisabled} onClick={() => props.onClose()}>
            {t("common.close")}
          </button>
        </p>
      }
    >
      {props.children}
    </SkillLazyBoundary>
  );
}
