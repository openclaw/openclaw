import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { decodeXml } from "../src/shared/xml.ts";
import { selectDeterministicTranslation } from "./android-app-i18n.ts";
import { compareAscii as compareCodeUnits } from "./lib/canonical-json.mjs";
import {
  type NativeI18nInventoryEntry,
  parseNativeI18nInventory,
} from "./native-i18n-inventory.ts";
import { NATIVE_I18N_LOCALES } from "./native-i18n-locales.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const REQUIRED_LOCALES = ["en", ...NATIVE_I18N_LOCALES];
const FORMAT_RE = /%(?:%|(?:\d+\$)?(?:lld|ld|[@a-z]))/giu;
const INFLECTED_COUNT_INTERPOLATION_RE = /\\\([A-Za-z_][A-Za-z0-9_]*\)/gu;
const INFLECTED_COUNT_INTERPOLATION_EXACT_RE = /^\\\([A-Za-z_][A-Za-z0-9_]*\)$/u;
const INFLECTED_COUNT_SEGMENT_RE =
  /\^\[[^\]]*\\\([A-Za-z_][A-Za-z0-9_]*\)[^\]]*\]\(inflect: true\)/gu;
const INFLECTED_COUNT_MARKER = "](inflect: true)";
const IOS_CATALOG_PATH = "apps/ios/Resources/Localizable.xcstrings";
const MACOS_CATALOG_PATH = "apps/macos/Sources/OpenClaw/Resources/Localizable.xcstrings";
const MACOS_INFO_PLIST_PATH = "apps/macos/Sources/OpenClaw/Resources/Info.plist";
const NATIVE_SOURCE_PATH = "apps/.i18n/native-source.json";
const NATIVE_TRANSLATIONS_DIR = "apps/.i18n/native";
const SHARED_CHAT_UI_SOURCE_PREFIX = "apps/shared/OpenClawKit/Sources/OpenClawChatUI/";
const SHARED_GATEWAY_DISCOVERY_STATUS_SOURCE =
  "apps/shared/OpenClawKit/Sources/OpenClawKit/GatewayDiscoveryStatusText.swift";
const IOS_SOURCE_PREFIXES = [
  "apps/ios/",
  SHARED_CHAT_UI_SOURCE_PREFIX,
  "apps/shared/OpenClawKit/Sources/OpenClawKit/",
] as const;
const IOS_CATALOG_EXCLUSIONS = new Set([
  // Product names and preview-only single-character fixtures are intentionally verbatim.
  "OpenClaw",
  "z",
]);
const MACOS_SOURCE_PREFIXES = [
  "apps/macos/Sources/OpenClaw/",
  SHARED_CHAT_UI_SOURCE_PREFIX,
  SHARED_GATEWAY_DISCOVERY_STATUS_SOURCE,
] as const;
const MACOS_CATALOG_EXCLUSIONS = new Set([
  // Product names are intentionally verbatim.
  "OpenClaw",
]);
const IOS_INFO_PLIST_TARGETS = [
  {
    outputRoot: "apps/ios/Sources",
    sourcePath: "apps/ios/Sources/Info.plist",
  },
  {
    outputRoot: "apps/ios/WatchApp",
    sourcePath: "apps/ios/WatchApp/Info.plist",
  },
  {
    outputRoot: "apps/ios/ShareExtension",
    sourcePath: "apps/ios/ShareExtension/Info.plist",
  },
  {
    outputRoot: "apps/ios/ActivityWidget",
    sourcePath: "apps/ios/ActivityWidget/Info.plist",
  },
] as const;
const INFO_PLIST_LOCALIZABLE_KEYS = new Set(["NSScreenCaptureDescription"]);
const AMBIGUOUS_RUNTIME_INTERPOLATIONS = [
  {
    label: "interpolated localized resource",
    pattern:
      /(?:\bString\s*\(\s*localized:|\bAttributedString\s*\(\s*localized:|\bLocalizedString(?:Key|Resource)\s*\(|(?:\b[A-Za-z_]\w*)?\.localized(?:Format)?\s*\()\s*"((?:\\.|[^"\\])*)"/gu,
    allowsInflection: true,
  },
  {
    label: "interpolated multiline localized resource",
    pattern:
      /\b(?:String\s*\(\s*localized:|AttributedString\s*\(\s*localized:|LocalizedString(?:Key|Resource)\s*\()\s*"""([\s\S]*?)"""/gu,
    allowsInflection: true,
  },
  {
    label: "interpolated SwiftUI text literal",
    pattern:
      /\b(?:Text|Label|Button|TextField|SecureField|Picker|Section|LabeledContent|Toggle|Menu|ShareLink|Link|TextEditor|ProgressView|Gauge|DisclosureGroup|ControlGroup|DatePicker|Stepper)\s*\(\s*"((?:\\.|[^"\\])*)"/gu,
    allowsInflection: false,
  },
  {
    label: "interpolated multiline SwiftUI text literal",
    pattern:
      /\b(?:Text|Label|Button|TextField|SecureField|Picker|Section|LabeledContent|Toggle|Menu|ShareLink|Link|TextEditor|ProgressView|Gauge|DisclosureGroup|ControlGroup|DatePicker|Stepper)\s*\(\s*"""([\s\S]*?)"""/gu,
    allowsInflection: false,
  },
  {
    label: "interpolated multiline SwiftUI modifier literal",
    pattern:
      /\.(?:accessibilityLabel|accessibilityHint|alert|confirmationDialog|help|navigationTitle)\s*\(\s*"""([\s\S]*?)"""/gu,
    allowsInflection: false,
  },
  {
    label: "interpolated SwiftUI modifier literal",
    pattern:
      /\.(?:accessibilityLabel|accessibilityHint|alert|confirmationDialog|help|navigationTitle)\s*\(\s*"((?:\\.|[^"\\])*)"/gu,
    allowsInflection: false,
  },
  {
    label: "interpolated accessibility model literal",
    pattern: /\baccessibilityLabel\s*:\s*"((?:\\.|[^"\\])*)"/gu,
    allowsInflection: false,
  },
] as const;

