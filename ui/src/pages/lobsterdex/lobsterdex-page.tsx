import { createMemo, For, onSettled, Show } from "solid-js";
import "../../styles/settings.css";
import { pathForRoute } from "../../app-route-paths.ts";
import type { getLobsterdexEntries } from "../../components/lobster-dex.ts";
import { LobsterSvg } from "../../components/lobster-pet-artwork.tsx";
import { canonicalLobsterLook, lobsterLookStyle } from "../../components/lobster-pet-identity.ts";
import { LOBSTER_PALETTE_LORE, lobsterPaletteName } from "../../components/lobster-pet-lore.ts";
import { LOBSTER_PET_PALETTES } from "../../components/lobster-pet-palettes.ts";
import { SettingsPage, SettingsPageHeader } from "../../components/solid/settings-ui.tsx";
import { SettingsWorkspace } from "../../components/solid/settings-workspace.tsx";
import { registerPreferencesEnglish } from "../../i18n/locales/en-preferences.ts";
import { registerRouteSubtitlesEnglish } from "../../i18n/locales/en-route-subtitles.ts";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { projectLobsterdex } from "../../lib/reactive/events-browser.ts";
import { registerEnglishCatalog, t, getLocale } from "../../lib/reactive/i18n.ts";
import "../../styles/lobsterdex.css";
import { listen } from "../../lib/reactive/listener.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";

registerRouteSubtitlesEnglish();

registerEnglishCatalog(registerPreferencesEnglish);

function formatLobsterdexDate(timestamp: number): string {
  return new Date(timestamp).toLocaleDateString(getLocale());
}

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-lobsterdex-page": HTMLAttributes<HTMLElement>;
    }
  }
}

export function LobsterdexPage() {
  let host!: HTMLElement;
  const cards = new Map<string, HTMLElement>();
  const context = useApplication();
  const branding = createMemo(() =>
    projectOwner(context.theme, (theme) => theme.branding, Object.is),
  );
  const entries = projectLobsterdex();
  const seenCount = createMemo(
    () => LOBSTER_PET_PALETTES.filter((palette) => entries.read().has(palette.id)).length,
  );
  const countLabel = (count: number) =>
    t("quickSettings.appearance.lobsterdexSeen", {
      seen: String(count),
      total: String(LOBSTER_PET_PALETTES.length),
    });
  onSettled(() => {
    const card = cards.get(location.hash);
    if (!card || !host.contains(card)) {
      return undefined;
    }
    const clearHighlight = (event: AnimationEvent) => {
      if (event.target !== card || event.animationName !== "lobsterdex-card-highlight") {
        return;
      }
      card.classList.remove("lobsterdex-page__card--highlight");
      stopHighlight();
    };
    const stopHighlight = listen(card, "animationend", { handleEvent: clearHighlight });
    card.classList.add("lobsterdex-page__card--highlight");
    let secondFrame = 0;
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => card.scrollIntoView({ block: "center" }));
    });
    return () => {
      cancelAnimationFrame(firstFrame);
      cancelAnimationFrame(secondFrame);
      stopHighlight();
    };
  });

  function LobsterdexView(props: { entries: ReturnType<typeof getLobsterdexEntries> }) {
    return (
      <section class="lobsterdex-page">
        <section class="lobsterdex-page__grid" aria-label={countLabel(seenCount())}>
          <For each={LOBSTER_PET_PALETTES}>
            {(palette) => {
              const look = canonicalLobsterLook(palette);
              const entry = createMemo(() => props.entries.get(palette.id));
              const firstSeen = createMemo(() => {
                const timestamp = entry()?.firstSeenAt;
                return timestamp != null
                  ? t("quickSettings.appearance.lobsterdexCardFirstVisited", {
                      date: formatLobsterdexDate(timestamp),
                    })
                  : null;
              });
              const shinySeen = createMemo(() => {
                const timestamp = entry()?.shinySeenAt;
                return timestamp != null
                  ? t("quickSettings.appearance.lobsterdexCardShinySeen", {
                      date: formatLobsterdexDate(timestamp),
                    })
                  : null;
              });
              return (
                <article
                  id={`lobsterdex-${palette.id}`}
                  ref={(element) => cards.set(`#lobsterdex-${palette.id}`, element)}
                  class={["lobsterdex-page__card", { "lobsterdex-page__card--unseen": !entry() }]}
                >
                  <div
                    class={[
                      "lobsterdex-page__sprite",
                      "lobster-pet",
                      `lobster-pet--palette-${palette.id}`,
                      { "lobsterdex__mini--unseen": !entry() },
                    ]}
                    style={lobsterLookStyle(look)}
                  >
                    <LobsterSvg look={look} standalone />
                    {entry()?.shinySeenAt != null && (
                      <span class="lobsterdex__mini-star lobsterdex-page__star" aria-hidden="true">
                        ✦
                      </span>
                    )}
                  </div>
                  <h3>{entry() ? (entry()?.name ?? lobsterPaletteName(palette.id)) : "?"}</h3>
                  <p class="lobsterdex-page__lore">
                    {entry()
                      ? LOBSTER_PALETTE_LORE[palette.id].flavor
                      : LOBSTER_PALETTE_LORE[palette.id].hint}
                  </p>
                  <div class="lobsterdex-page__dates">
                    {firstSeen() && (
                      <p class="lobsterdex-page__date">
                        <time>{firstSeen()}</time>
                      </p>
                    )}
                    {shinySeen() && (
                      <p class="lobsterdex-page__date">
                        <time>{shinySeen()}</time>
                      </p>
                    )}
                  </div>
                </article>
              );
            }}
          </For>
        </section>
      </section>
    );
  }

  return (
    <openclaw-lobsterdex-page ref={(element) => (host = element)}>
      <SettingsPageHeader
        title={t("tabs.lobsterdex")}
        subtitle={branding().read().lobsterdex ? t("subtitles.lobsterdex") : undefined}
        actions={
          <Show when={branding().read().lobsterdex}>
            <span
              class={[
                "lobsterdex-page__count",
                "state-stack",
                { "lobsterdex-page__count--complete": seenCount() === LOBSTER_PET_PALETTES.length },
              ]}
            >
              <span aria-hidden="true">{countLabel(LOBSTER_PET_PALETTES.length)}</span>
              <span>{countLabel(seenCount())}</span>
            </span>
          </Show>
        }
      />
      <SettingsWorkspace>
        <SettingsPage wide>
          {branding().read().lobsterdex ? (
            <LobsterdexView entries={entries.read()} />
          ) : (
            <section class="settings-section" role="status">
              <p>{t("quickSettings.appearance.lobsterdexThemeHidden")}</p>
              <a
                class="btn btn--sm"
                href={pathForRoute("appearance", context.basePath)}
                onClick={(event) =>
                  handleNavigationClick(event, () => context.navigate("appearance"))
                }
              >
                {t("tabs.appearance")}
              </a>
            </section>
          )}
        </SettingsPage>
      </SettingsWorkspace>
    </openclaw-lobsterdex-page>
  );
}
