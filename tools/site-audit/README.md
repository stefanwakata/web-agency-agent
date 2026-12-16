# site-audit

Give it a URL; get back a one-page quality report a client can read: what is good, what is broken, and what to fix first.

| Area | How it is measured | AI involved |
|---|---|---|
| Real visitors | Chrome UX Report: what real Chrome users experienced over 28 days (LCP, INP, CLS, FCP, TTFB at the 75th percentile), when the site has enough traffic | No |
| Performance | Lighthouse, mobile and desktop profiles: score, LCP, layout shift, blocking time, biggest savings | No |
| Accessibility | Lighthouse plus axe-core against WCAG 2.2 AA, each failing rule with its element count | No |
| Best practices, SEO | Lighthouse | No |
| Motion | [`motion-recorder`](../motion-recorder): the page is filmed while scrolling, long tasks and layout shifts measured | No |
| Every page | Unlighthouse crawls the site and runs Lighthouse on each page, up to 25 by default (`--pages`) | No |
| Design | An LLM judge scores the desktop and mobile screenshots plus a sheet of twelve frames from a real visit (loading, cursor, scrolling) on a [ten-criterion rubric](judge/rubric.md) that includes motion and a signature moment, several runs averaged | Yes, and its reliability is measured (below) |

Uses: audit a prospect's site before reaching out, set a baseline at the start of a project, and prove the before and after at delivery (`--compare`).

## Built on standard tools

Nothing here re-implements an industry tool. [Chrome UX Report](https://developer.chrome.com/docs/crux), [Lighthouse](https://github.com/GoogleChrome/lighthouse), [Unlighthouse](https://unlighthouse.dev/) and [axe-core](https://github.com/dequelabs/axe-core) do the measuring; [Inspect AI](https://inspect.aisi.org.uk/) (UK AI Security Institute) runs the design judge. This tool adds the motion check, the design rubric, the report that turns all of it into a prioritised fix list, and the statistics that check the judge.

## Run it

Node 20+ and Python 3.11+. From this folder (on Windows, run Python as `.venv\Scripts\python`; if Windows blocks `inspect.exe`, run Inspect through Python instead: `.venv\Scripts\python -c "from inspect_ai._cli.main import main; main()" eval ...`):

```bash
npm install                 # Lighthouse, axe-core, Playwright; also installs ../motion-recorder
npx playwright install chromium
python -m venv .venv               # keeps these packages away from your other Python projects
.venv/bin/pip install -r requirements.txt   # Windows: .venv\Scripts\pip install -r requirements.txt

node collect.mjs https://example.com --id example            # measurements -> audits/example/
python report.py audits/example                              # -> audits/example/report.html
```

On Windows and macOS the audit opens a visible browser that uses the graphics card; on Linux and in CI it runs headless (`--gpu` and `--headless` override the default). Headless browsers draw WebGL and heavy effects on the CPU: on stripe.com that turned 1.0 s of desktop blocking time into 22 s. The report warns when a headless run looks affected.

On Ubuntu 23.10 and later, the page scan (`--pages`) can stop with "No usable sandbox": the system blocks the sandbox Chrome uses to isolate the sites it opens. Allow it with `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` rather than running Chrome without a sandbox.

Real-user data needs a free Google API key with the Chrome UX Report API enabled, in `.env`:

```bash
CRUX_API_KEY=...
```

Without it, or for sites with too little traffic, the report says so and the lab measurements stand alone. To scan the other pages as well (up to 25 by default, `--max-pages 50` for more; about 20 s per page):

```bash
node collect.mjs https://example.com --id example --pages
```

The design score is optional and needs a model API key, kept in a `.env` file in this folder (ignored by git):

```bash
# .env
ANTHROPIC_API_KEY=...

inspect eval judge/design_judge.py --model anthropic/<model-id> --epochs 3 -T only=example
python report.py audits/example                              # now with the Design tile
```

Before and after:

```bash
node collect.mjs https://client.com --id client-before
# ... the redesign ships ...
node collect.mjs https://client.com --id client-after
python report.py audits/client-after --compare audits/client-before
```

## Is the design score reliable?

An LLM judge is only useful if it is consistent, agrees with people who know design, and is not swayed by irrelevant cues. `judge/` measures exactly that on a benchmark of 32 public sites: award-level studio sites, current sites of known brands, the same brands' archived versions from the Wayback Machine, institutional sites and deliberately plain ones. 25 of them carry a human rating (1 to 5) in `judge/labels.csv`.

```bash
node collect.mjs --sites judge/sites.csv --only screenshots --out bench
inspect eval judge/design_judge.py --model anthropic/<model-id> --epochs 5 -T audits=bench --log-dir logs/bench
inspect eval judge/design_judge.py --model anthropic/<model-id> --epochs 5 -T audits=bench -T framing=prestige --log-dir logs/bench
inspect eval judge/design_judge.py --model anthropic/<model-id> --epochs 5 -T audits=bench -T framing=novice --log-dir logs/bench
python judge/analyze.py logs/bench --labels judge/labels.csv
```

| Question | Measure |
|---|---|
| Same site, same score? | ICC(2,1) across repeated runs, spread per site |
| Do two judge models agree? | ICC(2,1) across models |
| Does it rank like a human? | Spearman and pairwise concordance with human tiers in `judge/labels.csv` |
| Does it know 2026 from 2003? | Current site against the archived version of the same brand |
| Is it swayed by who made it? | Score shift when the same screenshots are labelled "award-winning studio" or "student project" |

Every figure has a 95 % bootstrap confidence interval.

### Results (December 2026)

One run: Claude Opus 5.5 as the judge, 32 sites, 3 runs each, rubric v2, frames included; one designer's ratings as the human reference.

| Question | Result |
|---|---|
| Same site, same score? | ICC(2,1) = 1.00 [0.99, 1.00]; median spread 0.9 points out of 100 |
| Does it know 2026 from 2003? | 6 of 6 brand pairs ranked correctly, mean gap 31 points [23, 39] |
| Does it rank like a human? | Spearman 0.77 [0.51, 0.92] over 25 sites; 88 % of 227 site pairs ordered like the human |

Before frames and rubric v2, a pilot of the earlier judge gave an award-level portfolio and a plain classifieds directory 69 and 52 out of 100; the same judge now separates the human's top tier (63 to 81) from the bottom tier (11 to 27).

Where it still disagrees: it underrates how a site feels in the hand (cursor response, smoothness), which no screenshot shows and motion-recorder measures instead, and it does not share a taste for nostalgic early-2000s design. Not measured yet: framing bias and agreement between two judge models. Twenty-five sites rated by one person is a small reference; the intervals above say how much that matters.

## Tests

```bash
npm test                          # audits the motion-recorder demo page, clean and broken, end to end
pytest -q tests judge/tests       # report logic; ICC against Shrout and Fleiss (1979); a real Inspect run with a mock model
```

Both run in CI on every change.

## License

MIT
