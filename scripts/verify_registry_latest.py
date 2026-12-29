"""Read-only MCP Registry release check. CLI requires Python 3.11+ (tomllib)."""
import argparse
import json
from pathlib import Path
import re
import sys
import time
from urllib.parse import quote
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
NAME = "io.github.kyle641320/true-memory-fragments"
PACKAGE = "true-memory-fragments"
LATEST = f"https://registry.modelcontextprotocol.io/v0.1/servers/{quote(NAME, safe='')}/versions/latest"


def check_manifest(manifest, version):
    # A single alphanumeric prerelease token sorts rc17 below the historical rc6.
    registry_version = re.sub(r"rc([0-9]+)$", r"-release-candidate.\1", version)
    if manifest["name"] != NAME or manifest["version"] != registry_version:
        raise ValueError(f"expected {NAME} {registry_version}, got {manifest['name']} {manifest['version']}")
    package, = manifest["packages"]
    if (package["registryType"], package["identifier"], package["version"]) != ("pypi", PACKAGE, version):
        raise ValueError(f"expected PyPI {PACKAGE}=={version}, got {package['identifier']} {package['version']}")
    expected = [
        {"type": "named", "name": "--with", "value": f"{PACKAGE}[java]=={version}"},
        {"type": "positional", "value": "--from"},
    ]
    if package["runtimeHint"] != "uvx" or package["runtimeArguments"] != expected:
        raise ValueError(f"expected uvx --with {PACKAGE}[java]=={version} --from")


def fetch_latest():
    with urlopen(LATEST, timeout=10) as response:
        return json.load(response)


def verify_latest(manifest, version, *, fetch=fetch_latest, sleep=time.sleep):
    check_manifest(manifest, version)
    for attempt in range(1, 7):
        try:
            data = fetch()
            check_manifest(data["server"], version)
            if data["server"]["packages"] != manifest["packages"]:
                raise ValueError("published launch settings differ from server.json")
            meta = data["_meta"]["io.modelcontextprotocol.registry/official"]
            if meta["status"] != "active" or meta["isLatest"] is not True:
                raise ValueError("registry entry is not active and latest")
            return
        except (OSError, ValueError, TypeError, KeyError) as error:
            print(f"Registry latest check {attempt}/6: {error}", file=sys.stderr)
            if attempt == 6:
                raise SystemExit("Registry verification failed; check latest before retrying. Do not republish automatically.") from error
            sleep(10)


if __name__ == "__main__":
    import tomllib

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest-only", action="store_true")
    args = parser.parse_args()
    manifest = json.loads((ROOT / "server.json").read_text(encoding="utf-8"))
    version = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]["version"]
    if args.manifest_only:
        check_manifest(manifest, version)
    else:
        verify_latest(manifest, version)
    print(f"Verified {'manifest' if args.manifest_only else LATEST}: {manifest['version']} -> PyPI + Java {version}")
