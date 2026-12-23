# Trapfish

A chess engine that plays for the highest expected value, not the best move. In other words, "hope chess".

- **Our turn:** take the best of our candidate moves.
- **Their turn:** average over the moves a human at that rating would actually play,
  weighted by [Maia-3](https://github.com/CSSLab/maia3)'s predicted probabilities.
- **Leaves:** Maia-3's rating-aware win/draw/loss estimate.

## Setup

```bash
uv venv --python 3.12 .venv
uv pip install --python .venv -e ".[dev]"
brew install stockfish   # optional: adds an objective-eval column
```

Maia weights (about 20 MB for the 5M model) download from Hugging Face into `models/` on first run.

## Use

```bash
.venv/bin/trapfish analyze --moves "d4 e5 dxe5 Nc6 Nf3" --elo 1100
```

Columns: `EV` is the searched expected score for us; `no-search` is Maia's estimate right
after the move; with Stockfish installed, `stockfish` is the objective eval and `trap` is
how much expected score the move gains over that objective value.

Useful options: `--depth` (plies, default 4), `--bot-elo` (rating assumed for our side,
default = opponent's), `--model maia3-23m` (slower, more accurate), `--refine` (moves
re-searched at full width after a narrow first pass, default 10).

## Browser version (static site)

`site/` is a self-contained static site: Maia-3 runs in the browser with onnxruntime-web
and the search is a JavaScript port, so it can be hosted anywhere static files can
(GitHub Pages, Cloudflare Pages). It is checked to pick the same moves as the Python engine.

```bash
python3 -m http.server 8766 --directory site          # try it: http://localhost:8766
```

Rebuilding its generated files (only needed after changing the model or libraries):

```bash
.venv/bin/python tools/export_onnx.py --check   # site/models/maia3-5m.onnx
npm install && npm run vendor                   # site/vendor/ (chess.js, onnxruntime-web, chessground)
.venv/bin/python tools/make_js_reference.py     # tests/js/reference.json, then: npm test
```

`site/index.html` is the only copy of the page: `trapfish web` serves the same file and
tells it to compute moves on the Python server instead, so edit the page there and both
versions change.

Deploy by publishing the `site/` folder as is. Multi-threading (about 3x faster) needs
cross-origin isolation: on Cloudflare Pages `site/_headers` provides it; on GitHub Pages
`site/coi-sw.js` (a small service worker) does, at the cost of one reload on the first visit.

## Notes

- Built for Intel Macs too: torch is pinned to 2.2.x there, and `trapfish/_compat.py`
  supplies the `RMSNorm` layer Maia-3 expects from newer torch.
- Maia-3 is AGPL-3.0. If Trapfish is ever served publicly (e.g. a web app), AGPL obligations apply.

## Games per browser

On the first player move, the Pages site saves a random UUID in localStorage
under `trapfish_visitor_id`. The event handler adds `events.visitor_id` on first
use. Historical games and browsers with storage disabled have no ID.
Clearing site data resets the ID. People sharing a browser profile share an ID.

Run this in D1 to see which browsers started the most games. Count each game
once, even if its start event arrived twice.

```sql
SELECT visitor_id, COUNT(DISTINCT game_id) AS games
FROM events
WHERE type = 'start' AND visitor_id IS NOT NULL
GROUP BY visitor_id
ORDER BY games DESC;
```

## Reviewing channel submissions

On the Pages site, players can opt in below the game review. Only **Submit game**
sends a display name. The first valid submission creates `channel_submissions`
in the existing `DB` D1 binding. Each row holds one game's credit, submission
time in milliseconds, and final move sequence in UCI notation. The game ID links
it to the existing events and move scores. Display names are unverified, so
review the credit and replay the moves before featuring a game.

Run [the private queue query](tools/channel-submissions.sql) in the
`trapfish-events` D1 console or use the database UUID with the Cloudflare CLI.

```sh
cf d1 query "$DATABASE_ID" --sql "$(cat tools/channel-submissions.sql)"
```
