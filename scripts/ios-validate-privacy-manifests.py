#!/usr/bin/env python3
"""Check first-party privacy resource packaging in an extracted App Store app.

This validates declarations, not runtime data flows or App Store privacy labels.
"""
import pathlib
import plistlib
import sys
from xml.parsers.expat import ExpatError

PREFIX = "NSPrivacyAccessedAPICategory"
USER_DEFAULTS = {PREFIX + "UserDefaults": {"CA92.1"}}
FILE_TIMESTAMP = {PREFIX + "FileTimestamp": {"C617.1"}}
SDK_REQUIREMENTS = {
    "OpenClawKit_OpenClawKit.bundle": {
        **USER_DEFAULTS,
        **FILE_TIMESTAMP,
        PREFIX + "UserDefaults": {"CA92.1", "1C8F.1"},
        PREFIX + "SystemBootTime": {"35F9.1"},
    },
    "OpenClawKit_OpenClawNativeState.bundle": FILE_TIMESTAMP,
    "OpenClawKit_OpenClawChatUI.bundle": {
        **USER_DEFAULTS,
        PREFIX + "SystemBootTime": {"35F9.1"},
    },
}


def validate_manifest(bundle, required):
    path = bundle / "PrivacyInfo.xcprivacy"
    try:
        with path.open("rb") as source:
            manifest = plistlib.load(source)
    except (OSError, ValueError, ExpatError, plistlib.InvalidFileException) as error:
        raise ValueError(f"{bundle.name}/PrivacyInfo.xcprivacy: missing or invalid plist") from error
    if not isinstance(manifest, dict):
        raise ValueError(f"{bundle.name}: privacy manifest must be a dictionary")
    entries = manifest.get("NSPrivacyAccessedAPITypes")
    if not isinstance(entries, list):
        raise ValueError(f"{bundle.name}: NSPrivacyAccessedAPITypes must be an array")
    declarations = {}
    for entry in entries:
        if not isinstance(entry, dict):
            raise ValueError(f"{bundle.name}: API declaration must be a dictionary")
        category = entry.get("NSPrivacyAccessedAPIType")
        reasons = entry.get("NSPrivacyAccessedAPITypeReasons")
        if not isinstance(category, str) or not category.startswith(PREFIX):
            raise ValueError(f"{bundle.name}: invalid API category")
        if category in declarations:
            raise ValueError(f"{bundle.name}: duplicate API category {category}")
        if not isinstance(reasons, list) or not reasons or any(
            not isinstance(reason, str) or not reason.strip() for reason in reasons
        ):
            raise ValueError(f"{bundle.name}: {category} requires nonempty reason strings")
        declarations[category] = set(reasons)
    for category, reasons in required.items():
        if not reasons.issubset(declarations.get(category, set())):
            raise ValueError(f"{bundle.name}: missing required {category} reasons {sorted(reasons)}")


def validate_app(app):
    validate_manifest(app, {**USER_DEFAULTS, **FILE_TIMESTAMP})
    # Each executable has its own manifest; one in the host cannot cover an extension.
    for bundle in sorted(app.rglob("*")):
        if not bundle.is_dir():
            continue
        if bundle.suffix in (".app", ".appex"):
            validate_manifest(bundle, USER_DEFAULTS if bundle.name == "OpenClawWatchApp.app" else {})
        elif bundle.name in SDK_REQUIREMENTS:
            validate_manifest(bundle, SDK_REQUIREMENTS[bundle.name])
    # SwiftPM resources belong to each executable that links the product, not
    # any sibling found recursively. Keep this aligned with project.yml and the
    # OpenClawKit -> OpenClawNativeState dependency in Package.swift.
    consumers = {
        app: SDK_REQUIREMENTS,
        app / "PlugIns/OpenClawShareExtension.appex": (
            "OpenClawKit_OpenClawKit.bundle", "OpenClawKit_OpenClawNativeState.bundle",
        ),
        app / "Watch/OpenClawWatchApp.app": (
            "OpenClawKit_OpenClawKit.bundle", "OpenClawKit_OpenClawNativeState.bundle",
        ),
    }
    for consumer, names in consumers.items():
        if not consumer.is_dir():
            continue
        for name in names:
            if not (consumer / name).is_dir():
                raise ValueError(f"{consumer.name}: missing SwiftPM privacy resource bundle {name}")


def main():
    if len(sys.argv) != 2:
        print("Usage: ios-validate-privacy-manifests.py <extracted.app>", file=sys.stderr)
        return 2
    try:
        validate_app(pathlib.Path(sys.argv[1]))
    except ValueError as error:
        print(f"Invalid IPA: {error}", file=sys.stderr)
        return 1
    print("Validated first-party privacy manifest packaging (not runtime data use).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
