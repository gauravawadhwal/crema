import WebKit
import XCTest
@testable import Crema

/// Loads pages in a web view configured exactly as the app's. The Crema test needs a running
/// server: CI starts the simulated machine and the server and passes CREMA_TEST_URL.
@MainActor
final class WebViewTests: XCTestCase {
    private final class LoadWaiter: NSObject, WKNavigationDelegate {
        let loaded: XCTestExpectation
        var failure: Error?
        init(_ loaded: XCTestExpectation) { self.loaded = loaded }
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { loaded.fulfill() }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            failure = error
            loaded.fulfill()
        }
    }

    private func makeWebView(_ address: URL) -> (WKWebView, CremaBridge) {
        let bridge = CremaBridge(address: address)
        let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 844),
                                configuration: CremaWebConfig.make(address: address, bridge: bridge))
        return (webView, bridge)
    }

    func testOtherSitesGetNoBridge() async throws {
        let address = URL(string: "http://nas.local:8787/")!
        let (webView, bridge) = makeWebView(address)
        let waiter = LoadWaiter(expectation(description: "loaded"))
        webView.navigationDelegate = waiter
        webView.loadHTMLString("<!doctype html><title>Other</title>", baseURL: URL(string: "http://other.invalid/")!)
        await fulfillment(of: [waiter.loaded], timeout: 20)
        XCTAssertNil(waiter.failure)
        let kind = try await webView.evaluateJavaScript("typeof window.cremaNative") as? String
        XCTAssertEqual(kind, "undefined")
        // Even posting to the handler directly is refused for a page that isn't Crema.
        let answer = try await webView.callAsyncJavaScript(
            "try { await window.webkit.messageHandlers.crema.postMessage({ cmd: 'hello' }); return 'answered'; } catch (e) { return String(e.message); }",
            contentWorld: .page) as? String
        XCTAssertEqual(answer, "NotAllowedError")
        _ = bridge
    }

    func testLoadsCremaWithTheBridge() async throws {
        guard let raw = ProcessInfo.processInfo.environment["CREMA_TEST_URL"], let address = ServerAddress.normalize(raw) else {
            throw XCTSkip("Set CREMA_TEST_URL to a running Crema server to run this test.")
        }
        let (webView, bridge) = makeWebView(address)
        let waiter = LoadWaiter(expectation(description: "loaded"))
        webView.navigationDelegate = waiter
        webView.load(URLRequest(url: address))
        await fulfillment(of: [waiter.loaded], timeout: 60)
        XCTAssertNil(waiter.failure)

        let kind = try await webView.evaluateJavaScript("typeof window.cremaNative") as? String
        XCTAssertEqual(kind, "object")
        let hello = try await webView.callAsyncJavaScript("return await window.cremaNative.hello();", contentWorld: .page) as? [String: Any]
        XCTAssertEqual(hello?["platform"] as? String, "ios")
        XCTAssertEqual(hello?["mic"] as? Bool, true)
        let isCrema = try await webView.evaluateJavaScript("document.querySelector('#phoneStatusText') !== null") as? Bool
        XCTAssertEqual(isCrema, true)
        _ = bridge
    }
}
