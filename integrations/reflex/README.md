# TMF Reflex Integration

**For multi-agent work, [start with the OpenClaw demo and setup](openclaw-plugin/README.md).** This page also covers the separate Python/Java file hook and optional Git calibration.

## Architecture

- **TMF engine = sensory organ and freshness authority.** Python function and Java declaration bindings check whether the tracked source basis changed; freshness does not establish semantic truth.
- **This integration = reflex arc and actuator.** It intercepts a concrete code action, blocks when the relevant fact is stale, and gives a localized re-warm path.
- **Locator != reflex.** Retrieval/locator answers a question by finding claims. Reflex runs on the tool execution path even when retrieval had no hit. Earlier Guava A/B experiments measured locator behavior only; their zero-hit result did **not** exercise and cannot disprove this reflex.

The integration deliberately does not duplicate the TMF engine, rank importance, infer intent, or ship external telemetry experiments.

## Components

- `hooks/pre_tool_use.py`: Claude-compatible PreToolUse stdin/exit-code adapter. Exit code 2 blocks a covered stale action. A stale Java declaration can still be read. Its stale binding continues to block edits and writes until refreshed.
- `hooks/session_start.py`: consumes invalidation manifests and injects a non-blocking suspect-cognition warning.
- `scripts/local_warm.py`: re-derives one file only, restores its claims, and verifies freshness.
- `scripts/git_calibrate.py` and `git-hooks/`: produce/refresh an invalidation manifest after Git transitions; hook failures never break Git.
- `openclaw-plugin/`: pairs `before_tool_call` with `after_tool_call` to verify reads in the correct session. It also registers session and prompt hooks.
- `examples/`: Claude and Codex configurations. Codex coverage is inherently weaker when an action has no explicit path.

## Install

The scripts default to the TMF checkout containing this directory. An installed Python package can instead be selected with `TMF_WORKTREE=/path/to/tmf`.

### Claude Code

Copy and adapt `examples/claude-settings.example.json`. Its command assumes the target repository vendors or links this integration at `integrations/reflex`.

**Installation is incomplete for automatic reflex protection until the host
hook is registered.** Installing the engine, warming an index, and loading TMF
usage rules alone leave it operating as opt-in memory.

Use the same Git checkout for the multi-target hook and its diagnostic. After configuring the hook, run the following from the checkout root.

```sh
python3 -m tmf.cli doctor --repo /absolute/path/to/task-repo
```

It reads user, project, and project-local Claude settings without modifying
them. Missing/disabled/invalid registration exits 1 with
`reflex NOT armed — operating as opt-in memory`; exit 0 confirms static
registration and declared Python/Java file-gate compatibility only, not host execution. `--json` provides a machine-readable
report. Doctor is included in rc5; older rc3/rc4 wheels do not include it. The
rc5 source distribution includes this integration directory, but the engine-only
wheel does not install or register these hooks in a target repository.
See [the diagnostic guide](../../docs/reflex-doctor.md) for scope, setup, and
the separate runtime verification step.

**Java fix after rc5:** update the whole integration and engine, not just the
package. The old function-only hook missed Java methods (`scope="class"`,
`role="declaration"`). Updated doctor rejects that legacy hook on Java projects;
updated file checks and local re-warm share `scripts/claim_selection.py`. Install
the engine's `[java]` parser extra in the hook interpreter and run the mandatory
Java smoke below. Static capability declarations are not behavioral proof.

### OpenClaw

Follow the [linked installation guide](openclaw-plugin/README.md) for a local demo, configuration, host verification, recovery and removal. The TypeScript and JavaScript checks use session-specific observations of local source. The Python/Java warm procedure below is separate.

### Optional Git calibration hooks

Copy or symlink the scripts in `git-hooks/` into a target repository's configured
hooks directory (`git rev-parse --git-path hooks`). They use only checkout-relative
paths and write the latest manifest under `.tmf/invalidation-manifests/` by default.
Existing hooks must be merged rather than overwritten.

## File-claim recovery for Python and Java

1. Warm a repository with `python -m tmf.cli warm --repo /path/to/repo`.
2. Source drifts while old function claims remain.
3. A dangerous code action is intercepted and blocked with the stale function name.
4. Run:
   `python integrations/reflex/scripts/local_warm.py /path/to/repo relative/file.py`
5. Verify the refreshed binding, perform any requested reread and review the draft. OpenClaw can reject an unchanged draft even after a successful refresh.

`exec`/shell is not intercepted by the Python reflex, so the recovery action cannot recursively block itself. Failures, unknown symbols, unsupported languages, missing state, and path-ambiguous patches degrade conservatively to allow rather than deadlock the agent.

Missing state or zero eligible file claims now produces an explicit coverage
warning, never a `fresh` result; zero-claim local re-warm cannot claim success.
Java file checks cover direct type/method/constructor/field nodes. A type hash
includes member bodies, so the enclosing type may also be stale. Selected Java cross-file uses can be checked against observed declarations with an explicit classpath. See [plugin limits](openclaw-plugin/README.md#coverage-and-limits).

## Test

Run the complete suite from the checkout root with a JDK, Node.js and the Python `[java]` extra in the active environment. See [plugin test prerequisites](openclaw-plugin/README.md#run-the-full-plugin-tests).

```sh
python -m unittest discover -s integrations/reflex/tests -v
python tools/verify_reflex_arming.py
python tools/verify_reflex_arming.py --require-java
cd integrations/reflex/openclaw-plugin && npm ci --ignore-scripts && npm test && npm run typecheck
```

The Python suite includes the full old-cognition → signature drift → hard block → localized re-warm → retry allow collision and mutation-restoration checks.
