---
name: reduced-motion-pending-transitions
description: e2e runs with reducedMotion "reduce"; index.css's global 0.01ms transition-duration turns every style change into a pending CSSTransition, so a one-shot getComputedStyle in headless WebKit reads the OLD value (diagnosed 2026-12-09, PR #46)
metadata:
  type: project
---

Bug pattern (checkbook row "not green" flake, PR #46, 2026-12-09):
- frontend/src/styles/index.css `@media (prefers-reduced-motion: reduce) { * { transition-duration: 0.01ms !important } }` sets no transition-property, so the default `all` applies. Every element gets a 0.01 ms transition for every property change.
- tests/playwright.config.ts sets `reducedMotion: "reduce"` for all projects. Under that setting, headless Playwright WebKit keeps the new CSSTransition `pending` (currentTime 0) until its next rendering update, which took up to ~820 ms. Until then getComputedStyle returns the START value, even though the classes are already in the DOM. Chromium was not affected.
- Tell-tale sign: elements with an explicit `transition-*` class (e.g. `transition-transform`) change at once, while plain elements look stale. `el.getAnimations()` shows `CSSTransition:<prop>:running:pending=true:t=0`.
- It is not a Vite or Tailwind CSS-HMR race: no head or style mutations happened and no CSS was fetched. On real devices it clears on the next frame, so users can't see it.

**Why:** a one-shot `evaluate(getComputedStyle)` after a state change is flaky on iphone-webkit. Retrying `toHaveCSS` passed 15 out of 15 runs.
**How to apply:** if a WebKit e2e failure shows the right classes but a stale computed colour, check getAnimations() first. Then compare runs with reducedMotion "reduce" and "no-preference".

Repro technique that worked: write a scratch spec plus a config that imports /app/tests/playwright.config.ts and overrides testDir and outputDir. Mount the scratchpad at /scratch in the pinned Playwright container, using e2e.sh's docker run flags and volumes, and add `-w /app/tests`. /scratch needs a package.json with {"type":"module"} and a node_modules symlink to /app/tests/node_modules. Import the fixtures by absolute /app paths. Playwright wipes outputDir on each run. Related: [[diagnostic-preview-harness]]
