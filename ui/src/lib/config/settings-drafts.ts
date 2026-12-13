/** Edits that must stay separate from autosaved config until the user chooses Save. */
export class SettingsDrafts<T> {
  edits: Readonly<Partial<Record<string, T>>> = {};
  bases: Readonly<Partial<Record<string, T>>> = {};

  constructor(private readonly publish: () => void) {}

  replace(key: string, value?: T, base?: T) {
    this.edits = replaceEntry(this.edits, key, value);
    this.bases = replaceEntry(this.bases, key, base);
    this.publish();
  }

  clear() {
    this.edits = {};
    this.bases = {};
    this.publish();
  }
}

function replaceEntry<T>(entries: Readonly<Partial<Record<string, T>>>, key: string, value?: T) {
  if (value !== undefined) {
    return { ...entries, [key]: value };
  }
  const { [key]: _removed, ...others } = entries;
  return others;
}

export function settingsDraftFor<T>(entries: Readonly<Partial<Record<string, T>>>, key: string) {
  return Object.hasOwn(entries, key) ? entries[key] : undefined;
}
