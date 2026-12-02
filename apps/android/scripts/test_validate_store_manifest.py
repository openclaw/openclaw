"""Run with python3 -m unittest discover -s apps/android/scripts."""

import pathlib
import subprocess
import sys
import tempfile
import unittest

VALIDATOR = pathlib.Path(__file__).with_name("validate-store-manifest.py")


class StoreManifestTest(unittest.TestCase):
    def run_validator(self, form_factor, body):
        with tempfile.TemporaryDirectory() as directory:
            manifest = pathlib.Path(directory) / "AndroidManifest.xml"
            # Deliberately use a different prefix: Android attributes are namespaced.
            manifest.write_text(
                '<manifest xmlns:a="http://schemas.android.com/apk/res/android">'
                + body + "</manifest>", encoding="utf-8"
            )
            return subprocess.run(
                [sys.executable, str(VALIDATOR), "--form-factor", form_factor,
                 "--manifest", str(manifest)], capture_output=True, text=True, check=False
            )

    def test_target_sdk_by_form_factor(self):
        for form_factor, target, accepted in (
            ("phone", 36, True), ("phone", 35, False),
            ("wear", 35, True), ("wear", 34, False), ("wear", 36, True),
        ):
            with self.subTest(form_factor=form_factor, target=target):
                result = self.run_validator(
                    form_factor, f'<uses-sdk a:targetSdkVersion="{target}"/>'
                    '<uses-permission a:name="android.permission.RECORD_AUDIO"/>'
                )
                self.assertEqual(result.returncode, 0 if accepted else 1, result.stderr)
                if not accepted:
                    self.assertIn("is below", result.stderr)

    def test_rejects_merged_sideload_permissions_and_services(self):
        for declaration in (
            '<uses-permission a:name="android.permission.READ_SMS"/>',
            '<uses-permission-sdk-23 a:name="android.permission.READ_CALL_LOG" a:maxSdkVersion="32"/>',
            '<uses-permission-sdk-m a:name="android.permission.ACCESS_BACKGROUND_LOCATION"/>',
            '<uses-permission a:name="android.permission.READ_MEDIA_IMAGES"/>',
            '<uses-permission a:name="android.permission.QUERY_ALL_PACKAGES"/>',
            '<uses-permission a:name="android.permission.REQUEST_INSTALL_PACKAGES"/>',
            '<application><service a:name="library.Service" a:enabled="false" '
            'a:permission="android.permission.BIND_ACCESSIBILITY_SERVICE"/></application>',
        ):
            for form_factor in ("phone", "wear"):
                with self.subTest(form_factor=form_factor, declaration=declaration):
                    result = self.run_validator(
                        form_factor, '<uses-sdk a:targetSdkVersion="36"/>' + declaration
                    )
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertIn("Sideload-only", result.stderr)

    def test_rejects_missing_preview_or_malformed_sdk(self):
        for body in ("", '<uses-sdk a:targetSdkVersion="VanillaIceCream"/>', "<uses-sdk>"):
            with self.subTest(body=body):
                result = self.run_validator("phone", body)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("Android store manifest validation failed", result.stderr)


if __name__ == "__main__":
    unittest.main()
