import { SettingsNavRow, SettingsSection } from "../../components/solid/settings-ui.tsx";
import { t } from "../../lib/reactive/i18n.ts";

export type HowToStartAnswer = "subscription" | "api-key";

export function HowToStart(props: {
  freeProvider: string;
  onAnswer: (answer: HowToStartAnswer) => void;
  onStartFree: () => void;
  onDiscover: () => void;
}) {
  return (
    <div class="model-providers__start" data-models-how-to-start>
      <SettingsSection title={t("modelProviders.start.title")}>
        <SettingsNavRow
          title={t("modelProviders.start.subscription")}
          description={t("modelProviders.start.subscriptionHint")}
          onClick={() => props.onAnswer("subscription")}
        />
        <SettingsNavRow
          title={t("modelProviders.start.free")}
          description={t("modelProviders.start.freeHint", { provider: props.freeProvider })}
          onClick={() => props.onStartFree()}
        />
        <SettingsNavRow
          title={t("modelProviders.start.apiKey")}
          description={t("modelProviders.start.apiKeyHint")}
          onClick={() => props.onAnswer("api-key")}
        />
        <SettingsNavRow
          title={t("modelProviders.start.local")}
          description={t("modelProviders.start.localHint")}
          onClick={() => props.onDiscover()}
        />
      </SettingsSection>
    </div>
  );
}
