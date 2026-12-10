# AralForge Production Runbook

AralForge deploys as two isolated environments:

- `main` deploys staging: Cloudflare frontend, Railway API, Supabase PostgreSQL, and private Cloudflare R2 storage.
- `production` deploys production with separate services, secrets, private Railway PostgreSQL, and private Cloudflare R2 media storage. A separate private Railway bucket holds encrypted database backups.

Production is promoted by pushing the exact staging-validated commit to `production`; do not merge additional changes during promotion.

Use the [Supabase-to-Railway PostgreSQL cutover runbook](railway-postgres-cutover.md) for existing PostgreSQL deployments. The SQLite export and import steps below document the original bootstrap.

## Required configuration

Railway requires these values for each environment:

- `DEBUG=False`
- `SECRET_KEY` (unique per environment)
- `DATABASE_URL` (PostgreSQL only). Production uses the private `aralforge-postgres.railway.internal` hostname and requires TLS.
- `PGPASSWORD` when the URL omits the password. In production, reference the Railway PostgreSQL service's `POSTGRES_PASSWORD` from both the API and Celery worker.
- `DATABASE_MAINTENANCE_MODE=False` (enable temporarily on the API during a database cutover)
- `ALLOWED_HOSTS`
- `CORS_ALLOWED_ORIGINS` (only the exact frontend origins)
- `CORS_ALLOWED_ORIGIN_REGEXES` (leave empty unless a reviewed, narrowly scoped pattern is required)
- `CSRF_TRUSTED_ORIGINS` (the exact HTTPS origins)
- `AUTH_REFRESH_COOKIE_SECURE=True`
- `AUTH_REFRESH_COOKIE_SAMESITE=Lax` (frontend-origin API proxy; `None` remains supported for legacy cross-site deployments)
- `CSRF_COOKIE_SECURE=True`
- `CSRF_COOKIE_SAMESITE=Lax` (use the same topology as the refresh cookie)
- `AUTH_REFRESH_TOKEN_DAYS=90` (rolling inactivity window for all signed-in roles; keep at or below the browser-supported 400-day maximum)
- `API_SLOW_REQUEST_MS=750`
- `API_DB_TIMING_ENABLED=False` (enable temporarily during latency investigations)
- `REDIS_URL` (the shared Railway Redis URL used by the API and Celery worker)
- `CELERY_TASK_TIME_LIMIT=1800`
- `OBJECT_STORAGE_S3_ENDPOINT` (`https://<ACCOUNT_ID>.r2.cloudflarestorage.com`, without a bucket path)
- `OBJECT_STORAGE_S3_REGION=auto`
- `OBJECT_STORAGE_S3_ACCESS_KEY_ID`
- `OBJECT_STORAGE_S3_SECRET_ACCESS_KEY`
- `OBJECT_STORAGE_BUCKET`
- `OBJECT_STORAGE_SIGNED_URL_SECONDS=3600` (optional)

The complete legacy `SUPABASE_S3_ENDPOINT`, `SUPABASE_S3_REGION`,
`SUPABASE_S3_ACCESS_KEY_ID`, `SUPABASE_S3_SECRET_ACCESS_KEY`, and
`SUPABASE_STORAGE_BUCKET` set remains supported for existing deployments. Do
not mix canonical and legacy variables. R2 credentials must be scoped to the
intended bucket and include Object Read & Write permission.

Cloudflare requires `VITE_API_BASE_URL=/api` as a build variable and `API_UPSTREAM_ORIGIN` as a runtime variable on each existing frontend Worker. The upstream is that environment's exact Railway HTTPS origin, without `/api`. Keep separate frontend deployments and upstreams for staging and production; there is deliberately no default upstream.

Each Railway environment also requires a worker service built from the same commit and configured with the same database, application, storage, and Redis variables as the API. Its start command is:

```bash
celery -A config worker --loglevel=info --concurrency=1
```

Define the five object-storage values as Railway shared/reference variables and
reference that same set from both the API and worker. After deploying either
service, run this command in that service and compare its redacted target line:

```bash
python manage.py verify_media_storage --write-probe
```

The command uploads, reads, and removes a unique diagnostic object. The endpoint
host, bucket, region, and one-way access-key fingerprint are safe to compare;
credentials are never printed. Both services must report the same values and a
successful write/read/delete probe before PDF generation is accepted. Keep the
database-only `/api/health/` check independent from R2 so a transient storage
outage does not cause a service restart loop.

