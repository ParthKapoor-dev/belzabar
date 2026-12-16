# @belzabar/migrations

`wi-impl migrate …` — list, trigger and inspect builds of a Jenkins migration job that moves
Automation Designer (AD) methods and Page Designer (PD) pages between environments.
Migrations run through Jenkins only; the Jenkins REST client lives in [`lib/jenkins/`](lib/jenkins/README.md).

## Role in the monorepo

- Depends only on `@belzabar/core` (config, http, args, confirmation, platform entity GETs and
  entity cache eviction).
- `apps/cli` mounts [`registry.ts`](registry.ts) as the `migrate` namespace.
- `migrate` is **not env-aware** (`NOT_ENV_AWARE_NAMESPACES` in `apps/cli/bin/options.ts`): the
  Jenkins profile names the source and target, so envelopes carry no `meta.env` and `--env` is not needed.

| Directory | Contents |
|---|---|
| [`commands/`](commands/README.md) | One folder per `wi-impl migrate` command |
| [`lib/`](lib/README.md) | Arg specs, profile discovery, pre-flight, console parsing, artifacts, Jenkins client |
| [`tests/`](tests/README.md) | Unit tests over a faked transport and sanitized Jenkins captures |

## Exports

| Export | Resolves to |
|---|---|
| `@belzabar/migrations` | `lib/index.ts` — the lib barrel, including the Jenkins client |
| `@belzabar/migrations/registry` | `registry.ts` — static, sorted command registry |
| `@belzabar/migrations/lib/<file>` | any `lib/*.ts` module |

`scripts/fixtures/capture.ts` uses the barrel (`assertJenkinsAuth`, `buildHeaders`) for its
read-only Jenkins captures.

## Commands

| Command | Kind | What it does |
|---|---|---|
| `wi-impl migrate profiles` | read | Profile choices of the job, grouped by client; cached 24 h |
| `wi-impl migrate run` | **write** | Confirms, triggers a build, follows its console, parses the report |
| `wi-impl migrate status` | read | Build status, result and parameters |
| `wi-impl migrate logs` | read | ANSI-stripped console of a build |

Flags and examples: each command's `help.txt` (`commands/<cmd>/help.txt`) or `wi-impl --help-full`.

## Configuration

`Config.getJenkins()` reads `~/.wi-impl/config.json` → `jenkins`, falling back to trusted
environment variables (the config file wins):

| Key | Env fallback | Notes |
|---|---|---|
| `baseUrl` | `WI_IMPL_JENKINS_URL` | Jenkins root URL |
| `user` | `WI_IMPL_JENKINS_USER` | |
| `password` (+ `passwordEncoding`) | `WI_IMPL_JENKINS_PASSWORD` | API token or password |
| `migrationJob` | `WI_IMPL_JENKINS_JOB` | Required, no default; may be a folder path (`a/b`) |
| `profileEnvs` | — | Optional map of profile segment → wi-impl env, e.g. `{ "devx": "dev" }` |

A missing URL, user, password or job fails `MIGRATE_JENKINS_CONFIG_MISSING`.

Runtime file: `~/.wi-impl/migrations/jenkins-profiles.json` (profile cache).

## Key behaviour of `migrate run`

- **Confirmation.** Every run, `--dry-run` included, is confirmed before any Jenkins request:
  `--yes` proceeds, a terminal is prompted, `--llm` or a non-TTY without `--yes` fails
  `MIGRATE_CONFIRMATION_REQUIRED`.
- **Strict flags.** Unknown flags (`MIGRATE_UNKNOWN_FLAG`, with did-you-mean), bad values
  (`MIGRATE_INVALID_FLAG_VALUE`) and stray positionals (`MIGRATE_UNEXPECTED_ARG`) fail before
  anything runs; so do `--module` + `--module-custom` (`MIGRATE_MODULE_CONFLICT`) and report or
  status modules without `--migration-id` (`MIGRATE_MIGRATION_ID_REQUIRED`).
- **Profiles and envs.** A profile is `<source segment>_<target segment>`. Segments map to wi-impl
  envs only through `jenkins.profileEnvs` (keys case-insensitive); there is no built-in mapping.
  `--source-env`/`--target-env` must agree with the profile (`MIGRATE_ENV_PROFILE_MISMATCH`);
  a missing one is taken from the profile's mapped segment, so with a mapped profile one flag
  (or none) is enough. When an end stays unknown because its segment is unmapped, both flags
  must be given (`MIGRATE_ENV_PROFILE_UNVERIFIED`, `details.unmappedSegments`, the message shows
  the `profileEnvs` entry to add). An env pair
  alone derives the profile only when each env maps to exactly one segment
  (`MIGRATE_INVALID_ENV_PAIR`).
- **No route.** A profile that is not a Jenkins choice (`MIGRATE_PROFILE_NOT_FOUND`) or an env
  pair that derives none (`MIGRATE_INVALID_ENV_PAIR`) names the routes the matching client has,
  e.g. "ACME has dev→qa, qa→stage, …; no dev→stage", a two-build path when one exists, and for an
  env pair the one profile that fits (`details.routes [{client, routes, profiles}]`, `via`,
  `suggestedProfile`; `lib/routes.ts`). An env name matches a segment through `profileEnvs` or,
  unmapped, when every word of it is in the segment (`acme-qa` → `qaacme`).
- **Clients** are the job's `--- <client> ---` divider groups in the `PROFILE_NAME` choices,
  discovered from Jenkins. An explicit `--client` must be the profile's group
  (`MIGRATE_CLIENT_PROFILE_MISMATCH`); an unlisted profile keeps the explicit client.
