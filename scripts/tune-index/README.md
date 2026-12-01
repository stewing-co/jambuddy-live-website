# Web ABC index

`public/tune-index/index.json` is served at https://jambuddy.live/tune-index/index.json.
It indexes external web collections, independently of JamBuddy's onboard library.
Only titles, keys, rhythms, source URLs, X numbers, file ordinals and setting hashes
are published. ABC scores remain at the original sites; source terms still apply.

Run `python3 scripts/tune-index/build.py` from the website repository to refresh.
The standard Netlify build copies the index unchanged. The weekly GitHub workflow
refreshes metadata on `main`; its commit triggers the existing Netlify deployment.
Failures retain the last successful metadata for that file/source. A first build
with an entirely unavailable source fails instead of publishing a misleading index.

Add sources in `sources.json`, either a `page` containing same-host ABC download
links or an explicit `files` list. Discovery is bounded by `max_files`, HTTPS-only,
and paced. It does not crawl the entire internet or republish source notation.
Review new collections before adding them. New source hosts must also be added to
Android's `AbcTuneCatalog.sourceHosts` allowlist. Existing-host files are picked up
by the next index refresh without an app release.

Schema version 1: `sources` describes collection names and stale/failed fetches;
`tunes` contains stable IDs, alternate `titles`, `key`, `rhythm`, `url`, `x`,
zero-based `ordinal`, `source`, and a `setting` fingerprint. Repeated X numbers are
supported. Clients should verify X/title on import because source files can change.

Android downloads this index on first web search, caches it, and checks for updates
on a later app session after 24 hours. Offline users can search a cached index;
loading uncached notation still requires the original source to be available.

Tests: `python3 -m unittest discover -s scripts/tune-index -p 'test_*.py'`.

## JC archive (frozen)

The weekly job no longer contacts JC's archive at trillian.mit.edu. It is one person's
server, and re-downloading ~1,500 files every week was a real load on it. `build.py`
refuses that host outright and republishes the JC records already in `index.json`
unchanged (sources from `jc-sources.json` are marked `frozen`), so JC tunes stay
searchable without any requests.

`discover_jc.py` and `jc-sources.json` are kept only as the record of what was
indexed; the workflow does not run discovery. Don't re-enable it. To refresh or add
JC material, recover it from the Wayback Machine into the `stewing-co/jambuddy-abc`
mirror (`scripts/mirror_wayback.py` there) and index it from GitHub instead.

JC files that have a copy in the mirror are re-indexed from it and linked on
`raw.githubusercontent.com`, so the app downloads them from GitHub. The workflow
sparse-checks out `stewing-co/jambuddy-abc` (`sources/jc`) and passes it as
`JC_MIRROR_DIR`; locally the build looks for `../jambuddy-abc/sources/jc`. Tune IDs are
computed from the original JC URL, so they stay stable when a file moves to the mirror.
Files not yet mirrored keep their frozen records, which still link to trillian.mit.edu:
recovering more of them from the Wayback Machine moves more traffic off JC's server
on the next weekly run, with no other changes needed.

Other sources use three workers, paced request starts, retries for transient errors,
and a six-day local HTTP cache.
