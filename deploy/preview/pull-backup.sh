#!/usr/bin/env bash
# Run on the receiving host. Arguments form a trusted, pinned SSH command.
set -euo pipefail
umask 077
: "${BACKUP_IDENTITY:?set path to local age identity}"
: "${BACKUP_DIR:?set absolute path to private backup directory}"
[[ $BACKUP_DIR == /* && $# -gt 0 ]] || exit 2
script="$(dirname "$0")/recovery.py"
mkdir -p "$BACKUP_DIR"
stage=$(mktemp -d "$BACKUP_DIR/.pull.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
age-keygen -y "$BACKUP_IDENTITY" > "$stage/recipients"
"$@" 'runuser -u ta66web -- python3 - --capture' < "$script" |
    age -R "$stage/recipients" -o "$stage/archive.age"
age -d -i "$BACKUP_IDENTITY" "$stage/archive.age" |
    uv run --no-project python "$script" --restore "$stage/check"
# Publish atomically without replacing another successful pull.
ln "$stage/archive.age" "$BACKUP_DIR/preview-$(date -u +%Y%m%dT%H%M%SZ).zip.age"
