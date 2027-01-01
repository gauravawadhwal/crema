# Architecture

```
 Tablet skin ────────── REST + WebSocket ────► Decaid :8080 ──► DE1 + scale
                                                 ▲
 Phone ── LAN or private HTTPS ──► Crema server ──┘
                                  /decaid/*    REST proxy and five read-only streams
                                  /api/*       AI and coffee photos
                                  /api/voice/* Ask Crema on the voice listener
```

- **Decaid** owns the machine and scale connection. It stores beans, batches, grinders, profiles, the current workflow and shots, keeps a key-value store for skins, and serves REST and WebSocket APIs. Its docs: `doc/Skins.md` in [decentespresso/decaid](https://github.com/decentespresso/decaid). Its 74 bundled default profiles (`assets/defaultProfiles`) are the source of the profile catalog.
- **Web app** (`skin/`) is the UI on the tablet and phones. Decaid owns the data. The tablet talks to Decaid directly. Phones can use the same-origin Crema server for both machine access and AI.
- **Crema server** (`server/`) is optional and stateless. It identifies coffees, makes the AI profile choice and gives AI dial-in advice. When `DECAID_URL` is set, it also serves the app and proxies Decaid's REST API at `/decaid/*`, so a phone can open the app from the server.

## iPhone app (`ios/`)

An optional SwiftUI app that wraps the phone web app in a `WKWebView`. The page stays the only
UI. A script defines `window.cremaNative` in frames on the configured address, and the app
answers its calls (keep-awake, haptics, microphone) only for that origin; other sites open in
Safari. The microphone is recorded natively and sent to the page as 16 kHz samples, so
`recordVoice` works on plain http. Without `window.cremaNative` the web app behaves as before.
Details are in [ios/README.md](../ios/README.md).

## Connections (`discoverConnections` in app.js)

- **Crema server:** this page's own origin if `/api/config` answers with `crema: true`, otherwise the address saved on this device (`?server=…` or Settings → Connections), otherwise none.
- **Decaid:** through `/decaid` when the page came from a Crema server with `DECAID_URL` set; otherwise the saved address, or the page's own host on port 8080 (right for the skin served by Decaid). When using the proxy the browser connects to the same host and port under `/decaid/ws/v1/`, using WSS on HTTPS. A tablet-served skin keeps direct WebSockets.
- **Streams** (`server/streams.ts`) dispatch Live and the five Decaid paths on one upgrade handler per full server. The relay requires matching Host and Origin and same-origin fetch metadata when present. It accepts only the five exact paths listed below, with no query. A fresh upstream handshake uses the configured address with no browser metadata or redirects. Client messages close the connection. Upstream loss closes the browser socket to trigger the existing retry loop. Proxied scale reconnect uses the REST scan endpoint.
- **Split port** with a canonical HTTPS `CREMA_VOICE_ORIGIN` serves the full app including the Decaid REST proxy (`/decaid/api/v1/*`) and relay. Host must match the configured origin including port. Writes and upgrades require the exact Origin. A same-origin GET can omit it. The general LAN CORS allowances cannot widen this boundary. Without that origin the split listener remains voice-only.
- If Decaid doesn't answer, the page runs the demo, with a Connect button when it's served over http. On a wide desktop window the demo opens in the device frame.
- On an https page (such as the hosted demo) with nothing saved, Decaid isn't probed, since a browser blocks http calls from https pages.

## Data

Visible live clients check the shelf every five seconds and on focus/resume, so a bag
added from a phone appears on an already-open tablet. The five-second check reads a
cheap signal (the open coffees, their open bags and the newest shot, which changes
whenever the shelf changes on another device) and reads the whole shelf only when it
differs. Crema's own records (recipe, photo, reference shot) are not in the signal, so
focus, the minute check and the end of a shot read in full, as does every poll while a
coffee that just appeared is still waiting for its recipe (up to about two minutes).
Reads do not overlap; failed background reads keep the last shelf, and refreshes retain
the selected bag and unsaved next-shot edits. “Brew this” selects a bag on that device;
loading its recipe onto the machine remains a separate action.

Records that several devices share (`settings`, `preferences`, `bean:<id>`) are never written from a
copy read earlier. Decaid's key-value store has no revisions, so each writer re-reads
the record right before writing and merges only the fields it changes
(`server/control/record.ts`). Favourites also re-read the full array before changing
one entry or adding a new one; other keys are per-device or written whole.

| What | Where |
|---|---|
| Beans, batches, profiles, workflow, shots, annotations | Decaid |
| Crema's record per bean: `info` (BeanInfo), `recipe`, `recipeSource`, `photo`, `productImage`, `art`, `bestShotId`, `finished`, `batchId` | Decaid KV `crema/bean:<beanId>` |
| `settings` (`aiEnabled`, `grindStart`, `grindStep`, `grinderId`, `grinders`), `preferences`, `favourites[]`, `presets`, `maintenance`, `stopTuning` (`autoApply`, `profiles{}`), `flushX5` (what to put back after the ×5 flush; empty otherwise) | Decaid KV `crema/<key>` |
| Theme, device frame, saved server and Decaid addresses, group-head mode, screen saver | `localStorage` on each device |
| Cached roaster product photos | Crema server, `CREMA_IMAGES` |

Defaults for the KV entries are in `server/shared/defaults.ts`.

Grinder selection is shared through Decaid settings. The `grinders` map holds
custom entries and edits to built-in presets. Each device remembers grind notes
by coffee and grinder. Favourites carry the grinder ID for their saved grind,
and old favourites without an ID match the no-grinder setup. Shot and workflow
notes remain the values originally recorded by Decaid.

`preferences.setupNotes` is shared across grinders. `preferences.grinderNotes`
maps grinder IDs to optional text. Writes merge one entry into fresh preferences.
For AI requests the skin reads the selection from Decaid and resolves preset
overrides. It sends `setupNotes` and a single `grinder` object (name, start, step,
finer, optional notes) inside `preferences` for `/api/recommend` and at the top
level for `/api/dialin`. The map stays in Decaid. Without a selection, only
general notes apply. The skin and server trim each note and cap it at
`SETUP_NOTES_LIMIT`. Both prompts omit this context when the applicable notes
are empty. Otherwise the model receives JSON-quoted data and instructions to
hedge estimates and ground grind numbers in notes, the preset or past shots.
Rules ranking, shot review and Ask Crema ignore both fields.
A saved AI recipe records the selected grinder as `recipe.grinderId`. While a
different grinder is selected, the skin hides its grind hint and dial-in text and
leaves them out of dial-in requests; the stored recipe is unchanged.

Coffee association is optional. The local `current` choice distinguishes an
intentional No bag selection from an empty/loading shelf; `baglessRecipe` remembers
that device's standalone next shot. Refresh/retry never auto-select a bag over
that choice. New favourites explicitly record whether they are bagless, their
installed profile id and manual mode; older favourites retain their behavior.

Favourites keep the existing KV array, including legacy null slots. Reads return
every entry. `favourites.set(slot, recipe)` changes a particular entry;
`set(null, recipe)` adds using the first empty slot or appends after a fresh read.
The UI hides empty slots and adds a Save current recipe card after the saved
recipes. It has no five-entry cap. This is a household read/merge/write, not an
atomic cross-device transaction; old already-open clients need reloading after
an upgrade so their five-slot writer cannot truncate newer records.

The installed library includes espresso profiles and Decaid's two GHC manual
profiles. Manual profiles remain excluded from recommendation candidates. Manual
selection requires `machine.info().GHC === true` and uses the installed step data,
not a generated paddle profile. Its initial zero weight target means manual stop;
an explicit weight target is optional and physical validation remains pending.

The ×5 flush (`server/control/flush-x5.ts`) runs a cleaning profile in the espresso
state, in place of the recipe. What was there is recorded in Decaid's store before the
load, so whichever device is open puts it back. It waits 6 s after the run ends:
Decaid closes a run up to 4 s after the machine stops and decides then, from the
workflow's profile, whether to save it as a shot. Recipe loads wait for the same
moment. The yield and volume targets are zeroed for the run, since Decaid stops on them
whatever the profile.

Every profile load, with or without a bag, goes through the same serialized,
mid-shot-gated path. Bagless loads explicitly clear coffee identity and grind
notes; omitted nullable context fields would retain stale Decaid values. Loads
reset the workflow's water-volume override to inherit the installed profile (or
disable it for the manual profiles). Reconciliation distinguishes same-title
profiles using their structure and relative temperature curve. The completed
shot's stored context determines inventory and reference/feedback attribution;
the next selected bag is never used to identify the shot just finished.

