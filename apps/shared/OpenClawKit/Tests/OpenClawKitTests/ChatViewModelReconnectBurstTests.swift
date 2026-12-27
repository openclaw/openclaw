import Foundation
import Observation
import OpenClawKit
import OpenClawProtocol
import Synchronization
import Testing
@testable import OpenClawChatUI

/// Records every transport read in order; history can be held open to model a slow route.
private final class ReconnectBurstTransport: @unchecked Sendable, OpenClawChatTransport {
    private let lock = NSLock()
    private var log: [String] = []
    private var holdsHistory = false
    private var failsHistory = false
    private var reportsActiveRun: Bool?
    private var hasProgressCard = true
    private var liveConnection: Bool?
    private var isHealthy = true
    private var progressCardRevision = 0
    private var heldHistory: [CheckedContinuation<Void, Never>] = []
    private var waiters: [(String, CheckedContinuation<Void, Never>)] = []
    private let stream: AsyncStream<OpenClawChatTransportEvent>

    init() {
        (self.stream, _) = AsyncStream.makeStream()
    }

    var requests: [String] {
        self.lock.withLock { self.log }
    }

    func reset(holdingHistory: Bool, failingHistory: Bool = false) {
        self.lock.withLock {
            self.log = []
            self.holdsHistory = holdingHistory
            self.failsHistory = failingHistory
        }
    }

    func releaseHistory(keepingHeld: Bool = false) {
        let held = self.lock.withLock {
            self.holdsHistory = keepingHeld
            defer { self.heldHistory = [] }
            return self.heldHistory
        }
        held.forEach { $0.resume() }
    }

    func waitFor(_ request: String) async {
        await withCheckedContinuation { continuation in
            self.lock.withLock {
                if self.log.contains(request) {
                    continuation.resume()
                } else {
                    self.waiters.append((request, continuation))
                }
            }
        }
    }

    func reportActiveRun(_ isActive: Bool) {
        self.lock.withLock { self.reportsActiveRun = isActive }
    }

    func setConnection(live: Bool?, healthy: Bool) {
        self.lock.withLock {
            self.liveConnection = live
            self.isHealthy = healthy
        }
    }

    func hasLiveConnection() async -> Bool? {
        self.lock.withLock { self.liveConnection }
    }

    func setHasProgressCard(_ hasCard: Bool) {
        self.lock.withLock { self.hasProgressCard = hasCard }
    }

    private func record(_ request: String) {
        let ready = self.lock.withLock {
            self.log.append(request)
            let ready = self.waiters.filter { $0.0 == request }.map(\.1)
            self.waiters.removeAll { $0.0 == request }
            return ready
        }
        ready.forEach { $0.resume() }
    }

