#!/bin/sh
set -eu

# Local alpha only. Secrets stay in the operator's environment or the local
# PostgreSQL container metadata; never copy them into this repository.
if [ -z "${JDQ_ALPHA_JWT_SECRET:-}" ]; then
  secret_file="${JDQ_ALPHA_JWT_SECRET_FILE:-$HOME/.config/juanderquest-alpha/jwt-secret}"
  if [ -f "$secret_file" ]; then
    JDQ_ALPHA_JWT_SECRET=$(sed -n '1p' "$secret_file")
  fi
fi
if [ -z "${JDQ_ALPHA_JWT_SECRET:-}" ]; then
  echo 'JDQ_ALPHA_JWT_SECRET or a private JWT secret file is required.' >&2
  exit 1
fi

if [ "${#JDQ_ALPHA_JWT_SECRET}" -lt 64 ]; then
  echo 'JDQ_ALPHA_JWT_SECRET must contain at least 64 characters.' >&2
  exit 1
fi

db_password=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' jdq-alpha-postgres |
  sed -n 's/^POSTGRES_PASSWORD=//p')
if [ -z "$db_password" ]; then
  echo 'Cannot read the dedicated jdq-alpha-postgres credentials.' >&2
  exit 1
fi

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$script_dir/.."

# Temporary server deployment: Prefer locally built APK manifest when present
if [ -f "$script_dir/../downloads/version.json" ]; then
  export APP_VERSION_FILE="$script_dir/../downloads/version.json"
else
  # Fallback to GitHub Releases artifact source
  manifest_dir="$HOME/.config/juanderquest-alpha"
  mkdir -p "$manifest_dir"
  manifest_file="$manifest_dir/version.json"
  manifest_candidate=$(mktemp "$manifest_dir/version.json.XXXXXX")
  if curl --fail --location --silent --show-error --connect-timeout 5 --max-time 15 \
    'https://github.com/zernanvash/juanderquest-mobile/releases/latest/download/version.json' \
    --output "$manifest_candidate" && \
    node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const validUrl = typeof m.downloadUrl === "string" && (m.downloadUrl === "https://github.com/zernanvash/juanderquest-mobile/releases/latest/download/juanderquest-latest.apk" || /^https:\/\/github\.com\/zernanvash\/juanderquest-mobile\/releases\/download\/android-v[0-9.]+\+[0-9.]+\/juanderquest-latest\.apk$/.test(m.downloadUrl)); if (!Number.isSafeInteger(m.versionCode) || m.versionCode < 1 || !validUrl) process.exit(1)' "$manifest_candidate"; then
    mv "$manifest_candidate" "$manifest_file"
  else
    rm -f "$manifest_candidate"
    echo 'Could not refresh GitHub APK manifest; using last cached version if available.' >&2
  fi
  if [ -s "$manifest_file" ]; then
    export APP_VERSION_FILE="$manifest_file"
  fi
fi

export NODE_ENV=production
export PORT=4000
export HOST=127.0.0.1
export DATABASE_URL="postgres://jdq_alpha:${db_password}@127.0.0.1:55433/juanderquest_alpha"
# Plan 116 cutover: when this private file exists the backend runs on the production database v2
# (jdq-prod-postgres, runtime role jdq_app, DDL-free: migrations are only verified). The file holds
# one line DATABASE_URL=...; it is read, never executed. Rollback = remove the file + pm2 restart.
db_env="${JDQ_DATABASE_ENV_FILE:-$HOME/.jdq-secrets/jdq-backend-database.env}"
if [ -f "$db_env" ]; then
  v2_url=$(sed -n 's/^DATABASE_URL=//p' "$db_env" | head -n 1 | tr -d '\r')
  if [ -z "$v2_url" ]; then
    echo "[start] $db_env has no DATABASE_URL line; refusing to start." >&2
    exit 1
  fi
  export DATABASE_URL="$v2_url"
  export DB_MIGRATION_MODE=verify
  echo '[start] database: production v2 (jdq_app, migrations verified only)' >&2