export function findAmbiguousRuntimeInterpolations(source: string): string[] {
  const violations: string[] = [];
  for (const { label, pattern, allowsInflection } of AMBIGUOUS_RUNTIME_INTERPOLATIONS) {
    pattern.lastIndex = 0;
    for (const match of source.matchAll(pattern)) {
      const literal = match[1] ?? "";
      if (!literal.includes("\\(") || (allowsInflection && isInflectedCountSource(literal))) {
        continue;
      }
      violations.push(label);
      break;
    }
  }
  return violations;
}
const APPLE_LOCALE_DIRECTORIES: Record<string, string> = {
  "ja-JP": "ja",
  "zh-CN": "zh-Hans",
  "zh-TW": "zh-Hant",
};
const LOCALIZED_WRAPPER_CONTRACTS: Record<string, readonly string[]> = {
  "apps/macos/Sources/OpenClaw/DashboardGatewayCatalog.swift": [
    'String(localized: "This Gateway cannot be set as primary.")',
    'localized: "This Gateway setup information is invalid or expired.',
    'String(localized: "Could Not Change Primary Gateway")',
    'String(localized: "an unencrypted private-network connection")',
    'String(localized: "Change the primary Gateway?")',
    'format: String(localized: "Connect the Mac app directly to %@ using %@?")',
  ],
  "apps/macos/Sources/OpenClaw/DashboardWindowController+Gateways.swift": [
    'format: String(localized: "Set %@ as primary?")',
    'localized: "This changes the Mac app',
    'alert.addButton(withTitle: String(localized: "Set as Primary"))',
    'alert.addButton(withTitle: String(localized: "Change Gateway"))',
    'alert.addButton(withTitle: String(localized: "Cancel"))',
  ],
  "apps/macos/Sources/OpenClaw/DeviceSettingsPanels.swift": [
    'String(localized: "Quick Chat shortcut")',
    'String(localized: "Microphone Test")',
    'Button("Done")',
  ],
  "apps/macos/Sources/OpenClaw/DeviceMicrophonePanel.swift": [
    'String(localized: "Stopped")',
    'String(localized: "Timeout: no trigger heard")',
    "Text(verbatim: meterError)",
  ],
  "apps/ios/Sources/Design/OpenClawProComponents.swift": [
    "enum OpenClawTextValue: ExpressibleByStringLiteral",
    "struct OpenClawNoticeBanner: View {\n    let icon: String\n    let title: OpenClawTextValue\n    let message: OpenClawTextValue",
    "struct OpenClawAdaptiveHeaderRow<Leading: View, Accessory: View>: View {\n    let title: OpenClawTextValue\n    let subtitle: OpenClawTextValue?",
    "struct OpenClawStatusBadge: View {\n    @Environment(\\.colorScheme) private var colorScheme\n    let label: OpenClawTextValue",
  ],
  "apps/ios/Sources/Design/SettingsProTabSupport.swift": [
    "struct SettingsDetailRow: View {\n    let label: OpenClawTextValue\n    let value: OpenClawTextValue",
    "init(_ label: OpenClawTextValue, value: OpenClawTextValue)",
    "self.label.text",
    "self.value.text",
    "struct SettingsDescriptionRow<Trailing: View>: View {\n    let label: OpenClawTextValue\n    let description: OpenClawTextValue",
    "self.description.text",
    "struct SettingsSectionTitle: View {\n    private let text: Text\n\n    init(_ title: LocalizedStringKey) {\n        self.text = Text(title)",
    "struct SettingsFootnote: View {\n    private let text: Text\n\n    init(_ title: LocalizedStringKey) {\n        self.text = Text(title)",
    "struct SettingsValueText: View {\n    let value: OpenClawTextValue",
    "struct SettingsApprovalItem: Identifiable {\n    let id: String\n    let icon: String\n    let title: OpenClawTextValue\n    let detail: OpenClawTextValue\n    let priority: OpenClawTextValue",
    "self.item.title.text",
    "self.item.detail.text",
    "self.item.priority.text",
  ],
  "apps/ios/Sources/Design/SettingsProTabActions.swift": [
    "func detailStatusCard(\n        title: OpenClawTextValue,\n        detail: OpenClawTextValue,\n        value: OpenClawTextValue,\n        header: LocalizedStringKey)",
    "pendingApproval.commandPreview.map(OpenClawTextValue.verbatim)",
    'format: String(localized: "Agent: %@")',
  ],
  "apps/ios/Sources/Design/SettingsProTabSections.swift": [
    "func settingsListRow(\n        icon: String,\n        title: LocalizedStringKey",
    "func aboutLinkRow(title: LocalizedStringKey",
    "func gatewaySecureField(\n        _ title: LocalizedStringKey",
    "func settingsToggle(\n        _ title: LocalizedStringKey",
    "SettingsInputRow(title)",
    ".accessibilityLabel(Text(title))",
  ],
  "apps/ios/Sources/Gateway/GatewayConnectionController+Capabilities.swift": [
    'String(localized: "Secure connection is required for this host.")',
    'String(localized: "Use only on a trusted private network.")',
  ],
  "apps/ios/Sources/Voice/TalkModeManager.swift": [
    'format: String(localized: "Speech error: %@")',
    'format: String(localized: "Speak failed: %@")',
    'self.setStatus(String(localized: "Listening (PTT)"), phase: .listening)',
  ],
  "apps/ios/Sources/Voice/VoiceWakeManager.swift": [
    'format: String(localized: "Recognizer error: %@")',
    'self.statusText = String(localized: "Triggered")',
  ],
  "apps/ios/Sources/Design/CommandCenterTab.swift": ["Text(verbatim: title)"],
  "apps/ios/Sources/Design/CommandCenterSupport.swift": [
    "struct CommandEmptyStateRow: View {\n    let icon: String\n    let title: OpenClawTextValue\n    let detail: OpenClawTextValue",
    "private func actionButton(\n        _ title: OpenClawTextValue",
    "self.actionButton(.verbatim(category)",
  ],
  "apps/ios/Sources/Gateway/GatewayQuickSetupSheet.swift": [
    "fullRowToggle(_ title: LocalizedStringKey",
    "private struct GatewayQuickSetupStatusRow: View {\n    let title: LocalizedStringKey\n    let value: String",
    "Text(LocalizedStringKey(availability.actionTitle))",
    "Text(verbatim: self.message)",
  ],
  "apps/ios/Sources/Gateway/GatewayProblemView.swift": [
    "title: .verbatim(self.problem.localizedTitle)",
    "message: .verbatim(self.problem.localizedMessage)",
    "Text(verbatim: primaryActionTitle)",
  ],
  "apps/ios/Sources/LiveActivity/LiveActivityManager.swift": ["status: .disconnected"],
  "apps/ios/WatchApp/Sources/WatchInboxView.swift": [
    "enum WatchTextValue {\n    case localized(LocalizedStringResource)",
    "private struct WatchFaceHeader: View {\n    let section: WatchTextValue\n    let title: WatchTextValue\n    let subtitle: WatchTextValue",
    "private struct WatchHeroCard: View {\n    let label: WatchTextValue\n    let title: WatchTextValue\n    let subtitle: WatchTextValue",
    "private struct WatchStackCard: View {\n    let label: WatchTextValue\n    let title: WatchTextValue\n    let subtitle: WatchTextValue",
    "private struct WatchDecisionButton: View {\n    let title: LocalizedStringKey",
    'format: String(localized: "Expires in %@")',
    'String(localized: "Pending review")',
    'String(localized: "Review command below")',
    "title: .verbatim(record.approval.commandPreview",
  ],
  "apps/ios/WatchApp/Sources/WatchDirectNode.swift": [
    'private(set) var statusText = String(\n        localized: "Use iPhone Settings to enable direct connection.")',
    'format: String(localized: "Direct connection failed: %@")',
  ],
  "apps/ios/WatchApp/Sources/WatchInboxStore.swift": [
    "WatchAppCommandStatus(command: command, code: .sending)",
    "WatchAppCommandStatus(command: command, code: .sent)",
    "WatchAppCommandStatus(command: command, code: .queued)",
  ],
};
const RAW_LOCALIZATION_BYPASSES: Record<string, readonly string[]> = {
  "apps/macos/Sources/OpenClaw/DashboardGatewayCatalog.swift": [
    '"Could Not Change Primary Gateway",',
  ],
  "apps/macos/Sources/OpenClaw/DashboardWindowController+Gateways.swift": [
    'alert.addButton(withTitle: "Cancel")',
  ],
  "apps/ios/Sources/Design/SettingsProTabSections.swift": [
    "func settingsListRow(\n        icon: String,\n        title: String",
    "func aboutLinkRow(title: String",
    "func gatewayActionButton(\n        title: String",
    "func gatewaySecureField(\n        _ title: String",
    "func settingsToggle(\n        _ title: String",
    ".accessibilityLabel(title)",
  ],
  "apps/ios/Sources/Gateway/GatewayConnectionController+Capabilities.swift": [
    'helperText: "Secure connection is required for this host."',
    'helperText: "Use only on a trusted private network."',
  ],
  "apps/ios/Sources/Voice/TalkModeManager.swift": [
    'self.statusText = "',
    'streamingOwner.terminalStatus = "',
  ],
  "apps/ios/Sources/Voice/VoiceWakeManager.swift": ['self.statusText = "'],
  "apps/ios/Sources/Design/SettingsProTabSupport.swift": [
    "struct SettingsDetailRow: View {\n    let label: LocalizedStringKey\n    let value: String",
    "init(_ label: LocalizedStringKey, value: String)",
    "Text(self.value)",
    "Text(self.item.title)",
    "Text(self.item.detail)",
    "Text(self.item.priority)",
  ],
  "apps/ios/Sources/Design/CommandCenterTab.swift": ["Text(title)"],
  "apps/ios/Sources/Design/CommandCenterSupport.swift": [
    "struct CommandEmptyStateRow: View {\n    let icon: String\n    let title: String",
    "private func actionButton(\n        _ title: String",
  ],
  "apps/ios/Sources/Design/SettingsProTabActions.swift": [
    "func detailStatusCard(\n        icon: String,\n        title: String",
    "func diagnosticCheckRow(\n        icon: String,\n        title: String",
  ],
  "apps/ios/WatchApp/Sources/WatchInboxView.swift": [
    'parts.append("Expires in \\(expiresText)")',
    'return "Expires in <1m"',
    'return "Expires in \\(deltaSeconds / 60)m"',
    'return "Pending review"',
    'return "Review command below"',
    'return "Stop speaking"',
    'return "Cancel voice turn"',
    'return "Start voice turn"',
  ],
  "apps/ios/WatchApp/Sources/WatchDirectNode.swift": [
    'private(set) var statusText = "',
    'self.statusText = "',
  ],
  "apps/ios/WatchApp/Sources/WatchInboxStore.swift": [
    'self.appSnapshotStatusText = "',
    'self.appCommandStatusText = "',
    'self.execApprovals[index].statusText = "',
    'self.replyStatusText = "',
  ],
};

