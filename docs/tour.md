# A tour of Crema

Every screen, every theme and the full feature list. The short version is in the [README](../README.md).

[![A walkthrough of Crema: the home screen, adding a bag, the matched profile, pulling, rating and reviewing a shot, steaming milk, the shelf, settings, the iPhone app and the themes](media/walkthrough.webp)](https://gauravawadhwal.github.io/crema/)

**[Play the interactive walkthrough](https://gauravawadhwal.github.io/crema/)** · **[Try the full demo](https://gauravawadhwal.github.io/crema/app/)** · [MP4 video](media/walkthrough.mp4)

## Everything it does

- **A full home screen for the machine.** It has Espresso, Steam, Hot water, Flush (once, or ×5 with a blind basket to clean the group) and Stop with presets, live pressure, flow, weight and temperature with profile targets, a reference-shot overlay, a swipeable favourites carousel, the water tank, the scale, sleep and wake, and "ready in N minutes". It fits a 1340 × 800 tablet in one screen. See [parity.md](parity.md) for the full comparison with the Decent app.
- **Add a coffee** by photographing the bag, searching, or pasting the roaster's link (with the AI server). Crema reads the bag (including the roast date), finds the roaster's page and product photo, and tags every fact with where it came from. Without AI, type in the details from the bag.
- **Profile recommendations from the coffee's description.** It ranks 34 community profiles (Adaptive, D-Flow, A-Flow, Londonium, Extractamundo Dos, allongés, turbo shots and more, described from their authors' own notes) against what the roaster and bag say. It also takes your setup into account (milk or straight, scale, burrs, experience). With AI on, the AI also reads your general setup notes and the selected grinder’s notes, picks one of the top matches, and explains why in plain words.
- **Taste**: mark a shot sour to bitter and thin to heavy, tap tasting notes, and give it stars. Shots outside the profile's time window are flagged.
- **Shot review**: after a shot or from history, Crema checks the recording against the profile's own plan, phase by phase, takes your taste into account and suggests at most one change. The built-in rules do this on the tablet. With AI on, the AI adds its reading. It never changes the machine by itself.
- **Ask Crema**: on a phone, with the server and a Gemini key, ask about your latest shots or dictate a tasting note, by voice or typing. You confirm a note before it's saved. Voice can't operate the machine.
- **Stop-at-weight tuning**: Crema measures how far each profile runs past its target weight and suggests a correction for it. Applying it is your choice.
- **Charts you can read back**: drag along a finished chart to see every value at that moment, or overlay a second shot.
- **Brew this again**: load the recipe of any past shot.
- **Scale**: reconnects to your scale in the background, and shows live flow from it.
- **Grinders**: pick one or add your own, with its step size and which way is finer. Optional setup notes and grinder notes go to the AI when it picks a profile.
- **Updates**: the skin checks for a new release after the machine wakes.
- **Shelf**: rest window, grams left (from shot doses), reorder nudges, freeze and finish.
- **Shots**: history with metrics, side-by-side comparison, ratings and tasting notes. Tap any number of tasting pills after a pour or in Shots, and add extra notes if you like.
- **Settings**: your setup, steam, water and flush, machine, wake schedules, display, and descale and backflush reminders.
- **Seven themes**: Verde (the default), Crema, Rosso, Acciaio, Nordic, Notte and Cobalto (see [below](#themes)).

## The screens

All from the demo: a 1340 × 800 landscape tablet (the DE1 tablet size) and an iPhone. Ask Crema needs the server, so that one runs against the simulator with one of the demo's shots. The sample coffees are real, publicly listed ones, identified by Crema's AI pipeline ([credits](development.md#try-it-without-a-machine)). The machine is simulated.

| | |
|---|---|
| ![Home screen](screenshots/tablet-home.png) **Home screen.** The next shot with its matched profile and recipe, the live chart, and the machine controls. | ![Pulling a shot](screenshots/tablet-pulling.png) **Pulling a shot.** Big time and weight, the profile's steps, and the live curves over its targets. |
| ![After a shot](screenshots/tablet-after-shot.png) **After a shot.** Yield, time and ratio, a too-fast/slow check for the profile, and optional taste feedback. | ![Shot review](screenshots/tablet-review.png) **Shot review.** The recording checked against the profile's plan, and at most one change to try next. |
| ![Profiles](screenshots/tablet-profiles.png) **Profiles.** The AI's pick for this coffee with its reasons, the rules' ranking, and 34 community profiles. | ![Add a coffee](screenshots/tablet-add-coffee.png) **Add a coffee.** Every fact is tagged as from the bag, the web, or a guess to check. |
| ![Shelf](screenshots/tablet-shelf.png) **Shelf.** Rest window, grams left and a reorder nudge for each bag. | ![Shots](screenshots/tablet-shots.png) **Shots.** History with metrics, and one shot overlaid on another. |
| ![Steam](screenshots/tablet-steam.png) **Steam.** Jug presets, a countdown and a big Stop button. | ![Settings](screenshots/tablet-settings.png) **Settings.** Your setup, steam and water, wake schedules, display and maintenance. |

<p>
  <img src="screenshots/phone-ask.png" width="200" alt="iPhone: Ask Crema">
  <img src="screenshots/phone-home.png" width="200" alt="iPhone: home">
  <img src="screenshots/phone-shelf.png" width="200" alt="iPhone: shelf">
  <img src="screenshots/phone-profiles.png" width="200" alt="iPhone: profiles">
</p>

**On a phone:** the same app, laid out for a narrow screen. Opened from the server, it starts on **Ask Crema** (first picture): ask about your shots or leave a tasting note, by voice or typing. See [voice setup](voice-setup.md).

## Themes

Seven themes, chosen in Settings → Display and remembered per device. Verde is the default. The layout stays flat and the chart colours stay readable in every one.

| | | |
|---|---|---|
| ![Verde](screenshots/theme-verde.png) **Verde (default).** Vintage Italian café: bottle green and brass. | ![Crema](screenshots/theme-crema.png) **Crema.** Roasted brown and crema gold. Follows light or dark. | ![Rosso](screenshots/theme-rosso.png) **Rosso.** Italian bar-machine red lacquer on polished steel. |
| ![Acciaio](screenshots/theme-acciaio.png) **Acciaio.** Industrial black and steel, like the DE1 itself. | ![Nordic](screenshots/theme-nordic.png) **Nordic.** A light-roast café: birch, ink and fjord blue. | ![Notte](screenshots/theme-notte.png) **Notte.** True black and dim amber for the first shot of the day. |
| ![Cobalto](screenshots/theme-cobalto.png) **Cobalto.** A Napoli bar machine: maritime navy and electric cyan. | | |
