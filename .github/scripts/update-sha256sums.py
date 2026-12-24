#!/usr/bin/env python3
"""Generate or merge SHA256SUMS.txt for release artifacts."""

from __future__ import annotations

import argparse
import hashlib
import re
import sys
from pathlib import Path

LINE_RE = re.compile(r"^([0-9a-fA-F]{64})\s+[* ]?(.+)$")


def file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def parse_sums(path: Path) -> dict[str, str]:
    sums: dict[str, str] = {}
    if not path.is_file():
        return sums
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line:
            continue
        m = LINE_RE.match(line)
        if not m:
            continue
        digest, name = m.group(1).lower(), m.group(2).strip()
        if name and name != "SHA256SUMS.txt":
            sums[name] = digest
    return sums


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dist-dir", type=Path, required=True)
    parser.add_argument("--existing-sums", type=Path, default=None)
    parser.add_argument("--keep-assets-file", type=Path, default=None)
    args = parser.parse_args()

    sums: dict[str, str] = {}
    if args.existing_sums and args.existing_sums.is_file():
        sums.update(parse_sums(args.existing_sums))
        if args.keep_assets_file and args.keep_assets_file.is_file():
            allowed = {
                line.strip()
                for line in args.keep_assets_file.read_text(encoding="utf-8").splitlines()
                if line.strip()
            }
            sums = {k: v for k, v in sums.items() if k in allowed}

    for item in sorted(args.dist_dir.iterdir()):
        if not item.is_file() or item.name == "SHA256SUMS.txt":
            continue
        sums[item.name] = file_sha256(item)

    lines = [f"{sums[name]}  {name}" for name in sorted(sums.keys())]
    out_path = args.dist_dir / "SHA256SUMS.txt"
    out_path.write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")
    print(f"Wrote {out_path} ({len(lines)} entries)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