type StringUnit = {
  state?: string;
  value?: string;
};

type CatalogLocalization = Record<string, unknown> & {
  stringUnit?: StringUnit;
};

type CatalogEntry = Record<string, unknown> & {
  localizations?: Record<string, CatalogLocalization>;
};

type Catalog = {
  sourceLanguage?: string;
  strings?: Record<string, CatalogEntry>;
  version?: string;
};

type NativeTranslationArtifact = {
  locale: string;
  translations: Record<string, string>;
  version: number;
};

export type AppleTranslationContradiction = {
  locale: string;
  source: string;
  translations: string[];
};

export type AppleCatalogBuild = {
  catalog: Catalog;
  contradictions: AppleTranslationContradiction[];
};

function formatTokens(value: string): string[] {
  return [...value.matchAll(FORMAT_RE)].map((match) => match[0]).toSorted();
}

export function serializeAppleCatalog(catalog: Catalog): string {
  const topLevelEntries = Object.entries(catalog);
  const lines = ["{"];

  for (const [topLevelIndex, [key, value]] of topLevelEntries.entries()) {
    const comma = topLevelIndex === topLevelEntries.length - 1 ? "" : ",";
    if (key !== "strings" || !value || typeof value !== "object" || Array.isArray(value)) {
      lines.push(`  ${JSON.stringify(key)}: ${JSON.stringify(value)}${comma}`);
      continue;
    }

    const entries = Object.entries(value);
    lines.push(`  ${JSON.stringify(key)}: {`);
    for (const [entryIndex, [entryKey, entry]] of entries.entries()) {
      const entryComma = entryIndex === entries.length - 1 ? "" : ",";
      lines.push(`    ${JSON.stringify(entryKey)}: ${JSON.stringify(entry)}${entryComma}`);
    }
    lines.push(`  }${comma}`);
  }

  lines.push("}", "");
  return lines.join("\n");
}

