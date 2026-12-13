import { createSignal, createUniqueId, onSettled, Show } from "solid-js";
import { inferControlUiPublicAssetPath } from "../../app/public-assets.ts";
import { buildExternalLinkRel, EXTERNAL_LINK_TARGET } from "../../lib/external-link.ts";
import { COMMUNITY_DISCORD_URL } from "../../lib/product-links.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { showToast } from "../../lib/toast.ts";
import {
  COMMUNITY_INVITE_KEY,
  dismissCommunityInvite,
  isCommunityInviteEligible,
} from "../community-invite-state.ts";
import { BrandIcon, Icon } from "./icon.tsx";
import "../../styles/community-invite-card.css";

declare module "@solidjs/web" {
  namespace JSX {
    interface ImgHTMLAttributes<T> extends HTMLAttributes<T> {
      // Pinterest documents this nonstandard per-image saving opt-out.
      nopin?: "nopin";
    }
  }
}

export function SidebarCommunityInvite(props: { onDismiss: () => void; mode: "light" | "dark" }) {
  const [eligible, setEligible] = createSignal(isCommunityInviteEligible());
  const titleId = createUniqueId();
  onSettled(() =>
    listen(window, "storage", (event) => {
      if (event.key === COMMUNITY_INVITE_KEY || event.key === null) {
        setEligible(isCommunityInviteEligible());
      }
    }),
  );
  const dismiss = () => {
    const result = dismissCommunityInvite();
    setEligible(false);
    props.onDismiss();
    if (!result.ok) {
      showToast({ severity: "error", message: t("communityInvite.dismissFailed") });
    }
  };
  return (
    <Show when={eligible()}>
      <div class="community-invite-card">
        <aside class="invite" role="complementary" aria-labelledby={titleId}>
          <div class="invite__header">
            <img
              class="invite__art"
              src={inferControlUiPublicAssetPath(
                `community-art/community-invite-${props.mode}.webp`,
              )}
              alt=""
              nopin="nopin"
              data-pin-nopin="true"
              width="1024"
              height="512"
              loading="lazy"
              decoding="async"
            />
            <div class="invite__marks" dir="ltr" aria-hidden="true">
              <BrandIcon name="discord" />
            </div>
            <button
              class="invite__close"
              type="button"
              aria-label={t("communityInvite.dismissForever")}
              onClick={dismiss}
            >
              <Icon name="x" />
            </button>
          </div>
          <div class="invite__body">
            <h2 class="invite__title" id={titleId}>
              {t("communityInvite.title")}
            </h2>
            <p class="invite__text">{t("communityInvite.body")}</p>
            <div class="invite__links" dir="ltr">
              <a
                class="invite__cta"
                href={COMMUNITY_DISCORD_URL}
                target={EXTERNAL_LINK_TARGET}
                rel={buildExternalLinkRel()}
              >
                <BrandIcon name="discord" />
                <span>{t("communityInvite.joinDiscord")}</span>
              </a>
            </div>
          </div>
        </aside>
      </div>
    </Show>
  );
}