## The rules engine (`skin/engine.js`)

`server/engine.ts` re-exports the profile catalog, ranking, recipes, dial-in rules and defaults. `scripts/build-engine.mjs` bundles it with esbuild into `skin/engine.js`, a classic script that sets `window.CremaEngine`. The file is committed so the skin has no build step. `npm test` fails if it's stale; rebuild with `npm run build:engine`.

## Control and record logic (`server/control/`)

Decisions that used to sit inline in `skin/app.js` are pure functions here: they take
state and return what to do, and the app does the reading, writing, toasts and redraws.
They reach the browser through `server/engine.ts` and `skin/engine.js` (as `E.<name>`),
so they are tested by vitest without a DOM: `test/control.test.ts` for the control
modules, `test/record.test.ts` for the record merges and `test/steps.test.ts` for step
progress and the stop reason.

| Module | Decides |
|---|---|
| `workflow.ts` | Whether the machine's recipe (read back from the workflow) matches the next-shot panel (`recipeMatches`, `sameGrind`), what to do about a difference (`reconcileOutcome`), and the patch that adopts the machine's recipe (`adoptPatch`) |
| `shot.ts` | Whether a shot is running (`shotRunning`: espresso, or the machine socket is down after dropping mid-shot, `S.shotAcross`), whether a recipe load is held, skipped or sent (`loadDecision`), and what a machine snapshot means given the previous one, including the end of a shot (`snapshotDecision`, `socketFrame`, `socketLost`) |
| `shot-save.ts` | Whether Decaid may still be saving the last shot (`shotSaving`). It builds the record from the recipe it holds up to 4 s after the machine stops, so every recipe write waits: until `ws/v1/machine/shotState` says the shot is closed, or 6 s without that stream |
| `start.ts` | Whether a start may go ahead (`startGate`: already starting, machine unlinked, something running, machine not ready), what a start does first (`startSteps`), and how a start or stop settles (`startSettled`, `afterStartSent`) |
| `bag.ts` | How much of a bag is left: grams used from recorded shots, and Crema's correction when `weightRemaining` was changed elsewhere (`gramsUsed`, `bagRemaining`) |
| `shelf.ts` | Which shelf rows are new and still waiting for their recipe, so the poll reads in full (`trackNewRows`, `pruneNewRows`, `waitingForRecipe`) |
| `record.ts` | The patch for a shared-record write, merged into a fresh read (`mergeRecord`, `recommendPatch`, `saveBeanPatch`) |
| `steps.ts` | Where a running shot is in its profile, from the loaded steps and the live points with their `profileFrame`: each step's state, time and limit, the exit the current step is closest to, the fraction of the target yield, and a time to go once weight flow is steady (`stepProgress`, `stepTimes`, `steadyWeightFlow`). Used by pour mode with a captured shot profile; missing frames remain unknown |
| `stop.ts` | Why a finished shot stopped: Decaid's recorded `stopReason` when the shot has one, otherwise inferred from the final weight, a Stop sent from Crema and whether the last step ran out, with "unknown" preferred to a guess (`stopReason`). Not yet called by the app |
| `skin-update.ts` | Semantic version comparison (`parseSemver`, `compareVersions`, `isNewerVersion`), sleep-to-wake update check gating (`shouldCheckUpdateOnWake`), and outcome classification (`classifySkinUpdate`) |
| `decaid-settings.ts` | Bounds-checked validation (`validateDecaidSetting`), minute-of-day formatting (`minutesToTime`, `timeToMinutes`), and battery readout formatting (`formatChargingState`) for Decaid's `/api/v1/settings` scale and tablet power controls |
| `stop-tuning.ts` | Per-profile Stop-At-Weight look-ahead (`weightFlowMultiplier`) measurement from weight-stopped shots (`measureStopShot`), flow-aware Theil–Sen / median-ratio fitting (`fitStopModel`), per-profile suggestions with insufficient-data handling (`suggestProfileStopTuning`, `summarizeStopTuning`), bounds validation (`0.00–3.00 s`), shot-running guards, write deduplication, and explicit apply / opt-in auto-apply / undo controllers |
| `scale.ts` | Scale telemetry (`scaleSnapshotUpdate`, capturing `weightFlow`/`flow` and clearing stale readings on disconnect), device status (`parseDevicesScale`, `scalePhase`), exponential-backoff background reconnect (`scaleBackoffDelay`, `scaleReconnectDecision`, paused while sleeping or pouring and capped), and honest labels/warnings (`scaleView`, `scalePourNote`), including mid-shot dropout |
| `scrub.ts` | Touch/pointer scrubbing on completed shot charts: maps pointer X to elapsed time and linearly interpolates pressure, flow, weight, water/puck temperatures and targets (`chartTimeFromX`, `scrubSample`) |
| `brew-again.ts` | Plans restoring a historical shot's installed profile, shelf bag, recipe numbers, and grind snapped to the active grinder's step into the next-shot draft (`planBrewAgain`, `snapGrind`) |
| `dose.ts` | Inline single-dosing bean indicator: compares connected-scale weight against the next-shot target dose when idle (`0.3 g` to `1.5×` dose) and reports add, remove, or ready (`doseProgress`) |

