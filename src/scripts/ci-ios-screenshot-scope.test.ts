import { describe, expect, it } from "vitest";

const { detectChangedScope, shouldRunIosScreenshots } =
  await import("../../scripts/ci-changed-scope.mjs");

function captureForEdits(...paths: string[]) {
  return shouldRunIosScreenshots(paths, new Set(paths));
}

describe("shouldRunIosScreenshots", () => {
  it("conservatively routes screenshot-pipeline owners to release capture", () => {
    for (const changedPath of [
      "apps/ios/Sources/RootTabs.swift",
      "apps/ios/UITests/OpenClawSnapshotUITests.swift",
      "apps/ios/WatchApp/Sources/WatchVoiceControls.swift",
      "apps/ios/project.yml",
      "apps/ios/Tests/Info.plist",
      "apps/ios/Resources/Localizable.xcstrings",
      "apps/ios/fastlane/Fastfile",
      "apps/shared/OpenClawKit/Sources/OpenClawChatUI/ChatView.swift",
      "apps/shared/OpenClawKit/Tests/OpenClawWebKitTestSupport/Package.swift",
      "apps/shared/OpenClawKit/Tests/FutureTarget/Snapshot.swift",
      "apps/shared/OpenClawKit/Tests/OpenClawNativeStateTests/Fixtures/receipts.json",
      "apps/ios/ThirdParty/ESPProvision/Package.swift",
      "apps/swabble/Package.swift",
      "apps/swabble/Sources/SwabbleKit/WakeWordGate.swift",
      "scripts/ios-screenshots.sh",
      "scripts/ios-screenshot-evidence.mjs",
      "scripts/ios-screenshot-evidence.d.mts",
      "scripts/lib/ios-fastlane.sh",
      "scripts/ios-write-swift-filelist.mjs",
      "config/swiftformat",
    ]) {
      expect(shouldRunIosScreenshots([changedPath]), changedPath).toBe(true);
      expect(
        captureForEdits("apps/ios/Tests/NodeAppModelInvokeTests.swift", changedPath),
        changedPath,
      ).toBe(true);
    }

    for (const changedPath of [
      "apps/android/app/src/main/java/ai/openclaw/app/MainActivity.kt",
      "docs/ci.md",
      "ui/src/pages/activity/activity-page.tsx",
    ]) {
      expect(shouldRunIosScreenshots([changedPath]), changedPath).toBe(false);
      expect(
        captureForEdits("apps/ios/Tests/NodeAppModelInvokeTests.swift", changedPath),
        changedPath,
      ).toBe(false);
    }

    expect(shouldRunIosScreenshots([])).toBe(false);
    expect(shouldRunIosScreenshots(null)).toBe(true);
  });

  it.each([
    "apps/ios/Tests/NodeAppModelInvokeTests.swift",
    "apps/ios/Tests/Logic/WatchVoiceTurnTrackerTests.swift",
    "apps/ios/WatchTests/WatchSpeechPlaybackTests.swift",
    "apps/ios/ThirdParty/ESPProvision/Tests/ESPProvisionTests/Security2AdvertisementTests.swift",
    "apps/shared/OpenClawKit/Tests/OpenClawKitTests/ChatPasteboardTests.swift",
    "apps/shared/OpenClawKit/Tests/OpenClawNativeStateTests/OpenClawNativeStateSQLiteTests.swift",
    "apps/swabble/Tests/SwabbleKitTests/WakeWordGateTests.swift",
    "apps/swabble/Tests/swabbleTests/CLIProcessTests.swift",
  ])("keeps %s in native build scope without unrelated screenshot capture", (changedPath) => {
    expect(detectChangedScope([changedPath]).runIosBuild).toBe(true);
    expect(captureForEdits(changedPath)).toBe(false);
    expect(shouldRunIosScreenshots([changedPath])).toBe(true);
    expect(captureForEdits(changedPath, "apps/ios/UITests/SnapshotTests.swift")).toBe(true);
  });

  it("keeps XcodeGen coverage for missing linked macOS helpers", () => {
    const helper = "apps/macos/Tests/OpenClawIPCTests/TestWait.swift";
    expect(shouldRunIosScreenshots([helper], new Set())).toBe(true);
    expect(captureForEdits(helper)).toBe(false);
    expect(
      shouldRunIosScreenshots(["apps/macos/Tests/OpenClawIPCTests/Other.swift"], new Set()),
    ).toBe(false);
  });

  it("keeps screenshot capture wrappers inside the iOS build lane", () => {
    for (const changedPath of [
      "scripts/ios-screenshots.sh",
      "scripts/ios-screenshot-evidence.mjs",
      "scripts/ios-screenshot-evidence.d.mts",
      "scripts/lib/ios-fastlane.sh",
    ]) {
      expect(detectChangedScope([changedPath]).runIosBuild, changedPath).toBe(true);
    }
  });
});
