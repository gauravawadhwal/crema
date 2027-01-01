---
name: refresh-demo-assets
description: Regenerate Crema's demo assets after a UI or data change. Covers the sample coffees and AI recipes, skin/demo-data.js, the built single-file demo, tour screenshots, the walkthrough's highlight boxes, the walkthrough animation and MP4, and the GitHub Pages site. Use when screenshots or the demo look out of date.
---

# Refresh demo assets

Steps 1–2 make real AI calls (cost and time); the rest are free and local. Run only what's stale, in this order.

1. **Sample coffees** (rarely needed): about 30–40 s per coffee, using whichever provider `LLM_PROVIDERS` names (here a logged-in `claude` CLI).
   ```bash
   LLM_PROVIDERS=claude-cli npx tsx scripts/seed-samples.ts
   ```
   Writes `samples/beans.json`. Edit the coffee list at the top of the script. Bag-only facts (roast date, bag size, used grams, packshot colours) live in `BAG` in `scripts/build-demo-data.ts`; add an entry for any new coffee or the build fails.

2. **Real AI recipes**: about 8–14 s per coffee and drink preference.
   ```bash
   LLM_PROVIDERS=claude-cli npx tsx scripts/seed-recipes.ts
   ```
   Writes `samples/recipes.json` (for "both" and "milk"; "straight" falls back to rules in the demo).

3. **Demo data and built demo**:
   ```bash
   npx tsx scripts/build-demo-data.ts && node scripts/build-demo.mjs
   ```
   Then run `node scripts/e2e-demo.cjs --built`. It must pass: the built file is what gets embedded or hosted as a single page.

4. **Screenshots**:
   ```bash
   node scripts/screenshots.cjs
   ```
   Writes `docs/screenshots/*.png`: the tablet at 1340×800, phones at 2×, themes at half size, plus `boxes.json`. If the layout moved, copy the numbers from `boxes.json` (rounded) into the `BOXES` constant in `demo/walkthrough.html`.

5. **Site and recording**:
   ```bash
   node scripts/build-site.mjs && node scripts/record-walkthrough.cjs
   ```
   Updates `docs/media/walkthrough.webp` (the animation in `docs/tour.md`, about 5–6 MB) and `walkthrough.mp4`. Needs ffmpeg with `libwebp_anim` and `libx264`.

   No browser here? The **Screenshots** workflow (`.github/workflows/screenshots.yml`) runs steps 4 and 5 on GitHub and keeps the results as a download. It commits nothing: look at each picture, then copy them into `docs/`.

6. **Publish**: push to `main`. `.github/workflows/pages.yml` rebuilds `_site/` and deploys it to the repository's GitHub Pages site (`https://<owner>.github.io/<repo>/`). Check the run with:
   ```bash
   gh run list --workflow pages.yml --limit 1
   ```
   Anywhere else the single-file demo or walkthrough is hosted, republish `demo/crema-demo.html` and `demo/walkthrough.html` there too. The walkthrough needs `docs/screenshots/*.png` served at `shots/`.

The README's own pictures in `docs/readme/` are not made by these scripts: see `docs/development.md`. Look at them after a UI change.

Keep the sample data public-safe: roasters' public product information only. No personal data, addresses or account details.
