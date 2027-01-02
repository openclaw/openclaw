import Darwin
import Foundation
import OpenClawKit
import OpenClawProtocol
import OSLog

let execApprovalsSocketTimeoutMs = 15000

struct ExecLoginDetails {
    let target: String?
    let directory: String?
    private let host: String?
    private let nodeId: String?
    private let identity: String
    private let scope: ApprovalScope?

    init?(warning: String?, host: String?, nodeId: String?, agentId: String?, scope: ApprovalScope?, cwd: String?) {
        guard ExecLoginReview.matches(warning) else { return nil }
        self.host = host
        self.nodeId = nodeId
        self.directory = ExecLoginReview.directory(cwd).map(ExecApprovalCommandDisplaySanitizer.sanitize)
        switch self.directory == nil ? nil : host {
        case "node":
            self.target = ExecApprovalsPromptPresenter.sanitizedContextValue(nodeId).map {
                String(format: String(localized: "Node %@"), $0)
            }
        case "gateway":
            self.target = String(localized: "Gateway")
        default:
            self.target = nil
        }
        var text = self.target ?? String(localized: "Destination unavailable. Review this request in the Control UI.")
        if let agent = ExecApprovalsPromptPresenter.agentLabel(agentId) {
            text += " · " + agent
        }
        self.identity = text
        self.scope = scope
    }

    func matches(host: String?, nodeId: String?) -> Bool {
        self.host == host && self.nodeId == nodeId
    }

    func summary(offersAlways: Bool) -> String {
        var text = self.identity
        if case let .standingGrant(grant) = self.scope {
            let name = ExecApprovalCommandDisplaySanitizer.sanitize(grant.automation)
            let duration = if let days = grant.expiresindays {
                String(
                    format: offersAlways
                        ? String(localized: "Always allow runs this command for “%@” without asking for %lld days.")
                        : String(localized: "Job “%@” · Standing grant term: %lld days (revocable)"),
                    name,
                    Int64(days))
            } else {
                String(
                    format: offersAlways
                        ? String(localized: "Always allow runs this command for “%@” without asking until revoked.")
                        : String(localized: "Job “%@” · Standing grant term: until revoked"),
                    name)
            }
            text += "\n" + duration
        }
        return text
    }

    func available(_ decisions: [ExecApprovalDecision]) -> [ExecApprovalDecision] {
        self.target == nil ? decisions.filter { $0 == .deny } : decisions
    }
}

struct ExecApprovalPromptRequest: Codable {
    var command: String
    var cwd: String?
    var host: String?
    var security: String?
    var ask: String?
    var agentId: String?
    var resolvedPath: String?
    var sessionKey: String?
    var allowedDecisions: [ExecApprovalDecision]?
    var warningText: String?
    var loginInput: String?
    var nodeId: String?
    var scope: ApprovalScope?

    var loginDetails: ExecLoginDetails? {
        ExecLoginDetails(
            warning: self.warningText,
            host: self.host,
            nodeId: self.nodeId,
            agentId: self.agentId,
            scope: self.scope,
            cwd: self.cwd)
    }

    static func allowedDecisions(
        forAsk ask: String?,
        allowAlwaysEligible: Bool = true) -> [ExecApprovalDecision]
    {
        // Older payloads did not carry ask/allowedDecisions. Preserve their durable
        // approval option; explicit ask=always and allowedDecisions payloads are the
        // policy-carrying shapes that remove it.
        guard allowAlwaysEligible else { return [.allowOnce, .deny] }
        return ask == ExecAsk.always.rawValue
            ? [.allowOnce, .deny]
            : [.allowOnce, .allowAlways, .deny]
    }
}

extension ExecApprovalPromptRequest {
    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.command = try container.decode(String.self, forKey: .command)
        self.cwd = try container.decodeIfPresent(String.self, forKey: .cwd)
        self.host = try container.decodeIfPresent(String.self, forKey: .host)
        self.security = try container.decodeIfPresent(String.self, forKey: .security)
        self.ask = try container.decodeIfPresent(String.self, forKey: .ask)
        self.agentId = try container.decodeIfPresent(String.self, forKey: .agentId)
        self.resolvedPath = try container.decodeIfPresent(String.self, forKey: .resolvedPath)
        self.sessionKey = try container.decodeIfPresent(String.self, forKey: .sessionKey)
        self.warningText = try container.decodeIfPresent(String.self, forKey: .warningText)
        self.loginInput = try container.decodeIfPresent(String.self, forKey: .loginInput)
        self.nodeId = try container.decodeIfPresent(String.self, forKey: .nodeId)
        if ExecLoginReview.matches(self.warningText) {
            self.scope = try container.decodeIfPresent(ApprovalScope.self, forKey: .scope)
        }
        let decodedDecisions = (try? container.decodeIfPresent(
            [DecodedExecApprovalDecision].self,
            forKey: .allowedDecisions)) ?? []
        self.allowedDecisions = decodedDecisions.compactMap(\.decision)
    }
}

private struct DecodedExecApprovalDecision: Decodable {
    var decision: ExecApprovalDecision?

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        self.decision = (try? container.decode(String.self)).flatMap(ExecApprovalDecision.init(rawValue:))
    }
}

