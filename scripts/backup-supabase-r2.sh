#!/usr/bin/env bash

set -euo pipefail
umask 077

export SUPABASE_TELEMETRY_DISABLED=1

require_command() {
  local cmd="$1"
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Required command is not installed: $cmd" >&2
    exit 1
  fi
}

compute_sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$@"
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$@"
  else
    echo 'Required checksum command is not installed: sha256sum or shasum' >&2
    exit 1
  fi
}

verify_sha256_file() {
  local checksum_file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c "$checksum_file"
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -c "$checksum_file"
  else
    echo 'Required checksum command is not installed: sha256sum or shasum' >&2
    exit 1
  fi
}

file_size_bytes() {
  wc -c < "$1" | tr -d '[:space:]'
}

ping_url() {
  local url="$1"
  curl -fsS -m 10 --retry 3 --retry-delay 2 "$url" >/dev/null
}

for required_command in supabase docker rclone age tar gzip grep awk; do
  require_command "$required_command"
done

if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
  echo 'Required checksum command is not installed: sha256sum or shasum' >&2
  exit 1
fi

if [[ -n "${HEARTBEAT_URL:-}" || -n "${HEARTBEAT_FAIL_URL:-}" ]]; then
  require_command curl
fi

if [[ -z "${GLOTTER_DB_URL:-}" ]]; then
  echo 'GLOTTER_DB_URL is required (Supabase Session pooler connection string on port 5432).' >&2
  exit 1
fi

if [[ -z "${R2_BUCKET:-}" ]]; then
  echo 'R2_BUCKET is required.' >&2
  exit 1
fi

if [[ -z "${AGE_PUBLIC_KEY:-}" ]]; then
  echo 'AGE_PUBLIC_KEY is required so backups are always encrypted before upload.' >&2
  exit 1
fi

if [[ ! "$AGE_PUBLIC_KEY" =~ ^age1[0-9a-z]+$ ]]; then
  echo 'AGE_PUBLIC_KEY must be a valid age public key starting with "age1".' >&2
  exit 1
fi

# Configure rclone either via inline Cloudflare R2 env vars or an existing rclone.conf remote.
r2_creds_present=0
[[ -n "${R2_ACCOUNT_ID:-}" ]] && r2_creds_present=$((r2_creds_present + 1))
[[ -n "${R2_ACCESS_KEY_ID:-}" ]] && r2_creds_present=$((r2_creds_present + 1))
[[ -n "${R2_SECRET_ACCESS_KEY:-}" ]] && r2_creds_present=$((r2_creds_present + 1))

if (( r2_creds_present == 3 )); then
  rclone_remote='glotter_r2'
  export RCLONE_CONFIG_GLOTTER_R2_TYPE='s3'
  export RCLONE_CONFIG_GLOTTER_R2_PROVIDER='Cloudflare'
  export RCLONE_CONFIG_GLOTTER_R2_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID"
  export RCLONE_CONFIG_GLOTTER_R2_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY"
  export RCLONE_CONFIG_GLOTTER_R2_ENDPOINT="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com"
  export RCLONE_CONFIG_GLOTTER_R2_ACL='private'
  export RCLONE_CONFIG_GLOTTER_R2_NO_CHECK_BUCKET='true'
elif (( r2_creds_present > 0 )); then
  echo 'Incomplete R2 credentials: set all of R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY, or leave all three unset and configure R2_REMOTE.' >&2
  exit 1
elif [[ -n "${R2_REMOTE:-}" ]]; then
  rclone_remote="$R2_REMOTE"
else
  echo 'Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY, or set R2_REMOTE to an existing rclone remote.' >&2
  exit 1
fi

# Determine heartbeat behavior (Healthchecks.io vs Uptime Kuma / generic push URL).
heartbeat_style="${HEARTBEAT_STYLE:-auto}"
heartbeat_base=''
if [[ -n "${HEARTBEAT_URL:-}" ]]; then
  if [[ "$heartbeat_style" == 'auto' ]]; then
    if [[ "$HEARTBEAT_URL" == *'?'* ]]; then
      heartbeat_style='generic'
    else
      heartbeat_style='healthchecks'
    fi
  fi

  case "$heartbeat_style" in
    healthchecks)
      heartbeat_base="${HEARTBEAT_URL%/}"
      ;;
    generic)
      ;;
    *)
      echo "Unsupported HEARTBEAT_STYLE: $heartbeat_style (expected auto, healthchecks, or generic)" >&2
      exit 1
      ;;
  esac
fi

work_dir=''
backup_started=0

cleanup() {
  local exit_code="$1"

  if [[ -n "$work_dir" && -d "$work_dir" ]]; then
    rm -rf "$work_dir"
  fi

  unset GLOTTER_DB_URL \
    R2_ACCESS_KEY_ID \
    R2_SECRET_ACCESS_KEY \
    RCLONE_CONFIG_GLOTTER_R2_ACCESS_KEY_ID \
    RCLONE_CONFIG_GLOTTER_R2_SECRET_ACCESS_KEY

  if (( exit_code != 0 && backup_started == 1 )); then
    if [[ -n "${HEARTBEAT_FAIL_URL:-}" ]]; then
      ping_url "$HEARTBEAT_FAIL_URL" || echo 'Warning: failed to send HEARTBEAT_FAIL_URL ping.' >&2
    elif [[ -n "${HEARTBEAT_URL:-}" && "$heartbeat_style" == 'healthchecks' ]]; then
      ping_url "${heartbeat_base}/fail" || echo 'Warning: failed to send Healthchecks failure ping.' >&2
    fi
  fi
}

