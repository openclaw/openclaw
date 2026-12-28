import Darwin
import Foundation

let usage = "usage: swift macos-app-replacement-cpu.swift PID BUNDLE SECONDS"

func fail(_ message: String, status: Int32 = 1) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(status)
}

func cpuSeconds(_ pid: Int) -> Double {
    let ps = Process()
    ps.executableURL = URL(fileURLWithPath: "/bin/ps")
    ps.arguments = ["-p", String(pid), "-o", "time="]
    let pipe = Pipe()
    ps.standardOutput = pipe
    // Waiting directly for ps exit keeps a run-loop wake-up out of the final CPU sample.
    let exited = DispatchSemaphore(value: 0)
    ps.terminationHandler = { _ in exited.signal() }
    do {
        try ps.run()
    } catch {
        fail("Could not start ps: \(error)")
    }
    let output = pipe.fileHandleForReading.readDataToEndOfFile()
    exited.wait()
    guard ps.terminationStatus == 0,
        let time = String(data: output, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
        !time.isEmpty
    else { fail("Could not sample CPU time for PID \(pid)") }

    var seconds = 0.0
    for field in time.components(separatedBy: ":") {
        guard let value = Double(field) else { fail("Invalid CPU time from ps: \(time)") }
        seconds = seconds * 60 + value
    }
    return seconds
}

func positiveInteger(_ argument: String) -> Int? {
    let text = argument.trimmingCharacters(in: .whitespacesAndNewlines)
    guard text.range(of: #"^\+?\p{Nd}(?:_?\p{Nd})*$"#, options: .regularExpression) != nil,
        let value = Int(text.compactMap(\.wholeNumberValue).map(String.init).joined()), value > 0
    else { return nil }
    return value
}

let arguments = CommandLine.arguments.dropFirst()
let separator = arguments.firstIndex(of: "--") ?? arguments.endIndex
let beforeSeparator = arguments[..<separator]
if beforeSeparator.contains(where: { ["-h", "--h", "--he", "--hel", "--help"].contains($0) }) {
    print(usage)
    exit(0)
}
for argument in beforeSeparator where argument.utf8.first == 0x2D && argument != "-" {
    guard argument.range(of: #"^-(?:\p{Nd}+|\p{Nd}*\.\p{Nd}+)$"#, options: .regularExpression) != nil else {
        fail(usage, status: 2)
    }
}
let args = Array(beforeSeparator) + arguments.dropFirst(beforeSeparator.count + 1)
guard args.count == 3, let pid = positiveInteger(args[0]), let duration = positiveInteger(args[2]) else {
    fail(usage, status: 2)
}
let bundle = args[1].isEmpty ? "." : args[1]
var isDirectory: ObjCBool = false
guard FileManager.default.fileExists(atPath: bundle, isDirectory: &isDirectory), isDirectory.boolValue else {
    fail("The installed bundle must exist", status: 2)
}

// Watch the containing directory itself. A bundle can be replaced by rename or installed as a symlink.
let scalars = bundle.unicodeScalars
let components = scalars.split(separator: "/").map(String.init).filter { $0 != "." }
let parent = (scalars.first == "/" ? "/" : "") + components.dropLast().joined(separator: "/")
let directory = open(parent.isEmpty ? "." : parent, O_RDONLY | O_CLOEXEC)
guard directory >= 0 else { fail("open install directory: \(String(cString: strerror(errno)))") }
let queue = kqueue()
guard queue >= 0 else { fail("kqueue: \(String(cString: strerror(errno)))") }
var watch = kevent(
    ident: UInt(directory), filter: Int16(EVFILT_VNODE), flags: UInt16(EV_ADD | EV_CLEAR),
    fflags: UInt32(NOTE_WRITE | NOTE_RENAME | NOTE_DELETE), data: 0, udata: nil)
guard kevent(queue, &watch, 1, nil, 0, nil) == 0 else {
    fail("register install directory: \(String(cString: strerror(errno)))")
}

let initialCPU = cpuSeconds(pid)
let start = DispatchTime.now().uptimeNanoseconds
let billion = 1_000_000_000
var notifications = 0
while true {
    let elapsed = DispatchTime.now().uptimeNanoseconds - start
    let remainingSeconds = duration - Int(elapsed / UInt64(billion))
    guard remainingSeconds > 0 else { break }
    let fraction = Int(elapsed % UInt64(billion))
    var timeout = timespec(
        tv_sec: remainingSeconds - (fraction == 0 ? 0 : 1),
        tv_nsec: fraction == 0 ? 0 : billion - fraction)
    var event = kevent()
    let count = kevent(queue, nil, 0, &event, 1, &timeout)
    if count < 0 {
        if errno == EINTR { continue }
        fail("wait for install directory: \(String(cString: strerror(errno)))")
    }
    notifications += Int(count)
}
let cpu = cpuSeconds(pid) - initialCPU
let elapsed = Double(DispatchTime.now().uptimeNanoseconds - start) / Double(billion)
print(String(format: "%.2f CPU seconds in %.2f seconds (%.1f%% of one core)", cpu, elapsed, 100 * cpu / elapsed))
print("Install-directory notifications: \(notifications)")
