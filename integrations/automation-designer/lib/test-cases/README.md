# lib/test-cases — expectations, test cases and suites

Output expectations for `ad test --expect`, and the persisted test cases behind
`ad test-case` (export, sync, run).

| File | Contents |
|---|---|
| `expect.ts` | `--expect` parsing and evaluation (`parseExpectation`, `evaluateExpectations`) and the conversion to and from stored assertions. |
| `case-file.ts` | The UI wire encoding ↔ a git-friendly case file (`caseFromWire`, `caseToWire`, `diffCases`, `serializeCaseFile`, `caseFileName`). |
| `expected-failure.ts` | A case's `expect: {status?, message?}` (the method should refuse): its stored form and its scoring (`checkExpectedFailure`). |
| `files.ts` | The on-disk export layout (`methodDirFor`, `readMethodMeta`, `readCaseFiles`, `writeMethodDir`). |
| `suite.ts` | A method's suite as case files (`fetchSuite`), contract checks against the method's inputs and outputs, verified writes (`createCase`, `updateCase`), and `planSync` / `applySync`. |
| `cases-table.ts` | `ad test --cases`: parse a JSON-array/JSONL cases file, refuse keys a row does not have (a misspelt `expect` passed unchecked), resolve every row's inputs up front, run one inline test per case (`runCases`): with `--compare-published` each case on the published copy right after, a tool error (auth / network / gateway) retried once and counted apart (`isToolError`), a progress callback per case. |
| `run-suite.ts` | `runSuiteCases`: `test-case run-suite --wait`, one `/chain/test` run per active case (or per case `--case` / `--match` picks), assertions evaluated locally; a case that checks nothing is PASS with `noChecks` and a warning. |

Related: [`../test-run.ts`](../test-run.ts) runs one inline test and returns the outputs map;
[`../test-suite.ts`](../test-suite.ts) summarises a suite for `test-cases` and `test-case list`.

## `--expect`

- Operators: `out=v`, `out!=v`, `out~=v` (contains), `out!~=v` (does not contain), `out>v`, `out<v`,
  `out>=v`, `out<=v`.
- `out.a[0].b=v` looks inside an output that holds JSON.
- The right-hand side is JSON when it parses, otherwise text; quote it to force a string. A
  double-quoted value is a JSON string (`\"`, `\\`, `\n` are decoded); a single-quoted one is
  taken as typed. A quoted JSON text (`'{}'`) equals an output wi-impl parsed from that text.
  Every test output arrives as text, so `"42"` equals `42`. Numbers compare by all their digits.
- `.size()` of a null output is 0 when the method declares it ARRAY, OBJECT or JSON (the test route
  sends an empty list as no value), and a failure otherwise, as the server scores it. Text is
  measured as text: `"42"` has size 2.
- Any failure exits 1 with `AD_TEST_EXPECTATION_FAILED`.

Stored assertions are advance-mode SpEL in the forms the server evaluates (checked on its own
test route): `#{lhs} eq|ne|gt|lt v`, `#{lhs.toString()}.contains('v') eq true|false` (`~=` /
`!~=`) and, for a list or `{}` with `=` / `!=`, `#{lhs.toString()} eq|ne '<compact JSON>'`, where
`lhs` is an output with an optional path and `.size()`. On that route a list output's
`toString()` is its compact JSON and an empty object's is `{}`, but a non-empty object prints as
a Java map (`{k=v}`), so whole-object equality is refused (`assertionValueProblem`). The `/chain/test`
route `run-suite --wait` uses gives an empty list or object no value (null), which equals `[]` / `{}`. The `neq` and infix `contains` forms wi-impl
wrote before score ERROR on the server; they read back raw and `legacyAssertionProblem` names
them. `run-suite` reports a case NOT_CHECKED (never PASS) when an assertion cannot be evaluated
locally, and runs inputs stored as `{}` ("no value") as null (`runnableInputs`).

## Expected failures

A case that checks a guard carries `expect: {status?, message?}`: it passes when the run is
refused with that HTTP status (the failing step's exit code) and a failure message containing
that text, and fails (never ERROR) when the method succeeds or refuses otherwise. The server
cannot score it: its scoring route (the AD screen's `POST /chain/test/execute/{uuid}`) answers a
refused run with HTTP 400 and evaluates no assertion (live 2026-12-16). So wi-impl scores it, in
`run-suite --wait` and `ad test --case`, and stores it with the case as one assertion that is
never true, `#{'expected failure'} eq '{"status":400,…}'`, read back into `expect`. The
server's own run then scores a run that succeeds as FAIL; a refusal stays ERROR there.

The message matched is the run's own failure (`executionStatus.message`), so a tolerated failure in
an earlier step does not count, reduced to its text: what custom code threw, the exit message, the
database's error or the route's own refusal. The source and stack the platform adds to a
custom-code failure are left out (`actual.detail` shows them); matching them passed any case whose
text appeared anywhere in the step.

## Case files and the export layout

```
<root>/<Category>/<method>/
  method.json        {name, category, uuids: {<env>: <chainUuid>}, inputs: {key: type}, outputs: [key]}
  cases/<case>.json  {name, description, inputs{fieldCode: value}, inputExtras?, expect?{status?, message?}, assertions[{output, op, expected} | {expression}]}
```

`export` without `--dir` prints `{chainUuid, env, method, total, cases}` as plain JSON instead
(a backup that `bulk --file` takes back).

Case files carry no ids and no env, so one directory syncs to several envs (`sync --env X`
uses `uuids[X]`). Keys are written in a stable order. `sync` builds a plan and applies it only
with `--apply`.

## Platform facts

- A method without a suite: the suite GET answers 200 with an empty body (wi-impl: no suite,
  0 cases). The first `POST /chain/testcases/{uuid}` creates the suite.
- `POST` stores every field. `PUT` replaces only inputs and assertions and silently keeps
  name, description and active.
- A case name over 96 characters gets a bare HTTP 500 (live 2026-11-26: 96 works, 97 fails;
  characters, not bytes). `checkCaseNameLengths` refuses it first on create, update, bulk and
  sync (`AD_TESTCASE_NAME_TOO_LONG`, naming each case and its length).
- `DELETE` is soft and the name stays reserved (`AD_TESTCASE_NAME_RESERVED`). No route lists
  deleted cases (the suite GET ignores `includeInactive`-style parameters), so `applySync`
  skips every delete once a create or update has failed.
- The bulk route rejects the documented body shape, so `bulk` creates cases one at a time.
- Stored input values are JSON text of a `{"value": …}` wrapper and come back re-spaced:
  compare decoded, never bytes. A null input is stored as `{"value": null}` (`inputExtras.raw`
  on a null is dropped), and inputExtras for an input the case does not hold are left out with a
  warning: nothing stores them, so they made the read-back differ.
- The store keeps every input row it is given, one fieldCode twice included (live 2026-12-16;
  `test-case list` counts rows). The case file keeps one value per input, the row holding a value
  (`duplicateInputs` names the others); `export` flags each as `duplicate-input` and `run-suite
  --wait` warns. An update or sync rewrites the case with one row per input. A method save drops
  the rows of an input the method no longer has (live, V2 save).
- The server's own suite run is not observable: `testsuite/execute` returns at once,
  `testsuite/report` is not per chain, and the suite status does not reflect failing
  assertions. That is why `run-suite --wait` runs the cases itself, like `ad test --case`.

Every write is contract-checked first and verified by reading the suite back. The check also
reports, without blocking, a TEXT/STRING input holding the text `"{}"` (`text-input-braces`):
unlike the platform's raw `{}`, it runs as that string.

Up: [`../README.md`](../README.md)
