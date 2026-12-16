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

1. **The API of this change is live.** The import needs the API code that knows `wp`/`wb`
   (merged to `master`, `deploy-prod.yml` green, `curl -s https://api.chronas.org/v1/version`
   shows the version of that deploy). The code before it answers `wp`/`wb` markers to
   `/v1/markers` requests without a year (a Scan of all types) and passes none of
   the new fields to getLinked.
2. Credentials for `chronas-prod`; the tables are in eu-west-1: in a shell whose
   `AWS_REGION` names another region, prefix every command with `AWS_REGION=eu-west-1`.
3. Note the numbers to compare afterwards:

   ```bash
   # the map: number of markers of a year, and no wp/wb among them (expect 0)
   curl -s 'https://api.chronas.org/v1/markers?year=1805' | jq 'length'
   curl -s 'https://api.chronas.org/v1/markers?year=1805' \
     | jq '[.. | objects | select(.type == "wp" or .type == "wb")] | length'
   # what a sample ruler links today
   curl -s 'https://api.chronas.org/v1/metadata/links/getLinked?source=1:ae%7Cruler%7CARA' \
     | jq '{map: (.map | length), media: (.media | length)}'
   ```

4. **Dry run of a sample**, then of every ruler (nothing is written; the report goes
   to the gitignored `reports/<timestamp>-import-wikidata-story.json`):

   ```bash
   AWS_PROFILE=chronas-prod node scripts/maintenance/import-wikidata-story.js --ruler ARA --ruler CAS
   AWS_PROFILE=chronas-prod node scripts/maintenance/import-wikidata-story.js
   AWS_PROFILE=chronas-prod node scripts/maintenance/import-wikidata-story.js --all   # every entry, not the first 20
   ```

   The Wikidata answers are kept in `<os tmpdir>/history-map-import/wikidata`
   (`--cache-dir <dir>` for another folder), so a second run sends no query again and
   the write run uses the same data as the dry run you checked. Delete the folder for
   fresh data. The first full run takes a while (at most one query per second).

5. Check the dry run:
   - the counts lines: `Rulers`, `Candidates`, `Selected`, `Create` (wp/wb),
     `Complete` (conflicts), `Links to add`, `Ambiguous`. `Link items over 300000
     bytes` must say `0 over 390000` (the write mode refuses anything else);
   - a sample of rulers in the report, e.g.
     `jq '.rulers[] | select(.id == "ARA")' reports/<file>.json` and
     `jq '[.rulers[] | select(.selected > 0)] | length' reports/<file>.json`;
     look at the people and battles of two or three rulers you know (`.creates`,
     `.completes`, `.links`);
   - existing markers that get coordinates (they may then show on the map at
     their place):
     `jq '[.completes[] | select(.fields | index("coo"))] | length' reports/<file>.json`;
   - `Conflicts` and `Ambiguous` are left out; nothing to do unless they look wrong.

## Apply

```bash
AWS_PROFILE=chronas-prod node scripts/maintenance/import-wikidata-story.js --apply --confirm
```

`--apply` without `--confirm` is refused before anything is read. The run does the dry
run again, writes its report, then:

1. reads every links item it will change again (ConsistentRead) and writes the
   backup `infra/backups/<timestamp>-import-wikidata-story-backup.json` (0600,
   gitignored; `EDGE_BACKUP_DIR` replaces the folder). Without a backup it writes
   nothing;
2. puts each new marker with `attribute_not_exists(_id)` (never overwrites);
3. completes existing markers with one conditional UpdateItem each (only fields
   still absent, `wd` still the planned one);
4. writes each marker's links item, then each ruler's, once each, on the condition
   that it is unchanged since the backup;
5. invalidates `/v1/markers*` and `/v1/metadata*` on CloudFront `E1KTIK2H0W8J2Q`
   (`--distribution-id <id>` or `CLOUDFRONT_DISTRIBUTION_ID` for another), also after
   a run that stopped at an error.

It prints `Revert with: --revert <backup> --confirm`; keep that file. Anything skipped
(a marker that appeared or changed since it was read) is reported. A stopped run is
continued by running the same command again: the next dry run finds what was written.

## After

