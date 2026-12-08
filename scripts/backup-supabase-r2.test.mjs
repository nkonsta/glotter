import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const scriptPath = join(dirname(fileURLToPath(import.meta.url)), 'backup-supabase-r2.sh');
const validAgeKey = 'age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p';

const tempDirs = [];

function createSandbox(options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'glotter-r2-backup-test-'));
  tempDirs.push(root);

  const binDir = join(root, 'bin');
  const tmpParent = join(root, 'tmp');
  const logFile = join(root, 'calls.log');
  const uploadedTar = join(root, 'uploaded.tar.gz');

  const writeMock = (name, body) => {
    const file = join(binDir, name);
    writeFileSync(file, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
    chmodSync(file, 0o755);
  };

  spawnSync('mkdir', ['-p', binDir, tmpParent], { stdio: 'ignore' });

  writeMock(
    'docker',
    options.dockerDown
      ? 'exit 1'
      : `echo "docker $*" >> "${logFile}"`,
  );

  const dataSql = options.badCopy
    ? 'COPY public.projects (id) FROM stdin;\n1\n'
    : 'COPY public.projects (id) FROM stdin;\n1\n\\.\n';

  writeMock(
    'supabase',
    `
if [[ "\${1:-}" == "--version" ]]; then
  echo "2.48.0"
  exit 0
fi
if [[ "\${1:-}" == "db" && "\${2:-}" == "dump" && "\${3:-}" == "--help" ]]; then
  echo "Usage: supabase db dump"
  exit 0
fi
echo "supabase $*" >> "${logFile}"
file_path=""
mode="schema"
while (( $# > 0 )); do
  case "$1" in
    --file)
      file_path="$2"
      shift 2
      ;;
    --role-only)
      mode="roles"
      shift
      ;;
    --data-only)
      mode="data"
      shift
      ;;
    *)
      shift
      ;;
  esac
done
case "$mode" in
  roles)
    printf 'CREATE ROLE app_role;\\n' > "$file_path"
${options.sigtermOnDump ? '    kill -TERM "$PPID"\n    exit 0\n' : ''}    ;;
  schema)
    printf 'CREATE TABLE public.projects (id int);\\n' > "$file_path"
    ;;
  data)
    cat <<'EOF' > "$file_path"
${dataSql}EOF
    ;;
esac
`,
  );

  writeMock(
    'age',
    `
echo "age $*" >> "${logFile}"
out=""
while (( $# > 0 )); do
  case "$1" in
    -o)
      out="$2"
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done
cat > "${uploadedTar}"
printf 'AGE-ENCRYPTED:' > "$out"
cat "${uploadedTar}" >> "$out"
`,
  );

  writeMock(
    'rclone',
    `
echo "rclone $*" >> "${logFile}"
echo "rclone_env provider=\${RCLONE_CONFIG_GLOTTER_R2_PROVIDER:-} endpoint=\${RCLONE_CONFIG_GLOTTER_R2_ENDPOINT:-} no_check=\${RCLONE_CONFIG_GLOTTER_R2_NO_CHECK_BUCKET:-}" >> "${logFile}"
cmd="$1"
shift
if [[ "$cmd" == "copyto" ]]; then
  src="$1"
  size="$(wc -c < "$src" | tr -d '[:space:]')"
  printf '%s' "$size" > "${root}/uploaded.size"
  exit 0
fi
if [[ "$cmd" == "lsl" ]]; then
  size="${options.remoteSizeOverride ?? ''}"
  if [[ -z "$size" ]]; then
    size="$(cat "${root}/uploaded.size")"
  fi
  echo "$size 2026-12-08 03:00:00.000000000 archive.tar.gz.age"
  exit 0
fi
exit 1
`,
  );

  writeMock(
    'curl',
    `
last=""
for arg in "$@"; do
  last="$arg"
done
echo "curl $last" >> "${logFile}"
`,
  );

  return { root, binDir, tmpParent, logFile, uploadedTar };
}

