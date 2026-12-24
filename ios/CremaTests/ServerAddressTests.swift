import XCTest
@testable import Crema

final class ServerAddressTests: XCTestCase {
    func testNormalizeAddsHttpAndKeepsOnlyTheHome() {
        XCTAssertEqual(ServerAddress.normalize(" nas.local:8787 ")?.absoluteString, "http://nas.local:8787/")
        XCTAssertEqual(ServerAddress.normalize("https://Crema.Example.ts.net:8443/voice?x=1#y")?.absoluteString,
                       "https://crema.example.ts.net:8443/")
        XCTAssertEqual(ServerAddress.normalize("http://user:pw@10.0.0.2:3000/app")?.absoluteString, "http://10.0.0.2:3000/")
    }

    func testNormalizeRefusesOtherSchemesAndEmptyInput() {
        XCTAssertNil(ServerAddress.normalize(""))
        XCTAssertNil(ServerAddress.normalize("   "))
        XCTAssertNil(ServerAddress.normalize("ftp://nas.local"))
        XCTAssertNil(ServerAddress.normalize("http://"))
        XCTAssertNil(ServerAddress.normalize("javascript://alert(1)"))
    }

    func testOriginMatchesLocationOrigin() {
        XCTAssertEqual(ServerAddress.origin(URL(string: "http://nas.local:8787/")!), "http://nas.local:8787")
        XCTAssertEqual(ServerAddress.origin(URL(string: "http://nas.local:80/")!), "http://nas.local")
        XCTAssertEqual(ServerAddress.origin(URL(string: "https://crema.example/")!), "https://crema.example")
    }

    func testFrameOriginMatching() {
        let base = URL(string: "http://nas.local:8787/")!
        XCTAssertTrue(ServerAddress.matches(scheme: "http", host: "NAS.local", port: 8787, base: base))
        XCTAssertFalse(ServerAddress.matches(scheme: "https", host: "nas.local", port: 8787, base: base))
        XCTAssertFalse(ServerAddress.matches(scheme: "http", host: "nas.local", port: 8788, base: base))
        XCTAssertFalse(ServerAddress.matches(scheme: "http", host: "evil.example", port: 8787, base: base))
        let plain = URL(string: "https://crema.example/")!
        XCTAssertTrue(ServerAddress.matches(scheme: "https", host: "crema.example", port: 0, base: plain))
        XCTAssertTrue(ServerAddress.matches(scheme: "https", host: "crema.example", port: 443, base: plain))
    }

    func testSameOrigin() {
        let base = URL(string: "http://nas.local:8787/")!
        XCTAssertTrue(ServerAddress.sameOrigin(URL(string: "http://nas.local:8787/voice/home")!, as: base))
        XCTAssertFalse(ServerAddress.sameOrigin(URL(string: "https://nas.local:8787/")!, as: base))
        XCTAssertFalse(ServerAddress.sameOrigin(URL(string: "http://roaster.example/coffee")!, as: base))
    }

    @MainActor
    func testChangeAddressFromSettingsClearsTheSavedAddress() {
        let defaults = UserDefaults(suiteName: "crema.tests.\(UUID().uuidString)")!
        defaults.set("http://nas.local:8787/", forKey: ServerAddress.key)
        let model = AppModel(defaults: defaults)
        XCTAssertEqual(model.address?.absoluteString, "http://nas.local:8787/")
        defaults.set(true, forKey: ServerAddress.resetKey)
        model.refreshFromSettings()
        XCTAssertNil(model.address)
        XCTAssertEqual(model.lastTyped, "http://nas.local:8787/")
        XCTAssertFalse(defaults.bool(forKey: ServerAddress.resetKey))
    }
}

final class PCMTests: XCTestCase {
    func testBase64RoundTrip() {
        let samples: [Float] = [0, 0.5, -0.25, 1, -1, 0.123]
        XCTAssertEqual(PCM.decode(PCM.base64(samples)), samples)
    }

    func testBridgeScriptCarriesTheOrigin() {
        let js = BridgeScript.source(origin: "http://nas.local:8787", version: "0.1.0")
        XCTAssertTrue(js.contains("\"http:\\/\\/nas.local:8787\"") || js.contains("\"http://nas.local:8787\""))
        XCTAssertFalse(js.contains("__ORIGIN__"))
        XCTAssertFalse(js.contains("__VERSION__"))
    }
}
