import type { JSX } from "@solidjs/web";
import { isSensitiveConfigPath } from "../../../src/config/sensitive-paths.js";
import type { ConfigUiHints } from "../api/types.ts";
import {
  hintForPath,
  isSensitiveLeafValue,
  pathKey,
  type JsonSchema,
} from "../lib/config-form-utils.ts";
import type { ConfigSecretFields } from "../lib/config/config-secret-fields.ts";

export type ConfigFormProps = {
  schema: JsonSchema | null;
  uiHints: ConfigUiHints;
  value: Record<string, unknown> | null;
  rawAvailable?: boolean;
  /** Names already on screen, such as the active tab; a heading they open with is dropped. */
  repeatedHeadings?: ReadonlyArray<string | undefined>;
  /** Switches this page to its Raw tab; absent where the page has none. */
  onOpenRaw?: () => void;
  disabled?: boolean;
  unsupportedPaths?: string[];
  searchQuery?: string;
  activeSection?: string | null;
  activeSubsection?: string | null;
  alphabeticalSections?: boolean;
  showAdvanced?: boolean;
  forceAdvancedSection?: string | null;
  onShowAdvanced: () => void;
  onHideAdvanced?: () => void;
  sectionActions?: JSX.Element;
  showSectionDocs?: boolean;
  /** Replaces the section's own heading and description. */
  sectionTitle?: string;
  sectionPrelude?: JSX.Element;
  /**
   * Sections a curated page has already explained: its own title, no tier split, and
   * each group of settings closed until opened.
   */
  curatedSections?: Readonly<
    Record<
      string,
      {
        label: JSX.Element;
        summarizeObject?: (path: Array<string | number>, value: unknown) => JSX.Element;
      }
    >
  >;
  embedded?: boolean;
  progressive?: boolean;
  revealSensitive?: boolean;
  maskSensitive?: boolean;
  isSensitivePathRevealed?: (path: Array<string | number>) => boolean;
  onToggleSensitivePath?: (path: Array<string | number>) => void;
  secretFields?: ConfigSecretFields;
  onPatch: (path: Array<string | number>, value: unknown) => void;
  onRemove?: (path: Array<string | number>) => void;
};

export type ConfigTierGroupsProps = {
  schema: JsonSchema;
  path: Array<string | number>;
  hints: ConfigUiHints;
  linkedSetting?: string | null;
  revealAdvanced: boolean;
  onShowAdvanced: () => void;
  onHideAdvanced?: () => void;
  renderTier: (node: () => JsonSchema) => JSX.Element;
  commonPrelude?: JSX.Element;
  /** Show both tiers in one group, with no Advanced disclosure between them. */
  flat?: boolean;
};

export {
  hintForPath,
  humanize,
  localizedHintForPath,
  pathKey,
  schemaMayAcceptString,
  schemaType,
  type JsonSchema,
} from "../lib/config-form-utils.ts";

export function configFieldId(path: Array<string | number>, suffix: string): string {
  const key =
    path.length === 0
      ? "root"
      : path
          .map((segment) => {
            const value = String(segment);
            let encoded = "";
            for (let index = 0; index < value.length; index += 1) {
              encoded += value.charCodeAt(index).toString(16).padStart(4, "0");
            }
            const type = typeof segment === "number" ? "n" : "s";
            return `${type}${value.length}-${encoded}`;
          })
          .join("_");
  return `config-field-${key}-${suffix}`;
}

const MAX_SENSITIVE_SCAN_DEPTH = 64;
const MAX_SENSITIVE_SCAN_NODES = 20_000;

export function hasSensitiveConfigData(
  value: unknown,
  path: Array<string | number>,
  hints: ConfigUiHints,
): boolean {
  return countSensitiveConfigValuesInner(value, path, hints, { visited: 0 }, 0, 1) > 0;
}

export function countSensitiveConfigValues(
  value: unknown,
  path: Array<string | number>,
  hints: ConfigUiHints,
): number {
  return countSensitiveConfigValuesInner(value, path, hints, { visited: 0 }, 0, Infinity);
}

function countSensitiveConfigValuesInner(
  value: unknown,
  path: Array<string | number>,
  hints: ConfigUiHints,
  scan: {
    visited: number;
  },
  depth: number,
  limit: number,
): number {
  if (depth > MAX_SENSITIVE_SCAN_DEPTH || ++scan.visited > MAX_SENSITIVE_SCAN_NODES) {
    return 1;
  }

  if (value == null) {
    return 0;
  }

  const key = pathKey(path);
  const hint = hintForPath(path, hints);
  const pathIsSensitive = hint?.sensitive || isSensitiveConfigPath(key);

  if (pathIsSensitive && isSensitiveLeafValue(value)) {
    return 1;
  }

  let count = 0;
  const visit = (childValue: unknown, childKey: string | number): boolean => {
    count += countSensitiveConfigValuesInner(
      childValue,
      [...path, childKey],
      hints,
      scan,
      depth + 1,
      limit - count,
    );
    return count >= limit;
  };
  if (Array.isArray(value)) {
    value.some(visit);
  } else if (typeof value === "object") {
    Object.entries(value).some(([childKey, childValue]) => visit(childValue, childKey));
  }
  return count;
}