    func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
        self.record("history")
        self.record("history.\(self.requests.count(where: { $0 == "history" }))")
        await withCheckedContinuation { continuation in
            let hold = self.lock.withLock {
                if self.holdsHistory { self.heldHistory.append(continuation) }
                return self.holdsHistory
            }
            if !hold { continuation.resume() }
        }
        self.record("history.done")
        if self.lock.withLock({ self.failsHistory }) {
            throw GatewayResponseError(
                method: "chat.history",
                code: "UNAVAILABLE",
                message: "unavailable",
                details: [:])
        }
        return OpenClawChatHistoryPayload(
            sessionKey: sessionKey,
            sessionId: "s1",
            messages: [],
            thinkingLevel: "off",
            sessionInfo: self.lock.withLock { self.reportsActiveRun }.map { OpenClawChatSessionInfo(hasActiveRun: $0) })
    }

    func gatewayAdvertisesMethod(_ method: String) async -> Bool? {
        method == "progressCard.get" ? true : nil
    }

    func fetchProgressCard(sessionKey _: String, agentID: String?) async throws -> ProgressCard? {
        self.record("progress")
        guard self.lock.withLock({ self.hasProgressCard }) else { return nil }
        let owner = agentID ?? "main"
        return ProgressCard(
            sessionkey: "agent:\(owner):global",
            revision: self.lock.withLock {
                self.progressCardRevision += 1
                return self.progressCardRevision
            },
            updatedat: 1000,
            markdown: owner,
            steps: nil)
    }

    func listModels(agentID: String?) async throws -> [OpenClawChatModelChoice] {
        self.record("models.agent:" + (agentID ?? "nil"))
        self.record("models")
        return []
    }

    var supportsComposerCapabilities: Bool {
        true
    }

    func loadComposerCapabilityCatalog(
        sessionKey _: String,
        agentID _: String?,
        isLocalDraft _: Bool) async -> OpenClawChatComposerCapabilityCatalog
    {
        self.record("composer")
        return OpenClawChatComposerCapabilityCatalog()
    }

    func isSwarmEnabled(sessionKey _: String) async throws -> Bool {
        self.record("swarm")
        return false
    }

    func listQuestions() async throws -> [QuestionRecord] {
        self.record("questions")
        return []
    }

    func loadSourceContext() async -> OpenClawChatSourceContext? {
        self.record("source")
        return nil
    }

    func requestHealth(timeoutMs _: Int) async throws -> Bool {
        self.record("health")
        return self.lock.withLock { self.isHealthy }
    }

    func sendMessage(
        sessionKey _: String,
        message _: String,
        thinking _: String,
        idempotencyKey: String,
        attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        OpenClawChatSendResponse(runId: idempotencyKey, status: "accepted")
    }

    func listSessions(
        limit _: Int?,
        search _: String?,
        archived _: Bool) async throws -> OpenClawChatSessionsListResponse
    {
        self.record("sessions")
        return OpenClawChatSessionsListResponse(ts: nil, path: nil, count: 0, defaults: nil, sessions: [])
    }

    func events() -> AsyncStream<OpenClawChatTransportEvent> {
        self.stream
    }
}

struct ChatViewModelReconnectBurstTests {
    @Test @MainActor func `a failed foreground catch-up stays pending until history applies`() async {
        let transport = ReconnectBurstTransport()
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { vm.detachTransport() }
        vm.needsForegroundCatchUp = true
        transport.reset(holdingHistory: false, failingHistory: true)
        await vm.resumeFromForeground().value
        #expect(vm.needsForegroundCatchUp)

        transport.reset(holdingHistory: false)
        await vm.resumeFromForeground().value
        #expect(!vm.needsForegroundCatchUp)
    }

    @Test @MainActor func `repeated healthy polls do not notify health readers`() async {
        let transport = ReconnectBurstTransport()
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { vm.detachTransport() }
        await vm.pollHealthIfNeeded(force: true)
        #expect(vm.healthOK)

        // Media and widget leaves read health; an unchanged poll must not wake them.
        let notified = Mutex(false)
        withObservationTracking { _ = vm.healthOK } onChange: { notified.withLock { $0 = true } }
        await vm.pollHealthIfNeeded(force: true)
        vm.handleTransportEvent(.health(ok: true))
        let didNotify = notified.withLock { $0 }
        #expect(vm.healthOK)
        #expect(!didNotify)
    }

    @Test @MainActor func `ticks check health only while the chat is unhealthy`() async {
        let transport = ReconnectBurstTransport()
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { vm.detachTransport() }
        vm.handleTransportEvent(.health(ok: true))
        await vm.handleTransportEvent(.tick)?.value
        #expect(!transport.requests.contains("health"))

        vm.handleTransportEvent(.health(ok: false))
        await vm.handleTransportEvent(.tick)?.value
        #expect(transport.requests.contains("health"))
    }

