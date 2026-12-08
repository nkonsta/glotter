# Automated Supabase backups to Cloudflare R2

This guide sets up daily encrypted backups of Glotter's Supabase PostgreSQL
database from a Linux VPS to Cloudflare R2 using `systemd`, the Supabase CLI,
`age`, and `rclone`.

It produces the exact same three logical dumps (`roles.sql`, `schema.sql`,
`data.sql`) and integrity checks documented in
[`manual-supabase-backups.md`](./manual-supabase-backups.md), so recovery uses
the same tested restore procedure.

## How it works

```text
Supabase DB (Postgres)
   │  pulled daily (~03:00 UTC) over Session pooler (port 5432)
   ▼
Linux VPS (systemd timer → glotter-backup user)
   │  1. supabase db dump (Docker) → roles.sql + schema.sql + data.sql
   │  2. verifies non-empty + COPY terminators + SHA256SUMS
   │  3. compresses & encrypts with your age PUBLIC key (age1...)
   │  4. uploads via rclone → verifies remote byte size → deletes local temp files
   ├──▶ Cloudflare R2 (glotter-backups/supabase/*.tar.gz.age)
   │       └─ R2 Object Lifecycle Rules auto-delete old backups after retention
   └──▶ Heartbeat monitor (pings on start/success/fail — alerts if a day is missed)
```

### Where each piece lives

- **On the VPS:**
  - `/etc/systemd/system/glotter-supabase-backup.timer` — daily schedule (`03:00 UTC` + up to 15m jitter, `Persistent=true`).
  - `/etc/systemd/system/glotter-supabase-backup.service` — runs as locked-down `glotter-backup` user in the `docker` group.
  - `/usr/local/bin/glotter-backup-supabase-r2.sh` — installed copy of [`scripts/backup-supabase-r2.sh`](../../scripts/backup-supabase-r2.sh).
  - `/etc/glotter-backup/backup.env` (`chmod 640`, `root:glotter-backup`) — holds the Supabase pooler URL, bucket-scoped R2 key, `age` **public** key, and heartbeat URL.
- **In your password manager (never on the VPS):**
  - Your **`age` private key** (`AGE-SECRET-KEY-1...`). Because the VPS only has the public key, it can lock new backups nightly, but cannot decrypt past backups.
- **In Cloudflare R2:**
  - Private bucket `glotter-backups` storing encrypted archives under `supabase/`, with Object Lifecycle Rules expiring old objects automatically.

Day-to-day VPS commands:

```bash
# Inspect recent backup logs
sudo journalctl -u glotter-supabase-backup.service -n 50 --no-pager

# Trigger an on-demand backup immediately
sudo systemctl start glotter-supabase-backup.service

# Check next scheduled run
systemctl list-timers glotter-supabase-backup.timer
```

## What this does not cover

As detailed in [`manual-supabase-backups.md`](./manual-supabase-backups.md),
logical database dumps do **not** include Supabase Storage bucket files,
dashboard-only project configuration (Auth URLs, SMTP/OAuth settings, API keys,
custom domains), or Vault root encryption keys. Record configuration separately
and add an `rclone` Storage sync job if Glotter begins using Supabase Storage.

---

## 1. Set up Cloudflare R2

### Create a private bucket

1. Open the **Cloudflare Dashboard → R2 Object Storage → Create bucket**.
2. Name the bucket (for example, `glotter-backups`) and pick your preferred location hint.
3. Keep public access disabled (no `r2.dev` public URL and no public custom domain).

### Configure retention with Object Lifecycle Rules

Let R2 prune old archives automatically so the backup script only uploads new
files:

1. Open the `glotter-backups` bucket → **Settings → Object lifecycle rules → Add rule**.
2. Create an expiration rule:
   - **Rule name:** `expire-supabase-backups`
   - **Prefix:** `supabase/` (must match `R2_PREFIX` in `backup.env`)
   - **Action:** Delete uploaded objects after **30** or **90** days (choose your desired retention window).
