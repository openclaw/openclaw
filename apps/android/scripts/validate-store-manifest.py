#!/usr/bin/env python3
"""Check the merged release manifest, not just first-party declarations."""

import argparse
import sys
import xml.etree.ElementTree as ET

ANDROID = "{http://schemas.android.com/apk/res/android}"
# New-app/update requirements effective August 31, 2026. Wear has its own floor.
MIN_TARGET_SDK = {"phone": 36, "wear": 35}
SIDELOAD_PERMISSIONS = {
    "ACCESS_BACKGROUND_LOCATION",
    "FOREGROUND_SERVICE_LOCATION",
    "READ_SMS",
    "SEND_SMS",
    "RECEIVE_SMS",
    "RECEIVE_MMS",
    "RECEIVE_WAP_PUSH",
    "READ_CALL_LOG",
    "WRITE_CALL_LOG",
    "PROCESS_OUTGOING_CALLS",
    "READ_MEDIA_IMAGES",
    "READ_MEDIA_VIDEO",
    "READ_MEDIA_VISUAL_USER_SELECTED",
    "READ_EXTERNAL_STORAGE",
    "WRITE_EXTERNAL_STORAGE",
    "MANAGE_EXTERNAL_STORAGE",
    "QUERY_ALL_PACKAGES",
    "REQUEST_INSTALL_PACKAGES",
}


def validate_manifest(manifest, form_factor, require_target=True):
    if manifest.tag != "manifest":
        raise ValueError("Expected a merged Android manifest")
    sdk = manifest.find("uses-sdk")
    target = sdk.get(ANDROID + "targetSdkVersion", "") if sdk is not None else ""
    # Feature modules may inherit the base target SDK.
    if (target or require_target) and (not target.isascii() or not target.isdecimal()):
        raise ValueError("Merged manifest must declare a numeric targetSdkVersion")
    minimum = MIN_TARGET_SDK[form_factor]
    if target and int(target) < minimum:
        raise ValueError(f"{form_factor} targetSdkVersion {target} is below {minimum}")

    forbidden = {"android.permission." + name for name in SIDELOAD_PERMISSIONS}
    # Both spellings grant permissions; maxSdkVersion does not make them store-safe.
    for tag in ("uses-permission", "uses-permission-sdk-23", "uses-permission-sdk-m"):
        for permission in manifest.findall(tag):
            name = permission.get(ANDROID + "name")
            if name in forbidden:
                raise ValueError(f"Sideload-only permission in {form_factor} release: {name}")
    for service in manifest.findall("application/service"):
        if service.get(ANDROID + "permission") == "android.permission.BIND_ACCESSIBILITY_SERVICE":
            raise ValueError(f"Sideload-only accessibility service in {form_factor} release")


def validate(path, form_factor):
    validate_manifest(ET.parse(path).getroot(), form_factor)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--form-factor", choices=MIN_TARGET_SDK, required=True)
    args = parser.parse_args()
    try:
        validate(args.manifest, args.form_factor)
    except (OSError, ET.ParseError, ValueError) as error:
        print(f"Android store manifest validation failed: {error}", file=sys.stderr)
        return 1
    print(f"Validated {args.form_factor} merged release manifest")
    return 0


if __name__ == "__main__":
    sys.exit(main())
