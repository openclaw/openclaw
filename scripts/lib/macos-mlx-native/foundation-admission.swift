import CryptoKit
import Darwin
import Foundation

func darwinTemporaryDirectory() -> (state: String, url: URL?) {
    let count = confstr(_CS_DARWIN_USER_TEMP_DIR, nil, 0)
    guard count > 1, count <= 4096 else { return ("query-invalid", nil) }
    var buffer = [CChar](repeating: 0, count: count)
    guard confstr(_CS_DARWIN_USER_TEMP_DIR, &buffer, count) == count else { return ("copy-length-mismatch", nil) }
    return ("available", URL(fileURLWithPath: String(cString: buffer), isDirectory: true))
}

/// Keep Foundation's default auth/cache configuration and HF's delegate/task/move shape.
final class Probe: NSObject, URLSessionDownloadDelegate, URLSessionDataDelegate, @unchecked Sendable {
    let mode: String
    let root: URL
    let platformTemporary: URL
    let destination: URL
    let done = DispatchSemaphore(value: 0)
    var bytes = Data()
    var failure: String?
    var result: [String: Any]
    var redirects = 0
    var session: URLSession!

    init(mode: String, root: URL, platformTemporary: URL, destination: URL) {
        self.mode = mode
        self.root = root.resolvingSymlinksInPath()
        self.platformTemporary = platformTemporary.resolvingSymlinksInPath()
        // Resolve only the existing parent, preserving the parent's unique, nonexistent leaf.
        // Foundation can normalize that directory differently from the supplied path.
        let destinationParent = destination.deletingLastPathComponent().resolvingSymlinksInPath()
        self.destination = destinationParent.appendingPathComponent(destination.lastPathComponent, isDirectory: false)
        self.result = ["mode": mode, "pid": Int(getpid()), "ok": false, "moved": false]
        super.init()
        self.result["homeRelation"] = self.relation(URL(fileURLWithPath: NSHomeDirectory()))
        self.result["temporaryRelation"] = self.relation(FileManager.default.temporaryDirectory)
    }

    func relation(_ url: URL) -> String {
        let path = url.resolvingSymlinksInPath().path
        if path == self.root.path || path.hasPrefix(self.root.path + "/") { return "owned" }
        if path == self.platformTemporary.path || path
            .hasPrefix(self.platformTemporary.path + "/") { return "platform-temp" }
        return "outside-owned"
    }

    func allowed(_ url: URL) -> Bool {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme == "https", parts.host == "huggingface.co",
              parts.user == nil, parts.password == nil, parts.port == nil || parts.port == 443 else { return false }
        return [
            "/mlx-community/Soprano-80M-bf16/resolve/b7da048eff3dfd556409a44b78b9c61a9dd4ccfa/config.json",
            "/api/resolve-cache/models/mlx-community/Soprano-80M-bf16/b7da048eff3dfd556409a44b78b9c61a9dd4ccfa/config.json",
        ].contains(parts.path)
    }

    func responseOK(_ response: URLResponse?) -> Bool {
        guard let response = response as? HTTPURLResponse, let url = response.url, allowed(url) else {
            self.failure = "response-identity"
            return false
        }
        self.result["status"] = response.statusCode
        var publicURL = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        publicURL.query = nil
        publicURL.fragment = nil
        self.result["url"] = publicURL.string!
        guard response.statusCode == 200, response.expectedContentLength <= 680 else {
            self.failure = "response-status-or-length"
            return false
        }
        return true
    }

