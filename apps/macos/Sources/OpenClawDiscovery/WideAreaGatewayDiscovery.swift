import Foundation
import OpenClawKit

struct WideAreaGatewayBeacon: Equatable {
    var instanceName: String
    var displayName: String
    var host: String
    var port: Int
    var lanHost: String?
    var tailnetDns: String?
    var gatewayPort: Int?
    var gatewayTls: Bool
    var gatewayDirectReachable: Bool
    var sshPort: Int?
    var cliPath: String?
}

enum WideAreaGatewayDiscovery {
    private static let digPath = "/usr/bin/dig"
    // Security: wide-area discovery must trust only the Tailscale MagicDNS resolver.
    // Probing arbitrary tailnet peers lets the fastest responder become DNS-SD authority.
    private static let tailscaleDNSResolver = "100.100.100.100"

    struct DiscoveryContext {
        var tailscaleStatus: @Sendable (Date, TimeInterval) async -> String?
        var dig: @Sendable (_ args: [String], _ timeout: TimeInterval) async -> String?

        static let live = DiscoveryContext(
            tailscaleStatus: { await readTailscaleStatus(deadline: $0, timeout: $1) },
            dig: { args, timeout in
                await BoundedCommand.run(path: digPath, arguments: args, timeout: timeout)
            })
    }

    static func discover(
        timeoutSeconds: TimeInterval? = nil,
        timeouts: DiscoveryTimeouts = .init(),
        context: DiscoveryContext = .live) async -> [WideAreaGatewayBeacon]
    {
        let timeout = timeoutSeconds ?? timeouts.seconds("macos.discovery.wideArea", default: 2)
        guard timeout > 0 else { return [] }
        let deadline = Date().addingTimeInterval(timeout)
        let queryTimeout = timeouts.seconds("macos.discovery.dnsQuery", default: 0.2)
        let digTime = "+time=\(Int(ceil(queryTimeout)))"
        let remaining = { deadline.timeIntervalSinceNow }

        guard let statusJson = await context.tailscaleStatus(
            deadline, timeouts.seconds("macos.discovery.status", default: 0.7)),
              hasTailnetIPv4(statusJson: statusJson),
              let domain = OpenClawBonjour.wideAreaGatewayServiceDomain
        else { return [] }

        let domainTrimmed = domain.trimmingCharacters(in: CharacterSet(charactersIn: "."))
        let nameserver = self.tailscaleDNSResolver
        let budget = max(0, remaining())
        guard budget > 0,
              let ptrRecords = await context.dig(
                  ["+short", digTime, "+tries=1", "@\(nameserver)", "_openclaw-gw._tcp.\(domainTrimmed)", "PTR"],
                  min(queryTimeout, budget))
        else { return [] }

        var beacons: [WideAreaGatewayBeacon] = []
        for raw in ptrRecords.split(whereSeparator: \.isNewline) {
            let ptr = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if ptr.isEmpty { continue }
            let ptrName = ptr.hasSuffix(".") ? String(ptr.dropLast()) : ptr
            let suffix = "._openclaw-gw._tcp.\(domainTrimmed)"
            let rawInstanceName = ptrName.hasSuffix(suffix)
                ? String(ptrName.dropLast(suffix.count))
                : ptrName
            let instanceName = self.decodeDnsSdEscapes(rawInstanceName)

            guard let srv = await context.dig(
                ["+short", digTime, "+tries=1", "@\(nameserver)", ptrName, "SRV"],
                min(queryTimeout, remaining()))
            else { continue }
            guard let (host, port) = parseSrv(srv) else { continue }

            let txtRaw = await context.dig(
                ["+short", digTime, "+tries=1", "@\(nameserver)", ptrName, "TXT"],
                min(queryTimeout, remaining()))
            let txt = txtRaw.map(self.parseTxt) ?? [:]

            let displayName = txt["displayName"] ?? instanceName
            let beacon = WideAreaGatewayBeacon(
                instanceName: instanceName,
                displayName: displayName,
                host: host,
                port: port,
                lanHost: txt["lanHost"],
                tailnetDns: txt["tailnetDns"],
                gatewayPort: parseInt(txt["gatewayPort"]),
                gatewayTls: GatewayDiscoveryText.txtBoolValue(txt, key: "gatewayTls"),
                gatewayDirectReachable: GatewayDiscoveryText.txtBoolValue(txt, key: "gatewayDirectReachable"),
                sshPort: self.parseInt(txt["sshPort"]),
                cliPath: txt["cliPath"])
            beacons.append(beacon)
        }

        return beacons
    }

