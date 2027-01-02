import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { buildMacosCatalog } from "../../scripts/apple-app-i18n.ts";
import {
  assignNativeI18nIds,
  collectNativeI18nEntries,
  collectNativeI18nEntriesFromSources,
  extractNativeI18nCandidates,
  isConditionalBranchIdentifier,
  mergeNativeLocales,
  NATIVE_I18N_LOCALES,
  parseNativeI18nCommand,
  syncNativeLocale,
  type NativeI18nEntry,
  validateNativeLocaleArtifact,
} from "../../scripts/native-app-i18n.ts";
import {
  expandNativeTranslations,
  parseNativeI18nInventory,
  serializeNativeI18nInventory,
} from "../../scripts/native-i18n-inventory.ts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

type NativeTranslationArtifact = {
  locale: string;
  translations: Record<string, string>;
  version: 2 | 3;
};

function testEntry(
  id: string,
  surface: "android" | "apple",
  source: string,
  sitePath = surface === "apple" ? "apps/ios/Fixture.swift" : "apps/android/Fixture.kt",
): NativeI18nEntry {
  return { id, source, surface, sites: [{ kind: "ui-call", path: sitePath }] };
}

function testCandidate(
  surface: NativeI18nEntry["surface"],
  sitePath: string,
  line: number,
  source: string,
  kind = "ui-call",
) {
  return { kind, line, path: sitePath, source, surface };
}

function hasSite(
  entry: NativeI18nEntry,
  predicate: (site: NativeI18nEntry["sites"][number]) => boolean,
): boolean {
  return entry.sites.some(predicate);
}