Provision Redis and start the worker before deploying frontend code that submits background roster imports. Without a reachable broker, the import job is recorded as failed and the UI will report that no students were imported.

A reachable Redis service does not mean a worker is running. If a roster import stays queued, check the worker deployment and confirm it uses the API's Redis and database configuration. Pending roster imports expire after `ROSTER_IMPORT_QUEUE_TIMEOUT_SECONDS` (default 300 seconds), checked when their status is requested, another import is submitted for the class, or the worker receives the task. Expired jobs release the class for a fresh preview/import and clear the uploaded rows; delayed deliveries cannot import them afterward. This queue timeout does not cancel a running import. Deploy the API and worker from the same commit before retrying abandoned jobs.

## Staging frontend and API connection

1. In the Railway staging API service, open **Settings > Networking > Public Networking**, select **Generate Domain**, and copy the generated HTTPS URL. Do not guess it or use `api-staging.aralforge.com` until that custom domain resolves and passes the health check.
2. If the generated URL is `https://<railway-host>`, configure Railway staging with:

   ```text
   ALLOWED_HOSTS=<railway-host>
   CORS_ALLOWED_ORIGINS=https://frontend.kevinezertanierla.workers.dev
   CSRF_TRUSTED_ORIGINS=https://frontend.kevinezertanierla.workers.dev
   ```

   Leave `CORS_ALLOWED_ORIGIN_REGEXES` unset or empty. Railway also supplies `RAILWAY_PUBLIC_DOMAIN`, which Django adds to `ALLOWED_HOSTS` automatically.
3. In the existing Cloudflare Worker, open **Settings > Builds**, record the current build/deploy commands, reconnect `StainedRabbit/AralForge` with branch `main` and root directory `frontend` if necessary. Keep the existing Worker name and domain routes. Use `npm run build` and `npm run deploy:cloudflare -- --name <existing-staging-worker-name>` so the checked-in Worker handler is deployed with the assets.
4. Add this Cloudflare build variable and the separate runtime variable before rebuilding:

   ```text
   # Build variable:
   VITE_API_BASE_URL=/api
   # Runtime Worker variable (Settings > Variables and Secrets):
   API_UPSTREAM_ORIGIN=https://<railway-host>
   ```

5. Configure Railway with Secure refresh/CSRF cookies and `SameSite=Lax`, then verify the frontend's `/api/health/`, HttpOnly refresh cookie, CSRF bootstrap, token rotation, logout revocation, bearer-authenticated requests, CSP/security headers, and the exact credentialed CORS response before treating staging as ready. API requests must reach Railway through the Worker and must not return the SPA HTML or be cached.

Production must remain separate and restricted to:

```text
CORS_ALLOWED_ORIGINS=https://aralforge.com,https://www.aralforge.com
CSRF_TRUSTED_ORIGINS=https://aralforge.com,https://www.aralforge.com
CORS_ALLOWED_ORIGIN_REGEXES=
```

Production Cloudflare must use `VITE_API_BASE_URL=/api` and the exact production Railway origin as its runtime `API_UPSTREAM_ORIGIN`; it must never reuse the staging upstream. Deploy through the existing production Worker name, with its existing `aralforge.com` and `www.aralforge.com` routes.

## Session proxy rollout

1. Deploy the backend changes first. While the old frontend still calls Railway directly, retain legacy `SameSite=None` on both cookies.
2. Review the authenticated Cloudflare account and copy the existing Worker's domain routes and any additional bindings into `wrangler.jsonc`. Set the correct per-environment Worker upstream and `/api` build variable, then deploy the Worker handler and rebuilt frontend assets together using the existing Worker name. `keep_vars` preserves dashboard-managed runtime variables, not routes; a missing upstream fails with an uncached `503`.
3. Set Railway `AUTH_REFRESH_COOKIE_SECURE=True`, `AUTH_REFRESH_COOKIE_SAMESITE=Lax`, `CSRF_COOKIE_SECURE=True`, and `CSRF_COOKIE_SAMESITE=Lax`, keeping the exact trusted frontend origins above. Redeploy Railway without changing signing keys or the 90-day rolling refresh lifetime.
4. Test a fresh incognito sign-in, reload, expired-access renewal, simultaneous reloads in two tabs, and sign-out during renewal. Confirm separate host-only `Set-Cookie` headers and `Cache-Control: no-store` for API responses. Requests must remain on the frontend origin.