struct ExecApprovalSocketRequest: Codable {
    var type: String
    var token: String
    var id: String
    var request: ExecApprovalPromptRequest
}

struct ExecApprovalSocketDecision: Codable {
    var type: String
    var id: String
    var decision: ExecApprovalDecision
}

struct ExecHostSocketRequest: Codable {
    var type: String
    var id: String
    var nonce: String
    var ts: Int
    var hmac: String
    var requestJson: String
}

struct ExecHostLoginScript: Codable, Sendable {
    let position: Int
    let launcher: Int
    let argument: Int
}

struct ExecHostRequest: Codable {
    var command: [String]
    var requestedExecutables: [Int: String]?
    var rawCommand: String?
    var cwd: String?
    var env: [String: String]?
    var timeoutMs: Int?
    var needsScreenRecording: Bool?
    var agentId: String?
    var sessionKey: String?
    var approvalDecision: ExecApprovalDecision?
    var approvalSource: String?
    var policySnapshot: OpenClawSystemRunApprovalPolicySnapshot?
    var nodeId: String?
    var loginOperation: String?
    var loginScripts: [ExecHostLoginScript]?
}

struct ExecHostRunResult: Codable {
    var exitCode: Int?
    var timedOut: Bool
    var success: Bool
    var stdout: String
    var stderr: String
    var error: String?
}

enum ExecHostOutputLimiter {
    static let maxJsonlResponseBytes = 16 * 1024 * 1024
    static let maxOutputFieldBytes = 1024 * 1024
    private static let truncationMarker = "... (truncated) "

    static func truncate(_ value: String) -> String {
        let bytes = value.utf8
        guard bytes.count > self.maxOutputFieldBytes else { return value }

        let tailBudget = self.maxOutputFieldBytes - self.truncationMarker.utf8.count
        var start = bytes.index(bytes.endIndex, offsetBy: -tailBudget)
        while start < bytes.endIndex, (bytes[start] & 0xC0) == 0x80 {
            start = bytes.index(after: start)
        }
        let tail = String(bytes: bytes[start...], encoding: .utf8) ?? ""
        return self.truncationMarker + tail
    }
}

struct ExecHostError: Codable, Error {
    var code: String
    var message: String
    var reason: String?
    var details: OpenClawPermissionDetails?
}

struct ExecHostResponse: Codable {
    var type: String
    var id: String
    var ok: Bool
    var payload: ExecHostRunResult?
    var error: ExecHostError?
}

func configureSocketTimeouts(_ fd: Int32, timeoutMs: Int) throws {
    guard timeoutMs > 0 else { return }
    var timeout = timeval(
        tv_sec: timeoutMs / 1000,
        tv_usec: Int32((timeoutMs % 1000) * 1000))
    let timeoutSize = socklen_t(MemoryLayout.size(ofValue: timeout))
    guard setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, timeoutSize) == 0,
          setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, timeoutSize) == 0
    else {
        throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
}

