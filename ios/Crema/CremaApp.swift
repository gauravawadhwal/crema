import SwiftUI

/// The Crema iPhone app: a native shell around the phone web app that the Crema server
/// (or Decaid on the tablet) already serves. The page stays the single UI; the shell adds
/// what a home-screen web app can't do, through `CremaBridge`.
@main
struct CremaApp: App {
    var body: some Scene {
        WindowGroup {
            RootView()
        }
    }
}
