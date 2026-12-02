// swift-tools-version: 6.3
import PackageDescription

let package = Package(
    name: "MarkdownRemountBenchmark",
    platforms: [.macOS(.v15)],
    dependencies: [.package(path: "../..")],
    targets: [
        .testTarget(name: "Bench", dependencies: [.product(name: "OpenClawChatUI", package: "OpenClawKit")]),
    ])
