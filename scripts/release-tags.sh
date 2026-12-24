#!/usr/bin/env bash
# release-tags.sh — detect which release components changed since their last
# tag and bump their version files (patch only).
#
# Components and their path sets (a change in a path set marks the component
# affected; the relay image bakes the Flutter web dist from app/, so app/
# affects BOTH the relay image and the app PWA release):
#   relay  relay/, app/                    → relay-v<version>   (relay/Cargo.toml)
#   npm    pi-extension/                   → npm-v<version>     (pi-extension/package.json)
#   app    app/                            → app-v<version>     (app/pubspec.yaml)
#
# Detection diffs HEAD against the component's last tag, so merges that landed
# before a tag are not re-released, and the bump commit itself is a no-op
# (its tag already points at HEAD).
#
# Usage:
#   scripts/release-tags.sh [--dry-run] plan
#       Print one line per affected component: "<component> <new-version>"
#       In --dry-run mode nothing is written.
#   scripts/release-tags.sh apply
#       Bump all affected components and print the same plan.
#       (The workflow commits, tags, and dispatches release workflows.)
#
# Next version = patch+1 of max(current version file, last tag version),
# which self-heals if a version file was bumped by hand without a tag.

set -euo pipefail

ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

# ── helpers ─────────────────────────────────────────────────────────────────

# Print the last tag for a prefix (semver order), or nothing.
last_tag() {
    git tag -l "$1-v*" --sort=-v:refname | head -1
}

# True when the component's paths changed since its last tag.
# With no tag at all, fall back to "any change in the component's paths".
affected() {
    local prefix="$1"; shift
    local tag
    tag="$(last_tag "$prefix")"
    if [ -z "$tag" ]; then
        [ -n "$(git ls-files -- "$@")" ]
        return
    fi
    [ -n "$(git diff --name-only "$tag"..HEAD -- "$@")" ]
}

# Parse "X.Y.Z" from a string that may carry a prefix/suffix (e.g. "relay-v0.5.2").
semver_of() {
    grep -oE '[0-9]+\.[0-9]+\.[0-9]+' <<< "$1" | head -1
}

# patch+1 of a semver, printed as X.Y.Z.
patch_bump() {
    local v="$1" major minor patch
    IFS='.' read -r major minor patch <<< "$v"
    printf '%s.%s.%d' "$major" "$minor" "$((patch + 1))"
}

# Greater of two semvers (X.Y.Z), printed as X.Y.Z.
max_semver() {
    if [ "$1" = "$(printf '%s\n%s' "$1" "$2" | sort -V | tail -1)" ]; then
        printf '%s' "$1"
    else
        printf '%s' "$2"
    fi
}

# ── version-file readers ────────────────────────────────────────────────────

relay_file_version() {
    grep -m1 '^version = ' relay/Cargo.toml | sed -E 's/.*"([^"]+)".*/\1/'
}

npm_file_version() {
    grep -m1 '"version":' pi-extension/package.json | sed -E 's/.*"([^"]+)".*/\1/'
}

# pubspec version part only (before the +build suffix).
app_file_version() {
    grep -m1 '^version:' app/pubspec.yaml | awk '{print $2}' | cut -d+ -f1
}

# ── bumpers (only called in apply mode) ─────────────────────────────────────

bump_relay() {
    local new="$1"
    sed -i -E "1,/^version = /s/^version = \".*\"/version = \"$new\"/" relay/Cargo.toml
    # Cargo.lock: only the version line inside the [[package]] block whose
    # name is "relay". awk keeps everything else byte-identical.
    awk -v new="$new" '
        /^name = "relay"$/ { in_relay = 1; print; next }
        in_relay && /^version = / { print "version = \"" new "\""; in_relay = 0; next }
        /^\[\[/ { in_relay = 0 }
        { print }
    ' relay/Cargo.lock > relay/Cargo.lock.tmp && mv relay/Cargo.lock.tmp relay/Cargo.lock
}

bump_npm() {
    local new="$1"
    sed -i -E "1,/\"version\":/s/\"version\": \"[^\"]*\"/\"version\": \"$new\"/" pi-extension/package.json
}

bump_app() {
    local new="$1" old_build
    old_build="$(grep -m1 '^version:' app/pubspec.yaml | awk '{print $2}' | cut -d+ -f2)"
    old_build="${old_build:-0}"
    sed -i -E "1,/^version:/s/^version: .*/version: $new+$((old_build + 1))/" app/pubspec.yaml
}

# ── main ────────────────────────────────────────────────────────────────────

DRY_RUN=0
MODE="${1:-}"
if [ "$MODE" = "--dry-run" ]; then
    DRY_RUN=1
    MODE="${2:-}"
fi

case "$MODE" in
    plan|apply) ;;
    *)
        echo "usage: $0 [--dry-run] plan|apply" >&2
        exit 2
        ;;
esac

# component prefix, paths..., version-file reader, bumper
declare -a COMPONENTS=(
    "relay relay app relay_file_version bump_relay"
    "npm pi-extension npm_file_version bump_npm"
    "app app app_file_version bump_app"
)

for entry in "${COMPONENTS[@]}"; do
    # shellcheck disable=SC2206
    parts=($entry)
    prefix="${parts[0]}"
    reader="${parts[-2]}"
    bumper="${parts[-1]}"
    paths=("${parts[@]:1:${#parts[@]}-3}")
    if ! affected "$prefix" "${paths[@]}"; then
        continue
    fi
    file_v="$("$reader")"
    tag_v="$(semver_of "$(last_tag "$prefix")")"
    base="$file_v"
    [ -n "$tag_v" ] && base="$(max_semver "$file_v" "$tag_v")"
    new="$(patch_bump "$base")"
    if [ "$DRY_RUN" = 0 ] && [ "$MODE" = apply ]; then
        "$bumper" "$new"
    fi
    echo "$prefix $new"
done
