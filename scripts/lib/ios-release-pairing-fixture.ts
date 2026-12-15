import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export function needsStablePairingFixture(client: {
  clientSha?: string;
  clientReleaseTag?: string;
  clientRoot?: string;
}) {
  return (
    Boolean(client.clientRoot) &&
    client.clientReleaseTag === "v2026.12.12" &&
    client.clientSha === "7ee53dbe2ecd10dd503a769da5d1395b4fa25e36"
  );
}

export async function installStablePairingFixture(clientRoot: string) {
  const ios = path.join(clientRoot, "apps/ios");
  const helper = "OpenClawSnapshotUITests+Helpers.swift";
  const project = path.join(ios, "OpenClaw.xcodeproj/project.pbxproj");
  const source = await readFile(path.join(ios, "UITests", helper), "utf8");
  const generated = await readFile(project, "utf8");
  const legacy = `        XCTAssertTrue(app.staticTexts["You're connected"].waitForExistence(timeout: 45))
        app.buttons["Go to Chat"].tap()`;
  const staged = String.raw`        // The manual form also has a Connect button. Wait for the staged review first.
        let stagedReview = app.buttons["Use Manual Setup"]
        guard stagedReview.waitForExistence(timeout: 5) else {
            XCTFail("Staged setup review did not appear")
            return app
        }
        let apply = app.buttons["Apply"]
        guard apply.waitForNonExistence(timeout: 5) else {
            XCTFail("Manual setup did not dismiss")
            return app
        }
        let controls = app.buttons.matching(NSPredicate(format: "label == %@", "Connect"))
        let connect = controls.firstMatch
        guard connect.waitForExistence(timeout: 5) else {
            XCTFail("Staged Connect label missing")
            return app
        }
        guard controls.count == 1 else {
            XCTFail("Staged Connect label ambiguous")
            return app
        }
        guard connect.wait(for: \.isEnabled, toEqual: true, timeout: 5) else {
            XCTFail("Staged Connect remained disabled")
            return app
        }
        // The form can retain the manual entry scroll position across the transition.
        for _ in 0..<3 where !connect.isHittable {
            if connect.frame.midY < app.frame.midY {
                app.swipeDown()
            } else {
                app.swipeUp()
            }
        }
        guard stagedReview.exists, controls.count == 1, connect.isEnabled,
              connect.wait(for: \.isHittable, toEqual: true, timeout: 5) else {
            XCTFail("Staged Connect not hittable after revealing the review row")
            return app
        }
        connect.tap()
        XCTAssertTrue(self.destinationAnchor(in: app, destination: initialDestination)
            .wait(for: \.isHittable, toEqual: true, timeout: 45))`;
  const reference =
    /(isa = PBXFileReference; [^{}\n]*?)path = "?OpenClawSnapshotUITests\+Helpers\.swift"?; sourceTree = "<group>";/gu;
  if (source.split(legacy).length !== 2 || generated.match(reference)?.length !== 1) {
    throw new Error("unexpected-stable-ios-pairing-fixture");
  }
  const overlay = `build/StableClientUITests/${helper}`;
  await mkdir(path.dirname(path.join(ios, overlay)), { recursive: true });
  await writeFile(path.join(ios, overlay), source.replace(legacy, staged));
  await writeFile(
    project,
    generated.replace(reference, `$1path = "${overlay}"; sourceTree = SOURCE_ROOT;`),
  );
}
