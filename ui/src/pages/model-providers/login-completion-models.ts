import type { ModelCatalogEntry } from "../../api/types.ts";
import { canonicalModelAuthProviderId } from "../../lib/model-auth.ts";
import type { ModelCatalogPresentation } from "../../lib/model-catalog-store.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { modelCatalogRef } from "./data.ts";

export function verifiedStarterModel(
  catalog: ModelCatalogPresentation,
  ref: string,
  authProviderId: string | undefined,
  verifiedName: string | undefined,
  free: boolean,
): ModelCatalogEntry | undefined {
  const slash = ref.indexOf("/");
  const provider = ref.slice(0, slash);
  const id = ref.slice(slash + 1);
  const known = catalog.models.find((model) => modelCatalogRef(model) === ref);
  // A free start keeps the model it verified: the provider's recommended model can cost money.
  const recommended =
    !free &&
    !catalog.retired &&
    catalog.models.find(
      (model) =>
        canonicalModelAuthProviderId(model.provider) === authProviderId &&
        model.available === true &&
        model.manualSelectionAllowed !== false &&
        model.recommended === true,
    );
  // Without a name yet, a free start still keeps its model: the picker would suggest a paid one.
  const name = verifiedName ?? known?.name ?? (free ? id : undefined);
  return recommended
    ? { provider: recommended.provider, id: recommended.id, name: recommended.name }
    : name
      ? { provider, id, name }
      : undefined;
}

export function createProviderModelSelection(options: {
  canChoose: () => boolean;
  getModel: () => ModelCatalogEntry | undefined;
  setModel: (model: ModelCatalogEntry | undefined) => void;
  notify: () => void;
}) {
  let models: ModelCatalogEntry[] = [];
  let choosing = false;
  let requested = false;
  const label = () => t("modelSetup.nativeModels.choose");
  const select = (model: ModelCatalogEntry | undefined) => {
    options.setModel(model);
    options.notify();
  };

  return {
    get choosing() {
      return choosing;
    },
    /** The user opened the picker, so focus follows it. */
    get requested() {
      return requested;
    },
    updateCatalog(
      catalogModels: readonly ModelCatalogEntry[],
      authProviderId: string | undefined,
      activating: boolean,
      verifiedModelRef: string | undefined,
      free: boolean,
    ) {
      const available = (model: ModelCatalogEntry) =>
        canonicalModelAuthProviderId(model.provider) === authProviderId &&
        model.available === true &&
        model.manualSelectionAllowed !== false;
      const selected = options.getModel();
      if (authProviderId && !activating) {
        models = catalogModels.filter(available);
        let retained =
          selected && models.find((model) => modelCatalogRef(model) === modelCatalogRef(selected));
        // A free start works even if this list omits its model, and the list may only have paid ones.
        if (free && selected && !retained) {
          retained = selected;
          models = [selected, ...models];
        }
        // The dialog already offers a chat with this model. Add the picker beside that
        // button instead of swapping the button's action under the pointer.
        choosing ||= Boolean(retained);
        select(retained);
        return;
      }
      select(
        selected
          ? (catalogModels.find((model) => modelCatalogRef(model) === modelCatalogRef(selected)) ??
              selected)
          : (catalogModels.find((model) => available(model) && model.recommended === true) ??
              catalogModels.find(
                (model) => available(model) && modelCatalogRef(model) === verifiedModelRef,
              )),
      );
    },
    clear() {
      models = [];
      choosing = false;
      requested = false;
    },
    action() {
      return models.length && !choosing
        ? {
            label: label(),
            onClick: () => {
              if (!options.canChoose() || !models.length) {
                return;
              }
              choosing = true;
              requested = true;
              select(models.find((model) => model.recommended) ?? models[0]);
            },
          }
        : undefined;
    },
    picker() {
      if (!choosing || !models.length) {
        return undefined;
      }
      const selected = options.getModel();
      return {
        label: label(),
        value: selected ? modelCatalogRef(selected) : "",
        options: models.map((model) => ({
          value: modelCatalogRef(model),
          label: model.name,
          provider: model.provider,
        })),
        disabled: !options.canChoose(),
        onChange: (value: string) => {
          if (options.canChoose()) {
            select(models.find((model) => modelCatalogRef(model) === value));
          }
        },
      };
    },
  };
}
