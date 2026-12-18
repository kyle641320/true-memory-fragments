# TMF for OpenClaw

[Project home](../../../README.md) · [60-pair evaluation](../../../docs/validation/2026-12-18-reflex.md) · [Other hosts](../README.md)

Use this developer preview when one coding agent may change source another has read. It works where the caller can see the changed dependency on disk. It does not sync separate worktrees or watch branches on a remote.

## Try it without a gateway

Use Git, Node.js 24 with npm, and Python 3.10+ with `python3` on PATH. Start at the repository root.

```sh
cd integrations/reflex/openclaw-plugin
npm ci --ignore-scripts
node demo.cjs
```

[The demo](demo.cjs) creates a temporary Git repository. Two scripted sessions call the real before and after callbacks. Look for `need_read`, `stale_retry` and then `ALLOWED`. Both refusals must leave the target absent. The demo needs no API credentials, model or gateway. It does not change your OpenClaw configuration.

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

If you set `PYTHON` explicitly, point it at that environment's interpreter. A missing `tree_sitter` module means the interpreter running the test cannot import the Java parser. These tests use local fixtures. Verify host delivery separately.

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

## What the plugin can see

The plugin examines tool arguments, returned text and local files. A TypeScript or JavaScript read must cover the whole file, possibly in verified pages at the same version, to record its fingerprint. This check uses a session and file digest. Even a change to a comment can change the fingerprint.

If the host permits `before_prompt_build` and provides `currentUserMessage`, the plugin also keeps the latest message in memory for that session. It can pass the text to a local Python helper for Java framework checks when `TMF_JAVA_CLASSPATH` is set. Some Java dependencies may go unrecognized without that context. The scripted TypeScript demo needs no conversation access. Review the [host's hook permissions](https://docs.openclaw.ai/plugins/hooks) before making any changes to them.

## What to do after a block

- **`need_read`** — use the same agent session to read the named current source. Include the requested lines, or read the whole file when there is no reliable anchor. A request alone is insufficient. The matching successful tool result must contain verifiable source text.
- **`need_warm`** — a file-level claim may need a [local refresh](../README.md). Follow the returned path and verify the refreshed source before trying the edit again.
- **`stale_retry`** — the projected file still matches a blocked draft. Switching from edit to patch or changing the replacement range can leave the result identical. Check the changed behavior and revise the affected code.
- **`unchanged_java_use`** — the tracked Java use has not changed. A change to unrelated lines need not clear the block.

An allowed draft can still be wrong. Run the project's tests.

## Coverage and limits

| Path | What to expect |
| --- | --- |
| TypeScript and JavaScript | The plugin follows supported static relative imports, re-exports and literal relative `require` calls from projected file contents. Traversal is local and bounded. Reading an intermediate import during analysis does not count as an agent read. |
| Python | The file gate uses warmed claims. The plugin can also track supported receivers and cross-file calls. Do not rely on it for implicit language behavior. |
| Java | Use the Python `[java]` extra, a JDK and an explicit `TMF_JAVA_CLASSPATH` for classpath-backed observations. The file gate and cross-file attribution have different requirements. |
| Other inputs | Computed imports, unknown paths, shell writes, configuration data and tools outside these hooks may escape detection. Missing data or checks can result in no block. |

Use the Python interpreter that the plugin will run. For Java, install the extra from the checkout root with `python3 -m pip install -e ".[java]"` in the intended virtual environment. For Python or Java file checks, warm the target project with `python3 -m tmf.cli warm --repo /absolute/path/to/task-repo`. The local TypeScript demo does not require an index.

**Operational limit.** The plugin checks session, run and tool-call identities so a delayed or reused result cannot silently refresh a different attempt. Missing or reused identities can block calls. One loaded plugin instance retains up to 4,096 receipt identities across sessions. At capacity it can refuse new covered calls with `identity_capacity`. Pending recovery state is in memory, so a process replacement is not a transparent continuation. Evaluate this limit before long-running use.

## Remove the link

Disable `tmf-reflex` through the host's plugin manager, review the linked path and restore the previous configuration as needed. Verify the plugin is no longer active before removing the checkout. Keep any repository state you intend to retain.
