# Chronas API Postman Tests

`chronas-enhanced.postman_collection.json` is the check the deploy workflow
runs against production after every deploy. A failed assertion rolls the
deploy back, so the collection itself is tested before anything is deployed.

## What it covers

165 requests, 909 assertions (2026-12-11):

- **55 of the 56 endpoints** the API registers (method × route), each with a
  request its own code answers. The one left out on purpose is
  `POST /v1/statistics/refresh` (it scans four tables and rewrites
  `statistics.json`); only its token check is called.
- **Every admin-only endpoint without a token** (401), and with a token that
  is malformed, signed with another secret, unsigned (`alg: none`) or changed
  after signing.
- The requests chronas.org sends (areas by year, markers by year and type,
  the init metadata, linked items), with lower bounds on the real sizes.
- The parameter checks (400), missing items (404), retired APIs (410), CORS
  (also that a response read from another origin has no CORS headers and is
  never cached), and a malformed JSON body (400 with the security and CORS
  headers).
- **Admin writes** on sandbox items: create, read, update, rename, link and
  delete, for markers, metadata and areas. A second create of `test_marker`
  is refused and leaves the first version; a link with a type is read back
  through `getLinked` and is gone after `removeLink`; the area year is sent
  as a string and as a number.
- On every response: no 5xx, `Cache-Control` is `no-store` or a public GET,
  the security headers are set, no stack trace is sent.

Run by the collection on this machine, the API's code is covered to 78% of
statements, 72% of branches and 70% of functions
(`npm run test:postman:coverage`). What it cannot reach: 5xx paths, the edge
invalidation and the Parameter Store read (production only), the statistics
refresh, and moving links in an area replace (no request links a sandbox
item to a replaced entity).

## Running

```sh
npm run test:postman:local      # against the API on this machine (dynalite), with the gate checks
npm run test:postman:coverage   # the same, plus the code coverage of the run
npm run test:postman:prod       # against production; needs API_SMOKE_PASSWORD
npm run test:postman:dev        # against the dev environment
```

The local run needs no AWS access:
[`server/tests/helpers/postman-local.js`](../server/tests/helpers/postman-local.js)
seeds dynalite with data shaped like production and starts `index.js` as its
own process with `NODE_ENV=production`.