    @Test @MainActor func `history reads during a run leave the loaded progress card alone`() async {
        let transport = ReconnectBurstTransport()
        let vm = OpenClawChatViewModel(sessionKey: "global", transport: transport, activeAgentId: "research")
        defer { vm.detachTransport() }
        #expect(await vm.refreshHistoryAfterRun().applied)
        await waitForObservedState { vm.progressCard != nil }
        transport.reportActiveRun(true)
        for run in ["first", "next"] {
            transport.reset(holdingHistory: false)
            let revision = vm.progressCard?.revision ?? 0
            vm.pendingRuns = [run]
            #expect(await vm.refreshHistoryAfterRun().applied)
            await waitForObservedState { (vm.progressCard?.revision ?? 0) > revision }

            let issued = vm.lastIssuedProgressCardRequestID
            for _ in 0..<2 {
                vm.recordLiveUpdate(for: run, carriesText: true)
                #expect(await vm.refreshHistoryAfterRun().applied)
                #expect(vm.lastIssuedProgressCardRequestID == issued)
            }
            #expect(transport.requests.count(where: { $0 == "progress" }) == 1)
        }
        transport.reset(holdingHistory: false)

        await vm.handleTransportEvent(.progressCardChanged(ProgressCardChangedEvent(
            sessionkey: "agent:research:global",
            revision: 9)))?.value
        #expect(transport.requests.count(where: { $0 == "progress" }) == 1)

        transport.reset(holdingHistory: false)
        transport.reportActiveRun(false)
        #expect(await vm.refreshHistoryAfterRun().applied)
        await transport.waitFor("progress")
    }

    @Test @MainActor func `history reads during a run keep looking for a first progress card`() async {
        let transport = ReconnectBurstTransport()
        transport.setHasProgressCard(false)
        transport.reportActiveRun(true)
        let vm = OpenClawChatViewModel(sessionKey: "global", transport: transport, activeAgentId: "research")
        defer { vm.detachTransport() }
        vm.pendingRuns = ["run"]
        for _ in 0..<2 {
            transport.reset(holdingHistory: false)
            #expect(await vm.refreshHistoryAfterRun().applied)
            await transport.waitFor("progress")
        }
        transport.setHasProgressCard(true)
        #expect(await vm.refreshHistoryAfterRun().applied)
        await waitForObservedState { vm.progressCard != nil }
    }

    @Test @MainActor func `switching chats keeps a healthy connection without checking it again`() async {
        let transport = ReconnectBurstTransport()
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { vm.detachTransport() }
        vm.load()
        await vm.bootstrapTask?.value
        #expect(vm.healthOK)
        transport.reset(holdingHistory: false)

        vm.switchSession(to: "other")
        #expect(vm.healthOK)
        await vm.bootstrapTask?.value
        #expect(vm.sessionKey == "other")
        #expect(vm.healthOK)
        #expect(!transport.requests.contains("health"))
    }

    @Test(arguments: [(true, true), (false, true), (nil, true), (nil, false)] as [(Bool?, Bool)]) @MainActor
    func `a switch whose history fails stays healthy only while connected`(live: Bool?, healthy: Bool) async {
        let transport = ReconnectBurstTransport()
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { vm.detachTransport() }
        vm.load()
        await vm.bootstrapTask?.value
        #expect(vm.healthOK)
        transport.reset(holdingHistory: false, failingHistory: true)
        transport.setConnection(live: live, healthy: healthy)

        vm.switchSession(to: "other")
        await vm.bootstrapTask?.value
        #expect(vm.healthOK == (live ?? healthy))
        #expect(transport.requests.contains("health") == (live == nil))
    }

