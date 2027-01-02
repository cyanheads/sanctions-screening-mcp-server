# Loading and refreshing the mirror

The server answers every request from two local SQLite files: `sanctions.db` holds the eighteen lists (sanctions, export controls, and other restricted-party lists) and the entries OFAC has removed, and `sanctions.gleif.db` beside it holds the GLEIF company data. Neither ships with the package, so load them once before the first request. No source needs an API key.

## Load the data

| Install | Command |
|:--|:--|
| npm, with Node or Bun | `npx -y @cyanheads/sanctions-screening-mcp-server mirror init` |
| Docker | `docker exec <container> bun run mirror:init` |
| Clone | `bun run rebuild`, then `bun run mirror:init` |

`init` loads the lists, then the entries OFAC has removed from its own, then GLEIF, which takes hours and several GB of disk. To leave GLEIF out, set `SANCTIONS_INIT_SKIP_GLEIF=1`. That is enough to screen names and identifiers; the tools that resolve companies and trace ownership need GLEIF.

The command and the server look for the files in the same place, whatever directory they start in:

| Setting | Path of `sanctions.db` |
|:--|:--|
| `SANCTIONS_MIRROR_PATH` set | That path |
| Unset | `$XDG_DATA_HOME/sanctions-screening-mcp-server/sanctions.db`, or `~/.local/share/sanctions-screening-mcp-server/sanctions.db` when `XDG_DATA_HOME` is unset |
| Docker image | `/usr/src/app/data/sanctions.db`. Mount a volume at `/usr/src/app/data` so the data survives a new container |

Each command prints the path it uses.

### OFAC removals

`init` and `refresh`, the scheduled one included, read OFAC's change files for the entries it has removed since 26 September 2022: 546 publications on 2026-12-28, the first of which is a copy of the lists and is skipped. A first load can take 25–30 minutes. Explicit `HTTP 429` responses carrying a `Retry-After` header (delta-seconds or HTTP-date) are logged and waited out automatically within the 30-minute run limit; a run stops early only if a pause would reach or pass the 30-minute limit or after three consecutive rate-limit waits without progress, leaving unread files unmarked so the next `refresh` resumes from them in order. Each run continues where the last one stopped, newest files first, and later refreshes read only new files. If OFAC's archive fails, the lists stay current, the command prints a warning and still exits 0 when nothing else failed, and the next refresh tries again. `OFAC_CHANGES_URL` sets the archive's address.

### Newer EU regulations

After each `eu` harvest, `init` and `refresh`, the scheduled one included, ask the EU Publications Office (`EU_PUBLICATIONS_BASE_URL`) for the sanctions regulations published after the day of the file. A look-up that fails never fails the harvest: the regulations found before and the time of the last finished look-up are kept. `verify` reports them beside `eu`.

### Local file copies

`ca` loads from its default URL under both Bun (the Docker image included) and Node: under Bun, an `https:` `ECONNRESET` falls back to `node:https` within the same attempt. Because `node:https` does not read `HTTPS_PROXY`, environments behind an outbound proxy or restricted network can still use a saved file.

`CA_SANCTIONS_URL`, `CA_TERROR_URL`, `DHS_UFLPA_URL`, `FINCEN_SM_URL`, and `MDB_DEBARRED_URL` accept a `file:` address. For a local copy, `lastHarvestedAt` comes from the file's modification time (clamped at read time), `sanctions_list_sources` sets `fromLocalCopy: true` (`(from a local copy)` in formatted output, cleared on an HTTP harvest), and `mirror verify` prints `(local copy)`; no file path is ever exposed. Replace the file before each refresh: refreshing over an unchanged copy (same modification time and SHA-256) fails that list without modifying its stored entries, holds `sanctionsAsOf`, and emits the `behind` notice on screens and lookups until the file is replaced or switched back to HTTP.

## Commands

Run each as `mirror <command>` from npm, or `bun run mirror:<command>` in the image or a clone.

