import { t } from "./i18n/index.js";
import type { WizardPrompter } from "./prompts.js";

/** Starting free again can check the account it already saved or sign in to another one. */
export async function promptCheckSavedFreeSignIn(
  prompter: Pick<WizardPrompter, "select">,
  params: { provider: string; account?: string },
): Promise<boolean> {
  const answer = await prompter.select<"saved" | "new">({
    message: t("wizard.guided.savedFreeSignIn", { provider: params.provider }),
    options: [
      {
        value: "saved",
        label: params.account
          ? t("wizard.guided.savedFreeSignInCheckNamed", { account: params.account })
          : t("wizard.guided.savedFreeSignInCheck"),
      },
      { value: "new", label: t("wizard.guided.savedFreeSignInNew") },
    ],
    initialValue: "saved",
  });
  return answer === "saved";
}
