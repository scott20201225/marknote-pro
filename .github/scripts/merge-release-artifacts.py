#!/usr/bin/env python3
"""Merge per-architecture electron-builder artifacts and update YAML manifests."""

from __future__ import annotations

import argparse
import filecmp
import shutil
import sys
from pathlib import Path
from typing import Any


def _strip_quotes(val: str) -> str:
    s = val.strip()
    if len(s) >= 2 and ((s[0] == "'" and s[-1] == "'") or (s[0] == '"' and s[-1] == '"')):
        return s[1:-1]
    return s


def parse_update_yaml(text: str) -> dict[str, Any]:
    """Parse electron-builder latest*.yml without external PyYAML dependency."""
    data: dict[str, Any] = {"files": []}
    lines = text.splitlines()
    in_files = False
    current_file: dict[str, Any] | None = None

    for raw in lines:
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        indent = len(raw) - len(raw.lstrip(" "))
        stripped = raw.strip()

        if indent == 0:
            in_files = False
            current_file = None
            if ":" not in stripped:
                continue
            key, val = stripped.split(":", 1)
            key = key.strip()
            val = val.strip()
            if key == "files":
                in_files = True
            else:
                data[key] = _strip_quotes(val)
            continue

        if in_files:
            if stripped.startswith("- "):
                current_file = {}
                data["files"].append(current_file)
                rest = stripped[2:].strip()
                if ":" in rest:
                    k, v = rest.split(":", 1)
                    current_file[k.strip()] = _parse_scalar(v)
            elif current_file is not None and ":" in stripped:
                k, v = stripped.split(":", 1)
                current_file[k.strip()] = _parse_scalar(v)

    return data


def _parse_scalar(val: str) -> Any:
    s = _strip_quotes(val)
    if s.isdigit():
        return int(s)
    if s == "true":
        return True
    if s == "false":
        return False
    return s


def dump_update_yaml(data: dict[str, Any]) -> str:
    """Serialize merged update manifest back to electron-builder YAML format."""
    out: list[str] = [f"version: {data['version']}"]
    files: list[dict[str, Any]] = data.get("files", [])
    if files:
        out.append("files:")
        for item in files:
            out.append(f"  - url: {item['url']}")
            for key in ("sha512", "size", "blockMapSize", "isAdminRightsRequired"):
                if key in item:
                    val = item[key]
                    if isinstance(val, bool):
                        out.append(f"    {key}: {'true' if val else 'false'}")
                    else:
                        out.append(f"    {key}: {val}")
            for key, val in item.items():
                if key not in ("url", "sha512", "size", "blockMapSize", "isAdminRightsRequired"):
                    out.append(f"    {key}: {val}")
    if "path" in data:
        out.append(f"path: {data['path']}")
    if "sha512" in data:
        out.append(f"sha512: {data['sha512']}")
    if "releaseDate" in data:
        out.append(f"releaseDate: '{data['releaseDate']}'")
    return "\n".join(out) + "\n"


def choose_primary_file(files: list[dict[str, Any]]) -> dict[str, Any] | None:
    """Pick a primary entry for top-level path/sha512 compatibility."""
    if not files:
        return None
    for f in files:
        u = str(f.get("url", ""))
        if ("x64" in u or "amd64" in u) and not u.endswith((".dmg", ".blockmap")):
            return f
    for f in files:
        u = str(f.get("url", ""))
        if not u.endswith((".dmg", ".blockmap")):
            return f
    return files[0]


