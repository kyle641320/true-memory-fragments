# MCP directory publishing

## Shared description

TMF records source-linked understanding of code calls, reads, writes and
dependencies. It detects when source changes make remembered context stale and
provides reread locations, helping coding agents consider upstream/downstream
impact rather than only the code being edited. MIT-licensed developer preview.

## Official MCP Registry: PyPI route

Official namespace:
`io.github.kyle641320/true-memory-fragments`.

The [official package guide](https://modelcontextprotocol.io/registry/package-types)
requires the PyPI package description to contain the matching `mcp-name:` string.
The hidden marker in the root README supplies it for **future builds**. Editing
GitHub's README does not change an already-published PyPI description.

At the 2026-09-13 check:

- PyPI latest was `0.1.0rc3`; its description did not contain the ownership marker.
- Repository package metadata was `0.1.0rc4`, not yet on PyPI.
- Registry namespace search returned no servers for `io.github.kyle641320`.
- GitHub releases had rc2/rc3 wheels and sdists, but no MCPB assets.

Before publishing directory metadata:

1. Build from the reviewed release commit containing the marker. Use the existing
   release preflight and installed-wheel compatibility checks.
2. Inspect the built wheel METADATA and sdist README for the exact marker. Publish
   that verified version through the existing release/PyPI process; verify its
   description on PyPI. Do not point a new listing at an older package.
3. Prepare `server.json` using the current official schema, the matching namespace
   and exact PyPI version. The package name is `true-memory-fragments`, but its
   executable is **`tmf`**. Do not assume a registry client's default binary name
   matches the distribution name.
4. Verify the rendered client launch command from outside the source checkout,
   including `mcp --repo <absolute-task-worktree>`. Exercise actual MCP initialize,
   discovery, status and freshness behavior. Specify Java extras if Java support
   is advertised. Choose the normal indexing mode or explicit read-only locator
   mode deliberately; do not silently change existing locator semantics.
5. Authenticate the namespace using the official publisher's supported method,
   then publish and retrieve the exact version from the Registry API. Schema
   validation alone is not proof of installability or successful registration.

See [official publisher quickstart](https://modelcontextprotocol.io/registry/quickstart).
No authentication secrets or device codes belong in issue bodies or reports.

## Smithery: local distribution

[Smithery's publishing guide](https://smithery.ai/docs/build/publish) supports local
stdio servers via pre-built MCPB bundles as well as remote HTTP servers. Use the
local route for this evaluation: TMF does not need to become a hosted service to
be listed.

Prepare and validate an MCPB with explicit worktree configuration, the intended
TMF release and its runtime/dependencies. Verify clean installation and real MCP
queries before publishing. Include source-linked context and freshness behavior
in the description, not a promise of complete dependency resolution or automatic
bug prevention. No MCPB is built or submitted by this documentation change.

## Publication receipts

Keep version, source commit, artifact checksum, directory URL and verification
results together. A submitted listing is not editorial endorsement. Existing
user state, installed services and frozen experiment artifacts are not inputs to
publish; use isolated fixtures for validation.

## Registry launch configuration

Keep the package and Java extra pinned to the version in `pyproject.toml`.
For PyPI `0.1.0rc18`, use registry version `0.1.0-release-candidate.18`.
SemVer sorts `rc17` and even `rc.17` below the existing `rc6` token. Keep
the full prefix and separate numeric suffix for future release candidates;
a stable version uses the package version without a suffix.

Runtime arguments end with `--from`; the client then appends
`true-memory-fragments@0.1.0rc18`, and package arguments start with the executable
`tmf`. This follows the PyPI conversion order in VS Code's
`src/vs/platform/mcp/common/mcpManagementService.ts`. Java dependencies are
requested through an exact-version `--with` requirement.

The resulting command is:

```sh
uvx --with 'true-memory-fragments[java]==0.1.0rc18' --from true-memory-fragments@0.1.0rc18 tmf mcp --repo /absolute/worktree
```

`scripts/verify_registry_launch.py` renders those fields and exercises the real
public package over MCP stdio in a temporary Git worktree. It does not install
into or alter an existing user's MCP configuration. Hosts with different
registry translation behavior can use the explicit command above.

## Publish or verify

The MCP Registry workflow validates the manifest, public PyPI ownership
marker and real stdio launch. A manual run defaults to **verification only**.
To publish a new directory version, dispatch on `master` with **publish**
checked. Only that job uses GitHub OIDC and the pinned publisher. Pull
requests cannot publish.

A separate read-only job checks the official `latest` response for the active
entry, version, package and launch arguments. It makes up to six GET requests
ten seconds apart. If the result still differs, inspect the reported version
and registry status. Rerun verification with **publish unchecked**; do not
retry an upload just because the registry has not caught up.

Local checks from the repository root (Python 3.11+, standard library only):

```sh
python scripts/verify_registry_latest.py --manifest-only  # offline
python scripts/verify_registry_latest.py                  # public GET
```
