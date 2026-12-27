# TMF for OpenClaw

[Project home](../../../README.md) · [60-pair evaluation](../../../docs/validation/2026-12-18-reflex.md) · [Other hosts](../README.md)

Use this developer preview when one coding agent may change source another has read. It works where the caller can see the changed dependency on disk. It does not sync separate worktrees or watch branches on a remote.

## Two-stage installation (rc11)

Directory installs now use **rollout.ts**. Both staged builds default to
**prepare**: existing evidence stays enforced; new JSON and Python source-v1
observations are off. The **opt-in** build accepts `"sourceRollout":"active"`
on an individual repository entry. The **prepare-only** build ignores such
an opt-in with a warning. Verify the route before relying on this policy.
See [the staging and rollback guide](SWITCH.md) for the two-build test.
Do not use a direct link to the active development engine `index.ts` for
this procedure. The demo and ten local contract checks exercise that engine,
not the effective policy in your installed configuration.

## Try it without a gateway

Use Git, Node.js 24 with npm, and Python 3.10+ with `python3` on PATH. Start at the repository root.

```sh
cd integrations/reflex/openclaw-plugin
npm ci --ignore-scripts
node demo.cjs
```

[The demo](demo.cjs) creates a temporary Git repository. Two scripted sessions call the real before and after callbacks with simulated tool results. Look for `need_read`, `stale_retry`, `ALLOWED` and then `CONFIRMED`. Both refusals must leave the target absent. The demo checks the revised file and pending state separately. It needs no API credentials, model or gateway. It does not change your OpenClaw configuration.

### Local readiness check (rc11)

After installing the plugin dependencies above, point this command at a **trusted**
OpenClaw 2026.12.17 package directory. It runs the package's real file tools in
temporary Git projects. It does not contact a model, load your Gateway settings,
write your project, or verify which plugin your Gateway has activated.

```sh
TMF_OPENCLAW_ROOT=/absolute/path/to/node_modules/openclaw PYTHON=python3 npm run --silent check:local
```

- Exit 0 / `host_verified`: all ten named JS and Python checks passed, including
  Write, Edit, Apply Patch, reread, explicit keep and another source change.
  This is evidence about these local fixtures only. Java is not in this check.
- Exit 2: a prerequisite was missing or the host version was not tested.
  Exit 1: a selected check failed or did not return a passing result.
- Before deployment, verify the live plugin entry, tool registration, workspace
  and index separately. Resolve pending edits before switching versions. Back up
  code, configuration and the matching state together. A rollback to rc10 cannot
  interpret the new protocol bindings; do not count on recovering a pending
  protocol notice by downgrading.

## Run the full plugin tests

The demo above works without Java. The full test suite also exercises a Java project, so it needs a JDK (tested with 17) and TMF's Python Java parser extra. From the same plugin directory after `npm ci`, use a virtual environment. On macOS or Linux, run

```sh
cd ../../..
python3 -m venv .venv
. .venv/bin/activate
python3 -m pip install -e ".[java]"
cd integrations/reflex/openclaw-plugin
npm run typecheck
node --test --test-concurrency=1 tests/*.test.cjs
```

If you set `PYTHON` explicitly, point it at that environment's interpreter. A missing `tree_sitter` module means the interpreter running the test cannot import the Java parser.

### Test the published host's tools

The separate CI contract suite runs the real coding tools, before-call wrapper, hook registry and after-call dispatcher from **OpenClaw 2026.12.17**. It exercises relative and absolute targets, Unicode, pages, two sessions, a second upstream change and multi-file edits. It also runs Python and compiles and runs Java examples. Use the prerequisites above and a UTF-8 locale (including for JDK 17). It does not call a model, start a Gateway or install a plugin into your profile. From the plugin directory after the steps above:

```sh
host_tmp=$(mktemp -d)
npm install --prefix "$host_tmp" --ignore-scripts --no-audit --no-fund --no-save openclaw@2026.12.17
TMF_OPENCLAW_ROOT="$host_tmp/node_modules/openclaw" npm run test:host
```