| Command | What it does |
|:--|:--|
| `init` | Loads everything in full. Safe to run again; an interrupted run starts over, except OFAC's removals, which resume. Stops after 8 hours |
| `refresh` | Reloads the lists, reads what OFAC has removed since, then applies the GLEIF changes published since the last load. Builds the GLEIF exact-name, typo, and address-place indexes if they are missing. Stops after 4 hours |
| `verify` | Reports what is loaded, how current each list is, and which lists failed last time. Loads nothing, but upgrades a mirror from an earlier release when it opens it |
| `seed` | Loads a few invented records for a smoke test. Refuses a mirror that holds real data |

`SANCTIONS_REFRESH_SKIP_GLEIF=1` limits a refresh to the lists and OFAC's removals, including the scheduled one. Keep it set if you never loaded GLEIF, since a refresh otherwise fails and asks for `init`.

A command exits with 0 when it worked, 1 when it failed, and 2 when it was mistyped. `verify` also exits with 1 when no lists have finished loading. Ctrl-C stops a load cleanly; pressing it twice ends it at once.

## Scheduled refresh

Over HTTP, the server refreshes itself on `SANCTIONS_REFRESH_CRON`, daily by default (`0 4 * * *`). The refresh runs in a separate process, and the server keeps answering while it does. No restart is needed afterwards.

The schedule never downloads GLEIF in full. When GLEIF needs `init`, or its reporting exceptions were never loaded, it logs that and leaves the data as it was.

Over stdio nothing is scheduled. Run `mirror refresh` yourself, for example from cron.

If another process is already refreshing the lists, `mirror refresh` fails without changing anything, and a scheduled refresh skips its turn.

## When a source fails

`mirror verify` and the `sanctions_list_sources` tool show which lists failed. Until a failed list is harvested again, results that cover it say so.

