// swift-tools-version: 6.3
import PackageDescription

// The ordinary Kit tests use debug-only hooks. Build just this workload against the Release library.

let package = Package(
    name: "TranscriptProjectionBenchmark",
    platforms: [.macOS(.v15)],
    dependencies: [.package(path: "../..")],
    targets: [.testTarget(
        name: "TranscriptProjectionBenchmarkTests",
        dependencies: [.product(name: "OpenClawChatUI", package: "OpenClawKit")],
        path: ".",
        sources: ["TranscriptProjectionBenchmark.swift"])])