These tests use private modules specific to that published build. Check the raw tool results and update the pinned test harness deliberately when changing hosts. A missing or incompatible host fails the suite rather than falling back to invented receipts. Verify actual Gateway activation separately.

## Link a checkout

1. Keep the whole TMF checkout together. The plugin uses sibling Python scripts and the engine in the checkout. A standalone copy of this folder or a PyPI-only installation is insufficient.
2. In a test profile, review the plugin and back up your existing configuration. From the plugin directory, run `openclaw plugins install --link .`. This links the local directory, so subsequent edits there affect the host.
3. Merge the following entry into `plugins.entries`. Replace both absolute paths. The repository is the project the agents edit. The Python interpreter must be able to run TMF. Keep one unambiguous repository match per target file.

```json
{
  "tmf-reflex": {
    "enabled": true,
    "config": {
      "enabled": true,
      "mode": "block",
      "python": "/absolute/path/to/python3",
      "repos": [
        { "repoRoot": "/absolute/path/to/task-repo" }
      ]
    }
  }
}
```

4. Apply the profile's normal reload or restart procedure. Check your plugin allowlist. Run `openclaw plugins inspect tmf-reflex --runtime --json` and look for `before_tool_call` and `after_tool_call` under `typedHooks` on hosts that support runtime inspection. Verify that the gateway dispatches both `before_tool_call` and `after_tool_call` for the same invocation. A listed plugin alone cannot prove interception. See the [OpenClaw plugin commands](https://docs.openclaw.ai/cli/plugins) and [configuration schema](openclaw.plugin.json).
5. Test in a disposable project. Have A read a local TypeScript module, then let B change an export in that checkout. Have A write a different file importing it. Verify the attempted write is refused before it reaches disk. A read by B should not satisfy A's reread requirement. If the write proceeds, check the matched paths, session IDs, read results and hook delivery before relying on the integration.

The default state directory is `<repoRoot>/.tmf`. To store state elsewhere, specify an absolute `stateRoot` ending in `.tmf` under the repo entry. Keep state private and out of Git.

**Linked workspace roots (rc10).** When the configured checkout is the host's workspace or below it, the plugin resolves the workspace directory before routing files. The tools can report the workspace path even when the request used the physical path. This maps the workspace prefix only, not arbitrary symlinks below it. Keep the root stable while the plugin is loaded. If the link changes, check which checkout you intend to use and reload the plugin before resuming. Verify the new checkout rather than carrying an old decision across the change.

## Direct Python scripts and short read receipts (rc16)

Two independent **opt-in** repository settings; neither is enabled by
`sourceRollout` alone. Example for a warmed project that actually runs
`python ops/invoice.py`:

```json
{
  "repoRoot": "/absolute/path/to/project",
  "sourceRollout": "active",
  "pythonScriptEntries": ["ops/invoice.py"],
  "readReceiptChars": 8000
}
```

- **Script entry.** List exact repository-relative POSIX file paths, not
  directories, patterns or a search path (up to 128 entries, 512 characters
  each). Use files in a subdirectory; root-level modules already use the
  ordinary resolver. In a declared entry, `import tax as t; t.rate(n)` or
  `from tax import rate; rate(n)` may refer to `ops/tax.py`. This is for
  simple direct function calls, not `python -m`, dynamic imports, arbitrary
  path changes, sibling packages, dictionary or receiver inference. No
  project code is imported. A matching name alone is not evidence: the
  usual verified read, content, changed-use and budget checks still apply.
  Competing root/sibling modules, links and standard-library name conflicts
  are not resolved as siblings. An ambiguity may generate a partial-coverage
  advisory, **not** a change verdict. Warnings queued for prompt delivery
  need an allowed prompt hook.
