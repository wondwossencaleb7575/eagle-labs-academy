#!/usr/bin/env bash
# Encrypted backup of the academy database (schema "academy": users, enrollments, payments, receipts, certificates...).
#
#   BACKUP_DATABASE_URL=postgresql://postgres.<ref>:<password>@<host>:5432/postgres \
#   BACKUP_AGE_RECIPIENT=age1...   (public key; the private key stays OFFLINE with the owner) \
#   BACKUP_DIR=/path/to/backups \
#   scripts/backup.sh
#
# Output: $BACKUP_DIR/academy-<UTC time>.dump.age (pg_dump custom format, encrypted with age).
# The machine that runs backups only holds the PUBLIC key, so a stolen backup (or backup machine) reveals nothing.
# Restore: see docs/OPERATIONS.md ("Backups and restore"). Uploaded files live in Supabase Storage and are backed up
# separately (see the same section).
set -euo pipefail

: "${BACKUP_DATABASE_URL:?set BACKUP_DATABASE_URL (session pooler or direct connection, privileged role)}"
: "${BACKUP_AGE_RECIPIENT:?set BACKUP_AGE_RECIPIENT (age public key, starts with age1)}"
: "${BACKUP_DIR:?set BACKUP_DIR (where encrypted backups are written)}"
command -v pg_dump >/dev/null || { echo "pg_dump is not installed" >&2; exit 2; }
command -v age >/dev/null || { echo "age is not installed (https://age-encryption.org)" >&2; exit 2; }

mkdir -p "$BACKUP_DIR"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
out="$BACKUP_DIR/academy-$stamp.dump.age"
tmp="$out.partial"

# --schema=academy: only the academy data. Grants to academy_app and row-level-security policies are included, so a
# restore into a database where the academy_app role exists is ready to use (see docs/OPERATIONS.md).
pg_dump --dbname="$BACKUP_DATABASE_URL" --schema=academy --format=custom --compress=6 --no-owner \
  | age --encrypt --recipient "$BACKUP_AGE_RECIPIENT" --output "$tmp"

size="$(wc -c < "$tmp" | tr -d ' ')"
if [ "$size" -lt 1024 ]; then echo "backup looks too small ($size bytes): not keeping it" >&2; exit 1; fi
mv "$tmp" "$out"
echo "backup written: $out ($size bytes)"
