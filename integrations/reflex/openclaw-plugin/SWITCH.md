# Staging source-v1 and JSON observations (rc15)

This is a **rollback floor** for the OpenClaw reflex plugin, not a general
index migration. Install one complete checkout at a time via the plugin
**directory**. OpenClaw must select the package entry **rollout.ts**. A
loader pointed straight at index.ts is the original active candidate engine,
not a staged install. Do not update a custom loader by replacing its source
files in place. Neither installing a wheel nor copying one TypeScript file
switches the complete plugin.

**Development builds with direct Python entry support:** keep
`pythonScriptEntries` and `readReceiptChars` unchanged when switching
`sourceRollout` to `prepare` on this build. It still checks previously
established script edges. Removing the entry or falling back to stock rc15
or older can lose same-directory resolution even though the `source-v1`
record format did not change. Old manifests may reject both settings.
A format-only check cannot certify equivalent coverage. Quiesce writers,
finish pending retries and run the [script and pagination rehearsal](README.md#direct-python-scripts-and-short-read-receipts-development-build)
before relying on a different installation. The published pair below is the
rc15 pair, not a rollback build for these development options.

**Since rc13:** stock rc12 (including its prepare-only parent)
does not resolve directly imported dictionary observations. Use this
checkout's `node switch-check.cjs to-rc12 /physical/repo/.tmf` before a
binary downgrade. If such observations exist, stay on this build and
switch the repository to `prepare` instead. That stops new discovery and
continues checking existing bindings. In the checks below, `to-prepare`
and `to-active` assume equally capable builds; they do not certify an older
binary or an in-flight tool call.

The published rc15 source archive and Git tag are the **opt-in** build.
The **prepare-only** checkout is the first parent of the tag, with the same
implementation and a fixed ceiling. To stage both from a Git checkout with
the tag and its parent available:

    git worktree add --detach ../tmf-rc15-prepare 'v0.1.0rc15^'
    git worktree add --detach ../tmf-rc15-opt-in v0.1.0rc15
    git diff --name-only 'v0.1.0rc15^' v0.1.0rc15

The diff must list only `integrations/reflex/openclaw-plugin/rollout.ts`.
Install dependencies separately in both plugin directories. Use the
prepare-only checkout for a binary rollback, not stock rc12, rc11 or rc10. If using just
the tagged archive, setting prepare disables discovery by configuration;
unlike the prepare-only build this can be overridden by an active setting.

## Which build and which setting?

| Package entry build | Per-repo sourceRollout | Effective behavior |
| --- | --- | --- |
| prepare-only | omitted, prepare, or active | prepare; active logs a warning |
| opt-in | omitted or prepare | prepare |
| opt-in | active | active for that repository only |

Both modes check and update **already established** observations (including
source-v1 Python, imported dictionary literals and script JSON) with the same receipt, path and session
rules. Neither replays an old tool call, keep decision or notice. Prepare
does not start recording new JSON files or new Python source-v1 edges.
It still tracks the original rc10 paths, including JS/TS, generated methods
and selected resources. The option controls discovery, not whether a known
dependency should be checked. Untagged structural hashes keep their meaning.

Do not rely on retroactive protection: a JSON file first seen only in
prepare needs a new complete read in active. For Python in a warmed
workspace, active can check a complete verified dependency read at first
submission. Since rc12, complete Python digests survive restarts
with the same state root and reader identity; partial pages do not.
Stock rc11 does not consult them after restart, nor does it implement the
script-absence check. Do not assume identical reminder coverage on downgrade. Once blocked, the saved file blob uses the existing work-basis format.
A durable declaration edge still needs a verified caller write. An older
prepare build does not discover new edges or gain the expanded live-call
capacity by reading the same state directory. Unsupported dynamic
dispatch, missing evidence and changes outside the tool hooks remain outside
the guarantee. Neither build adds general filesystem locking.

Before considering a downgrade to stock rc11, use the **rc15** checker:

    node switch-check.cjs to-rc11 /physical/repo/.tmf

Opaque observations cannot be classified by language. Stop on a warning; finish or isolate work before reverting. A clean format scan does not guarantee feature parity.

## Operator sequence

1. Finish calls and drain delivery of their receipts on the **current**
   binary. Stop new calls, use a single owner of each physical state root.
   If you cannot account for a running write or its outcome, stop here.
   For an unknown outcome inspect the actual files; never automatically retry.
   Take a verified, private snapshot of the quiescent state and configuration.
   Do not overwrite new work with an old snapshot.
2. Run this checker from the staged checkout for **each** physical state
   root, including external ones. Use the intended direction:

       node switch-check.cjs from-rc10 /physical/repo/.tmf
       node switch-check.cjs to-active /physical/repo/.tmf
       node switch-check.cjs to-prepare /physical/repo/.tmf
       node switch-check.cjs to-rc12 /physical/repo/.tmf
       node switch-check.cjs to-rc11 /physical/repo/.tmf
       node switch-check.cjs to-rc10 /physical/repo/.tmf

   Exit 1 means invocation error. Exit 2 means **stop**; keep the working
   system intact and isolate or resolve the conflict. Never delete evidence
   to obtain a green result. Exit 0 rules out known reflex format conflicts
   only. The checker is read-only; it does not establish which binaries,
   live calls, session identities, source trees or retrieval indexes are
   present. It cannot intercept manual installs. A new empty checkout with
   no recognized state is not a verified migration.
3. For **rc10 → prepare-only**, finish unresolved targets on rc10 first.
   Verify the staged pair in an isolated checkout before using either one.
   Keep the physical project path, session identity and state root stable;
   only the plugin checkout changes. Use the [route probe](README.md#prove-routing-separately-rc11)
   to verify source_rollout=prepare. Check paths and real file operations.
4. Once every writer can consume the new evidence, install the opt-in
   build. Merge "sourceRollout":"active" into only the chosen object
   in plugins.entries.tmf-reflex.config.repos. Reload after draining calls.
   Check source_rollout=active and exercise the relevant read/write paths.
5. To stop discovery, set the repo to prepare. To **roll back the binary**,
   return to the prepare-only build, which caps even a leftover active
   setting. Remove the active setting too before a future upgrade. Repeat
   steps 1 and 2 for each transition. The staged pair can carry recognized
   on-disk unfinished bases after the calls have drained. Resume in the
   original session. On retry, compare again, reread if prompted and choose
   again. A new notice number is expected. No transfer of a live call.
6. Do **not** fall back to stock rc10 to work around a shared defect.
   It cannot validate source-v1; opaque script keys cannot rule out JSON.
   Even after a successful write rc10 may miss the next JSON change.
   Pause affected operations and repair forward if the shared reader is
   broken. Independent new projects can use separate state and fresh reads.

## Rehearse the exact pair

From the opt-in plugin directory, with dependencies installed **in both**
checkouts and the [host test prerequisites](README.md#test-the-published-hosts-tools):

    TMF_OPENCLAW_ROOT=/absolute/openclaw PYTHON=python3 npm run --silent check:transition -- /absolute/prepare/integrations/reflex/openclaw-plugin

This launches fourteen local processes, comparing continuous active operation
against active → prepare-only → active → prepare-only in separate temporary Git projects.
It checks host directory discovery and tool dispatch, including an explicit
negative control (a simulated success without a write), a second change
while rolled back, resumption after re-upgrade, an accepted but unsubmitted choice and digest checks. It never
activates a production gateway. Pass only trusted plugin and host paths.
