# Crema for iPhone

A small native app around the phone web app. It opens the same page you use in Safari today
(the Crema server, or Decaid on the tablet) and adds what a home-screen web app can't do:

- **Microphone without HTTPS.** Ask Crema's push-to-talk and "Describe it" work over your home
  network. Safari only allows the microphone on https pages, which is why the web app needs
  the [Tailscale HTTPS setup](../docs/voice-setup.md) for voice. The app records natively and
  hands 16 kHz samples to the page's existing voice code. Gemini Live still needs the HTTPS
  origin, because the server gates it on that.
- **Screen stays on** while the machine is pulling a shot, steaming, pouring hot water or
  flushing.
- **A haptic tap** when the machine starts and stops.

Everything else is the web app itself, so features land once. The app doesn't change who can
reach your machine: it uses the same home network or tailnet as Safari.

## TestFlight

From GitHub on a phone or computer, choose **Actions → TestFlight → Run workflow** on
`main`. Only the repository owner can start it. Start a fresh run to retry. GitHub
confirms the request, then **App Store Connect → Crema Brew → Xcode Cloud** shows
build and distribution progress. Install **Crema** from TestFlight. Each build
[expires after 90 days](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers/).

### One-time setup for the owner

1. Follow the local setup below with your paid team and `CREMA_BUNDLE_ID = com.glabs.Crema`.
   After generating the project, open **`ios/Crema.xcworkspace`** for Xcode Cloud.
   This [stable workspace](https://developer.apple.com/documentation/xcode/setting-up-your-project-to-use-xcode-cloud)
   stays in Git. The [post-clone script](ci_scripts/ci_post_clone.sh) uses
   `CI_TEAM_ID` and regenerates the ignored project and shared Crema scheme before the build.
2. In Xcode's Report navigator, set up Xcode Cloud for **Crema** and authorize the
   Crema GitHub repository. Select **Crema Brew** in App Store Connect. Confirm the
   workspace path, scheme, bundle ID and automatic signing. Name the workflow
   exactly **TestFlight**.
3. Replace default start conditions with **Manual Start** for branch `main` and
   **Tag Changes** for tags beginning with `ios-v`. Only tag reviewed commits
   from `main`. Xcode Cloud handles these tags directly. Keep `v*` for tablet releases.
4. Add an **Archive** action for iOS, Release, with TestFlight distribution.
   Create an internal TestFlight group, add yourself and select it in the
   **TestFlight Internal Testing** post-action. Enable the workflow.
   Xcode Cloud [numbers builds](https://developer.apple.com/documentation/xcode/setting-the-next-build-number-for-xcode-cloud-builds/)
   across both triggers.
5. Keep the owner as the only GitHub writer and admin and restrict Xcode Cloud
   build access to the owner. The GitHub `testflight` environment holds
   `ASC_KEY_ID`, `ASC_ISSUER_ID` and the multiline `ASC_PRIVATE_KEY`. No reviewer
   is configured. Protect every allowed ref, including `main`, `v*` and `ios-v*`.
   Pull request simulator tests use no Apple credentials.

## Build and install locally

You need a Mac with Xcode 16 or later and [XcodeGen](https://github.com/yonaskolb/XcodeGen)
(`brew install xcodegen`).

1. Create `ios/Config/Local.xcconfig` (not committed) with your Apple team and a bundle
   identifier of your own:

   ```
   DEVELOPMENT_TEAM = ABCDE12345
   CREMA_BUNDLE_ID = com.yourname.crema
   ```

   Your team ID is in Xcode → Settings → Accounts → select your Apple ID → the team's row.
2. In the `ios` folder, run `xcodegen generate`, then open `Crema.xcodeproj`.
3. Connect your iPhone, choose it as the run destination at the top of the Xcode window, and
   press Run. The first time, on the iPhone, open Settings → General → VPN & Device
   Management, tap your developer certificate, then tap Trust.
4. In Crema, enter the address you use in Safari, such as `http://<server>:8787` or
   `http://<tablet-ip>:3000`, and tap Open Crema. Allow local network access when asked.

With a free Apple account the installed app stops opening after 7 days; press Run again
to renew it. A paid Apple Developer Program membership lasts a year and allows TestFlight.

To change the address later: iPhone Settings → Apps → Crema → turn on Change address,
then open Crema. If the address doesn't answer, Crema also offers Change address.

## How it fits together

| File | What |
|---|---|
| `Crema/RootView.swift` | The address screen, the web view screen and the "couldn't open" screen |
| `Crema/CremaWebView.swift` | The `WKWebView`: Crema's own pages load in the app, other sites open in Safari |
| `Crema/BridgeScript.swift` | Defines `window.cremaNative` in frames on the configured address only |
| `Crema/CremaBridge.swift` | Answers bridge calls: `hello`, `keepAwake`, `haptic`, `micStart`, `micStop`. Refuses any other origin |
| `Crema/NativeMic.swift` | Records the microphone as 16 kHz mono floats |
| `Crema/ServerAddress.swift` | Address parsing, origin checks and the saved address |

The web app checks for `window.cremaNative` and behaves exactly as before when it's absent
(Safari, the tablet, the demo):

- `skin/voice-audio.js`: `recordVoice` uses `cremaNative.mic` when present, with the same
  pause detection, meter and WAV encoding.
- `skin/app.js` and `server/voice/phone.js`: the microphone counts as available in the app
  even on http.
- `skin/app.js` (`nativeShotFeedback`): keep-awake and a haptic tap when the machine starts
  and stops.

## Checks

`.github/workflows/ios.yml` builds the app on a macOS runner and runs the tests in the iOS
Simulator. One test loads the real phone page from the Crema server (with the simulated
machine and the mock AI) and checks the bridge; the others cover address parsing, origin
checks and the audio hand-over. To run the page test locally, start `npm run mock:decaid` and
`DECAID_URL=http://127.0.0.1:8080 LLM_PROVIDERS=mock npm start`, then in `ios/`:

```bash
TEST_RUNNER_CREMA_TEST_URL=http://127.0.0.1:8787/ xcodebuild test -project Crema.xcodeproj \
  -scheme Crema -destination 'platform=iOS Simulator,name=iPhone 16' CODE_SIGNING_ALLOWED=NO
```

Without `CREMA_TEST_URL` that test is skipped.