function parseInfoPlistStrings(source: string): Array<{ key: string; source: string }> {
  return [...source.matchAll(/<key>([^<]+)<\/key>\s*<string>([\s\S]*?)<\/string>/gu)]
    .map((match) => ({
      key: decodeXml(match[1] ?? ""),
      source: decodeXml(match[2] ?? ""),
    }))
    .filter(
      (entry) =>
        entry.key.endsWith("UsageDescription") || INFO_PLIST_LOCALIZABLE_KEYS.has(entry.key),
    );
}

type InfoPlistTranslation = {
  source?: string;
  value: string;
};

function parseStringsFile(source: string): Map<string, InfoPlistTranslation> {
  const values = new Map<string, InfoPlistTranslation>();
  for (const match of source.matchAll(
    /(?:^\/\* OpenClaw source: ("(?:\\.|[^"\\])*") \*\/\n)?^\s*("(?:\\.|[^"\\])*")\s*=\s*("(?:\\.|[^"\\])*");/gmu,
  )) {
    values.set(JSON.parse(match[2] ?? '""') as string, {
      source: match[1] ? (JSON.parse(match[1]) as string) : undefined,
      value: JSON.parse(match[3] ?? '""') as string,
    });
  }
  return values;
}

export function selectInfoPlistTranslation(
  source: string,
  candidates: readonly string[],
  existing?: InfoPlistTranslation,
): string {
  const translatedCandidates = candidates.filter(
    (candidate) => candidate.trim() && candidate.trim() !== source.trim(),
  );
  if (translatedCandidates.length > 0) {
    return selectDeterministicTranslation(source, translatedCandidates);
  }
  return existing?.source === source && existing.value.trim() ? existing.value : source;
}

export function infoPlistTranslationCandidates(
  artifact: NativeTranslationArtifact | undefined,
  sourceId: string,
): string[] {
  const translated = artifact?.translations[sourceId];
  return typeof translated === "string" ? [translated] : [];
}

function infoPlistSourceIds(
  nativeSource: readonly NativeI18nInventoryEntry[],
): Map<string, string> {
  return new Map(
    nativeSource.flatMap((entry) =>
      entry.sites
        .filter((site) => site.kind === "plist-string")
        .map((site) => [[site.path, entry.source].join("\u0000"), entry.id] as const),
    ),
  );
}