```bash
# a dry run again (the same cache): Create 0, Links to add 0, every complete unchanged
AWS_PROFILE=chronas-prod node scripts/maintenance/import-wikidata-story.js

# the map unchanged: the same number as before, and 0 wp/wb
curl -s 'https://api.chronas.org/v1/markers?year=1805' | jq 'length'
curl -s 'https://api.chronas.org/v1/markers?year=1805' \
  | jq '[.. | objects | select(.type == "wp" or .type == "wb")] | length'

# the sample ruler links the new entries, with the new fields
curl -s 'https://api.chronas.org/v1/metadata/links/getLinked?source=1:ae%7Cruler%7CARA' \
  | jq '[(.map + .media)[] | .properties | select(.origin == "wikidata")] | unique_by(.w) | length'
curl -s 'https://api.chronas.org/v1/metadata/links/getLinked?source=1:ae%7Cruler%7CARA' \
  | jq '[(.map + .media)[] | .properties | select(.wd)] | unique_by(.w) | .[:3]
        | map({n, w, y, t, end, wd, origin, img, ln: (.ln | keys)})'

# the new types are there when asked for
curl -s 'https://api.chronas.org/v1/markers?types=wp,wb&year=1805' | jq 'length'
```

The invalidation needs 10–100 s after the script ends. chronas.org calls getLinked
only for epics (`1:e_...`), so before the frontend's story change the site looks the
same. The DynamoDB read alarms may fire during the run.

## Undo

```bash
jq '{creates: (.creates | length), completes: (.completes | length), addLinks: (.addLinks | length)}' \
  infra/backups/<timestamp>-import-wikidata-story-backup.json
AWS_PROFILE=chronas-prod node scripts/maintenance/import-wikidata-story.js \
  --revert infra/backups/<timestamp>-import-wikidata-story-backup.json --confirm
```

There is no revert dry run (`--revert` without `--confirm` is refused); the `jq` line
shows what the backup names. The revert checks the whole backup first, then removes
each link side it added while it still has type `b` (an entry the item had before gets
its old type back), each added field while it still has the imported value, and each
new marker while it is exactly as created and no link names it. What it leaves is
listed. Use the backup of the **first** run of an import that stopped and was
continued: it names what the later runs wrote too. It invalidates as the write mode.
Afterwards a dry run shows the plan of before the import again.

## Cost (eu-west-1, on demand)

From the code: 1,777 rulers (scan of 2026-11-20) × (60 + 60) = at most **213,240
entries**. A complete new marker (18 names, a long Commons file name) measures about
0.7 KB, so under the 1 KB of a write unit.

| Per new entry | Writes | Reads |
| --- | --- | --- |
| Marker put, `chronas-markers` | 1 WRU | |
| The same item in `GSI-TypeYear` (projects all attributes; `type` and `year` set) | 1 WRU | |
| The marker's links item, written once | 1 WRU | 2 × 1 RRU (ConsistentRead: backup, before the write) |
| The dry run's BatchGet of the marker | | 0.5 RRU |

A completed marker costs about the same (UpdateItem on the larger of before/after,
plus its `GSI-TypeYear` copy). Each ruler's links item is written once: 1 WRU per KB
(300 at 300 KB), plus two consistent reads of 1 RRU per 4 KB. For 1,777 rulers that is
some 10,000–30,000 units.

- **Once**: about 0.66 million WRU and 0.55 million RRU at about $0.71 and $0.14 per
  million: **about $0.55** (up to about $0.85 if the entries average over 1 KB). The
  earlier estimate of $0.30 left out the GSI copy and the markers' links items.
- **A dry run** alone: about 0.1 million RRU, about 2 cents.
- **A revert**: about as much as the write run.
- **Storage**: about 1.8 KB per entry (marker, its GSI copy, its links item, the
  ruler's entry, with DynamoDB's 100 bytes per item): about 0.4 GB, **about $0.11 a
  month** at $0.283 per GB-month, plus PITR (enabled on every table) on the table
  size, about $0.04 a month.
- CloudFront: two invalidation paths per run (the first 1,000 paths a month are
  free). Wikidata: free.
- Afterwards, an uncached getLinked of a ruler reads up to 120 more markers in its
  BatchGet (about 60 RRU); CloudFront keeps the answer up to 7 days.

Prices as listed for eu-west-1 (on demand, Standard table class); check
<https://aws.amazon.com/dynamodb/pricing/on-demand/> before the run. The dry run's
counts give the real numbers: WRU ≈ 3 × (`Create` + changed `Complete`) + Σ ruler
item KB.
