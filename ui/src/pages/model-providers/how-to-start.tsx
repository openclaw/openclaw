import { SettingsNavRow, SettingsSection } from "../../components/solid/settings-ui.tsx";
import { t } from "../../lib/reactive/i18n.ts";

export type HowToStartAnswer = "subscription" | "api-key";

export function HowToStart(props: {
  freeProvider: string;
  freeDisabled: boolean;
  discoverDisabled: boolean;
  onAnswer: (answer: HowToStartAnswer) => void;
  onStartFree: () => void;
  onDiscover: () => void;
}) {
  return (
    <div data-models-how-to-start>
      <SettingsSection
        title={
          <span
            style={{
              "font-size": "var(--control-ui-text-lg)",
              "letter-spacing": "0",
              "text-transform": "none",
            }}
          >
            {t("modelProviders.start.title")}
          </span>
        }
      >
        <SettingsNavRow
          info
          title={t("modelProviders.start.subscription")}
          description={t("modelProviders.start.subscriptionHint")}
          disabled={props.freeDisabled}
          onClick={() => props.onAnswer("subscription")}
        />
        <SettingsNavRow
          info
          title={t("modelProviders.start.free")}
          description={t("modelProviders.start.freeHint", { provider: props.freeProvider })}
          disabled={props.freeDisabled}
          onClick={() => props.onStartFree()}
        />
        <SettingsNavRow
          info
          title={t("modelProviders.start.apiKey")}
          description={t("modelProviders.start.apiKeyHint")}
          disabled={props.freeDisabled}
          onClick={() => props.onAnswer("api-key")}
        />
        <SettingsNavRow
          info
          title={t("modelProviders.start.local")}
          description={t("modelProviders.start.localHint")}
          disabled={props.discoverDisabled}
          onClick={() => props.onDiscover()}
        />
      </SettingsSection>
    </div>
  );
}
