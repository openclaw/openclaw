"""Source packaging contract; run with python3 -m unittest discover -s test/scripts -p 'test_ios_privacy*.py'."""
import pathlib
import plistlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]


class PrivacyResourcesTests(unittest.TestCase):
    def test_xcodegen_copies_each_target_manifest(self):
        project = (ROOT / "apps/ios/project.yml").read_text().split("\ntargets:\n", 1)[1]
        targets = {
            "OpenClaw": "Resources",
            "OpenClawShareExtension": "ShareExtension",
            "OpenClawActivityWidget": "ActivityWidget",
            "OpenClawWatchApp": "WatchApp",
        }
        for target, directory in targets.items():
            with self.subTest(target=target):
                body = re.search(rf"^  {target}:\n(.*?)(?=^  \w+:|\Z)", project, re.M | re.S)[1]
                self.assertIn(f"- path: {directory}/PrivacyInfo.xcprivacy\n        buildPhase: resources", body)
                manifest = ROOT / "apps/ios" / directory / "PrivacyInfo.xcprivacy"
                self.assertIsInstance(plistlib.loads(manifest.read_bytes())["NSPrivacyAccessedAPITypes"], list)

    def test_swiftpm_packages_each_library_manifest(self):
        package = (ROOT / "apps/shared/OpenClawKit/Package.swift").read_text()
        for target, resource in [
            ("OpenClawKit", "Resources"),
            ("OpenClawNativeState", "PrivacyInfo.xcprivacy"),
            ("OpenClawChatUI", "Resources/PrivacyInfo.xcprivacy"),
        ]:
            with self.subTest(target=target):
                body = package.split(f'path: "Sources/{target}",', 1)[1].split("swiftSettings:", 1)[0]
                self.assertRegex(body, rf'\.(?:copy|process)\("{resource}"\)')
                path = ROOT / "apps/shared/OpenClawKit/Sources" / target / resource
                if path.is_dir():
                    path /= "PrivacyInfo.xcprivacy"
                declarations = plistlib.loads(path.read_bytes())
                self.assertNotIn("NSPrivacyCollectedDataTypes", declarations)
                self.assertNotIn("NSPrivacyTracking", declarations)


if __name__ == "__main__":
    unittest.main()