- **Receipt budget.** For hosts that shorten text before delivering it to
  the after hook, choose 256–8,000 UTF-16 code units (8,000 tested with
  OpenClaw 2026.12.17). The plugin may shorten a native source read's
  line limit **before dispatch**, including room for the continuation.
  It never requests extra lines or reads subsequent pages on your behalf.
  Follow the tool's actual next offset until done. This is a target, not
  a hard size cap: an oversized single line cannot be split safely. A clipped
  response is not a verified page, even if its metadata contains the missing
  text. The host must pass the effective arguments and the same invocation
  identity back to the plugin. Pages must match one file version and one
  session instance. The existing Python size limit (1 MiB) still applies.

Where the host supplies a session instance ID, a chat key and a notice alone
cannot confirm a keep. If the tool factory exposes only the chat key, the
same invocation's before-hook must identify the owner. A conflicting instance
in either context, or a missing proof of identity, cannot stand in for a
reread or a choice. On legacy hosts with no instance IDs, use distinct keys.

A host can load a captured copy of the plugin directory without the Python
helpers. Keep the original checkout available. The plugin uses its adjacent
installation first, then the host's original entry/directory or an explicit
absolute `tmfRoot` checkout with matching plugin source. Do not set
`tmfRoot` to the project being edited. An unavailable checker is an
`engine_error` on a warmed Python write, not a successful freshness check.
An explicit `not_warmed` decision is still **not** protection.

For an end-to-end check, use a disposable copy and the actual gateway.
Read a multi-page sibling, edit the caller, then change a comment **inside**
the imported function. Editing its call again must stop before disk. Check
that incomplete rereads cannot confirm a keep, one verified retry commits,
and the next dependency change re-arms the check. Repeat with the interpreter
unavailable: the target must not change. Test a clean unchanged write too.
The ordinary plugin does not intercept a separate shell or provide a file lock.

## What the plugin can see

The plugin examines tool arguments, returned text and local files. A TypeScript or JavaScript read must cover the whole file, possibly in verified pages at the same version, to record its fingerprint. Each reader has its own baseline.

**Target first.** Before Write, Edit or Apply Patch, compare each previously observed script target with this session's baseline, even without imports. A change anywhere in that file, including a comment, can trigger `need_read` before any hunk is applied. Read the current file in the same session and resubmit the edit you choose. This target-only check does not demand different text or replay the write. If the file changes again, the check runs again. If a previously observed file disappeared, check for a deletion or move; no new name or replacement is assumed.

A matching successful receipt and verified disk contents for the entire operation advance only the writer's existing baseline. An acknowledged deletion or move retires the writer's old path. Partial reads and writing an unobserved file do not create a whole-file read. This is a before/after check, not a lock against concurrent filesystem changes during a tool call.

**Imports are checked separately.** A comment-only change, unrelated export or behavior-preserving rewrite in an imported file can still stop a correct proposal. Rereading alone does not select the old draft. In this checkout, the agent can keep it explicitly (see below). This preview is not recommended as a default hard stop for all projects.

**Absent imports (rc12).** An explicit relative JSON import or a
local script path probed by the TypeScript resolver that this reader previously
read in full can now produce a missing-path notice. If resolution falls back,
the notice names the current candidate, not a guessed rename. It does not prove
which module a runtime loader would select. Non-files and symlinks are not
evidence of deletion. Dynamic specifiers and imports outside traversal limits
remain outside this check.

Remove the reference, or check the reported absence and explicitly keep the
draft. A missing path needs no impossible Read; other changed files still do.
The paired successful receipt, disk contents and absence must agree. Only
then is a digest written in script-absence for this reader, target and import.
This is not a stored authorization. A fresh read or copying the state directory
can cause a new notice. The checker is not a filesystem lock.

