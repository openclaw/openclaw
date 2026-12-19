import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  installStablePairingFixture,
  needsStablePairingFixture,
} from "../../scripts/lib/ios-release-pairing-fixture.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

it("limits the pairing driver to the exact frozen stable checkout", () => {
  const client = {
    clientRoot: "stable",
    clientSha: "7ee53dbe2ecd10dd503a769da5d1395b4fa25e36",
    clientReleaseTag: "v2026.12.12",
  };
  expect(needsStablePairingFixture(client)).toBe(true);
  expect(needsStablePairingFixture({ ...client, clientSha: "a".repeat(40) })).toBe(false);
  expect(needsStablePairingFixture({ ...client, clientReleaseTag: "v2026.12.11" })).toBe(false);
  expect(needsStablePairingFixture({})).toBe(false);
});

it("redirects only the generated test reference, retaining source bytes and unrelated assertions", async () => {
  const root = dirs.make("ios-stable-pairing-");
  const ios = path.join(root, "apps/ios");
  const name = "OpenClawSnapshotUITests+Helpers.swift";
  const helper = path.join(ios, "UITests", name);
  const project = path.join(ios, "OpenClaw.xcodeproj/project.pbxproj");
  const source = `        XCTAssertTrue(app.staticTexts["You're connected"].waitForExistence(timeout: 45))
        app.buttons["Go to Chat"].tap()
        return app
        XCTAssertTrue(app.menuItems["Paste"].waitForExistence(timeout: 3))
        app.buttons["Apply"].tap()`;
  const app = 'isa = PBXFileReference; path = App.swift; sourceTree = "<group>";';
  const ref = `isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = "${name}"; sourceTree = "<group>";`;
  mkdirSync(path.dirname(helper), { recursive: true });
  mkdirSync(path.dirname(project));
  writeFileSync(helper, source);
  writeFileSync(project, `${app}\n${ref}\n${ref}`);
  await expect(installStablePairingFixture(root)).rejects.toThrow(
    "unexpected-stable-ios-pairing-fixture",
  );
  writeFileSync(project, `${app}\n${ref}`);
  await installStablePairingFixture(root);
  expect(readFileSync(helper, "utf8")).toBe(source);
  const overlay = `build/StableClientUITests/${name}`;
  expect(readFileSync(project, "utf8")).toBe(
    `${app}\nisa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = "${overlay}"; sourceTree = SOURCE_ROOT;`,
  );
  const driver = readFileSync(path.join(ios, overlay), "utf8");
  const review = driver.indexOf('let stagedReview = app.buttons["Use Manual Setup"]');
  const dismiss = driver.indexOf("guard apply.waitForNonExistence(timeout: 5)");
  const connect = driver.indexOf(
    'app.buttons.matching(NSPredicate(format: "label == %@", "Connect"))',
  );
  const reveal = driver.indexOf("for _ in 0..<3 where !stagedReview.isHittable");
  const enabled = driver.indexOf(String.raw`stagedReview.wait(for: \.isEnabled`);
  const filter = driver.indexOf("controls.allElementsBoundByIndex.filter");
  const unique = driver.indexOf("guard adjacent.count == 1, let connect = adjacent.first");
  const recheck = driver.indexOf("stagedReview.frame == reviewFrame");
  expect(review).toBeGreaterThanOrEqual(0);
  expect(dismiss).toBeGreaterThan(review);
  expect(connect).toBeGreaterThan(dismiss);
  expect(reveal).toBeGreaterThan(connect);
  expect(enabled).toBeGreaterThan(reveal);
  expect(filter).toBeGreaterThan(enabled);
  expect(driver).not.toContain("controls.firstMatch");
  expect(driver).toContain("guard button.isEnabled, button.isHittable");
  expect(driver).toContain("let gap = reviewFrame.minY - row.maxY");
  expect(driver).toContain("row.maxX > reviewFrame.minX && row.minX < reviewFrame.maxX");
  expect(driver).toContain("gap >= -2 && gap < max(row.height, reviewFrame.height)");
  expect(unique).toBeGreaterThan(filter);
  expect(recheck).toBeGreaterThan(unique);
  expect(driver.indexOf("connect.tap()")).toBeGreaterThan(recheck);
  expect(driver).toContain("app.swipeDown()");
  expect(driver).toContain("app.swipeUp()");
  expect(driver).toContain(
    "connect.tap()\n        XCTAssertTrue(self.destinationAnchor(in: app, destination: initialDestination)",
  );
  expect(driver).toContain(String.raw`.wait(for: \.isHittable, toEqual: true, timeout: 45))`);
  expect(driver.endsWith(source.slice(source.indexOf("        return app")))).toBe(true);
});