Railway-domain refresh cookies cannot transfer to the frontend domain. Existing users may need one sign-in after the switch. Cookies on `aralforge.com` and `www.aralforge.com` are host-only, so persistence is per hostname; preserve an existing canonical-domain redirect if one is configured. Closing all incognito windows clears that private session by browser design.

For rollback, deploy the previous frontend and configure its legacy absolute Railway API build URL together with `SameSite=None` Secure cookies in Railway. Keep staging and production values separate throughout rollout and rollback.

Never place production values in `.env`, GitHub Actions, fixtures, screenshots, or support messages. S3-compatible storage access keys are server-only and the R2 media buckets must remain private.

## Original SQLite source-data export

Before migration, stop writes to the SQLite source and create an off-repository backup:

```powershell
powershell -File scripts/backup-sqlite.ps1 -BackupDir "D:\secure\aralforge-cutover"
```

Create the migration fixture outside the repository. Exclude sessions, admin logs, content types, and permissions:

```powershell
cd backend
python manage.py dumpdata `
  --natural-foreign `
  --natural-primary `
  --exclude contenttypes `
  --exclude auth.permission `
  --exclude sessions.session `
  --exclude admin.logentry `
  --indent 2 `
  --output "D:\secure\aralforge-cutover\data-export.json"
```

Encrypt the backup directory with the organization-approved encryption tool before transferring it. Record SHA-256 hashes and never commit the artifacts.

## Original staging bootstrap

1. Create the staging Supabase database and private Cloudflare R2 `aralforge-media-staging` bucket. Generate server-only S3-compatible keys.
2. Deploy the Railway staging API and provide every required environment value.
3. Run migrations and import the off-repository fixture:

   ```bash
   python manage.py migrate --noinput
   python manage.py loaddata /secure/data-export.json
   ```

4. Upload every media object using the same relative key, then verify database references and source objects:

   ```bash
   python manage.py sync_media_to_storage --source /secure/media --dry-run
   python manage.py sync_media_to_storage --source /secure/media
   python manage.py verify_media_storage --source /secure/media --write-probe
   ```

5. Back up the staging database, preflight every student number, then synchronize all active and inactive student credentials:

   ```bash
   python manage.py sync_student_credentials --dry-run
   python manage.py sync_student_credentials --confirm
   ```

   The confirmed command sets each student username and temporary password to the exact student number and requires the existing first-login password setup. It aborts without changes if it finds an invalid number, a case-insensitive duplicate, a non-student username conflict, or a profile linked to a non-student account. Admin and teacher credentials are not changed.

6. Confirm `learning_modules.0019_activity_reliability` is applied and create/delete a disposable record to prove PostgreSQL sequences advanced correctly.

## Gradebook rollout

1. Apply the gradebook schema migration through the regular backend release. Keep `GRADEBOOK_PUBLISHING_ENABLED=False` while verifying score entry, Classes, Quiz review, attendance, and CSV export.
2. Run `python manage.py audit_grade_calculations` to compare stored grades with the current calculation rules. Use `--schedule ID` to check one class. Review the reported differences before running any repair.
3. Set `GRADEBOOK_PUBLISHING_ENABLED=True` to make release controls available. Start the pilot in one class from **Grade publication and release history**. Confirm that pilot students see an awaiting-publication message and other classes still show live grades.
4. Check release readiness, compare the preview with stored grades, and publish a period. Verify the student view, a corrected revision, and withdrawal with a test account. Monitor failed saves, score conflicts, recalculation jobs, and release errors before expanding.
5. To pause publishing, set `GRADEBOOK_PUBLISHING_ENABLED=False`. Pilot classes continue to use released snapshots or show awaiting publication. A withdrawn release stays withdrawn.

## Staging acceptance