    private static func hasTailnetIPv4(statusJson: String) -> Bool {
        guard let data = statusJson.data(using: .utf8),
              let status = try? JSONDecoder().decode(TailscaleStatus.self, from: data)
        else { return false }
        return status.selfNode?.tailscaleIPs?.contains(where: TailscaleNetwork.isTailnetIPv4) == true ||
            status.peer?.values
            .contains { $0.tailscaleIPs?.contains(where: TailscaleNetwork.isTailnetIPv4) == true } == true
    }

    private static func readTailscaleStatus(deadline: Date, timeout: TimeInterval) async -> String? {
        await BoundedCommand.tailscaleStatus { candidate in
            await BoundedCommand.run(
                path: candidate,
                arguments: ["status", "--json"],
                timeout: min(deadline.timeIntervalSinceNow, timeout))
        }
    }

    private static func parseSrv(_ stdout: String) -> (String, Int)? {
        let line = stdout
            .split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first(where: { !$0.isEmpty })
        guard let line else { return nil }
        let parts = line.split(whereSeparator: { $0 == " " || $0 == "\t" }).map(String.init)
        guard parts.count >= 4 else { return nil }
        guard let port = Int(parts[2]), port > 0 else { return nil }
        let host = parts[3].hasSuffix(".") ? String(parts[3].dropLast()) : parts[3]
        return (host, port)
    }

    private static func parseTxt(_ output: String) -> [String: String] {
        var fields: [String: String] = [:]
        for line in output.split(whereSeparator: \.isNewline) {
            for match in line.matches(of: /"((?:\\.|[^"\\])*)"/) {
                let raw = match.1.unicodeScalars
                guard let separator = raw.firstIndex(of: "=") else { continue }
                let key = self.decodeDigTxtField(raw[..<separator])
                guard !key.isEmpty else { continue }
                fields[key] = self.decodeDigTxtField(raw[raw.index(after: separator)...])
            }
        }
        return fields
    }

    private static func decodeDigTxtField(_ field: Substring.UnicodeScalarView) -> String {
        let scalars = Array(field)
        var decoded: [UInt8] = []
        var contentEnd = 0
        var index = 0
        while index < scalars.count {
            let scalar = scalars[index]
            index += 1
            if scalar == "\\", index < scalars.count {
                let digits = scalars[index..<min(index + 3, scalars.count)]
                if digits.count == 3, digits.allSatisfy({ (48...57).contains($0.value) }),
                   let octet = UInt8(exactly: digits.reduce(UInt32(0)) { $0 * 10 + ($1.value - 48) })
                {
                    decoded.append(octet)
                    index += 3
                } else {
                    decoded.append(contentsOf: scalars[index].utf8)
                    index += 1
                }
            } else if CharacterSet.whitespacesAndNewlines.contains(scalar) {
                // Only literal presentation padding is trimmed, never an escaped value octet.
                if !decoded.isEmpty { decoded.append(contentsOf: scalar.utf8) }
                continue
            } else {
                decoded.append(contentsOf: scalar.utf8)
            }
            contentEnd = decoded.count
        }
        var result = ""
        var octets = decoded.prefix(contentEnd).makeIterator()
        var utf8 = UTF8()
        while true {
            switch utf8.decode(&octets) {
            case let .scalarValue(scalar): result.unicodeScalars.append(scalar)
            case .error: result.unicodeScalars.append("\u{FFFD}")
            case .emptyInput: return result
            }
        }
    }

    private static func parseInt(_ value: String?) -> Int? {
        guard let value else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return Int(trimmed)
    }

    private static func decodeDnsSdEscapes(_ value: String) -> String {
        var bytes: [UInt8] = []
        let chars = Array(value)
        var i = 0
        while i < chars.count {
            let ch = chars[i]
            if ch == "\\", i + 3 < chars.count {
                let digits = String(chars[(i + 1)...(i + 3)])
                if digits.allSatisfy(\.isNumber),
                   let byte = UInt8(digits)
                {
                    bytes.append(byte)
                    i += 4
                    continue
                }
            }
            bytes.append(contentsOf: String(ch).utf8)
            i += 1
        }
        return String(bytes: bytes, encoding: .utf8) ?? value
    }
}

private struct TailscaleStatus: Decodable {
    struct Node: Decodable {
        let tailscaleIPs: [String]?

        private enum CodingKeys: String, CodingKey {
            case tailscaleIPs = "TailscaleIPs"
        }
    }

    let selfNode: Node?
    let peer: [String: Node]?

    private enum CodingKeys: String, CodingKey {
        case selfNode = "Self"
        case peer = "Peer"
    }
}
