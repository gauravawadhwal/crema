# Installing Crema

Crema has three parts. Only the first two are needed.

| Part | Where it runs | Needed? |
|---|---|---|
| **Decaid** | The DE1's tablet. It talks to the machine and scale and stores your coffees, profiles, shots and Crema's settings. | Yes |
| **The Crema skin** (`skin/`) | Inside Decaid on the tablet, and in a phone's browser | Yes |
| **The Crema server** (`server/`) | Any always-on computer on your network: a NAS, a home server, a Raspberry Pi | No. Only for the AI features |

Without the server, everything works except identifying coffees from photos, descriptions and links. You add coffees by typing the details from the bag, and Crema's rules pick the profile, recipe and dial-in changes. With the server connected, the AI does those, and if it stops answering, the rules take over again until it's back.

> Crema is in daily use on one DE1. Its automated tests run against the simulator in this repo, so a different machine, scale or Decaid version may turn up something new.

## 1. The tablet

1. Install and set up [Decaid](https://github.com/decentespresso/decaid) on the DE1's tablet, and connect it to the machine and scale. (Decaid was previously called REA, ReaPrime and Streamline Bridge.)
2. Get the skin, either way:
   - **From a GitHub release.** If the repo has no release yet, [publish one](#publishing-a-release).

   - **As a ZIP you build.** Run `npm run package:skin`; the file lands in `dist/crema-skin.zip`. Copy it to the tablet.
3. In Decaid, open the launcher, then **Skins → ⚙ → Install skin**. Choose **GitHub Release** and enter the repo (`gauravawadhwal/crema`, or your fork), or choose **ZIP file** and pick the ZIP. The repo must be public.
4. Select Crema to make it the active skin. Decaid saves it as the default skin, which is also what `http://<tablet-ip>:3000` serves to phones.

The menu names come from Decaid's [`doc/Skins.md`](https://github.com/decentespresso/decaid/blob/main/doc/Skins.md) and haven't been checked on a real tablet, so they may differ slightly by version.

That's a working setup with nothing else to run. Crema keeps its own data (coffee records, recipes, favourites, presets, maintenance and settings) in Decaid's key-value store on the tablet, alongside your beans, profiles and shots. See [Backing up](#backing-up) for copying it off.

Give the tablet a fixed IP address in your router so phones and the server can always find it.

## 2. Phones

Open the connected Crema server at `/` on a phone to start on **Ask**. Use **Add coffee** for bag photos, **Shots** for history and **Brew** for machine controls. **Shelf**, **Profiles** and **Settings** are also in the bottom bar. The dedicated `/voice` bookmark still works on the voice listener.

For microphone access, use the [private HTTPS setup](voice-setup.md#optional-private-https-with-tailscale-serve). When the split port has a configured HTTPS origin, it serves **the entire app, including machine control**. Restrict access to trusted devices before upgrading. Pairing covers only voice calls. The LAN home links to the secure address when voice is on the private port.

Open `http://<tablet-ip>:3000` in the phone's browser. It opens Decaid's default skin, which is Crema once you selected it on the tablet. Add it to the home screen (Safari: Share → Add to Home Screen). The phone talks to Decaid on the tablet directly and shares the tablet's coffees and settings.

**iPhone app (optional).** [`ios/`](../ios/README.md) has a small native app that opens the same page and adds push-to-talk without the HTTPS setup, a screen that stays on during a shot, and haptics. You build it with Xcode on a Mac.

If you run the Crema server, you can open the app from it instead: `http://<server>:8787`. Set `DECAID_URL` on the server (below) so it can reach the machine for you.

If the app can't find the machine, it opens in demo mode with a **Connect** button. Enter the tablet's address there (`http://<tablet-ip>:8080`). It's saved on that device.

## 3. The Crema server (optional, for AI)

The server needs Node.js 22 or later, or Docker. It stores nothing except a cache of roaster product photos.

### With Docker

Each release publishes the server as a ready-made image, `ghcr.io/gauravawadhwal/crema`, for Intel/AMD and ARM computers. It holds only the code in this repo. Your keys, addresses and logins stay on your own server, in `.env` and Docker's volumes, and Crema reads them when it starts.

Put [`docker-compose.yml`](../docker-compose.yml) and [`.env.example`](../.env.example) in a folder on the server, then:

```bash
cp .env.example .env
```

Fill in `.env` (see [Configuration](#configuration)), then:

```bash
docker compose up -d
```

Or without Compose:

```bash
docker run -d --name crema --restart unless-stopped -p 8787:8787 --env-file .env -v crema-images:/data ghcr.io/gauravawadhwal/crema
```

To build the image from the code instead, run `docker compose up -d --build` in a copy of the repo.

To use a Claude or ChatGPT subscription, Crema needs their CLIs. List them in `AI_CLIS` in `.env` (`@anthropic-ai/claude-code`, `@openai/codex` or both, with a space between). They aren't in the image: the container fetches them into the `/data` volume when it first starts, and again after each Crema update. That takes a minute or so. Crema works meanwhile, without those CLIs. `docker compose logs crema` says when they're ready, or why they couldn't be fetched. Claude needs only `CLAUDE_CODE_OAUTH_TOKEN` in `.env`. Codex needs a login saved in the container, as below.

If you built the image yourself before v0.16.1, `AI_CLIS` was a build option. It's now read from `.env` when the container starts, so check it's there.

#### Updating the UI without rebuilding the image

With the published image you don't need this: an update brings the UI too. **If you set up this mount earlier, remove it when you move to the published image**, or phones keep the old UI from the mounted folder.

The server serves the phone UI from `/app/skin`, baked into the image by `COPY skin ./skin`. It reads files on each request without caching them. To release UI-only changes without rebuilding or restarting, bind-mount a host folder containing the release's `skin/` files over `/app/skin` when creating the container: `--mount type=bind,source=<host-skin-dir>,target=/app/skin,readonly` (or a Compose `volumes:` entry such as `/srv/crema/skin:/app/skin:ro`). The mount must be read-only so the server process cannot rewrite the JavaScript phones run.

Update the mounted folder by replacing files one at a time: rename each new file into place from a folder on the same filesystem, writing `index.html` last. Never replace, rename or symlink the mounted folder itself; the container keeps the old directory until its next start. Do not use a named volume: it copies the image's files once and does not refresh them.

This only works when `server/`, package files, the Dockerfile and `.dockerignore` are unchanged between the image's release and the new release; otherwise rebuild the image. Recreate a rebuilt container with the same mount. The server sends no `Cache-Control` or `ETag` for the UI, so phones may keep an old copy for hours; reload to refresh. A cache-control fix is tracked in [issue #72](https://github.com/gauravawadhwal/crema/issues/72).

#### Logging Codex in

Codex saves its login in `/home/node/.codex`, which Compose keeps on the `codex-home` volume, so it survives rebuilds. The server usually has no browser, so use Codex's device code sign-in:

1. In ChatGPT, turn on device code sign-in for Codex. It's in your account's security settings; a workspace admin turns it on for a workspace account.
2. Log in from the server, once, when `docker compose logs crema` says the AI tools are ready:

   ```bash
   docker compose exec crema codex login --device-auth
   ```

   It prints a web address and a code. Open the address on your phone or laptop, sign in to ChatGPT and enter the code.
3. Check it worked:

   ```bash
   docker compose exec crema codex login status
   ```

Crema uses the login from its next request. Codex refreshes the login by itself, so it lasts until you sign out or revoke it.

Without Compose, add `-v crema-codex:/home/node/.codex` to `docker run`, and log in with `docker exec -it crema codex login --device-auth`.

Notes:
- **Log the server in on its own** rather than copying `~/.codex/auth.json` from another computer. A copy shares one login between two machines that each refresh it; a separate login can be revoked by itself. If device code sign-in isn't available, copying works. While the container runs, `docker compose exec -T crema sh -c 'umask 077 && cat > /home/node/.codex/auth.json' < ~/.codex/auth.json` writes it as the container's user.
- **Mounting a host folder instead of a volume**: the container runs as the `node` user (uid 1000), so the folder must be writable by that uid, or Codex can't save refreshed tokens.
- **The volume holds tokens for your ChatGPT account.** Treat it like a password: keep it out of shared backups.
- An OpenAI API key works too (`codex login --with-api-key`), billed per token instead of to your plan.
- **"error sending request for url (https://auth.openai.com/…)"** after about 5 seconds usually means the Docker host's DNS doesn't answer IPv6 (AAAA) lookups. Node only asks for IPv4, so the rest of Crema works, but Codex waits for both and gives up. Check with `docker compose run --rm crema node -e 'require("dns").promises.resolve6("auth.openai.com").then(console.log,console.error)'`. If that fails, give the container working DNS servers (`dns:` in `docker-compose.yml`, or the Docker daemon's `dns` setting). Colima on a Mac has this problem; `colima start --dns 1.1.1.1` fixes it.

### Without Docker

```bash
npm ci --omit=dev
```

```bash
LLM_PROVIDERS=claude-cli npm start
```

Keep it running with whatever you use for services (systemd, a process manager, your NAS's app runner).

### Choosing a grinder

Open **Settings → Your setup → Choose grinder**. Select Niche Zero or Lagom P80,
or tap **Add grinder** to enter your own. Use **Edit grinder** to set the
starting dial value, the size of one adjustment and which direction grinds
finer. The built-in values are estimates and can be edited to match your dial.

The active grinder is shared across devices. Brew starts at its configured
value until you save a grind for that coffee on the device. Shot reviews use
the selected increment when they suggest a grind change. Select
**No grinder selected** to return to the original start and step settings.

### Setup notes

In **Settings → Your setup**, use **Setup notes** for details that apply to every
grinder, such as your water, usual basket, dose and brewing habits.

Use **Choose grinder** to select a grinder. The notes box under the selector
belongs to that grinder alone. Record a starting point or offset there, for
example “Espresso around 12 (estimate), two steps coarser for longer shots.”
Switch grinders to edit the other one. If you already put grinder numbers in
Setup notes, move them into the matching grinder's box.

Each box is optional and holds up to 1,000 characters. Decaid shares these notes
across devices. Anyone who can reach Decaid on your network can read them.

With AI on, recommendations and dial-in use your general notes and only the
selected grinder's notes. If either box has text, your AI provider also gets the
selected grinder's name, starting setting, step and finer direction. With no
grinder selected, only general notes go along. Clear both boxes to omit this
context. Shot reviews, Ask Crema and the built-in rules ignore the notes.
A saved AI recipe's grind hint and dial-in text show only while the grinder it was
made for is selected. Switch back to see them again, or ask the AI again.
Update both the skin and server to use grinder notes.

### Brewing without a bag

On Brew, tap the coffee name and choose **No bag**. Open Profiles, choose an
installed profile and tap **Brew without a bag**. Adjust dose, yield, temperature
and the optional grind note, then **Load onto machine** before using the physical
start button. Crema's Espresso button loads unsaved changes before starting.
Choosing No bag on screen does not change the profile already on the machine
until you load one. With no selected profile, Crema's Espresso button is disabled.

The profile's own temperature and target are used. An Off yield means manual
stopping; tap it to set a weight target. Weight targets require a working scale.
No bag is remembered on that device, including across reloads and shelf updates.
Shots still appear in history with ratings and notes, and no bag inventory is
deducted. Select a bag from the coffee name to return to bag-based brewing.

### Manual flow and pressure

Open Profiles and choose **Manual flow** or **Manual pressure**. Use it with the
selected bag, or tap **Brew without a bag**. These load Decaid's installed
`GHC/manual flow control` or `GHC/manual pressure control` profile: adjust the
extraction on the physical group-head controller. They do not add tablet paddles.
Load before starting; adjust temperature as usual. The initial weight target is
Off; tap it for an optional weight target. Manual stop still respects the
profile's time limits. Scale stopping with a manual profile needs a supervised
check on the physical machine before relying on it.

Manual choices are unavailable when Decaid reports no group-head controller or
cannot confirm one. If a manual profile isn't visible, show/restore it in Decaid
or Streamline and reopen Profiles. Crema does not install or unhide it for you.
The demo's controller movements are simulated, not a physical-controller test.

### Editing favourites

The bottom of Brew has a favourites carousel. Swipe it, drag with a mouse, or use
the arrows to see more recipes; the cards snap into place. Tap a recipe to load
it. During a pour, it loads after the shot ends. The graph is shorter to leave
room for the carousel, and Stop stays available.

The last card is **Save current recipe**. You can keep adding recipes; there is no
five-slot limit. Tap **Edit**, then a recipe, to rename, replace or clear it; tap
**Done** to return to loading recipes. A favourite saved in No bag mode restores
that mode rather than attaching whichever bag is currently selected.

Existing favourites stay in Decaid without a data migration. After upgrading the
skin, reload any open phone tabs so all devices use the current favourites UI.

### Connecting the tablet to the server

On the tablet, open Crema → Settings → Connections → Crema server → **Change**, and enter `http://<server>:8787`. Each device saves its own server address; phones opened from the server use it automatically.

### Turning AI off

Settings → AI features → **Use AI**. The switch is stored in Decaid, so it applies to every device. With it off, the app doesn't call the server at all, and Add a coffee shows the form for typing the details in.

## Configuration

Everything is set with environment variables on the server.

| Variable | Default | Purpose |
|---|---|---|
| `LLM_PROVIDERS` | `claude-cli,codex-cli` | AI providers, tried in order: `claude-cli`, `codex-cli`, `anthropic-api`, `gemini-api`, `mock` |
| `CLAUDE_CODE_OAUTH_TOKEN` | none | For `claude-cli`: run `claude setup-token` on any computer to get one. Billed to your Claude plan |
| `CLAUDE_BIN`, `CLAUDE_CLI_MODEL` | `claude`, `opus` | Claude Code CLI binary and model |
| `CODEX_BIN`, `CODEX_MODEL`, `CODEX_REASONING_EFFORT` | `codex`, `gpt-6.1-terra`, `medium` | For `codex-cli`, after `codex login`. Billed to your ChatGPT plan. Crema passes the model and effort explicitly and reports them on the provider entry in `GET /api/config` |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | none, `claude-opus-5-5` | For `anthropic-api`, billed per token |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | none, `gemini-2.5-flash` | For `gemini-api`, billed per token. A key also switches on speaking into "Describe it" (Gemini writes down your voice note), even when `LLM_PROVIDERS` doesn't list `gemini-api` |
| `GEMINI_VOICE_MODEL` | `GEMINI_MODEL` | The Gemini model that transcribes “Describe it” voice notes. The separate assistant pins its own model. Each tablet or phone can switch to its own speech recognition instead, in Settings → AI features |
| `DECAID_URL` | none | Decaid on the tablet, such as `http://<tablet-ip>:8080`. Needed to open the connected app or voice assistant from the server. The server must reach this address. It relays the live streams to phones |
| `CREMA_VOICE_PAIRING`, `CREMA_VOICE_TOKEN`, `CREMA_VOICE_PORT`, `CREMA_VOICE_ONLY` | none | Pairing (`on` requires the secret), pairing secret, optional separate port for Ask Crema, or legacy mode (`1`) to serve only Ask Crema on `PORT`. See [Voice setup](voice-setup.md) |
| `CREMA_VOICE_LIVE`, `CREMA_VOICE_ORIGIN` | none | The exact private HTTPS origin enables the full app on the split port. Set the Live option to `gemini` to add live conversations. See [Optional Gemini Live](voice-setup.md#optional-gemini-live) |
| `CORS_ORIGINS` | none | Extra web pages allowed to call `/api/*`, as exact origins separated by commas (`http://nas.local:9000,https://crema.example.org`). Always allowed without setting it: the server's own address, any `http://` page on port 3000 (Decaid serving the skin on the tablet) and `localhost`/`127.0.0.1` on any port. Other pages get 403, so a website open on your network can't spend your AI calls. `*` allows every page. This setting doesn't apply to `/api/voice/*` or the `/decaid/*` machine proxy, which refuse other websites even when they're listed here or `*` is set |
| `CREMA_HOSTS` | none | Extra names the server answers to on `/api/*` (including Ask Crema) and `/decaid/*`, without ports, separated by commas (`crema.example.org`). IP addresses, names without a dot and names ending `.local`, `.home`, `.home.arpa`, `.lan` or `.ts.net` always work. Other names get 403, so another website can't point its own name at your server |
| `PORT`, `HOST` | `8787`, `0.0.0.0` | Where the server listens |
| `CREMA_IMAGES` | `data/images` | Cached roaster product photos |

Subscription CLIs suit a personal installation. Use API keys for anything shared.

For Codex overrides, use a model identifier available to your account and a
reasoning effort it supports. Crema accepts `none`, `minimal`, `low`, `medium`,
`high`, `xhigh`, `max`, and `ultra`. Blank values count as unset and use the
defaults. Invalid model identifier syntax and invalid effort names are
configuration errors.

To check a provider works, search for a coffee (no photo needed):

```bash
curl -F query="Square Mile Red Brick" http://<server>:8787/api/identify
```

## Settings Crema doesn't have

Crema covers day-to-day settings: steam, hot water and flush, sleep and wake schedules, display, maintenance reminders, AI and connections. Machine settings it changes are written to Decaid, so other skins see them too. Some things live elsewhere:

Live fan, steam/hot-water temperatures and flows, flush settings and idle-sleep
values are read from Decaid. Opening Settings does not apply Crema defaults or
reset these values. A missing machine value is unavailable, not replaced by a
guessed number. Existing Decaid values may include earlier user or skin changes;
they are not necessarily factory defaults.

Crema's named steam durations, hot-water volumes and flush-time presets are
convenience recipes defined by Crema (or edited by you), not Decaid factory
defaults. Tapping a preset or starting that operation from Crema applies its
duration/volume, while keeping the workflow's temperature and flow settings.
The manual steam preset uses a 255-second cap, not unlimited steaming.

**×5** at the end of the Flush menu cleans the group: it runs Decaid's own
`Cleaning/Forward Flush x5` profile, which builds pressure and lets it go five times
in about 2½ minutes. It needs a blind basket (one with no holes). On a machine with
group-head controls Crema loads it and you press espresso on the group head;
otherwise you start it from the screen. Crema puts your recipe back a few seconds
after it ends, is stopped or is cancelled, or after 10 minutes if you don't start it.
It doesn't reset the backflush reminder; tap Done today in Settings for that.

On a machine with group-head controls the DE1 ignores a start from a tablet or phone, so
Crema turns its start buttons off. The Espresso tile then says “Load first” whenever the
recipe on screen isn't the one the group head would pour.

A recipe loaded during a shot, or in the few seconds after it, waits until Decaid has
saved that shot. Otherwise Decaid would file the shot under the new recipe.

Crema loads 5 to 30 g doses, yields up to 1000 g (0 to stop by hand) and 60 to 100 °C,
whoever wrote the recipe, and never recommends a yield under 10 g. It refuses anything else and says which number is off.

“Use only the machine's start buttons” is a preference for this device: it
disables Crema's Espresso, Steam, Hot water and Flush start buttons and leaves Stop
available. It does not change the physical group-head controls. Theme and clock
choices are also saved separately on each device. Machine settings are shared
through Decaid. Sleep timeout follows Decaid's 0–240 minute range (0 disables the
idle timer); the refill warning is a water height in millimetres, not a percentage.

- **Decaid:** installing and switching skins, connecting the machine and scale, and plugin settings such as your Visualizer account.
- **The [Streamline Settings](https://github.com/decentespresso/streamline-setting) plugin** (optional): specialist machine settings, including calibration, firmware and cleaning. Its released version can lag behind the Streamline skin. Install it from Decaid's Plugins screen with its release ZIP, or with `curl -X POST http://<tablet-ip>:8080/api/v1/plugins/install/github-release -H 'Content-Type: application/json' -d '{"repo":"decentespresso/streamline-setting"}'`. Then open `http://<tablet-ip>:8080/api/v1/plugins/streamline-settings.reaplugin/ui` in a browser on your network. Its skin preferences (language, units, zoom) do not apply to Crema, and Streamline runtime features such as eco steam and wake-profile loading are not inherited. The [source audit](parity.md#integration-findings) records an unresolved saved-settings restore conflict to check before integrating it into Crema.
- **The Streamline skin:** profile editing and importing profiles from Visualizer. Switch skins in Decaid, then switch back to Crema; Crema's data stays in Decaid.

To get to Decaid's dashboard from Crema on the tablet, open **Settings → Decaid → Open Decaid**. It calls Decaid's `exitToDashboard()`, which closes the skin. The row appears only inside Decaid (not on a phone or in a desktop browser) and is greyed out while the machine is running. If it's missing on your Decaid version, use Decaid's own navigation; its **Skin navigation guide** option (Settings → General) shows how it works. [parity.md](parity.md) lists features against the stock app and other skins.

None of these routes has been tested from Crema on a real tablet yet.

## Publishing a release

`.github/workflows/release.yml` runs the CI checks, then publishes `crema-skin.zip` and the server image together. If a check fails, nothing is published. Start it either way:

- **On GitHub, from any browser:** open the repo's **Actions** tab, choose **Release**, then **Run workflow**. Leave the branch on `main`, type a version newer than the last one, such as `0.1.1`, and press **Run workflow**. It makes the version tag itself.
- **From a computer**, on an up-to-date `main`:

  ```bash
  git tag v0.1.1 && git push origin v0.1.1
  ```

Don't use GitHub's own **Draft a new release** form: the workflow makes the release, and stops if one is already there.

## Updating

- **Skin:** [publish a new release](#publishing-a-release), then install it in Decaid again the same way, or install a newly built ZIP. Upgrades have been done repeatedly on a real tablet through Decaid's GitHub Release installer; Crema's data lives in Decaid and was unchanged each time. A WebView already showing the skin can keep the previous copy until the skin is reopened or reloaded.
- **Server:** in the folder with `docker-compose.yml`:

  ```bash
  docker compose pull && docker compose up -d
  ```

  To go back to an earlier release, set `CREMA_VERSION` in `.env` (such as `CREMA_VERSION=0.16.1`) and run it again. v0.16.1 is the first release with an image. Without Docker, `git pull && npm ci --omit=dev` and restart.

## Backing up

Your data lives on the tablet, in Decaid: beans, batches, profiles and shots, plus Crema's records and settings in the key-value store's `crema` namespace. The server holds only a photo cache it can rebuild, and the theme and saved addresses are per device in the browser.

Decaid's API can copy Crema's records and your profiles off the tablet:

```bash
curl "http://<tablet-ip>:8080/api/v1/store/crema?full=1" > crema-store.json
```

```bash
curl http://<tablet-ip>:8080/api/v1/profiles/export > profiles.json
```

Both endpoints come from Decaid's docs. Restoring from these files hasn't been tested. For beans and shots, use Decaid's own export.