    @Test @MainActor func `flapping reconnects recover history before one catalog refresh`() async {
        let transport = ReconnectBurstTransport()
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { vm.detachTransport() }
        #expect(await vm.refreshHistoryAfterRun().applied)
        await vm.pollHealthIfNeeded(force: true)
        transport.reset(holdingHistory: true)

        // A flapping cell link: reconnect, health drops and returns, reconnect again.
        let first = vm.handleTransportEvent(.reconnected)
        vm.handleTransportEvent(.health(ok: false))
        vm.handleTransportEvent(.health(ok: true))
        let second = vm.handleTransportEvent(.reconnected)
        await transport.waitFor("history")
        transport.releaseHistory()
        await first?.value
        await second?.value
        await transport.waitFor("source")

        let requests = transport.requests
        let catalogs = ["models", "composer", "swarm", "questions", "source"]
        let historyDone = requests.lastIndex(of: "history.done") ?? requests.endIndex
        for catalog in catalogs {
            #expect(requests.count(where: { $0 == catalog }) == 1, "\(catalog) refreshes once per settled recovery")
            #expect((requests.firstIndex(of: catalog) ?? -1) > historyDone, "\(catalog) waits for history")
        }
        #expect(requests.first == "history")
    }

    @Test @MainActor func `health recovery during a failed transcript read still refetches the progress card`() async {
        let transport = ReconnectBurstTransport()
        let vm = OpenClawChatViewModel(sessionKey: "global", transport: transport, activeAgentId: "research")
        defer { vm.detachTransport() }
        #expect(await vm.refreshHistoryAfterRun().applied)
        await vm.pollHealthIfNeeded(force: true)
        await waitForObservedState { vm.progressCard != nil }
        transport.reset(holdingHistory: true, failingHistory: true)

        let recovery = vm.handleTransportEvent(.reconnected)
        #expect(vm.progressCard == nil)
        vm.handleTransportEvent(.health(ok: false))
        vm.handleTransportEvent(.health(ok: true))
        await transport.waitFor("history")
        transport.releaseHistory()
        await recovery?.value
        // Bounded: without the fix nothing refetches the card, and the test must fail, not hang.
        for _ in 0..<200 where vm.progressCard == nil {
            try? await Task.sleep(for: .milliseconds(10))
        }

        #expect(vm.progressCard?.markdown == "research")
        #expect(transport.requests.firstIndex(of: "progress")
            .map { $0 > (transport.requests.firstIndex(of: "history.done") ?? .max) } == true)
    }

    @Test @MainActor func `retired agent recovery does not request its catalogs`() async {
        let transport = ReconnectBurstTransport()
        let vm = OpenClawChatViewModel(sessionKey: "global", transport: transport, activeAgentId: "research")
        defer { vm.detachTransport() }
        #expect(await vm.refreshHistoryAfterRun().applied)
        transport.reset(holdingHistory: true)
        let recovery = vm.handleTransportEvent(.reconnected)
        await transport.waitFor("history")

        vm.syncDeliveryIdentity(activeAgentId: "writing", sessionRoutingContract: nil)
        transport.releaseHistory()
        await recovery?.value
        await vm.bootstrapTask?.value

        #expect(!transport.requests.contains("models.agent:research"))
        #expect(transport.requests.contains("models.agent:writing"))
        #expect(!vm.modelCatalogInvalidated)
    }

    @Test @MainActor func `reconnect catalogs wait for overlapping bootstrap history`() async {
        let transport = ReconnectBurstTransport()
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { vm.detachTransport() }
        #expect(await vm.refreshHistoryAfterRun().applied)
        transport.reset(holdingHistory: true)
        let recovery = vm.handleTransportEvent(.reconnected)
        await transport.waitFor("history.1")

        // The iOS presentation owner also refreshes on operator reconnect.
        vm.load()
        await transport.waitFor("questions")
        transport.releaseHistory(keepingHeld: true)
        await transport.waitFor("history.2")
        transport.releaseHistory()
        await vm.bootstrapTask?.value
        await recovery?.value
        let requests = transport.requests
        let historyDone = requests.lastIndex(of: "history.done") ?? requests.endIndex
        for catalog in ["models", "composer"] {
            #expect((requests.firstIndex(of: catalog) ?? -1) > historyDone)
        }
    }
}