- **Pre-flight.** AD and PD ids are resolved on the profile's source env before the trigger:
  missing ids fail (`MIGRATE_TARGET_NOT_FOUND`), a PD draft id is swapped for its published id
  (or fails `MIGRATE_TARGET_DRAFT_UNPUBLISHED`), AD ids must be non-numeric uuids
  (`MIGRATE_TARGET_ID_INVALID`) that come back unchanged (`MIGRATE_TARGET_ID_MISMATCH`). A skipped
  pre-flight is a warning in `meta.warnings`. An `AD_Method` batch of several ids is also checked
  for members that call each other (V2 bodies: a step's serviceName / methodName or
  automationAPIId): the service fails a caller whose callee is new on the target, so this is a
  warning that names the calls and suggests waves, callees first (`data.batchCalls`,
  `data.waves`). Every method an `AD_Method` / `AD_Service` batch calls is looked up on the
  target by category/name: the service refuses the whole batch when one is missing ("dependent
  method(s) … not found in the destination environment"), so each missing callee is a warning
  (`data.calleeCheck {targetEnv, checked, missing, errors}`; skipped with a warning when the
  target env is unknown or not configured). An AD **draft** (editor) uuid is a warning: it
  migrates only the draft and leaves the target's published version unchanged (the report still
  says COMPLETED); the warning names the published uuid to pass instead (not swapped). The
  confirmation lists the pre-flight warnings and, for AD, that the build copies the source's
  draft as well as its published version. See [`lib/README.md`](lib/README.md).
- **After the trigger** every failure keeps its code and adds `details.buildTriggered: true`
  plus `jobUrl` / `queueUrl` / `buildNumber` / `buildUrl` when known; unless the build itself
  failed (`MIGRATE_RUN_FAILED`) the message says not to re-run and names `wi-impl migrate status <n>`.
- **Outcome.** A SUCCESS build can migrate nothing: the script skips a method whose version is
  the same on source and target. For a followed, non-dry build of ids `data.outcome` is
  `MIGRATED`, `PARTIAL` or `NOTHING_MIGRATED` (`migrationOutcome` in `lib/report.ts`), each
  unchanged id is a warning, and human output warns instead of reporting success. The run stays
  `ok`; `--strict` fails `MIGRATE_NOTHING_MIGRATED` / `MIGRATE_PARTIALLY_MIGRATED` (without the
  do-not-re-run hint: the build finished).
- **Target cache.** After a followed, non-dry `AD_Method` or `PD` build whose target env is known
  (`--target-env` or `jenkins.profileEnvs`), wi-impl drops its cached copies of the ids on that env
  (core `invalidateEntityCache`: the method or page cache, plus a dirty mark in the AD method
  index) and reports `data.cacheInvalidated {env, ids}`. For `AD_Method` it also clears the
  target **server's** compiled cache for the ids (`lib/target-cache.ts`): 5 rounds, 1 s apart,
  because one request reaches one server of a load-balanced env. `data.serverCache` lists the
  rounds (`okRounds`, `verified`), or `skipped` when the target env is not configured locally; an
  unverified or skipped clear is a warning with the `wi-impl cache --env <env> --repeat 5 …`
  command to run. Best effort; it never fails the run.
- **Failed entities.** A followed, real build fails when any entity FAILED, even when Jenkins
  says SUCCESS: `MIGRATE_ENTITY_FAILED` (or `MIGRATE_RUN_FAILED` for a failed build), with
  `details.failedEntities [{id, name, kind, reason, reasonFrom}]`. The reason comes from the
  console's `FAILED ITEM` line; when only the report row says FAILED, wi-impl triggers the job's
  `PD_MIGRATION_STATUS` / `AD_MIGRATION_STATUS` build for the migration id and reads it there
  (`details.statusBuild`; `lib/status-build.ts`). When the service refused the whole batch
  (`Migration failed (HTTP n): {…}`, no per-item line), `MIGRATE_RUN_FAILED` carries its message
  (`details.serviceErrors`) and the missing called methods (`details.missingDependents`).
- **Aliases do not travel.** A migration carries a renamed AD method's new name, not its alias:
  the target keeps the old alias, which still holds that name. A later method with that name
  fails "A method or alias with this name already exists"; the error adds that aliases are not
  migrated and how to find the holder (`wi-impl ad find --exact <name>`).
- **Background mode.** When the service answers "Migration running in background (HTTP 206)" the
  script fails the build, but the ids may still land. wi-impl does not report
  `MIGRATE_RUN_FAILED`: for `AD_Method` it reads each id's published version on the source and
  polls the target (15 s apart, up to 5 min; `lib/landing.ts`) until it matches.
  `data.background {landed, notLanded, rows, waitedMs}` and `data.outcome` (MIGRATED / PARTIAL /
  NOTHING_MIGRATED) come from that check; each id that did not land is a warning, and only the ids
  that landed get the target cache clear. When it cannot check (envs unknown or not configured,
  PD), `data.outcome` is `BACKGROUND` with `data.background.skipped`.
- **Step check.** After a successful `AD_Method` build, each migrated method's step inputs on the
  target are compared with the source (V2 bodies, both envs configured): a caller can lose step
  input mappings on the target while the versions match. Differences are warnings and
  `data.stepCheck.methods [{id, name, differences}]` (`lib/chain-steps.ts`).
- **Progress** lines (`[migrate] …`) go to stderr in every output mode, `--llm` included; `--quiet`
  turns them off.
- `--dry-run` only sends `DRY_RUN=true`: it is still a real Jenkins build.

## Testing

```bash
bun test integrations/migrations      # from the repo root; or `bun test` in this folder
```

`bunfig.toml` preloads a temporary `WI_IMPL_HOME`. See [`tests/README.md`](tests/README.md).
