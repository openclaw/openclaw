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
        // The frozen Form puts Connect immediately above Use Manual Setup. Other
        // navigation layers can expose the same label, so never tap the first global match.
        for _ in 0..<3 where !stagedReview.isHittable {
            if stagedReview.frame.midY < app.frame.midY {
                app.swipeDown()
            } else {
                app.swipeUp()
            }
        }
        guard stagedReview.wait(for: \.isHittable, toEqual: true, timeout: 5),
              stagedReview.wait(for: \.isEnabled, toEqual: true, timeout: 5) else {
            XCTFail("Staged review row not actionable")
            return app
        }
        let reviewFrame = stagedReview.frame
        let adjacent = controls.allElementsBoundByIndex.filter { button in
            guard button.isEnabled, button.isHittable else { return false }
            let row = button.frame
            let gap = reviewFrame.minY - row.maxY
            return !row.isEmpty && row.midY < reviewFrame.midY &&
                row.maxX > reviewFrame.minX && row.minX < reviewFrame.maxX &&
                gap >= -2 && gap < max(row.height, reviewFrame.height)
        }
        guard adjacent.count == 1, let connect = adjacent.first else {
            XCTFail("Expected one actionable Connect directly above the staged review row")
            return app
        }
        guard stagedReview.isHittable, stagedReview.frame == reviewFrame,
              connect.label == "Connect", connect.isEnabled, connect.isHittable else {
            XCTFail("Staged controls changed before confirmation")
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
