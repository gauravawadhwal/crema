# Ask Crema on iPhone

Open **/** on the private HTTPS server in Safari for voice, bag photos, history and machine controls together. The **Ask** tab starts in **Question** mode with the latest espresso. Choose **Tasting note** to dictate a note and review it before saving. Leaving Ask stops recording and playback. The dedicated `/voice` page still opens directly to Latest when available. Voice cannot operate the machine.

**Upgrade notice.** With both `CREMA_VOICE_PORT` and a valid `CREMA_VOICE_ORIGIN` set, the formerly voice-only address now serves the full app. It reaches the whole app, including the machine controls (Espresso and Stop), coffee records and the configured AI providers. The tailnet is the access boundary. Voice pairing covers only the voice API, not the rest of the app. The server checks browser headers, but other clients can forge them, and per-route identity checks aren't implemented. To narrow access, add a Tailscale access rule that limits this address and port to your own devices, and check your policy for broader grants. Do this **before upgrading**. To keep the second port voice-only, unset the origin and Live settings.

## Before you start

- The server needs the existing `GEMINI_API_KEY` and a reachable `DECAID_URL`. Keep the Gemini key on the server.
- **Pairing is off by default, even if a previous installation has `CREMA_VOICE_TOKEN` set.** Anyone who can reach the listener can read recent shots, make billable Gemini calls and save notes. Keep it on a trusted private network or restrict the voice listener to trusted devices with Tailscale. To keep requiring a token after upgrading, set `CREMA_VOICE_PAIRING=on` before restarting.
- **The key’s billing tier is unverified. Google may review free-tier audio**, other inputs and outputs. Check the key’s project and billing status in Google AI Studio before use. Avoid sensitive information. See [Gemini API terms](https://ai.google.dev/gemini-api/terms) and [pricing](https://ai.google.dev/gemini-api/docs/pricing).
- For push-to-talk and typing, the server pins [Gemini 3.1 Flash-Lite](https://ai.google.dev/gemini-api/docs/models/gemini-3.1-flash-lite) (`gemini-3.1-flash-lite`) for both speech recognition and answers. Each typed question uses one API call. A recording adds one transcription call. There is no CLI fallback or web search. Turning AI off in Crema Settings blocks these calls.
- Gemini receives short clips with spelling hints, or typed text, and answers from up to 12 recent shots with sampled readings, saved review highlights, tasting notes, open coffee records, active grinder and up to four past turns. By default the browser reads replies aloud using its selected voice. The browser decides whether that voice runs on the device. The Crema server doesn’t save audio or conversations. Confirmed notes live in Decaid.
- A LAN HTTP page supports typing. **HTTP exposes data and any pairing token in transit**. Use only on a trusted private network. For [microphone access](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia), use HTTPS on the phone. Localhost is the development exception on the same device.

## Configure the server

1. Use a build containing both the new server and matching skin. Update any read-only skin mount too, including `voice-audio.js`. A skin-only update won’t install the server routes.
2. For LAN typing, leave `CREMA_VOICE_PORT` and `CREMA_VOICE_ONLY` unset. From the project directory run `docker compose up -d --build crema`. Open `http://<nas>:8787/voice`. For private HTTPS, use the steps below instead.
3. The page opens directly to the latest shot or the question box. The voice API rejects requests when `Sec-Fetch-Site` is present and differs from `same-origin` or `none`, or when `Origin` is present and its host and port differ from the request’s Host. These checks apply even when the main server allows other origins. It also refuses unfamiliar server names, so another website can’t point its own name at your server. [`CREMA_HOSTS`](install.md) lists which names work as they are and how to add others. Clients that aren’t browsers can omit both headers, so network access still matters.

## Optional pairing

For an extra check on `/api/voice/*`, set `CREMA_VOICE_PAIRING=on` and `CREMA_VOICE_TOKEN` in the server’s private environment file and recreate the service. Generate a separate secret privately with `openssl rand -hex 32`. Keep it out of URLs, logs, screenshots and version control. Pairing mode disables the voice API if the trimmed token is missing or shorter than 24 characters.

Enter the **voice token** and tap **Pair for this tab**. The page sends a bearer token and keeps it in tab session storage. **Unpair** clears it from that tab. To revoke all pairings, rotate the token and recreate the service. Pairing covers only the voice API. The normal Crema server also has other AI routes and a machine-control proxy.

## Optional Gemini speech

Leave `CREMA_VOICE_TTS` unset for browser speech. Before enabling cloud speech, check Google’s developer terms, billing, quotas and project data sharing. For an eligible installation, set `CREMA_VOICE_TTS=gemini` in the server’s private environment and recreate the service. Reload the phone page. Remove that setting and recreate to switch back. Pairing, ports, transcription and answers use the same setup.

- [Gemini 3.8 Flash TTS](https://aistudio.google.com/docs/speech-generation#single-speaker) (`gemini-3.8-flash-tts`) generates a WAV that Safari plays as media. The default voice is Sulafat. Set `CREMA_TTS_VOICE` to another [prebuilt voice](https://aistudio.google.com/docs/speech-generation#voices) such as `Achird` to change it. The delivery style is set once in `server/voice/speech.ts`.
- Each new reading sends the answer text to Google in an extra, potentially billable call. **Hear with Gemini** sends only the saved headline or measured sentence and “How did it taste?” The speech call expands units and decimals, omits conversation history and uses [`store: false`](https://aistudio.google.com/docs/interactions-overview#data-storage-retention). Check Google’s data policies separately. AI off blocks new Gemini calls.
- `POST /api/voice/speech` accepts only signed answers and Latest prompts of 1–600 characters without inline voice tags. Signatures expire after 30 minutes or on server restart. Hear with Gemini re-reads the latest shot and takes a fresh approval when you tap, and an expired answer asks you to ask again instead of switching to the browser voice. The tab keeps only the current clip in memory for replay. Text, citations and the tasting editor work while audio loads. If synthesis or decoding fails before playback, Crema tries the browser voice once.

## Optional private HTTPS with Tailscale Serve

One Crema container runs one server process. Setting `CREMA_VOICE_PORT` **moves** the page, its scripts and the voice API off the main port. The second listener serves only Ask Crema until you set an exact private HTTPS origin. With the origin configured, the LAN phone page offers a link to that secure home. Both listeners use `HOST`. Choose a decimal port from 1 to 65535 different from `PORT` (default 8787). Legacy `CREMA_VOICE_ONLY=1` still serves only voice on `PORT`. Combining it with `CREMA_VOICE_PORT` stops startup.

These steps start with the voice-only listener on a NAS running Docker and Tailscale on the same host. Leave `CREMA_VOICE_ORIGIN` unset for steps 1–6. If Serve is already running with an origin configured, go straight to the full app checks below. Direct requests with a loopback Host will return 403 in that configuration.

1. Check `docker version` on the NAS. **Before Docker Engine 28, even ports published to loopback can be reachable by peers on the same network segment.** Upgrade, verify a vendor backport or block external ingress to the voice port with Docker-aware firewall rules before publishing. A failed request to the LAN address alone cannot rule out this older issue. See [Docker port publishing](https://docs.docker.com/engine/network/port-publishing/).
2. Keep the existing Crema service, mounts and LAN binding. In its private environment file add `CREMA_VOICE_PORT=8788` and leave `HOST=0.0.0.0` inside the container. Rotate the pairing token if it was used over HTTP. Add **only the second mapping** to the existing service’s `ports` list in `docker-compose.yml`. The example shows the repository defaults with the extra line.

   ```yaml
   ports:
     - "8787:8787"
     - "127.0.0.1:8788:8788"
   ```

3. Recreate the same service. Check the binding and routes from the NAS, substituting the actual LAN hostname for `<nas>`.

   ```sh
   docker compose up -d --build crema
   docker compose port crema 8788
   for route in /voice /voice/phone.js /voice/audio.js /api/voice/latest / /api/config /decaid/api/v1/shots; do
     curl -sS -o /dev/null -w "%{http_code} $route\\n" "http://127.0.0.1:8788$route"
   done
   for route in /api/config /voice /api/voice/latest; do
     curl -sS -o /dev/null -w "%{http_code} $route\\n" "http://<nas>:8787$route"
   done
   ```

   Expect `127.0.0.1:8788`, then **200, 200, 200, 200, 404, 404, 404** on loopback and **200, 404, 404** on the LAN port. With pairing enabled, the fourth loopback response (`/api/voice/latest`) should be **401** instead. From another device on the same LAN, `curl --connect-timeout 5 "http://<nas>:8788/voice"` must fail to connect. Stop if any check differs.
4. Use a current Tailscale client on the NAS ([Serve syntax changed in 1.52](https://tailscale.com/docs/reference/tailscale-cli/serve)). Sign the NAS and iPhone into the same tailnet. Restrict TCP 8443 on the NAS to intended devices or users, checking existing broad grants too. Enable MagicDNS and [HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) under **DNS**. The NAS DNS name will appear in public certificate transparency logs.
5. Check `tailscale serve status` and that 8443 is free. Leave 443 alone. Forward only the loopback voice port. Never forward 8787 or enable Funnel.

   ```sh
   tailscale serve --bg --https=8443 http://127.0.0.1:8788
   tailscale serve status
   ```

6. Follow any authorization link. On an allowed device, repeat the loopback route checks using the HTTPS origin printed by Serve, including `:8443`. Expect the same responses and a trusted certificate. Check that a denied peer cannot connect. On the iPhone, connect Tailscale, open `https://<nas>.<tailnet>.ts.net:8443/voice` in Safari. Pair only if enabled. Tap **Ask Crema** then **Push to talk**. Allow microphone access. If denied, check Safari’s page menu → Website Settings → Microphone and reload.
7. To undo, turn off this mapping first. Remove the extra port mapping and `CREMA_VOICE_PORT`, then recreate the service to restore LAN typing.

   ```sh
   tailscale serve --bg --https=8443 http://127.0.0.1:8788 off
   tailscale serve status
   # After removing the mapping and environment variable
   docker compose up -d crema
   ```

### Full app at the private address

1. Check the tailnet grants and verify that an unintended device cannot reach the listener. Keep the existing loopback mapping. Set `CREMA_VOICE_ORIGIN=https://<nas>.<tailnet>.ts.net:8443` to the exact HTTPS origin printed by Serve, including the port and without a trailing slash. Recreate the service with matching server and skin files. This works with Live off.
2. Open that address at `/` on an allowed phone. Check the machine state, scale and water, the latest shot, Shelf and **Add coffee**. The original `/voice` bookmark also works. On the LAN, open `http://<nas>:8787/` and check that the voice link leads to the private HTTPS address. The LAN port still excludes the voice page and API.
3. Through Serve, expect 200 for the home page, `/api/config`, `/decaid/api/v1/shots` and `/voice`. The voice API still requires pairing if configured. Browser connections to the five read-only streams under `/decaid/ws/v1/` must use WSS on that same host and port. Machine commands still use the guarded REST proxy. These checks require no machine operation.
4. To return to the voice-only listener, unset both `CREMA_VOICE_ORIGIN` and `CREMA_VOICE_LIVE`, recreate the service and repeat the voice-only checks. Disabling Live alone keeps the full app available.

## Optional Gemini Live

Push to talk and typing remain the default. Live works only on the separate `CREMA_VOICE_PORT` listener behind private HTTPS. It uses the same `GEMINI_API_KEY` and Decaid address. No tablet, proxy, pairing or speech setting changes are needed.

1. Finish the full app checks above. Limit reachability to trusted devices. Check the billed project’s access to [Gemini 4 Live](https://aistudio.google.com/docs/models/gemini-4-live), quotas, sharing and [terms](https://aistudio.google.com/docs/terms). The Developer API terms limit use to adult professional or business development and exclude consumer use. Paid content can still be retained for [abuse monitoring](https://aistudio.google.com/docs/usage-policies).
2. Set `CREMA_VOICE_LIVE=gemini` and `CREMA_VOICE_ORIGIN=https://<nas>.<tailnet>.ts.net:8443` in the server’s private environment. Substitute the exact Serve origin, including any non-default port, without a slash, path or query. Keep the key server-side. Recreate the service and reload Safari. Remove the Live setting and recreate to disable it.
3. Turn AI on in Crema Settings. Start live appears only on the configured origin when Crema can read an explicit AI-on setting, has capacity and the phone supports secure microphone capture and AudioWorklet. Provider access and microphone permission are tested when you start. A proxy must pass the external Host, Origin and WebSocket upgrade. A wrong origin, unavailable service or exhausted quota leaves push-to-talk as a separate option.

**While live**, the phone streams microphone audio through Crema to Google, including nearby voices, pauses and sounds captured while Crema is speaking. Use it only with permission from people nearby. End stops further streaming. It cannot recall audio already sent. The NAS supplies the latest shot shown at entry and the active grinder. A read-only tool can share summaries of up to 12 recent espressos and 30 open coffees, selected measurements, saved review headlines and tasting tags. It excludes stored free-text tasting notes. With no recorded shot, general questions still work. No audio or conversation is written to disk by Crema.

- Tap **Start live**, allow the mic and wait for **Listening**. Ask a question, pause for the spoken answer and speak over it to interrupt. Captions can lag or mishear words. They stay on screen for the call, and a late fragment can appear after its turn or join the previous reply. A brief network stall drops some microphone audio without ending the call, so repeat anything Crema missed. A sustained backlog or lost connection ends it. Check the records under the reply. **Stop reply** silences the current answer locally. **Pause mic** ends capture and closes the connection. Tap **Resume** for a fresh conversation after grinding.
- **Mute** suppresses playback only. Quiet hours still apply. For a complete answer, **End and play answer** stops capture and replays the buffered clip as media. After a call closes, **Play answer** replays the last complete reply until you start again, lock the phone or leave the page. It never plays by itself. **End** keeps the panel open for this when there is a complete reply, so tap **Back to push to talk** to leave. Check Silent Mode, media volume and output route if necessary. Live generates audio even with sound muted.
- Tap **Use as tasting** under a completed turn. This ends the call and opens the editor with the latest completed turn that had a caption, including a question you interrupted on the way to it, and any words heard since. A turn without a spoken reply adds to that draft instead of replacing it. A late fragment can still land with your next question, so check the words. Edit it before saving. If a completed turn has no caption, **Type a tasting note** opens a blank editor instead. Check the words, target shot and tags. Existing tags stay selected. Choose additions by hand. Only **Save** submits. A conflict leaves the draft open for review. Live cannot change equipment or save by voice.
- **End**, locking the phone, leaving the page or losing the connection stops the call. Reconnect starts fresh. No automatic replay or submission to push-to-talk occurs. If a call fails, tap **Back to push to talk** and ask again or type. A new shot requires ending Live and refreshing Latest.

**Limits and cost.** One conversation at a time, three ticket attempts per rolling minute and up to five turns or two minutes per call. Silence warns after 20 seconds and ends the session at 30. Audio output is limited to 15 seconds per reply. The process reserves US$0.08 per call against a rolling US$0.80 daily budget. When a call closes for any reason, it charges reported tokens plus US$0.001 per second of microphone audio streamed since the last usage report, and releases the rest. That estimate never raises a charge above the reservation; reported usage is always charged in full. Each question allows one record lookup. Named shots and shot details are limited to three, while a recent-history lookup can share summaries of up to 12. These are local stops. Metering can arrive late, and counters reset on restart. Keep provider billing alerts enabled.

[Gemini 4 Live pricing](https://aistudio.google.com/docs/models/gemini-4-live#pricing) per million tokens is US$3 in and $12 out for audio, $0.75 in and $4.50 out for text. [Retained context is billed again](https://aistudio.google.com/docs/live-api/best-practices#pricing-billing), including earlier audio. Transcription adds text output. For example, 6,000 billed audio input tokens, 750 audio output, 6,000 text input and 500 text output across three turns cost about US$0.034. The actual total depends on silence, history, lookups and interruptions.

## At the bar

- **Ask Crema** opens the conversation. Tap once to record and pause to send, or tap **Finish**. **Cancel** discards the clip. The recorder stops after 30 seconds and discards silence. Keep the tab in front. Use **Play answer** if Safari blocks automatic playback.
- **Latest** shows the most recent shot, refreshed every 15 seconds while idle. **Tap to hear** (or **Hear with Gemini**) reads the saved headline or a short summary and asks how it tasted. Opening the page or finishing a shot never triggers speech. **Answer by voice** or type, check the shot and edit the text and tags, then tap **Save**. A conflicting edit requires refreshing the shot. Decaid offers no atomic cross-device update, so avoid simultaneous edits.
- Suggestions are advice. Voice cannot set grind, load a profile, change ratings or operate the DE1. Review and rating controls stay in the regular skin.
- **Mute** persists on this device. Automatic speech pauses from 22:00 through 06:59 on the phone clock. You can still tap to play during quiet hours. If muted, tap **Unmute** first.
- If media playback is blocked or stalls, tap **Play answer** on the page or note sheet, or **Hear with Gemini** on Latest. **Stop audio** cancels pending speech too. For browser speech failures tap **Retry audio**. If playback looks active but you hear nothing, try turning off Silent Mode (check the Ring/Silent switch or Control Center), raising media volume and selecting iPhone as the output. Keep Safari in front. Crema can observe browser speech events but can’t tell whether the speaker made sound. HTTPS enables recording and won’t guarantee playback.
- Each process allows 10 turns, 10 note writes, 10 speech requests (one at a time) and 30 latest-shot reads per rolling minute across all tabs. Turns accept up to 1,100,000 bytes, including mono 16 kHz PCM WAV or a question of up to 1,200 characters. Writes accept up to 40,000 bytes with up to 4,000 characters per note. On a limit, wait a minute before retrying.

## Local checks

Run `npx tsx scripts/e2e-companion.ts /tmp/crema-phone` for the integrated phone home on loopback HTTPS with the Decaid simulator, two themes, generated microphone input and intercepted Gemini traffic. Run `npm test -- test/voice-live.test.ts test/streams.test.ts` for loopback relay, read-only tool and budget tests. The phone check below also exercises Live with intercepted HTTPS, a simulated socket and synthetic audio. For a single real check after deployment, open the private page in foreground iPhone Safari. Start live, compare two recorded shots, interrupt and ask about the dose. Verify the audible reply, captions, matching records and no stale audio. Speak a fictional tasting, open the editor and cancel. Confirm the mic is off, the note stayed unchanged and push-to-talk is still available. Check the billed usage for that session. This check needs no machine operation.

Run `npm test -- test/voice-assistant.test.ts test/voice-port.test.ts` and `npx tsx scripts/e2e-voice.ts /tmp/crema-voice`. Both use fictional shots and intercept the Gemini API. The phone check uses Chromium with synthetic microphone input and a synthetic WAV, simulated playback failures and mocked browser speech. It also runs in CI.

Before relying on Gemini speech, test a fictional example with a real key and foreground iPhone Safari over private HTTPS. Check typed and recorded questions, Finish and pause, Latest, replay, draft preservation, lock and return, and speaker and Bluetooth output. Test manual playback at normal media volume with Silent Mode both on and off. Check automatic starts separately. Listen for clipped or repeated words and accurate numbers such as 1.40 and 40 g. Measure time to text and first audible word. Chromium cannot verify iPhone audio routing, voice quality or real provider latency.
