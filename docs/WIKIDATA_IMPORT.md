# Runbook: Wikidata import for the empire story (#17)

Script: [`scripts/maintenance/import-wikidata-story.js`](../scripts/maintenance/import-wikidata-story.js)
(its header comment is the full specification; tests:
[`server/tests/unit/import-wikidata-story.test.js`](../server/tests/unit/import-wikidata-story.test.js),
in-memory DynamoDB client and recorded Wikidata answers only).

## What it does

For every ruler of the metadata entry `ruler` it looks up the Wikidata item of the
ruler's English Wikipedia article (`data[id][2]`) and takes from Wikidata

- **people**: humans (P31 Q5) who are citizens (P27) of the ruler's item, with a
  picture (P18), a birth year (P569) and the coordinates of their birthplace
  (P19 → P625); the year of death (P570) when Wikidata has one;
- **battles**: instances of battle (Q178561 or a subclass) with the ruler's item as
  participant (P710), with a date (P585, else P580) and coordinates (P625); a picture
  when there is one.

It then writes each selected item as a marker and links it to the ruler, so
`GET /v1/metadata/links/getLinked?source=1:ae|ruler|<id>` lists it for the story
header in the Ruler tab of the chronas.org drawer.

## The rules (decided 2026-12-16)

- New markers have the **new types `wp` (person) and `wb` (battle)**, top-level
  `origin: "wikidata"`, `wd: "<QID>"`, `name`, `wiki` (= `_id`, the English article
  title with underscores), `year` (birth or battle year), `end` (year of death),
  `coo`, `img`, `ln` and `data.source: "wikidata"`.
- `/v1/markers` without `types` never asks for `wp`/`wb` (`ALL_MARKER_TYPES` in
  `server/models/dynamo/marker.dynamo.js`; they are `OPT_IN_MARKER_TYPES`), so the map
  of chronas.org stays as it is. **Never add `wp`/`wb` to `ALL_MARKER_TYPES`.**
- getLinked passes on, per linked marker, the additive fields `ln` (language code →
  name, only the 18 app languages ar ca de el en es fr hi it ja nl pl pt ru sv tr vi
  zh, at most 200 characters each), `end`, `wd`, `origin` and `img`. Not `names`:
  markers use `names` for the name list of a city.
- A marker that exists already (same `_id`) is only **completed**: it gets those of
  `ln`, `end`, `wd`, `img`, `coo` it lacks (`coo` also when it is not a pair). The
  import never sets `year`, `type` or `origin` of an existing marker. A marker whose
  `wd` names another item is a conflict: no field, no link.
- **Pictures from Wikimedia only**: the Commons file of P18 as its
  `https://upload.wikimedia.org/...` address. A person needs a picture; a battle may
  have none.
- The year lies within the ruler's lifetime (first to last year of
  `a_ruler_<id>`); a ruler without influence years is skipped. Every item needs an
  English Wikipedia article.
- **At most 60 people and, counted separately, 60 battles per ruler**, the best known
  first (number of sitelinks, ties by the lower Q number).
- An item that is both a person and a battle, and an English article that two items
  name, are left out ("ambiguous"), never guessed.
- A ruler links a marker with type `b` (map and media) both ways, unless it links it
  already in any type.
- `wp` and `wb` appear as counts in `/v1/statistics` after its next refresh
  (accepted).
- No new tables, no new infrastructure. The script reads with BatchGet/GetItem only,
  never a Scan.

## Before

