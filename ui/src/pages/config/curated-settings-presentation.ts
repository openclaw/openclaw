export type CuratedSettingsDefault =
  | string
  | number
  | boolean
  | {
      scope: "document" | "section";
      path: readonly string[];
      fallbackKey: string;
    };

export type CuratedSettingsField = {
  path: readonly string[];
  labelKey: string;
  helpKey: string;
} & (
  | { kind: "text"; displayDefault: CuratedSettingsDefault }
  | {
      kind: "model";
      displayDefault: CuratedSettingsDefault;
      placeholderKey: string;
      customLabelKey: string;
    }
  | {
      kind: "number";
      displayDefault: number;
      bounds: { integer: boolean; min: number; max?: number };
    }
  | { kind: "toggle"; displayDefault: boolean }
  | {
      kind: "segmented";
      displayDefault: string;
      options: readonly { value: string; labelKey: string }[];
    }
);

export type CuratedSettingsDisclosure = {
  titleKey: string;
  descriptionKey: string;
  fields: readonly CuratedSettingsField[];
};

export type CuratedSettingsPresentation = {
  id: string;
  presentationOwner: string;
  configPath: readonly (string | { parameter: string })[];
  intro: { messageKey: string; url: string };
  unsupported: { titleKey: string; rowTitleKey: string; descriptionKey: string };
  sections: readonly {
    titleKey: string;
    descriptionKey?: string;
    fields?: readonly CuratedSettingsField[];
    disclosures?: readonly CuratedSettingsDisclosure[];
  }[];
};

const presentations = import.meta.glob<CuratedSettingsPresentation>(
  "../../../../extensions/*/control-ui.settings-presentation.json",
  { eager: true, import: "default" },
);

export function curatedSettingsPresentation(id: string): CuratedSettingsPresentation {
  const presentation = Object.values(presentations).find((item) => item.id === id);
  if (!presentation) {
    throw new Error(`Missing bundled settings presentation: ${id}`);
  }
  return presentation;
}

export function curatedSettingsConfigPath(
  presentation: CuratedSettingsPresentation,
  parameters: Readonly<Record<string, string>>,
): string[] {
  return presentation.configPath.map((part) => {
    if (typeof part === "string") {
      return part;
    }
    const value = parameters[part.parameter];
    if (value === undefined) {
      throw new Error(`Missing settings presentation parameter: ${part.parameter}`);
    }
    return value;
  });
}
