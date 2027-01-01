# Developing Crema

## Try it without a machine

Open `skin/index.html?demo` straight from disk, or the [hosted demo](https://gauravawadhwal.github.io/crema/app/), for a fully in-browser demo with a simulated DE1.

To run the real app against the simulator instead:

```bash
npm install
```

```bash
npm run mock:decaid
```

```bash
DECAID_URL=http://localhost:8080 LLM_PROVIDERS=mock npm start
```

Then open http://localhost:8787 in a browser. Leave out the server, and open `skin/` from any static file server, to see it without AI. Pull a simulated shot with:

```bash
curl -X PUT localhost:8080/api/v1/machine/state/espresso
```

The demo's coffees are nine publicly listed ONA and Haven coffees identified by the real pipeline (`samples/beans.json`), and its recommendations come from real AI runs (`samples/recipes.json`). Rebuild them (this makes AI calls) with:

```bash
LLM_PROVIDERS=claude-cli npx tsx scripts/seed-samples.ts
```

```bash
LLM_PROVIDERS=claude-cli npx tsx scripts/seed-recipes.ts
```

```bash
npx tsx scripts/build-demo-data.ts && node scripts/build-demo.mjs
```

## Development

```bash
npm test
```

```bash
npm run typecheck
```

```bash
npm run e2e
```

```bash
npm run e2e:live
```

```bash
npm run check:tablet
```

- `npm test` covers the server (identify → recommend → dial-in with the mock LLM, and the proxy) and checks `skin/engine.js` is up to date with `server/`. Rebuild it with `npm run build:engine`.
- `npm run eval` measures the AI itself: 90 labelled cases for coffee identification, profile recommendation and dial-in advice, run through the real pipeline with any provider and model, with cost, latency and regression checks against committed baselines. See [evals/README.md](../evals/README.md).
- `npm run e2e` clicks through the demo at tablet and phone size. `npm run e2e:live` runs the app against the simulator with no server, with the server, with the server stopped, with AI switched off, and from a phone through the server. `npm run check:tablet` fails if the home screen doesn't fit a 1340 × 800 tablet without scrolling. Playwright is a dev dependency; run `npx playwright install chromium` once to download its browser. CI runs all of these on every pull request.

**For contributors and coding agents:** start with [CLAUDE.md](../CLAUDE.md), which covers the layout, commands, conventions and known pitfalls. Then read [architecture.md](architecture.md) and [design.md](design.md). Repeatable workflows are in `.claude/skills/`.

## The demo site

The [demo site](https://gauravawadhwal.github.io/crema/) is built from this repo and deployed to GitHub Pages by `.github/workflows/pages.yml` on every push to `main`. In a fork, enable Pages (Settings → Pages → Source: GitHub Actions) to get your own copy:
- `/` is the walkthrough (`demo/walkthrough.html`).
- `/app/` is the full app (`skin/`). With no machine to talk to, it runs its built-in demo with a simulated DE1 and scale. On a desktop it opens inside a frame at the tablet's exact screen size (1340 × 800, scaled to fit), with a toggle for the phone layout and a link to open it full window. On a phone it fills the screen as usual.

To build it locally, run `node scripts/build-site.mjs`; the site goes in `_site/`. The animation in the [tour](tour.md) and the MP4 are recorded from the walkthrough.

## Pictures

`docs/screenshots/` holds plain screenshots of the demo, used by the [tour](tour.md) and the walkthrough. Regenerate these with `node scripts/screenshots.cjs` (needs Playwright), or run the **Screenshots** workflow on GitHub and download its pictures. `node scripts/check-tablet-fit.cjs` checks that the home screen fits the tablet without scrolling: at 1340 × 800 and the scaled sizes Android may use, with and without the navigation bar, before and after a shot.

`docs/readme/` holds the README's pictures. `hero.png`, `recipe.png`, `taste.png`, `review.png` and `ask.png` are composed from demo screens at 1340 × 800, mostly with a made-up coffee (`recipe.png` shows a real AI pick for one of the sample coffees). The SVGs are drawn by hand: their curves come from Crema's own shot simulator, and the theme colours from `skin/index.html`.
