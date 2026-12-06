import { t } from "../../lib/reactive/i18n.ts";
import type { IdentityChange } from "./profile-state.ts";

export function ProfileAvatarPicker(props: {
  busy: IdentityChange["kind"] | "loading" | null;
  onChoose: () => void;
}) {
  return (
    <button
      type="button"
      class="btn btn--sm"
      disabled={props.busy !== null}
      onClick={() => props.onChoose()}
    >
      {t(
        props.busy === "avatar"
          ? "profilePage.identity.processingAvatar"
          : props.busy === "loading"
            ? "common.loading"
            : props.busy
              ? "common.saving"
              : "profilePage.identity.chooseAvatar",
      )}
    </button>
  );
}