1. **One shell for the whole import**, in a clean checkout of `origin/master` (the
   commit that is live, see 2.). Every command below goes through these functions.
   Each check below fails with a non-zero exit (and prints `OK` when it passes): stop
   at the first that fails.

   ```bash
   # Production only: eu-west-1, the profile chronas-prod, and none of the overrides
   # the DynamoDB client honours (DYNAMODB_ENDPOINT, DYNAMODB_TABLE_PREFIX, `region`,
   # key variables of another account).
   prod() {
     env -u DYNAMODB_ENDPOINT -u DYNAMODB_TABLE_PREFIX -u region -u AWS_DEFAULT_REGION \
       -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u AWS_SESSION_TOKEN \
       AWS_PROFILE=chronas-prod AWS_REGION=eu-west-1 "$@"
   }
   # One Wikidata cache that survives a reboot, for the dry run and the write run.
   CACHE="$HOME/history-map-import/wikidata"
   imp() { prod node scripts/maintenance/import-wikidata-story.js --cache-dir "$CACHE" "$@"; }
   # Fails on 4xx/5xx and on a network error (curl -s alone does not).
   api() { curl --fail-with-body --show-error --silent "https://api.chronas.org/v1/$1"; }
   CHECK=reports/wikidata-check; mkdir -p "$CHECK"

   # The account is production.
   test "$(prod aws sts get-caller-identity --query Account --output text)" = 937826731833 && echo OK
   ```

2. **The API of this change is live.** The import needs the API code that knows `wp`/`wb`:
   the code before it answers `wp`/`wb` markers to `/v1/markers` requests without a
   year (a Scan of all types) and passes none of the new fields to getLinked. Before
   the import no `wp`/`wb` marker exists, so no HTTP answer can tell the two versions
   apart: check the deployed commit.

   ```bash
   git fetch origin
   LIVE=$(api version | jq -er '.commit | select(test("^[0-9a-f]{7}$"))')
   # the live commit is origin/master, and origin/master is this checkout
   test "$LIVE" = "$(git rev-parse origin/master | cut -c1-7)" && echo OK
   test "$(git rev-parse HEAD)" = "$(git rev-parse origin/master)" && echo OK
   # it has the no-year filter and the opt-in types
   git grep -qF "OPT_IN_MARKER_TYPES.includes(m.type)" "$LIVE" -- server/models/dynamo/marker.dynamo.js && echo OK
   git grep -qF "export const OPT_IN_MARKER_TYPES = ['wp', 'wb']" "$LIVE" -- server/models/dynamo/marker.dynamo.js && echo OK
   # a request without a year reads at most 4 items per result: wp/wb neither take the
   # place of other markers nor make it read the whole table
   git grep -qF "export const SCAN_ITEMS_PER_RESULT = 4" "$LIVE" -- server/models/dynamo/marker.dynamo.js && echo OK
   ```

   `deploy-prod.yml` must be green for that commit (it rolls back a failed deploy, and
   then `/v1/version` shows the commit before).
3. Save the answers to compare afterwards (`jq -e` prints `true`, and fails when the
   answer is not as expected):

   ```bash
   # the map: the markers of a year, none of them wp/wb
   api 'markers?year=1805' > "$CHECK/before-1805.json"
   jq -e 'type == "array" and length > 0
          and ([.. | objects | select(.type == "wp" or .type == "wb")] | length == 0)' "$CHECK/before-1805.json"
   # what a sample ruler links today
   api 'metadata/links/getLinked?source=1:ae%7Cruler%7CARA' > "$CHECK/before-ARA.json"
   jq -e '(.map | type == "array") and (.media | type == "array")' "$CHECK/before-ARA.json"
   ```

4. **Dry run of a sample**, then of every ruler (nothing is written; the report goes
   to the gitignored `reports/<timestamp>-import-wikidata-story.json`):

   ```bash
   imp --ruler ARA --ruler CAS
   imp --all          # every ruler; --all prints every entry, not the first 20 of each list
   REPORT=$(ls -t reports/*-import-wikidata-story.json | head -1)
   ```

   The Wikidata answers are kept in `$CACHE`, one file per query, so a second run
   sends no query again. The write run (`--apply`) and `--offline` send **no** query:
   a query whose answer is not in the cache, or a cache file that holds another query
   than its name stands for, stops the run before anything is written. The write run
   takes the report you checked (`--approved "$REPORT"`) and writes nothing unless
   its own plan (creates, completes, links) is exactly that report's; when the tables
   or the cache changed since, do the dry run again and check that one. Delete the
   folder for fresh data. The first full run takes a while (at most one query per
   second).