function renderInfoPlistStrings(
  sourcePath: string,
  sourceEntries: ReadonlyArray<{ key: string; source: string }>,
  sourceIds: ReadonlyMap<string, string>,
  artifact: NativeTranslationArtifact | undefined,
  existing: ReadonlyMap<string, InfoPlistTranslation> = new Map(),
): string {
  const lines = sourceEntries.map(({ key, source }) => {
    const sourceId = sourceIds.get([sourcePath, source].join("\u0000"));
    if (!sourceId) {
      throw new Error(`missing native InfoPlist source id for ${sourcePath}:${key}`);
    }
    const candidates = infoPlistTranslationCandidates(artifact, sourceId);
    const value = selectInfoPlistTranslation(source, candidates, existing.get(key));
    return [
      `/* OpenClaw source: ${JSON.stringify(source)} */`,
      `${JSON.stringify(key)} = ${JSON.stringify(value)};`,
    ].join("\n");
  });
  return `${lines.join("\n")}\n`;
}

async function readOptionalFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function isAppleCatalogKind(kind: string): boolean {
  return kind === "conditional-branch" || kind.startsWith("ui-");
}

function isAppleCatalogEntry(
  entry: NativeI18nInventoryEntry,
  sourcePrefixes: readonly string[],
  exclusions: ReadonlySet<string>,
): boolean {
  return (
    entry.surface === "apple" &&
    entry.sites.some(
      (site) =>
        sourcePrefixes.some((prefix) => site.path.startsWith(prefix)) &&
        isAppleCatalogKind(site.kind),
    ) &&
    (!entry.source.includes("\\(") || isInflectedCountSource(entry.source)) &&
    !exclusions.has(entry.source)
  );
}

function isInflectedCountSource(value: string): boolean {
  if (!value.includes(INFLECTED_COUNT_MARKER)) {
    return false;
  }
  const interpolations = value.match(/\\\([^)]*\)/gu) ?? [];
  const segments = [...value.matchAll(INFLECTED_COUNT_SEGMENT_RE)];
  return (
    segments.length > 0 &&
    interpolations.length === segments.length &&
    interpolations.every((interpolation) =>
      INFLECTED_COUNT_INTERPOLATION_EXACT_RE.test(interpolation),
    ) &&
    segments.every(
      ([segment]) => (segment.match(INFLECTED_COUNT_INTERPOLATION_RE) ?? []).length === 1,
    )
  );
}

function appleCatalogValue(value: string): string {
  if (!isInflectedCountSource(value)) {
    return value;
  }
  return value.replace(INFLECTED_COUNT_SEGMENT_RE, (segment) =>
    segment.replace(INFLECTED_COUNT_INTERPOLATION_RE, "%lld"),
  );
}

function buildAppleCatalog(
  existingCatalog: Catalog,
  nativeSource: readonly NativeI18nInventoryEntry[],
  translations: readonly NativeTranslationArtifact[],
  includesEntry: (entry: NativeI18nInventoryEntry) => boolean,
): AppleCatalogBuild {
  const catalogEntries = nativeSource
    .filter(includesEntry)
    .map((entry) => [entry, appleCatalogValue(entry.source)] as const);
  const sources = [...new Set(catalogEntries.map(([, source]) => source))].toSorted(
    compareCodeUnits,
  );
  const catalogIds = new Set(catalogEntries.map(([entry]) => entry.id));
  const existingStrings = existingCatalog.strings ?? {};
  const nativeEntryById = new Map(nativeSource.map((entry) => [entry.id, entry]));
  const translationsByLocale = new Map(
    translations.map((artifact) => {
      const bySource = new Map<string, string[]>();
      for (const [id, translated] of Object.entries(artifact.translations)) {
        const entry = nativeEntryById.get(id);
        if (!entry || !catalogIds.has(id)) {
          continue;
        }
        const source = appleCatalogValue(entry.source);
        const values = bySource.get(source) ?? [];
        values.push(appleCatalogValue(translated));
        bySource.set(source, values);
      }
      return [artifact.locale, bySource] as const;
    }),
  );
  const contradictions: AppleTranslationContradiction[] = [];
  const strings: Record<string, CatalogEntry> = {};

  for (const source of sources) {
    const existing = existingStrings[source];
    const localizations: NonNullable<CatalogEntry["localizations"]> = {};
    for (const locale of REQUIRED_LOCALES) {
      const candidates = translationsByLocale.get(locale)?.get(source) ?? [];
      const distinct = [...new Set(candidates)].toSorted(compareCodeUnits);
      if (distinct.length > 1) {
        contradictions.push({ locale, source, translations: distinct });
      }
      const existingUnit = existing?.localizations?.[locale]?.stringUnit;
      if (existingUnit?.value && existingUnit.state === "translated") {
        localizations[locale] = { stringUnit: { ...existingUnit } };
        continue;
      }
      if (locale === "en") {
        localizations.en = {
          stringUnit: {
            state: "translated",
            value: source,
          },
        };
        continue;
      }
      const value =
        candidates.length === 0 ? source : selectDeterministicTranslation(source, candidates);
      localizations[locale] = {
        stringUnit: {
          state: value === source ? "new" : "translated",
          value,
        },
      };
    }
    strings[source] = { localizations };
  }

  return {
    catalog: {
      sourceLanguage: "en",
      strings,
      version: "1.0",
    },
    contradictions: contradictions.toSorted(
      (left, right) =>
        compareCodeUnits(left.source, right.source) || compareCodeUnits(left.locale, right.locale),
    ),
  };
}

export function buildIosCatalog(
  existingCatalog: Catalog,
  nativeSource: readonly NativeI18nInventoryEntry[],
  translations: readonly NativeTranslationArtifact[],
): AppleCatalogBuild {
  return buildAppleCatalog(existingCatalog, nativeSource, translations, (entry) =>
    isAppleCatalogEntry(entry, IOS_SOURCE_PREFIXES, IOS_CATALOG_EXCLUSIONS),
  );
}