function runBackup(sandbox, extraEnv = {}) {
  const env = {
    PATH: `${sandbox.binDir}:${process.env.PATH}`,
    BACKUP_TMP_PARENT: sandbox.tmpParent,
    GLOTTER_DB_URL: 'postgresql://postgres.ref:super-secret-pass@aws-0-eu.pooler.supabase.com:5432/postgres',
    R2_BUCKET: 'glotter-backups',
    R2_PREFIX: 'supabase',
    R2_ACCOUNT_ID: 'acct123',
    R2_ACCESS_KEY_ID: 'key123',
    R2_SECRET_ACCESS_KEY: 'r2-super-secret',
    AGE_PUBLIC_KEY: validAgeKey,
    HEARTBEAT_URL: 'https://hc-ping.com/test-uuid',
    ...extraEnv,
  };

  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      delete env[key];
    }
  }

  return spawnSync('bash', [scriptPath], {
    env,
    encoding: 'utf8',
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('backup-supabase-r2.sh', () => {
  it('dumps, encrypts with age, uploads to R2, verifies size, pings Healthchecks, and cleans up', () => {
    const sandbox = createSandbox();
    const result = runBackup(sandbox);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Backup completed and verified in R2:');
    expect(result.stdout).toContain('glotter-backups/supabase/glotter-supabase-');
    expect(result.stdout).not.toContain('super-secret-pass');
    expect(result.stdout).not.toContain('r2-super-secret');
    expect(result.stderr).not.toContain('super-secret-pass');
    expect(result.stderr).not.toContain('r2-super-secret');

    const log = readFileSync(sandbox.logFile, 'utf8');
    expect(log).toContain('curl https://hc-ping.com/test-uuid/start');
    expect(log).toContain('curl https://hc-ping.com/test-uuid\n');
    expect(log).not.toContain('/fail');
    expect(log).toContain(`age -r ${validAgeKey}`);
    expect(log).toContain('rclone copyto ');
    expect(log).toContain('glotter_r2:glotter-backups/supabase/glotter-supabase-');
    expect(log).toContain('provider=Cloudflare endpoint=https://acct123.r2.cloudflarestorage.com no_check=true');

    // Verify archive contents include the 3 dumps, metadata, and SHA256SUMS.
    expect(existsSync(sandbox.uploadedTar)).toBe(true);
    const tarList = spawnSync('tar', ['-tzf', sandbox.uploadedTar], { encoding: 'utf8' });
    expect(tarList.status).toBe(0);
    expect(tarList.stdout).toContain('/roles.sql');
    expect(tarList.stdout).toContain('/schema.sql');
    expect(tarList.stdout).toContain('/data.sql');
    expect(tarList.stdout).toContain('/metadata.txt');
    expect(tarList.stdout).toContain('/SHA256SUMS');

    // Staging directory must be removed (only optional lock file may remain).
    const remaining = readdirSync(sandbox.tmpParent).filter((name) => !name.endsWith('.lock'));
    expect(remaining).toEqual([]);
  });

  it('aborts without uploading and pings /fail when COPY integrity check fails', () => {
    const sandbox = createSandbox({ badCopy: true });
    const result = runBackup(sandbox);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('COPY-section integrity check');

    const log = readFileSync(sandbox.logFile, 'utf8');
    expect(log).not.toContain('rclone copyto');
    expect(log).toContain('curl https://hc-ping.com/test-uuid/start');
    expect(log).toContain('curl https://hc-ping.com/test-uuid/fail');

    const remaining = readdirSync(sandbox.tmpParent).filter((name) => !name.endsWith('.lock'));
    expect(remaining).toEqual([]);
  });

  it('rejects missing or invalid AGE_PUBLIC_KEY before creating dumps', () => {
    const sandbox = createSandbox();
    const result = runBackup(sandbox, { AGE_PUBLIC_KEY: 'not-an-age-key' });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('AGE_PUBLIC_KEY');
    expect(existsSync(sandbox.logFile)).toBe(false);
  });

  it('rejects incomplete inline R2 credentials', () => {
    const sandbox = createSandbox();
    const result = runBackup(sandbox, { R2_SECRET_ACCESS_KEY: undefined });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Incomplete R2 credentials');
    expect(existsSync(sandbox.logFile)).toBe(false);
  });

  it('fails and pings /fail when uploaded object size does not match local archive', () => {
    const sandbox = createSandbox({ remoteSizeOverride: '1' });
    const result = runBackup(sandbox);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('size verification failed');

    const log = readFileSync(sandbox.logFile, 'utf8');
    expect(log).toContain('curl https://hc-ping.com/test-uuid/fail');
  });

  it('supports Uptime Kuma push URLs and named rclone remotes without inline R2 credentials', () => {
    const sandbox = createSandbox();
    const kumaUrl = 'https://kuma.example.com/api/push/abc123?status=up&msg=OK&ping=';
    const result = runBackup(sandbox, {
      R2_ACCOUNT_ID: undefined,
      R2_ACCESS_KEY_ID: undefined,
      R2_SECRET_ACCESS_KEY: undefined,
      R2_REMOTE: 'my-r2',
      R2_PREFIX: '',
      HEARTBEAT_URL: kumaUrl,
    });

    expect(result.status).toBe(0);
    const log = readFileSync(sandbox.logFile, 'utf8');
    expect(log).toContain('my-r2:glotter-backups/glotter-supabase-');
    expect(log).toContain(`curl ${kumaUrl}`);
    expect(log).not.toContain('/start');
  });

  it('pings HEARTBEAT_FAIL_URL on failure for generic / Uptime Kuma monitors', () => {
    const sandbox = createSandbox({ dockerDown: true });
    const failUrl = 'https://kuma.example.com/api/push/abc123?status=down&msg=BackupFailed&ping=';
    const result = runBackup(sandbox, {
      HEARTBEAT_URL: 'https://kuma.example.com/api/push/abc123?status=up&msg=OK&ping=',
      HEARTBEAT_FAIL_URL: failUrl,
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Docker is not running');

    const log = readFileSync(sandbox.logFile, 'utf8');
    expect(log).toContain(`curl ${failUrl}`);
  });

  it('cleans up staging files and pings /fail on SIGTERM', () => {
    const sandbox = createSandbox({ sigtermOnDump: true });
    const result = runBackup(sandbox);

    expect(result.status).toBe(143);

    const log = readFileSync(sandbox.logFile, 'utf8');
    expect(log).toContain('curl https://hc-ping.com/test-uuid/start');
    expect(log).toContain('curl https://hc-ping.com/test-uuid/fail');
    expect(log).not.toContain('rclone copyto');

    const remaining = readdirSync(sandbox.tmpParent).filter((name) => !name.endsWith('.lock'));
    expect(remaining).toEqual([]);
  });
});