    func identity(_ data: Data) -> Bool {
        guard data.count == 680 else { self.failure = "accepted-length"
            return false
        }
        var blob = Data("blob 680\0".utf8)
        blob.append(data)
        let hash = Insecure.SHA1.hash(data: blob).map { String(format: "%02x", $0) }.joined()
        self.result["acceptedBytes"] = data.count
        self.result["gitBlob"] = hash
        guard hash == "cfaff3fd177b291ecc244a181dceaa2168ef373a" else {
            self.failure = "accepted-identity"
            return false
        }
        return true
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void)
    {
        self.redirects += 1
        guard self.redirects <= 3, let url = request.url, allowed(url) else {
            self.failure = "redirect-identity-or-limit"
            completionHandler(nil)
            task.cancel()
            return
        }
        completionHandler(request)
    }

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void)
    {
        completionHandler(self.responseOK(response) ? .allow : .cancel)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        // Bound retained data before append; cancellation cannot cap bytes already in flight.
        guard data.count <= 680 - self.bytes.count else {
            self.failure = "retained-byte-limit"
            dataTask.cancel()
            return
        }
        self.bytes.append(data)
    }

    func urlSession(
        _ session: URLSession,
        downloadTask: URLSessionDownloadTask,
        didWriteData: Int64,
        totalBytesWritten: Int64,
        totalBytesExpectedToWrite: Int64)
    {
        guard self.responseOK(downloadTask.response), totalBytesWritten <= 680, totalBytesExpectedToWrite <= 680 else {
            if self.failure == nil { self.failure = "download-progress-limit" }
            downloadTask.cancel()
            return
        }
    }

    func urlSession(
        _ session: URLSession,
        downloadTask: URLSessionDownloadTask,
        didFinishDownloadingTo location: URL)
    {
        self.result["callbackRelation"] = self.relation(location)
        guard self.failure == nil, self.responseOK(downloadTask.response) else { return }
        do {
            guard ["owned", "platform-temp"].contains(self.relation(location)) else {
                self.failure = "callback-outside-admitted-staging"
                return
            }
            let attributes = try FileManager.default.attributesOfItem(atPath: location.path)
            guard attributes[.type] as? FileAttributeType == .typeRegular,
                  (attributes[.ownerAccountID] as? NSNumber)?.uint32Value == geteuid(),
                  (attributes[.size] as? NSNumber)?.intValue == 680
            else {
                self.failure = "callback-file-size-or-type"
                return
            }
            guard try self.identity(Data(contentsOf: location)) else { return }
            // HF moves the framework location into Foundation TEMP; TMPDIR may not redirect it.
            // The parent knows this one destination before spawn and retires only it.
            let temporary = FileManager.default.temporaryDirectory.resolvingSymlinksInPath()
            guard temporary == self.platformTemporary,
                  self.destination.deletingLastPathComponent() == temporary,
                  !FileManager.default.fileExists(atPath: self.destination.path)
            else {
                self.failure = "unowned-hf-destination"
                return
            }
            try FileManager.default.moveItem(at: location, to: self.destination)
            self.result["moved"] = true
        } catch {
            self.failure = "callback-move-or-read"
            self.result["errors"] = self.errors(error as NSError)
        }
    }

    func errors(_ error: NSError, depth: Int = 0) -> [[String: Any]] {
        let domain = error.domain
            .range(of: "^[A-Za-z0-9_.-]{1,80}$", options: .regularExpression) == nil ? "other" : error.domain
        var chain: [[String: Any]] = [["domain": domain, "code": error.code]]
        if depth < 2, let nested = error.userInfo[NSUnderlyingErrorKey] as? NSError {
            chain += self.errors(nested, depth: depth + 1)
        }
        return chain
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let error {
            if self.failure == nil { self.failure = "native-task" }
            if self.result["errors"] == nil { self.result["errors"] = self.errors(error as NSError) }
        }
        if self.mode == "data", self.failure == nil { _ = self.identity(self.bytes) }
        if self.mode == "download", self.failure == nil,
           self.result["moved"] as? Bool != true { self.failure = "missing-download-callback" }
        self.result["ok"] = self.failure == nil
        self.result["failure"] = self.failure
        self.result["redirects"] = self.redirects
        self.done.signal()
    }

    func run(_ url: URL) -> Int32 {
        let native = darwinTemporaryDirectory()
        let nativeResolved = native.url?.resolvingSymlinksInPath()
        let foundationResolved = FileManager.default.temporaryDirectory.resolvingSymlinksInPath()
        let destinationParent = self.destination.deletingLastPathComponent()
        let nativeURLMatches = nativeResolved.map { $0 == self.platformTemporary }
        let foundationURLMatches = foundationResolved == self.platformTemporary
        let destinationParentURLMatches = destinationParent == self.platformTemporary
        let firstFailed: String? = nativeResolved == nil ? "native-lookup" :
            nativeURLMatches != true ? "native-url" :
            !foundationURLMatches ? "foundation-url" :
            !destinationParentURLMatches ? "destination-parent-url" : nil
        // Record the guard's own operands without exporting private path representations.
        self.result["preflight"] = [
            "nativeLookup": native.state,
            "nativeURLMatches": nativeURLMatches.map { $0 as Any } ?? NSNull(),
            "foundationURLMatches": foundationURLMatches,
            "destinationParentURLMatches": destinationParentURLMatches,
            "nativePathMatches": nativeResolved.map { ($0.path == self.platformTemporary.path) as Any } ?? NSNull(),
            "foundationPathMatches": foundationResolved.path == self.platformTemporary.path,
            "destinationParentPathMatches": destinationParent.path == self.platformTemporary.path,
            "nativeHasDirectoryPath": nativeResolved.map { $0.hasDirectoryPath as Any } ?? NSNull(),
            "foundationHasDirectoryPath": foundationResolved.hasDirectoryPath,
            "platformHasDirectoryPath": self.platformTemporary.hasDirectoryPath,
            "destinationParentHasDirectoryPath": destinationParent.hasDirectoryPath,
            "firstFailed": firstFailed.map { $0 as Any } ?? NSNull(),
        ]
        guard let nativeTemporary = nativeResolved,
              nativeTemporary == platformTemporary,
              foundationResolved == platformTemporary,
              destinationParent == platformTemporary
        else {
            self.result["failure"] = "platform-temp-preflight"
            emit(self.result)
            return 1
        }
        self.result["platformTemporaryAgreement"] = true
        let original = URLSession(configuration: .default)
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 1
        self.session = URLSession(configuration: original.configuration, delegate: self, delegateQueue: queue)
        original.finishTasksAndInvalidate()
        let task: URLSessionTask = self.mode == "download" ? self.session.downloadTask(with: url) : self.session
            .dataTask(with: url)
        task.resume()
        guard self.done.wait(timeout: .now() + 25) == .success else {
            task.cancel()
            self.session.invalidateAndCancel()
            emit(["mode": self.mode, "pid": Int(getpid()), "ok": false, "failure": "task-deadline"])
            return 1
        }
        self.session.finishTasksAndInvalidate()
        emit(self.result)
        return self.result["ok"] as? Bool == true ? 0 : 1
    }
}

func emit(_ value: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]),
          data.count <= 4096 else { exit(2) }
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([10]))
}

let arguments = CommandLine.arguments
if arguments.count == 4, arguments[1] == "platform-temp" {
    guard let temporary = darwinTemporaryDirectory().url,
          temporary.resolvingSymlinksInPath() == FileManager.default.temporaryDirectory.resolvingSymlinksInPath()
    else {
        emit(["mode": "platform-temp", "pid": Int(getpid()), "ok": false])
        exit(1)
    }
    // Quiet internal receipt only; the parent must never publish this private path.
    emit(["mode": "platform-temp", "pid": Int(getpid()), "ok": true, "temporary": temporary.path])
    exit(0)
}

guard arguments.count == 6, ["download", "data"].contains(arguments[1]),
      let url = URL(string: arguments[3]) else { exit(2) }
let probe = Probe(
    mode: arguments[1],
    root: URL(fileURLWithPath: arguments[2]),
    platformTemporary: URL(fileURLWithPath: arguments[4], isDirectory: true),
    destination: URL(fileURLWithPath: arguments[5]))
guard probe.allowed(url) else { exit(2) }
exit(probe.run(url))