func readLineFromSocket(_ fd: Int32, maxBytes: Int) throws -> String? {
    // Foundation can wait for the full requested byte count on sockets. POSIX
    // recv returns short JSONL frames; the socket timeout bounds idle peers.
    var buffer = Data()
    while buffer.count < maxBytes {
        var chunk = [UInt8](repeating: 0, count: min(4096, maxBytes - buffer.count))
        let count = chunk.withUnsafeMutableBytes { bytes in
            recv(fd, bytes.baseAddress, bytes.count, 0)
        }
        if count == 0 {
            break
        }
        if count < 0 {
            if errno == EINTR {
                continue
            }
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
        buffer.append(contentsOf: chunk.prefix(count))
        if buffer.contains(0x0A) {
            break
        }
    }
    guard !buffer.isEmpty else { return nil }
    return String(data: buffer.prefix { $0 != 0x0A }, encoding: .utf8)
}

func timingSafeHexStringEquals(_ lhs: String, _ rhs: String) -> Bool {
    let lhsBytes = Array(lhs.utf8)
    let rhsBytes = Array(rhs.utf8)
    guard lhsBytes.count == rhsBytes.count else {
        return false
    }

    var diff: UInt8 = 0
    for index in lhsBytes.indices {
        diff |= lhsBytes[index] ^ rhsBytes[index]
    }
    return diff == 0
}

func execHostTimestampIsFresh(
    nowMs: Int,
    requestMs: Int,
    toleranceMs: Int = 10000) -> Bool
{
    guard toleranceMs >= 0 else { return false }
    let (lowerBound, lowerOverflow) = nowMs.subtractingReportingOverflow(toleranceMs)
    if !lowerOverflow, requestMs < lowerBound {
        return false
    }
    let (upperBound, upperOverflow) = nowMs.addingReportingOverflow(toleranceMs)
    if !upperOverflow, requestMs > upperBound {
        return false
    }
    return true
}

@MainActor
final class ExecApprovalsPromptServer {
    static let shared = ExecApprovalsPromptServer()

    private static let logger = Logger(subsystem: "ai.openclaw", category: "exec-approvals")
    private let retryDelay: Duration
    private let maximumRetryDelay: Duration
    private let resolveSocketCredentials: @Sendable () throws -> (socketPath: String, token: String)
    private let onPrompt: @Sendable (ExecApprovalPromptRequest) async -> ExecApprovalDecision?
    private var startup = LocalSocketServer.Startup<ExecApprovalsSocketServer>()

    init(
        retryDelay: Duration = .seconds(1),
        maximumRetryDelay: Duration = .seconds(30),
        resolveSocketCredentials: @escaping @Sendable () throws -> (socketPath: String, token: String) = {
            try ExecApprovalsStore.localSocketCredentials()
        },
        onPrompt: @escaping @Sendable (ExecApprovalPromptRequest) async -> ExecApprovalDecision? = { request in
            await ExecApprovalsPromptPresenter.prompt(
                request,
                timeoutMs: execApprovalsSocketTimeoutMs)
        })
    {
        self.retryDelay = retryDelay
        self.maximumRetryDelay = maximumRetryDelay
        self.resolveSocketCredentials = resolveSocketCredentials
        self.onPrompt = onPrompt
    }

    func start() {
        guard self.startup.listener == nil, self.startup.task == nil else { return }
        self.startup.generation &+= 1
        let generation = self.startup.generation
        let retryDelay = self.retryDelay
        let maximumRetryDelay = self.maximumRetryDelay
        let resolveSocketCredentials = self.resolveSocketCredentials
        let onPrompt = self.onPrompt
        let previousStartupTask = self.startup.cleanup
        // Keep one lifecycle-owned retry loop. Blocking lock acquisition stays
        // off MainActor, while generation checks prevent post-stop installation.
        self.startup.task = Task { @MainActor [weak self] in
            // A canceled startup may still be unwinding socket-path cleanup.
            // Never let a replacement generation race that cleanup.
            await previousStartupTask?.value
            guard !Task.isCancelled, self?.startup.generation == generation else { return }

            var isFirstAttempt = true
            var retryBackoff = ExecApprovalsPromptRetryBackoff(
                initialDelay: retryDelay,
                maximumDelay: maximumRetryDelay)
            while !Task.isCancelled {
                if isFirstAttempt {
                    isFirstAttempt = false
                } else {
                    do {
                        try await Task.sleep(for: retryBackoff.nextDelay())
                    } catch {
                        return
                    }
                }

                let credentials: (socketPath: String, token: String)
                do {
                    credentials = try await Task.detached(priority: .utility) {
                        try resolveSocketCredentials()
                    }.value
                } catch {
                    Self.logger.warning("execution socket retry: \(error.localizedDescription, privacy: .public)")
                    continue
                }
                guard !Task.isCancelled,
                      let self,
                      self.startup.generation == generation
                else { return }

                let token = credentials.token.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !token.isEmpty else {
                    Self.logger.warning("local execution socket token is empty; retrying")
                    continue
                }

                let server = ExecApprovalsSocketServer(
                    socketPath: credentials.socketPath,
                    token: token,
                    onPrompt: onPrompt,
                    onExec: { request in
                        await ExecHostExecutor.handle(request)
                    },
                    onUnexpectedStop: { [weak self] stoppedServer in
                        Task { @MainActor [weak self] in
                            self?.handleUnexpectedStop(stoppedServer, generation: generation)
                        }
                    })
                let ready = await withTaskCancellationHandler {
                    await server.start()
                } onCancel: {
                    server.stop()
                }
                guard !Task.isCancelled, self.startup.generation == generation else {
                    await server.stop().value
                    return
                }
                // The accept loop can fail after signaling readiness but before
                // this task resumes. Do not install an already-dead listener.
                guard ready, server.isListening else {
                    await server.stop().value
                    continue
                }
                self.startup.listener = server
                self.startup.task = nil
                return
            }
        }
    }

    @discardableResult
    func stop() -> Task<Void, Never>? {
        self.startup.stop { $0.stop() }
    }

    private func handleUnexpectedStop(
        _ stoppedServer: ExecApprovalsSocketServer,
        generation: UInt64)
    {
        guard self.startup.generation == generation,
              self.startup.listener === stoppedServer
        else { return }
        self.startup.cleanup = stoppedServer.stop()
        self.startup.listener = nil
        self.start()
    }

    #if DEBUG
    func _testFailActiveSocket() {
        self.startup.listener?.failForTesting()
    }

    #endif
}

struct ExecApprovalsPromptRetryBackoff {
    private var currentDelay: Duration
    private let maximumDelay: Duration

    init(initialDelay: Duration, maximumDelay: Duration) {
        self.currentDelay = initialDelay
        self.maximumDelay = max(initialDelay, maximumDelay)
    }

    mutating func nextDelay() -> Duration {
        let delay = self.currentDelay
        // A second app can hold the lifecycle lease indefinitely. Back off the
        // SQLite credential read and bind attempt instead of polling every second.
        self.currentDelay = min(self.currentDelay * 2, self.maximumDelay)
        return delay
    }
}
