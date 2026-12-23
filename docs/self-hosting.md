# Self-hosting

Knotworking runs as five containers: **Caddy** (the front door), the **web app**, the **API**, **Postgres** and a small **MCP server** for AI agents ([mcp.md](mcp.md)). The same setup works on a machine in your office, a NAS, or a small cloud VM. For a team of around 30 people with light usage, 1 vCPU and 1–2 GB RAM is plenty.

```
browser ──▶ caddy (HTTP :3000, or HTTPS :443) ──▶ web (Next.js) ──/api/*──▶ api (Hono) ──▶ Postgres
                                                                        ├─ uploads volume (or S3)
                                                                        └─ optional SMTP, Google/Microsoft
```

Only Caddy is exposed (plain HTTP on `HTTP_PORT` by default; port 443 is published only when you turn on HTTPS, see [section 4](#4-https-on-a-public-server)). It records each visitor's real IP address, which is used for sign-in rate limits. The web app forwards `/api/*` to the API internally, so sign-in cookies are first-party and the API is never reachable from outside.

## 1. Install

You need Docker with the Compose plugin.

```bash
git clone <your fork of knotworking> && cd knotworking
cp deploy/env.example deploy/.env
```

Edit `deploy/.env`:

| Setting              | What to put                                                                                                                                                                                                                                                                                                                                                      |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_URL`            | The address your team will type, e.g. `http://192.168.1.20:3000` on a LAN or `https://knotworking.example.com` in the cloud. It must match exactly, because sign-in cookies and email links use it.                                                                                                                                                              |
| `BETTER_AUTH_SECRET` | Output of `openssl rand -base64 32` (the API refuses to start in production with fewer than 32 characters). Keep it secret and back it up: it also encrypts connected-calendar tokens and keys the attendance kiosk PINs, so changing or losing it signs everyone out, breaks calendar connections and invalidates every kiosk PIN (managers then set new ones). |
| `POSTGRES_PASSWORD`  | Required, no default. Use `openssl rand -hex 24`. Stick to letters and digits: the password is placed into the database URL as-is, so characters such as `/`, `+`, `=`, `@` or `:` (which `openssl rand -base64` produces) break the connection.                                                                                                                 |

Start it:

```bash
docker compose --env-file deploy/.env up -d --build
```

On a fresh database, open `/setup` at your web address. The installer needs a one-time code. If
you supplied `SETUP_TOKEN`, use that secret. Otherwise the API generates a new random code on each
start and writes it to a private temporary file. The startup message gives the **file path**.
In a private terminal, find the latest path and replace the example path in the second command.

```bash
docker compose --env-file deploy/.env logs --tail=100 api | grep 'Setup code file' | tail -1
docker compose --env-file deploy/.env exec api cat /tmp/knotworking-setup-EXAMPLE/code
```

Paste the code into the setup form and create the owner and workspace. Keep it out of URLs, chat,
shell arguments and recorded sessions. The file is readable only by the API user. The API removes
it after successful setup or an orderly shutdown. A crash can leave an obsolete file behind.
Restarting the API replaces the generated code. Setup closes once any user exists.

For multiple API instances, run just one until setup completes or supply the same strong
`SETUP_TOKEN` to all of them. Use a private secret store or a protected `deploy/.env` file.
After setup, remove the override and recreate the API containers. To replace a lost generated code
before setup, run `docker compose --env-file deploy/.env restart api` and read the new file.

To connect from the desktop app, enter this same web address. See the [desktop build and install guide](desktop.md#running-it).

## 2. Invite your team

Go to **Members → Invite people**. Knotworking is invite-only: there is no public sign-up, and only invited email addresses can create an account.

- **With email configured** (`SMTP_URL`), invitations and password resets are emailed.
- **Without email**, the invite dialog shows a link and a **QR code** to share. People can scan it with a phone or open the link. Each link works once and expires after 7 days. Use a private channel to share the link. The API discards unsent messages by default.

### Roles

| Role   | Can                                                                                                                                                                        |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Owner  | Everything, including managing other owners. There is always at least one.                                                                                                 |
| Admin  | Invite people, change roles (except owner), deactivate and reactivate members, create password-reset links and reset two-factor for members and guests, require two-factor |
| Member | Create and edit tasks, projects, docs and meetings                                                                                                                         |
| Guest  | Read-only access for outside collaborators. Guests can't see teammates' email addresses.                                                                                   |

### Removing access

**Deactivate** removes access to this workspace and keeps the person’s work attributed to them. If they belong to another active workspace, their sessions, sign-in and calendar polling can continue. When their last active membership ends, the API clears their sessions, blocks sign-in and stops scheduling calendar sync for them.

Personal API tokens lose access to the deactivated workspace. They can still work in other workspaces. Reactivation restores access for tokens that have neither expired nor been revoked. Revoke unwanted tokens separately.

### Two-factor authentication

Everyone can turn on two-factor sign-in under **Security** in the user menu (`/settings/security`): scan a QR code with an authenticator app, enter its code, and keep the ten backup codes somewhere safe. After that, signing in with a password also asks for a code (or a backup code), with an option to trust the browser for 30 days. Google, Microsoft and GitHub sign-ins are not asked: turn on two-step verification at the provider.

To make it compulsory, an owner or admin who has it on themselves (or who only signs in through Google, Microsoft or GitHub) turns on **Workspace settings → Security → Require two-factor authentication for members**. Anyone who signs in with a password and hasn't set it up is sent to set it up before they can use the workspace. People who only sign in through Google, Microsoft or GitHub are not affected, and existing API tokens keep working (new ones can't be made, nor existing ones given more permissions, until two-factor is on; revoking still works).

The secrets and backup codes are encrypted with `BETTER_AUTH_SECRET`, so keep that secret with your backups: if you restore a database without it, codes can't be checked, so nobody with two-factor on can finish signing in until an admin resets it for them. Codes are rate limited per client and an account's second step locks for 15 minutes after 10 wrong codes in a row.

**Lost phone and backup codes:** an owner or admin chooses **Reset two-factor** on the member's row in **Members** (admins can do this for members and guests, owners for anyone). It turns two-factor off for that account and emails the person to say so. If the account also belongs to another workspace, the reset is refused: the person has to use a backup code, or someone with access to the database removes the `two_factors` row.

### Forgotten passwords

An admin chooses **Password reset link** on the member’s row. The dialog shows the link and a QR code for private sharing, including when delivery fails. With SMTP configured, the API also tries to send the link by email. People can use **Forgot password?** on the sign-in page when email is available.

If someone also belongs to another active workspace, workspace administrators and owners cannot issue a reset link for that account. Use **Forgot password?** with working email delivery.

A reset link lets whoever holds it sign in as that person, including their connected calendar. So admins can only create links for members and guests, and only owners can create them for admins. The person's other sessions are signed out when the password changes, so they'll notice. Give the owner and admin roles only to people you trust with that.

## 3. Optional settings

| Setting                                              | Effect                                                                                                                                                                                                            |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SMTP_URL`, `MAIL_FROM`                              | Send invitations and resets by email. See [Email](#email) below.                                                                                                                                                  |
| `GOOGLE_CLIENT_ID/SECRET`, `GITHUB_CLIENT_ID/SECRET` | Adds "Continue with Google/GitHub". It still only works for invited email addresses. Set the OAuth callback URL to `APP_URL/api/auth/callback/google` (or `/github`). This needs internet access from the server. |
| `TRUSTED_ORIGINS`                                    | Other addresses for the same server, e.g. both an IP and a hostname, comma-separated                                                                                                                              |
| `HTTP_PORT`                                          | Host port Caddy serves plain HTTP on (default 3000; use 80 with `DOMAIN`)                                                                                                                                         |
| `HTTPS_PORT`                                         | Host port for HTTPS (default 443). Only published when `compose.https.yaml` is loaded                                                                                                                             |
| `SETUP_TOKEN`                                        | Optional first-run code from your secret store. Leave unset to generate a private temporary file.                                                                                                                 |
| `DATABASE_URL`                                       | Use a hosted database such as Neon's free tier instead of the bundled Postgres (see [database.md](database.md))                                                                                                   |
| `MIGRATE_DATABASE_URL`                               | Direct (non-pooled) URL used only to apply migrations; falls back to `DATABASE_URL`. See [database.md](database.md)                                                                                               |
| `DATABASE_POOL_SIZE`, `DATABASE_POOLED`              | Connections per API process (default 10) and a manual override for prepared statements behind poolers. See [database.md](database.md)                                                                             |
| `ALLOW_DEMO_SEED`                                    | Lets `pnpm db:seed` load the public demo workspace into a non-local database. Ignored when `NODE_ENV=production`. Never set it on a real deployment                                                               |
| `KNOTWORKING_SYNC_SUMMARY_CUTOVER`                   | `1` stores sync history without document, task, comment and attachment bodies. Breaks API clients that read bodies from `/sync`. See [Sync history cutover](#sync-history-cutover)                                |
| `SYNC_RETENTION_DAYS`                                | Prune workspace sync history older than this many whole days (unset or `0`: keep it all, the default). Apps offline for longer reload a fresh copy. See [Sync history retention](#sync-history-retention)         |
| `UPLOAD_MAX_BYTES`                                   | Largest single attachment in bytes (default `10485760`, 10 MB; at most 1 GiB). See [File uploads](#file-uploads)                                                                                                  |
| `NOTIFICATION_SWEEP_INTERVAL_SECONDS`                | How often due training, cleaning, maintenance and other records are added to people's Inbox (seconds, default 900, `0` = off). See [Numeric settings](#numeric-settings)                                          |
| `PRIVACY_MAINTENANCE_INTERVAL_SECONDS`               | How often visitors and candidates past their workspace's retention period are removed (seconds, default 3600, at least 60; cannot be off). See [Privacy maintenance](#privacy-maintenance)                        |
| `ACCOUNTING_DISPATCH_INTERVAL_SECONDS`               | How often queued accounting postings are sent (seconds, default 300, `0` = off). See [xero.md](xero.md)                                                                                                           |
| `CALENDAR_SYNC_INTERVAL_SECONDS`                     | How often connected calendars are polled (seconds, default 300, at least 60). See [calendar.md](calendar.md)                                                                                                      |
| `UPLOAD_STORAGE`, `S3_*`                             | Keep attachments in an S3-compatible bucket instead of the `uploads` volume. See [File uploads](#file-uploads)                                                                                                    |

### Numeric settings

Counts, sizes and intervals must be plain whole numbers: `300`, not `5m`, `1MB`, `1e3`, `0x10`, `+7` or `1.5`. Unset or blank means the default. Anything else, or a number outside the range below, stops the service at startup with an error that names each invalid setting, its range and its unit. `0` is only accepted where the table says what it means. Intervals stop at 2147483 seconds (about 24.8 days), the longest timer Node.js keeps.

| Setting                                | Service | Unit                        | Default          | Range             | `0` means                  |
| -------------------------------------- | ------- | --------------------------- | ---------------- | ----------------- | -------------------------- |
| `CALENDAR_SYNC_INTERVAL_SECONDS`       | api     | seconds                     | `300`            | 60 to 2147483     | not allowed                |
| `NOTIFICATION_SWEEP_INTERVAL_SECONDS`  | api     | seconds                     | `900`            | 0 to 2147483      | due-date sweep off         |
| `PRIVACY_MAINTENANCE_INTERVAL_SECONDS` | api     | seconds                     | `3600`           | 60 to 2147483     | not allowed                |
| `ACCOUNTING_DISPATCH_INTERVAL_SECONDS` | api     | seconds                     | `300`            | 0 to 2147483      | automatic dispatch off     |
| `API_TOKEN_READ_LIMIT_PER_MINUTE`      | api     | requests per minute         | `600`            | 0 to 1000000      | no limit                   |
| `API_TOKEN_WRITE_LIMIT_PER_MINUTE`     | api     | requests per minute         | `120`            | 0 to 1000000      | no limit                   |
| `UPLOAD_MAX_BYTES`                     | api     | bytes                       | `10485760`       | 1 to 1073741824   | not allowed                |
| `SYNC_RETENTION_DAYS`                  | api     | days                        | `0`              | 0 to 36500        | keep all sync history      |
| `DATABASE_POOL_SIZE`                   | api     | connections per API process | `10`             | 1 to 1000         | not allowed                |
| `PORT`                                 | api     | TCP port                    | `4000`           | 0 to 65535        | any free port              |
| `MCP_MAX_BODY_BYTES`                   | mcp     | bytes                       | `1000000`        | 1024 to 100000000 | not allowed                |
| `MCP_MAX_BATCH`                        | mcp     | messages per request        | `10`             | 1 to 100          | not allowed                |
| `MCP_RATE_LIMIT_PER_MINUTE`            | mcp     | tool calls per minute       | `120`            | 0 to 1000000      | no limit                   |
| `MCP_PORT`                             | mcp     | TCP port                    | `4100`           | 0 to 65535        | any free port              |
| `TRUSTED_PROXIES`                      | web     | proxies                     | `1` (in compose) | 0 to 10           | trust no `X-Forwarded-For` |

`PORT`, `MCP_PORT` and `TRUSTED_PROXIES` are fixed by the Docker images and `compose.yaml`; the rest can be set in `deploy/.env`.

**Upgrading from a release before these checks.** Values that used to be quietly adjusted or misread now stop the service at startup with a message naming the setting and its range. Check `deploy/.env` for:

- `CALENDAR_SYNC_INTERVAL_SECONDS` below 60, including `0`: it was raised to 60 and never turned calendar sync off. Use 60 or more; calendar sync is off when no Google or Microsoft OAuth client is configured.
- `MCP_MAX_BODY_BYTES` below 1024 (it was raised to 1024) or with a unit such as `1MB` (it was read as nothing). Use a plain number of bytes.
- Units or notation in any numeric setting (`5m`, `10MB`, `1e6`, `0x10`, `1.5`): use plain whole numbers in the unit shown above.
- Values above the new maxima: `MCP_MAX_BATCH` over 100 (the MCP SDK's own limit) and rate limits over 1,000,000 per minute.
- `MCP_PORT=0` on the API without `MCP_INTERNAL_URL`: the API can't know which port the MCP server picked.

### File uploads

Images in documents (and document covers) and files attached to tasks are stored by the API. By default they go to the **`uploads` Docker volume** (`/app/data/uploads` inside the `api` container, set by `UPLOAD_DIR`). Nothing needs configuring, but the volume must be backed up with the database (see [Backups](#6-backups)).

- **Download access.** The content endpoint checks the session or API token and current permissions. Anyone holding a [signed download link](modules.md#attachments-on-module-records) can use it for five minutes without signing in. Redemption rechecks the issuing member’s current access and file availability. Treat the URL as a credential and keep it out of logs and shared channels.
- **Size limit:** `UPLOAD_MAX_BYTES` (default 10 MB). Uploads stream through Caddy and the web app to the API, which stops reading and answers `413` once a file is over the limit. If you put another proxy in front of Caddy, allow request bodies of at least that size plus ~64 KB (nginx: `client_max_body_size 11m;`).
- **What is shown inline:** only PNG, JPEG, GIF and WebP images whose bytes actually are one. Everything else, including SVG and HTML, is stored as a download (`Content-Disposition: attachment`, `application/octet-stream`, `X-Content-Type-Options: nosniff` and a sandboxing `Content-Security-Policy`), so an uploaded file can never run script on your domain.
- **Deleting** a file immediately blocks downloads and queues removal of the stored object. Replacing an unlocked file does the same for the previous version. Files on deleted tasks or documents stop being served but deleting the parent alone leaves the objects in storage.

**S3-compatible storage** (AWS S3, Cloudflare R2, Backblaze B2, MinIO, …) instead of the volume:

```bash
# deploy/.env
UPLOAD_STORAGE=s3
S3_BUCKET=knotworking-uploads
S3_REGION=us-east-1                                         # "auto" for R2
S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com      # omit for AWS
S3_ACCESS_KEY_ID=…
S3_SECRET_ACCESS_KEY=…
# S3_FORCE_PATH_STYLE=true    # MinIO and some other compatibles
# S3_PREFIX=knotworking/      # optional key prefix
```

Keep the bucket **private** (no public-read policy): the API signs each request itself and serves the bytes after checking access. Give the key access to that bucket only (`PutObject`, `GetObject`, `DeleteObject`). Uploads are held in the API's memory up to `UPLOAD_MAX_BYTES` before they are sent. Switching between disk and S3 does not move existing files; copy them across yourself (keys are `<workspace id>/<file id>` in both).

### Privacy maintenance

Each API process runs a privacy maintenance worker a minute after startup and then every
`PRIVACY_MAINTENANCE_INTERVAL_SECONDS` (default 3600). It applies each workspace's retention
periods:

- **Visitors** (Attendance settings, default 24 months): visits, "visitor arrived" notifications and
  refused offline visitor entries are deleted. From the moment they fall due, before the worker
  has run, they are treated as gone: a visit is not listed, printed, shown on the on-site register
  or the Defence overview, copied into a new roll call, signed out or linked to an HSE permit; a
  refused visitor entry is not listed or dismissed; a "visitor arrived" notification is not in the
  Inbox, the unread count or email.
- **Candidates** (Recruitment settings, off unless set): candidates with no active or hired
  application whose last application closed that long ago are anonymised, and their files are
  queued for [attachment cleanup](#attachment-cleanup).
- **Assistant chats** (Workspace settings, 30 days unless changed): every member's chats last used that
  long ago are deleted with their messages. They can't be opened or listed from the moment they fall due.
  See [Chat history](assistant.md#chat-history). Existing workspaces get the 30 days when they update: see
  [Updates](#5-updates).

It runs for every workspace, including idle ones, whether or not the modules are on and whether or
not the notification sweep is (`NOTIFICATION_SWEEP_INTERVAL_SECONDS=0` does not pause it).
There is no `0`: a retention period that silently stops applying is a privacy failure. Raise the
interval on all but one instance if you want fewer passes. Each batch is one short transaction
(500 visitor rows, 100 candidates or 100 chats). A workspace is worked until nothing is due, or 50 batches of
each kind, and the next pass continues. Several API instances are safe: each batch takes the
workspace's maintenance lock, an instance that finds it taken leaves that workspace to the other
for the pass, and every step is idempotent.

Signed-in owners and admins can check `GET /api/v1/workspaces/<slug>/privacy-maintenance`:
`lastRunAt`, `lastSuccessAt`, `lastFailureAt`, `lastSuccess` (what that pass removed, and
`drained: false` when it stopped at its batch limit with more due) and `due` (what is past its
period now). Counts and times only. `POST …/privacy-maintenance/run` runs the workspace's pass at
once, at most 5 batches of each kind (2,500 visitor rows of each type, 500 candidates and 500 chats), so the
request stays short; a larger backlog shows `drained: false` and the worker continues it. It
answers `409 privacy_maintenance_busy` while another API process is working on the workspace,
and `429 rate_limited` after 5 runs per workspace per minute (counted per API process). If
`lastSuccessAt` falls behind the interval, or `due` stays above zero, check the API
logs for `[privacy]` lines. They name the workspace ID and the error's class and SQLSTATE
(`failed (Error, SQLSTATE 40P01)`), never its message, which can carry names.

Roll-call entries keep the names they copied when the roll call started. Roll calls are
fire-safety evidence; removing those names needs a retention policy approved by the owner, which
is not set yet. See [modules.md](modules.md#attendance-module).

### Attachment cleanup

The API attempts deletion after commit. A separate worker runs at startup and every minute,
including when notifications are off. It claims up to 50 due objects per pass. Failed attempts
become eligible again after one minute. A worker interrupted during deletion releases its claim
after five minutes. A missing object counts as success.

Signed-in owners and admins can check `GET /api/v1/workspaces/<slug>/attachments/cleanup`.
`pending` counts all outstanding objects, including the `failed` subset awaiting retry.
`oldestQueuedAt` is null when the queue is empty. If it keeps growing older, check the upload mount
or bucket, permissions and retention settings. Keep the same storage configuration across API
instances and drain the queue before moving storage. A wrong mount or prefix can make a real
object appear absent.

Completion means the configured store acknowledged removal of the current object. Versioned S3
buckets can keep previous versions behind a delete marker. Review noncurrent versions, replicas,
snapshots and backups separately under your retention policy. Honour holds before requesting
erasure or scheduling cleanup. The API has no internal hold register. After a restore, keep access
closed until you have reapplied later erasure decisions and checked the restored uploads.

#### Reconcile older files

Migration `0177` creates an empty queue. For a known previously anonymised candidate, repeat the
anonymisation request to scrub old rows and retry deletion. For a wider review, use the offline
command below. It queues work for the API worker and prints counts only.

1. Stop all API instances and other upload writers. Verify the database and storage belong to the
   same installation. Use a protected operator directory for inventories. For one workspace, collect
   the non-empty `attachments.storage_key` values, including deleted rows. Include keys whose file
   is missing so old candidate metadata can still be cleared.
2. Compare with completed files under `UPLOAD_DIR/<workspace UUID>/` or the current object inventory
   under the configured S3 prefix. Strip the root or prefix. Use one `<workspace UUID>/<object UUID>`
   per line, up to 1,000 distinct keys per batch. Exclude held, disputed and in-flight files.
3. Run the preview from the Compose directory with the migrated API image. Set `WORKSPACE_ID` to
   the workspace UUID. The preview classifies each key as live, historical, orphaned or pending.

```bash
docker compose --env-file deploy/.env run --rm -T api node dist/reconcile-attachments.js \
  --workspace "$WORKSPACE_ID" < reviewed-keys.txt
```

4. Review the counts, then add `--apply` to queue deleted rows and files belonging to anonymised
   candidates. Live rows are skipped. A missing row alone cannot prove an object is safe to erase.
   Only for a separately reviewed list of confirmed orphan keys, add both `--apply` and
   `--include-orphans`. Never pass a whole bucket inventory with that flag.
5. Each batch commits together. Resume with the next batch or preview an interrupted batch again.
   Already queued keys are skipped. Restart the API, check the queue and compare a fresh storage
   inventory with the approved deletions. Dispose of the working lists under your retention policy.

### Email

Email is optional. Set `SMTP_URL` and `MAIL_FROM` together:

```bash
# deploy/.env
SMTP_URL=smtps://USER:PASSWORD@smtp.example.com:465   # implicit TLS
# SMTP_URL=smtp://USER:PASSWORD@smtp.example.com:587  # STARTTLS
MAIL_FROM=Knotworking <knotworking@example.com>
```

- Use `smtps://` with port 465 (TLS from the first byte) or `smtp://` with port 587 (starts in plain text, then upgrades with STARTTLS if the server offers it). Check your provider's docs for which it uses.
- URL-encode special characters in the username and password (`@` becomes `%40`).
- **`MAIL_FROM` must be an address your provider accepts as a sender**: usually a verified sender address or an address on a domain you have verified. If it is unset or empty, Knotworking falls back to `Knotworking <no-reply@localhost>`, which almost every provider rejects, so no mail is delivered. Compose passes `MAIL_FROM` through only when it is set in `deploy/.env`.
- If sending fails (wrong credentials, unreachable server, rejected sender), the invitation or reset is still created and the link is shown to the admin to share by hand. The API records a delivery failure and may include a recognised error code. Check provider configuration and delivery status in the restricted mail administration console.

Apply changes with `docker compose --env-file deploy/.env up -d`.

### Log access and retention

Restrict API, proxy, container and collector logs to authorised operators. Keep request and response
bodies, cookies, authorisation headers and full URLs out of access logs and traces. Invitation,
reset and download paths can themselves be credentials. Use route patterns and status codes.
Set a retention period and enforce expiry on each host, collector, export and backup.

Treat old logs as sensitive. Restrict access before reviewing copies or forwarding diagnostics.
Restart an unclaimed installation to rotate a generated setup code, or replace a configured code
and recreate the containers. Revoke exposed invitations and issue fresh ones. Reset links can remain
usable for an hour. Follow your incident process for potentially exposed accounts. Remove historic
copies when permitted, including rotated files and collector exports. Restrict retained backups until
expiry and check restored log settings before reopening access.

For local development with synthetic data only, set both `NODE_ENV=development` and
`DEV_LOG_EMAILS=1` on the API to print undelivered plain-text mail, including links. This requires
SMTP to be unset. Leave it off in shared environments. Production ignores the switch.

### AI agents (MCP)

The stack also runs a **Model Context Protocol server** (`mcp` service) so AI agents such as Claude Code can read and write tasks, projects, documents and comments. Caddy serves it at `APP_URL/mcp`, so there is nothing to configure and it uses the same HTTPS certificate. Agents authenticate with a personal API token (`knw_…`) that a member creates for themselves, which can be read-only; the MCP server forwards it to the API, stores nothing, and the API never lets tokens use admin or calendar endpoints. See [mcp.md](mcp.md) for creating a token, client setup and the security notes.

- `MCP_ALLOWED_HOSTS` (optional): hostnames accepted in the `Host`/`Origin` headers, comma-separated, no ports. The default is localhost plus the hostnames of `APP_URL` and `TRUSTED_ORIGINS`, which is right unless you reach the server under another name.
- `MCP_MAX_BATCH` (optional, default 10, 1 to 100): the most JSON-RPC calls accepted in one HTTP request.
- `MCP_MAX_BODY_BYTES` (optional, default 1000000, 1024 to 100000000): the largest request body in bytes.
- `MCP_RATE_LIMIT_PER_MINUTE` (optional, default 120, `0` = off): tool calls allowed per API token per minute, counted per MCP process.
- `API_TOKEN_READ_LIMIT_PER_MINUTE` (optional, default 600, `0` = off) and `API_TOKEN_WRITE_LIMIT_PER_MINUTE` (default 120): requests the **API** allows per API token per minute (reads and writes counted separately; sign-in sessions are not limited). Counted in memory per API process, so a restart resets them and several API replicas each allow the full amount.
- `KNOTWORKING_DEFAULT_WORKSPACE` (optional): workspace slug agents use when they don't name one.
- To turn it off, delete the `@mcp` block from `deploy/Caddyfile` and stop the service (`docker compose --env-file deploy/.env rm -sf mcp`, and remove the `mcp` service from `compose.yaml`, or it comes back on the next `up`).

## 4. HTTPS on a public server

Expose the web proxy over HTTPS and keep the API port (4000) private. In a standalone installation the API binds to `127.0.0.1` by default. Set `API_HOST` only when the web proxy needs to reach the API on a private network, and restrict inbound access to the proxy because it supplies the client IP used for rate limiting. The bundled Compose stack binds the API inside its private network without publishing the port.

Point a domain at the server and tell Caddy about it. It obtains and renews Let's Encrypt certificates automatically. By default Caddy only publishes the plain-HTTP port, so a machine where port 443 is already in use works fine on a LAN. HTTPS adds a second compose file, `compose.https.yaml`, that publishes port 443.

```bash
# deploy/.env
DOMAIN=knotworking.example.com
APP_URL=https://knotworking.example.com
HTTP_PORT=80
COMPOSE_FILE=compose.yaml:compose.https.yaml
```

```bash
docker compose --env-file deploy/.env up -d
```

`COMPOSE_FILE` makes every later command (`up`, `logs`, `exec`, updates) use both files. If you'd rather not set it, pass the files explicitly each time instead: `docker compose --env-file deploy/.env -f compose.yaml -f compose.https.yaml up -d`. Do not run `up` with only `compose.yaml` on an HTTPS install, or Caddy is recreated without port 443.

Open ports 80 and 443 in the firewall (port 80 is needed for certificate issuance and redirects). HTTPS (with a real domain) is required for calendar sync; see [calendar.md](calendar.md).

On a LAN, plain HTTP is fine, and nothing needs to be changed: leave `DOMAIN` and `COMPOSE_FILE` unset.

### Reverse proxies and client IPs

Caddy adds the `X-Forwarded-For` header the sign-in rate limit relies on. `TRUSTED_PROXIES` (set to `1` on the `web` service in `compose.yaml`) says how many proxies in front of the web app are trusted to append to it. The web app takes the client address from that many entries from the right and ignores anything the browser claims.

- If you run another reverse proxy or load balancer in front of Caddy, make sure it overwrites (not appends to) `X-Forwarded-For`, or raise `TRUSTED_PROXIES` on the `web` service to match the number of proxies.
- If it is `0` (or the address can't be determined), the API can't tell clients apart and puts everyone in one shared rate-limit bucket. That is the safe direction for abuse, but a few failed sign-ins by anyone then lock out everyone for a short time. If people report being "randomly locked out", check this first.
- Rate limits cover sign-in endpoints only (`/api/auth/*`) and are kept in memory, so they reset when the API restarts. They are a brake on password guessing, not a complete defence: use strong passwords and keep access to the server limited.

### Security headers and streaming

The bundled `deploy/Caddyfile` sends `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and `Referrer-Policy: strict-origin-when-cross-origin`, removes the `Server` header, and adds `Strict-Transport-Security` only on HTTPS connections (never on a plain-HTTP LAN address, where browsers would ignore it). The web app does not send `X-Powered-By`.

There is deliberately no `Content-Security-Policy`: Next.js relies on inline scripts and styles, so a policy that doesn't break the app has to be generated per request by the app itself. Add one in your own front proxy only after testing it against every page, including the document editor.

Requests to `/api/v1/workspaces/*/events` (server-sent events) are proxied with response buffering and compression turned off, so streamed updates arrive immediately. If you put another proxy in front of Caddy, disable buffering and compression for that path there too (for nginx: `proxy_buffering off;`).

## 5. Updates

```bash
git pull
docker compose --env-file deploy/.env up -d --build
```

Database migrations run automatically when the API container starts.

> **Issues became tasks.** The update that renamed issues to tasks also removed task codes like `ENG-42`. Your data is kept: the migration renames the tables in place. Links that used the old codes (`/acme/issue/ENG-42`) no longer work, so copy fresh links from the task page.

> **Unused assistant chats now expire.** The update that adds migration `0180_assistant_retention` gives every workspace, existing ones included, a 30-day limit. Chats nobody has used for longer are hidden at once and deleted for good about a minute after the API starts. To keep them, do this before updating: back up the database, apply the migrations from a checkout of the new version (`pnpm db:migrate` with `DATABASE_URL` or `MIGRATE_DATABASE_URL` pointing at the database), run `update workspaces set assistant_retention_days = null;` (or the number of days you want), then update as above. Owners and admins can change it later in Workspace settings.

### Sync history cutover

Optional, and not needed to update. The workspace sync log (`sync_changes`) keeps a copy of every document body, task description, comment and attachment filename written so far, even after the record is deleted, because older clients read them from `GET /sync`. The current web and desktop apps don't: they ask for `/sync?format=summary` and read bodies through the authorised detail endpoints. The cutover stops storing those copies and removes the ones already stored. See [the retention plan](plans/sync-retention.md).

Only cut over when no client still needs bodies from `/sync`: every browser and desktop app on this version or later (they pick it up on reload), and any script or integration using a personal API token switched to `format=summary` plus `GET /documents/:id`, `GET /tasks/:id`, `GET /tasks/:id/comments` and the attachment lists. After the cutover, the default (legacy) format returns the same rows without bodies.

1. Set `KNOTWORKING_SYNC_SUMMARY_CUTOVER=1` in `deploy/.env` and restart the API (`docker compose --env-file deploy/.env up -d`). New changes are stored without bodies from then on.
2. From a checkout of the same version with Node 22 and pnpm, point `DATABASE_URL` (or `MIGRATE_DATABASE_URL`) at the database and dry-run the backfill. It reports how many rows and bytes each field holds (never the content) and changes nothing:

   ```bash
   pnpm db:sync-summary-backfill
   ```

3. Apply it. It refuses without the cutover variable. It works in batches of 500 rows per transaction (`--batch-size`), and `--max-batches=N` stops early and prints a `--resume=<workspace>:<cursor>` position to continue from. Ids, order, actions and facility stamps are kept, so connected clients carry on from their cursor.

   ```bash
   KNOTWORKING_SYNC_SUMMARY_CUTOVER=1 pnpm db:sync-summary-backfill --apply
   ```

4. Run the dry run again: it should report `"rows": 0`.

Backups taken before the cutover still hold the bodies. After restoring one, repeat steps 2 to 4 before letting people back in, and expire old backups under your retention policy. Undoing the cutover (unsetting the variable) makes new changes carry bodies again; stripped history can't be restored.

### Sync history retention

Optional and off by default. Every change in a workspace is also appended to its sync log (`sync_changes`), which apps read to catch up after being offline. Without retention the log grows for ever. With `SYNC_RETENTION_DAYS=N` the API deletes changes older than N days once an hour, in small batches, and remembers per workspace the newest change it deleted (its floor). An app whose position is older than the floor gets `410 sync_cursor_expired` from `GET /sync` and reloads a fresh copy of the workspace: the web and desktop apps do this on their own and keep unsaved edits. Scripts using a personal API token that keep a sync cursor should handle the 410 by calling `GET /bootstrap` again.

Choose N from:

- **The longest time an app may stay offline** and still catch up without reloading (laptops over a holiday, a kiosk in a store room). Reloading is safe, but slower and the page refreshes. Leave a margin: 30 days or more is a reasonable start; 90 if people travel.
- **Measured volume.** Check how big the log is and how fast it grows before and after enabling it:

  ```bash
  docker compose --env-file deploy/.env exec -T db psql -U knotworking knotworking -c \
    "select count(*), pg_size_pretty(pg_total_relation_size('sync_changes')), min(created_at) from sync_changes"
  ```

See what a period would remove without changing anything, from a checkout of the same version with Node 22 and pnpm and `DATABASE_URL` (or `MIGRATE_DATABASE_URL`) pointing at the database. It prints counts and new floors, never content:

```bash
pnpm db:sync-prune --days=90            # dry run
pnpm db:sync-prune --days=90 --apply    # optional: prune now rather than waiting for the API
```

Then set `SYNC_RETENTION_DAYS=90` in `deploy/.env` and restart the API (`docker compose --env-file deploy/.env up -d`). The value must be a whole number of days (`90`, not `90d`); the API refuses to start otherwise. Each workspace keeps its newest change. Postgres reuses the freed space (autovacuum) rather than shrinking the table file. Pruning only removes sync history: records, document revisions, comments and attachments are unaffected, and running it on several API instances is safe. Unsetting it stops pruning; deleted history can't be brought back.

Backups taken before pruning still hold the older history (and, before the [cutover](#sync-history-cutover), its bodies) until they expire under your backup retention. Restoring one brings that history and the older floor back; the next hourly run prunes it again. As with any restore, apps that were connected before it should be reloaded.

## 6. Backups

Three things need backing up:

1. **The database** (all your data), from Postgres.
2. **The `uploads` volume** (images and file attachments). The database only holds their names and sizes; without the volume, restored documents show "image unavailable" and task files can't be downloaded. Skip this if you use `UPLOAD_STORAGE=s3` (then rely on the bucket's versioning or replication).
3. **`deploy/.env`**, which holds `BETTER_AUTH_SECRET`. It encrypts the Google and Microsoft tokens stored for calendar sync. If you restore a database dump without the same secret, everyone is signed out, every calendar connection must be reconnected and every kiosk PIN must be set again. The file also holds your SMTP, OAuth, S3 and database credentials.

With a hosted database (Neon, Supabase) the provider keeps its own backups and point-in-time history (check how long on your plan), but you still need `deploy/.env` and the uploads, and a dump of your own is cheap insurance.

Take the database dump and the uploads copy at about the same time, so they match. A file uploaded between the two is harmless either way: an attachment row without bytes shows as unavailable, and bytes without a row are never served.

### Take a dump

```bash
docker compose --env-file deploy/.env exec -T db pg_dump -U knotworking knotworking | gzip > knotworking-$(date +%F).sql.gz
```

Dumps contain everything, including password hashes, invitation tokens and calendar tokens (encrypted). Treat them like the secrets they are: store them with `chmod 600`, and encrypt them before they leave the machine, for example with [age](https://age-encryption.org):

```bash
... | gzip | age -r "$(cat /root/backup-key.pub)" > knotworking-$(date +%F).sql.gz.age
# restore later with: age -d -i backup-key.txt knotworking-DATE.sql.gz.age | gunzip | ...
```

(`gpg --symmetric --cipher-algo AES256` works too.) Keep the private key somewhere other than the server.

### Nightly backup with retention

Put this in `/usr/local/bin/knotworking-backup` (adjust the paths) and make it executable. It also copies `deploy/.env`, which `pg_dump` does not include:

```bash
#!/usr/bin/env bash
set -euo pipefail
cd /opt/knotworking                      # your checkout
dest=/var/backups/knotworking
mkdir -p "$dest" && chmod 700 "$dest"
stamp=$(date +%F)

docker compose --env-file deploy/.env exec -T db pg_dump -U knotworking knotworking \
  | gzip | age -r "$(cat /root/backup-key.pub)" > "$dest/db-$stamp.sql.gz.age"
age -r "$(cat /root/backup-key.pub)" -o "$dest/env-$stamp.age" deploy/.env
# Attachments: a tar of the uploads volume (skip with UPLOAD_STORAGE=s3).
docker compose --env-file deploy/.env exec -T api tar -C /app/data/uploads -czf - . \
  | age -r "$(cat /root/backup-key.pub)" > "$dest/uploads-$stamp.tar.gz.age"

# keep 14 days locally
find "$dest" -type f -mtime +14 -delete

# copy off the machine (a backup on the same disk is not a backup)
rclone copy "$dest" remote:knotworking-backups     # or: scp -r "$dest"/*-$stamp* user@backup-host:knotworking/
```

Then schedule it, e.g. every night at 03:15, and make cron mail or log failures:

```cron
15 3 * * * /usr/local/bin/knotworking-backup >> /var/log/knotworking-backup.log 2>&1
```

Delete old copies on the remote side too (for example with a bucket lifecycle rule, or `rclone delete --min-age 30d remote:knotworking-backups`).

### Test a restore

An untested backup is a guess. Every few months, restore the latest dump into a throwaway database and look at it:

```bash
age -d -i backup-key.txt db-DATE.sql.gz.age | gunzip > /tmp/restore.sql
docker run -d --name restore-test -e POSTGRES_PASSWORD=test -e POSTGRES_DB=knotworking postgres:17-alpine
sleep 10
docker exec restore-test psql -U postgres -c 'create role knotworking'
docker exec -i restore-test psql -U postgres -d knotworking -v ON_ERROR_STOP=1 < /tmp/restore.sql
docker exec restore-test psql -U postgres -d knotworking -c 'select count(*) from tasks;'
docker rm -f restore-test && shred -u /tmp/restore.sql
```

The `create role` line is needed because the dump assigns ownership to the `knotworking` role. The restore should finish without errors. Compare the count with the source database at backup time, including soft-deleted tasks. This checks the database dump only.

For a full recovery drill, isolate the restored stack from users, email and external integrations. Restore the original secrets and a separate copy of the uploads volume or bucket. Reapply erasures made since the backup, then verify sign-in, a known attachment download and denial of access to previously erased files. Check deletion jobs and object storage separately. Record the backup time, software version, checks and unresolved gaps before reopening access.

### Restore for real

Restore into a fresh install, before anyone signs in (if your dump is encrypted, decrypt it first, as in the restore test), using the **same `deploy/.env`** (in particular the same `BETTER_AUTH_SECRET`):

```bash
docker compose --env-file deploy/.env up -d db
gunzip -c knotworking-2026-11-08.sql.gz | docker compose --env-file deploy/.env exec -T db psql -U knotworking knotworking
docker compose --env-file deploy/.env up -d
```

If the API already ran against the new database, it created empty tables. Stop it and recreate the database first, then run the `gunzip … | psql` restore above (decrypt first if you encrypted the dump) and start everything:

```bash
docker compose --env-file deploy/.env stop api web
docker compose --env-file deploy/.env exec db psql -U knotworking -d postgres -c 'drop database knotworking' -c 'create database knotworking'
```

Then put the attachments back into the `uploads` volume (decrypt first if needed). The `api` container must exist (`up -d` creates it); run this before people start uploading:

```bash
age -d -i backup-key.txt uploads-DATE.tar.gz.age \
  | docker compose --env-file deploy/.env exec -T api tar -C /app/data/uploads -xzf -
```

An earlier Compose restore verified sign-in, task display and a local attachment download. External storage recovery and reapplying later erasures need separate verification on your installation.

## Health checks

The API has two health endpoints. Neither needs a credential, and neither is published through Caddy: they answer on the API's own port (`http://api:4000` on the Compose network, `http://127.0.0.1:4000` in development).

| Endpoint            | Checks                                                                                            | Answers                                  |
| ------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `GET /health`       | Liveness: the API process answers HTTP. Touches nothing else.                                     | `200 {"ok":true}`                        |
| `GET /health/ready` | Readiness: the database answers `SELECT 1` within 2 seconds. Probes that overlap share one query. | `200 {"ok":true}`, or `503 {"ok":false}` |

A failed readiness check gives the caller no detail. The API log has a `Readiness check failed` line with the reason (`timeout` or `error`) and, for a database error, its SQLSTATE.

The `api`, `web` and `mcp` containers have Docker health checks, and `web` and `mcp` wait for `api` to be healthy. The `api` check probes `/health/ready`, so a stopped or unreachable database (for example a suspended hosted one) shows `api` as `unhealthy` in `docker compose --env-file deploy/.env ps`, and `web` and `mcp` don't start until the database answers. Docker doesn't restart an unhealthy container; the API reconnects on its own once the database is back. The `web` check fetches the sign-in page and the `mcp` check its own `/health`; neither looks at the database. Point an external monitor or load balancer at `/health/ready` to see database outages, or at `/health` to restart only a hung process. If the app misbehaves, look at `docker compose --env-file deploy/.env logs api`.

## Troubleshooting

| Symptom                                       | Fix                                                                                                                                                                                                                                        |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Sign-in does nothing or says "invalid origin" | The browser address doesn't match `APP_URL`. Use the exact `APP_URL`, or add the other address to `TRUSTED_ORIGINS`.                                                                                                                       |
| Everyone was signed out                       | `BETTER_AUTH_SECRET` changed (or was lost in a restore). Calendar connections made with the old secret also need to be reconnected.                                                                                                        |
| Locked out as the only owner                  | Create a reset link from another owner or admin account. If there is none, run `docker compose exec db psql -U knotworking knotworking` and promote another member with `update workspace_members set role = 'owner' where user_id = '…';` |
| Invites aren't emailed                        | `MAIL_FROM` is not a sender address your SMTP provider accepts (see [Email](#email)), or the `smtp://`/`smtps://` scheme doesn't match the port. Check the mail provider’s delivery status and share the link privately from the dialog.   |
| `port is already allocated` on 443 or 80      | Something else uses the port. On a LAN, leave `COMPOSE_FILE` and `DOMAIN` unset (443 is then not published) and change `HTTP_PORT`. For HTTPS, free ports 80 and 443 or put your own proxy in front.                                       |
| `POSTGRES_PASSWORD` is missing a value        | Set it in `deploy/.env` (`openssl rand -hex 24`). There is intentionally no default.                                                                                                                                                       |
| Lost the setup code                           | Follow [first-run setup](#1-install) to rotate the generated code or replace your configured `SETUP_TOKEN`                                                                                                                                 |
| Logs                                          | `docker compose --env-file deploy/.env logs -f api web caddy`                                                                                                                                                                              |

Inbound email-to-task is configured independently of outgoing SMTP. See [Intake and triage](intake.md#inbound-email-relay).
