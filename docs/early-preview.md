# Early developer preview: rc17 and MCP stdio

TMF helps coding agents detect outdated source context and retain traceable
code-chain understanding, so edits consider related callers and dependencies.

For write interception during multi-agent work, use the [OpenClaw plugin from Git](../integrations/reflex/openclaw-plugin/README.md). This page covers the separately published Python package and MCP retrieval.

## Install the rc17 preview

Python 3.10+ and Git are required. Install the package in an isolated
environment (POSIX shell):

```sh
python3 -m venv .venv
.venv/bin/python -m pip install 'true-memory-fragments[java]==0.1.0rc17'
```

- [PyPI package](https://pypi.org/project/true-memory-fragments/0.1.0rc17/)
- [Release assets and SHA256 checksums](https://github.com/kyle641320/true-memory-fragments/releases/tag/v0.1.0rc17)
- [rc17 release notes](releases/0.1.0rc17.md)
- [MCP Registry: current latest entry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.kyle641320%2Ftrue-memory-fragments/versions/latest)

The rc17 directory version is `0.1.0-release-candidate.17`. Its PyPI package
and Java extra both use `0.1.0rc17`. The live latest link can advance
independently of this guide.

**This installs the engine, not the Claude Code reflex.** A warmed index and MCP
connection do not register `PreToolUse`; without that separate hook the agent
must opt in to TMF queries. Follow the [reflex diagnostic and setup guide](reflex-doctor.md).
Doctor was introduced in rc5; rc6 adds checks for recognized Java-inert hooks.
Run it after installation and after changing hook configuration; a successful static check is not proof that the
host fired the hook.

For an existing reflex deployment, update the **whole** `integrations/reflex`
directory from the rc17 source distribution or tag, including the hook, shared
claim selector and local-warm scripts. The engine-only wheel cannot update an
old hook copy. Install the `[java]` extra in that hook's interpreter. Run a normal
`tmf warm --repo /absolute/path/to/task-worktree` after upgrading: Java derivation
v10 invalidates older derived claims and rebuilds their resolution dependencies.
Do not equate a complete file index with complete semantic call-graph recall.

## Check required files during warm

By default, a successful process exit can still mean partial coverage. Inspect
`coverage` and `failed_files`. For a targeted acceptance check, use repository-relative
paths, for example:

```sh
tmf warm --repo /path/to/repo --require-path src/api.py --require-path src/config.py
```

Exit 1 and `required_path_failures` identify required files that timed out, have no
matching file record or no longer match the working tree. Check paths and ignore
rules, resolve the reported problem and repeat the same command. Successful
checkpoints can be reused. An unrelated timeout remains visible in
`failed_files` without failing the targeted check. This option is for normal
`warm`, not `--contracts` or `batch-warm`. It does not certify function coverage,
MCP routing or write protection. Query a known symbol separately.

## Bind the server to the task worktree

With [uv](https://docs.astral.sh/uv/) installed, start the server directly:

```sh
uvx --from 'true-memory-fragments[java]==0.1.0rc17' tmf mcp --repo /absolute/path/to/task-worktree
```

For clients using the common `mcpServers` JSON layout:

```json
{
  "mcpServers": {
    "tmf-task": {
      "command": "uvx",
      "args": ["--from", "true-memory-fragments[java]==0.1.0rc17", "tmf", "mcp", "--repo", "/absolute/path/to/task-worktree"],
      "env": {"TMF_MODEL_COMMAND": ""}
    }
  }
}
```

Alternatively, use `/absolute/path/to/.venv/bin/tmf` from the isolated install
with arguments `mcp --repo /absolute/path/to/task-worktree`.
Use separately named entries with absolute paths to pin each server to a
specific checkout, especially if your client does not set a predictable working
directory.

### Qwen Code: share one read-only entry across worktrees

Tested with Qwen Code 0.33.1 and TMF rc17. If you already use Qwen Code,
register the installed TMF executable once in user settings (Bash):

```sh
qwen mcp add tmftest /absolute/path/to/.venv/bin/tmf mcp --repo . --read-only
```

Replace the executable path with your own. Leave the server's `cwd` unset.
The literal dot resolves when Qwen starts the stdio server. Passing `"$PWD"`
instead would save the directory where you registered it.

In each trusted worktree, build the index before first use and start a new
session from the root:

```sh
root=$(git rev-parse --show-toplevel) && cd "$root" &&
  /absolute/path/to/.venv/bin/tmf warm --repo . && qwen
```

Once indexed, you can just run `qwen` from the root. Starting in a subdirectory
can make TMF look for `.tmf` there instead. Changing directories in a shell
does not retarget an already running server.

Check that `tmf_status.repo` and `git rev-parse --show-toplevel` refer to the
same directory, then check a known function against the working file.
Two worktrees can share a commit and claim ID but have different file contents.
A connected server alone proves neither the target nor freshness.

The checks below assume a writable server for `tmf_warm`. With this read-only
entry, run `tmf warm --repo .` separately at the worktree root instead.

## A first fresh-to-stale check

Use a disposable Git worktree with a small source file. Call `tmf_status` and
confirm its `repo`, then `tmf_warm` and `tmf_retrieve` for a function in that file.
Pass the returned claim ID to `tmf_explain`. After changing the function body,
call `tmf_explain` again: the old binding should be stale. `tmf_stale_slice`
provides reading suggestions; read the current source before refreshing with
`tmf_warm` and checking again. Keep this demonstration out of your production
working tree.

### A function can be fresh while a declaration it reads is stale

In the development version after rc17, try the
[smolagents example reported by MURAD135](https://github.com/huggingface/smolagents/discussions/3641#discussioncomment-20894430):

```python
MS_PER_SECOND = 1000

def as_seconds(ms):
    return ms / MS_PER_SECOND
```

Index this file, save the function claim ID, change only `1000` to `2000`,
and call `tmf_explain` again **before** refreshing. The function's own
`fresh` is still true, but `as_seconds(500)` now returns 0.25 rather than 0.5.
The new response names `MS_PER_SECOND` under `reads`, with
`target_status: stale`, `direct_reads_status: stale` on the function and
`action_hint: recheck_direct_reads_in_source`. Cached responses do not update.

- `direct_reads_status` summarizes stored direct declaration reads only.
  Stale evidence takes precedence over `unverified` (e.g. a missing target
  record). A fresh target alone does not clear a stale read relationship:
  check `edge_status` if only one file was refreshed. An edited Python
  importing file can leave a previously recorded `from` import unverified
  even if the function text still matches. The function's own stale or
  low-trust hint takes precedence.
- A compact context may include only the warning status and a claim ID.
  Expand it with `tmf_explain` (use `full=true` for the full `graph.reads`).
  Line numbers are from indexing; locate the name in current source.
- A missing status is not confirmation of safety. This check is bounded
  (up to 128 distinct declaration targets per function, including recorded
  field reads on Java methods and constructors). It does not follow callees
  or prove that runtime behavior is unchanged. Assess the effect of a change
  in source and tests. This is not a write guard.

## Agent protocol

1. Call `tmf_status`; confirm `repo` equals the current task worktree. Stop using
   that server if it does not match.
2. If the index is missing, call `tmf_warm`. It writes derived data to `.tmf`, not
   source files. Limit indexing with `.tmfignore` where appropriate.
3. Use `tmf_context` or `tmf_retrieve` for the task; check returned coverage and
   anchors, then `tmf_explain` for relevant existing claim IDs.
4. On stale/unknown, do not treat old text as current evidence. Call
   `tmf_stale_slice`, actually read the indicated current source with the agent's
   file-reading tool, and resolve any gaps before editing.
5. Refresh with `tmf_warm` after understanding changes, then query again. Passing
   `path` currently checks containment; it is NOT a guarantee of single-file warm.
6. Validate the change with the project's tests. If source changes again after
   reading, recheck it; this protocol is not an atomic read/write lock.

If transport fails or the server is unavailable, disclose that fact and inspect
current source directly. Do not silently trust cached TMF output. Reconnect and
check `tmf_status.repo` before resuming TMF use. No credentials are needed for the
offline path above.

## Historical public-package verification (rc6)

The public PyPI `0.1.0rc6` wheel and sdist were downloaded and matched the SHA256
checksums of the reviewed GitHub prerelease assets. A fresh, cache-disabled
public-PyPI installation imported TMF from `site-packages`, used the pinned Java
parser extra, and returned the expected unarmed doctor warning without changing
live settings. All 15 required Java reflex checks, 43 direct/inherited receiver
regressions (no skips), and real MCP SDK 2.2.0 stdio verification passed.

The receiver checks cover synthetic production derivation/retrieval and
resolution-freshness fixtures, not the unavailable private enterprise repository.
The hook checks invoke the hook directly, not through a live Claude host.
The Registry workflow separately validates the schema, public-package ownership
marker and actual manifest-generated uvx launch before publishing metadata.

## Historical public-package transport verification (rc5)

The `0.1.0rc5` wheel and sdist on public PyPI match the SHA256 checksums in the
GitHub release. A fresh environment installed the version directly from
`https://pypi.org/simple`; imports resolved to `site-packages`. An engine-only
install returned the expected unarmed doctor warning and exit 1. The eight-check
installed-package reflex smoke passed without changing live Claude settings.

Real stdio verification with MCP Python SDK `2.2.0` passed initialize, tool
discovery, worktree binding, fresh/stale transitions, required-read output,
actual source reread, and refresh recovery. To check the current manifest-generated
launch, use `scripts/verify_registry_launch.py` and `server.json` from the same
checkout, with `mcp==2.2.0` and `uv==0.8.22` installed, then run:

```sh
python scripts/verify_registry_launch.py
```

The Registry workflow repeats this check against the public package before
publishing metadata. These are transport and diagnostic checks, not proof of
Claude host hook dispatch, every client's UI integration, or a new autonomous
agent A/B result. The older rc4 evidence below retains its original scope.

## Historical transport verification (rc4)

The published rc4 package was exercised through real stdio with the MCP Python
SDK 2.2.0: initialize, tool discovery, worktree binding, fresh-to-stale,
required-read output, actual file reread and refresh recovery passed. Public
PyPI installation using uvx also passed. The Registry launch configuration was
separately validated in GitHub Actions on Python 3.12.

To reproduce, obtain `scripts/verify_registry_launch.py` and `server.json` from
source commit `45a5ded` together. Install `mcp==2.2.0` in a test environment and
run the script with uvx on PATH. It uses a temporary Git repository and the
public PyPI package; no live client configuration is changed. This scripted
transport check is not a new autonomous-agent experiment or proof of every
client application's UI integration.

## Feedback requested

[Submit early-preview feedback](https://github.com/kyle641320/true-memory-fragments/issues/new?template=preview-feedback.yml)
for either a successful trial or a problem. One report per workflow is enough;
no private repository access is required. For other reports, use the
[issue chooser](https://github.com/kyle641320/true-memory-fragments/issues/new/choose).

Include source commit, Python/client versions, OS, worktree setup, expected versus
actual behavior, and a minimal sanitized reproduction. Prioritize wrong-worktree
binding, missed stale bindings, unnecessary reads, startup/refresh failures and
recovery. Do not post private source, tokens or raw private session archives.

Reading suggestions are conservative, not a complete semantic dependency graph:
short same-name methods and call-shaped text can be ambiguous, and bounded
scanning can miss distant declarations. Resolve historical anchors against
current source. The protocol is not an atomic read/write lock.

In the recorded Guava comparison, development token usage was 384,389 without
TMF and 387,961 with TMF (about +0.93%); indexing cost is separate. This was a
specific task with a post-hoc source-only retry, not a general productivity
estimate.
