import Foundation
import Network
import UIKit
@preconcurrency import WebKit

/// Away from home: WireGuard inside the app (netfish-tunnel, apps/common/tunnel, built in as a
/// library), used only by Netfish and only when the server doesn't answer directly. No VPN: the
/// page and downloads reach the server through its proxy on 127.0.0.1, Apple's player through its
/// forwarding address; nothing else on the phone goes through it. Needs iOS 17 (the page's proxy).
/// The configuration (its private key) stays in a file only the app can read: never shown again,
/// never logged.
@MainActor
final class Tunnel {
    static let shared = Tunnel()

    /// iOS 17 or later: the page can go through a proxy only from then on.
    nonisolated static var available: Bool {
        if #available(iOS 17, *) { return true }
        return false
    }

    private(set) var port: Int?
    private(set) var problem: String?
    var active: Bool { port != nil }
    /// Told when it goes on or off (downloads follow).
    var onChange: (() -> Void)?
    private let network = NWPathMonitor()

    private var file: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("tunnel.conf")
    }

    var configured: Bool { Self.available && FileManager.default.fileExists(atPath: file.path) }

    var status: [String: Any] {
        var s: [String: Any] = ["configured": configured, "active": active]
        if let problem { s["problem"] = problem }
        return s
    }

    /// How the server answers: directly (at home), through the tunnel (away), or not at all.
    enum Route { case home, away, none }

    /// Home or away as the network changes (Wi-Fi to mobile data): the tunnel on or off, no reload.
    func watchNetwork() {
        network.pathUpdateHandler = { _ in
            Task { @MainActor in
                guard let server = Server.url, Tunnel.shared.configured else { return }
                _ = await Tunnel.shared.route(server)
            }
        }
        network.start(queue: .global(qos: .utility))
    }

    /// A configuration, checked and kept: nil, or what's wrong with it.
    func save(_ config: String) async -> String? {
        let text = config.trimmingCharacters(in: .whitespacesAndNewlines)
        if let wrong = text.withCString({ NetfishTunnelCheck(UnsafeMutablePointer(mutating: $0)) }) {
            defer { NetfishTunnelFree(wrong) }
            return String(cString: wrong)
        }
        stop()
        do {
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data(text.utf8).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch {
            return error.localizedDescription
        }
        if let server = Server.url { _ = await route(server) }
        return nil
    }

    func remove() {
        stop()
        try? FileManager.default.removeItem(at: file)
        apply()
    }

    /// Up (or already up): true once its proxy listens.
    private func start() async -> Bool {
        if active { return true }
        guard let config = try? String(contentsOf: file, encoding: .utf8) else { return false }
        // Finding the endpoint's address can take a moment: off the main thread.
        let (port, said) = await Task.detached { () -> (Int, String?) in
            var wrong: UnsafeMutablePointer<CChar>?
            let port = config.withCString { NetfishTunnelStart(UnsafeMutablePointer(mutating: $0), &wrong) }
            defer { if let wrong { NetfishTunnelFree(wrong) } }
            return (Int(port), wrong.map { String(cString: $0) })
        }.value
        guard port > 0 else {
            problem = said ?? "the tunnel didn't start"
            return false
        }
        self.port = port
        problem = nil
        return true
    }

    func stop() {
        guard port != nil else { return }
        NetfishTunnelStop()
        port = nil
    }

    /// The page (and downloads) through the tunnel while it's on.
    private func apply() {
        if #available(iOS 17, *) {
            if let port, let endpoint = NWEndpoint.Port(rawValue: UInt16(port)) {
                WKWebsiteDataStore.default().proxyConfigurations = [ProxyConfiguration(httpCONNECTProxy: .hostPort(host: "127.0.0.1", port: endpoint))]
            } else {
                WKWebsiteDataStore.default().proxyConfigurations = []
            }
        }
        onChange?()
    }

    /// The address Apple's player uses for a server address while the tunnel's on (it can't use a
    /// proxy): the tunnel forwards it. The same address otherwise.
    func playable(_ url: URL) -> URL {
        guard let port else { return url }
        return Self.through(url, port: port)
    }

    nonisolated static func through(_ url: URL, port: Int) -> URL {
        guard let host = url.host, url.scheme == "http", var through = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url }
        let target = url.port.map { "\(host):\($0)" } ?? host
        let path = through.percentEncodedPath.isEmpty ? "/" : through.percentEncodedPath
        through.host = "127.0.0.1"
        through.port = port
        through.percentEncodedPath = "/through/\(target)" + path
        return through.url ?? url
    }

    /// The answer being worked out: asked again meanwhile (the network watcher reports as soon as it
    /// starts, as Netfish opens), the same answer, not a second tunnel stopping the first. Waking from
    /// sleep takes its turn here too: one check of the tunnel at a time.
    private var routing: Task<Route, Never>?

    /// How the server answers: directly (at home), else, away, through the tunnel when there is one,
    /// started here (`connecting` first). A tunnel that isn't needed (or doesn't get through) stops.
    func route(_ server: URL, connecting: @escaping () -> Void = {}) async -> Route {
        if let routing { return await routing.value }
        let task = Task { await decide(server, connecting: connecting) }
        routing = task
        let answer = await task.value
        routing = nil
        return answer
    }

    /// The server's address only works at home (a private one, or a home network's name) and the
    /// phone isn't on Wi-Fi: no use trying it (that waited seconds on mobile data), the tunnel at once.
    private func onlyAway(_ server: URL) -> Bool {
        guard configured, let host = server.host?.lowercased() else { return false }
        let path = network.currentPath
        if path.usesInterfaceType(.wifi) || path.usesInterfaceType(.wiredEthernet) { return false }
        let parts = host.split(separator: ".").compactMap { Int($0) }
        let privateIP = parts.count == 4 && (parts[0] == 10 || (parts[0] == 192 && parts[1] == 168) || (parts[0] == 172 && (16...31).contains(parts[1])))
        let homeName = !host.contains(".") || [".local", ".lan", ".home", ".internal", ".home.arpa"].contains { host.hasSuffix($0) }
        return privateIP || homeName
    }

    private func decide(_ server: URL, connecting: () -> Void) async -> Route {
        if onlyAway(server) {
            // The tunnel first; the address itself only if the tunnel doesn't get through (another VPN may reach it).
            note("on mobile data: straight through the tunnel")
            let away = await throughTunnel(server, connecting: connecting)
            if away == .none, await Server.reachable(server) {
                note("the tunnel didn't get through, the address did")
                return .home
            }
            return away
        }
        if await Server.reachable(server) {
            if active {
                note("at home: the tunnel stops")
                stop()
                apply()
            }
            return .home
        }
        return await throughTunnel(server, connecting: connecting)
    }

    /// Away: through the tunnel when there is one, started here (`connecting` first); stopped if it
    /// doesn't get through.
    private func throughTunnel(_ server: URL, connecting: () -> Void) async -> Route {
        guard configured else { return .none }
        connecting()
        let started = Date()
        let wasUp = active
        guard await start() else {
            note("away: the tunnel couldn't start (\(problem ?? "?"))")
            apply()
            return .none
        }
        return await checkUp(server, since: started, afresh: wasUp)
    }

    /// The tunnel that's up, checked. A check that fails (the network changing under it, say) is
    /// tried again, then, if it was already up, the tunnel's started afresh once; only then stopped.
    private func checkUp(_ server: URL, since started: Date, afresh: Bool) async -> Route {
        if await reachableThroughTunnel(server) { return through(since: started) }
        note("away: the tunnel doesn't get through (\(Self.took(started))): again in 2 s")
        try? await Task.sleep(for: .seconds(2))
        if await reachableThroughTunnel(server) { return through(since: started) }
        if afresh {
            note("away: still not: the tunnel started afresh")
            stop()
            guard await start() else {
                note("away: the tunnel couldn't start (\(problem ?? "?"))")
                apply()
                return .none
            }
            if await reachableThroughTunnel(server) { return through(since: started) }
        }
        note("away: the tunnel doesn't get through (\(Self.took(started))): stopped")
        stop()
        apply()
        return .none
    }

    private func through(since started: Date) -> Route {
        note("away: through the tunnel on port \(port ?? 0) (\(Self.took(started)))")
        apply()
        return .away
    }

    /// What happened to the tunnel lately, for Netfish's log: the page takes them (`tunnel.log`).
    private(set) var notes: [[String: Any]] = []
    /// Called when there's something new to take.
    var onNotes: (() -> Void)?
    func note(_ text: String) {
        notes.append(["at": Int(Date().timeIntervalSince1970 * 1000), "text": text])
        if notes.count > 100 { notes.removeFirst(notes.count - 100) }
    }
    func takeNotes() -> [[String: Any]] {
        defer { notes = [] }
        return notes
    }
    private var asleepSince: Date?
    private static func took(_ since: Date) -> String { "\(Int(Date().timeIntervalSince(since) * 1000)) ms" }

    /// Back from the background: iOS may have closed the tunnel's connections while Netfish was
    /// asleep. They're made again where they were (the same port, so nothing reloads), then checked
    /// (after a few minutes asleep, WireGuard takes a few seconds to greet the server again); only if
    /// it still doesn't get through is it started afresh.
    func wake() async {
        endGrace()
        defer { onNotes?() }
        guard active, let server = Server.url else { return }
        if let since = asleepSince {
            let s = Int(Date().timeIntervalSince(since))
            note("back after \(s / 60) min \(s % 60) s")
            asleepSince = nil
        }
        let started = Date()
        let woke = await Task.detached { NetfishTunnelWake() != 0 }.value
        note(woke ? "tunnel: connections made again on port \(port ?? 0) (\(Self.took(started)))" : "tunnel: couldn't wake it")
        // A check already under way (the network watcher, as Netfish comes back) answers for both.
        if let routing {
            _ = await routing.value
            return
        }
        let task = Task { () -> Route in
            if !woke {
                stop()
                guard await start() else {
                    note("tunnel: couldn't start it again (\(problem ?? "?"))")
                    apply()
                    return .none
                }
            }
            return await checkUp(server, since: started, afresh: woke)
        }
        routing = task
        _ = await task.value
        routing = nil
    }

    /// Out of sight with the tunnel up: the half minute or so iOS gives an app to finish, so a
    /// quick look at another app doesn't put the tunnel to sleep at all.
    private var grace: UIBackgroundTaskIdentifier = .invalid
    func sleeping() {
        guard active, grace == .invalid else { return }
        asleepSince = Date()
        note("out of sight, the tunnel up")
        grace = UIApplication.shared.beginBackgroundTask(withName: "tunnel") { [weak self] in
            self?.note("iOS's half minute ran out: Netfish sleeps")
            self?.endGrace()
        }
    }
    private func endGrace() {
        guard grace != .invalid else { return }
        UIApplication.shared.endBackgroundTask(grace)
        grace = .invalid
    }

    private func reachableThroughTunnel(_ server: URL, timeout: TimeInterval = 8) async -> Bool {
        guard let port else { return false }
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = timeout
        let session = URLSession(configuration: config)
        defer { session.finishTasksAndInvalidate() }
        guard let (_, response) = try? await session.data(from: Self.through(server.appendingPathComponent("api/health"), port: port)) else { return false }
        return response is HTTPURLResponse
    }
}
