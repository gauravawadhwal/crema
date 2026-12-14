# Ask Crema on iPhone

Open `/voice` on the **Crema server** in a regular Safari tab. The tablet skin and offline demo work independently. No Bluetooth button, background listening or machine controls are involved.

## Before pairing

- The server needs the existing `GEMINI_API_KEY`, a reachable `DECAID_URL` and a new, separate `CREMA_VOICE_TOKEN`. Keep the Gemini key on the server. The voice routes stay unavailable if any of these are missing or the trimmed token is shorter than 24 characters.
- **The key’s billing tier is unverified. Google may review free-tier audio**, other inputs and outputs. Check the key’s project and billing status in Google AI Studio before use. Avoid sensitive information. See [Gemini API terms](https://ai.google.dev/gemini-api/terms) and [pricing](https://ai.google.dev/gemini-api/docs/pricing).
- The server pins [Gemini 3.1 Flash-Lite](https://ai.google.dev/gemini-api/docs/models/gemini-3.1-flash-lite) (`gemini-3.1-flash-lite`) for both speech recognition and answers. Each typed question uses one API call. A recording adds one transcription call. There is no CLI fallback or web search. Turning AI off in Crema Settings blocks these calls.
- Gemini receives short clips with spelling hints, or typed text, and answers from up to 12 recent shots with sampled readings, saved review highlights, tasting notes, open coffee records, active grinder and up to four past turns. The browser reads replies aloud. The Crema server doesn’t save audio or conversations. Confirmed notes live in Decaid.
- A LAN HTTP page supports typing. **HTTP exposes the pairing token and data in transit**. Use only on a trusted private network. For [microphone access](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia), use HTTPS on the phone. Localhost is the development exception on the same device.

## Configure the server

1. Use a build containing both the new server and matching skin. Update any read-only skin mount too, including `voice-audio.js`. A skin-only update won’t install the server routes.
2. Generate a random pairing secret privately on the NAS with `openssl rand -hex 32`. Set `CREMA_VOICE_TOKEN` to the result in the server’s private environment file. Keep it out of URLs, logs, screenshots and version control. Leave the existing Gemini key and Decaid address in place.
3. For LAN typing, leave `CREMA_VOICE_PORT` and `CREMA_VOICE_ONLY` unset. From the project directory run `docker compose up -d --build crema`. Open `http://<nas>:8787/voice`. For private HTTPS, use the steps below instead.
4. Enter the **voice token** and tap **Pair for this tab**. The page sends it as a bearer token and keeps it in tab session storage. **Unpair** clears it from that tab. To revoke all pairings, rotate the token and recreate the service.

Pairing protects only `/api/voice/*`. The normal Crema server has other AI routes and a machine-control proxy. Keep it on a trusted network.

## Optional private HTTPS with Tailscale Serve

One Crema container runs one server process. Setting `CREMA_VOICE_PORT` **moves** the page, its scripts and the paired API off the main port. The second listener serves only Ask Crema. Both listeners use `HOST`. Choose a decimal port from 1 to 65535 different from `PORT` (default 8787). Legacy `CREMA_VOICE_ONLY=1` still serves only voice on `PORT`. Combining it with `CREMA_VOICE_PORT` stops startup.

These are manual owner steps for a NAS running Docker and Tailscale on the same host. Leave voice on the LAN port until ready to switch.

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

   Expect `127.0.0.1:8788`, then **200, 200, 200, 401, 404, 404, 404** on loopback and **200, 404, 404** on the LAN port. From another device on the same LAN, `curl --connect-timeout 5 "http://<nas>:8788/voice"` must fail to connect. Stop if any check differs.
4. Use a current Tailscale client on the NAS ([Serve syntax changed in 1.52](https://tailscale.com/docs/reference/tailscale-cli/serve)). Sign the NAS and iPhone into the same tailnet. Restrict TCP 8443 on the NAS to intended devices or users, checking existing broad grants too. Enable MagicDNS and [HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) under **DNS**. The NAS DNS name will appear in public certificate transparency logs.
5. Check `tailscale serve status` and that 8443 is free. Leave 443 alone. Forward only the loopback voice port. Never forward 8787 or enable Funnel.

   ```sh
   tailscale serve --bg --https=8443 http://127.0.0.1:8788
   tailscale serve status
   ```

6. Follow any authorization link. On an allowed device, repeat the loopback route checks using the HTTPS origin printed by Serve, including `:8443`. Expect the same responses and a trusted certificate. Check that a denied peer cannot connect. On the iPhone, connect Tailscale, open `https://<nas>.<tailnet>.ts.net:8443/voice` in Safari and pair again. Tap **Ask Crema** then **Push to talk**. Allow microphone access. If denied, check Safari’s page menu → Website Settings → Microphone and reload.
7. To undo, turn off this mapping first. Remove the extra port mapping and `CREMA_VOICE_PORT`, then recreate the service to restore LAN typing.

   ```sh
   tailscale serve --bg --https=8443 http://127.0.0.1:8788 off
   tailscale serve status
   # After removing the mapping and environment variable
   docker compose up -d crema
   ```

## At the bar

- **Ask Crema** opens the conversation. Tap once to record and pause to send, or tap **Finish**. **Cancel** discards the clip. The recorder stops after 30 seconds and discards silence. Keep the tab in front. Use **Play answer** if Safari blocks automatic playback.
- **Latest** shows the most recent shot, refreshed every 15 seconds while idle. **Tap to hear** reads the saved headline, if present, and asks how it tasted. Opening the page or finishing a shot never triggers speech. **Answer by voice** or type, check the shot and edit the text and tags, then tap **Save**. A conflicting edit requires refreshing the shot. Decaid offers no atomic cross-device update, so avoid simultaneous edits.
- Suggestions are advice. Voice cannot set grind, load a profile, change ratings or operate the DE1. Review and rating controls stay in the regular skin.
- **Mute** persists on this device. Automatic speech pauses from 22:00 through 06:59 on the phone clock. You can still tap to play during quiet hours. If muted, tap **Unmute** first.
- If speech fails or doesn’t start, tap **Retry audio**. If playback looks active but you hear nothing, try turning off Silent Mode (check the Ring/Silent switch or Control Center), raising media volume and selecting iPhone as the output. Keep Safari in front. Crema can observe browser speech events but can’t tell whether the speaker made sound. HTTPS enables recording and won’t guarantee playback.
- Each process allows 10 turns, 10 note writes and 30 latest-shot reads per rolling minute across all tabs. Turns accept up to 1,100,000 bytes, including mono 16 kHz PCM WAV or a question of up to 1,200 characters. Writes accept up to 40,000 bytes with up to 4,000 characters per note. On a limit, wait a minute before retrying.

## Local checks

Run `npm test -- test/voice-assistant.test.ts test/voice-port.test.ts` and `npx tsx scripts/e2e-voice.ts /tmp/crema-voice`. Both use fictional shots and intercept the Gemini API. The phone check uses Chromium with synthetic microphone input and simulated speech playback. It also runs in CI.