describe("native app i18n inventory", () => {
  it("keeps live tool-display translations inventoried after UI call sites disappear", () => {
    const entries = collectNativeI18nEntriesFromSources([
      {
        repoPath: "apps/shared/OpenClawKit/Sources/OpenClawKit/Resources/tool-display.json",
        surface: "android",
        source: JSON.stringify({
          tools: { read: { title: "Read", actions: [{ label: "open", icon: "ignored" }] } },
        }),
      },
    ]);
    expect(entries.map(({ source, surface, sites }) => ({ source, surface, sites }))).toEqual(
      ["Read", "open"].map((source) => ({
        source,
        surface: "android",
        sites: [
          {
            kind: "tool-display",
            path: "apps/shared/OpenClawKit/Sources/OpenClawKit/Resources/tool-display.json",
          },
        ],
      })),
    );
  });

  it("serializes one extraction site per line in contiguous source-file clusters", () => {
    const entries = [
      {
        id: "native.android.fixture",
        source: 'A quoted "label"\nwith two lines',
        surface: "android",
        sites: [
          { kind: "xml-string", path: "apps/android/res/values/strings.xml" },
          { kind: "ui-call", path: "apps/android/src/Fixture.kt" },
        ],
      },
      testEntry("native.android.retry", "android", "Retry", "apps/android/src/Fixture.kt"),
      testEntry("native.apple.fixture", "apple", "Settings", "apps/ios/Sources/Fixture.swift"),
    ] satisfies NativeI18nEntry[];

    const contextualEntries: NativeI18nEntry[] = [...entries];
    contextualEntries[0] = {
      ...expectDefined(entries[0], "first inventory entry"),
      sourceContext: "request-only owner excerpt",
    };
    const serialized = serializeNativeI18nInventory(contextualEntries);
    const lines = serialized.trimEnd().split("\n");

    const sites = [
      {
        path: "apps/android/res/values/strings.xml",
        kind: "xml-string",
        surface: "android",
        id: "native.android.fixture",
        source: 'A quoted "label"\nwith two lines',
      },
      {
        path: "apps/ios/Sources/Fixture.swift",
        kind: "ui-call",
        surface: "apple",
        id: "native.apple.fixture",
        source: "Settings",
      },
      {
        path: "apps/android/src/Fixture.kt",
        kind: "ui-call",
        surface: "android",
        id: "native.android.fixture",
        source: 'A quoted "label"\nwith two lines',
      },
      {
        path: "apps/android/src/Fixture.kt",
        kind: "ui-call",
        surface: "android",
        id: "native.android.retry",
        source: "Retry",
      },
    ];
    expect(JSON.parse(serialized)).toEqual({ version: 3, sites });
    expect(lines).toHaveLength(sites.length + 5);
    expect(lines.slice(3, -2)).toEqual(
      sites.map(
        (site, index) => `    ${JSON.stringify(site)}${index === sites.length - 1 ? "" : ","}`,
      ),
    );
    expect(serialized).not.toContain("sourceContext");
    expect(parseNativeI18nInventory(serialized)).toEqual(entries);
    expect(serialized.endsWith("\n")).toBe(true);
  });

  it("merges independent source-file edits into a fresh combined baseline", async () => {
    const sourceFile = (name: string, strings: string[]) => ({
      repoPath: `apps/macos/Sources/OpenClaw/${name}.swift`,
      surface: "apple" as const,
      source: strings.map((source) => `Text(${JSON.stringify(source)})`).join("\n"),
    });
    const base = [
      sourceFile("MainView", ["Welcome", "Retry"]),
      sourceFile("ConnectionView", ["Connection", "Retry"]),
      sourceFile("OverviewView", ["Overview", "Status"]),
      sourceFile("SettingsView", ["Settings", "Preferences"]),
    ];
    const branchA = sourceFile("SidebarFilters", ["Retry", "Group by", "Project"]);
    const branchB = sourceFile("SidebarHovercard", ["Retry", "Group chat", "Project"]);
    const serialize = (sources: typeof base) =>
      serializeNativeI18nInventory(collectNativeI18nEntriesFromSources(sources));
    const directory = tempDirs.make("openclaw-native-i18n-merge-");
    const basePath = path.join(directory, "base.json");
    const oursPath = path.join(directory, "ours.json");
    const theirsPath = path.join(directory, "theirs.json");
    await Promise.all([
      writeFile(basePath, serialize(base)),
      writeFile(oursPath, serialize([...base, branchA])),
      writeFile(theirsPath, serialize([...base, branchB])),
    ]);
    const merged = spawnSync("git", ["merge-file", "-p", oursPath, basePath, theirsPath], {
      encoding: "utf8",
    });
    expect(merged.status, merged.stderr || merged.stdout).toBe(0);
    expect(merged.stdout).toBe(serialize([...base, branchA, branchB]));
  });

  it("rejects stale or inconsistent inventories with a baseline repair hint", () => {
    const row = {
      path: "Fixture.swift",
      kind: "ui-call",
      surface: "apple",
      id: "retry",
      source: "Retry",
    };
    for (const raw of [
      JSON.stringify({ version: 2, entries: [] }),
      JSON.stringify({ version: 3, sites: [row, { ...row, source: "Cancel" }] }),
    ]) {
      expect(() => parseNativeI18nInventory(raw)).toThrow(
        /^invalid native app i18n inventory: .+; run `pnpm native:i18n:baseline`$/,
      );
    }
  });

  it("carries bounded nearby owner code without changing stable inventory data", () => {
    const source = [
      `// distant prefix ${"x".repeat(2000)}`,
      "fun statusRow(runPending: Boolean) {",
      "  Button(enabled = !runPending) {",
      '    Text("Run Pending")',
      "  }",
      `// trailing owner text ${"💡".repeat(1000)}`,
      "}",
    ].join("\n");
    const candidates = extractNativeI18nCandidates("android", "apps/android/Status.kt", source);
    const secondary = extractNativeI18nCandidates(
      "android",
      "apps/android/ZStatus.kt",
      'Text("Run Pending")',
    );
    const entries = assignNativeI18nIds([...secondary, ...candidates]);
    const entry = expectDefined(
      entries.find((item) => item.source === "Run Pending"),
      "status label",
    );

    expect(entry.sourceContext).toContain("Button(enabled = !runPending)");
    expect(entry.sourceContext).toContain('Text("Run Pending")');
    expect(entry.sourceContext?.length).toBeLessThanOrEqual(1200);
    expect(assignNativeI18nIds([...candidates, ...secondary])).toEqual(entries);
    expect(serializeNativeI18nInventory(entries)).not.toContain("sourceContext");
    expect(serializeNativeI18nInventory(entries)).not.toContain("Button(enabled");
  });

  it("merges sites and hashes only surface plus source", () => {
    const source = "Gateway status";
    const entries = assignNativeI18nIds([
      testCandidate("apple", "apps/ios/Zeta.swift", 20, source, "ui-modifier"),
      testCandidate("apple", "apps/ios/Alpha.swift", 10, source),
    ]);
    const expectedId = `native.apple.${createHash("sha256").update(`apple ${source}`).digest("hex").slice(0, 16)}`;

    expect(entries).toEqual([
      {
        id: expectedId,
        source,
        surface: "apple",
        sites: [
          { kind: "ui-call", path: "apps/ios/Alpha.swift" },
          { kind: "ui-modifier", path: "apps/ios/Zeta.swift" },
        ],
      },
    ]);
    expect(
      assignNativeI18nIds([
        testCandidate("apple", "apps/ios/Moved.swift", 99, source, "ui-call-multiline"),
      ])[0]?.id,
    ).toBe(expectedId);
  });

  it("detects conditional branch identifiers without regex backtracking", () => {
    expect(isConditionalBranchIdentifier("isEnabled")).toBe(true);
    expect(isConditionalBranchIdentifier("hasFA2Enabled")).toBe(true);
    expect(isConditionalBranchIdentifier("abc123A")).toBe(false);
    expect(isConditionalBranchIdentifier("already_lowercase")).toBe(false);
    expect(isConditionalBranchIdentifier(`a${"A".repeat(4_096)}!`)).toBe(false);
  });

  it.each([
    { surface: "apple", value: String.raw`agent:\(owner):global` },
    { surface: "android", value: "agent:$agentId:global" },
    { surface: "apple", value: String.raw`cache:\(scope.path):\(makeKey(value: token)):entry` },
    { surface: "apple", value: String.raw`cache:\(makeKey(name: "local")):entry` },
    { surface: "android", value: "cache:${scope.path}:$entryId" },
    { surface: "android", value: "cache:${keys.getOrElse(index) { fallback }}:$entryId" },
  ] as const)(
    "excludes $surface interpolated identifiers but preserves explicit UI copy: $value",
    ({ surface, value }) => {
      const repoPath = `apps/${surface}/Fixture.${surface === "apple" ? "swift" : "kt"}`;
      const branch = (text: string) =>
        surface === "apple"
          ? `let key = enabled ? "${text}" : fallback`
          : `val key = if (enabled) "${text}" else fallback`;

      expect(extractNativeI18nCandidates(surface, repoPath, branch(value))).toEqual([]);
      expect(
        extractNativeI18nCandidates(surface, repoPath, `Text("${value}")`).map(
          (entry) => entry.source,
        ),
      ).toEqual([value]);
      const prose = `Current route: ${value}`;
      expect(
        extractNativeI18nCandidates(surface, repoPath, branch(prose)).map((entry) => entry.source),
      ).toEqual([prose]);
    },
  );

  it.each([
    { surface: "apple", value: "Before \\(outer(inner(value))) after" },
    { surface: "apple", value: 'Before \\(format(")", "escaped \\")")) after' },
    { surface: "android", value: "Before ${outer({ inner(value) })} after" },
    { surface: "android", value: 'Before ${format("}", "escaped \\"}")} after' },
  ] as const)(
    "preserves $surface nested and quoted interpolation delimiters: $value",
    ({ surface, value }) => {
      const repoPath = `apps/${surface}/Fixture.${surface === "apple" ? "swift" : "kt"}`;
      const source = `// fixture\nText("${value}")`;
      expect(extractNativeI18nCandidates(surface, repoPath, source)).toEqual([
        { kind: "ui-call", line: 2, path: repoPath, source: value, sourceContext: source, surface },
      ]);
    },
  );

  it.each([
    { surface: "apple", value: "Before \\(outer(value)" },
    { surface: "android", value: "Before ${outer(value)" },
  ] as const)("rejects $surface unclosed interpolation", ({ surface, value }) => {
    const repoPath = `apps/${surface}/Fixture.${surface === "apple" ? "swift" : "kt"}`;
    expect(extractNativeI18nCandidates(surface, repoPath, `Text("${value}")`)).toEqual([]);
  });

  it.each(["apple", "android"] as const)(
    "preserves compact %s prose and the candidate length boundary",
    (surface) => {
      const repoPath = `apps/${surface}/Fixture.${surface === "apple" ? "swift" : "kt"}`;
      const value = surface === "apple" ? String.raw`\(hours)h` : "${hours}h";
      const source =
        surface === "apple"
          ? `let label = enabled ? "${value}" : fallback`
          : `val label = if (enabled) "${value}" else fallback`;
      expect(
        extractNativeI18nCandidates(surface, repoPath, source).map((entry) => entry.source),
      ).toEqual([value]);
      for (const length of [500, 501]) {
        const text = "a".repeat(length);
        expect(
          extractNativeI18nCandidates(surface, repoPath, `Text("${text}")`).map(
            (entry) => entry.source,
          ),
        ).toEqual(length === 500 ? [text] : []);
      }
    },
  );

  it("preserves the typed expiry key from Swift extraction through macOS catalog projection", () => {
    const entries = assignNativeI18nIds(
      extractNativeI18nCandidates(
        "apple",
        "apps/macos/Sources/OpenClaw/Expiry.swift",
        [
          "let minutes: Int = 3",
          'Label(String(format: String(localized: "Expires in %lld minutes"), minutes), systemImage: "clock")',
          'Text(verbatim: "\\(name) — \\(minutes)")',
        ].join("\n"),
      ),
    );
    const { catalog } = buildMacosCatalog({}, entries, []);
    expect(Object.keys(catalog.strings ?? {})).toEqual(["Expires in %lld minutes"]);
    expect(catalog.strings?.["Expires in %lld minutes"]?.localizations?.en?.stringUnit?.value).toBe(
      "Expires in %lld minutes",
    );
  });

  it("inventories SwiftUI Tab titles as UI calls", () => {
    const sources = extractNativeI18nCandidates(
      "apple",
      "apps/macos/Fixture.swift",
      `Tab("Connection", systemImage: "network", value: FixtureTab.connection) { EmptyView() }`,
    ).map((entry) => entry.source);

    expect(sources).toEqual(["Connection"]);
  });

  it("joins adjacent literals across supported Swift and Kotlin UI expressions", () => {
    const swift = extractNativeI18nCandidates(
      "apple",
      "apps/ios/Fixture.swift",
      `
        struct Fixture: View {
          var body: some View {
            SettingsPageHeader(
              title: "Settings",
              subtitle: "Named " + "argument")
              .help("Modifier " + "details")
            Button("Swift first " + "argument") {}
            Text(enabled ? "Enabled " + "now" : "Disabled " + "now")
            Text(LocalizedStringKey("Localized key"))
            let count = 2
            Text(AttributedString(localized: "^[\\(count) entry](inflect: true)"))
          }

          var statusText: String {
            switch state {
            case .ready:
              "Switch " + "ready"
            default:
              return "Switch " + "waiting"
            }
          }
        }
      `,
      new Set(["Button", "SettingsPageHeader", "Text"]),
    );
    const kotlin = extractNativeI18nCandidates(
      "android",
      "apps/android/Fixture.kt",
      `
        @Composable
        fun Fixture() {
          Text("Kotlin first " + "argument")
          Text(text = "Named " + "argument")
          Text(if (enabled) "Kotlin enabled " + "now" else "Kotlin disabled " + "now")
          Icon(contentDescription = if (enabled) "Open \${row.title}" else row.title)
        }

        fun statusText(state: State): String = when (state) {
          State.Ready -> "When " + "ready"
          else -> "When " + "waiting"
        }

        fun messageText(enabled: Boolean): String {
          if (enabled) return "Return " + "enabled"
          return "Return " + "disabled"
        }

        fun warningText(summary: Summary): String =
          summary.warning ?: "Fallback warning"
      `,
    );
    const sources = [...swift, ...kotlin].map((entry) => entry.source);

    expect(sources).toEqual(
      expect.arrayContaining([
        "Named argument",
        "Modifier details",
        "Swift first argument",
        "Enabled now",
        "Disabled now",
        "Localized key",
        "^[\\(count) entry](inflect: true)",
        "Switch ready",
        "Switch waiting",
        "Kotlin first argument",
        "Kotlin enabled now",
        "Kotlin disabled now",
        "Open ${row.title}",
        "When ready",
        "When waiting",
        "Return enabled",
        "Return disabled",
        "Fallback warning",
      ]),
    );
    expect(
      sources.some((source) =>
        [
          "Named ",
          "Modifier ",
          "Enabled ",
          "Disabled ",
          "Switch ",
          "Swift first ",
          "Kotlin first ",
          "Kotlin enabled ",
          "Kotlin disabled ",
          "When ",
          "Return ",
        ].includes(source),
      ),
    ).toBe(false);
  });

  it("preserves Kotlin return order, locations, and complete literal values", () => {
    const repoPath = "apps/android/Fixture.kt";
    const source = [
      "fun statusText(mode: Int, detail: String): String {",
      '  if (mode == 0) { return "Gateway " + "ready" }',
      '  if (mode == 1) return "Gateway " + detail',
      '  if (mode == 2) return "Gateway waiting"',
      '  if (mode == 3) return "Gateway ready"',
      '  return "Gateway closed"',
      "}",
    ].join("\n");

    expect(extractNativeI18nCandidates("android", repoPath, source)).toEqual(
      [
        { value: "Gateway ready", line: 5 },
        { value: "Gateway waiting", line: 4 },
        { value: "Gateway closed", line: 6 },
      ].map(({ value, line }) => ({
        kind: "conditional-branch",
        line,
        path: repoPath,
        source: value,
        sourceContext: source,
        surface: "android",
      })),
    );
  });

  it("ignores generated Android resource entries", () => {
    const entries = extractNativeI18nCandidates(
      "android",
      "apps/android/app/src/main/res/values/strings.xml",
      `<resources>
        <string name="manual_status">Gateway ready</string>
        <string name="native_0123456789abcdef">Generated feedback</string>
      </resources>`,
    );

    expect(entries.map((entry) => entry.source)).toEqual(["Gateway ready"]);
  });

  it("extracts only localizable usage descriptions from Apple plists", () => {
    const entries = extractNativeI18nCandidates(
      "apple",
      "apps/ios/Fixture/Info.plist",
      `<plist><dict>
        <key>CFBundleDisplayName</key>
        <string>OpenClaw Fixture</string>
        <key>NSCameraUsageDescription</key>
        <string>OpenClaw uses the camera to scan setup codes &amp; documents.</string>
        <key>OpenClawFixtureValue</key>
        <string>Runtime configuration value</string>
      </dict></plist>`,
    );

    expect(entries.map((entry) => entry.source)).toEqual([
      "OpenClaw uses the camera to scan setup codes & documents.",
    ]);
  });

  it("respects non-translatable Android collections and retains lowercase choices", () => {
    const entries = extractNativeI18nCandidates(
      "android",
      "apps/android/app/src/main/res/values/wear.xml",
      `<resources>
        <string-array name="capabilities" translatable="false">
          <item>@string/native_capability</item>
          <item>openclaw_wear_companion_v1</item>
          <item>Visible choice</item>
        </string-array>
        <string-array name="modes">
          <item>@string/native_mode</item>
          <item>off</item>
          <item>Visible choice</item>
        </string-array>
      </resources>`,
    );

    expect(entries.map((entry) => entry.source)).toEqual(["off", "Visible choice"]);
  });

  it("shares discovered UI helpers across files only within the same platform", () => {
    const entries = collectNativeI18nEntriesFromSources([
      {
        surface: "android",
        repoPath: "apps/android/Screen.kt",
        source: `
          AndroidBadge("Android badge")
          Text("Android built-in")
          SharedCard("Not an Android view")
          request.header("Cookie", cookie)
            .header("Cf-Access-Metadata-Request", "true")
            .header("Cf-Access-Token", token)
            .header("User-Agent", agent)
            .header("Accept", contentType)
          response.header("Location")
        `,
      },
      {
        surface: "apple",
        repoPath: "apps/ios/Screen.swift",
        source: `
          header("iOS heading")
          SharedCard("Shared card")
          Text("Apple built-in")
          AndroidBadge("Not an Apple view")
        `,
      },
      {
        surface: "apple",
        repoPath: "apps/macos/Sources/Screen.swift",
        source: 'header("macOS heading")',
      },
      {
        surface: "apple",
        repoPath: "apps/shared/OpenClawKit/Sources/Views.swift",
        source: `
          func header(_ text: String) -> some View { Text(text) }
          struct SharedCard: View { var body: some View { EmptyView() } }
        `,
      },
      {
        surface: "android",
        repoPath: "apps/android/Components.kt",
        source: "@Composable fun AndroidBadge(text: String) { Text(text) }",
      },
    ]);

    expect(entries.map(({ surface, source }) => ({ surface, source }))).toEqual([
      { surface: "android", source: "Android badge" },
      { surface: "android", source: "Android built-in" },
      { surface: "apple", source: "Apple built-in" },
      { surface: "apple", source: "Shared card" },
      { surface: "apple", source: "iOS heading" },
      { surface: "apple", source: "macOS heading" },
    ]);
  });

  it("extracts shared auth problem copy without translating commands or URLs", () => {
    const entries = collectNativeI18nEntriesFromSources([
      {
        surface: "apple",
        repoPath: "apps/shared/OpenClawKit/Sources/OpenClawKit/GatewayConnectionProblem.swift",
        source: `
          AuthProblemDefaults(
            kind: .bootstrapTokenInvalid,
            owner: .iphone,
            title: "Setup code no longer valid",
            message: "Get a fresh setup code from the Gateway owner.",
            actionLabel: "Scan QR again",
            actionCommand: "openclaw devices list",
            docsURLString: "https://docs.openclaw.ai/platforms/ios",
            retryable: false,
            pauseReconnect: true)
        `,
      },
    ]);

    expect(entries.map((entry) => entry.source)).toEqual([
      "Get a fresh setup code from the Gateway owner.",
      "Scan QR again",
      "Setup code no longer valid",
    ]);
  });

  it("collects stable Android and Apple UI entries", async () => {
    const entries = await collectNativeI18nEntries();
    const expectSourceAtSite = (
      source: string,
      predicate: (site: NativeI18nEntry["sites"][number]) => boolean,
    ) => {
      expect(
        entries.some((entry) => hasSite(entry, predicate) && entry.source === source),
        source,
      ).toBe(true);
    };
    const surfaces = new Set(entries.map((entry) => entry.surface));

    const sources = new Set(entries.map((entry) => entry.source));
    expect([...sources]).toEqual(
      expect.arrayContaining([
        "QR Scanner Unavailable",
        "Open ${row.title}",
        "Permission required",
        "Needs setup",
        "Talk failed: Realtime provider closed unexpectedly.",
        "Scan QR code",
        "Test connection",
        "Searching…",
        "What would you like to work on?",
        "Check OpenClaw status",
        "Summarize the current OpenClaw status and tell me what needs attention.",
        "ask OpenClaw $prompt",
        "OpenClaw is paused",
        "No threads yet",
        "Don't show this again",
        "Use Manual Gateway",
        "Session target",
        'OpenClaw uses ${labels.joinToString(", ")} permissions for features that need this access.',
        "Use the credential for this destination. Leave both fields empty only if this route already has device pairing or does not require a shared credential. Changing the destination clears this form's saved credentials.",
        "Local rotating log: ~/Library/Logs/OpenClaw/. Enable only for debugging.",
        "A setup code supplies the address and available certificate information automatically. For token or password authentication, enter the ordinary Gateway credential below.",
        "Approve this device on the gateway.\n1) `%1$@`\n2) `/pair approve` in your OpenClaw chat\n%2$@\nOpenClaw will also retry automatically when you return to this app.",
        "The Gateway can capture your screen and interact with apps on this Mac, including clicking and typing, subject to macOS permissions.",
      ]),
    );
    for (const source of [
      "n${nodes.size}",
      '\\(day.entryCount) \\(day.entryCount == 1 ? "entry" : "entries")',
      "$(PRODUCT_BUNDLE_IDENTIFIER)",
      "ai.openclaw.screenRecord.writer",
      "false",
      "ws",
      '{"includeSecrets":true}',
      "builtIn",
    ]) {
      expect(sources.has(source), source).toBe(false);
    }
    expect(entries.length).toBeGreaterThan(100);
    expect(surfaces).toEqual(new Set(["android", "apple"]));
    expect(entries.every((entry) => entry.id.startsWith(`native.${entry.surface}.`))).toBe(true);
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(entries.length);
    expect(
      entries.every((entry) =>
        entry.sites.every(
          (site) => !/(?:\/|\\)(?:Tests?|UITests?|test|Preview(?:s)?)(?:\/|\\)/u.test(site.path),
        ),
      ),
    ).toBe(true);
    expect(
      entries.every((entry) =>
        entry.sites.every(
          (site) => !/(?:Tests?|UITests?|Previews?|Testing)\.(?:swift|kt|kts)$/u.test(site.path),
        ),
      ),
    ).toBe(true);
    expect(
      entries.every((entry) =>
        entry.sites.every((site) => !site.path.endsWith("/NativeStringResources.kt")),
      ),
    ).toBe(true);
    expect(
      entries
        .filter((entry) => entry.surface === "apple")
        .every((entry) =>
          entry.sites.every((site) =>
            /^(?:apps\/ios|apps\/macos\/Sources|apps\/shared\/OpenClawKit\/Sources)\//u.test(
              site.path,
            ),
          ),
        ),
    ).toBe(true);
    expect(
      entries
        .filter((entry) => entry.surface === "android")
        .every((entry) =>
          entry.sites.every(
            (site) =>
              site.path.startsWith("apps/android/app/src/main/") ||
              site.path.startsWith("apps/android/app/src/play/") ||
              site.path.startsWith("apps/android/app/src/thirdParty/") ||
              site.path === "apps/android/wear/src/main/res/values/strings.xml" ||
              site.path ===
                "apps/shared/OpenClawKit/Sources/OpenClawKit/Resources/tool-display.json" ||
              site.path ===
                "apps/shared/OpenClawKit/Sources/OpenClawKit/Resources/tool-operations.json",
          ),
        ),
    ).toBe(true);
    expectSourceAtSite(
      "Current session",
      (site) => site.path === "apps/android/wear/src/main/res/values/strings.xml",
    );
    expect(
      entries
        .filter(
          (entry) =>
            entry.surface === "android" &&
            hasSite(
              entry,
              (site) =>
                site.path ===
                "apps/android/app/src/main/java/ai/openclaw/app/ui/AppearanceSettingsScreen.kt",
            ),
        )
        .map((entry) => entry.source),
    ).toEqual(expect.arrayContaining(["System", "Dark", "Light"]));
    expectSourceAtSite("Control other apps", (site) =>
      site.path.endsWith(
        "/thirdParty/java/ai/openclaw/app/ui/SensitivePhoneCapabilitiesSettings.kt",
      ),
    );
    expectSourceAtSite("Accessibility executor", (site) =>
      site.path.endsWith("/accessibility/AccessibilityDevActivity.kt"),
    );
    expect(
      entries.some((entry) =>
        new Set(["Request ID: \\(value)", "Request ID: %@"]).has(entry.source),
      ),
    ).toBe(true);
    const androidSources = new Set(
      entries.filter((entry) => entry.surface === "android").map((entry) => entry.source),
    );
    expect([...androidSources]).toEqual(
      expect.arrayContaining([
        "A prior response already allowed this command and saved the choice.",
        "A prior response already allowed this command once.",
        "A prior response already resolved this approval.",
        "Approval allowed and saved.",
        "Approval allowed once.",
        "Gateway recorded approval and saved the choice.",
        "Gateway recorded approval once.",
        "Gateway recorded a denial.",
        "This approval expired before it could be resolved.",
        "This approval was cancelled before it could be resolved.",
        "Resolution outcome unknown. Actions stay disabled until the Gateway record is verified.",
        "The Gateway still shows this approval as pending. Review it before trying again.",
        "Could not load approval details. Refresh and try again.",
        "Could not load approvals.",
        "Could not resolve approval. Refresh and try again.",
        "Command request",
      ]),
    );
    expect(
      entries.some(
        (entry) =>
          entry.surface === "apple" &&
          entry.source === "Connection…" &&
          hasSite(entry, (site) => site.path === "apps/macos/Sources/OpenClaw/MenuBar.swift"),
      ),
    ).toBe(true);
    expect(
      entries.some((entry) => entry.surface === "android" && entry.source === "Search OpenClaw"),
    ).toBe(true);
    expectSourceAtSite("Message actions", (site) => site.path.endsWith("/ChatActionMenu.kt"));
    expectSourceAtSite("Reply", (site) => site.path.endsWith("/ChatActionMenu.kt"));
    expectSourceAtSite("Share message", (site) => site.path.endsWith("/ChatMessageActions.kt"));
    expectSourceAtSite(
      "Share Apple Health summaries with OpenClaw?",
      (site) =>
        site.path === "apps/ios/Sources/Settings/DeviceSettings/IOSDeviceSettingsConsent.swift",
    );
    expectSourceAtSite(
      "Done",
      (site) => site.path === "apps/ios/Sources/Settings/DashboardPageScreen.swift",
    );
    for (const [source, surface] of [
      ["Update the gateway to load progress cards for this agent.", "android"],
      ["Update OpenClaw to see plans for this agent.", "apple"],
      ["Update OpenClaw before sending queued messages.", "apple"],
    ]) {
      const matchingSurfaces = entries
        .filter((entry) => entry.source === source)
        .map((entry) => entry.surface);
      expect.soft(matchingSurfaces, source).toEqual([surface]);
    }
    expectSourceAtSite("Search threads", (site) => site.path.endsWith("/ChatSheets.swift"));
    expectSourceAtSite(
      "Direct mode supports device info, status, and notifications. Voice is included when you connect from iPhone Settings → Apple Watch. Chat and approvals still use the iPhone.",
      (site) => site.path === "apps/ios/WatchApp/Sources/WatchInboxView.swift",
    );
    expect(
      entries.some((entry) =>
        [
          "Use the credential for this destination. Leave both fields empty only if this route ",
          "Local rotating log: ~/Library/Logs/OpenClaw/. ",
          "A setup code supplies the address and available certificate information automatically. ",
        ].includes(entry.source),
      ),
    ).toBe(false);
    expectSourceAtSite(
      "Enable Gateway TLS, or enter your Tailscale Serve HTTPS host in Manual Setup. Use Unencrypted only with a trusted private-LAN address.",
      (site) =>
        site.path === "apps/ios/Sources/Gateway/GatewayConnectionSupport.swift" &&
        site.kind === "ui-localized-call-multiline",
    );
    expectSourceAtSite(
      "Can't reach gateway at %1$@:%2$@. Check the address and your network connection.",
      (site) =>
        site.path === "apps/ios/Sources/Gateway/GatewayConnectionSupport.swift" &&
        site.kind === "ui-localized-call-multiline",
    );
    expect(entries.some((entry) => entry.source === "Approve this device on the gateway.\n")).toBe(
      false,
    );
    expect(
      entries.some((entry) =>
        entry.source.startsWith(
          "Exec approvals can only be reviewed while OpenClaw is open and connected.",
        ),
      ),
    ).toBe(true);
    expect(
      entries.some(
        (entry) =>
          entry.surface === "android" && entry.source === "INVALID_REQUEST: expected JSON object",
      ),
    ).toBe(false);
    expect(
      entries.some(
        (entry) =>
          entry.surface === "android" && ["off", "talk-orb", "pulse"].includes(entry.source),
      ),
    ).toBe(false);
    expectSourceAtSite(
      "Your watch gets a one-time pairing code and its own credentials, with read and Talk access (no admin access). The microphone only starts when you tap Start on the watch. Away from your iPhone, OpenClaw needs a secure address the watch can reach.",
      (site) => site.path === "apps/ios/Sources/Design/SettingsProTabSections.swift",
    );
    expect(
      entries.some((entry) => hasSite(entry, (site) => site.path.endsWith("Info.plist"))),
    ).toBe(true);
    expect(NATIVE_I18N_LOCALES).toContain("sv");
    expect(NATIVE_I18N_LOCALES).toContain("fr");
    expect(NATIVE_I18N_LOCALES).not.toContain("pt-PT");
  });

  it("keeps the native locale refresh matrix aligned with the source registry", async () => {
    const workflow = parseYaml(
      await readFile(".github/workflows/native-app-locale-refresh.yml", "utf8"),
    ) as {
      jobs?: {
        refresh?: {
          strategy?: { matrix?: { locale?: unknown } };
        };
      };
    };
    expect(workflow.jobs?.refresh?.strategy?.matrix?.locale).toEqual(NATIVE_I18N_LOCALES);
  });

  it("merges finished translations into newer source without reusing text for changed copy", async () => {
    const translationsDir = tempDirs.make("openclaw-native-i18n-main-");
    const refreshedDir = tempDirs.make("openclaw-native-i18n-run-");
    const [kept, renamed, added] = ["Open", "Save", "Save all"].map((source) =>
      expectDefined(
        assignNativeI18nIds([testCandidate("android", "apps/android/Open.kt", 1, source)])[0],
        source,
      ),
    );
    const write = (directory: string, translations: Record<string, string>) =>
      Promise.all(
        NATIVE_I18N_LOCALES.map((locale) =>
          writeFile(
            path.join(directory, `${locale}.json`),
            JSON.stringify({ version: 3, locale, translations }),
          ),
        ),
      );
    const entries = [kept!, added!];
    await write(translationsDir, { [kept!.id]: "current" });
    await write(refreshedDir, { [kept!.id]: "refreshed", [renamed!.id]: "old copy" });

    for (const [force, expected, newLocale] of [
      [false, "current", false],
      [true, "refreshed", false],
      [false, "refreshed", true],
    ] as const) {
      if (newLocale) {
        await rm(path.join(translationsDir, "sv.json"));
      }
      await mergeNativeLocales(refreshedDir, entries, { force, translationsDir });
      const artifact = JSON.parse(await readFile(path.join(translationsDir, "sv.json"), "utf8"));
      expect(artifact.translations).toEqual({ [kept!.id]: expected });
    }
  });

  it("migrates v1 translations deterministically and drops stale IDs after a source edit", async () => {
    const translationsDir = tempDirs.make("openclaw-native-i18n-");
    const entries = assignNativeI18nIds([
      testCandidate("android", "apps/android/Open.kt", 1, "Open"),
      testCandidate("apple", "apps/ios/Open.swift", 2, "Open"),
      testCandidate("apple", "apps/ios/New.swift", 3, "New string"),
    ]);
    const androidOpen = expectDefined(
      entries.find((entry) => entry.surface === "android"),
      "Android Open entry",
    );
    const appleOpen = expectDefined(
      entries.find((entry) => entry.surface === "apple" && entry.source === "Open"),
      "Apple Open entry",
    );
    const newString = expectDefined(
      entries.find((entry) => entry.source === "New string"),
      "new source-fallback entry",
    );

    const artifactPath = path.join(translationsDir, "sv.json");
    await writeFile(
      artifactPath,
      `${JSON.stringify(
        {
          version: 1,
          locale: "sv",
          entries: [
            { id: "native.android.open-a", source: "Open", translated: "Öppna" },
            { id: "native.android.open-b", source: "Open", translated: "Öppna" },
            { id: "native.android.open-c", source: "Open", translated: "Öppen" },
            { id: "native.android.open-d", source: "Open", translated: "Open" },
            { id: "native.apple.open-a", source: "Open", translated: "Beta" },
            { id: "native.apple.open-b", source: "Open", translated: "Alfa" },
          ],
        },
        null,
        2,
      )}\n`,
    );
    const migrated = await syncNativeLocale("sv", entries, {
      translationsDir,
      translate: async () => {
        throw new Error("v1 migration must not call the translation provider");
      },
    });
    expect(migrated).toEqual({ carried: 2, changed: true, fallback: 1, translated: 0 });

    const artifact = JSON.parse(await readFile(artifactPath, "utf8")) as NativeTranslationArtifact;
    expect(artifact).toMatchObject({ locale: "sv", version: 3 });
    expect(artifact.translations).toEqual({
      [androidOpen.id]: "Öppna",
      [appleOpen.id]: "Alfa",
      [newString.id]: "New string",
    });

    const firstContents = await readFile(artifactPath, "utf8");
    const firstModifiedAt = (await stat(artifactPath)).mtimeMs;
    await expect(
      syncNativeLocale("sv", entries, {
        translationsDir,
        translate: async () => {
          throw new Error("no-op refresh must not call the provider");
        },
      }),
    ).resolves.toEqual({ carried: 3, changed: false, fallback: 1, translated: 0 });
    expect(await readFile(artifactPath, "utf8")).toBe(firstContents);
    expect((await stat(artifactPath)).mtimeMs).toBe(firstModifiedAt);

    const editedAndroid = expectDefined(
      assignNativeI18nIds([testCandidate("android", "apps/android/Moved.kt", 10, "Open now")])[0],
      "edited Android source entry",
    );
    await syncNativeLocale("sv", [editedAndroid, appleOpen, newString], {
      translationsDir,
      translate: async (pending) => new Map(pending.map((entry) => [entry.id, entry.source])),
    });
    const editedArtifact = JSON.parse(
      await readFile(artifactPath, "utf8"),
    ) as NativeTranslationArtifact;
    expect(editedArtifact.translations[androidOpen.id]).toBeUndefined();
    expect(editedArtifact.translations[editedAndroid.id]).toBe("Open now");
    expect(editedArtifact.translations[appleOpen.id]).toBe("Alfa");
  });

  it("migrates equal v2 values without a provider call and refreshes their IDs independently", async () => {
    const translationsDir = tempDirs.make("openclaw-native-i18n-");
    const artifactPath = path.join(translationsDir, "sv.json");
    const open = testEntry("native.android.open", "android", "Open");
    const show = testEntry("native.apple.show", "apple", "Show");
    const view = testEntry("native.apple.view", "apple", "View");
    const entries = [view, show, open];
    await writeFile(
      artifactPath,
      JSON.stringify({
        version: 2,
        locale: "sv",
        translations: { [show.id]: "Visa", [view.id]: "Visa", [open.id]: "Visa" },
      }),
    );
    const options = {
      translationsDir,
      outputVersion: 3 as const,
      translate: async () => {
        throw new Error("complete locale must not require translation");
      },
    };
    expect(await syncNativeLocale("sv", entries, options)).toMatchObject({
      carried: 3,
      translated: 0,
    });
    const grouped = JSON.parse(await readFile(artifactPath, "utf8"));
    expect(grouped).toEqual({
      version: 3,
      locale: "sv",
      translations: { [`${open.id} ${show.id} ${view.id}`]: "Visa" },
    });
    expect(await syncNativeLocale("sv", entries, options)).toMatchObject({ changed: false });
    const rollback = { ...options, outputVersion: 2 as const };
    async function expectRollbackToRejectInventoryChanges() {
      const originalBytes = await readFile(artifactPath, "utf8");
      const added = testEntry("native.android.new", "android", "New");
      for (const changedInventory of [entries.slice(1), [...entries, added]]) {
        await expect(syncNativeLocale("sv", changedInventory, rollback)).rejects.toThrow(
          "cannot restore sv to v2 without changing stored translations",
        );
        expect(await readFile(artifactPath, "utf8")).toBe(originalBytes);
      }
    }
    await expectRollbackToRejectInventoryChanges();
    await syncNativeLocale("sv", entries, {
      ...options,
      refreshIds: [open.id],
      translate: async (pending) => {
        expect(pending.map((entry) => entry.id)).toEqual([open.id]);
        return new Map([[open.id, "Öppna"]]);
      },
    });
    const edited = { [open.id]: "Öppna", [show.id]: "Visa", [view.id]: "Visa" };
    expect(JSON.parse(await readFile(artifactPath, "utf8")).translations).toEqual({
      [open.id]: "Öppna",
      [`${show.id} ${view.id}`]: "Visa",
    });

    expect(await syncNativeLocale("sv", entries, rollback)).toMatchObject({
      changed: true,
      translated: 0,
    });
    expect(JSON.parse(await readFile(artifactPath, "utf8"))).toEqual({
      version: 2,
      locale: "sv",
      translations: edited,
    });
    expect(await syncNativeLocale("sv", entries, rollback)).toMatchObject({ changed: false });
    await expectRollbackToRejectInventoryChanges();
  });

  it("rejects invalid native placeholders inside the translation batch", async () => {
    const translationsDir = tempDirs.make("openclaw-native-i18n-");
    const entry = testEntry("native.apple.progress", "apple", "Processed %lld of %@");
    let translatorReturned = false;

    await expect(
      syncNativeLocale("sv", [entry], {
        translationsDir,
        translate: async (_pending, locale, validateTranslation) => {
          const translated = "Bearbetade %@";
          validateTranslation?.(entry.source, translated, entry.id, locale);
          translatorReturned = true;
          return new Map([[entry.id, translated]]);
        },
      }),
    ).rejects.toThrow(`native translation changed placeholders or line breaks for sv:${entry.id}`);
    expect(translatorReturned).toBe(false);
  });

  it("retranslates existing native strings only when a full refresh is requested", async () => {
    const translationsDir = tempDirs.make("openclaw-native-i18n-");
    const entry = testEntry("native.apple.open", "apple", "Open");
    await syncNativeLocale("sv", [entry], {
      translationsDir,
      translate: async () => new Map([[entry.id, "Tidigare"]]),
    });
    const refreshed = await syncNativeLocale("sv", [entry], {
      force: true,
      translationsDir,
      translate: async (pending) => new Map(pending.map((item) => [item.id, "Öppna"])),
    });
    expect(refreshed.translated).toBe(1);
    expect(
      JSON.parse(await readFile(path.join(translationsDir, "sv.json"), "utf8")).translations,
    ).toEqual({ [entry.id]: "Öppna" });
  });

  it.each(["clean", "missing", "legacy", "legacy-missing"])(
    "adds selected refresh to ordinary %s locale work",
    async (scenario) => {
      const translationsDir = tempDirs.make("openclaw-native-i18n-");
      const selected = testEntry("native.apple.open", "apple", "Open");
      const other = testEntry("native.apple.close", "apple", "Close");
      const artifactPath = path.join(translationsDir, "sv.json");
      await syncNativeLocale("sv", [selected, other], {
        translationsDir,
        translate: async () =>
          new Map([
            [selected.id, "Tidigare"],
            [other.id, "Stäng"],
          ]),
      });
      const previous = JSON.parse(await readFile(artifactPath, "utf8"));
      if (scenario === "missing") {
        delete previous.translations[other.id];
      }
      if (scenario.startsWith("legacy")) {
        previous.version = 1;
        previous.entries = [
          { id: selected.id, source: selected.source, translated: "Tidigare" },
          { id: other.id, source: other.source, translated: "Stäng" },
        ];
        if (scenario === "legacy-missing") {
          previous.entries.pop();
        }
        delete previous.translations;
      }
      await writeFile(artifactPath, JSON.stringify(previous));
      const pendingIds: string[] = [];
      await syncNativeLocale("sv", [selected, other], {
        refreshIds: [selected.id, selected.id],
        translationsDir,
        translate: async (pending) => {
          pendingIds.push(...pending.map((entry) => entry.id));
          return new Map(pending.map((entry) => [entry.id, "Uppdaterad"]));
        },
      });
      const refreshOther = scenario !== "clean" && scenario !== "legacy";
      expect(pendingIds.toSorted()).toEqual(
        (refreshOther ? [selected.id, other.id] : [selected.id]).toSorted(),
      );
      const updated = JSON.parse(await readFile(artifactPath, "utf8")) as NativeTranslationArtifact;
      expect(expandNativeTranslations("sv", updated.version, updated.translations)).toEqual({
        [selected.id]: "Uppdaterad",
        [other.id]: refreshOther ? "Uppdaterad" : "Stäng",
      });
    },
  );

  it("translates only entries read by an app catalog or permission prompt", async () => {
    const translationsDir = tempDirs.make("openclaw-native-i18n-");
    const entries = assignNativeI18nIds([
      testCandidate("apple", "apps/ios/Screen.swift", 1, String.raw`Turn \(number)`),
      testCandidate(
        "apple",
        "apps/ios/Screen.swift",
        2,
        String.raw`^[\(count) photo](inflect: true)`,
      ),
      testCandidate("apple", "apps/ios/Sources/Info.plist", 3, "Camera access", "plist-string"),
      testCandidate("apple", "apps/macos/Sources/OpenClawCLI/Tool.swift", 4, "Console only"),
      testCandidate("android", "apps/android/Screen.kt", 5, "Turn ${number}"),
    ]);
    const unused = expectDefined(
      entries.find((entry) => entry.source === "Console only"),
      "CLI entry",
    );
    const selected = entries.filter(
      (entry) => !["Console only", String.raw`Turn \(number)`].includes(entry.source),
    );
    await syncNativeLocale("sv", entries, {
      translationsDir,
      translate: async (pending) => {
        expect(pending.map((entry) => entry.id).toSorted()).toEqual(
          selected.map((entry) => entry.id).toSorted(),
        );
        return new Map(pending.map((entry) => [entry.id, entry.source]));
      },
    });
    const artifact = JSON.parse(await readFile(path.join(translationsDir, "sv.json"), "utf8"));
    expect(() => validateNativeLocaleArtifact("sv", entries, artifact)).not.toThrow();
    await expect(
      syncNativeLocale("sv", entries, { translationsDir, refreshIds: [unused.id] }),
    ).rejects.toThrow("unused by app resources");
  });

  it("rejects unknown refresh IDs before provider calls or artifact writes", async () => {
    const translationsDir = tempDirs.make("openclaw-native-i18n-");
    const artifactPath = path.join(translationsDir, "sv.json");
    let called = false;
    await writeFile(artifactPath, "existing artifact bytes");
    await expect(
      syncNativeLocale("sv", [testEntry("native.apple.open", "apple", "Open")], {
        refreshIds: ["native.apple.unknown"],
        translationsDir,
        translate: async () => {
          called = true;
          return new Map();
        },
      }),
    ).rejects.toThrow("unknown native refresh ID");
    expect(called).toBe(false);
    expect(await readFile(artifactPath, "utf8")).toBe("existing artifact bytes");
  });

  it("validates and normalizes bounded CLI refresh selectors", () => {
    const base = ["sync", "--write", "--locale", "sv"];
    expect(
      parseNativeI18nCommand([
        ...base,
        "--refresh-id",
        "native.apple.b",
        "--refresh-id",
        "native.apple.a",
        "--refresh-id",
        "native.apple.b",
      ]).refreshIds,
    ).toEqual(["native.apple.a", "native.apple.b"]);
    const ids = Array.from({ length: 64 }, (_, index) => `native.apple.${index}`);
    const firstId = expectDefined(ids[0], "first refresh ID");
    expect(
      parseNativeI18nCommand([
        ...base,
        ...ids.flatMap((id) => ["--refresh-id", id]),
        "--refresh-id",
        firstId,
      ]).refreshIds,
    ).toHaveLength(64);
    expect(() =>
      parseNativeI18nCommand([
        ...base,
        ...[...ids, "native.apple.extra"].flatMap((id) => ["--refresh-id", id]),
      ]),
    ).toThrow("64 distinct");
    expect(() => parseNativeI18nCommand([...base, "--refresh-id"])).toThrow("requires an ID");
    expect(() => parseNativeI18nCommand([...base, "--refresh-id", "--force"])).toThrow(
      "requires an ID",
    );
    expect(() => parseNativeI18nCommand([...base, "--force", "--refresh-id", firstId])).toThrow(
      "cannot combine",
    );
    for (const args of [
      ["sync"],
      ["sync", "--write"],
      ["sync", "--locale", "sv"],
      ["baseline", "--write"],
      ["check"],
      ["verify"],
    ]) {
      expect(() => parseNativeI18nCommand([...args, "--refresh-id", firstId])).toThrow(
        "requires `sync --write --locale",
      );
    }
  });

  it("rejects native printf placeholder drift", async () => {
    const translationsDir = tempDirs.make("openclaw-native-i18n-");
    const cases = [
      {
        entry: testEntry(
          "native.android.certificate",
          "android",
          "Old fingerprint: %1$s\nNew fingerprint: %2$s",
        ),
        translated: "Gammalt fingeravtryck: %1$s",
      },
      {
        entry: testEntry("native.apple.failure", "apple", "Send failed: %@"),
        translated: "Sändningen misslyckades",
      },
      {
        entry: testEntry("native.apple.percent", "apple", "Context %@%% used"),
        translated: "Kontext %@ används",
      },
    ] satisfies Array<{ entry: NativeI18nEntry; translated: string }>;

    for (const { entry, translated } of cases) {
      await expect(
        syncNativeLocale("sv", [entry], {
          translationsDir,
          translate: async () => new Map([[entry.id, translated]]),
        }),
      ).rejects.toThrow(
        `native translation changed placeholders or line breaks for sv:${entry.id}`,
      );
    }
  });

  it("rejects invalid locale artifact structure and translations", () => {
    const inventory = [
      testEntry(
        "native.android.greeting",
        "android",
        "Hello ${name}\nNext",
        "apps/android/Greeting.kt",
      ),
      testEntry("native.apple.other", "apple", "Other", "apps/ios/Other.swift"),
    ];
    const greeting = expectDefined(inventory[0], "native greeting inventory entry");
    const other = expectDefined(inventory[1], "native other inventory entry");
    const createArtifact = (): NativeTranslationArtifact => ({
      version: 2,
      locale: "sv",
      translations: {
        [greeting.id]: "Hej ${name}\nNästa",
        [other.id]: "Annat",
      },
    });
    function withTranslation(id: string, value: string | number) {
      return (artifact: NativeTranslationArtifact) => ({
        ...artifact,
        translations: { ...artifact.translations, [id]: value },
      });
    }
    const placeholderError = `native translation changed placeholders or line breaks for sv:${greeting.id}`;
    const cases: Array<{
      expected: string;
      mutate: (artifact: NativeTranslationArtifact) => unknown;
    }> = [
      {
        expected: "version must be 2 or 3",
        mutate: (artifact) => ({ ...artifact, version: 1 }),
      },
      {
        expected: 'locale must be "sv"',
        mutate: (artifact) => ({ ...artifact, locale: "de" }),
      },
      {
        expected: `invalid native locale artifact sv: invalid or repeated native translation ID "${other.id}"`,
        mutate: (artifact) => ({
          ...artifact,
          version: 3,
          translations: { ...artifact.translations, [`${other.id} ${greeting.id}`]: "Annat" },
        }),
      },
      {
        expected: 'invalid native locale artifact sv: invalid or repeated native translation ID ""',
        mutate: (artifact) => ({
          ...artifact,
          version: 3,
          translations: { [`${greeting.id}  ${other.id}`]: "Annat" },
        }),
      },
      {
        expected: "translations must be a plain object",
        mutate: (artifact) => ({ ...artifact, translations: [] }),
      },
      {
        expected: `missing translation for ${other.id}`,
        mutate: (artifact) => {
          const { [other.id]: _, ...translations } = artifact.translations;
          return { ...artifact, translations };
        },
      },
      {
        expected: 'unknown translation id "native.apple.unknown"',
        mutate: withTranslation("native.apple.unknown", "Okänd"),
      },
      {
        expected: "translation must be a string for native.apple.unknown",
        mutate: withTranslation("native.apple.unknown", 12),
      },
      {
        expected: `translation must be nonempty for ${other.id}`,
        mutate: withTranslation(other.id, "  "),
      },
      {
        expected: placeholderError,
        mutate: withTranslation(greeting.id, "Hej\nNästa"),
      },
      {
        expected: placeholderError,
        mutate: withTranslation(greeting.id, "Hej ${name} Nästa"),
      },
    ];

    expect(validateNativeLocaleArtifact("sv", inventory, createArtifact())).toEqual([]);
    const obsolete = {
      ...createArtifact(),
      translations: { ...createArtifact().translations, "native.apple.unknown": "Okänd" },
    };
    const warnings: string[] = [];
    expect(
      validateNativeLocaleArtifact("sv", inventory, obsolete, (message) => warnings.push(message)),
    ).toEqual([]);
    expect(warnings).toEqual(['native locale sv: unknown translation id "native.apple.unknown"']);
    for (const testCase of cases) {
      expect(() =>
        validateNativeLocaleArtifact("sv", inventory, testCase.mutate(createArtifact())),
      ).toThrow(testCase.expected);
      if (testCase.expected !== 'unknown translation id "native.apple.unknown"') {
        expect(() =>
          validateNativeLocaleArtifact("sv", inventory, testCase.mutate(obsolete), (message) =>
            warnings.push(message),
          ),
        ).toThrow(testCase.expected);
      }
    }
  });

  it("validates locale refresh arguments before write paths run", () => {
    expect(parseNativeI18nCommand(["baseline", "--write"])).toEqual({
      command: "baseline",
      locale: undefined,
      write: true,
    });
    expect(parseNativeI18nCommand(["verify"])).toEqual({
      command: "verify",
      locale: undefined,
      write: false,
    });
    expect(parseNativeI18nCommand(["sync", "--write", "--locale", "sv"])).toEqual({
      command: "sync",
      locale: "sv",
      write: true,
    });
    expect(() => parseNativeI18nCommand(["sync", "--write", "--locale"])).toThrow(
      "requires a locale value",
    );
    expect(parseNativeI18nCommand(["sync", "--write", "--locale", "sv", "--force"]).force).toBe(
      true,
    );
    expect(() => parseNativeI18nCommand(["sync", "--write", "--force"])).toThrow(
      "requires `sync --write --locale",
    );
    expect(() => parseNativeI18nCommand(["sync", "--write", "--locale", "--write"])).toThrow(
      "requires a locale value",
    );
    expect(() => parseNativeI18nCommand(["sync", "--write", "--locale", "xx"])).toThrow(
      "unsupported native locale",
    );
    expect(() => parseNativeI18nCommand(["check", "--locale", "sv"])).toThrow(
      "requires `sync --write",
    );
    expect(() => parseNativeI18nCommand(["baseline"])).toThrow("requires `--write`");
    expect(() => parseNativeI18nCommand(["verify", "--write"])).toThrow(
      "does not accept `--write`",
    );
  });
});
