export type ControlUiSettingEntry = {
  readonly label: string;
  readonly within?: string;
  readonly section?: string;
};

export type ControlUiSettingsPage<Ids extends string = string> = {
  readonly path: string;
  readonly title: string;
  readonly agent?: true;
  readonly agentPanel?: string;
  readonly role?: true;
  readonly settings: { readonly [Id in Ids]: ControlUiSettingEntry };
};

export function defineSettingsPage<const Ids extends string>(
  page: ControlUiSettingsPage<Ids>,
): ControlUiSettingsPage<Ids> {
  return page;
}
