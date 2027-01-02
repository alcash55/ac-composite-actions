# agents.md — ac-composite-actions

Guidelines for AI agents working in this repo. This is a library of reusable GitHub Actions composite actions and reusable workflows, consumed by other repos via `uses: alcash55/ac-composite-actions/<action>@main`.

---

## Repository Layout

```
ac-composite-actions/
├── ats-check/            # Parse resume PDF + score ATS compatibility
├── diff/                 # Get PR diff
├── format-message/       # Format a notification message
├── markdown-checks/
│   └── spellcheck/       # Spellcheck markdown diffs
├── require-secrets/      # Fail early and name every missing secret
├── health-check/         # Request a URL with retries and an optional JSON check
├── notifications/        # Send GitHub PR comments or Discord webhooks
│   └── pr-comment/       # Marker-based upsert of one checker comment per PR
├── security/
│   ├── betterleaks/      # Secret scan over PR commits or full history
│   └── bitwarden-secrets/ # Fetch secrets from Bitwarden Secrets Manager (free plan)
├── workflow-watchdog/    # Alert Discord when a scheduled workflow stops succeeding
├── test-guard/           # Fail on skipped, missing or failed tests in a JUnit report
├── .github/
│   └── workflows/
│       ├── resume-analysis.yml      # Reusable: diff + spellcheck + ATS check + notify
│       ├── accessibility-analysis.yml
│       └── portfolio-message.yml
├── package.json
└── yarn.lock
```

Each top-level directory is one composite action. The directory name is its identifier in `uses:` references.

---

## Composite Action Structure

Every action has an `action.yml`:

```yaml
name: My Action
description: What this action does

inputs:
  MY_INPUT:
    description: What this input is for
    required: true
  OPTIONAL_INPUT:
    required: false
    default: "some-default"

outputs:
  MY_OUTPUT:
    description: What this output contains
    value: ${{ steps.my_step.outputs.MY_OUTPUT }}

runs:
  using: "composite"
  steps:
    - name: Do the thing
      id: my_step          # required on any step that sets outputs
      shell: bash          # always specify explicitly — composite actions have no default
      run: |
        echo "MY_OUTPUT=some-value" >> $GITHUB_OUTPUT
      env:
        MY_INPUT: ${{ inputs.MY_INPUT }}  # pass inputs via env, not inline interpolation
```

### Critical rules

- Always `using: "composite"`.
- Always `shell: bash` on every `run:` step — there is no default shell in composite actions.
- Pass inputs to scripts via `env:` — never interpolate directly into `run:` strings (injection risk).
- Use `echo "KEY=value" >> $GITHUB_OUTPUT` for outputs. Never use the deprecated `::set-output::` syntax.

---

## Multi-line Outputs

For multi-line values (e.g., markdown reports):

```bash
{
  echo "REPORT<<EOF"
  cat report.md
  echo "EOF"
} >> $GITHUB_OUTPUT
```

---

## Reusable Workflows (`workflow_call`)

Workflows consumed by other repos use `workflow_call`:

```yaml
on:
  workflow_call:
    inputs:
      SOME_INPUT:
        required: true
        type: string        # string, boolean, or number only
    secrets:
      MY_SECRET:
        required: true
```

Secrets passed via `workflow_call` must be explicitly forwarded to action steps in `with:` — they are not automatically available as env vars.

---

## Chaining Action Outputs

```yaml
steps:
  - name: Step A
    id: step_a
    uses: alcash55/ac-composite-actions/action-a@main
    with:
      INPUT: ${{ inputs.SOME_INPUT }}

  - name: Step B
    uses: alcash55/ac-composite-actions/action-b@main
    with:
      PREV_OUTPUT: ${{ steps.step_a.outputs.A_OUTPUT }}
```

`id:` is required on any step whose outputs you reference downstream.

---

## Adding a New Action