fi
export JWT_SECRET="$JDQ_ALPHA_JWT_SECRET"
export CORS_ORIGIN='https://juanderquest.app,https://www.juanderquest.app,https://admin.juanderquest.app'
export ALLOW_IN_MEMORY_FALLBACK=false
export SEED_DEVELOPMENT_DATA=false
# Off by default (2026-10-17 incident). Enable only for a presentation via the
# runtime overrides file below; production never issues admin demo sessions.
export ALLOW_DEMO_LOGIN=false
export GUEST_LOGIN_ENABLED=true
export MARKETPLACE_ENABLED=false
export WALLET_AUTH_MODE=signature
export ALLOW_INSECURE_LOCAL_WALLET_AUTH=false
# Owner 2026-10-29: sign everyone out once Plan 67 is live, so every wallet account finishes with email + password.
export SESSIONS_VALID_AFTER=2026-10-29T07:57:00Z
export JUANCHOICE_ENABLED=true
export ALPHA_WALLET_SIMULATION_ENABLED=true
export JUANCHOICE_WRITES_ENABLED=true
export JUANCHOICE_BATCH_WRITES_ENABLED=false
export JUANCHOICE_PROMOTION_ENABLED=true
export JUANCHOICE_ECONOMY_ENABLED=false
# Plan 65 weekly elections (owner-approved 2026-10-29): free votes, point boosts (in-app only),
# automated promotion gate, weekly scheduler and finalizer. The budget economy stays off.
export JUANCHOICE_BOOSTS_ENABLED=true
export JUANCHOICE_FINALIZER_WORKER_ENABLED=true
export JUANCHOICE_SCHEDULER_ENABLED=true
# Deliver progression outbox events: approved quest proofs become verified
# visits and explorer XP. Off (the env default), approvals only queued them.
export PROGRESSION_OUTBOX_WORKER_ENABLED=true

# Auth emails (sign-up / password reset codes) through Resend. Without this private file the
# codes are not delivered and the outbox records them as failed.
resend_key_file="${JDQ_ALPHA_RESEND_KEY_FILE:-$HOME/.config/juanderquest-alpha/resend-api-key}"
if [ -z "${RESEND_API_KEY:-}" ] && [ -f "$resend_key_file" ]; then
  RESEND_API_KEY=$(sed -n '1p' "$resend_key_file" | tr -d '[:space:]')
fi
if [ -n "${RESEND_API_KEY:-}" ]; then
  export RESEND_API_KEY
else
  echo 'RESEND_API_KEY not set: sign-up and password reset emails will not be delivered.' >&2
fi

# Plan 128.3: Sentry crash reporting. The private file holds SENTRY_DSN_BACKEND=...; it is read,
# never executed. Without it Sentry stays off. Release = the deployed commit.
sentry_env="${JDQ_SENTRY_ENV_FILE:-$HOME/.jdq-secrets/jdq-sentry.env}"
if [ -z "${SENTRY_DSN:-}" ] && [ -f "$sentry_env" ]; then
  SENTRY_DSN=$(sed -n 's/^SENTRY_DSN_BACKEND=//p' "$sentry_env" | head -n 1 | tr -d '[:space:]')
fi
if [ -n "${SENTRY_DSN:-}" ]; then
  export SENTRY_DSN
  SENTRY_RELEASE="jdq-backend@$(git -C "$script_dir/.." rev-parse --short=7 HEAD 2>/dev/null || echo unknown)"
  export SENTRY_RELEASE
  echo "[start] sentry: on ($SENTRY_RELEASE)" >&2
fi

# Plan 128.4: public spot media on Cloudflare R2. The private file holds R2_ENDPOINT, R2_ACCESS_KEY_ID,
# R2_SECRET_ACCESS_KEY, R2_BUCKET and R2_PUBLIC_BASE_URL lines; it is read, never executed. Without it
# uploads stay on the local disk. Rollback = move the file away + restart.
r2_env="${JDQ_R2_ENV_FILE:-$HOME/.jdq-secrets/jdq-r2.env}"
if [ -f "$r2_env" ]; then
  for key in R2_ENDPOINT R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_BUCKET R2_PUBLIC_BASE_URL; do
    value=$(sed -n "s/^$key=//p" "$r2_env" | head -n 1 | tr -d '[:space:]')
    if [ -z "$value" ]; then
      echo "[start] $r2_env has no $key line; refusing to start." >&2
      exit 1
    fi
    export "$key=$value"
  done
  export SPOT_PHOTO_STORAGE=r2
  echo "[start] spot media: r2 ($R2_PUBLIC_BASE_URL)" >&2
fi

# Optional non-secret runtime overrides (release runbook Part B.3), e.g. after the
# Valhalla Philippines rebuild. The file is parsed, never executed, and only the
# allow-listed keys below are applied. Secrets never belong in this file.
overrides="${JDQ_ALPHA_RUNTIME_ENV:-$HOME/.config/juanderquest-alpha/runtime.env}"
if [ -f "$overrides" ]; then
  while IFS='=' read -r key value || [ -n "$key" ]; do
    key=$(printf '%s' "$key" | tr -d '\r[:space:]')
    value=$(printf '%s' "$value" | tr -d '\r')
    case "$key" in
      ''|'#'*) continue ;;
      ALLOW_DEMO_LOGIN|VALHALLA_URL|VALHALLA_COVERAGE_BBOX|VALHALLA_COVERAGE_LABEL|QUEST_FUNDING_ENABLED|R2_LEGACY_UPLOAD_REDIRECT)
        export "$key=$value"
        echo "[start] runtime override applied: $key" >&2 ;;
      *)
        echo "[start] ignoring non-allow-listed runtime override: $key" >&2 ;;
    esac
  done < "$overrides"
fi

exec node dist/server.js
