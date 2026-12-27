import AppKit
import Foundation
import Observation
import OpenClawDiscovery
import OpenClawKit
import os

@Observable
@MainActor
final class TailscaleService {
    typealias InstallationProbe = @Sendable () -> Bool
    typealias StatusDataLoader = @Sendable (URL) async throws -> (Data, URLResponse)

    static let shared = TailscaleService()

    private static let tailscaleAPIEndpoint = "http://100.100.100.100/api/data"

    private let logger = Logger(subsystem: "ai.openclaw", category: "tailscale")

    private(set) var isInstalled = false
    private(set) var isAppInstalled = false
    private(set) var isRunning = false
    private(set) var tailscaleHostname: String?
    private(set) var tailscaleIP: String?
    private(set) var statusError: String?

    @ObservationIgnored private let appInstallationProbe: InstallationProbe
    @ObservationIgnored private let cliInstallationProbe: InstallationProbe
    @ObservationIgnored private let statusDataLoader: StatusDataLoader
    @ObservationIgnored private var statusCheckTask: Task<Void, Never>?

    private init() {
        self.appInstallationProbe = Self.detectAppInstallation
        self.cliInstallationProbe = Self.detectCLIInstallation
        self.statusDataLoader = Self.makeStatusDataLoader()
        Task { await self.checkTailscaleStatus() }
    }

    #if DEBUG
    init(
        isInstalled: Bool,
        isAppInstalled: Bool = false,
        isRunning: Bool,
        tailscaleHostname: String? = nil,
        tailscaleIP: String? = nil,
        statusError: String? = nil,
        appInstallationProbe: @escaping InstallationProbe = TailscaleService.detectAppInstallation,
        cliInstallationProbe: @escaping InstallationProbe = TailscaleService.detectCLIInstallation,
        statusDataLoader: @escaping StatusDataLoader = TailscaleService.makeStatusDataLoader())
    {
        self.isInstalled = isInstalled
        self.isAppInstalled = isAppInstalled
        self.isRunning = isRunning
        self.tailscaleHostname = tailscaleHostname
        self.tailscaleIP = tailscaleIP
        self.statusError = statusError
        self.appInstallationProbe = appInstallationProbe
        self.cliInstallationProbe = cliInstallationProbe
        self.statusDataLoader = statusDataLoader
    }
    #endif

    nonisolated static func hasExecutableCLI(at candidates: [String]) -> Bool {
        candidates.contains { FileManager.default.isExecutableFile(atPath: $0) }
    }

    struct TailscaleAPIResponse: Codable {
        let status: String
        let deviceName: String
        let tailnetName: String
        let iPv4: String?

        private enum CodingKeys: String, CodingKey {
            case status = "Status"
            case deviceName = "DeviceName"
            case tailnetName = "TailnetName"
            case iPv4 = "IPv4"
        }
    }

    private func fetchTailscaleStatus() async -> TailscaleAPIResponse? {
        guard let url = URL(string: Self.tailscaleAPIEndpoint) else {
            self.logger.error("Invalid Tailscale API URL")
            return nil
        }

        do {
            let (data, response) = try await self.statusDataLoader(url)
            guard let httpResponse = response as? HTTPURLResponse,
                  httpResponse.statusCode == 200
            else {
                self.logger.warning("Tailscale API returned non-200 status")
                return nil
            }

            let decoder = JSONDecoder()
            return try decoder.decode(TailscaleAPIResponse.self, from: data)
        } catch {
            self.logger.debug("Failed to fetch Tailscale status: \(String(describing: error))")
            return nil
        }
    }