def merge_manifests(manifests: list[dict[str, Any]]) -> dict[str, Any]:
    """Merge multiple architecture manifests of the same channel into one."""
    merged_files: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    version = ""
    release_dates: list[str] = []

    for m in manifests:
        if not version and m.get("version"):
            version = str(m["version"])
        if m.get("releaseDate"):
            release_dates.append(str(m["releaseDate"]))
        for f in m.get("files", []):
            url = str(f.get("url", ""))
            if not url or url in seen_urls:
                continue
            seen_urls.add(url)
            merged_files.append(f)

    # Sort deterministically: keep arm64 & x64 cleanly grouped, zip/exe before dmg
    merged_files.sort(
        key=lambda f: (
            0 if str(f.get("url", "")).endswith((".zip", ".exe", ".deb", ".AppImage")) else 1,
            str(f.get("url", "")),
        )
    )

    primary = choose_primary_file(merged_files)
    result: dict[str, Any] = {
        "version": version,
        "files": merged_files,
    }
    if primary:
        result["path"] = primary["url"]
        if "sha512" in primary:
            result["sha512"] = primary["sha512"]
    if release_dates:
        result["releaseDate"] = max(release_dates)
    return result


def merge_artifacts(
    input_dir: Path,
    output_dir: Path,
    existing_manifests_dir: Path | None = None,
) -> None:
    output_dir.mkdir(parents=True, exist_ok=True)
    yml_groups: dict[str, list[Path]] = {}

    artifact_dirs = sorted(p for p in input_dir.iterdir() if p.is_dir())
    if not artifact_dirs:
        raise RuntimeError(f"No artifact subdirectories found inside {input_dir}")

    for art_dir in artifact_dirs:
        for src in sorted(art_dir.rglob("*")):
            if not src.is_file():
                continue
            name = src.name
            if name.startswith("latest") and name.endswith(".yml"):
                yml_groups.setdefault(name, []).append(src)
                continue
            dst = output_dir / name
            if dst.exists() and name != "builder-debug.yml":
                if not filecmp.cmp(src, dst, shallow=False):
                    raise RuntimeError(f"Conflicting duplicate artifact file: {name} from {art_dir.name}")
                continue
            shutil.copy2(src, dst)

    # Append existing release manifests AFTER new ones so freshly built entries
    # overwrite stale hashes for the same filename while untouched arches survive.
    if existing_manifests_dir and existing_manifests_dir.is_dir():
        for src in sorted(existing_manifests_dir.glob("latest*.yml")):
            if src.is_file() and src.name in yml_groups:
                yml_groups[src.name].append(src)

    for yml_name, paths in sorted(yml_groups.items()):
        parsed = [parse_update_yaml(p.read_text(encoding="utf-8")) for p in paths]
        merged = merge_manifests(parsed)
        (output_dir / yml_name).write_text(dump_update_yaml(merged), encoding="utf-8")
        urls = [str(f["url"]) for f in merged.get("files", [])]
        print(f"Merged {yml_name} from {len(paths)} manifest(s): {urls}")

    # Sanity check multi-arch manifests when corresponding binaries exist
    dist_names = {p.name for p in output_dir.iterdir() if p.is_file()}
    if (output_dir / "latest-mac.yml").exists():
        mac_yml = parse_update_yaml((output_dir / "latest-mac.yml").read_text(encoding="utf-8"))
        mac_urls = " ".join(str(f["url"]) for f in mac_yml["files"])
        if any("-mac-arm64-" in n for n in dist_names) and "arm64" not in mac_urls:
            raise RuntimeError("latest-mac.yml is missing arm64 entries!")
        if any("-mac-x64-" in n for n in dist_names) and "x64" not in mac_urls:
            raise RuntimeError("latest-mac.yml is missing x64 entries!")

    if (output_dir / "latest.yml").exists():
        win_yml = parse_update_yaml((output_dir / "latest.yml").read_text(encoding="utf-8"))
        win_urls = " ".join(str(f["url"]) for f in win_yml["files"])
        if any("-win-arm64-" in n and n.endswith(".exe") for n in dist_names) and "arm64" not in win_urls:
            raise RuntimeError("latest.yml is missing win-arm64 entries!")
        if any("-win-x64-" in n and n.endswith(".exe") for n in dist_names) and "x64" not in win_urls:
            raise RuntimeError("latest.yml is missing win-x64 entries!")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input-dir", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--existing-manifests-dir", type=Path, default=None)
    args = parser.parse_args()
    merge_artifacts(args.input_dir, args.output_dir, args.existing_manifests_dir)
    return 0


if __name__ == "__main__":
    sys.exit(main())
