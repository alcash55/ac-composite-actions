# AC-Composite Actions

Reusable GitHub Actions composite actions and workflows, shared across my other repos.

Everything here is consumed at `@main` — there are no tagged releases, so a change to an
action takes effect immediately for every repo that uses it.

```yaml
- uses: alcash55/ac-composite-actions/<action>@main
```

## Actions at a glance

| Action | Status | What it does |
|---|---|---|
| [`diff`](#diff) | ✅ Ready | Lists the files changed in a pull request |
| [`security/betterleaks`](#securitybetterleaks) | ✅ Ready | Scans PR commits or full git history for secrets |
| [`security/bitwarden-secrets`](#securitybitwarden-secrets) | ✅ Ready | Fetches Bitwarden secrets into masked environment variables |
| [`require-secrets`](#require-secrets) | ✅ Ready | Fails a job early and names every missing secret |
| [`health-check`](#health-check) | ✅ Ready | Requests a URL with retries and an optional JSON field check |
| [`ats-check`](#ats-check) | ✅ Ready | Scores a resume PDF for ATS compatibility |
| [`markdown-checks/spellcheck`](#markdown-checksspellcheck) | ✅ Ready | Spellchecks changed markdown with cspell |
| [`accessibility/axe-check`](#accessibilityaxe-check) | ✅ Ready | Runs @axe-core/playwright's WCAG 2.0, 2.1 and 2.2 A/AA rules |
| [`lighthouse`](#lighthouse) | ✅ Ready | Audits routes with Lighthouse and fails on scores under a floor |
| [`notifications`](#notifications) | ✅ Ready | Posts a PR comment or Discord message |
| [`notifications/pr-comment`](#notificationspr-comment) | ✅ Ready | Upserts one PR comment per checker, found by a hidden marker |
| [`notifications/discord-messages`](#notificationsdiscord-messages) | ✅ Ready | Sends a Discord webhook message |
| [`format-message`](#format-message) | ✅ Ready | Formats a spellcheck result into a comment body |
| [`workflow-watchdog`](#workflow-watchdog) | ✅ Ready | Alerts Discord when a scheduled workflow stops succeeding |
| [`test-guard`](#test-guard) | ✅ Ready | Fails CI when a test report shows skipped, missing or failed tests |

---

## `require-secrets`

Stops a job before it runs with blank credentials, and names every required
secret that is missing. Put the secrets in the step's `env:` and list their
names. The action never receives the whole `secrets` context.

```yaml
- uses: alcash55/ac-composite-actions/require-secrets@main
  with:
    REQUIRED: API_KEY TOKEN_JSON
    OPTIONAL: DISCORD_WEBHOOK_URL
    JSON: TOKEN_JSON
  env:
    API_KEY: ${{ secrets.API_KEY }}
    TOKEN_JSON: ${{ secrets.TOKEN_JSON }}
    DISCORD_WEBHOOK_URL: ${{ secrets.DISCORD_WEBHOOK_URL }}
```

| Input | Default | Description |
|---|---|---|
| `REQUIRED` | empty | Names that must be set. A value of only whitespace counts as missing. |
| `OPTIONAL` | empty | Names that only warn when unset. |
| `JSON` | empty | Names from either list whose values must parse as JSON when set. |

Separate names with spaces or newlines. List at least one name in `REQUIRED` or
`OPTIONAL`. Names starting with `REQUIRE_SECRETS_` are reserved. A name in both
lists is required.

| Output | Description |
|---|---|
| `MISSING_OPTIONAL` | JSON array of the unset optional names. Empty when a list or name is invalid. |

The action logs names, never values. GitHub prints a step's `env:` in its log
and masks only registered secrets, so do not pass sensitive values from `vars`
or step outputs without masking them first.

Plain Node with no dependencies, so there is no `dist/` to build.

---

## `health-check`

Requests a URL, retrying until it gets the expected status and, if asked, the
expected JSON field. A slow cold start costs a retry instead of a failed run.

| Input | Default | Description |
|---|---|---|
| `URL` | required | `http` or `https` address to request. |
| `ATTEMPTS` | `3` | Total tries, from 1 to 100. |
| `TIMEOUT_SECONDS` | `90` | Limit for each try, including reading the body. Up to 3600. |
| `DELAY_SECONDS` | `10` | Wait between tries. No wait after the last one. Up to 3600. |
| `EXPECTED_STATUS` | `200` | Status code that counts as healthy. |
| `JSON_FIELD` | empty | Dot path to a field in the response, such as `status` or `db.state`. |
| `JSON_VALUE` | empty | Text the field must equal. Required with `JSON_FIELD`. |

| Output | Description |
|---|---|
| `STATUS` | Status code of the last try. Empty if it got no response. |
| `ATTEMPTS_USED` | Number of tries made. |
| `DURATION_MS` | Total time, including waits. |

- Redirects are not followed. The check sees the `301` or `302`, so point `URL`
  at the final address or set `EXPECTED_STATUS`. This stops a login page from
  passing as healthy.
- Numbers, booleans, `null`, objects and arrays compare as their compact JSON
  text, so `JSON_VALUE: "true"` matches `true`. A missing field fails the try.
- A JSON check fails on a response larger than 1 MiB.
- `user:password@` in `URL` is sent as Basic auth.

What the log shows:

- The action never logs the URL. A failed request logs only its error code,
  such as `ENOTFOUND`.
- GitHub prints step inputs and `env:` before the action runs. A literal `URL`
  appears there in full, credentials included. Pass a private one from a
  secret.
- A response can repeat parts of the address. The action replaces the host, the
  path, path segments of 8 or more characters, credentials and query values with
  `***`. A shorter segment, or a value the server rewrites some other way, stays
  readable.
- Each failed try with a wrong status, invalid JSON or a missing field logs the
  first 200 characters of the response. A wrong field value is logged up to 300
  characters. Do not check an address whose response holds private data.

Keep a service warm:

```yaml
name: Keep warm
on:
  schedule:
    - cron: "*/10 * * * *"
jobs:
  ping:
    runs-on: ubuntu-latest
    steps:
      - uses: alcash55/ac-composite-actions/health-check@main
        with:
          URL: https://api.example.com/health
```

Check a deploy, here waiting until the new commit is the one serving:

```yaml
- uses: alcash55/ac-composite-actions/health-check@main
  with:
    URL: https://api.example.com/health
    ATTEMPTS: 20
    TIMEOUT_SECONDS: 10
    DELAY_SECONDS: 15
    JSON_FIELD: version
    JSON_VALUE: ${{ github.sha }}
```

Plain Node with no dependencies, so there is no `dist/` to build.

---

## `security/betterleaks`

Runs [Betterleaks v1.9.0](https://github.com/betterleaks/betterleaks/tree/v1.9.0),
maintained by the original Gitleaks author and team. This implements issue #97 using
Betterleaks instead of adding the proposed `security/gitleaks` path.
Supports Linux x64 and arm64 runners with Node 18 or newer, curl, tar, and git.
The action downloads the release archive, verifies a SHA256 stored in the action,
then extracts and runs it. It does not validate credentials against provider APIs.

### Inputs

| Input | Default | Description |
|---|---|---|
| `MODE` | automatic | `diff` for `pull_request`, `full` for other events. Explicit `diff` or `full` overrides this. |
| `BASE_REF` | PR base SHA | Base ref for `diff`. Required outside a PR event. |
| `CONFIG_PATH` | auto-discover | Uses `.betterleaks.toml`, then `.gitleaks.toml`. A custom path must exist. |
| `BETTERLEAKS_VERSION` | `1.9.0` | Stable release version without `v`. Overrides require a checksum. |
| `BETTERLEAKS_SHA256` | built-in per architecture | Release archive SHA256. Required for a version override. |
| `COMMENT_ON_PR` | `true` | Post redacted findings using `notifications/pr-comment`. |
| `GH_TOKEN` | job token | Token for PR comments. |
| `GITHUB_ORG` | current repository | Repository for PR comments. |
| `PR_NUMBER` | event PR | PR to comment on. |

### Outputs

| Output | Description |
|---|---|
| `FINDINGS` | JSON array of `{ file, line, rule, commit, match }`. Match is always `[REDACTED]`. |
| `HAS_FINDINGS` | `true` or `false`. Findings also fail the action. |
| `REPORT_PATH` | Bounded, redacted `result.json` for a separate reporter workflow on PR events. |

PR scans use the base SHA through the PR head SHA, even when checkout uses GitHub's
synthetic merge commit. Full scans use all locally available refs. Both modes require
complete history and fail with checkout instructions if history is shallow or missing.

The consumer owns its config and allowlists. No shared allowlist is added.
Betterleaks v1 accepts `.gitleaks.toml` allowlists. Keep `useDefault = true` under
`[extend]` if a config only adds allowlists and should retain the default rules.
The pinned AWS rule requires an access key ID paired with a secret access key within
five lines, so a bare AWS ID is not a sufficient smoke-test fixture.

Findings fail the step and appear in the job summary with file, line, rule, commit,
and `[REDACTED]`. The summary shows at most 100 findings. Raw scanner logs and reports
are not published. Rotate any live credential a full scan finds, even if it was deleted.
Direct PR comments need `pull-requests: write`; unavailable comment permissions only warn.
The rollout uses a separate `workflow_run` reporter so fork and Dependabot PRs can
receive comments too. It verifies the artifact's run, repository, PR number, and
current head SHA before posting. A stale scan cannot overwrite a newer PR result.
The reporter only reads JSON, never checks out PR code, and fails visibly if posting
is unavailable. Reports contain at most 100 findings and no secret values.

```yaml
name: Secret scan
on:
  pull_request:
  push:
    branches: [main]
  workflow_dispatch:
permissions:
  contents: read
  pull-requests: write
jobs:
  secrets:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: alcash55/ac-composite-actions/security/betterleaks@main
```

### Tests

```bash
cd security/betterleaks
yarn install --frozen-lockfile
yarn test
# Run real-scanner fixtures using the verified release binary:
BETTERLEAKS_TEST_BINARY=/absolute/path/to/betterleaks yarn test
yarn build
```

Tests cover PR commit selection, shallow history, checksum rejection, redaction,
and, with the binary supplied, real AWS fixtures, old-history exclusion, config
errors, and consumer allowlists. The committed bundle avoids installs at runtime.

For repository rollout, use both reusable workflows below. The scan has only
read permission and uploads its redacted result even when findings fail it.
The reporter runs separately after completion with comment permission, including
for fork and Dependabot PRs. The reporter file must reach the default branch
before GitHub will trigger it. Rollout PRs pin a reviewed commit SHA instead of
`@main` for the scan and reporter actions. Both still post through
`notifications/pr-comment@main`, so the comment format follows `main`.

`.github/workflows/secret-scan.yml`:

```yaml
name: Secret scan
on:
  pull_request:
  push:
    branches: [main]
  workflow_dispatch:
permissions:
  contents: read
concurrency:
  group: secret-scan-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
jobs:
  secrets:
    uses: alcash55/ac-composite-actions/.github/workflows/security-analysis.yml@main
```

`.github/workflows/secret-scan-comment.yml`:

```yaml
name: Secret scan comment
on:
  workflow_run:
    workflows: [Secret scan]
    types: [completed]
permissions:
  actions: read
  contents: read
  pull-requests: write
jobs:
  comment:
    uses: alcash55/ac-composite-actions/.github/workflows/security-comment.yml@main
```

Adjust the push branch to the consumer's default branch. Pushes and manual runs
scan full history; PRs scan only their commits. No PAT or inherited secrets are
needed. A config or download error that produces no report remains a failed
scan, and the reporter notes the missing artifact instead of deleting an older
finding comment.

See [the rollout record](security/betterleaks/rollout.md) for all consumer PRs,
hosted scan results, and the live comment lifecycle validation.

---

## `security/bitwarden-secrets`

Fetches secrets from [Bitwarden Secrets Manager](https://bitwarden.com/help/secrets-manager-overview/) at
workflow runtime and exports them as masked environment variables for later steps. The
[Secrets Manager Free plan](https://bitwarden.com/help/secrets-manager-plans/) covers this: up to 2
users, 3 projects, and 3 machine accounts, at no cost. It uses the same integration Bitwarden
documents for [GitHub Actions](https://bitwarden.com/help/github-actions-integration/), with one
addition: a whole project can be fetched by secret name, so a workflow never has to list a UUID
per secret.

The action downloads a checksum-pinned `bws` CLI release, reads secrets with one `secret list`
call, and writes each value to `GITHUB_ENV` under the name you choose. Values are masked in the
log; the action never prints them. Requires a Linux x64 or arm64 runner with `curl`, `unzip`, and
Node 18 or newer.

### Inputs

| Input | Required | Default | Description |
|---|---|---|---|
| `ACCESS_TOKEN` | ✅ | — | Machine account access token, passed as `${{ secrets.BW_ACCESS_TOKEN }}` |
| `PROJECT_ID` | — | `""` | Export every secret in this project, each key becoming its environment variable name |
| `SECRETS` | — | `""` | Newline separated `SECRET_ID > ENV_NAME` pairs for secrets outside the project, or to export one under another name |
| `BASE_URL` | — | `""` | `https://vault.bitwarden.eu` for the EU cloud, or a self-hosted URL. Empty uses the US cloud |
| `BWS_VERSION` | — | `2.1.0` | Pinned `bws` version. An override requires `BWS_SHA256` |
| `BWS_SHA256` | — | `""` | Archive SHA256 for a version override on this runner architecture |

Set `PROJECT_ID`, `SECRETS`, or both. In project mode, secret keys must be valid environment
variable names (`DB_PASSWORD`, not `DB Password`); the action fails with the offending keys named
rather than silently skipping them. A name may come from the project or from `SECRETS`, never both.
An explicit pair may alias a project secret under a second name.

### Outputs

| Output | Description |
|---|---|
| `KEYS` | JSON array of the environment variable names that were set |

### Setup

1. Create a free Bitwarden organization, then sign up for Secrets Manager on its Free plan.
2. Create a project and add each secret you need. The secret's key becomes the environment
   variable name in project mode.
3. Create a machine account with read access to that project and copy its access token.
4. In GitHub, add the token as a repository secret named `BW_ACCESS_TOKEN`. It is the only secret
   that stays in GitHub.

### Example usage

```yaml
- name: Fetch secrets
  uses: alcash55/ac-composite-actions/security/bitwarden-secrets@main
  with:
    ACCESS_TOKEN: ${{ secrets.BW_ACCESS_TOKEN }}
    PROJECT_ID: 7b006643-89c1-4202-a5ca-90510f566030

- name: Run migrations
  run: node scripts/migrate.js
  # DATABASE_URL from the project is already in the environment
```

A secret outside the project, or a second name for one:

```yaml
- name: Fetch secrets
  uses: alcash55/ac-composite-actions/security/bitwarden-secrets@main
  with:
    ACCESS_TOKEN: ${{ secrets.BW_ACCESS_TOKEN }}
    PROJECT_ID: 7b006643-89c1-4202-a5ca-90510f566030
    SECRETS: |
      be8e0ad8-d545-4017-a55a-b02f014d4158 > NPM_TOKEN
```

Exported values are available to later steps through `${{ env.NAME }}` and `$NAME`, not inside the
same step that fetches them. Each line of a multiline value is also masked on its own, except lines
shorter than 4 characters.

Names the runner relies on are refused: `PATH`, `HOME`, `SHELL`, `IFS`, `ENV`, `BASH_ENV`,
`NODE_OPTIONS`, and anything starting with `GITHUB_`, `RUNNER_`, `ACTIONS_`, `INPUT_`, `BWS_`, `LD_` or
`DYLD_`. Store a GitHub token as `GH_TOKEN`, not `GITHUB_TOKEN`.

Fork pull requests and Dependabot runs get no repository secrets. Gate the step with
`if: github.event.pull_request.head.repo.fork != true && github.actor != 'dependabot[bot]'`.

### Tests

```bash
cd security/bitwarden-secrets
yarn
yarn test
yarn build
```

Tests cover input parsing, project and explicit selection, duplicate and invalid-name failures,
multiline `GITHUB_ENV` output, checksum rejection, and release validation. No network call or
Bitwarden credential is used.

---

## `diff`

Lists every file added, modified, or renamed in a pull request, split into files that can be
processed downstream and files whose names are rejected. Deleted files are excluded so later
steps never try to read a path that no longer exists.

Results are paginated, so pull requests with more than 30 changed files are handled correctly.

### Inputs

| Input | Required | Default | Description |
|---|---|---|---|
| `PR_NUMBER` | ✅ | — | The number that identifies the pull request |
| `GITHUB_ORG` | ✅ | — | `<owner>/<repo>` |
| `GH_TOKEN` | ✅ | — | Token for the actor triggering the workflow |
| `FILE_EXTENSIONS` | — | `md,mdx` | Comma delimited extensions to keep in `DIFF` |

### Outputs

| Output | Description |
|---|---|
| `DIFF` | Space delimited list of changed files matching `FILE_EXTENSIONS` |
| `ALL_FILES` | Space delimited list of every added/modified/renamed file |
| `ERROR_FILES` | Markdown report of files rejected for invalid names — empty when there are none |
| `HAS_CHANGES` | `"true"` when `DIFF` is non-empty, otherwise `"false"` |

All four outputs are always set, including on an empty pull request. Gate later steps on
`HAS_CHANGES` rather than testing `DIFF` for emptiness.

### File name rules

A file whose path contains whitespace anywhere — including in a parent directory — is reported
in `ERROR_FILES` and kept out of `DIFF`. Downstream actions receive `DIFF` as a space delimited
list, so a path containing a space would silently split into two bad paths. Invalid names are a
warning, not a failure: the step still succeeds and the remaining files are processed.

### Example usage

```yaml
- name: 🔍 Get Diff
  id: diff
  uses: alcash55/ac-composite-actions/diff@main
  with:
    PR_NUMBER: ${{ github.event.pull_request.number }}
    GITHUB_ORG: ${{ github.repository }}
    GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}

- name: Do something with the changed markdown
  if: steps.diff.outputs.HAS_CHANGES == 'true'
  shell: bash
  run: echo "${{ steps.diff.outputs.DIFF }}"
```

To collect something other than markdown, set `FILE_EXTENSIONS`:

```yaml
- uses: alcash55/ac-composite-actions/diff@main
  with:
    PR_NUMBER: ${{ github.event.pull_request.number }}
    GITHUB_ORG: ${{ github.repository }}
    GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
    FILE_EXTENSIONS: ts,tsx
```

### Tests

```bash
cd diff
yarn
yarn test
```

---

## `ats-check`

Parses a resume PDF and scores its ATS (Applicant Tracking System) compatibility using the
[APILayer Resume Parser API](https://apilayer.com/marketplace/resume_parser-api).

### Inputs

| Input | Required | Description |
|---|---|---|
| `RESUME` | ✅ | Path to the resume PDF, relative to the repo root |
| `APILAYER_API_KEY` | ✅ | APILayer Resume Parser API key |
| `ATS_THRESHOLD` | — | Minimum passing score, an integer from 0 to 100. Default `70`. Anything else fails the action with an error naming the value |
| `COMMENT_KEY` | — | Names this resume's PR comment. Defaults to the filename without its extension, so `resume/fullstack.pdf` owns the `ats-fullstack` comment and several resumes on one PR keep separate comments |
| `COMMENT_ON_PR` | — | `true` by default. Posts the score, verdict, and report as a PR comment. `false` turns it off |
| `GH_TOKEN`, `GITHUB_ORG`, `PR_NUMBER` | — | Comment target overrides, see [PR comments](#pr-comments-from-checker-actions) |

A score below the threshold sets `ATS_PASSED` to `false` and logs a warning. It does not fail the job.
A PDF the action can't read text from fails the job before the API is called, as does any non-OK
API response.

### Outputs

| Output | Description |
|---|---|
| `ATS_SCORE` | Overall ATS compatibility score (0–100) |
| `ATS_REPORT` | Detailed markdown report with score breakdown and recommendations |
| `ATS_PASSED` | `"true"` if the score is at or above `ATS_THRESHOLD`, `"false"` otherwise |
| `ATS_RESUME` | File name of the scored resume, such as `fullstack.pdf` |

### Scoring rubric

| Category | Points |
|---|---|
| Contact info (name, email, phone) | 15 |
| Work experience section | 20 |
| Education section | 15 |
| Skills section | 15 |
| Plain-text / parseable (no image-based content) | 10 |
| Date ranges on experience entries | 10 |
| Job titles on experience entries | 10 |
| Summary / objective section | 5 |

The parser API returns a null `name`, no summary, mangled dates, and invents entries (an
organization named `SUMMARY`). So when the PDF has a text layer (100 or more characters), the action
reads that text and the API only fills in when it has none.

- Name: 2 to 4 alphabetic words on one of the first 6 lines (ALL CAPS, and a first and last name on
  separate lines, both work). Summary: a `SUMMARY`, `PROFILE`, `OBJECTIVE` or `ABOUT` heading followed by text.
- Experience, education and skills each need their heading (`EXPERIENCE`, `EDUCATION`, `SKILLS`, and
  common variants) with text under it. A section ends at the next heading.
- Jobs: under the experience heading, a date range line (`8/2024 - 9/2026`, `Apr 2023 - Jun 2024`,
  `2021 - Present`, hyphen, en or em dash, or `to`) and a short capitalised job-title line are
  anchors. Anchors with no bullet between them form one job, a second range or title starts the next,
  and a bullet closes the job. Each job needs a range (10 points for all, 5 for some) and a title
  (same tiers). Education and leadership dates sit outside this section and never count.
- Years must run from 1990 through next year and the end may not precede the start.
- With no readable text layer, the API entries stand in, with the same year check.

### Example usage

```yaml
- name: 🖨️ ATS Check
  id: ats_check
  uses: alcash55/ac-composite-actions/ats-check@main
  with:
    RESUME: resumes/my-resume.pdf
    APILAYER_API_KEY: ${{ secrets.APILAYER_API_KEY }}
```

> **Setup:** add your APILayer key as a repository secret named `APILAYER_API_KEY`. A free key is
> available at [apilayer.com](https://apilayer.com/marketplace/resume_parser-api).

> **Node 22 or newer:** the action runs on the runner's own `node`. unpdf 3 needs the `Iterator`
> global, so on Node 20 PDF text extraction fails with a warning and the score drops. GitHub-hosted
> `ubuntu-latest` runners ship Node 22. If a workflow pins `actions/setup-node`, use 22 or newer.

### Tests

```bash
cd ats-check
yarn
yarn test
```

Covers `scoreResume` and `buildMarkdownReport` (pure functions) plus the `action.yml` output
contract. `parseResume` and the top-level script are not exercised here — they need a live call to
the resume parser API, which has no place in a unit suite.

---

## `markdown-checks/spellcheck`

Runs [cspell](https://cspell.org/) in one of two modes, selected by `SPELLCHECK_MODE`:

- **`source`** (default) — checks files in the checkout. With `DIFF` set, this is the original
  behaviour: one cspell run per file in `DIFF`, read straight off disk and falling back to the
  GitHub API only when a file isn't there (e.g. `BRANCH` names a ref other than the one the
  calling workflow checked out). With `DIFF` empty, it globs the whole checkout (via `git
  ls-files`, so `.gitignore`d paths are excluded) by `EXTENSIONS` instead — for a run with no PR
  context, e.g. scheduled. JS/TS, JSX/TSX, HTML, Vue, Svelte and Astro files are cut down to their
  likely UI text first (text nodes, labels such as `title` and `alt`, strings that read as prose),
  so identifiers, imports, comments and class lists are not checked. `cspell:` directives in
  comments still apply, and reported line numbers still match the original file. All other files are
  checked whole.
- **`rendered`** — checks visible text scraped from a *running* site: `document.body.innerText`,
  the `<meta name="description">` content, and every `alt`/`aria-label`/`title` attribute, per
  route. On a React project this is the text a markdown glob never sees at all — hero copy,
  button labels, `alt` text. Less noisy than `source` too, since markup and identifiers are
  already excluded. Reads from either:
  - `RENDERED_CONTENT_PATH` — a JSON file a consumer's own e2e job already scraped (preferred when
    the consumer already runs Playwright, e.g. against a `vite preview` build — this way the
    browser is never installed twice), or
  - `BASE_URL` + `ROUTES` — the action drives its own browser instead, for a consumer with no e2e
    infrastructure of its own. Only this path installs a browser (`npx playwright install`,
    conditional on `SPELLCHECK_MODE == 'rendered'` with no `RENDERED_CONTENT_PATH`); every other
    combination skips it.

Project-specific words go in the *consumer's own* cspell config, passed via `DICTIONARY` — see
below. `markdown-checks/.cspell.json` is only the shared baseline (generic tool names); it does
not carry any one project's proper nouns.

### Inputs

| Input | Required | Default | Description |
|---|---|---|---|
| `SPELLCHECK_MODE` | — | `source` | `source` or `rendered` |
| `DIFF` | — | `""` | Space delimited files to check (`source` mode) — pair with the `diff` action's `DIFF` output. Empty means glob the whole checkout instead. |
| `EXTENSIONS` | — | `ts,tsx,html,md,mdx,json` | Comma delimited extensions to glob when `source` mode has no `DIFF` |
| `BRANCH` | — | `""` | Ref to read from (`source` mode with `DIFF`) |
| `GITHUB_ORG` | — | `""` | `<owner>/<repo>` (`source` mode with `DIFF`) |
| `GH_TOKEN` | — | `""` | Token for the actor triggering the workflow (`source` mode with `DIFF`). Also the token for the PR comment, falling back to the job's `GITHUB_TOKEN` |
| `ROUTES` | — | `""` | Space delimited routes to check (`rendered` mode, with `BASE_URL`) |
| `BASE_URL` | — | `""` | Base URL of a running site (`rendered` mode, self-driven browser) |
| `RENDERED_CONTENT_PATH` | — | `""` | Path to pre-extracted `[{ route, innerText, description, labels }]` JSON (`rendered` mode, no browser needed) |
| `DICTIONARY` | — | `""` | Path to a consumer-owned cspell config, merged with the shared baseline via cspell's own `import` |
| `COMMENT_ON_PR` | — | `true` | Post the result as a PR comment (see [PR comments](#pr-comments-from-checker-actions)). `false` turns it off |
| `PR_NUMBER` | — | the triggering PR | Pull request to comment on |

`DIFF`, `BRANCH`, `GITHUB_ORG`, and `GH_TOKEN` keep their original names and meaning — an existing
caller that sets all four and nothing else still gets the original per-file check, except that code
files are limited to their UI text.

### Outputs

| Output | Description |
|---|---|
| `SPELL_ERRORS` | JSON array of `{ file, output }` entries, one per file (or route, in `rendered` mode) with spelling issues. Always set, `"[]"` when there are none. |

### Tests

```bash
cd markdown-checks/spellcheck
yarn
yarn test
```

Includes a real (unmocked) run of the cspell binary against `.cspell.json` to confirm its
dictionary genuinely applies — and that a consumer-supplied `DICTIONARY` file merges in rather
than replacing it — alongside mocked unit tests for everything else, including a mocked
`playwright` for the self-driven rendered path.

---

## `accessibility/axe-check`

Runs [`@axe-core/playwright`](https://www.npmjs.com/package/@axe-core/playwright) and reports the
violations. They come from one or both of these sources:

- `RESULTS_PATH`, a JSON file your own e2e job already computed. On its own it installs nothing and
  starts no browser. Prefer it if you already run `@axe-core/playwright`.
- `BASE_URL` + `ROUTES`, where the action drives its own browser. Setting `BASE_URL` installs the
  dependencies and Chromium.

> **Stricter default tags.** `TAGS` now defaults to `wcag2a,wcag2aa,wcag21a,wcag21aa,wcag22aa`.
> Callers on `@main` that do not set it get the WCAG 2.1 and 2.2 A/AA rules too, and a run that
> passed before can now report violations. To keep the old behavior, set `TAGS: wcag2a,wcag2aa`.

A violation does not fail this action's step. It only sets `AXE_VIOLATIONS`, and the caller decides
what fails. [`accessibility-analysis.yml`](#accessibility-analysisyml) fails the job on any
violation.

In self-driven mode the action runs its own pinned `playwright` and `@axe-core/playwright`, from
[this action's lockfile](accessibility/axe-check/yarn.lock), not yours. Your suite and the action
can disagree on newer rules.

### Inputs

No input is required, but the action fails without either `RESULTS_PATH` or both `BASE_URL` and
`ROUTES`.

| Input | Default | Description |
|---|---|---|
| `RESULTS_PATH` | `""` | JSON file of precomputed results, relative to the checkout |
| `ROUTES` | `""` | Space delimited routes, each resolved against `BASE_URL`. A route starting with `/` replaces any path in `BASE_URL` |
| `BASE_URL` | `""` | Running site, reachable from this job's runner. A server started in another job is not |
| `TAGS` | `wcag2a,wcag2aa,wcag21a,wcag21aa,wcag22aa` | Comma delimited axe rule tags |
| `VIEWPORTS` | `""` | Space delimited `name=WIDTHxHEIGHT` pairs with unique names, such as `phone=390x844 desktop=1366x800`. Every route runs at every size. Empty means 1280x720 |
| `COLOR_SCHEMES` | `light` | Space delimited: `light`, `dark`, `no-preference`. Every route runs under each one |
| `RETRIES` | `1` | Extra attempts for a check that errored, such as a navigation timeout or a crashed browser. Violations are never retried |
| `WAIT_FOR` | `""` | JavaScript expression or function that runs in the page, such as `() => window.ready === true`. Each scan waits until it is truthy, up to 30 seconds. A function is called and a promise is awaited, so `async` functions work |
| `BLOCK_EXTERNAL` | `false` | `true` aborts requests and web sockets to origins other than `BASE_URL`'s, blocks service workers, and logs the blocked count per check |
| `GH_TOKEN` | `""` | Token that can write PR comments. Empty uses the job's `GITHUB_TOKEN` |
| `GITHUB_ORG` | `""` | `<owner>/<repo>` to comment on. Empty uses the running repo |
| `PR_NUMBER` | `""` | PR to comment on. Empty uses the triggering PR |
| `COMMENT_KEY` | `""` | Gives this run its own PR comment. Set it when one PR runs the action more than once |
| `COMMENT_ON_PR` | `true` | Post the result as a [PR comment](#pr-comments-from-checker-actions). `false` turns it off |

`TAGS`, `VIEWPORTS`, `COLOR_SCHEMES`, `RETRIES`, `WAIT_FOR` and `BLOCK_EXTERNAL` apply to
self-driven mode only.

`BLOCK_EXTERNAL` does not intercept redirects. If `BASE_URL` redirects to another origin, the page
loads from there and the action blocks that origin's assets. Point `BASE_URL` at the final origin.
Shared workers and WebRTC also get past it. It makes scans repeatable. It is not network isolation.

Each route loads to the `load` event, then gets up to 10 seconds to go network idle. A route still
busy after that is scanned as it is and logged as a warning.

### Merging your own results

Set `RESULTS_PATH` together with `BASE_URL` and `ROUTES` to add states only your tests can reach,
such as a form with errors showing. The output lists the self-driven entries first, then the file's.
The action does not remove duplicates. An empty results file fails the job, even when the
self-driven routes would pass.

### Outputs

| Output | Description |
|---|---|
| `AXE_VIOLATIONS` | JSON array of `{ route, violations, variant? }`, one per check. Always set when the check completes, `"[]"` when there is nothing to list |
| `AXE_VIOLATIONS_PATH` | Path of a file on the runner holding the same JSON. Read this in a later step of the same job |

`violations` is exactly what `AxeBuilder(...).analyze()` returns as `results.violations`, and a
`RESULTS_PATH` file uses the same shape. `variant` is an optional string such as `phone, dark`.
Self-driven entries have one only when `VIEWPORTS` is set or `COLOR_SCHEMES` lists more than one.

A large site's results do not fit in an environment variable, which Linux caps at 128 KB. Putting
`AXE_VIOLATIONS` in `env:` then fails the step with `Argument list too long`. Read the file instead:

```yaml
- run: jq '[.[].violations[]] | length' "$RESULTS"
  env:
    RESULTS: ${{ steps.axe.outputs.AXE_VIOLATIONS_PATH }}
```

GitHub caps a job's outputs at 1 MB, so the action warns when `AXE_VIOLATIONS` passes that.

For each violating element, the run log, the job summary and the PR comment show its selector. The
log and summary list up to 10 per rule, the comment up to 3. Fork PRs get no comment but still get
the log and summary. A summary or comment too large for GitHub ends with a count of what it left
out, and the log keeps the full list.

The browser is cached the same way as [`lighthouse`](#browser-and-cache), so both actions share it.

### Example usage with no e2e suite

```yaml
- uses: alcash55/ac-composite-actions/accessibility/axe-check@main
  with:
    BASE_URL: https://staging.example.com
    ROUTES: "/ /about /contact"
    VIEWPORTS: "phone=390x844 desktop=1366x800"
    COLOR_SCHEMES: "light dark"
```

### Example usage with your own `@axe-core/playwright` suite

Have the suite write its results to a file, then hand that file over:

```yaml
- name: ♿ Axe Accessibility Check
  uses: alcash55/ac-composite-actions/accessibility/axe-check@main
  with:
    RESULTS_PATH: axe-results.json
```

### Tests

```bash
cd accessibility/axe-check
yarn
npx playwright install --with-deps chromium
yarn test
```

Unit tests mock `playwright` and `@axe-core/playwright`. The integration test drives a real
Chromium against a page it serves on localhost.

---

## `lighthouse`

Audits each route with [Lighthouse CI](https://github.com/GoogleChrome/lighthouse-ci) at each form
factor and fails the job when a score is under its floor. The categories are fixed: performance,
accessibility, best-practices and seo. A score equal to its floor passes, and a missing score fails.

Point it at a running site with `BASE_URL`, or let it build (`BUILD_COMMAND`) and serve
(`SERVER_COMMAND`) the site.

**You set up the toolchain.** The action installs no bun, no Node version and no build env for your
commands. Add those steps before it.

### Inputs

| Input | Default | Portfolio passes | Description |
|---|---|---|---|
| `BASE_URL` | `""` | not used | Running site, reachable from this job's runner. Required without `SERVER_COMMAND`, ignored with it |
| `ROUTES` | required | `/ /projects/portfolio-website /experience/ncr-voyix-docs /contact` | Space delimited paths, each resolved against the base URL. A path starting with `/` replaces any path in `BASE_URL` |
| `FORM_FACTORS` | `mobile desktop` | default | `mobile`, `desktop` or both |
| `MIN_PERFORMANCE` | `0.9` | `0.93` | Floor from 0 to 1 |
| `MIN_ACCESSIBILITY` | `0.9` | `1` | Floor from 0 to 1 |
| `MIN_BEST_PRACTICES` | `0.9` | `0.96` | Floor from 0 to 1 |
| `MIN_SEO` | `0.9` | `1` | Floor from 0 to 1 |
| `RUNS` | `3` | default | Runs per URL and form factor |
| `AGGREGATION` | `median-run` | default | `median-run`, `median`, `optimistic` or `pessimistic` |
| `CHROME_FLAGS` | `--no-sandbox --headless=new` | default | Flags passed to Chromium |
| `LHCI_VERSION` | `0.15.1` | default | `@lhci/cli` version, fetched with `npx` |
| `RESULTS_DIR` | `.lighthouseci/results` | default | Report folder, one subfolder per form factor. Must be inside the workspace and not the workspace itself |
| `WORKING_DIRECTORY` | `.` | `frontend` | Folder the build and server commands run in |
| `BUILD_COMMAND` | `""` | `bun run build` | Runs first. Empty skips it |
| `SERVER_COMMAND` | `""` | `bunx vite preview --host 127.0.0.1 --port 4175 --strictPort` | Serves the site on `127.0.0.1:PORT` and stays running |
| `SERVER_READY_PATTERN` | `""` | `Local` | Regular expression the server prints when ready, ignoring case. Empty uses `listen\|ready` |
| `SERVER_READY_TIMEOUT` | `60000` | default | Milliseconds to wait for that pattern before failing |
| `PORT` | `4175` | default | Port the action audits when `SERVER_COMMAND` is set |
| `UPLOAD_ARTIFACT` | `true` | default | Upload `RESULTS_DIR` as an artifact. `false` skips it |
| `ARTIFACT_RETENTION_DAYS` | `7` | default | Days GitHub keeps the artifact |
| `GH_TOKEN` | `""` | default | Token for the PR comment. Empty uses the job's `GITHUB_TOKEN` |
| `GITHUB_ORG` | `""` | default | `<owner>/<repo>` to comment on. Empty uses the running repo |
| `PR_NUMBER` | `""` | default | PR to comment on. Empty uses the triggering PR |
| `COMMENT_KEY` | `""` | default | Added to the comment marker and artifact name, so each run keeps its own |
| `COMMENT_ON_PR` | `true` | default | `false` turns the PR comment off |
| `FAIL_ON_ASSERTION` | `true` | default | `false` reports scores under a floor without failing. An lhci error still fails |

### Outputs

| Output | Description |
|---|---|
| `LIGHTHOUSE_RESULTS` | JSON array with one entry per URL and form factor. `"[]"` when nothing ran. After an lhci error it holds only what did score |
| `REPORT_PATH` | Absolute path of the report folder |

```json
[
  {
    "url": "http://127.0.0.1:4175/contact",
    "formFactor": "mobile",
    "scores": { "performance": 0.97, "accessibility": 1, "best-practices": 1, "seo": 1 },
    "floors": { "performance": 0.93, "accessibility": 1, "best-practices": 0.96, "seo": 1 },
    "passed": true
  }
]
```

### Build and server

`BUILD_COMMAND` runs under `bash -eo pipefail`. If it fails, the step exits with its exit code and
no audit runs.

With `SERVER_COMMAND` set, the action audits `http://127.0.0.1:PORT` and ignores `BASE_URL`. `PORT`
does not configure your server, so give the command the same port. lhci starts the server once per
form factor, and the action kills it afterward. If the ready pattern never appears, the job fails.

The command runs as `cd <WORKING_DIRECTORY> && <command>`. Group a compound command, such as
`{ api & web; }`, so every part runs in that folder.

### When a run fails

All form factors run before the job fails, so a mobile miss still gets you desktop scores. A run
with a score under its floor leaves, in this order:

1. A job summary table with each URL, form factor, score, floor and result.
2. The report artifact.
3. A PR comment.
4. A failed last step.

This differs from `axe-check`, which never fails its own step on a violation.

An lhci error leaves the summary and, if a report folder exists, the artifact. It writes no comment,
so an older comment stays, and it fails the job even with `FAIL_ON_ASSERTION: "false"`.

### Reports and artifact

The reports stay in the workspace under `RESULTS_DIR`. If the job commits files, add the folder to
`.gitignore` or point `RESULTS_DIR` at another ignored folder in the checkout. The upload includes
hidden files, so never point it at a source folder. Each run deletes the `mobile` or `desktop`
subfolder before writing it.

The artifact name is `lighthouse-<job>-<attempt>-<hash>`, with the `COMMENT_KEY` before the hash
when set. The hash covers the matrix leg, `WORKING_DIRECTORY`, `BASE_URL`, `SERVER_COMMAND`,
`ROUTES`, `FORM_FACTORS`, `RESULTS_DIR` and `COMMENT_KEY`. Two calls in one job that match on all
of them collide on the name. Give each a different `COMMENT_KEY`.

### PR comment

When any result is under a floor, the action posts one comment with a table per form factor,
including the passing rows. A later run updates it, and a clean run removes it. Grant the job
`pull-requests: write`. See [PR comments](#pr-comments-from-checker-actions).

### Browser and cache

The action uses Playwright's Chromium, from the version in its own lockfile. It caches the browser
under `playwright-chromium-<os>-<arch>-<playwright version>`. The OS libraries still install on every run.

### Example usage

Portfolio's call, after its own toolchain setup:

```yaml
- uses: oven-sh/setup-bun@v2
- run: bun install --frozen-lockfile
  working-directory: frontend
- uses: alcash55/ac-composite-actions/lighthouse@main
  with:
    WORKING_DIRECTORY: frontend
    BUILD_COMMAND: bun run build
    SERVER_COMMAND: bunx vite preview --host 127.0.0.1 --port 4175 --strictPort
    SERVER_READY_PATTERN: Local
    ROUTES: /  /projects/portfolio-website  /experience/ncr-voyix-docs  /contact
    MIN_PERFORMANCE: "0.93"
    MIN_ACCESSIBILITY: "1"
    MIN_BEST_PRACTICES: "0.96"
    MIN_SEO: "1"
```

### Tests

```bash
cd lighthouse
yarn
npx playwright install --with-deps chromium
yarn test
```

The integration test runs a real Lighthouse audit against a page that misses a floor.
`readme-inputs.test.js` fails when an input table here or in the two analysis workflow sections
drifts from its YAML.

---

## `notifications`

One entry point for both PR comments and Discord messages, switching on `MESSAGE_TYPE`. For
`github`, it first deletes the previous run's bot comment (matched by heading — see
`github-comments/delete-comment`), then posts `MESSAGE` as a new comment, skipping the post when
`MESSAGE` is empty. This path matches old comments by heading and skips comments that carry a
hidden marker (see [PR comments](#pr-comments-from-checker-actions)). For `discord`, it delegates to
[`notifications/discord-messages`](#notificationsdiscord-messages).

### Inputs

| Input | Required | Description |
|---|---|---|
| `MESSAGE` | ✅ | Message to send |
| `MESSAGE_TYPE` | ✅ | `github` or `discord` |
| `GITHUB_ORG` | — | `<owner>/<repo>` — required when `MESSAGE_TYPE` is `github` |
| `PR_NUMBER` | — | Pull request number — required when `MESSAGE_TYPE` is `github` |
| `GH_TOKEN` | — | Token — required when `MESSAGE_TYPE` is `github` |
| `WEBHOOK_URL` | — | Discord webhook URL — required when `MESSAGE_TYPE` is `discord` |

### Tests

```bash
cd notifications
bun install
bun test
```

---

## `notifications/pr-comment`

Turns a checker's output into one PR comment and keeps it current. `markdown-checks/spellcheck`,
`accessibility/axe-check`, `lighthouse`, and `ats-check` call it from their own run, so a caller gets
the comment by adding nothing. Call it directly only to comment on output from your own check.

| Input | Required | Default | Description |
|---|---|---|---|
| `KIND` | ✅ | — | `spellcheck`, `axe`, `lighthouse`, `ats`, `secrets`, or `failure` (a workflow's failure notice). Also names the comment's hidden marker |
| `DATA` | — | `""` | Required unless `DATA_PATH` is set. The checker's JSON output (`axe`: `AXE_VIOLATIONS`; `lighthouse`: `LIGHTHOUSE_RESULTS`; `ats`: `toJSON(steps.<id>.outputs)`; `failure`: `{workflow, subject, run_url}`). A clean result (such as `[]`) removes the old comment, except for `ats`, which keeps it. Empty fails the step, since it means the check step set no output. `failure` is the one kind that accepts empty |
| `DATA_PATH` | — | `""` | File holding the same JSON. Wins over `DATA`. A missing, unreadable or empty file fails the step. Use it for results over 128 KB |
| `COMMENT_KEY` | — | — | Slugified and appended to the marker (`KIND` `ats` + key `fullstack` = `ats-fullstack`), so one check run several times on a PR keeps one comment per run |
| `COMMENT_ON_PR` | — | `true` | `false` turns commenting off |
| `GH_TOKEN` | — | the job's `GITHUB_TOKEN` | Token that can write PR comments |
| `GITHUB_ORG` | — | the running repo | `<owner>/<repo>` |
| `PR_NUMBER` | — | the triggering PR | Pull request number. Setting it lets a `workflow_run` reporter comment, since its own event is not a PR event |
| `FAIL_ON_ERROR` | — | `false` | Other errors always fail the job. `true` also fails it when GitHub refuses the write (403 or 404), which otherwise only warns. A reporter that has nothing else to do sets it so a failed post is visible |

It runs the committed `notifications/dist` bundles by relative path rather than through
`uses: .../notifications@main`, so the action and its scripts always come from the same ref.
Formatting lives in `github-comments/format-comment`, the marker upsert in
`github-comments/upsert-comment`.

---

## `notifications/discord-messages`

Sends a message to a Discord channel through a webhook.

### Inputs

| Input | Required | Default | Description |
|---|---|---|---|
| `WEBHOOK_URL` | ✅ | — | Discord webhook URL |
| `MESSAGE` | ✅ | — | Message to send |
| `USERNAME` | — | `GitHub Actions` | Name the message is posted under |
| `AVATAR_URL` | — | — | Avatar shown next to the message |

### Example usage

```yaml
- name: 📩 Send Discord Message
  uses: alcash55/ac-composite-actions/notifications/discord-messages@main
  with:
    WEBHOOK_URL: ${{ secrets.WEBHOOK_URL }}
    MESSAGE: "Deploy finished"
```

---

## `format-message`

Turns the `SPELL_ERRORS` JSON from `markdown-checks/spellcheck` into a `# Spell Check` markdown PR
comment, one section per file. Falls back to a `# Too many errors to show full message, fix errors
to show fill issue list` heading with just the file list when the full body would exceed GitHub's
65536 character comment limit.

| Input | Required | Description |
|---|---|---|
| `SPELL_MESSAGE` | ✅ | Unformatted spellcheck output (JSON array of `{ file, output }`) |

| Output | Description |
|---|---|
| `FORMATTED_MESSAGE` | Formatted message for the target channel, empty string when there's nothing to report |

### Tests

```bash
cd format-message
yarn
yarn test
```

---

## `workflow-watchdog`

Alerts Discord when a scheduled workflow has not succeeded within its time limit. A notification
step inside a job cannot report a job GitHub never started, such as one refused over a spending
limit or a schedule that was disabled. This runs on its own schedule, so it catches those.

Only successful `schedule` runs on the target's default branch count, so a manual run does not hide
a broken schedule. A target that cannot be read is reported as unknown. Nothing is sent when every
target is healthy. An overdue target is reported again on every run until it succeeds.

### Inputs

| Input | Required | Description |
|---|---|---|
| `TARGETS` | yes | One target per line: `owner/repo workflow-file.yml max-age-hours`. Blank lines and `#` comments are ignored |
| `GH_TOKEN` | yes | Token with Actions read access to every target |
| `DISCORD_WEBHOOK_URL` | yes | Where alerts go |

### Outputs

| Output | Description |
|---|---|
| `OVERDUE_COUNT` | Targets past their limit or never successful |
| `UNKNOWN_COUNT` | Targets that could not be checked, including malformed lines |

The step fails on unknown targets, malformed or empty `TARGETS`, and undelivered messages. It
passes when overdue targets were reported.

Logs name targets by position only ("target 2"). Repo names, workflow names and run links appear in
the Discord message. Pass all three inputs from secrets: GitHub prints a step's inputs in the log
and masks only secret values.

### Choosing a limit

Use the workflow's interval plus a few hours, because GitHub often starts schedules late. 30 hours
suits a daily workflow and 180 a weekly one. The watchdog runs once a day, so an alert can arrive up
to 24 hours after the limit passes.

### Create the token

1. Open [new fine-grained token](https://github.com/settings/personal-access-tokens/new).
2. Set the resource owner to the account that owns the targets, and set an expiration date.
3. Under repository access, choose only the watched repositories.
4. Under repository permissions, set **Actions** to **Read-only**. GitHub adds Metadata read.
5. Generate the token and store it as a secret. When it expires, every target reads as unknown.

A fine-grained token covers one owner. Targets under a second owner need a second watchdog job.

### Example usage

```yaml
- uses: alcash55/ac-composite-actions/workflow-watchdog@main
  with:
    TARGETS: ${{ secrets.WATCHDOG_TARGETS }}
    GH_TOKEN: ${{ secrets.WATCHDOG_GH_TOKEN }}
    DISCORD_WEBHOOK_URL: ${{ secrets.WATCHDOG_DISCORD_WEBHOOK_URL }}
```

[`.github/workflows/workflow-watchdog.yml`](./.github/workflows/workflow-watchdog.yml) runs it daily
for this repo. It needs those three secrets and the repository variable `WATCHDOG_ENABLED` set to
`true`. GitHub disables schedules in a public repository after 60 days without activity, which
would stop the watchdog too.

### Tests

```bash
cd workflow-watchdog
yarn
yarn test
yarn build
```

Tests use an injected `fetch` and a local stub server. No request leaves the machine.

---

## `test-guard`

Reads a JUnit XML report and fails the step when too many tests were skipped, too few ran, any
test failed, or there is no readable report. A suite that skips itself because a service is
missing still exits 0. This catches that.

```yaml
- run: npx vitest run --reporter=default --reporter=junit --outputFile.junit=reports/junit.xml
- uses: alcash55/ac-composite-actions/test-guard@main
  if: ${{ !cancelled() }}
  with:
    REPORT_PATH: reports/junit.xml
    MAX_SKIPPED: "2"
    MIN_TESTS: "40"
```

### Writing the report

| Runner | Command |
|---|---|
| Vitest | `npx vitest run --reporter=default --reporter=junit --outputFile.junit=reports/junit.xml` |
| Bun | `mkdir -p reports && bun test --reporter=junit --reporter-outfile=reports/junit.xml` |
| pytest | `pytest --junitxml=reports/junit.xml` |

Bun needs 1.1.35 or newer. 1.1.34 accepts both flags, writes nothing and exits 0. Keep the
`mkdir -p`: Bun 1.4.2 does not create the directory, and it exits 0 when it cannot write the report.

**Bun leaves a test file that fails to load out of the report.** The report then shows no failure
for it. Keep Bun's exit code: if you pipe `bun test` into `tee`, set `shell: bash` or
`set -o pipefail`. A `MIN_TESTS` close to your real test count also catches a lost file.

**pytest leaves unfinished tests out of the report when a run is interrupted.** The tests that
finished still count, so the report can look healthy. Keep pytest's exit code the same way.

### Inputs

| Input | Default | Description |
|---|---|---|
| `REPORT_PATH` | required | JUnit XML file, relative to the workspace. It must resolve inside the workspace. |
| `MAX_SKIPPED` | `0` | Most skipped tests allowed. |
| `MIN_TESTS` | `1` | Fewest tests that must have run, not counting skipped ones. |

### Outputs

`TOTAL`, `SKIPPED`, `EXECUTED` and `FAILED`. They are set whenever the report could be read,
including when a limit fails the step.

### What counts

- Counts come from `<testcase>` elements, so nested suites count once.
- A `<testcase>` with no name, class name or result is not a test. pytest writes one when a run is
  interrupted before any test finishes.
- `todo` tests and pytest `xfail` tests are written as skipped, so they count against `MAX_SKIPPED`.
- A `<failure>` or `<error>` fails the step, inside a test case or on a suite.
- Each runner adds its own entries for broken hooks or files, so `TOTAL` can differ between runners.
- The failure message and job summary list up to 20 names.

### Fixtures

`test-guard/fixtures/` holds unedited runner output apart from two changes: absolute paths are
removed and hostnames are `localhost`. Recorded with Vitest 5.1.2 (Node 22.22.2), Bun 1.4.2 and
pytest 9.2.0 (Python 3.13.18).

---

## PR comments from checker actions

`markdown-checks/spellcheck`, `accessibility/axe-check`, `lighthouse`, and `ats-check` comment on
the pull request on their own, so the author sees what failed without opening the run log.

- **When:** only when the workflow runs on `pull_request` or `pull_request_target`, and
  `COMMENT_ON_PR` is not `false`.
  Callers must include the `synchronize` activity so pushes rerun the checks.
  Plain `pull_request:` includes it by default. If `types` is set explicitly,
  include `opened`, `reopened`, and `synchronize`. Avoid path filters that can
  skip a rerun needed to clear a previous result.
- **What:** spellcheck lists each misspelled word with up to 3 cspell suggestions and a `file:line` link to the line at the PR head commit (plain text when the repo or commit is unknown). axe lists each rule with
  impact, element count, help link, and the first three selectors, per route. Lighthouse lists every URL's four scores in a table per form factor, once any of them is under its floor. ATS shows the score
  once in its heading, then the breakdown and recommendations. Long lists are cut under GitHub's size limit with a "N more not shown" line.
- **One comment per check, updated in place.** Each comment starts with a hidden marker, for example
  `<!-- ac-composite-actions:spellcheck -->`, and a later run edits that comment rather than posting
  another. Comments from different checks never touch each other. A check that runs more than
  once on a PR (a matrix over resumes, axe on two sites) sets `COMMENT_KEY` so each run gets its
  own marker, such as `<!-- ac-composite-actions:ats-fullstack -->`. `ats-check` does this by
  itself from the resume filename, and its heading names the file: `ATS check (fullstack.pdf):
  needs work (88/100)`. Spellcheck, axe and Lighthouse take `COMMENT_KEY` but default to one shared comment per check.
- **A clean run removes the old comment** so fixed errors do not linger. ATS always keeps its comment,
  since a passing score is still the result. An empty source-mode diff also clears
  the previous spelling comment. A failed check does not count as a clean result.
- **Commit freshness:** each result names the PR head commit it checked, even when
  the score is unchanged. Before creating, updating, or deleting a comment, the
  reporter checks that the PR is still open at that commit. Superseded runs skip
  their writes. The API offers no atomic head-check-and-write operation, so callers
  should also cancel older runs using a concurrency group per PR and check. The
  resume workflow includes the resume path so matrix variants stay independent.
- **A refused write warns. Anything else fails the check.** GitHub answering 403 or 404 means
  the token can't write here (no `pull-requests: write`, or a fork PR), so the step warns and goes
  on. A formatter error, bad `DATA`, or any other API error fails the job, because hiding those
  left stale or missing comments nobody noticed.
- **Size limit:** Linux caps an environment variable at 128 KB. `axe-check` passes its results as a
  file (`DATA_PATH`), so their size does not matter. The other checkers pass `DATA`, and a larger
  result (thousands of misspelled files) fails the job with `Argument list too long`. The comment
  itself is cut to fit GitHub's limit and says how much it left out.
- **Permission:** the calling job needs `pull-requests: write` for the default `GITHUB_TOKEN`.
- **Escaping:** filenames, words, and selectors come from the PR, so they go inside code spans with
  a fence that cannot be closed early, and axe help text is escaped. Only `https` help links are kept.
- **Old comments:** `notifications` `delete-comment` skips marked comments, so it cannot delete them
  by a heading match.

```yaml
permissions:
  contents: read
  pull-requests: write
```

PRs from forks get a read-only `GITHUB_TOKEN` under `pull_request`, so they get the warning and no
comment. `pull_request_target` runs with write access, so use it only if you understand what it
exposes. Under that trigger, never let `lighthouse` build or serve a fork's code: `BUILD_COMMAND` and
`SERVER_COMMAND` run it in a job that holds a write token.

If you call `lighthouse` from your own job, set `persist-credentials: false` on `actions/checkout`, so
the build cannot read the token from `.git`.

A later run updates a comment only if a bot, or an owner, member or collaborator of the repo, wrote
it. If `GH_TOKEN` belongs to anyone else, each run posts a new comment.

The reusable workflows differ: `resume-analysis.yml` keeps its single combined spelling comment and
turns the spellcheck comment off, and posts only the ATS comment on top. `accessibility-analysis.yml`
comments through axe-check, and `lighthouse-analysis.yml`
comments through lighthouse.

---

## Reusable workflows

Called with `uses:` at the job level rather than the step level.

### `resume-analysis.yml`

Checks out the calling repo, then chains diff → spellcheck → ATS check → format → PR comment. The
combined comment carries the spelling errors, so spellcheck runs with `COMMENT_ON_PR: "false"` to
avoid posting them twice. The combined comment works for any caller that supplies `PR_NUMBER`.
The ATS check posts its own marked comment, named after the `RESUME` file, which needs a `pull_request` caller. Calling the workflow in a matrix over several PDFs gives one ATS comment per PDF. `ATS_THRESHOLD` (integer 0-100, default 70) sets the passing score; a lower score warns and does not fail the job. On
any step failure, a best-effort "Notify Step Errors" step posts a failure notice linking to the
failed run. Like the ATS comment it is keyed by `RESUME`, so each PDF in a matrix keeps its own
notice, and a passing re-run of that PDF removes it.
`DICTIONARY` (optional) is a path in the calling repo to a cspell config with that repo's own
words. Spellcheck merges it with the shared baseline, the same as its own `DICTIONARY` input.

```yaml
jobs:
  analysis:
    uses: alcash55/ac-composite-actions/.github/workflows/resume-analysis.yml@main
    with:
      RESUME: resumes/my-resume.pdf
      ORG: ${{ github.repository }}
      BRANCH: ${{ github.head_ref }}
      PR_NUMBER: ${{ github.event.pull_request.number }}
      ATS_THRESHOLD: 80 # optional, default 70
      DICTIONARY: .cspell-project.json # optional
    secrets:
      GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
      APILAYER_API_KEY: ${{ secrets.APILAYER_API_KEY }}
```

### `node-ci.yml`

Installs with `PACKAGE_MANAGER` (`npm` by default, and it must match the committed lockfile),
then runs the `lint`, `typecheck`, `test`, and `build`
scripts from `package.json`. A missing script fails the run, so a renamed or deleted script can't
turn a check off quietly. A project that really has no such script lists it in `SKIP_SCRIPTS`
(space-separated, such as `"typecheck build"`). Listing a script that does exist also fails, so
the skip list can't go stale. npm projects need a committed `package-lock.json`, because the
workflow runs `npm ci`.

```yaml
jobs:
  ci:
    uses: alcash55/ac-composite-actions/.github/workflows/node-ci.yml@main
    with:
      SKIP_SCRIPTS: "typecheck" # optional
```

### `portfolio-message.yml`

Sends a Discord webhook message. Inputs: `MESSAGE`, `WEBHOOK_URL`, `avatar_url`.

### `accessibility-analysis.yml`

Checks out the calling repo, runs [`accessibility/axe-check`](#accessibilityaxe-check), then fails
the job if any check has a violation. The action's docs explain each input.

| Input | Default |
|---|---|
| `RESULTS_PATH` | `""` |
| `ROUTES` | `""` |
| `BASE_URL` | `""` |
| `TAGS` | `wcag2a,wcag2aa,wcag21a,wcag21aa,wcag22aa` |
| `VIEWPORTS` | `""` |
| `COLOR_SCHEMES` | `light` |
| `RETRIES` | `1` |
| `WAIT_FOR` | `""` |
| `BLOCK_EXTERNAL` | `false` |
| `COMMENT_KEY` | `""` |
| `COMMENT_ON_PR` | `true` |

`BLOCK_EXTERNAL` and `COMMENT_ON_PR` are booleans here. The calling job needs
`pull-requests: write` for the comment. Without it you get a warning and no comment.

```yaml
jobs:
  accessibility:
    permissions:
      contents: read
      pull-requests: write
    uses: alcash55/ac-composite-actions/.github/workflows/accessibility-analysis.yml@main
    with:
      BASE_URL: https://staging.example.com
      ROUTES: "/ /about /contact"
```

**Set `COMMENT_KEY` when you call this twice on one PR** and the calls differ only in inputs such as
`ROUTES` or `WAIT_FOR`. Without it the calls share a concurrency group, so one cancels the other,
and they share one comment. `RETRIES` and `BLOCK_EXTERNAL` are not in the group either.

The group holds `BASE_URL`, `RESULTS_PATH`, `TAGS`, `VIEWPORTS`, `COLOR_SCHEMES` and `COMMENT_KEY`.
Keep them short, because GitHub rejects a group name of 400 characters or more. If `BASE_URL`
changes on every push, such as a preview URL, a newer run no longer cancels the older one.

### `lighthouse-analysis.yml`

Checks out the calling repo and runs [`lighthouse`](#lighthouse), which fails the job itself. The
action's docs explain each input.

| Input | Default |
|---|---|
| `BASE_URL` | `""` |
| `ROUTES` | required |
| `FORM_FACTORS` | `mobile desktop` |
| `MIN_PERFORMANCE` | `0.9` |
| `MIN_ACCESSIBILITY` | `0.9` |
| `MIN_BEST_PRACTICES` | `0.9` |
| `MIN_SEO` | `0.9` |
| `RUNS` | `3` |
| `AGGREGATION` | `median-run` |
| `CHROME_FLAGS` | `--no-sandbox --headless=new` |
| `LHCI_VERSION` | `0.15.1` |
| `RESULTS_DIR` | `.lighthouseci/results` |
| `WORKING_DIRECTORY` | `.` |
| `BUILD_COMMAND` | `""` |
| `SERVER_COMMAND` | `""` |
| `SERVER_READY_PATTERN` | `""` |
| `SERVER_READY_TIMEOUT` | `60000` |
| `PORT` | `4175` |
| `UPLOAD_ARTIFACT` | `true` |
| `ARTIFACT_RETENTION_DAYS` | `7` |
| `GITHUB_ORG` | `""` |
| `PR_NUMBER` | `""` |
| `COMMENT_KEY` | `""` |
| `COMMENT_ON_PR` | `true` |
| `FAIL_ON_ASSERTION` | `true` |

`UPLOAD_ARTIFACT`, `COMMENT_ON_PR` and `FAIL_ON_ASSERTION` are booleans here. `GH_TOKEN` is an
optional secret, not an input. The calling job needs `pull-requests: write` for the comment.

**This workflow cannot set up your toolchain.** You cannot add steps inside its job. If your
`BUILD_COMMAND` or `SERVER_COMMAND` needs bun or anything else the runner lacks, call the
[`lighthouse`](#lighthouse) action directly.

```yaml
jobs:
  lighthouse:
    permissions:
      contents: read
      pull-requests: write
    uses: alcash55/ac-composite-actions/.github/workflows/lighthouse-analysis.yml@main
    with:
      BASE_URL: https://staging.example.com
      ROUTES: "/ /about /contact"
```

Running it manually from this repo's Actions tab fails. A manual run passes no inputs, and the
action stops on the missing `BASE_URL`.

**Set `COMMENT_KEY` when you call this twice on one PR** with the same `BASE_URL` and
`WORKING_DIRECTORY`, for example to split `ROUTES` or `FORM_FACTORS`. Those three inputs are all
that separate the concurrency groups, so without it one call cancels the other.

Keep them short, because GitHub rejects a group name of 400 characters or more. If `BASE_URL`
changes on every push, a newer run no longer cancels the older one.

---

## Versioning & releases

**Not yet in effect** — this section documents the process; no tags exist in this repo as of this
writing. Everything is still consumed at `@main` (see the note at the top of this file). This is
prepared so that turning it on later is a documentation lookup, not a design discussion.

### Why this matters

Every consumer references `@main`. A bad push to any action here breaks every consumer immediately,
with no way for a consumer to pin to a known-good state and upgrade on its own schedule. Tags fix
that, but only once they exist and consumers actually move to them — creating a tag today changes
nothing for existing callers until they update their `uses:` lines.

### Scheme

Standard [SemVer](https://semver.org) tags (`vX.Y.Z`), plus a moving major-version tag (`v1`) that
consumers pin to instead of a full version — the same convention as `actions/checkout@v4`.

- **Major (`vX`)** — any breaking change: a renamed or removed input/output, an input that becomes
  `required` where it wasn't, a change to an existing output's meaning or format that a consumer
  could be parsing. `agents.md` already commits this repo to additive changes for exactly this
  reason — a major bump should be rare.
- **Minor (`vX.Y`)** — new action, new optional input/output, backward-compatible behavior change.
- **Patch (`vX.Y.Z`)** — bug fixes with no interface change (e.g. this sprint's `SPELL_ERRORS` /
  `CSPELL_ERRORS` output-name fix would have been a patch, had tags existed).

### Maintaining the moving `v1` pointer

`v1` is a branch-like tag: it always points at the latest `v1.Y.Z` commit. Cut a normal annotated
tag for the release, then force-move `v1` to it:

```bash
git tag -a v1.2.0 -m "Release v1.2.0"
git push origin v1.2.0

git tag -f v1 v1.2.0
git push origin v1 --force
```

The `--force` push only ever moves `v1` to a commit that already has its own immutable `vX.Y.Z`
tag — consumers who pinned to `v1.2.0` directly are never affected by a later `v1` move.

### Migrating consumers from `@main` to `@v1`

Once the first `v1` tag exists, each consumer changes its `uses:` lines from:

```yaml
uses: alcash55/ac-composite-actions/diff@main
```

to:

```yaml
uses: alcash55/ac-composite-actions/diff@v1
```

No other changes needed for a same-major upgrade. A future breaking change ships as `v2`, and
consumers migrate to it on their own schedule by bumping that one tag reference — `@main` keeps
tracking the latest commit for anyone who hasn't moved yet, but the intent is for everyone to move
off it.

### Proposed starting version

**`v1.0.0`**, cut from `main` once the `backend` half of this sprint's chain-repair work
(`markdown-checks/spellcheck`, `format-message`, `notifications`) is merged — that is the first
point at which `resume-analysis.yml` actually runs end to end and produces a real PR comment,
which is a reasonable definition of "the public interface works as documented." Tagging now, while
that chain is still broken, would tag a known-broken state as `v1.0.0`.

Exact commands, to be run from `main` after that merge (**not run as part of this sprint** — see
below):

```bash
git checkout main && git pull
git tag -a v1.0.0 -m "Release v1.0.0"
git push origin v1.0.0
git tag v1 v1.0.0
git push origin v1
```

**These commands have not been run.** Tagging is a public interface promise to every consuming
repo and is Alex's call to make, not something to do as part of routine devops work.

## Contributing

See [`agents.md`](./agents.md) for the composite action template, the rules that apply to every
action here, and the checklist for adding a new one.

### CI

`.github/workflows/ci.yml` runs on every pull request and installs + tests each action directory
listed in its matrix. A directory is added to the matrix once it has a real, passing `test` script
(`yarn test` or `bun test`) — that's a one-line addition to the matrix `include:` list, nothing
else in the workflow changes. Directories without a runnable test script yet are deliberately left
out rather than wired in to fail (see the comments in `ci.yml` for which ones and why).

### Bundled `dist/`

`diff`, `ats-check`, `format-message`, `notifications`, `security/betterleaks`,
`security/bitwarden-secrets`, `workflow-watchdog`, `test-guard`, `lighthouse`, and
`accessibility/axe-check` without `BASE_URL` run from a
committed `dist/` bundle instead of installing at invocation
time — [`esbuild`](https://esbuild.github.io/) inlines each action's dependencies into one file, so
those runs install nothing. `lighthouse` still installs `playwright` for its browser. Each bundled action's
`package.json` carries a `build` script (`yarn build`, or for `notifications`, `bun run build`)
that regenerates `dist/` from source; `ci.yml`'s `build-check` job runs that script on every PR and
fails if the committed bundle doesn't match a fresh one, so a source change without a rebuild can't
ship stale code.

`notifications` runs its bundle under `node`, not `bun`, and no longer sets up a bun runtime at
all: bundling inlines the real `undici` package `@actions/core` depends on, which is what let the
`ProxyAgent`-export gap in Bun's own built-in `undici` shim (fixed at runtime in #59 by pinning bun
to 1.1.38) happen in the first place. Once nothing in the bundle is bun-specific, there's no reason
to run it under bun.

`esbuild` over `@vercel/ncc`: ncc's default output for these actions ran past 380,000 lines because
it inlines every dynamically-imported package it can reach, including ones an action never actually
needs at runtime (see the `axe-check` carve-out below). `esbuild --minify` with the problem
dependencies marked `--external` keeps the same one-file-per-action shape at roughly 500 KB and
under 100 lines each — smaller than ncc's own `--minify` output, and every consumer of this repo
clones the difference.

esbuild's ESM output needs one fix `@vercel/ncc` didn't: a handful of these actions pull in
CommonJS dependencies (`@actions/http-client`'s `tunnel`, for one) that call the real `require` for
Node builtins like `net`. Plain ESM has no `require`, so each bundle's `build` script prepends a
one-line banner that recreates it via `createRequire(import.meta.url)` — a real `require` backed by
Node's own resolver, not a shim.

Two carve-outs, both for concrete reasons rather than left for later:

- **`accessibility/axe-check`'s self-driven mode** (`BASE_URL` set) still
  installs and runs from source. It dynamically imports `playwright` and `@axe-core/playwright` to
  drive a real browser, and a JS bundler has nothing useful to do with a browser driver package —
  the build script marks both `--external` so the bundle never tries. `RESULTS_PATH` (the path this
  action's own docs already recommend) on its own never reaches that import at all, so it bundles cleanly and
  needs no install of its own.
- **`markdown-checks/spellcheck` isn't bundled at all.** It shells out to the `cspell` CLI
  (`spawnSync`, then a check that its summary counted the file) rather than importing it as a library, so `cspell` and its dictionaries stay a real
  install no matter what happens to this action's own thin JS glue (`@actions/core`,
  `@octokit/rest`) — there's nothing for a bundle to buy here, and bundling just the glue would add
  a second install path for no real savings, since `cspell` is the expensive part and is needed on
  every real invocation regardless of mode.

`notifications/discord-messages` needed no changes: it already delegates the whole send to a
pinned third-party action (`MineBartekSA/discord-webhook`) rather than running its own script, so
it never had an install step to remove.