The rest-window table is in `server/recommend/rules.ts` (`restOf`) and reaches the
shelf through the same bundle.

## The web app's API contract

`skin/app.js` talks to one object, `S.api`, with two implementations:
- `makeLiveApi(conn)` in `app.js`, backed by Decaid, the engine and the optional Crema server.
- `makeDemoApi()` in `demo.js`, backed by an in-browser simulated machine and `demo-data.js`.

Both must provide:

| Member | Purpose |
|---|---|
| `demo`, `info.{providers, voice, decaidUrl, server, serverError}`, `refreshConfig()` | Mode, display info and live `/api/config` refresh |
| `ai.{available, enabled, on, healthy, voice}` | A server is connected; the switch is on; both; the last call succeeded; the server can transcribe voice notes |
| `settings.get()`, `settings.set(patch)` | App settings. A patch can be an object or a function of the fresh record |
| `shelf()` | Coffees on the shelf: `{id, batch, info, recipe, recipeSource, photo, productImage, art, weight, remaining, frozen, bestShotId, shots}` |
| `identify(input, onStep)` | Photos, a typed or spoken description, or a link → `{info, image}` with the coffee facts and product photo result. Throws when AI is off |
| `transcribe(wav)` | A voice note (16 kHz mono WAV) → text, through the server's Gemini. The demo throws: it uses the browser's speech recognition |
| `saveBean(info, photo, art, image?)` | Saves the chosen artwork and retains both photos when available. Returns `{id}` |
| `refetchBeanImage(id)` | Looks up the saved product page, selects the new cached image on success, and keeps the owner's bag photo. Returns `found`, `missing`, `refused` (the shop answered 403 or 429), or `failed` |
| `setBeanState(id, {frozen?, finished?})`, `pinBest(id, shotId)` | Bag state and reference shot (`shotId` null removes it) |
| `recommend(beanId, {rulesOnly})` | `{recipe, candidates, source}`. `source` is the AI provider, `"rules"`, or `"rules (AI unavailable)"` |
| `rank(beanId)`, `catalog()` | Candidate ranking, profile catalog |
| `apply(beanId, recipe, grinderSetting, batchId)` | Load the recipe onto the machine; null bean id means No bag |
| `lastShotWith(title, profileShape?)` | The newest shot with the matching title and recorded profile shape, in full, or null. Its `points` carry the step number (`frame`, Decaid's `profileFrame`), which times the profile's graph |
| `shots(limit)`, `annotate(id, a)` | History (with `points` for charts), ratings and notes. Ratings are Decaid's `enjoyment`, 0–10, used as is (the UI shows half stars) |
| `review(shotId, feedback?)` | Recorded curves, profile and optional taste → saved version 4 review. Local checks work without AI. Requests never apply settings. Stored in `annotations.extras.crema.review` alongside any unrelated extras |
| `feedback(shotId, beanId, fb)` | `{advice, source}`, `source` provider id or `"rules"` |
| `prefs`, `favourites`, `presets`, `maintenance`, `stopTuning` | `get`/`set` (and `maintenance.done(kind)`); `set` returns the stored value |
| `machine.*` | `setState`, `tare`, `reconnectScale`, `recipe`, `workflowSettings`, `flushX5`, `settings`, `decaidSettings`, `waterThreshold`, `presence`, `schedules`, `display`, `plugins`, `info`, `heartbeat`. `reconnectScale()` asks Decaid to scan and connect the preferred scale early (`connectPreferredScaleEarly: true`) over `ws/v1/devices` with a REST fallback. `recipe()` is what the machine holds now, as `{profileTitle, doseG, yieldG, tempC, grind, batchId}` (the demo returns null until something is loaded); `workflowSettings` reads and writes only the workflow's `steamSettings`, `hotWaterData` and `rinseData` (never the profile); `flushX5.{get, loaded, load, running, restore, clear}` swaps Decaid's cleaning profile in for the ×5 flush and the recipe back; `settings` is left with fan and USB; `decaidSettings` reads and writes Decaid's `/api/v1/settings` scale and tablet power policies and `weightFlowMultiplier` (bounds-checked 0–3) |
| `subscribe({snapshot, shotState, scale, water, ready, devices, lost})` | Live streams; returns `{close, reopenMachine}`. `lost("machine" \| "shotState" \| "scale" \| "devices")` reports a closed stream (it reconnects with backoff). `shotState` is Decaid's own account of a shot (idle, preheating, pouring, stopping, finished). `devices` is Decaid's device list (`ws/v1/devices`, first answered by `GET /api/v1/devices`): the machine's link state and connection errors. The demo sends one "connected" frame |
| `host.{canExit, exitToDashboard(), canCheckUpdate, skinInfo(), updateSkins()}` | Leave the skin for Decaid's dashboard (`canExit` is true only when Decaid's WebView provides `window.decentApp.exitToDashboard`) and check/read installed Crema skin releases through Decaid (`canCheckUpdate` is false when served by the optional Crema server rather than directly by Decaid). Demo simulates both |