| What happened | State of the data | What to do |
|:--|:--|:--|
| One list failed during `refresh` | It keeps its old entries. The other lists and GLEIF are refreshed. The command exits with 1 | Run `refresh` again, or wait for the schedule |
| A BIS or State list failed | The six share one download, so a failed download fails all six. Their old entries stay | The same |
| An OFAC, EU, UK, UN, BIS, or State list failed during the first `init` | GLEIF still loads, but no list can be searched until all of these have loaded. The command exits with 1 | Run `refresh`, with `SANCTIONS_REFRESH_SKIP_GLEIF=1` if you skipped GLEIF |
| `eu_833`, `ca`, `ca_terror`, `dhs_uflpa`, `dod_1260h`, `fincen_sm`, or `mdb_debarred` failed during the first `init` | The other lists can be screened, and results name the missing one. The command exits with 1 | Run `refresh` again |
| The Publications Office named an older text of Regulation 833/2014 than the one stored: `eu_833: the newest text the version lookup names is dated 2026-11-27, older than the stored one, dated 2026-12-18, which is kept.` | `eu_833` keeps its entries and date, and results say it is behind. The command exits with 1 | Run `refresh` again later |
| A page, notice, or file of one of those seven changed its layout | The list keeps its old entries until a release reads the new layout. `sanctionsAsOf` does not move for any list, while each other list's `lastHarvestedAt` does | Upgrade the server when a release covers it |
| A local `file:` copy was unchanged during `refresh` | Its stored entries and `lastHarvestedAt` are untouched, `sanctionsAsOf` does not move, and screens and lookups report the list as behind. The command exits with 1 | Replace the saved file so its modification time or content changes, or switch the URL back to HTTP, then run `refresh` |
| OFAC's change archive could not be read, or hit its 30-minute or rate-limit stop | The lists are current. Explicit `HTTP 429` `Retry-After` pauses are waited out automatically up to the 30-minute limit, and rate-limited files stay unmarked. Screens and failed lookups over an OFAC list say that removals are missing or behind. The command still exits with 0 | Run `refresh` again to resume from unread files, or wait for the schedule |
| The log warns that a removal was withheld | The harvest crossed the 50% pruning guard (net shrinkage against the stored count for `eu_833`, `ca`, `ca_terror`, `dhs_uflpa`, `dod_1260h`, `fincen_sm`, and `mdb_debarred`; stale-ID share for the other eleven), so nothing was removed from it. It still counts as refreshed, and every result over it says that a match may be a party no longer listed (or, on a list whose entry IDs can change, an earlier copy under another ID) | Check the source URL and the document. If the delisting is real, [reload the lists](#reload-the-lists-from-nothing) |
| GLEIF failed part way | `leiAsOf` has not moved | Run `refresh` again; it starts from the same point |
| `refresh` says GLEIF cannot be caught up from delta files | GLEIF is unchanged. The last load is more than a month old, or was never recorded | Run `init` |
| The last refresh stays `in_progress` | One is running, or was killed | Run `refresh`; the next run that finishes clears it |

### Reload the lists from nothing

1. Stop the server.
2. Delete `sanctions.db` and the `-wal` and `-shm` files with the same name. Leave `sanctions.gleif.db`.
3. Run `init` with `SANCTIONS_INIT_SKIP_GLEIF=1`.

## Upgrading

After any upgrade, run `mirror refresh` once. The first start upgrades the files in place, which takes seconds. Fields that a new version reads from the lists arrive only with a refresh. A refresh without a failure covers every version below except where `init` is named.

**From 0.9.6 or earlier**, the first open of `sanctions.db` upgrades the mirror in place from stored `designation.payload` records, with no download: it rebuilds both identifier indexes (`v3:` to `v4:`), builds the published-address index (`designation_address`, `designation_address_fts`, and `designation_address_stamp`), and creates the compact-name indexes (`idx_name_compact` and `idx_ofac_removal_name_compact`). Run `refresh` once so `ofac_sdn`, `ofac_consolidated`, `eu`, and `un` populate published document dates (`issueDate`, `validFrom`, and `expirationDate`); until each is harvested again, results showing identifiers or whole records name those lists as potentially missing `document dates`.

**From 0.9.5 or earlier**, run `refresh` once. Until then `ca_terror` is not loaded, and results say `ca_terror has no stored entries, so it was not searched.` The mirror stays ready, and it opens without a reload. The first open rebuilds both identifier indexes from stored records, with no download; on a 48,555-row index the first lookup, open included, took about 1 s. Until each list is harvested again, lists harvested by 0.8.1 through 0.9.5 may also lack notes on identifiers (OFAC, UK, UN), remarks (OFAC), positions, titles, and entity types (UK), and titles (UN), and results name them. Nothing is known of newer EU regulations until the first `eu` harvest. To be able to [go back](#rolling-back), stop the server before that refresh and copy `sanctions.db`, with the `sanctions.db-wal` file beside it when that is not empty.

**From 0.9.2 or earlier**, the first open of `sanctions.db` rebuilds the sanctions name index and its `address_place` table in place from stored records, with no download. Run `refresh` once so GLEIF builds its `lei_address_place` index if GLEIF is loaded (until then company resolution still runs without address-place ranking); lists configured with a `file:` copy begin recording their `fromLocalCopy` fingerprint on that harvest.

**From 0.9.1 or earlier**, run `refresh` once. Until then the `eu_833`, `ca`, `ca_terror`, `dhs_uflpa`, `dod_1260h`, `fincen_sm`, and `mdb_debarred` lists and OFAC's removals are not loaded, and screens say so. The existing files open without a reload. To be able to [go back](#rolling-back), stop the server before that refresh and copy `sanctions.db`, with the `sanctions.db-wal` file beside it when that is not empty.

**From 0.8.2 or earlier**

- The default location has changed. It was `./data/sanctions.db`, relative to the directory the server started in. In a clone, set `SANCTIONS_MIRROR_PATH` to the old file, or stop the server and move `sanctions.db` and `sanctions.gleif.db`, with their `-wal` and `-shm` files, to the new location. Until then the tools fail as `mirror_not_ready`. The Docker image keeps its path.

**From 0.8.0 or earlier**, until the refresh:

- Records may lack marks on invalid documents (OFAC, EU), contact details, remarks, and functions (EU), low-quality alias marks (UK), and former-name marks, roles, and update dates (UN). Results name the lists concerned.

**From 0.7.1 or earlier**, until the refresh:

- OFAC records show no relationships.
- UK records have no update date, statement of reasons, parent companies, or subsidiaries.

**From 0.6.1 or earlier**, until the refresh:

- UK and UN names in their own script are not found.
- A UN reference number does not find the UK or EU entry that implements it.
- Harvest and document dates are missing.
- **Run `init` to load GLEIF entity status and successors for every company.** A refresh loads them only for companies that changed. Until then a record that reads `entityStatusLoaded: false` may have a successor that is not shown.

**From 0.5.1 or earlier**, until the refresh:

- The six BIS and State lists are empty, although the server reports that it is ready. Results say they were not searched.

**From 0.5.0 or earlier**, until a refresh that includes GLEIF:

- Company search misses some misspelled names. A mirror from 0.4.0 can also miss an exact match on a very common name.

**From 0.4.0 or earlier**, until the refresh:

- Records have no features or legal basis, some OFAC designation dates are wrong, and looking up `N/A` as an identifier can return a match.

**From 0.3.0 or earlier**, run `init` instead of `refresh`. Until then:

- GLEIF is never refreshed.
- Company search covers legal names only, and says so.
- Traces read a parent that is not published as `unknown`.

## Rolling back

An earlier release opens a mirror this one wrote, ignoring OFAC's removals and the published-address index (`designation_address`, `designation_address_fts`, `designation_address_stamp`). The five document-date columns on the identifier tables are nullable, and SQLite maintains the compact-name indexes across rollbacks, so returning to this release rebuilds any drifted identifier or address index in place on open. Four things need attention:

- **Lists the earlier release does not know.** 0.9.1 and earlier fail every request whose answer holds an entry of `eu_833`, `ca`, `dhs_uflpa`, `dod_1260h`, `fincen_sm`, or `mdb_debarred`: the tool returns an output schema error. Its own `refresh` does not remove those entries. 0.9.5 and earlier fail the same way on an entry of `ca_terror`, and their own `refresh` does not remove those either. The remedy for both is the same: stop the server and delete `sanctions.db` with the `-wal` and `-shm` files beside it. Then put back the copy made before the upgrade, with its `-wal` file if you copied one, or [reload the lists](#reload-the-lists-from-nothing) with the earlier release.
- **Location.** 0.8.2 and earlier look in `./data/sanctions.db`, so set `SANCTIONS_MIRROR_PATH` before you go back.
- **Two releases on one file.** Each can rebuild the indexes the other built, which is slow. A server on 0.8.1 or earlier does not notice, and can miss identifier matches until it restarts. Run one release at a time.
- **Data the earlier release refreshes.** It stores only the fields it knows.

When you return to this release:

| The earlier release refreshed | Run | Until then |
|:--|:--|:--|
| Lists | `refresh` | Results name the lists that may lack fields. After 0.6.1 or earlier, harvest dates are missing and a UN reference number can miss its UK or EU entry |
| GLEIF, from 0.4.0 to 0.6.1 | `init` | Entity status and successors may be missing |
| GLEIF, with 0.3.0 or earlier | `init` | Company search covers legal names only |

## Resource use

The large sources are read as streams, so memory use does not grow with their size. The documents behind `eu_833`, `ca`, `ca_terror`, `dhs_uflpa`, `dod_1260h`, `fincen_sm`, and `mdb_debarred`, 11 MB at most each, are read whole.

| Source | Size |
|:--|:--|
| OFAC, EU, UK, and UN lists | About 170 MB of XML |
| BIS and State lists | One JSON file per run. Its records are written to a temporary directory and removed afterwards |
| OFAC change files | One per publication, read once |
| `sanctions.db` | About 160 MB |
| GLEIF companies | About 3.5 million; 1.1 GB compressed |
| GLEIF company names | About 4 million; the index takes about 0.8 GB |
| GLEIF reporting exceptions | About 6.6 million; about 525 MiB on disk |

The company and exception counts and the download size are from 2026-12-25. The two GLEIF disk sizes were measured in September 2026.
