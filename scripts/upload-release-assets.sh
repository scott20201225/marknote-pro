#!/usr/bin/env bash

set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  ./scripts/upload-release-assets.sh <tag> [--repo owner/name] [--create] [--publish] [file_or_dir ...]

Uploads locally packaged release artifacts (e.g. macOS arm64 or Windows x64 builds
skipped in CI) to a GitHub Release, merges local latest*.yml manifests with the
remote release's manifests so multi-arch auto-update remains intact, and updates
SHA256SUMS.txt without deleting existing assets from other platforms.

Options:
  --repo owner/name  Override GitHub repo inferred from git origin
  --create           Create a draft release if <tag> does not exist yet
  --publish          When creating a release, publish immediately instead of draft

If no files/directories are provided, defaults to scanning dist/ (or
packages/desktop/dist/) for artifacts matching <tag>'s version and latest*.yml.
EOF
}

if [[ $# -lt 1 || "$1" == "-h" || "$1" == "--help" ]]; then
  usage
  exit $([[ $# -lt 1 ]] && echo 1 || echo 0)
fi

tag="$1"
shift

repo=""
create_if_missing=false
publish_on_create=false
inputs=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo)
      repo="${2:-}"
      shift 2
      ;;
    --create)
      create_if_missing=true
      shift
      ;;
    --publish)
      publish_on_create=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      inputs+=("$1")
      shift
      ;;
  esac
done

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${repo_root}"

if [[ -z "${repo}" ]]; then
  origin_url="$(git remote get-url origin)"
  if [[ "${origin_url}" =~ github\.com[:/]([^/]+/[^/.]+)(\.git)?$ ]]; then
    repo="${BASH_REMATCH[1]}"
  else
    echo "Unable to infer GitHub owner/repo from origin '${origin_url}'. Pass --repo owner/name." >&2
    exit 1
  fi
fi

version="${tag#v}"
if [[ -d "${repo_root}/dist" ]]; then
  dist_default="${repo_root}/dist"
else
  dist_default="${repo_root}/packages/desktop/dist"
fi

if [[ ${#inputs[@]} -eq 0 ]]; then
  if [[ ! -d "${dist_default}" ]]; then
    echo "Default dist directory not found: ${repo_root}/dist or ${repo_root}/packages/desktop/dist" >&2
    exit 1
  fi
  shopt -s nullglob
  for f in \
    "${dist_default}"/*"${version}"*.dmg \
    "${dist_default}"/*"${version}"*.zip \
    "${dist_default}"/*"${version}"*.exe \
    "${dist_default}"/*"${version}"*.blockmap \
    "${dist_default}"/*"${version}"*.AppImage \
    "${dist_default}"/*"${version}"*.snap \
    "${dist_default}"/*"${version}"*.deb \
    "${dist_default}"/*"${version}"*.rpm \
    "${dist_default}"/*"${version}"*.tar.gz \
    "${dist_default}"/latest*.yml
  do
    [[ -f "$f" ]] && inputs+=("$f")
  done
  shopt -u nullglob
fi

if [[ ${#inputs[@]} -eq 0 ]]; then
  echo "No release artifacts found to upload for ${tag}." >&2
  exit 1
fi

release_exists=false
if gh release view "${tag}" --repo "${repo}" >/dev/null 2>&1; then
  release_exists=true
elif [[ "${create_if_missing}" != "true" ]]; then
  echo "GitHub Release '${tag}' does not exist on ${repo} yet. Re-run with --create to create a draft release first, or wait for CI." >&2
  exit 1
fi

tmp_dir="$(mktemp -d)"
trap 'rm -rf "${tmp_dir}"' EXIT

raw_dir="${tmp_dir}/raw/local"
existing_dir="${tmp_dir}/existing"
out_dir="${tmp_dir}/out"
mkdir -p "${raw_dir}" "${existing_dir}" "${out_dir}"

for item in "${inputs[@]}"; do
  if [[ -d "${item}" ]]; then
    find "${item}" -maxdepth 1 -type f ! -name 'SHA256SUMS.txt' ! -name 'builder-debug.yml' -exec cp {} "${raw_dir}/" \;
  elif [[ -f "${item}" ]]; then
    cp "${item}" "${raw_dir}/"
  else
    echo "Path not found: ${item}" >&2
    exit 1
  fi
done

if [[ "${release_exists}" == "true" ]]; then
  gh release view "${tag}" --repo "${repo}" --json assets --jq '.assets[].name' > "${existing_dir}/existing_assets.txt"
  gh release download "${tag}" --repo "${repo}" --dir "${existing_dir}" --pattern 'latest*.yml' --pattern 'SHA256SUMS.txt' >/dev/null 2>&1 || true
fi

python3 "${repo_root}/.github/scripts/merge-release-artifacts.py" \
  --input-dir "${tmp_dir}/raw" \
  --existing-manifests-dir "${existing_dir}" \
  --output-dir "${out_dir}"

sha_extra_args=()
if [[ "${release_exists}" == "true" && -f "${existing_dir}/SHA256SUMS.txt" ]]; then
  sha_extra_args+=(--existing-sums "${existing_dir}/SHA256SUMS.txt")
  if [[ -f "${existing_dir}/existing_assets.txt" ]]; then
    sha_extra_args+=(--keep-assets-file "${existing_dir}/existing_assets.txt")
  fi
fi
python3 "${repo_root}/.github/scripts/update-sha256sums.py" \
  --dist-dir "${out_dir}" \
  ${sha_extra_args[@]+"${sha_extra_args[@]}"}

echo "Prepared $(ls -1 "${out_dir}" | wc -l | tr -d ' ') file(s) for ${repo} release ${tag}:"
ls -lh "${out_dir}"

if [[ "${release_exists}" == "true" ]]; then
  gh release upload "${tag}" "${out_dir}"/* --clobber --repo "${repo}"
  echo "✅ Release ${tag} on ${repo} updated successfully."
else
  notes_file="${tmp_dir}/release_body.md"
  python3 "${repo_root}/.github/scripts/compose-release-notes.py" \
    --tag "${tag}" \
    --repo "${repo}" \
    --dist-dir "${out_dir}" \
    --output "${notes_file}"
  create_flags=(--title "${tag}" --notes-file "${notes_file}" --repo "${repo}")
  if [[ "${publish_on_create}" != "true" ]]; then
    create_flags+=(--draft)
  elif [[ "${tag}" == *-* ]]; then
    create_flags+=(--prerelease)
  fi
  gh release create "${tag}" "${out_dir}"/* "${create_flags[@]}"
  echo "✅ Created release ${tag} on ${repo} (draft=$([[ "${publish_on_create}" == "true" ]] && echo false || echo true))."
fi