Snapshots carry `state.state` and `state.substate`, pressure, flow, targets, temperatures and steam temperature. Shot end is detected by `finished` (from the demo) or by espresso → another state (live).

**Time limits:** every request has one: 15 s for Decaid, and for the Crema server identify 330 s, recommend and dial-in 120 s, transcribe 60 s. Boot subscribes to the machine streams before loading anything else, so readings and Stop never wait on the shelf or a recipe.

**AI fallback:** every call to the Crema server goes through `cremaCall`. A network error or 5xx marks the server unhealthy and fires a `crema:ai` event; the status bar then shows "AI offline" and the rules answer. The next successful call clears it.

## Decaid endpoints used

| Area | Endpoints |
|---|---|
| Machine | `GET /api/v1/machine/state`, `PUT /api/v1/machine/state/{idle\|sleeping\|espresso\|steam\|hotWater\|flush}`, `GET /api/v1/machine/info`, `POST /api/v1/machine/heartbeat` |
| Settings | `GET/PUT /api/v1/workflow` with only `steamSettings`, `hotWaterData` or `rinseData` (steam, hot water and flush: temperatures, durations, volume, flows; Decaid passes them to the machine), `GET/POST /api/v1/machine/settings` (fan, USB), `GET/POST /api/v1/settings` (`weightFlowMultiplier`, scale stop/block/power policies, smart charging, night schedule, wake lock, low-battery dimming), `POST /api/v1/machine/waterLevels` |
| WebUI skins | `POST /api/v1/webui/skins/update` (check and install skin releases), `GET /api/v1/webui/skins/crema` (read installed version) |
| Scale | `PUT /api/v1/scale/tare`, `ws/v1/devices` `{command: "scan", connect: true, connectPreferredScaleEarly: true}` (fallback `GET /api/v1/devices/scan?connect=true&connectPreferredScaleEarly=true`) |
| Library | `/api/v1/beans`, `/api/v1/beans/{id}/batches`, `/api/v1/bean-batches/{id}`, `/api/v1/profiles`, `/api/v1/workflow` (profile + dose, yield, grinder setting, bean batch) |
| Shots | `GET /api/v1/shots?beanBatchId=`, `GET/PUT /api/v1/shots/{id}` (annotations) |
| Key-value store | `GET /api/v1/store/crema` (keys), `GET/POST/DELETE /api/v1/store/crema/{key}` |
| Presence and display | `/api/v1/presence/settings`, `/api/v1/presence/schedules[/{id}]`, `/api/v1/display`, `PUT /api/v1/display/brightness` |
| Plugins | `GET /api/v1/plugins` (Visualizer upload, Time To Ready, Decent Profile Generator) |
| WebSockets | `ws/v1/machine/snapshot`, `ws/v1/machine/shotState`, `ws/v1/scale/snapshot`, `ws/v1/machine/waterLevels`, `ws/v1/devices`, `ws/v1/plugins/time-to-ready.reaplugin/timeToReady` |
| Devices | `GET /api/v1/devices` (first answer before the devices socket speaks) |