5. Check the dry run:
   - the counts lines: `Rulers`, `Candidates`, `Selected`, `Create` (wp/wb),
     `Complete` (conflicts), `Links to add`, `Ambiguous`. `Link items over 300000
     bytes` must say `0 over 390000` (the write mode refuses anything else);
   - a sample of rulers in the report, e.g.
     `jq '.rulers[] | select(.id == "ARA")' "$REPORT"` and
     `jq '[.rulers[] | select(.selected > 0)] | length' "$REPORT"`;
     look at the people and battles of two or three rulers you know (`.creates`,
     `.completes`, `.links`);
   - **existing markers that get coordinates.** They keep their type and year, so
     with a coordinate they may show on today's map at that place. The dry run lists
     each of them (`Existing markers that get coordinates`); the same from the report:

     ```bash
     jq '[.completes[] | select(.fields | index("coo"))
          | {_id, type, year, before: .cooBefore, coo: .add.coo}]' "$REPORT"
     ```

     Apply only when this list is empty or you checked **every** entry (the place
     fits that marker and its year). If one is wrong, do not apply: give the marker
     its right `coo` in Chronas first (the import leaves a marker with a coordinate
     pair alone) or correct the item in Wikidata and delete `$CACHE`, then do the dry
     run again;
   - **existing markers matched by their title alone.** An existing marker without
     this `wd` is taken as the Wikidata item because its `_id` is the item's English
     article title; it gets the `wd`, the missing fields and the link. A renamed or
     reused article, or an old marker of another entity, would be claimed wrongly.
     One whose year lies outside the item's years (give or take one; a person
     without a known death: up to 120 years after the birth) is a conflict already.
     The dry run lists every other one in full (`Existing markers matched by their
     title alone`, with its name and year beside Wikidata's); the same from the report:

     ```bash
     jq '[.completes[] | select(.review) | {_id, type, year, name: .review.name, wd,
          wikidata: .review.wikidataName, from: .review.wikidataYear, to: .review.wikidataEnd, fields}]' "$REPORT"
     ```

     Apply only when you checked **every** entry. For a wrong one, give the marker its
     right `wd` in Chronas first (the import then leaves it as a conflict), then do the
     dry run again;
   - `Several values in Wikidata`: items with several birth or death years, places or
     pictures. A new marker takes the lowest year and year of death and the first
     coordinate and picture in sort order; an existing marker gets none of these
     fields. Look at a sample (`jq '[.creates[] | select(.multi)] | length' "$REPORT"`);
   - `Conflicts` and `Ambiguous` are left out; nothing to do unless they look wrong.

## Apply

```bash
imp --apply --confirm --approved "$REPORT"
```

`--apply` without `--confirm` or without `--approved` is refused before anything is
read. The run does the dry run again (from the cache only, see above), refuses to write
anything unless its plan is the one of `$REPORT`, then:

1. reads every links item it will change again (ConsistentRead) and writes the
   backup `infra/backups/<timestamp>-import-wikidata-story-backup.json` (0600,
   gitignored; `EDGE_BACKUP_DIR` replaces the folder), then reads it back as
   `--revert` would. The backup is written to a temporary file, fsynced, linked into
   place and its folder fsynced, so it survives a crash of the machine. Next to it the
   journal `<backup>.journal` records each write before it is sent and after its
   answer (fsynced per line); `--revert` undoes only what it shows as written. Without
   a backup and a journal it writes nothing;
2. puts each new marker with `attribute_not_exists(_id)` (never overwrites);
3. completes existing markers with one conditional UpdateItem each (only fields
   still absent, `wd` still the planned one);
4. writes each marker's links item once, then each ruler's once per part of 99 markers,
   each write after a consistent read of the item and on the condition that it is
   unchanged since the backup (every attribute, both lists compared in
   full). Each marker's item is written in one transaction with the check that the
   marker still exists with the `wd` it was written or read with; each ruler's item
   in transactions with the same checks of the markers it adds (99 a time), so the
   ruler never names a marker that is gone or has another `wd`;
5. invalidates `/v1/markers*` and `/v1/metadata*` on CloudFront `E1KTIK2H0W8J2Q`
   (`--distribution-id <id>` or `CLOUDFRONT_DISTRIBUTION_ID` for another), also after
   a run that stopped at an error. It prints `invalidation <id>`.

It then writes its report (`"dryRun": false`) with what it did in `.apply`: `backup`,
`journal`, the counts, `skipped`, `already`, the links it wrote (`writtenLinks`), the
links item writes it sent (`linkWrites`), `error`, `unfinished` and `ok`, also for a
refused or stopped run. It prints `Revert with: --revert <backup> --confirm`; **keep
every backup file and its journal**. `ok` is true only when this run made every write of
the approved plan: a write it skipped (a marker that appeared or changed since it was
read, a links item that changed) or found made already (a retry after a lost answer, or
another writer first; the revert leaves it) makes `ok` false, the run exits with 1 and
`unfinished` says how many. Check each of `.apply.skipped` and `.apply.already` in the
table before going on: a later dry run lists a skipped marker as a conflict, not as a
create, so its counts alone do not show it. A stopped run is continued with a new dry
run, checked and approved, then the write run again: that dry run finds what was
written. Each run writes a backup and journal of its own (see Undo).

```bash
APPLIED=$(ls -t reports/*-import-wikidata-story.json | head -1)
jq -e '.dryRun == false and .apply.ok == true and .apply.error == null
       and .apply.skipped == [] and .apply.already == []' "$APPLIED"
```

## After

First wait until CloudFront has completed the invalidation (until then it may answer
the cached responses of before the import, which would pass the map checks for the
wrong reason):

```bash
prod aws cloudfront wait invalidation-completed --distribution-id E1KTIK2H0W8J2Q --id <invalidation id>
```

```bash
# a dry run again (the same cache, no query): Create 0, Links to add 0, every complete unchanged
imp --offline
jq -e '.counts | .create == 0 and .links == 0 and .complete == 0' "$(ls -t reports/*-import-wikidata-story.json | head -1)"

# the map unchanged: the same markers as before, and 0 wp/wb
api 'markers?year=1805' > "$CHECK/after-1805.json"
jq -e 'type == "array" and length > 0
       and ([.. | objects | select(.type == "wp" or .type == "wb")] | length == 0)' "$CHECK/after-1805.json"
diff <(jq -S '[.[]._id] | sort' "$CHECK/before-1805.json") <(jq -S '[.[]._id] | sort' "$CHECK/after-1805.json") && echo OK
# (a difference may only be markers of the reviewed coordinates list, or edits made meanwhile)

# the request without a year (the one the old code answered with wp/wb): none of them,
# and as many other markers as before (the wp/wb markers it reads past do not count)
api 'markers?limit=10000' | jq -e 'type == "array" and length == 10000
       and ([.. | objects | select(.type == "wp" or .type == "wb")] | length == 0)'

# the sample ruler serves every link the apply runs wrote for it (.apply.writtenLinks of
# every report of an apply run; leave out the reports of an import you reverted)
api 'metadata/links/getLinked?source=1:ae%7Cruler%7CARA' > "$CHECK/after-ARA.json"
jq -s '[.[] | select(.dryRun == false) | .apply.writtenLinks[]? | select(.source == "1:ae|ruler|ARA") | .target[2:]] | unique' \
  reports/*-import-wikidata-story.json > "$CHECK/written-ARA.json"
jq -en --slurpfile written "$CHECK/written-ARA.json" '$written[0] | length > 0'
jq -e --slurpfile written "$CHECK/written-ARA.json" '($written[0] - [(.map + .media)[] | .properties.w]) | length == 0' "$CHECK/after-ARA.json"
# with the new fields
jq -e '[(.map + .media)[] | .properties | select(.origin == "wikidata")] | unique_by(.w) | .[:3]
       | map({n, w, y, t, end, wd, origin, img, ln: ((.ln // {}) | keys)})
       | (length > 0) and all(.[]; (.wd | test("^Q[0-9]+$")) and (.t == "wp" or .t == "wb"))' \
  "$CHECK/after-ARA.json"

# the new types are there when asked for, in the year of a marker an apply run created
# (take another if the run printed that one as skipped)
YEAR=$(jq -se '[.[] | select(.dryRun == false and .apply.created > 0) | .creates[].marker.year][0] // error("no marker created")' \
  reports/*-import-wikidata-story.json)
api "markers?types=wp,wb&year=$YEAR" | jq -e 'type == "array" and length > 0'
```

chronas.org calls getLinked only for epics (`1:e_...`), so before the frontend's story
change the site looks the same. The DynamoDB read alarms may fire during the run.

## Undo

Every run (also a continuation of a stopped one) has its own backup and journal, and
the journal names only what that run wrote. Revert **every** backup of the import, the
latest first:

```bash
ls -r infra/backups/*-import-wikidata-story-backup.json          # newest first
jq '{creates: (.creates | length), completes: (.completes | length), addLinks: (.addLinks | length)}' \
  infra/backups/<timestamp>-import-wikidata-story-backup.json
grep -c '"outcome":"written"' infra/backups/<timestamp>-import-wikidata-story-backup.journal
imp --revert infra/backups/<newest>-import-wikidata-story-backup.json --confirm
# then the next older one, down to the first run's
```

There is no revert dry run (`--revert` without `--confirm` is refused); the `jq` and
`grep` lines show what a backup plans and how many writes its journal shows. The
revert checks the whole backup and that everything its journal names is in the
backup, then undoes only what the journal shows as written by that run: each link
entry it wrote while it still has type `b` (an entry the item had before gets its old
type back), each field it set while it still has the imported value, and each marker
it created while it is exactly as created and its own links item is empty. The delete
returns the marker as it was; when an attribute or a link was added between the check
and the delete, the marker is put back as it was and listed. After all deletes it reads
the links item of each deleted marker once more and puts back (and lists) one a link
was added to meanwhile. A link added after that last check names a marker that is gone,
as an API link to any missing id can; getLinked leaves it out, and only the write
freeze below prevents it. A write that another
writer had made first (`already`), or one the run sent without seeing its answer (a
stop), is never undone: it is listed to check by hand, and a link entry of the latter
that the item holds keeps the new marker it names. A one-sided link that only another
item holds is not seen; getLinked leaves out a marker that is gone. What it leaves is
listed. It invalidates as the write mode. Afterwards a dry run shows the plan of
before the import again.

No one else should write to the markers or links (Chronas admin edits) during the
write run and the revert: the conditions catch a change in the moment of a write, but a
value someone sets to exactly the imported one after the import wrote it cannot be told
apart from it.

A backup is trusted input: its checks (also that no marker or link is listed twice)
catch a damaged or edited file, they do not authenticate it. Revert only the files the
write runs wrote, unchanged.

## Cost (eu-west-1, on demand)

From the code: 1,777 rulers (scan of 2026-11-20) × (60 + 60) = at most **213,240
entries**. A complete new marker (18 names, a long Commons file name) measures about
0.7 KB, so under the 1 KB of a write unit.

| Per new entry | Writes | Reads |
| --- | --- | --- |
| Marker put, `chronas-markers` | 1 WRU | |
| The same item in `GSI-TypeYear` (projects all attributes; `type` and `year` set) | 1 WRU | |
| The marker's links item, written once in a transaction | 2 WRU | 2 × 1 RRU (ConsistentRead: backup, before the write) |
| The check of the marker in that transaction (ConditionCheck) | 2 WRU | |
| The check of the marker in the transaction of its ruler's links item | 2 WRU | |
| The dry run's BatchGet of the marker (`findByIdsComplete`: ConsistentRead) | | 1 RRU |

A completed marker costs about the same (UpdateItem on the larger of before/after,
plus its `GSI-TypeYear` copy). Each ruler's links item is written in transactions of
up to 99 markers: 2 WRU per KB for each part (600 at 300 KB), plus one consistent read
of 1 RRU per 4 KB for the backup and one more before each part (a ruler that adds 100
to 120 markers has two parts, so three reads; a part retried after a failed marker check
is read once more). For 1,777 rulers that is some 20,000–60,000 units.

- **Once**: about 1.75 million WRU and 0.66 million RRU at about $0.71 and $0.14 per
  million: **about $1.35** (up to about $1.80 if the entries average over 1 KB). The
  transactions that tie each links item to the checks of its markers double the cost
  of those writes and add the checks (about $0.90 of it). The formula below the list
  gives the number for the dry run's counts.
- **A dry run** alone: about 0.2 million RRU (one strongly consistent read per marker),
  about 3 cents.
- **A revert**: about as much as the write run without the transactions, plus the last
  check's consistent read of each deleted marker's links item (about 0.2 million RRU,
  3 cents): about $0.60.
- **Storage**: about 1.8 KB per entry (marker, its GSI copy, its links item, the
  ruler's entry, with DynamoDB's 100 bytes per item): about 0.4 GB, **about $0.11 a
  month** at $0.283 per GB-month, plus PITR (enabled on every table) on the table
  size, about $0.04 a month.
- CloudFront: two invalidation paths per run (the first 1,000 paths a month are
  free). Wikidata: free.
- Afterwards, an uncached getLinked of a ruler reads up to 120 more markers in its
  BatchGet (about 60 RRU); CloudFront keeps the answer up to 7 days.
- A `/v1/markers` request without a year and without `types` reads on past the
  `wp`/`wb` markers until it has its `limit` of other markers, but never more than 4
  items per result asked for (at least 1,000; `SCAN_ITEMS_PER_RESULT` in
  `server/models/dynamo/marker.dynamo.js`): with about 213,000 of them next to 113,000
  others, `limit=10000` reads about 29,000 items (some 15 MB, about 1,900 RRU,
  $0.0003) instead of 10,000, and at most 40,000 (about 2,600 RRU) when the others
  are not found. CloudFront caches the answer, but every new query string is a miss.
  Should `wp`/`wb` ever outnumber the other markers more than three to one, such a
  request may answer fewer than `limit` (the check below "After" shows it); raise the
  factor then.

Prices as listed for eu-west-1 (on demand, Standard table class); check
<https://aws.amazon.com/dynamodb/pricing/on-demand/> before the run. The dry run's
counts and sizes give the real numbers for this estimate (`Create`, changed
`Complete`, the `marker links items`, the `ruler links items to write` and their
`parts`, and the `Sizes` line); the write run's summary and `.apply.linkAttempts` give
the links item writes it actually sent:

- WRU ≈ 2 × ⌈new marker KB⌉ per new marker (table and `GSI-TypeYear`; `createBytes` /
  `Create` is the average) + 2 × each changed `Complete` + 4 × `marker links items`
  (a transaction of 2 for the item of up to 1 KB and 2 for the check) + per
  `ruler links item` 2 × its KB for each of its parts of 99 markers, each part a
  transaction, plus 2 per marker it adds (the checks);
- RRU ≈ 2 × `marker links items` + `ruler links items` + `parts` consistent reads of
  1 RRU per 4 KB each (one read for the backup and one per write attempt; a retry
  after a failed marker check adds one), plus 1 per marker read by the dry run.

With 213,240 new markers of about 0.7 KB, each linked from one ruler, that is about
0.43 million WRU for the markers, 0.85 million for their links items, 0.43 million
for the checks in the rulers' transactions and some 20,000–60,000 for the rulers'
items: about **1.75 million WRU and 0.66 million RRU, about $1.35**. Markers that
several rulers share need fewer marker links items; markers or links items over 1 KB
(18 long names) need more units each.