3. Create a multipart cleanup rule:
   - **Rule name:** `abort-incomplete-uploads`
   - **Prefix:** `supabase/`
   - **Action:** Abort incomplete multipart uploads after **7** days.

### Create a bucket-scoped R2 API token

1. Go to **R2 Object Storage → Overview → Manage R2 API Tokens → Create API token**.
2. Name it (for example, `glotter-vps-backup`).
3. Under **Permissions**, select **Object Read & Write** (needed for `rclone copyto` and post-upload size verification; this data-plane permission cannot delete the bucket or modify lifecycle rules).
4. Under **Specify bucket(s)**, choose **Apply to specific buckets only** and select `glotter-backups`.
5. Create the token and copy these three values into your password manager (the secret is shown once):
   - **Account ID** (from the R2 Overview sidebar or the S3 endpoint URL `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`)
   - **Access Key ID**
   - **Secret Access Key**

---

## 2. Generate an `age` keypair offline

Generate the encryption keypair on **your own machine** (not on the VPS) so a
compromised VPS cannot decrypt historical backups stored in R2.

On macOS:

```bash
brew install age
age-keygen -o glotter-backup.age.key
```

On Debian/Ubuntu:

```bash
sudo apt-get update && sudo apt-get install -y age
age-keygen -o glotter-backup.age.key
```

The command prints a public key starting with `age1...` and writes the private
key (`AGE-SECRET-KEY-1...`) to `glotter-backup.age.key`:

1. Store the full contents of `glotter-backup.age.key` in your password manager
   and/or offline recovery kit.
2. Delete the local plaintext key file once safely stored (`rm glotter-backup.age.key`).
3. Keep only the `age1...` public key to paste into the VPS `backup.env` file.

---

## 3. Configure a dead-man's-switch monitor

A backup job that silently stops running is worse than no job at all. Configure
either monitor:

- **Healthchecks.io (recommended):**
  1. Create a new check with **Period = 1 day** and **Grace Time = 2 hours**.
  2. Copy the ping URL (`https://hc-ping.com/<uuid>`).
  3. Set `HEARTBEAT_URL=https://hc-ping.com/<uuid>`. The script automatically
     pings `/start`, the base URL on success, and `/fail` on error.
- **Uptime Kuma:**
  1. Create a **Push** monitor with a heartbeat interval of `90000` seconds
     (25 hours, giving a 1-hour grace window over the daily schedule).
  2. Copy the Push URL (`https://kuma.example.com/api/push/<token>?status=up&msg=OK&ping=`).
  3. Set `HEARTBEAT_URL` to that URL. Because it contains `?`, the script treats
     it as a generic push URL and pings it only on success. Optionally set
     `HEARTBEAT_FAIL_URL` to the same URL with `status=down&msg=BackupFailed`
     for immediate failure notifications.

---

## 4. Prepare the VPS (Debian / Ubuntu)

### Install prerequisites

Ensure Docker Engine, `rclone`, `age`, `curl`, and the Supabase CLI are
installed:

```bash
sudo apt-get update
sudo apt-get install -y curl rclone ca-certificates
```