export function buildMacosCatalog(
  existingCatalog: Catalog,
  nativeSource: readonly NativeI18nInventoryEntry[],
  translations: readonly NativeTranslationArtifact[],
): AppleCatalogBuild {
  return buildAppleCatalog(existingCatalog, nativeSource, translations, (entry) =>
    isAppleCatalogEntry(entry, MACOS_SOURCE_PREFIXES, MACOS_CATALOG_EXCLUSIONS),
  );
}

async function listSwiftFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      if (
        entry.isDirectory() &&
        /^(?:\.build|build|DerivedData|Previews?|Tests?|UITests?)$/u.test(entry.name)
      ) {
        return [];
      }
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        return listSwiftFiles(entryPath);
      }
      return entry.isFile() && entry.name.endsWith(".swift") ? [entryPath] : [];
    }),
  );
  return nested.flat();
}

async function validateRuntimeInterpolationPaths(): Promise<void> {
  const roots = [...new Set([...IOS_SOURCE_PREFIXES, ...MACOS_SOURCE_PREFIXES])];
  const files = new Set(
    (
      await Promise.all(
        roots.map((prefix) => {
          const sourcePath = path.join(ROOT, prefix);
          return prefix.endsWith(".swift")
            ? Promise.resolve([sourcePath])
            : listSwiftFiles(sourcePath);
        }),
      )
    ).flat(),
  );
  const violations: string[] = [];
  for (const file of [...files].toSorted()) {
    const source = await readFile(file, "utf8");
    for (const label of findAmbiguousRuntimeInterpolations(source)) {
      violations.push(`${path.relative(ROOT, file)}: ${label}`);
    }
  }
  if (violations.length) {
    throw new Error(
      `Apple i18n runtime interpolation bypasses generated catalog coverage:\n${violations.join("\n")}`,
    );
  }
}

async function readNativeTranslations(): Promise<NativeTranslationArtifact[]> {
  const expectedFiles = NATIVE_I18N_LOCALES.map((locale) => `${locale}.json`).toSorted();
  const actualFiles = (
    await readdir(path.join(ROOT, NATIVE_TRANSLATIONS_DIR), {
      withFileTypes: true,
    })
  )
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name)
    .toSorted();
  if (JSON.stringify(actualFiles) !== JSON.stringify(expectedFiles)) {
    throw new Error(
      `Apple/native locale parity drift: expected ${JSON.stringify(expectedFiles)}, got ${JSON.stringify(actualFiles)}`,
    );
  }
  return Promise.all(
    NATIVE_I18N_LOCALES.map(async (locale) => {
      const artifact = JSON.parse(
        await readFile(path.join(ROOT, NATIVE_TRANSLATIONS_DIR, `${locale}.json`), "utf8"),
      ) as NativeTranslationArtifact;
      if (artifact.locale !== locale) {
        throw new Error(
          `native Apple translation artifact ${locale} declares locale ${artifact.locale}`,
        );
      }
      return artifact;
    }),
  );
}

async function readAppleCatalogBuild(
  catalogPath: string,
  buildCatalog: typeof buildIosCatalog,
): Promise<AppleCatalogBuild> {
  const existingCatalog = JSON.parse(
    await readFile(path.join(ROOT, catalogPath), "utf8"),
  ) as Catalog;
  const nativeSource = parseNativeI18nInventory(
    await readFile(path.join(ROOT, NATIVE_SOURCE_PATH), "utf8"),
  );
  const translations = await readNativeTranslations();
  return buildCatalog(existingCatalog, nativeSource, translations);
}

function isCatalogDictionary(
  value: unknown,
  fields?: readonly string[],
): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (!fields || Object.keys(value).every((key) => fields.includes(key)))
  );
}

export function validateAppleCatalog(
  pathName: string,
  catalog: Catalog,
  activeKeys?: ReadonlySet<string>,
): number {
  if (catalog.sourceLanguage !== "en" || catalog.version !== "1.0" || !catalog.strings) {
    throw new Error(`invalid Apple string catalog: ${pathName}`);
  }
  let checked = 0;
  for (const [key, entry] of Object.entries(catalog.strings)) {
    if (activeKeys && !activeKeys.has(key)) {
      // Retired rows still reach Xcode. Admit only valid plain generator shapes, without
      // requiring inactive locales, translated state, nonempty copy or matching placeholders.
      const valid =
        isCatalogDictionary(entry, ["localizations"]) &&
        (entry.localizations === undefined ||
          (isCatalogDictionary(entry.localizations) &&
            Object.values(entry.localizations).every(
              (localization) =>
                isCatalogDictionary(localization, ["stringUnit"]) &&
                isCatalogDictionary(localization.stringUnit, ["state", "value"]) &&
                typeof localization.stringUnit.state === "string" &&
                typeof localization.stringUnit.value === "string",
            )));
      if (!valid) {
        throw new Error(
          `Apple catalog ${pathName} has an unsupported obsolete row for ${JSON.stringify(key)}; run native-app-i18n.ts sync --write`,
        );
      }
      continue;
    }
    const sourceTokens = formatTokens(key);
    for (const locale of REQUIRED_LOCALES) {
      const unit = entry.localizations?.[locale]?.stringUnit;
      const value = unit?.value?.trim();
      if (!value || (locale === "en" && unit?.state !== "translated")) {
        throw new Error(
          `Apple catalog ${pathName} is missing ${locale} for ${JSON.stringify(key)}`,
        );
      }
      if (locale !== "en" && unit?.state !== "translated" && unit?.state !== "new") {
        throw new Error(
          `Apple catalog ${pathName} has untranslated ${locale} copy for ${JSON.stringify(key)}`,
        );
      }
      if (formatTokens(value).join("\u0000") !== sourceTokens.join("\u0000")) {
        throw new Error(
          `Apple catalog ${pathName} has placeholder drift in ${locale} for ${JSON.stringify(key)}`,
        );
      }
    }
    checked += 1;
  }
  return checked;
}

