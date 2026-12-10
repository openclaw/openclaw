import Foundation
import OpenClawKit

extension GatewayProcessManager {
    enum GatewayReadinessPurpose {
        case attach
        case launchd
        case child
        case audit
    }

    enum GatewayProbeFailureDisposition: Equatable {
        case retryWithoutRepair
        case retryWithRepair
        case fail
    }

    enum GatewayReadinessDeadlinePolicy {
        case startup(timeout: TimeInterval)
        case fixed(timeout: TimeInterval)
    }

    enum Status: Equatable {
        case stopped
        case starting
        case running(details: String?)
        case attachedExisting(details: String?)
        case failed(String)

        var label: String {
            switch self {
            case .stopped: return "Stopped"
            case .starting: return "Starting…"
            case let .running(details):
                if let details, !details.isEmpty { return "Running (\(details))" }
                return "Running"
            case let .attachedExisting(details):
                if let details, !details.isEmpty {
                    return "Using existing gateway (\(details))"
                }
                return "Using existing gateway"
            case let .failed(reason): return "Failed: \(reason)"
            }
        }
    }

    nonisolated static func profileAllowsExistingGatewayAttachment(
        profile: AppProfile,
        listenerPID: Int32?,
        managedServicePID: Int32?,
        parentPID: (Int32) -> Int32? = GatewayProcessManager.parentPID) -> Bool
    {
        !profile.isActive || self.serviceOwnsListener(
            listenerPID: listenerPID, managedServicePID: managedServicePID, parentPID: parentPID)
    }

    nonisolated static func serviceOwnsListener(
        listenerPID: Int32?,
        managedServicePID: Int32?,
        parentPID: (Int32) -> Int32? = GatewayProcessManager.parentPID) -> Bool
    {
        guard let listenerPID, let managedServicePID else { return false }
        // A release launcher is the service process; its Gateway child owns the listener.
        return listenerPID == managedServicePID || parentPID(listenerPID) == managedServicePID
    }

    /// A loopback WebSocket may be an SSH forward, not a Gateway running on this Mac.
    func ownsLocalListener(at url: URL) async -> Bool {
        guard url.host.map(LoopbackHost.isLoopbackHost) == true, let port = url.port,
              let listener = await PortGuardian.shared.describe(port: port) else { return false }
        if listener.pid == self.childSupervisor.processIdentifier { return true }
        return await Self.serviceOwnsListener(
            listenerPID: listener.pid, managedServicePID: GatewayLaunchAgentManager.runningGatewayPID())
    }

    nonisolated static func parentPID(_ pid: Int32) -> Int32? {
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
        guard sysctl(&mib, u_int(mib.count), &info, &size, nil, 0) == 0, size > 0, info.kp_proc.p_pid == pid
        else { return nil }
        return info.kp_eproc.e_ppid
    }
}
