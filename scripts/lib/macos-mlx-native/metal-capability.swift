import Darwin
import Foundation
import Metal

func checkLoopback(_ port: UInt16) {
    let descriptor = socket(AF_INET, SOCK_STREAM, 0)
    guard descriptor >= 0 else { exit(1) }
    defer { Darwin.close(descriptor) }
    var address = sockaddr_in()
    address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    address.sin_family = sa_family_t(AF_INET)
    address.sin_port = port.bigEndian
    address.sin_addr.s_addr = inet_addr("127.0.0.1")
    alarm(3)
    let status = withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            Darwin.connect(descriptor, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
        }
    }
    let failure = errno
    alarm(0)
    if status == 0 {
        print("network-connected")
    } else if failure == EPERM || failure == EACCES {
        print("network-denied")
    } else {
        exit(1)
    }
}

guard CommandLine.arguments.count == 3 else { exit(1) }
if CommandLine.arguments[1] == "--loopback" {
    guard let port = UInt16(CommandLine.arguments[2]), port > 0 else { exit(1) }
    checkLoopback(port)
    exit(0)
}

guard let device = MTLCreateSystemDefaultDevice() else {
    print("MLX Metal device: unavailable; library not loaded")
    exit(CommandLine.arguments[2] == "required" ? 1 : 0)
}

print("MLX Metal device: \(device.name)")
do {
    _ = try device.makeLibrary(URL: URL(fileURLWithPath: CommandLine.arguments[1]))
    print("MLX Metal library: available")
} catch {
    print("MLX Metal library: unavailable (\(error))")
    exit(1)
}
