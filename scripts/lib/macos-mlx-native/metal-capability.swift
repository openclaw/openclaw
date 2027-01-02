import Darwin
import Foundation
import Metal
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