1. Create `<action-name>/action.yml` following the template above.
2. If the action runs a script, add it under `<action-name>/src/` and call it from the step's `run:`.
3. Update the root `README.md` with inputs, outputs table, and an example usage block.
4. If wiring it into a reusable workflow, add the step in the appropriate `.github/workflows/*.yml`.

### Breaking changes

This repo is consumed at `@main` by other repos — there are no versioned releases. Removing or renaming an input/output is immediately breaking. Prefer additive changes: new optional inputs with defaults, keep old outputs alongside new ones.

---

## PR comments from checkers

A checker that has a result an author should see ends with a `notifications/pr-comment@main` step
(see `markdown-checks/spellcheck/action.yml`). Give it a `KIND`, add a formatter to
`notifications/github-comments/format-comment/index.js`, and add `COMMENT_ON_PR` (default
`"true"`), `GH_TOKEN`, `GITHUB_ORG`, and `PR_NUMBER` inputs. The hidden marker comes from `KIND`, so
two checks never overwrite each other. A check a caller may run several times on one PR (a matrix
over files) also takes `COMMENT_KEY` and forwards it; pr-comment slugifies it and appends it to the
marker (`ats-fullstack`). Without it, the runs overwrite each other. Do not post checker comments through `delete-comment` and
`send-comment`: they match by heading and one check can delete another's comment. Never interpolate
PR content into a comment without `codeSpan` or `escapeText`. Rebuild `notifications/dist` with
`bun run build` after any change under `notifications/github-comments`.

---

## Node.js Scripts (`@actions/core`)

For actions with non-trivial logic, use Node.js with `@actions/core`:

```ts
import * as core from "@actions/core";

const myInput = core.getInput("MY_INPUT", { required: true });
core.setOutput("MY_OUTPUT", result);
core.info("Log message");
core.setFailed("Something went wrong"); // exits with failure code
```

If the action's dependency graph is fully self-contained (no CLI subprocess like `cspell`, no
runtime asset lookup like a browser driver), commit a `dist/index.js` built with
[`esbuild`](https://esbuild.github.io/) (`"build": "esbuild index.js --bundle --platform=node
--target=node18 --format=esm --minify --outfile=dist/index.js"` in `package.json`) and point the
step at `node ${{ github.action_path }}/dist/index.js` — no install step needed. Add the directory
to `ci.yml`'s `build-check` matrix so a source change without a rebuild fails CI instead of shipping
stale code.

If a CommonJS dependency in the graph calls the real `require` for a Node builtin (`tunnel`,
pulled in by `@actions/http-client`, is the one that's bitten this repo), add
`--banner:js="import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);"`
to the build script — plain ESM has no `require` of its own, and this recreates a real one instead
of leaving a bundler-generated stub that throws at runtime.

If a dependency is dynamically imported specifically so requiring the module never pays for loading
it (a browser driver behind a feature flag, say), mark it `--external` in the build script rather
than letting the bundler inline it. Verify by actually running the bundle on both the path that
should stay install-free and the path that still needs the external package, not by assuming a
clean `esbuild` exit means both work — `accessibility/axe-check/action.yml` and
`markdown-checks/spellcheck/action.yml` show the pattern for keeping
`yarn install --frozen-lockfile --production --non-interactive` on the branch that still needs it,
with a comment saying why.

If the action isn't self-contained at all — it shells out to a CLI the bundle can't inline, cspell
being the example here — a bundle can't remove the install step. Keep the install and say why in a
comment, the way `markdown-checks/spellcheck/action.yml` does.

---

## Common Mistakes

| Mistake | Fix |
|---|---|
| Missing `shell: bash` | Add to every `run:` step |
| Using `::set-output::` | Use `echo "KEY=val" >> $GITHUB_OUTPUT` |
| Secrets not forwarded to called actions | Explicitly wire via `with:` |
| Missing `id:` on a step that sets outputs | Add `id: step_name` |
| Interpolating secrets directly in `run:` | Pass via `env:` on the step |