async function syncIosInfoPlist(write: boolean): Promise<number> {
  const translations = await readNativeTranslations();
  const nativeSource = parseNativeI18nInventory(
    await readFile(path.join(ROOT, NATIVE_SOURCE_PATH), "utf8"),
  );
  const sourceIds = infoPlistSourceIds(nativeSource);
  let checked = 0;
  for (const target of IOS_INFO_PLIST_TARGETS) {
    const sourceEntries = parseInfoPlistStrings(
      await readFile(path.join(ROOT, target.sourcePath), "utf8"),
    );
    for (const locale of NATIVE_I18N_LOCALES) {
      const localeDir = APPLE_LOCALE_DIRECTORIES[locale] ?? locale;
      const outputPath = path.join(
        ROOT,
        target.outputRoot,
        `${localeDir}.lproj`,
        "InfoPlist.strings",
      );
      const existingSource = await readOptionalFile(outputPath);
      const existing = parseStringsFile(existingSource ?? "");
      const artifact = translations.find((candidate) => candidate.locale === locale);
      const expected = renderInfoPlistStrings(
        target.sourcePath,
        sourceEntries,
        sourceIds,
        artifact,
        existing,
      );
      if (existingSource !== expected) {
        if (!write) {
          throw new Error(
            `Apple InfoPlist localization ${path.relative(ROOT, outputPath)} is stale; run apple-app-i18n.ts sync-ios --write`,
          );
        }
        await mkdir(path.dirname(outputPath), { recursive: true });
        await writeFile(outputPath, expected, "utf8");
      }
      checked += 1;
    }
  }
  return checked;
}

export function assertAppleCatalogCurrent(
  catalogName: string,
  actual: string,
  expectedCatalog: Catalog,
  reportObsolete?: (message: string) => void,
): void {
  const expected = serializeAppleCatalog(expectedCatalog);
  if (actual === expected) {
    return;
  }
  if (reportObsolete) {
    const catalog = JSON.parse(actual) as Catalog;
    const strings = catalog.strings;
    if (isCatalogDictionary(strings) && actual === serializeAppleCatalog(catalog)) {
      const active = expectedCatalog.strings ?? {};
      const obsolete = Object.keys(strings).filter((key) => !Object.hasOwn(active, key));
      // Ignore only complete obsolete rows; active values, metadata and formatting stay exact.
      const filtered = {
        ...catalog,
        strings: Object.fromEntries(
          Object.entries(strings).filter(([key]) => Object.hasOwn(active, key)),
        ),
      };
      if (obsolete.length > 0 && serializeAppleCatalog(filtered) === expected) {
        validateAppleCatalog(catalogName, catalog, new Set(Object.keys(active)));
        reportObsolete(`Apple obsolete catalog rows: ${catalogName} (keys=${obsolete.length})`);
        return;
      }
    }
  }
  throw new Error(`Apple catalog ${catalogName} is stale; run native-app-i18n.ts sync --write`);
}

async function syncAppleCatalog(
  catalogName: string,
  buildCatalog: typeof buildIosCatalog,
  write: boolean,
  reportObsolete?: (message: string) => void,
): Promise<AppleCatalogBuild> {
  const build = await readAppleCatalogBuild(catalogName, buildCatalog);
  const catalogPath = path.join(ROOT, catalogName);
  const actual = await readFile(catalogPath, "utf8");
  if (write) {
    const expected = serializeAppleCatalog(build.catalog);
    if (actual !== expected) {
      await writeFile(catalogPath, expected, "utf8");
    }
  } else {
    assertAppleCatalogCurrent(catalogName, actual, build.catalog, reportObsolete);
  }
  return build;
}

/**
 * Regenerates every Apple derived artifact (app catalogs and InfoPlist strings).
 * Shared by this CLI and native-app-i18n's sync so the inventory can never be
 * rewritten without its derived catalogs.
 */
export async function syncAppleAppI18n(): Promise<{
  build: AppleCatalogBuild;
  infoPlistFiles: number;
  macosBuild: AppleCatalogBuild;
}> {
  const [build, macosBuild] = await Promise.all([
    syncAppleCatalog(IOS_CATALOG_PATH, buildIosCatalog, true),
    syncAppleCatalog(MACOS_CATALOG_PATH, buildMacosCatalog, true),
  ]);
  const infoPlistFiles = await syncIosInfoPlist(true);
  return { build, infoPlistFiles, macosBuild };
}

