import SwiftUI

struct RootView: View {
    @StateObject private var model = AppModel()
    @Environment(\.scenePhase) private var phase

    var body: some View {
        Group {
            if let address = model.address {
                CremaScreen(address: address, onChangeAddress: { model.forget() })
                    .id(address)
            } else {
                SetupView(initial: model.lastTyped) { model.save($0) }
            }
        }
        .onChange(of: phase) { _, newPhase in
            if newPhase == .active { model.refreshFromSettings() }
        }
    }
}

/// First run, and after Change address: where to find Crema.
struct SetupView: View {
    let initial: String
    let onOpen: (URL) -> Void
    @State private var text = ""
    @FocusState private var focused: Bool

    private var parsed: URL? { ServerAddress.normalize(text) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("http://nas.local:8787", text: $text)
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($focused)
                        .submitLabel(.go)
                        .onSubmit(open)
                } header: {
                    Text("Crema address")
                } footer: {
                    Text("Your Crema server, such as http://<server>:8787, or the espresso machine's tablet at http://<tablet-ip>:3000. Use the address you open in Safari today.")
                }
                Section {
                    Button("Open Crema", action: open)
                        .disabled(parsed == nil)
                }
            }
            .navigationTitle("Crema")
        }
        .onAppear {
            text = initial
            focused = initial.isEmpty
        }
    }

    private func open() {
        if let url = parsed { onOpen(url) }
    }
}

/// The web app, with a plain way back when the address doesn't answer.
struct CremaScreen: View {
    let address: URL
    let onChangeAddress: () -> Void
    @State private var failure: String?
    @State private var reloadToken = 0

    var body: some View {
        ZStack {
            Color(red: 0.055, green: 0.102, blue: 0.082).ignoresSafeArea()
            CremaWebView(
                address: address,
                reloadToken: reloadToken,
                onFailure: { failure = $0 },
                onLoaded: { failure = nil }
            )
            .ignoresSafeArea()
            if let failure {
                FailureView(message: failure, address: address, retry: {
                    self.failure = nil
                    reloadToken += 1
                }, change: onChangeAddress)
            }
        }
    }
}

struct FailureView: View {
    let message: String
    let address: URL
    let retry: () -> Void
    let change: () -> Void

    var body: some View {
        VStack(spacing: 16) {
            Text("Couldn't open Crema")
                .font(.title2.weight(.semibold))
            Text("\(address.absoluteString) didn't answer: \(message)")
                .multilineTextAlignment(.center)
                .foregroundStyle(.secondary)
            Text("Check that this phone is on your home network (or Tailscale) and that the server is running.")
                .font(.footnote)
                .multilineTextAlignment(.center)
                .foregroundStyle(.secondary)
            HStack(spacing: 12) {
                Button("Try again", action: retry)
                    .buttonStyle(.borderedProminent)
                Button("Change address", action: change)
                    .buttonStyle(.bordered)
            }
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(.regularMaterial)
    }
}