- `GET /api/health/` returns `200 {"status":"ok"}`.
- Admin logins remain unchanged. Students sign in with their student number as both username and temporary password, then must create a secure password.
- Students cannot see another student's grades, attendance, attempts, submissions, or uploaded files.
- Teacher-controlled module access, mock exams, activity grading, attendance, and gradebook workflows pass.
- Uploaded files remain available after a Railway redeploy; unsigned private bucket URLs fail.
- Topic PDFs render remote images and download correctly.
- The browser E2E suite passes against the release code.
- The authenticated benchmark completes with no errors, read p50 at or below
  500 ms, and read p95 at or below 750 ms:

  ```powershell
  python scripts/benchmark_api.py `
    --base-url https://staging-api.example.com/api/ `
    --username load-test-teacher `
    --requests 100 `
    --concurrency 10 `
    --p50-budget-ms 500 `
    --p95-budget-ms 750
  ```

  Set `ARALFORGE_BENCHMARK_PASSWORD` in the invoking process instead of placing
  the password in shell history.

## Slow API investigation

For repeated `Slow API request` warnings, keep `API_SLOW_REQUEST_MS=750` and
temporarily set `API_DB_TIMING_ENABLED=True` on the affected Railway API
service. Redeploy, then run a warmed, sequential check of the compact module
list:

```powershell
$env:ARALFORGE_BENCHMARK_PASSWORD = Read-Host 'Benchmark account password'
python scripts/benchmark_api.py `
  --base-url https://<railway-host>/api/ `
  --username load-test-teacher `
  --path 'modules/modules/?view=summary&limit=100' `
  --warmup 2 `
  --requests 20 `
  --concurrency 1 `
  --p50-budget-ms 500 `
  --p95-budget-ms 750 `
  --query-budget 8 `
  --require-db-timing
Remove-Item Env:ARALFORGE_BENCHMARK_PASSWORD
```

The slow-request log identifies `view=summary` versus `view=default` and reports
database duration, database share, non-database duration, and query count. Use
Railway metrics and HTTP logs at the same timestamps:

- Database share above 70%: verify database connection/region latency, then
  inspect slow queries and indexes.
- More than eight queries for the compact module list: treat it as an N+1
  regression.
- Low database share with high application duration: inspect serializer work
  and Railway CPU saturation.
- Low Railway upstream duration with high total duration: inspect edge/network
  routing.

For Supabase-backed deployments, keep the Railway API and Supabase project in
nearby regions and use the reviewed Supabase connection endpoint. For
Railway-backed deployments, use the database's `*.railway.internal` hostname
within the same Railway project and environment. After collecting the sample,
restore `API_DB_TIMING_ENABLED=False` and redeploy.

## Original production bootstrap and rollback

For the live Railway PostgreSQL deployment, use the [cutover and recovery runbook](railway-postgres-cutover.md). The following steps describe the original Supabase bootstrap.

1. Freeze source writes and repeat the encrypted database/media backups.
2. Import the final data into the separate production Supabase project and private Cloudflare R2 `aralforge-media-production` bucket.
3. Run media verification, back up Supabase, then run `sync_student_credentials --dry-run` followed by `sync_student_credentials --confirm` before exposing the frontend.
4. Push only the validated commit to `production`, then run the health, login, authorization, upload, PDF, grades, and attendance smoke tests.
5. Keep the previous application commit, database backup/PITR point, and independent media backup.
6. For an application rollback, redeploy the prior commit and leave forward-compatible schema in place. Restore database or media only for confirmed data corruption; never delete storage objects during an application-only rollback.

## Restore Main Activity attempt availability

To grant three fresh online attempts to each currently enrolled student for every published Main Activity quiz in the active semester, while preserving historical scores and submission statuses:

1. Deploy the validated application and database migration through staging, then promote that exact commit to production.
2. As an admin, open the teacher console's **Overview**, create a fresh full backup, and download it.
3. Under **Main Activity quiz attempts**, click **Preview attempt reset** and confirm the active semester and eligible-context counts.
4. Click **Grant three attempts** and confirm the operation. The server checks that the completed full-backup artifact still exists before applying the reset.
5. Confirm students see three attempts available and verify existing scores and submitted statuses remain unchanged.

The command-line path remains available: run `python manage.py grant_main_activity_attempts --dry-run`, take a production database backup, then run `python manage.py grant_main_activity_attempts --yes` once in the production API service environment.

Run the command only in the production service environment; production database credentials do not belong in a local `.env` file. Both the dashboard action and command skip contexts with a final paper submission and contexts already reset, so repeating either will not grant duplicate attempts. Do not use `reset_main_activity_attempts`, which deletes attempt records and their related answer history.

## Sensitive-history cleanup

The committed `backend/sqlite_export_for_postgres.json` contained account and school records. History was rewritten locally with `git-filter-repo`. Before the next shared push:

- Verify the backup bundle and SQLite backup stored outside Git.
- Force-push rewritten branches and tags as a coordinated maintenance event.
- Ask GitHub support/admins to purge cached sensitive objects if necessary.
- Require every collaborator and deployment checkout to re-clone; do not merge an old clone back into rewritten history.
- Rotate credentials even if the repository was private.
