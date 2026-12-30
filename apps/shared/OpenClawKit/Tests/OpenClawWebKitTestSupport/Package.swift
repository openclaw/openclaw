// swift-tools-version: 6.3

import PackageDescription

let package = Package(
    name: "OpenClawWebKitTestSupport",
    platforms: [.macOS(.v15)],
    products: [
        .library(name: "OpenClawWebKitTestSupport", targets: ["OpenClawWebKitTestSupport"]),
    ],
    targets: [
        .target(
            name: "OpenClawWebKitTestSupport",
            linkerSettings: [.linkedFramework("WebKit")]),
    ])
