import Foundation

/// The one address the app opens, and the rules for which pages count as Crema.
enum ServerAddress {
    static let key = "crema.serverURL"
    static let resetKey = "crema.resetAddress"

    /// Turns what someone typed into Crema's home address. A missing scheme means http, only
    /// http and https are accepted, and any path, query, fragment or user name is dropped, so
    /// the app always opens the home page of that server.
    static func normalize(_ text: String) -> URL? {
        var raw = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { return nil }
        if !raw.contains("://") { raw = "http://" + raw }
        guard var parts = URLComponents(string: raw),
              let scheme = parts.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = parts.host, !host.isEmpty else { return nil }
        parts.scheme = scheme
        parts.host = host.lowercased()
        parts.user = nil
        parts.password = nil
        parts.path = "/"
        parts.query = nil
        parts.fragment = nil
        return parts.url
    }

    static func defaultPort(for scheme: String?) -> Int {
        scheme?.lowercased() == "https" ? 443 : 80
    }

    static func port(of url: URL) -> Int {
        url.port ?? defaultPort(for: url.scheme)
    }

    /// The page's `location.origin` for this address: scheme, host and a port only when it
    /// isn't the scheme's default.
    static func origin(_ url: URL) -> String {
        let scheme = url.scheme?.lowercased() ?? "http"
        var host = url.host?.lowercased() ?? ""
        if host.contains(":") && !host.hasPrefix("[") { host = "[\(host)]" }
        let port = port(of: url)
        return port == defaultPort(for: scheme) ? "\(scheme)://\(host)" : "\(scheme)://\(host):\(port)"
    }

    static func sameOrigin(_ url: URL, as base: URL) -> Bool {
        guard let a = url.scheme?.lowercased(), a == base.scheme?.lowercased(),
              let host = url.host?.lowercased(), host == base.host?.lowercased() else { return false }
        return port(of: url) == port(of: base)
    }

    /// Whether a frame's security origin (as WebKit reports it, with port 0 for the scheme's
    /// default) is the configured server.
    static func matches(scheme: String, host: String, port: Int, base: URL) -> Bool {
        let scheme = scheme.lowercased()
        guard scheme == base.scheme?.lowercased(), host.lowercased() == base.host?.lowercased() else { return false }
        let effective = port == 0 ? defaultPort(for: scheme) : port
        return effective == self.port(of: base)
    }
}

/// The saved address. Settings → Crema → Change address clears it on the next open.
@MainActor
final class AppModel: ObservableObject {
    @Published private(set) var address: URL?
    @Published private(set) var lastTyped: String
    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        let saved = defaults.string(forKey: ServerAddress.key) ?? ""
        lastTyped = saved
        address = ServerAddress.normalize(saved)
    }

    func refreshFromSettings() {
        if defaults.bool(forKey: ServerAddress.resetKey) {
            defaults.set(false, forKey: ServerAddress.resetKey)
            forget()
        } else if address == nil, let saved = defaults.string(forKey: ServerAddress.key) {
            address = ServerAddress.normalize(saved)
        }
    }

    func save(_ url: URL) {
        defaults.set(url.absoluteString, forKey: ServerAddress.key)
        lastTyped = url.absoluteString
        address = url
    }

    func forget() {
        if let address { lastTyped = address.absoluteString }
        address = nil
    }
}