    func checkTailscaleStatus() async {
        // Every caller that awaits a refresh must observe the same completed
        // status update; returning early here would expose stale state.
        if let statusCheckTask = self.statusCheckTask {
            await statusCheckTask.value
            return
        }

        let statusCheckTask = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.performTailscaleStatusCheck()
        }
        self.statusCheckTask = statusCheckTask
        await statusCheckTask.value
        self.statusCheckTask = nil
    }

    private func performTailscaleStatusCheck() async {
        let previousIP = self.tailscaleIP
        let appInstalled = self.appInstallationProbe()
        self.logger.info("Tailscale app installed: \(appInstalled)")
        let cliInstalled = self.cliInstallationProbe()
        self.logger.info("Tailscale CLI installed: \(cliInstalled)")
        let apiResponse = await self.fetchTailscaleStatus()
        let interfaceIPs = NetworkInterfaceIPv4.addresses().map(\.ip).filter { TailscaleNetwork.isTailnetIPv4($0) }
        let fallbackIP = interfaceIPs.first { $0 == apiResponse?.iPv4 } ?? interfaceIPs.first
        self.applyStatusEvidence(
            appInstalled: appInstalled,
            cliInstalled: cliInstalled,
            apiResponse: apiResponse,
            fallbackIP: fallbackIP)

        if previousIP != self.tailscaleIP {
            await GatewayEndpointStore.shared.refresh()
        }
    }

    func applyStatusEvidence(
        appInstalled: Bool,
        cliInstalled: Bool,
        apiResponse: TailscaleAPIResponse?,
        fallbackIP: String?)
    {
        let apiResponse: TailscaleAPIResponse? = apiResponse.flatMap { response in
            guard let ip = response.iPv4, TailscaleNetwork.isTailnetIPv4(ip), ip == fallbackIP else { return nil }
            return response
        }
        self.isAppInstalled = appInstalled
        self.isInstalled = appInstalled || cliInstalled || apiResponse != nil
        let trustedFallbackIP = self.isInstalled ? fallbackIP : nil

        if let apiResponse {
            self.isRunning = apiResponse.status.lowercased() == "running"

            if self.isRunning {
                let deviceName = apiResponse.deviceName
                    .lowercased()
                    .replacingOccurrences(of: " ", with: "-")
                let tailnetName = apiResponse.tailnetName
                    .replacingOccurrences(of: ".ts.net", with: "")
                    .replacingOccurrences(of: ".tailscale.net", with: "")

                self.tailscaleHostname = "\(deviceName).\(tailnetName).ts.net"
                self.tailscaleIP = apiResponse.iPv4
                self.statusError = nil

                self.logger.info(
                    "Tailscale running host=\(self.tailscaleHostname ?? "nil") ip=\(self.tailscaleIP ?? "nil")")
            } else {
                self.tailscaleHostname = nil
                self.tailscaleIP = nil
                self.statusError = "Tailscale is not running"
            }
        } else if let trustedFallbackIP {
            self.isRunning = true
            self.tailscaleHostname = nil
            self.tailscaleIP = trustedFallbackIP
            self.statusError = nil
            self.logger.info("Tailscale interface IP detected (fallback) ip=\(trustedFallbackIP, privacy: .public)")
        } else {
            self.isRunning = false
            self.tailscaleHostname = nil
            self.tailscaleIP = nil
            self.statusError = if appInstalled {
                "Please start the Tailscale app"
            } else if cliInstalled {
                "Please start the Tailscale daemon"
            } else {
                "Tailscale is not installed"
            }
            if appInstalled {
                self.logger.info("Tailscale API not responding; app likely not running")
            } else if cliInstalled {
                self.logger.info("Tailscale API not responding; CLI daemon likely not running")
            }
        }
    }

    func openTailscaleApp() {
        if let url = URL(string: "file:///Applications/Tailscale.app") {
            AppActivation.shared.open(url)
        }
    }

    func openAppStore() {
        if let url = URL(string: "https://apps.apple.com/us/app/tailscale/id1475387142") {
            AppActivation.shared.open(url)
        }
    }

    func openDownloadPage() {
        if let url = URL(string: "https://tailscale.com/download/macos") {
            AppActivation.shared.open(url)
        }
    }

    func openSetupGuide() {
        if let url = URL(string: "https://tailscale.com/kb/1017/install/") {
            AppActivation.shared.open(url)
        }
    }

    private nonisolated static func detectAppInstallation() -> Bool {
        FileManager().fileExists(atPath: "/Applications/Tailscale.app")
    }

    private nonisolated static func detectCLIInstallation() -> Bool {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let candidates = [
            "/usr/local/bin/tailscale",
            "/usr/local/bin/tailscaled",
            "/opt/homebrew/bin/tailscale",
            "/opt/homebrew/bin/tailscaled",
            "\(home)/go/bin/tailscale",
            "\(home)/go/bin/tailscaled",
        ]
        return Self.hasExecutableCLI(at: candidates)
    }

    private nonisolated static func makeStatusDataLoader() -> StatusDataLoader {
        let configuration = URLSessionConfiguration.default
        let seconds = AppTimeouts.overrideMilliseconds("macos.tailscale.api").map { Double($0) / 1000 }
        configuration.timeoutIntervalForRequest = seconds ?? 5
        if let seconds {
            configuration.timeoutIntervalForResource = seconds
        }
        let session = URLSession(configuration: configuration)
        return { url in
            try await session.data(from: url)
        }
    }
}
