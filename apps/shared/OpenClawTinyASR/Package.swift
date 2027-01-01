// swift-tools-version: 6.3

import PackageDescription

let package = Package(
    name: "OpenClawTinyASR",
    platforms: [
        .iOS(.v18),
        .macOS(.v15),
    ],
    products: [
        .library(name: "OpenClawTinyASR", targets: ["OpenClawTinyASR"]),
    ],
    dependencies: [
        .package(path: "../OpenClawKit"),
    ],
    targets: [
        .systemLibrary(name: "CTinyASR", path: "Sources/CTinyASR"),
        .target(
            name: "OpenClawTinyASR",
            dependencies: [
                "CTinyASR",
                .product(name: "OpenClawKit", package: "OpenClawKit"),
            ],
            swiftSettings: [
                .enableUpcomingFeature("StrictConcurrency"),
            ]),
    ])
