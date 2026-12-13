import Foundation
import Network

@MainActor
public final class GatewayDiscoveryBrowserSession {
    private var browsers: [String: NWBrowser] = [:]
    private var states: [String: NWBrowser.State] = [:]
    private let browserQueue = DispatchQueue(label: "ai.openclaw.discovery.control", qos: .userInitiated)

    public init() {}

    public var isRunning: Bool {
        !self.browsers.isEmpty
    }

    public func start(
        queueLabelPrefix: String,
        onState: @escaping @MainActor (String, NWBrowser.State, String) -> Void,
        onResults: @escaping @MainActor (String, Set<NWBrowser.Result>) -> Void)
    {
        guard !self.isRunning else { return }
        for domain in OpenClawBonjour.gatewayServiceDomains {
            let parameters = NWParameters.tcp
            parameters.includePeerToPeer = true
            let browser = NWBrowser(
                for: .bonjour(type: OpenClawBonjour.gatewayServiceType, domain: domain),
                using: parameters)
            browser.stateUpdateHandler = { [weak self] state in
                Task { @MainActor in
                    guard let self else { return }
                    self.states[domain] = state
                    let status = GatewayDiscoveryStatusText.make(
                        states: Array(self.states.values), hasBrowsers: self.isRunning)
                    onState(domain, state, status)
                }
            }
            browser.browseResultsChangedHandler = { results, _ in
                Task { @MainActor in
                    onResults(domain, results)
                }
            }
            let callbackQueue = DispatchQueue(label: "\(queueLabelPrefix).\(domain)")
            self.browsers[domain] = browser
            self.browserQueue.async {
                browser.start(queue: callbackQueue)
            }
        }
    }

    public func stop() {
        for browser in self.browsers.values {
            self.browserQueue.async {
                browser.cancel()
            }
        }
        self.browsers = [:]
        self.states = [:]
    }
}