export async function verifyAppleAppI18n() {
  await validateRuntimeInterpolationPaths();
  for (const [sourcePath, contracts] of Object.entries(LOCALIZED_WRAPPER_CONTRACTS)) {
    const source = await readFile(path.join(ROOT, sourcePath), "utf8");
    const missing = contracts.filter((contract) => !source.includes(contract));
    if (missing.length) {
      throw new Error(
        `Apple i18n wrapper ${sourcePath} bypasses localized string lookup: ${missing.join(", ")}`,
      );
    }
  }
  for (const [sourcePath, bypasses] of Object.entries(RAW_LOCALIZATION_BYPASSES)) {
    const source = await readFile(path.join(ROOT, sourcePath), "utf8");
    const present = bypasses.filter((bypass) => source.includes(bypass));
    if (present.length) {
      throw new Error(
        `Apple i18n runtime path ${sourcePath} contains raw app-owned strings: ${present.join(", ")}`,
      );
    }
  }

  const [existingCatalogSource, nativeInventorySource] = await Promise.all([
    readFile(path.join(ROOT, MACOS_CATALOG_PATH), "utf8"),
    readFile(path.join(ROOT, NATIVE_SOURCE_PATH), "utf8"),
  ]);
  const macosBuild = buildMacosCatalog(
    JSON.parse(existingCatalogSource) as Catalog,
    parseNativeI18nInventory(nativeInventorySource),
    [],
  );
  const macosKeys = validateAppleCatalog(MACOS_CATALOG_PATH, macosBuild.catalog);

  process.stdout.write(`apple-app-i18n: sourceMacosKeys=${macosKeys}\n`);
}

export async function checkAppleAppI18n(
  options: { reportObsolete?: (message: string) => void } = {},
) {
  await verifyAppleAppI18n();
  const [iosBuild, macosBuild] = await Promise.all([
    syncAppleCatalog(IOS_CATALOG_PATH, buildIosCatalog, false, options.reportObsolete),
    syncAppleCatalog(MACOS_CATALOG_PATH, buildMacosCatalog, false, options.reportObsolete),
  ]);
  const iosKeys = validateAppleCatalog(IOS_CATALOG_PATH, iosBuild.catalog);
  const macosKeys = validateAppleCatalog(MACOS_CATALOG_PATH, macosBuild.catalog);
  const infoPlistFiles = await syncIosInfoPlist(false);

  process.stdout.write(
    [
      `apple-app-i18n: iosKeys=${iosKeys}`,
      `macosKeys=${macosKeys}`,
      `infoPlistFiles=${infoPlistFiles}`,
      `translationContradictions=${iosBuild.contradictions.length}`,
      `macosTranslationContradictions=${macosBuild.contradictions.length}`,
      `locales=${NATIVE_I18N_LOCALES.join(",")}`,
      "\n",
    ].join(" "),
  );
}

export async function compileMacosLocalizations(outputDir: string) {
  // Source PRs intentionally leave generated Apple catalogs for the serialized
  // post-merge refresh. Package from the derived catalog so source changes
  // cannot ship stale localization coverage before that refresh lands.
  await verifyAppleAppI18n();
  const catalog = (await readAppleCatalogBuild(MACOS_CATALOG_PATH, buildMacosCatalog)).catalog;
  validateAppleCatalog(MACOS_CATALOG_PATH, catalog);
  if (!catalog.strings) {
    throw new Error(`invalid Apple string catalog: ${MACOS_CATALOG_PATH}`);
  }
  const [nativeSource, translations, infoPlistSource] = await Promise.all([
    readFile(path.join(ROOT, NATIVE_SOURCE_PATH), "utf8").then(parseNativeI18nInventory),
    readNativeTranslations(),
    readFile(path.join(ROOT, MACOS_INFO_PLIST_PATH), "utf8"),
  ]);
  const sourceIds = infoPlistSourceIds(nativeSource);
  const infoPlistEntries = parseInfoPlistStrings(infoPlistSource);

  for (const locale of REQUIRED_LOCALES) {
    const localeDir = APPLE_LOCALE_DIRECTORIES[locale] ?? locale;
    const lprojDir = path.join(outputDir, `${localeDir}.lproj`);
    const lines = Object.entries(catalog.strings)
      .toSorted(([left], [right]) => compareCodeUnits(left, right))
      .map(([key, entry]) => {
        const value = entry.localizations?.[locale]?.stringUnit?.value;
        if (!value) {
          throw new Error(
            `Apple catalog ${MACOS_CATALOG_PATH} is missing ${locale} for ${JSON.stringify(key)}`,
          );
        }
        return `${JSON.stringify(key)} = ${JSON.stringify(value)};`;
      });
    await mkdir(lprojDir, { recursive: true });
    await writeFile(path.join(lprojDir, "Localizable.strings"), `${lines.join("\n")}\n`, "utf8");
    if (locale !== "en") {
      const artifact = translations.find((candidate) => candidate.locale === locale);
      const infoPlistStrings = renderInfoPlistStrings(
        MACOS_INFO_PLIST_PATH,
        infoPlistEntries,
        sourceIds,
        artifact,
      );
      await writeFile(path.join(lprojDir, "InfoPlist.strings"), infoPlistStrings, "utf8");
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [command, flag, value] = process.argv.slice(2);
  if (command === "check") {
    await checkAppleAppI18n();
  } else if (command === "sync-ios" && flag === "--write") {
    const { build, infoPlistFiles, macosBuild } = await syncAppleAppI18n();
    process.stdout.write(
      `apple-app-i18n: synced Apple catalogs and ${infoPlistFiles} InfoPlist files; contradictions=${build.contradictions.length + macosBuild.contradictions.length}\n`,
    );
  } else if (command === "compile-macos" && flag === "--output" && value) {
    await compileMacosLocalizations(path.resolve(value));
  } else {
    throw new Error(
      "usage: node --import tsx scripts/apple-app-i18n.ts check|sync-ios --write|compile-macos --output <dir>",
    );
  }
}
