// swift-tools-version: 6.3
// Package manifest for the OpenClaw macOS companion (menu bar app + IPC library).

import Foundation
import PackageDescription

// Packaging builds the engine first; ordinary app builds need no Rust and keep the system recognizer.
let onDeviceDictation = ProcessInfo.processInfo.environment["OPENCLAW_TINYASR_NATIVE"] == "1"
let dictationPackages: [Package.Dependency] = onDeviceDictation
    ? [.package(path: "../shared/OpenClawTinyASR")] : []
let dictationDependencies: [Target.Dependency] = onDeviceDictation
    ? [.product(name: "OpenClawTinyASR", package: "OpenClawTinyASR")] : []
let dictationSettings: [SwiftSetting] = onDeviceDictation ? [.define("OPENCLAW_TINYASR_NATIVE")] : []
let dictationLinkerSettings: [LinkerSetting] = onDeviceDictation
    ? [.unsafeFlags(["-L\(Context.packageDirectory)/../shared/OpenClawTinyASR/.build/macos"])] : []

let package = Package(
    name: "OpenClaw",
    platforms: [
        .macOS("26.2"),
    ],
    products: [
        .library(name: "OpenClawIPC", targets: ["OpenClawIPC"]),
        .library(name: "OpenClawDiscovery", targets: ["OpenClawDiscovery"]),
        .executable(name: "OpenClaw", targets: ["OpenClaw"]),
        .executable(name: "openclaw-mac", targets: ["OpenClawMacCLI"]),
    ],
    dependencies: dictationPackages + [
        .package(url: "https://github.com/sindresorhus/KeyboardShortcuts", exact: "3.1.0"),
        .package(url: "https://github.com/swiftlang/swift-subprocess.git", from: "1.0.0"),
        .package(url: "https://github.com/apple/swift-log.git", from: "1.15.1"),
        .package(url: "https://github.com/sparkle-project/Sparkle", exact: "2.11.1"),
        .package(url: "https://github.com/openclaw/Peekaboo.git", exact: "4.9.12"),
        .package(url: "https://github.com/pointfreeco/swift-concurrency-extras", from: "1.4.1"),
        .package(path: "../shared/OpenClawKit"),
        .package(path: "../shared/OpenClawMLXTTSProtocol"),
        .package(path: "../shared/OpenClawKit/Tests/OpenClawWebKitTestSupport"),
        .package(path: "../swabble"),
    ],
    targets: [
        .target(
            name: "OpenClawCameraPTZNative",
            path: "Sources/OpenClawCameraPTZNative",
            publicHeadersPath: "include",
            linkerSettings: [
                .linkedFramework("CoreFoundation"),
                .linkedFramework("IOKit"),
            ]),
        .target(
            name: "OpenClawIPC",
            dependencies: [.product(name: "OpenClawNativeState", package: "OpenClawKit")],
            swiftSettings: [
                .enableUpcomingFeature("StrictConcurrency"),
            ]),
        .target(
            name: "OpenClawDiscovery",
            dependencies: [
                .product(name: "OpenClawKit", package: "OpenClawKit"),
                .product(name: "Subprocess", package: "swift-subprocess"),
            ],
            path: "Sources/OpenClawDiscovery",
            swiftSettings: [
                .enableUpcomingFeature("StrictConcurrency"),
            ]),
        .executableTarget(
            name: "OpenClaw",
            dependencies: dictationDependencies + [
                "OpenClawIPC",
                "OpenClawDiscovery",
                "OpenClawCameraPTZNative",
                .product(name: "OpenClawNativeState", package: "OpenClawKit"),
                .product(name: "OpenClawKit", package: "OpenClawKit"),
                .product(name: "OpenClawChatUI", package: "OpenClawKit"),
                .product(name: "OpenClawMLXTTSProtocol", package: "OpenClawMLXTTSProtocol"),
                .product(name: "OpenClawProtocol", package: "OpenClawKit"),
                .product(name: "SwabbleKit", package: "swabble"),
                .product(name: "Subprocess", package: "swift-subprocess"),
                .product(name: "Logging", package: "swift-log"),
                .product(name: "Sparkle", package: "Sparkle"),
                .product(name: "PeekabooBridge", package: "Peekaboo"),
                .product(name: "PeekabooAutomationKit", package: "Peekaboo"),
                .product(name: "ConcurrencyExtras", package: "swift-concurrency-extras"),
                .product(name: "KeyboardShortcuts", package: "KeyboardShortcuts"),
            ],
            exclude: [
                "Resources/Info.plist",
                "Resources/Localizable.xcstrings",
            ],
            resources: [
                .copy("Resources/OpenClaw.icns"),
                .copy("Resources/NativeSessionCatalogs.json"),
                .copy("Resources/AppIcons"),
                .copy("Resources/DeviceModels"),
                .copy("Resources/ProviderIcons"),
            ],
            swiftSettings: dictationSettings + [
                .enableUpcomingFeature("StrictConcurrency"),
            ],
            linkerSettings: dictationLinkerSettings),
        .executableTarget(
            name: "OpenClawMacCLI",
            dependencies: [
                "OpenClawIPC",
                "OpenClawDiscovery",
                .product(name: "OpenClawNativeState", package: "OpenClawKit"),
                .product(name: "OpenClawKit", package: "OpenClawKit"),
                .product(name: "OpenClawProtocol", package: "OpenClawKit"),
            ],
            path: "Sources/OpenClawMacCLI",
            swiftSettings: [
                .enableUpcomingFeature("StrictConcurrency"),
            ]),
        .testTarget(
            name: "OpenClawIPCTests",
            dependencies: [
                "OpenClawIPC",
                .product(name: "OpenClawNativeState", package: "OpenClawKit"),
                "OpenClaw",
                "OpenClawMacCLI",
                "OpenClawDiscovery",
                .product(name: "OpenClawWebKitTestSupport", package: "OpenClawWebKitTestSupport"),
                .product(name: "OpenClawChatUI", package: "OpenClawKit"),
                .product(name: "OpenClawKit", package: "OpenClawKit"),
                .product(name: "OpenClawMLXTTSProtocol", package: "OpenClawMLXTTSProtocol"),
                .product(name: "OpenClawProtocol", package: "OpenClawKit"),
                .product(name: "SwabbleKit", package: "swabble"),
            ],
            swiftSettings: [
                .enableUpcomingFeature("StrictConcurrency"),
                .enableExperimentalFeature("SwiftTesting"),
            ]),
    ])