> **Important (`age` version):** Modern `age` (`v1.3+`, including macOS Homebrew
> `v1.4+`) generates post-quantum `age1pq1...` public keys by default, whereas
> older distro packages (such as Debian 13's `age 1.2.1`) only support classic
> `age1...` keys. Install the matching Linux binary from
> [FiloSottile/age releases](https://github.com/FiloSottile/age/releases) into
> `/usr/local/bin/age` if your public key starts with `age1pq1`.

Install Docker if it is not already present (follow the
[official Docker Engine guide](https://docs.docker.com/engine/install/)) and
make sure `docker.service` is enabled and running.

Install the Linux Supabase CLI `.deb` or tarball from the
[Supabase CLI releases](https://github.com/supabase/cli/releases) (verify it
against `checksums.txt` before installing), then confirm all tools are on `$PATH`:

```bash
supabase --version
docker --version
rclone --version
age --version
```

### Create a dedicated backup user

Create a non-login system user with access to the Docker daemon:

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin glotter-backup
sudo usermod -aG docker glotter-backup
```

### Install the script, env file, and systemd units

Copy the checked-in files from this repository onto the VPS:

- [`scripts/backup-supabase-r2.sh`](../../scripts/backup-supabase-r2.sh) → `/usr/local/bin/glotter-backup-supabase-r2.sh`
- [`scripts/supabase-r2-backup/backup.env.example`](../../scripts/supabase-r2-backup/backup.env.example) → `/etc/glotter-backup/backup.env`
- [`scripts/supabase-r2-backup/glotter-supabase-backup.service`](../../scripts/supabase-r2-backup/glotter-supabase-backup.service) → `/etc/systemd/system/glotter-supabase-backup.service`
- [`scripts/supabase-r2-backup/glotter-supabase-backup.timer`](../../scripts/supabase-r2-backup/glotter-supabase-backup.timer) → `/etc/systemd/system/glotter-supabase-backup.timer`

Set strict ownership and permissions:

```bash
sudo install -o root -g root -m 755 backup-supabase-r2.sh /usr/local/bin/glotter-backup-supabase-r2.sh

sudo install -d -o root -g glotter-backup -m 750 /etc/glotter-backup
sudo install -o root -g glotter-backup -m 640 backup.env.example /etc/glotter-backup/backup.env

sudo install -o root -g root -m 644 glotter-supabase-backup.service /etc/systemd/system/
sudo install -o root -g root -m 644 glotter-supabase-backup.timer /etc/systemd/system/
```

Edit `/etc/glotter-backup/backup.env` and fill in:

- `GLOTTER_DB_URL` — Supabase **Session pooler** connection string (port `5432`, with any special password characters percent-encoded). Do **not** use Transaction pooler (`6543`).
- `R2_BUCKET`, `R2_PREFIX`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` (or, if using `R2_REMOTE` with a pre-configured `rclone.conf` instead of inline credentials, also set `RCLONE_CONFIG=/etc/glotter-backup/rclone.conf` with `root:glotter-backup` `640` permissions, because the systemd unit runs with `HOME=/tmp` and `PrivateTmp=yes`).
- `AGE_PUBLIC_KEY` — the `age1...` public key from Step 2.
- `HEARTBEAT_URL` (and optional `HEARTBEAT_FAIL_URL`) from Step 3.

> Do not wrap values in `/etc/glotter-backup/backup.env` in quotes unless the
> quotes are literally part of the value.

### Enable the daily timer and run a manual test

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now glotter-supabase-backup.timer
systemctl list-timers glotter-supabase-backup.timer
```

Trigger the first run immediately and inspect its logs:

```bash
sudo systemctl start glotter-supabase-backup.service
sudo journalctl -u glotter-supabase-backup.service -n 50 --no-pager
```

Confirm all three checks pass:

1. `journalctl` reports `Backup completed and verified in R2:` with the object path, byte size, non-zero `copy_sections`, and SHA-256 hash.
2. Cloudflare R2 shows `supabase/glotter-supabase-<timestamp>.tar.gz.age` inside `glotter-backups`.
3. Your Healthchecks.io / Uptime Kuma monitor turns green.

---

## 5. Disaster recovery: download, decrypt, and restore from R2

If your Supabase database is lost or corrupted, full recovery takes roughly
**15–20 minutes**. Perform recovery on a trusted workstation (where you can
temporarily retrieve your `age` private key from your password manager), not on
the VPS.

### Recovery overview

1. **Download the latest encrypted archive** from Cloudflare R2 (`glotter-backups/supabase/glotter-supabase-<timestamp>.tar.gz.age`) — either via the Cloudflare Dashboard or `rclone` below.
2. **Decrypt and verify it locally** using your `age` private key from your password manager and confirm `SHA256SUMS` passes.
3. **Create a fresh Supabase project** — do **not** apply Glotter's baseline schema SQL (`schema.sql` from the backup supplies all tables, RLS policies, functions, and patches).
4. **Restore in one atomic transaction** using `psql --single-transaction -v ON_ERROR_STOP=1` (`roles.sql` → `schema.sql` → `data.sql`) so the restore either succeeds completely or rolls back cleanly.
5. **Re-apply dashboard settings & redeploy Vercel** — recreate Auth redirect URLs (`https://<your-domain>/dashboard`) and Auth policies in Supabase, update `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` in Vercel, and redeploy.
6. **Smoke-test & resume nightly backups** — sign in to `/dashboard` to verify projects, translations, and editing (user accounts and password hashes are preserved, though existing sessions expire and users must sign in once again because the new project has a new JWT secret). Then update `GLOTTER_DB_URL` in `/etc/glotter-backup/backup.env` on your VPS to the new project's Session pooler URL and trigger one manual test run.

### 1. Download an encrypted archive from R2

You can download a file directly from **Cloudflare Dashboard → R2 → `glotter-backups` → `supabase/`**, or via `rclone` using temporary shell credentials:

```bash
export RCLONE_CONFIG_R2_TYPE=s3
export RCLONE_CONFIG_R2_PROVIDER=Cloudflare
export RCLONE_CONFIG_R2_ENDPOINT="https://<ACCOUNT_ID>.r2.cloudflarestorage.com"
printf 'R2 Access Key ID: '; read -r -s RCLONE_CONFIG_R2_ACCESS_KEY_ID; printf '\n'
printf 'R2 Secret Access Key: '; read -r -s RCLONE_CONFIG_R2_SECRET_ACCESS_KEY; printf '\n'
export RCLONE_CONFIG_R2_ACCESS_KEY_ID RCLONE_CONFIG_R2_SECRET_ACCESS_KEY

# List available backups
rclone lsl r2:glotter-backups/supabase/ --s3-no-check-bucket

# Download one archive into a private directory outside the Git repository
mkdir -p ~/Restore/glotter && chmod 700 ~/Restore/glotter
cd ~/Restore/glotter
rclone copyto \
  r2:glotter-backups/supabase/glotter-supabase-2026-12-08T03-00-00Z.tar.gz.age \
  ./glotter-supabase-2026-12-08T03-00-00Z.tar.gz.age \
  --s3-no-check-bucket
```

### 2. Decrypt, extract, and verify checksums

```bash
age -d -i /path/to/glotter-backup.age.key \
  glotter-supabase-2026-12-08T03-00-00Z.tar.gz.age \
  | tar -xzf -

cd glotter-supabase-2026-12-08T03-00-00Z
cat metadata.txt

# Linux:
sha256sum -c SHA256SUMS
# macOS:
# shasum -a 256 -c SHA256SUMS
```

### 3. Restore into a new Supabase project

Once `SHA256SUMS` verifies cleanly, follow the single-transaction `psql`
restore and verification checklist in
[`manual-supabase-backups.md#restore-into-a-new-project`](./manual-supabase-backups.md#restore-into-a-new-project).

After restoring and cutting over Vercel to the new Supabase project:

1. Update `GLOTTER_DB_URL` in `/etc/glotter-backup/backup.env` on your VPS to
   the new project's **Session pooler** (`5432`) connection string.
2. Run `sudo systemctl start glotter-supabase-backup.service` on the VPS to
   confirm nightly backups resume cleanly against the new project.
3. Clean up the decrypted SQL folder, the temporary `age` private key file, and
   any temporary shell environment variables from your workstation.

---

## Periodic verification

At least quarterly, rehearse a full restore by downloading a recent
`.tar.gz.age` archive from R2, decrypting it with your stored `age` private
key, and restoring it into a disposable Supabase project. Automated uploads
only prove that dumps are being produced—a rehearsal proves your keypair and
restore path work end to end.
