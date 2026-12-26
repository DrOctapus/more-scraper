# Theatre availability

Collects the seat availability of plays from **more.com** and **ticketservices.gr** into one page, sorted by how urgently you should book.

Requires *node.js*.

1. `cd` in the directory of the script and run `npm install` once.
2. Run `node scraper.js`. The first run creates `links.txt`.
3. Paste the event links in `links.txt`, one per line, and run it again.
4. Open `report.html`.

Pages are cached for 6 hours in `data/cache/`; `node scraper.js --force` ignores the cache. Every fetch also adds a snapshot to `data/history.json`, which is used to show how fast seats are selling.

After about a day of history the report also predicts when a play or a date will sell out, assuming seats keep selling at the pace of the last 7 days. "What changed" lists what is different since the previous run.

**Export PDF** prints the current view, with its filter and sorting. Choose "Save as PDF" as the printer.

On more.com the hall capacity is estimated from the free seats and their percentage. On ticketservices.gr prices are read from the event description text.

Can be compiled with the node module `pkg`, by running `compile.bat`.