trap 'cleanup $?' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

tmp_parent="${BACKUP_TMP_PARENT:-${TMPDIR:-/tmp}}"
mkdir -p "$tmp_parent"

lock_file="${LOCK_FILE:-${tmp_parent%/}/glotter-backup-supabase-r2.lock}"
if command -v flock >/dev/null 2>&1; then
  exec 9>"$lock_file"
  if ! flock -n 9; then
    echo "Another Glotter Supabase backup is already running (lock: $lock_file)." >&2
    exit 1
  fi
fi

backup_started=1

if [[ -n "${HEARTBEAT_URL:-}" && "$heartbeat_style" == 'healthchecks' ]]; then
  ping_url "${heartbeat_base}/start" || echo 'Warning: failed to send Healthchecks start ping.' >&2
fi

if ! docker info >/dev/null 2>&1; then
  echo 'Docker is not running or is inaccessible to the current user.' >&2
  exit 1
fi

supabase_version="$(supabase --version)"
supabase db dump --help >/dev/null

run_timestamp="$(date -u '+%Y-%m-%dT%H-%M-%SZ')"
run_name="glotter-supabase-${run_timestamp}"
work_dir="$(mktemp -d "${tmp_parent%/}/glotter-backup.XXXXXX")"
backup_dir="${work_dir}/${run_name}"
archive_name="${run_name}.tar.gz.age"
archive_path="${work_dir}/${archive_name}"

mkdir -p "$backup_dir"

echo "Starting Glotter Supabase backup (${run_timestamp}) using ${supabase_version}..."

echo 'Creating roles dump...'
supabase db dump \
  --db-url "$GLOTTER_DB_URL" \
  --file "$backup_dir/roles.sql" \
  --role-only

echo 'Creating schema dump...'
supabase db dump \
  --db-url "$GLOTTER_DB_URL" \
  --file "$backup_dir/schema.sql"

echo 'Creating data dump...'
supabase db dump \
  --db-url "$GLOTTER_DB_URL" \
  --file "$backup_dir/data.sql" \
  --use-copy \
  --data-only \
  --exclude 'storage.buckets_vectors' \
  --exclude 'storage.vector_indexes'

test -s "$backup_dir/roles.sql"
test -s "$backup_dir/schema.sql"
test -s "$backup_dir/data.sql"

copy_sections="$(grep -c '^COPY ' "$backup_dir/data.sql" || true)"
copy_terminators="$(grep -Fxc '\.' "$backup_dir/data.sql" || true)"

if (( copy_sections == 0 || copy_sections != copy_terminators )); then
  echo "Data dump failed its COPY-section integrity check (sections=${copy_sections}, terminators=${copy_terminators})." >&2
  exit 1
fi

{
  printf 'timestamp_utc=%s\n' "$run_timestamp"
  printf 'supabase_cli=%s\n' "$supabase_version"
  printf 'copy_sections=%s\n' "$copy_sections"
  printf 'host=%s\n' "$(hostname)"
} > "$backup_dir/metadata.txt"

(
  cd "$backup_dir"
  compute_sha256_file roles.sql schema.sql data.sql metadata.txt > SHA256SUMS
  verify_sha256_file SHA256SUMS >/dev/null
)

echo 'Compressing and encrypting backup with age...'
tar -czf - -C "$work_dir" "$run_name" | age -r "$AGE_PUBLIC_KEY" -o "$archive_path"

test -s "$archive_path"
archive_size="$(file_size_bytes "$archive_path")"
archive_sha256="$(compute_sha256_file "$archive_path" | awk '{print $1}')"

r2_bucket="${R2_BUCKET#/}"
r2_bucket="${r2_bucket%/}"

r2_prefix="${R2_PREFIX-supabase}"
r2_prefix="${r2_prefix#/}"
r2_prefix="${r2_prefix%/}"

if [[ -n "$r2_prefix" ]]; then
  remote_object_path="${r2_bucket}/${r2_prefix}/${archive_name}"
else
  remote_object_path="${r2_bucket}/${archive_name}"
fi
remote_target="${rclone_remote}:${remote_object_path}"

echo "Uploading ${archive_name} (${archive_size} bytes) to R2 (${remote_object_path})..."
rclone copyto "$archive_path" "$remote_target" \
  --s3-no-check-bucket \
  --retries 3 \
  --low-level-retries 5

remote_size="$(rclone lsl "$remote_target" --s3-no-check-bucket --retries 3 --low-level-retries 5 | awk '{print $1; exit}')"
if [[ -z "$remote_size" || "$remote_size" != "$archive_size" ]]; then
  echo "Uploaded archive size verification failed (local=${archive_size}, remote=${remote_size:-missing})." >&2
  exit 1
fi

echo "Backup completed and verified in R2:"
echo "  object:        ${remote_object_path}"
echo "  size_bytes:    ${archive_size}"
echo "  copy_sections: ${copy_sections}"
echo "  sha256:        ${archive_sha256}"

if [[ -n "${HEARTBEAT_URL:-}" ]]; then
  if [[ "$heartbeat_style" == 'healthchecks' ]]; then
    ping_url "$heartbeat_base" || echo 'Warning: failed to send Healthchecks success ping.' >&2
  else
    ping_url "$HEARTBEAT_URL" || echo 'Warning: failed to send heartbeat success ping.' >&2
  fi
fi
