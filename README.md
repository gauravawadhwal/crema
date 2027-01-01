<p align="center">
  <a href="https://gauravawadhwal.github.io/crema/app/"><img src="docs/readme/banner.svg" width="100%" alt="Crema. From bag to better shot, with AI. Recipes, live charts, shot reviews and a voice assistant for your DE1."></a>
</p>

<p align="center">
  <b><a href="https://gauravawadhwal.github.io/crema/app/">Try it in your browser</a></b> &nbsp;·&nbsp;
  <a href="#get-started">Get started</a> &nbsp;·&nbsp;
  <a href="https://gauravawadhwal.github.io/crema/">Watch the walkthrough</a> &nbsp;·&nbsp;
  <a href="docs/tour.md">See every screen</a>
</p>

**Crema puts AI behind your Decent DE1.** Photograph a bag and it reads the label, looks up the coffee and picks an espresso profile, with its reasons. Pull a shot and it explains what happened and what to try next. Or just ask it, out loud, from your phone.

![Crema on the DE1's tablet, partway through a shot, with the time, weight and live curves. Next to it, a finished shot on a phone.](docs/readme/hero.png)

## An AI that knows your coffee

| | |
|---|---|
| ![The AI's pick for a washed Kenyan coffee: a profile, dose, yield and temperature, four reasons and dial-in tips](docs/readme/recipe.png) | ![A finished shot's curves, with Sweet and Fruity tapped as tasting notes](docs/readme/taste.png) |
| **It picks the recipe and says why.** From a photo, a link or a few words, the AI identifies the coffee. Then it chooses a community profile and sets the dose, yield and temperature. | **A rich screen for every shot.** Live pressure, flow, weight and temperature over the profile's targets. Tap how it tasted, and that goes into the review. |
| ![A shot review: start-up, finish and temperature on plan, and one suggestion to grind finer](docs/readme/review.png) | ![Ask Crema on a phone, with a push to talk button](docs/readme/ask.png) |
| **It explains your shot.** Crema checks the recording against the profile's plan. The AI reads that with your taste notes and suggests at most one change. (Pictured: the built-in version, which needs no AI.) | **You can talk to it.** Ask about your recent shots, by voice or typing, and dictate tasting notes. It answers out loud. It can't start the machine. |

## Rich in the details

- **The whole machine.** Espresso, steam, hot water, flush and a Stop you can't miss, with presets, favourites and wake schedules.
- **Stops closer to your target weight.** Crema learns how far each profile runs over and suggests the correction.
- **Shots you can go back to.** Drag along a chart to read any moment, overlay two shots, or tap **Brew this again**.
- **A shelf that keeps count.** Rest window, grams left and a nudge to reorder.
- **Your grinder.** Its step size and which way is finer, so advice comes in your numbers.
- **The same app on your phone.** Add it to the home screen. An early [iPhone app](ios/README.md) adds push-to-talk on your home network; you build it with Xcode.
- **Quiet upkeep.** Scale reconnects, update checks, and backflush and descale reminders.

**Works without AI too.** Profile matching, recipes and shot reviews also run on the tablet with built-in rules, covering 34 community profiles. The AI runs through a small optional server; if it's off or unreachable, the rules take over.

## Seven themes

![The seven themes side by side: Verde, Crema, Rosso, Acciaio, Nordic, Notte and Cobalto](docs/readme/themes.svg)

## Get started

You need a DE1 with [Decaid](https://github.com/decentespresso/decaid), Decent's open-source app, on its tablet.

1. **Tablet.** In Decaid, open **Skins → ⚙ → Install skin → GitHub Release**, enter `gauravawadhwal/crema`, then select Crema.
2. **Phone.** Open `http://<tablet-ip>:3000` and add it to your home screen.
3. **AI, if you want it.** Run the [server](docs/install.md#3-the-crema-server-optional-for-ai) on a NAS, a Raspberry Pi or any computer that stays on. It uses your Claude or ChatGPT subscription, or an API key. Ask Crema needs a Gemini key.

The [install guide](docs/install.md) has every step. No DE1 yet? The [demo](https://gauravawadhwal.github.io/crema/app/) has a simulated one.

## How it fits together

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/how-it-fits-dark.svg">
  <img src="docs/readme/how-it-fits-light.svg" width="100%" alt="Crema on the tablet and on your phone both talk to Decaid on the tablet, which stores your data and controls the DE1 and scale over Bluetooth. An optional Crema server adds AI through Claude, ChatGPT or Gemini.">
</picture>

Your coffees, shots and settings stay in Decaid on the tablet. The server stores only roaster product photos. When you use AI, the coffee and shot details it needs go to the provider you chose.

## Where it stands

Crema is one person's project, in daily use on one DE1. Automated tests run against a simulated machine on every change. Next up:

- [ ] Tune the AI with real bag photos
- [ ] Home Assistant: machine state, shot count and current coffee as sensors
- [ ] Add coffees from roaster order emails
- [ ] Profile editing and Visualizer profile import
- [ ] iPhone widgets and a live shot activity

## Read more

| | |
|---|---|
| [Tour](docs/tour.md) | Every screen, theme and feature |
| [Install](docs/install.md) | Tablet, phones, server, updates and backups |
| [Ask Crema](docs/voice-setup.md) | Voice setup and privacy |
| [Server](docs/server.md) | AI providers and the API |
| [Development](docs/development.md) | Run it against the simulator, tests and the demo site |
| [Architecture](docs/architecture.md) · [Design](docs/design.md) · [Research](docs/investigation.md) | How it works and why |

Coding agents: start with [CLAUDE.md](CLAUDE.md).

## Thanks

- [Decent Espresso](https://decentespresso.com) for the DE1 and its open ecosystem, and the [Decaid](https://github.com/decentespresso/decaid) project (GPL-3.0), which Crema talks to over its API. Crema contains no Decaid code.
- The community profile authors whose notes the profile guide is described from: Damian Brakel, Janek, Scott Rao, Jonathan Gagné, Joe D., John Weiss, longpvo, Denis (KafaTek), Luca & Stéphane, Shin and the Decent team.
- The Streamline and Lumen skins, for the feature set a day-to-day interface needs.
- The roasters whose public listings make up the demo's sample coffees, [credited here](docs/development.md#try-it-without-a-machine).

Crema is an independent project, not affiliated with or endorsed by Decent Espresso or any roaster. Product and company names belong to their owners. [MIT licence](LICENSE).