`dev/mock-decaid.ts` implements all of these, and `demo.js` implements the same behaviour in the browser.

## Crema server

- **Routes** (`server/app.ts`) are listed in [server.md](server.md#server-api). Every body is validated with Zod; a validation error is a 400. `/api/*` answers cross-origin calls only from the server's own origin, `http://` pages on port 3000 (Decaid serving the skin on the tablet), `localhost`, and anything in `CORS_ORIGINS`; other browser origins get 403. `/api/voice/*` and `/decaid/*` refuse other origins and cross-site browser requests, whatever `CORS_ORIGINS` says. All of `/api/*` and `/decaid/*` refuse Host names that aren't IP addresses, local names or listed in `CREMA_HOSTS` (`server/browser-access.ts`), which blocks DNS rebinding. `/api/identify` accepts at most four photos of 20 MB each (413 or 400 beyond that), and `/api/transcribe` has a body limit. Results say which provider answered. Unexpected errors return a generic 500 and the detail goes to the server log.
- **[Ask Crema](voice-setup.md)** uses the same recorder and conversation code on `/voice` and in the phone home’s same-origin `/voice/home` frame. The dedicated page still forbids framing. A tab change explicitly suspends capture and playback because hiding a frame does not change document visibility. Its routes check browser fetch site and origin, optionally require pairing, read Decaid directly, call only the Gemini API and can write only a shot’s tasting text and tags. The tab holds follow-up context. The server keeps per-process rate counters and serializes edits. Upstream errors return a generic 502 without logging private notes. Voice-only mode omits the rest of the server, including the proxy.
- **Gemini Live** is optional on the split listener. An exact HTTPS origin and Host gate both ticket issuance and the WebSocket upgrade. Only the ticket POST passes through Hono and optional pairing. The raw socket consumes its single-use ticket before opening Gemini. `server/voice/live-relay.ts` owns per-process limits, fresh AI checks and teardown. `gemini-live.ts` implements the provider wire format and pricing. `live-context.ts` can only project a bounded snapshot. One lookup runs per turn; extra or over-limit calls get an error result. Captions are forwarded in arrival order. Input that arrives while a completed turn still awaits its usage report is marked late, and the phone adds it to the existing draft. Excess or backed-up microphone frames are dropped; sustained overflow or a missed heartbeat ends the call. The phone appends them to an in-memory log for the call, and only an interruption or Stop reply cancels audio. The browser sends mono 16 kHz PCM, receives 24 kHz PCM plus captions and clears queued sound on interruption. The live socket has no write operations. The existing editor and HTTP note route remain the only save path.
- **Product photos** (`server/images.ts`) are read from the roaster page's Open Graph, JSON-LD or Twitter metadata. If the page's first picture can't be downloaded, up to two more it lists are tried, and the server log names the host and the reason (HTTP status or error code), never the full address. Identify caches the photo before offering it in review. Shelf → More → Refetch image runs the same lookup with the saved product page and reports whether the image was found, absent, refused by the shop or unavailable. Fetches go through `server/safe-fetch.ts`, which allows only public addresses, checks DNS and every redirect, and shares one 12 s deadline across all hops and a single second try. That try sends Crema's own name instead of a browser's, after a dropped connection, or after a 429 when the page or photo itself is wanted. The streaming limit is 8 MB.
- **LLM chain** (`server/llm/`): each provider implements `structured(req)` and returns Zod-validated output. The chain falls through to the next provider on failure. The CLI providers run the official `claude` and `codex` CLIs headless, so calls bill to whichever account is logged in on the host. That suits a personal installation; shared deployments should use API keys.

## Recommendation pipeline

```
BeanInfo ──► rules baseline (roast, rest, grind hint)                         ┐
        └──► rankProfiles(catalog, bean, preferences, installed titles)       │ in the browser
                 score: roast fit, milk/straight, tasting-note traits, process, │ (skin/engine.js)
                        blend, altitude, scale/burrs/experience, popularity     │
                 per candidate: recipe from the profile's own recipe ± roast    │
                        temperature offset, or the roaster's published recipe   ┘
        └──► with AI on: the server's LLM picks one of the top 6 installed candidates,
             with reasons, dial-in and alternatives. Otherwise, or if it fails, the top-ranked one.
```

Dial-in advice (`rulesDialIn`, and the AI prompt) reads each shot through
`server/profiles/dial.ts`. `toPastShot` adds `endFlowMlS` (mean machine flow over the
last 3 s of the pour), `peakPressureBar` and, for profiles steered by drips, `dripsG`
when the shot's samples have them. Older servers ignore these fields.

When Crema loads a recipe whose yield differs from the profile's own target weight,
`volumeStop` moves the profile's stop by volume by the same amount and sends it as
`context.targetWaterVolume`. Decaid uses that stop only without a working scale. The
profile itself isn't changed, so its saved identity (`profileShape`) stays the same.

`docs/investigation.md` has the reasoning, plus real results for nine ONA and Haven coffees.

## Shot review

`server/profiles/analysis.ts` computes conservative observations from recorded
samples. The browser and server share the review rules. One Review action
validates a bounded `ReviewInput` at `POST /api/review` and returns
`{coach, review, curve, taste, source, sourceDetails, evidence}`. The mechanical stage produces
a headline, verdicts for planned phases and temperature, notable points,
hedged hypotheses and a relevant history comparison. An optional provider call
can rewrite the headline, coach sentences and comparison wording for a repeat.
The prompt asks for plain,
evidence-based wording and uses the computed drafts as its source. The server
applies the wording by slot and keeps each slot's computed verdict and
evidence IDs. A response that fails to parse uses the rules wording.
The card groups phases into brewing stages and shows one short verdict
sentence for each. Numbers in the wording highlight large misses or notable
events. Each stage names the saved phase IDs it covers. The saved phase rows
carry their measured and expected values alongside the prose. The expected
endpoint comes from the configured step. If a weight stop prevents the
planned finish, the Finish stage shows the stop reason and stays ungraded.
Ratings, notes, earlier review text and bean tasting descriptors stay outside
this stage. The skin builds the same review locally when the connected server
does not advertise the current format.

Selected tasting notes are saved as `annotations.extras.crema.tasteTags`.
Extra text is saved as Decaid's `annotations.espressoNotes`. The skin joins the
selected tags and text into the review request's existing `notes` field.

Taste alignment runs after the mechanical sections are fixed. The recorded
taste and body scales can support or conflict with a hypothesis. A conflict
leads to a repeat. When there is a saved note and no taste or body rating, an
optional second call can interpret a verbatim sensory quote and suggest one
bounded trial. The final section describes one adjustment, a puck-prep check
or a repeat, and what to compare on that shot. Code decides the structured
adjustment. Adjustments are advisory.

Phase evidence groups contiguous frame and machine substate readings on the shot
clock and excludes preparation. It compares the active pump channel with its
logged command, including ramps. Each time window reports covered seconds.
Cup-rate windows require adjacent usable weights. Scale gaps and weight jumps
are shown as recording limits and can give the repeat a scale check.
Temperature offsets use the sensor selected by the recorded step. A shortfall
at a pressure limit supports a tentative restricted-flow hypothesis. When
pressure and flow fall together into a steady inlet plateau under an unchanged
pressure command, the review keeps the pressure miss and notes a possible
machine flow limit.

The shared review evidence records units, phase and event IDs, elapsed time,
coverage, and the source of measurements and guides. Both paths receive counted
inlet volume, its start frame, scale pairing time and age, and annotated yield
when Decaid recorded them. If the recording exceeds 1,800 points, the skin runs
the shared analysis before thinning and sends a validated versioned snapshot
with the bounded points. Older skins can omit the snapshot and the server
computes evidence from their submitted recording. The prompt includes up to
twelve phase summaries. The plan overlay is generated independently.

History uses strictly earlier recordings of the captured bag with similar
profile shape, dose, yield, temperature and stop conditions. References carry
measured phase summaries. Pressure is compared at shared cup mass within a
matched phase using adjacent, fresh scale readings. Phase comparisons require
two usable references for the legacy aggregate, and medians and quartiles
require five. The coach section can use one comparable earlier shot when
timing, pressure at shared cup mass, onset or cup fill differs materially, or
when both shots depart from the expected time window in the same direction.
Grinder labels are recorded context and changes in the label cannot establish
the cause of a difference.

New saved reviews use version 4 at `annotations.extras.crema.review`. They carry
the coach sections and keep the flat review for earlier skins. `sourceDetails`
records the curve provider, model and reasoning effort. It records a separate
`notes` source when a provider's taste-note interpretation contributes to the
result. Rules reviews use the provider name `rules`. Model and effort are null
when unavailable or inapplicable. Older reviews render from their saved fields.
Reopening a shot reads its saved review. Review again explicitly replaces it.
The legacy `/api/dialin` now also returns source so provider failures cannot be
mislabelled as AI answers.

## Packaging

- `scripts/package-skin.mjs` → `dist/crema-skin.zip`, with `index.html` at the root (stamped with `<meta name="crema-version">` by `docker/stamp-version.mjs`) and a `manifest.json` (skin id `crema`, version from `package.json`).
- `.github/workflows/release.yml` builds that ZIP and attaches it to a GitHub release, started by a `v*` tag or by its **Run workflow** button on GitHub. `scripts/release-version.mjs` checks the version first.
- `Dockerfile` and `docker-compose.yml` run the server. `.github/workflows/release.yml` publishes the image, for Intel/AMD and ARM, with each release. Its build stamps the same version tag into the phone page, which shows it under **Settings → Decaid**. It holds only code: settings come from the environment, and `docker/install-clis.mjs` fetches the AI CLIs into `/data` when the container starts. See `docs/install.md`.

## Demo and publishing pipeline

```
scripts/seed-samples.ts  (real AI identify) ──► samples/beans.json
scripts/seed-recipes.ts  (real AI recommend) ──► samples/recipes.json
scripts/build-demo-data.ts ──► skin/demo-data.js   (adds bag facts, packshot colours, rankings)
scripts/build-demo.mjs ──► demo/crema-demo.html    (single-file demo, embeddable as one page)
scripts/screenshots.cjs ──► docs/screenshots/*     (and boxes.json for walkthrough highlights)
scripts/build-site.mjs ──► _site/  ──(pages.yml on push)──► https://<owner>.github.io/<repo>/
scripts/record-walkthrough.cjs ──► docs/media/walkthrough.webp (docs/tour.md) and .mp4
```

`demo/walkthrough.html` embeds the highlight boxes from `docs/screenshots/boxes.json` as a `BOXES` constant. If the screenshots change layout, update that constant.