If the host permits `before_prompt_build` and provides `currentUserMessage`, the plugin also keeps the latest message in memory for that session. It can pass the text to a local Python helper for Java framework checks when `TMF_JAVA_CLASSPATH` is set. Some Java dependencies may go unrecognized without that context. The scripted TypeScript demo needs no conversation access. Review the [host's hook permissions](https://docs.openclaw.ai/plugins/hooks) before making any changes to them.

## What to do after a block

- **`need_read`** — use the same agent session to read the named current source. Include the requested lines, or read the whole file when there is no reliable anchor. A request alone is insufficient. The matching successful tool result must contain verifiable source text.
- **`need_warm`** — a file-level claim may need a [local refresh](../README.md). Follow the returned path and verify the refreshed source before trying the edit again.
- **`stale_retry`** — the projected file still matches a blocked draft. Revise, explicitly keep it, or stop.
- **`unchanged_java_use`** — the proposal still uses the changed Java dependency. Decide whether to change or keep this use.

### Keep the draft after a dependency change (rc9)

For example, the price module changed only a comment. You read the changed source and decide your original edit is still appropriate:

1. In the same session, use Read to cover the requested current source. Reading is not a decision.
2. Call `tmf_keep` with just `{"notice":"<ID from the TMF response>"}`. You can use the first notice; no extra failed write or explanation is required.
3. On acceptance, resubmit the draft. The signal itself **does not write**. Only a verified successful receipt matching the files on disk confirms the submission.

The choice covers one attempt with that resulting file content, in that session and checkout. Another pending target in a patch needs its own decision. A new change, an expired notice or a failed attempt is not covered. No permanent exemption or separate decision history is created. The host may include tool calls in its normal conversation history. Use the latest notice if asked again.

This tool is for OpenClaw block mode. Check that the agent can see `tmf_keep` (include it in any explicit tool allowlist). Hosts without the tool retain the existing retry rule. It does not override approval mode or unverified reads. Only a verified absent local script import (including a JSON leaf) has the missing-path exception above. A change to just the JS/TS target still follows the target-first rule above. TMF signals a change, not whether the decision is correct.

### Interrupted work (rc10)

Reading a changed dependency is not the same as finishing a change to its caller.
When a JS/TS import or Python cross-file check reports an older source fingerprint,
the plugin keeps that binding for this session, checkout and target under
`<stateRoot>/work-basis/`. Only relative dependency paths and old Git blob IDs
are stored there, not drafts, notice IDs, choices, or source text. A new task on
another target can still use the latest verified read. Two drafts for the same
target in one session share the same basis.

If the process exits before a verified write, retry in the same session and checkout
with the same state directory. A remaining difference triggers a new notice.
Read again and revise or choose to keep; the old choice never authorizes a retry.
If a receipt was lost, check the actual target before resubmitting. Nothing is
automatically replayed. A successful receipt alone is insufficient: every planned
target and the required dependency versions must agree before release.
Python implicit dependencies keep their previous digests until this verification.

For example, A and B both call the same Python function. If A is blocked
and you read the current function, B need not request the same read again.
This applies to a caller successfully recorded in this session instance
and checkout with no subsequent block. Every mismatch must be a known
source-v1 span fully covered by verified Read pages for the current bytes.
Expiry does not undo a block. On cache eviction or restart the normal checks
apply again. A self-write, another reader, or an index refresh is not a Read.
A patch that also changes the evidence being reused must be split: update
the dependency first and read its final version before editing the caller.
If both drafts were blocked, each still requires its own revision or
`tmf_keep` choice. A pending work basis survives restart as before.
A verified write advances only the caller that was actually written.

Java continues to use its existing dependency checks.

Finish outstanding writes before changing versions: rc9 cannot read rc10 work bindings, and rc10 cannot recover notices already lost by rc9. This feature does not make an entire checkout
transactional, or coordinate concurrent gateway processes. An abandoned target
can prompt again if reopened in the same session. Retain the state directory
with the rest of the session's fingerprints.

## What confirms recovery

- **Read**: the source bytes must match the before-call version. The native `kind: "text"` body must match the delivered text and the exact requested slice (native CRLF presentation is normalized to LF). Explicit line pages and OpenClaw 2026.12.17 adaptive 32 KiB pages can count **only the complete lines actually returned**, with matching text, continuation, byte and line counts and known totals. A native unbounded text result must match the entire remaining source, even for many short lines. On the pinned host an unbounded request may combine up to four 2,000-line pages. Only the visible, byte-for-byte verified text counts; follow the next offset to finish the read. Cursor fragments, unknown totals or shapes and failed calls do not count; use smaller explicit line ranges if necessary. Plain text adapters retain their exact-slice contract.
- **Write/Edit**: check the invocation, request, reported target, positive result, projected output and current file. The built-in Write reports UTF-8 byte length. A workspace-only tool may report the absolute path of the requested relative target. A changed dependency during the call prevents confirmation.
- **Patch**: a single identity covers all operations. The native summary, displayed operations and every planned file (including removals) must agree before releasing pending targets. Partial results and unrelated successes do not count. All targets must be in one unambiguous checkout.
- **Diagnostics**: at debug level, a verified recovery logs only the tool and number of cleared targets. The process-local `debugReceiptRejections()` counters identify unsupported pages, projections, receipts, postimages and upstream drift. They are not a complete event log. No file bodies are included. A pending entry alone does not prove all later writes will be blocked.

The older bare Edit acknowledgement without a session UUID, native Read metadata or native Edit details is a weaker compatibility path for legacy adapters. It never substitutes for disk evidence in script or Java recovery or in source observation. Use the native contract for validation.

## Coverage and limits

| Path | What to expect |
| --- | --- |
| TypeScript and JavaScript | The plugin follows supported static relative imports, re-exports and literal relative `require` calls from projected file contents. Traversal is local and bounded. Reading an intermediate import during analysis does not count as an agent read. |
| Python | The file gate uses warmed claims. Supported receivers, cross-file calls and a limited set of [protocol uses](#python-protocol-uses-rc11) can produce reminders. Unknown dispatch is not covered. |
| Java | Use the Python `[java]` extra, a JDK and an explicit `TMF_JAVA_CLASSPATH` for classpath-backed observations. The file gate and cross-file attribution have different requirements. |
| Other inputs | Computed imports, unknown paths, shell writes, configuration data and tools outside these hooks may escape detection. Missing data or checks can result in no block. |

For an already recorded Java dependency, a successful peer write can refresh the shared claims. That refresh does not count as this session reading the new source. The OpenClaw adapter checks the same reader, repository, byte digest and declaration coverage before trusting a refresh. A page containing only a sibling method is insufficient. Verified pages are process-local, not a durable agent knowledge store. This does not add coverage for unrecorded Java calls.

Use the Python interpreter that the plugin will run. For Java, install the extra from the checkout root with `python3 -m pip install -e ".[java]"` in the intended virtual environment. For Python or Java file checks, warm the target project with `python3 -m tmf.cli warm --repo /absolute/path/to/task-repo`. The local TypeScript demo does not require an index.

**Operational limit (rc11).** One plugin instance admits up to 4,096
simultaneously outstanding protected calls, not 4,096 lifetime operations.
Completion (including a matching error), refusal by this hook, or a matching
session end frees the live slot. Missing receipts can still exhaust the live
limit (`identity_capacity`). A session ID alone is not a session-end key.
Do not recycle a session/run/tool-call tuple: the hook rejects reuse even
after a slot is released, rather than assigning late results to a new call.

Because the after-hook does not guarantee a fresh attempt ID, one fingerprint
per admitted tuple is retained for the **loaded module lifetime**. The first
4,096 fit in an in-memory set. The next new tuple moves them to a private
temporary Node SQLite database (no application table of raw identifiers,
paths or source; 1 MiB requested page cache). This bounds the live map,
**not total storage**. Allow temporary storage proportional to total calls
and use Node 24 with `node:sqlite` available. If the ledger cannot be used,
new reservations fail closed (`identity_store_error`). Drain in-flight
work before replacing the plugin; do not use a timer to forget IDs.
The separate 4,096-entry cache of verified source pages is still bounded;
eviction can lose partial pages or declaration coverage, not a confirmed Python whole-file digest.

### Python scan budget (rc11)

A confirmed write can bind at most 64 newly considered Python uses per
pass. The resolver attempts at most 16 distinct modules per scan, including failed loads. These
limits are not file line numbers. It prioritizes verified read paths,
and in crowded modules uses page coverage to rank matching definitions.
Scheduling is not trust: resolution, range and content checks still apply.
The first-submission path checks existing observations first, then favors
imports matching this reader's complete source fingerprints.

Reaching a scan limit alone **does not block**. The Python hook can flag
`python_unchecked` separately from a collision. The OpenClaw integration
logs a generic warning and can deliver a short `partial_coverage` note at
the **next prompt build** for the same session, not by rewriting a tool
receipt. "check" concerns the proposed write; "record" concerns discovery
after a verified write. Example names are bounded; this is not an audit
of all unsupported dispatch. The queue is transient (256 sessions, up to
three distinct lines plus an overflow marker per session). Prompt hooks
must be permitted and the session identity must match; otherwise a note
may not arrive. No automatic replay or change verdict follows from it.

### Python target writes (active)

For a Python file fully read through verified Read results (up to 1 MiB),
the adapter compares the reader's own raw file digest **before** a Write,
Edit or Apply Patch. A shared index refresh is not a read. This includes
comments, whitespace and module-level changes. A partial reread of newer
bytes cannot replace the previous full digest. Pages can be combined only
within one byte-identical version.

- A mismatch requires a complete reread in block mode. A missing target
  is reported separately. As for a script target, a full reread lets the
  agent decide what to submit. It does not complete a pending dependency
  review, authorize another session, or trigger a write.
- On a mismatch, if the local index has matching, unambiguous function
  fingerprints for the reader's old file, the message may identify one
  changed function and its **current range**, or indicate that the checked
  token fingerprints are unchanged. Comments, formatting, or code outside
  those functions may still matter. This is not a diff or proof of unchanged
  behavior. Missing or inconsistent evidence gives a file-level message.
- An observed target's digest can advance after a complete verified read
  or its writer's confirmed mutation (matching receipt and postimages).
  Without a complete reader digest, the existing shared checks still apply;
  they do not guarantee detection of every local edit. This is not a lock.
- The existing script-observed store holds one digest per observed target
  under a separate opaque key for checkout and reader (including host
  session ID when supplied). No source backup or LLM is involved. Prepare
  mode honors records created in active mode but does not create new ones.
  Older builds including stock rc11 do not enforce these new Python target
  keys. Drain calls and finish or isolate outstanding work before downgrading.
  Active first-use cross-file checks also consult these digests by resolved path.

### Python protocol uses (rc11)

With `sourceRollout: "active"` in a warmed repository, the first write,
edit or patch can already trigger a reminder **before** a caller has been
successfully written. A complete verified Python file read in this session
and repository (including pages of one version) supplies the old file blob.
When a changed part of the draft resolves to a supported direct or protocol
call without a saved edge, compare that file with the original blob. This
does not attribute the change to a particular line. A comment or another
change in the same file counts. A partial read alone is not a file witness.
A verified self-write advances only an existing complete observation with
a matching preimage, not another reader's. A process restart preserves complete file evidence for the same reader and checkout; partial pages remain transient. Once blocked, the existing work-basis mechanism retains the
old blob across retries and restarts until a verified completion.

For a deletion-only hunk in a Python caller, there is no added line
to inspect. When both the on-disk source and projected draft are available,
the hook also uses the old syntax to locate a surviving call, function or
simple statement. Removing just an argument line can therefore prompt a
reread. Only uses in the proposed source are checked; a deleted call does
not, by itself, carry over its dependency to the following function.
This is a line-based projection, not a rename or move detector. Invalid
old syntax and ambiguous line matches may limit this path.

A call such as `len(Bucket())` can depend on `Bucket.__len__` even though the caller
never spells out that method. In a warmed project, read the complete implementation
(a verified page is sufficient) and write the Python caller successfully. The
plugin can then connect a later change in that method to a changed function or
a direct local helper invoked by the edited function. A read in another session
or an unconfirmed caller write does not establish this binding.

Supported patterns include bare `len`, `str`, `iter`, `list`, `tuple` and `sorted`
with one positional argument, iteration, membership tests, subscript reads
and left-hand addition. Detection uses a syntactic candidate, not a runtime
dispatch trace. It follows explicit local imports, simple re-exports, bounded
single inheritance and unique local assignments inside top-level functions.
Simple module-level assignments and expression statements are also scanned
for source-v1 bindings.
OpenClaw also binds an unambiguous direct call to a locally imported,
undecorated Python function. For new verified bindings the parser locates
the declaration; the fingerprint uses the full physical lines from the
definition to the last statement. Comments and spaces on those lines count.
Lines outside that span (including a detached, preceding comment) are not
part of that binding. A digest and locator are saved, not the text or the
arguments. Old untagged structural records retain their original meaning.
Rereading or choosing to keep cannot advance a pending target's basis
without the corresponding verified write. This does not migrate the core
retrieval index or change its token hashes.

This is not a full call graph. Only a confirmed caller write can establish
a lasting Python declaration edge. Attribute fallback, dynamic overrides, indirect factories,
ambiguous inheritance, unsupported constructor branches, missing or renamed
declarations, arbitrary import resolution and edits outside these hooks may be
missed. Unknown dispatch is not proof of safety.

### Directly imported dictionary literals (rc13)

A narrow exception for module constants: in a warmed, active repository,
`from settings import LABELS as codes` followed by `codes.get(key)` or
`codes[key]` can bind to a unique top-level `LABELS = {...}` in a local
module. The imported name must be uppercase and unshadowed. Before the
first caller write, a complete verified file read supports a file-level
warning only. After a confirmed caller write a verified page covering the
entire definition can establish a declaration edge. Its fingerprint includes
comments and whitespace; it tracks the whole dictionary, not a selected key.
The re-read range is computed from the current declaration, not old offsets.
A data-only module needs no fabricated function claim. No code is executed
to resolve a dictionary, and the stored edge contains no keys or values.

This is not a general constant or object tracker: it does not follow module
attributes, re-exports, factory calls, later runtime mutations, or arbitrary
aliases. Deleted, renamed or differently constructed definitions can be
missed. Stock rc12 cannot enforce these edges. Use the updated
[staging check](SWITCH.md) before any downgrade.

### JSON inputs for JS/TS (rc11)

Literal, relative references ending in .json can reach a local data file
directly or through a static script helper. JSON is a leaf, never executed
or treated as a script. The consuming session must have read the complete
file (matching pages of one version are fine). The digest is over its bytes.
An unrelated read, a read by a different session or a computed filename
does not create this evidence. Existing traversal and size limits apply.

## Remove the link

Disable `tmf-reflex` through the host's plugin manager, review the linked path and restore the previous configuration as needed. Verify the plugin is no longer active before removing the checkout. Keep any repository state you intend to retain.

### Prove routing separately (rc11)

Check [version compatibility](SWITCH.md) before switching. The local check also
reports the isolated Python distribution version if importable. A missing wheel
does not invalidate a working source checkout. Neither proves live activation.

In the intended Agent session use the **native read tool**, not shell cat, on
a nonexistent path directly under the configured repo root. Generate a fresh
name locally with:

    node -p "'.tmf-route-'+require('node:crypto').randomBytes(16).toString('hex')+'.txt'"

Only a refusal containing **TMF [route_v1]** and the exact 32 hex digits
demonstrates this hook received the call and matched one configured repo.
A missing file error, a generic refusal or an echo of the name proves nothing.
The read does not create a file or update the basis. An existing file is read
normally. Check mode, keep registration and the effective `source_rollout`. claims_dir is only a presence hint:
it proves neither index freshness nor Python/Java coverage. This is not a
write test. Verify a real stale write separately in a disposable checkout using
the same installed entry and routing configuration before relying on it.