`test:postman:prod` and `test:postman:dev` wrap
[`scripts/run-postman-tests.js`](../scripts/run-postman-tests.js) and write
`postman-results-<env>-<collection>.json` (gitignored). The password of the
smoke account `postman@aui.de` is not in the repo: `test:postman:prod` reads
it from `API_SMOKE_PASSWORD`. Without it the run fails once, at the login,
and skips the requests that need the admin token (see
[Without the password](#without-the-password)).

## In the Postman app

1. Import `chronas-enhanced.postman_collection.json` and
   `chronas-api.postman_environment.json`.
2. Select the environment `chronas-api` (the environment selector, upper
   right). It has `baseUrl` and an empty `smokePassword`.
3. Open the environment and type the password of `postman@aui.de` as the
   value of `smokePassword`. That value stays in your Postman app: it is
   used for your requests and is not synced unless you share it (older
   versions call it the current value; the initial value is the one that is
   synced and exported). So don't share it, and don't save an exported
   environment or collection into this repo afterwards. The files here keep
   the entry empty.
4. Run the collection (Run on the collection). The default settings work.

With the password this is the run a deploy does: 165 requests, 909 tests, 3
logins, and the admin writes on the sandbox items in production.

The password is in no file. The workflows read it from the repository secret
`API_SMOKE_PASSWORD` and pass it to newman as
`--env-var smokePassword=...`, which is why a run in the app has none until
you enter it. Any scope works for `{{smokePassword}}` (a collection variable
too), but an environment's entry wins over a collection variable, also when
it is empty.

### Without the password

With no environment selected, or `smokePassword` left empty, the run fails
exactly once, in `Login - Valid Credentials`:

```
smokePassword is set (the password of postman@aui.de)
  smokePassword is not set. The admin login was not checked and the requests
  that need its token are skipped; everything else runs. Set it for the run,
  never in a file: see "In the Postman app" in PostmanTests/README.md.
```

The requests that need the admin token are then skipped (Postman's docs: the
run results show no response and no tests for them): the two revision reads,
the changed-token check and the three `Admin writes` folders. Everything
else runs and passes (111 requests, 628 tests), so this is also a way to
check the public API without the password. With a wrong password the same
requests are skipped and the login's own tests fail instead. A folder that
is run alone without a login says so in its first request.

Until 2026-12-09 such a run failed 7 tests in three requests and then ended
with an error after 616 of the 854 tests it had then: the login got 401,
the two revision reads got 401, and the pre-request script of
`Admin token with a changed payload` read the token that was not there. The
app ends a run at a script that throws ("Stop run if an error occurs" in the
run's settings, on by default); newman goes on, and failed 85 tests.

## In the pipeline

[`.github/workflows/deploy-prod.yml`](../.github/workflows/deploy-prod.yml):

1. **Before the deploy, always**, `npm run test:integration` runs
   [`server/tests/integration/postman-collection.test.js`](../server/tests/integration/postman-collection.test.js)
   (on every pull request too). A failure stops the workflow before anything
   is deployed. It fails when
   - an assertion fails against the local API, or a request gets a 5xx,
   - an endpoint the API registers has no request (a new route needs one, or
     an entry in `NOT_REACHED_ON_PURPOSE` with the reason),
   - an admin-only endpoint is not also called without a token,
   - a write the API accepts is outside the sandbox (`SANDBOX_WRITES`),
   - a workflow runs the collection with another newman version than the
     `newman` devDependency,
   - `deploy-prod.yml` or `pr-ci.yml` no longer runs `npm run test:integration`
     as a step that stops the job (in the deploy workflow: before the deploy
     step).
2. **After the deploy**, newman runs the collection against
   `https://api.chronas.org`. A failure rolls back to the previous revision.

## Rules for the collection

It writes to production on every deploy, so:

- **Write only to the sandbox**: markers `test_marker` and
  `test_marker_renamed`, metadata `test_metadata_item`, the field
  `culture.test_field`, area year `9999` (a copy of year 1000). Each folder
  starts by deleting leftovers of an aborted run and ends with nothing left.
- **Requests without a token use sandbox ids too.** If the token check ever
  broke, they must not change real data.
- **Don't read area year 9999 with GET.** Years and metadata lists are cached
  per environment for up to an hour and a write clears only the environment
  that handled it. The area checks read the answer of `DELETE`, which loads
  the year from DynamoDB. Public reads after a write add `?_cb={{$guid}}` to
  pass the edge cache.
- **Few reads from the table index.** Metadata lists with a `type`, `year`,
  `wiki` or `search` but no `subtype`, and the plain list, are filtered from
  an index of the whole table that each environment builds with one Scan
  (about 1,700 read units) and keeps for an hour. The collection has two
  (`Get Metadata List`, `Search all metadata by text`), so a deploy check
  costs at most one Scan in each environment it reaches.
- **At most a few logins**: the login limiter allows 20 per 15 minutes per
  client; one run uses 3.
- Area range edits that answer before they write (over 11 years) must change
  nothing, so no later check depends on timing.
- **A request that needs the admin token is skipped when there is none.** Put
  it into one of the `Admin writes` folders, or give it their pre-request
  script (as `Get Revision (admin)` has). Requests that only depend on such
  a request, like a read after a write, belong in the same folder.
- **No script may throw outside `pm.test`.** A failed test fails the run; a
  script that throws ends it in the Postman app. Read variables that may be
  missing inside a test, or check them first.

The reads rely on these production items: metadata `religion`, `culture`,
`ap_aachen`, `e_Falklands_War`, `e_World_War_II`; marker
`Battle_of_Hastings`; revision `5ed113175ce0f5af10a3f119`; area years 1000,
1947, 2000 and -2000. The local seed has the same ids.

To add a request for a new route: add it in Postman or in the JSON, give it
at least a status check, run `npm run test:postman:local`, and if it writes,
add its sandbox rule to `SANDBOX_WRITES`.

## Files

- `chronas-enhanced.postman_collection.json` — the collection described here
- `chronas.postman_collection.json` — older basic collection, for manual runs
  with `node scripts/run-postman-tests.js <env> basic`
- `chronas-api.postman_environment.json` — production (`https://api.chronas.org`)
- `chronas-dev.postman_environment.json` — dev API
- `monitor_tests.sh` — runs the collection against production every 30
  seconds for 3 minutes and renders an HTML report; not part of any pipeline
