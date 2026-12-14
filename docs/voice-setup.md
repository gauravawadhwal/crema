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
3. Restart the Crema service with that environment. For the repository’s Compose setup, from the project directory run `docker compose up -d --build crema`. This uses the existing LAN port. To run only on loopback for private HTTPS, skip the regular service change and use the isolated container below.
4. Visit `http://<nas>:8787/voice` for LAN typing or the HTTPS address below. Enter the **voice token** and tap **Pair for this tab**. The page sends it as a bearer token and keeps it in tab session storage. **Unpair** clears it from that tab. To revoke all pairings, change the token and recreate each voice-serving process.

Pairing protects `/api/voice/*` only. The normal Crema server also has other AI routes and a machine-control proxy. Keep that server on a trusted network.

## Optional private HTTPS with Tailscale Serve

Push-to-talk on the phone needs HTTPS. The voice-only mode below (`CREMA_VOICE_ONLY=1`) exists so that only the voice routes are exposed over HTTPS, never the machine-control proxy.

These are manual owner steps. Installing Crema does not change network access. Use the NAS host’s Tailscale client. The commands assume Docker on the same host, the repository’s `crema` image and a free loopback port 8788.

1. Sign the NAS and iPhone into the same private tailnet. Restrict tailnet access to the NAS on TCP 443 to the intended devices or users. Check existing broad grants too. In the admin console under **DNS**, enable MagicDNS and HTTPS certificates. The machine’s DNS name will appear in public certificate transparency logs. See [Tailscale HTTPS](https://tailscale.com/kb/1153/enabling-https).
2. From the repository directory, build the image if needed with `docker compose build crema`. Create a private, mode-600 file called `.env.voice` containing only the three variables above, one `NAME=value` per line. Use the tablet’s address as reachable from the container. Keep this file outside version control. Start a **voice-only** instance bound to host loopback. Do not point Serve at the regular Crema port.

   ```sh
   docker run -d --name crema-voice --restart unless-stopped \
     --env-file .env.voice -e CREMA_VOICE_ONLY=1 \
     -p 127.0.0.1:8788:8787 crema
   curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8788/voice
   curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8788/api/voice/latest
   curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8788/decaid/api/v1/shots
   tailscale serve status
   ```

3. Expect **200**, **401**, **404** in order. Stop if those differ or an existing Serve or Funnel listener uses HTTPS 443. Keep the normal service and its proxy private. With that port free, run the following [Serve commands](https://tailscale.com/docs/reference/tailscale-cli/serve). Follow any initial authorization link. Never enable Funnel.

   ```sh
   tailscale serve --bg --https=443 http://127.0.0.1:8788
   tailscale serve status
   ```

4. Connect Tailscale on the iPhone. Append `/voice` to the HTTPS URL printed by Serve and open it in Safari. Pair, tap **Ask Crema**, then **Push to talk**. Allow microphone access for that site. If denied, use Safari’s page menu → Website Settings → Microphone, then reload. No CORS wildcard, port forwarding or manual iPhone certificate is needed.
5. To remove this listener and the dedicated container, run the following on the NAS. Leave unrelated Serve mappings alone.

   ```sh
   tailscale serve --bg --https=443 http://127.0.0.1:8788 off
   tailscale serve status
   docker rm -f crema-voice
   ```

## At the bar

- **Ask Crema** opens the conversation. Tap once to record and pause to send, or tap **Finish**. **Cancel** discards the clip. The recorder stops after 30 seconds and discards silence. Keep the tab in front. Use **Play answer** if Safari blocks automatic playback.
- **Latest** shows the most recent shot, refreshed every 15 seconds while idle. **Tap to hear** reads the saved headline, if present, and asks how it tasted. Opening the page or finishing a shot never triggers speech. **Answer by voice** or type, check the shot and edit the text and tags, then tap **Save**. A conflicting edit requires refreshing the shot. Decaid offers no atomic cross-device update, so avoid simultaneous edits.
- Suggestions are advice. Voice cannot set grind, load a profile, change ratings or operate the DE1. Review and rating controls stay in the regular skin.
- **Mute** persists on this device. Automatic speech pauses from 22:00 through 06:59 on the phone clock. Explicit playback works during quiet hours unless muted.
- Each process allows 10 turns, 10 note writes and 30 latest-shot reads per rolling minute across all tabs. Turns accept up to 1,100,000 bytes, including mono 16 kHz PCM WAV or a question of up to 1,200 characters. Writes accept up to 40,000 bytes with up to 4,000 characters per note. On a limit, wait a minute before retrying.

## Local checks

Run `npm test -- test/voice-assistant.test.ts` and `npx tsx scripts/e2e-voice.ts /tmp/crema-voice`. Both use fictional shots and intercept the Gemini API. The phone check uses Chromium with synthetic microphone input and simulated speech playback. It also runs in CI.
