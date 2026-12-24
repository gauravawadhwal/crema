import SwiftUI
import WebKit

/// The web view's configuration: the bridge script in every frame and the bridge's handler.
/// Shared with the tests so they load pages exactly as the app does.
enum CremaWebConfig {
    @MainActor
    static func make(address: URL, bridge: CremaBridge) -> WKWebViewConfiguration {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        let content = config.userContentController
        content.addUserScript(WKUserScript(
            source: BridgeScript.source(origin: ServerAddress.origin(address), version: CremaBridge.appVersion),
            injectionTime: .atDocumentStart,
            forMainFrameOnly: false
        ))
        content.addScriptMessageHandler(bridge, contentWorld: .page, name: BridgeScript.handlerName)
        return config
    }
}

struct CremaWebView: UIViewRepresentable {
    let address: URL
    let reloadToken: Int
    let onFailure: (String) -> Void
    let onLoaded: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(address: address)
    }

    func makeUIView(context: Context) -> WKWebView {
        let coordinator = context.coordinator
        let webView = WKWebView(frame: .zero, configuration: CremaWebConfig.make(address: address, bridge: coordinator.bridge))
        webView.navigationDelegate = coordinator
        webView.uiDelegate = coordinator
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        // The page pads itself with env(safe-area-inset-*), as it does in Safari.
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.allowsBackForwardNavigationGestures = false
        #if DEBUG
        webView.isInspectable = true
        #endif
        coordinator.callbacks = (onFailure, onLoaded)
        coordinator.lastReload = reloadToken
        webView.load(URLRequest(url: address))
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        let coordinator = context.coordinator
        coordinator.callbacks = (onFailure, onLoaded)
        guard coordinator.lastReload != reloadToken else { return }
        coordinator.lastReload = reloadToken
        if webView.url == nil { webView.load(URLRequest(url: address)) } else { webView.reload() }
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        coordinator.bridge.reset()
        webView.configuration.userContentController.removeAllScriptMessageHandlers()
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        let address: URL
        let bridge: CremaBridge
        var callbacks: ((String) -> Void, () -> Void)?
        var lastReload = 0

        init(address: URL) {
            self.address = address
            self.bridge = CremaBridge(address: address)
        }

        /// Crema's own pages load in the app; any other site opens in Safari.
        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let url = navigationAction.request.url, let scheme = url.scheme?.lowercased() else { return .allow }
            if ["about", "blob", "data"].contains(scheme) || ServerAddress.sameOrigin(url, as: address) { return .allow }
            if navigationAction.targetFrame?.isMainFrame ?? true, ["http", "https", "mailto", "tel"].contains(scheme) {
                _ = await UIApplication.shared.open(url)
            }
            return .cancel
        }

        /// Links with target="_blank" (the roaster's page, sources) open in Safari.
        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                     for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            if let url = navigationAction.request.url {
                if ServerAddress.sameOrigin(url, as: address) {
                    webView.load(navigationAction.request)
                } else if ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
                    UIApplication.shared.open(url)
                }
            }
            return nil
        }

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            bridge.reset()
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            callbacks?.1()
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            report(error)
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            report(error)
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            bridge.reset()
            webView.reload()
        }

        private func report(_ error: Error) {
            let ns = error as NSError
            // Cancelled loads and loads we turned away ourselves aren't failures.
            if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled { return }
            if ns.domain == "WebKitErrorDomain" && ns.code == 102 { return }
            callbacks?.0(error.localizedDescription)
        }
    }
}
