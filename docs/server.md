# The Crema server

The optional server behind Crema's AI features. To install and configure it, see [install.md](install.md#3-the-crema-server-optional-for-ai). For Ask Crema, see [voice-setup.md](voice-setup.md).

## AI providers

The server tries the providers in order and falls through to the next if one fails or hits a usage limit:

```bash
LLM_PROVIDERS=claude-cli,codex-cli npm start
```

| Provider | Setup on the host | Billed to |
|---|---|---|
| `claude-cli` | `npm i -g @anthropic-ai/claude-code`, then `claude setup-token` and export `CLAUDE_CODE_OAUTH_TOKEN` | Claude Pro/Max |
| `codex-cli` | `npm i -g @openai/codex`, then `codex login` (in Docker, `codex login --device-auth` inside the container: see [install](install.md#logging-codex-in)) | ChatGPT Plus/Pro |
| `anthropic-api` | `ANTHROPIC_API_KEY` | per token |
| `gemini-api` | `GEMINI_API_KEY` (optional `GEMINI_MODEL`) | per token / free tier |

A `GEMINI_API_KEY` also lets you speak into "Describe it": Gemini transcribes the voice note, whichever provider then identifies the coffee.

Subscription CLIs suit a personal installation; use API keys for anything shared.

## Server API

On a phone, open the connected server at `/` for Ask Crema and the full app.
**Private HTTPS upgrade:** a split listener with `CREMA_VOICE_ORIGIN` set to a valid HTTPS origin now includes the ordinary AI routes, all coffee records and machine control. Restrict access before upgrading. Voice pairing protects only the voice API. See [private setup and rollback](voice-setup.md#full-app-at-the-private-address).

The server is stateless: it answers questions and stores nothing but cached product photos.

| Method | Path | Does |
|---|---|---|
| `GET` | `/api/config` | provider chain with configured model and effort where available, `voice` (the provider that transcribes, or null), and the Decaid address when `DECAID_URL` is set |
| `POST` | `/api/identify` | multipart `images[]` (at most 4, 20 MB each), `query`, `description` (with `today`, YYYY-MM-DD), `url`, `offline` → coffee record and product photo result |
| `GET` | `/voice` | [Ask Crema on a phone](voice-setup.md), with push-to-talk, typing and optional Gemini Live on the split voice listener |
| `GET` | `/api/voice/latest` | latest recorded shot and saved review for the tap-to-hear debrief. Voice API pairing is optional (`CREMA_VOICE_PAIRING=on`) |
| `POST` | `/api/voice/turn` | multipart `turn` JSON with a question or a separate WAV `audio` part → transcript, reply, cited shots and optional tasting tags |
| `POST` | `/api/voice/speech` | optional Gemini WAV for a signed reply or Latest prompt when `CREMA_VOICE_TTS=gemini` |
| `POST` | `/api/voice/live/ticket` | opt-in, exact-origin admission for one conversation about the displayed shot |
| `WSS` | `/api/voice/live` | split voice port only, single-use ticket followed by microphone audio and interruptible Gemini replies |
| `POST` | `/api/voice/note` | confirmed shot note and tags, with the previous values for conflict detection |
| `POST` | `/api/transcribe` | multipart `audio` (WAV, up to 4 MB) → `{text, provider}`. Needs `GEMINI_API_KEY`; 501 without one |
| `POST` | `/api/recommend` | `{bean, profileTitles?, history?, preferences?}` → recipe chosen by the AI among the installed profiles |
| `POST` | `/api/dialin` | `{bean, recipe, shot, feedback, history?, setupNotes?, grinder?}` → `{advice, source}` |
| `POST` | `/api/review` | Recorded profile/curves, optional taste and earlier shots → `{coach, review, curve, taste, source, sourceDetails, evidence}`. The client saves the review and its source details in Decaid |
| `POST` | `/api/images/cache` | `{url}` → a cached copy of a roaster's product photo |
| `POST` | `/api/images/refetch` | `{url}` with a roaster's product page → `found` with the cached image path and source URL, `missing`, or `failed` |
| `GET` | `/api/images/:file` | cached product photos |
| WS / WSS | `/decaid/ws/v1/*` | same-origin, read-only machine, water, scale, device and time-to-ready streams |
| any | `/decaid/*` | proxy to Decaid's REST API when `DECAID_URL` is set, for the app opened from the server |
