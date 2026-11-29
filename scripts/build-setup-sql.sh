#!/usr/bin/env bash
# Rebuilds deploy/1-database-setup.sql (all migrations in one transaction) for pasting into the Supabase SQL editor.
set -euo pipefail
cd "$(dirname "$0")/.."
{
  printf -- "-- Eagle Labs Academy: complete database setup for a NEW Supabase project.\n-- Generated from migrations/0001-0005 (do not edit here; regenerate with scripts/build-setup-sql.sh).\n-- Paste the whole file into Supabase > SQL Editor > New query, and press Run. It runs in one transaction:\n-- either everything is created, or nothing is.\n-- Afterwards run deploy/2-app-password.sql.\n\nbegin;\n\n"
  for f in migrations/0*.sql; do printf -- "-- ============================== %s ==============================\n" "$(basename "$f")"; cat "$f"; printf "\n"; done
  printf "commit;\n"
} > deploy/1-database-setup.sql
echo "written deploy/1-database-setup.sql"
