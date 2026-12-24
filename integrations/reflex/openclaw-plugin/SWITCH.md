# Switching between rc10 and the source-v1 candidate

Stop new work, finish outstanding edits and wait for their receipts **on the
current version**. Keep the same physical checkout, identity and state root.
Run from this candidate for each configured physical state root, including
external ones. No network, copying, migration, claim parsing or writes:

    node switch-check.cjs from-rc10 /absolute/project/.tmf
    node switch-check.cjs to-rc10 /absolute/project/.tmf

Exit 1: invocation error. Exit 2: **stop**, do not replace the active plugin.
Exit 0 only rules out known on-disk reflex format conflicts. It does not check
active calls, in-memory choices, path identity, index validity or compatibility
with pre-rc10 deployments. No known state is not evidence of a safe switch.
Legacy Python hashes retain their prior coverage; no new reads are invented.

* Resolve pending targets on the original version. If they cannot be resolved,
  leave that version and state intact. Do not delete a record to get a green result.
* rc10 cannot validate source-v1 edges. Script keys do not identify whether a
  JSON leaf is involved, so downgrade warns on **any** script observations.
  Finishing a write does not make the newer formats readable by rc10.
* If incompatible, keep existing sessions pinned to their original environment
  or postpone the switch. For a separate fresh checkout start new sessions
  with a separate index and fresh reads. Do not share a writable state root.
* Before any switch take a private, verified snapshot of the whole quiescent
  state and configuration. Rehearse on an isolated copy. Preserve later source
  changes and newer state separately. Never overlay a snapshot onto new work;
  a snapshot cannot reconstruct reads or writes after it was taken.
* Run the local host test and the live routing probe in README.md after switching.
  No checker here intercepts a manual install or proves lossless rollback.
