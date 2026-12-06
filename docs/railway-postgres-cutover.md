# AralForge PostgreSQL cutover

Move staging first, then production. Schedule production after school hours in Asia/Manila. Reserve 60 minutes, decide by minute 40, and keep the last 20 minutes for rollback. Before scheduling, name the operator and school contact, publish the service window, and record staging and production-size rehearsal timings.

## Preflight

- Confirm the Railway project, environment, API, worker, scheduler, region, deployed commit, current database references, and all application writers. Include Supabase jobs and external integrations. Save the source `DATABASE_URL` and `PGPASSWORD` references and deployment IDs in the private change record. Record connection usage, latency, and Supabase egress by category for a comparable school week, including full-backup activity.
- Run `python manage.py verify_media_storage --write-probe` from the API and worker. Confirm the redacted R2 endpoint, bucket, and credential fingerprint agree. Reuse the current Redis, signing key, cookie settings, R2 bucket, and Cloudflare routes.
- Create a separate volume-backed Railway PostgreSQL service in each environment, in the API's region, with public TCP access disabled. Pin PostgreSQL 17, or the newer Supabase source major if required. Match the target major in CI, the migration tools, and both backup images. Check connection and volume headroom. Use the encrypted logical backup service below on Hobby.
- Locate the existing staging services or create a blank rehearsal environment with its own Redis, secrets, and object storage. If there is no staging Supabase project, create a synthetic source with the same PostgreSQL major and extension layout. Apply Django migrations and run `ALLOW_PERFORMANCE_SEED=true python manage.py seed_performance --confirm` in that isolated environment with counts sized to the application data. Keep any production-data rehearsal isolated with production access controls.
- Deploy the migration-capable build to staging first. Use a short-lived private Railway runner from that image with `sleep infinity` as its start command. Connect with Railway SSH. The image includes `psql`, `pg_dump`, `pg_restore`, and `/app/scripts/postgres_migration.py`. Use an approved encrypted scratch location with space for the archive and reports.
- Identify each writer's queues and scheduler. If Beat is embedded using `worker -B`, rehearse separating Beat from the worker before the freeze so work can finish without new periodic dispatches. Record the worker and scheduler start commands and instance counts.

## Rehearse and run the transfer

On the runner, set `ARALFORGE_CUTOVER_DIR` to the protected scratch path. Set `PGSERVICEFILE` and `PGPASSFILE` to absolute paths, use mode `0600`, and keep passwords in the password file. Define the following libpq services with explicit host, port, database, user, and TLS parameters.

| Alias | Endpoint |
| --- | --- |
| `source` | Supabase direct port 5432 or the IPv4 **Session pooler** on port 5432. Require TLS and use hostname verification when a trusted CA is configured. |
| `target` | The intended empty Railway database on its private hostname. Use `sslmode=require` with Railway's SSL-enabled PostgreSQL image and private networking. |

Use source credentials with read access to the selected application objects and sequences. Restore as the Railway database role referenced by Django, or arrange the ownership and grants before verification.

```bash
set -eu
umask 077
cd "$ARALFORGE_CUTOVER_DIR"
checker=/app/scripts/postgres_migration.py
pg_dump --version
pg_restore --version
python "$checker" inventory --service source > source-inventory.json
python "$checker" inventory --service target > target-inventory.json
```

Confirm TLS, version compatibility, encoding, collation, and large-object count. Check the application schema allowlist, expected to be `public`, and inspect database-side code, including custom triggers, routines, views, RLS policies, foreign tables, scheduler jobs, and cross-schema dependencies. Resolve required dependencies and any application large objects before using these commands. Create required extensions in the matching Railway schema, including `pg_trgm` when it lives outside the allowlist. Reproduce the application search path using the required schemas. Use matching schema selections for the dump and the validator's repeated `--schema` options.

Use a disposable destination for each rehearsal. Rehearse staging end to end and time a production-size run using an approved backup or rehearsal export. During cutover, use the frozen source and the intended Railway destination.

```bash
python "$checker" snapshot --service source > source-snapshot.json
pg_dump --dbname=service=source --no-password --format=custom \
  --schema=public --no-acl --no-publications --no-subscriptions \
  --file=cutover.dump
sha256sum cutover.dump > cutover.dump.sha256
pg_restore --list cutover.dump > cutover.toc
pg_restore --schema-only --no-owner --no-acl --file=ddl-review.sql cutover.dump
```

Review the archive list and DDL before restoring. Confirm that the libpq services point at different endpoints and `target` has only the default `public` schema and the reviewed extension objects. The restore list comments out the archive's `CREATE SCHEMA public` entry so restored tables use Railway's existing schema. Review this list as well. Keep the encrypted archive and SHA-256 in the approved recovery location.

```bash
sha256sum -c cutover.dump.sha256
sed -E '/^[0-9]+; [0-9]+ [0-9]+ SCHEMA - public[[:space:]]/s/^/;/' cutover.toc > restore.toc
pg_restore --dbname=service=target --no-password --single-transaction \
  --no-owner --no-acl --no-tablespaces --exit-on-error --use-list=restore.toc cutover.dump
python "$checker" snapshot --service target > target-snapshot.json
python "$checker" compare source-snapshot.json target-snapshot.json
psql -X --dbname=service=target --no-password -v ON_ERROR_STOP=1 -c 'ANALYZE'
```

The comparison checks exact table counts, sequence values, constraints, indexes, and aggregate digests of critical tables, including Django migration records. A nonzero exit, invalid index, unexplained collation difference, or failed restore stops the rehearsal or cutover. Record elapsed time from freeze through verification and rehearse rollback. Schedule production only when the forward path fits within 40 minutes and rollback fits within 20.

## Freeze and switch production

1. Promote the staging-validated build with the current Supabase reference and maintenance mode off before the window. Run `python manage.py migrate --check` against the live source and complete any pending application migrations through the normal release process before the cutover. Freeze automatic deployments and schema changes for the window. Confirm backups, access to both endpoints, a clean destination, and the saved source references.
2. Start the timer and enable `DATABASE_MAINTENANCE_MODE=True` on the API. Wait until the maintenance deployment is active and old replicas are gone. Verify that application requests through Cloudflare and directly to Railway return an uncached `503` with `Retry-After`. Check that `GET /api/health/` returns `200` on both routes. Railway's deployment probe may need `healthcheck.railway.app` in `ALLOWED_HOSTS`.
3. Pause the scheduler and other writers. Check `celery -A config inspect active`, `reserved`, and `scheduled`, review the Redis queues and unacknowledged deliveries, and check for `PENDING` or `RUNNING` rows in `jobs_backgroundjob`. Wait for work to finish or resolve abandoned jobs through their normal recovery path. Stop worker deployments after draining and verify known writers are paused or behind maintenance. Preserve the broker and its queues.
4. Run the final source snapshot, dump, checksum, review, restore, and comparison. Retain the encrypted archive. An unexplained difference, restore error, or exhausted time budget triggers rollback.
5. With the API gated and consumers stopped, set each app process to the same environment's private reference, for example `DATABASE_URL=${{Postgres.DATABASE_URL}}?sslmode=require` when the referenced URL has no query options. Remove the source `PGPASSWORD` when the target URL carries its own credential. Verify the host, database name, and server identity from the API and a one-off private process with the worker's image and references. Check API health directly and through Cloudflare. Run the checks from both service contexts, and keep any automatic schema step in check-only mode until the imported migration history passes.

   ```bash
   python manage.py check --deploy --fail-level WARNING
   python manage.py migrate --check
   python manage.py shell -c 'from django.db import connection; print(connection.settings_dict["HOST"], connection.settings_dict["NAME"]); cursor = connection.cursor(); cursor.execute("SELECT current_database(), inet_server_addr(), current_setting(%s)", ["server_version"]); print(cursor.fetchone())'
   ```

6. Run the Hobby backup service once against the restored target. Verify that the encrypted artifact is available and the scheduled backup is configured before the go decision. Decide by minute 40. When all checks pass, record the go decision, start the worker and scheduler on Railway, and disable API maintenance. From the first live write, Railway is authoritative. Verify deployment health and queues. Restore the normal deployment and migration settings using the verified Railway references.

## Scheduled recovery on Hobby

- Build the one-shot service from `scripts/railway-backup` and connect it to PostgreSQL through the private Railway hostname. Give the service `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, and `PGPASSWORD`, using private PostgreSQL references. The service requires TLS for the dump. Choose the same region as the database and wire up a dedicated private S3-compatible bucket. The checked-in schedule runs at 1:30 a.m. Asia/Manila each day (`30 17 * * *` UTC). [Railway cron jobs](https://docs.railway.com/cron-jobs)
- Set `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET`, `BACKUP_S3_REGION`, `BACKUP_S3_ACCESS_KEY_ID`, and `BACKUP_S3_SECRET_ACCESS_KEY` with the dedicated bucket credentials and the HTTPS virtual-hosted endpoint. The backup job writes an age-encrypted custom-format dump and verifies the object size after upload. The job prunes managed archives older than 14 days after a verified upload and preserves the newest two. Review retention with the school before enabling the production schedule. Export a protected recovery copy outside the Railway project to cover project-level deletion. [Railway storage buckets](https://docs.railway.com/storage-buckets)
- Generate the production age identity in an environment controlled by the recovery operators. Set only the public recipient (`BACKUP_AGE_RECIPIENT`) in the service. Store the private identity in the approved external secret vault and test that the recovery operator can retrieve it. Give the synthetic rehearsal its own disposable identity.
- Enable deployment failure notifications for the job and arrange a daily check that the newest archive is less than 24 hours old. After an incident, recover to the timestamp of the newest usable dump. A daily schedule can lose up to roughly a day of database changes, with a longer gap if a run fails. AralForge's dashboard-generated backup bundles expire after 24 hours and have their own workflow.
- Download the selected `.dump.age` object from private storage, decrypt it on approved encrypted scratch space with `age --decrypt --identity <identity-file> --output cutover.dump <object-file>`, then generate the reviewed restore list and load an isolated PostgreSQL destination as above. Validate Django migrations, accounts, enrollments, attendance, grades, and activity attempts before using it for recovery.

## Rollback and recovery

- **Before the first live Railway write.** Keep maintenance on and consumers stopped. Restore both saved Supabase connection variables across all database consumers. Verify each service context and API health against Supabase, then restart workers and the scheduler and reopen the API. Keep the failed target isolated for diagnosis. Railway deployment rollback can restore old environment variables, so verify database references explicitly on future app rollbacks.
- **After the first live Railway write.** Freeze writers and capture the current recovery state. Fix forward or restore Railway into an isolated service and validate and reconcile writes since the recovery point before directing traffic to it. A switch back to Supabase requires a separately rehearsed reconciliation of Railway writes.

## Acceptance and retirement

- Verify login and refresh of an existing session, roster import, attendance and automatic absence processing, grade entry and publication, and resuming and submitting a Main Activity attempt. Verify role boundaries, signed media access, and teacher PDF generation and download. Run `python manage.py verify_media_storage --write-probe` from the API and worker. Create and download an admin full backup and restore a Railway backup into an isolated service.
- Monitor API errors and latency, database connections and storage, Celery queues, and backup health. Compare Supabase egress with the baseline over a comparable school week and account for the one-time export and Railway backup traffic. Keep Supabase secured through observation and successful recovery verification, subject to school retention and legal holds.
- Remove temporary runners and credentials and handle scratch data according to retention policy. Update the deployment runbook, `frontend/src/legal/LegalPages.tsx`, and school provider records once live providers and regions are verified. Retire Supabase after acceptance and recovery signoff.

## Rehearsal record

- On December 5, 2026, the isolated `migration-rehearsal` environment passed the PostgreSQL 17 restore and snapshot comparison using synthetic data over Railway private networking with TLS. The roughly 24 MB synthetic transfer and comparison took four seconds. Django health, maintenance, logical backup, logical recovery, and switching the connection back to the synthetic source also passed. The rehearsal database deployment was stopped and its volume retained. [Railway rehearsal logs](https://railway.com/project/8d77c7d9-94e0-4bb3-9ac9-2098c15bb1f0/service/a0937b1b-99be-4df0-aa8c-b091f0677be5?id=7d70f37a-f6e3-42f1-9224-f497961fe2c7)
- Before cutover, the production API and worker shared the Supabase session-pooler and Redis references and used Cloudflare R2. After the Supabase password rotation, both Railway deployments succeeded and both API health routes returned HTTP 200. The read-only source inventory confirmed PostgreSQL 17.6, about 51 MB overall and 36.1 MB across 64 `public` relations, `en_US.UTF-8` collation and character type, and `pg_trgm` 1.6 in `public`. The source applied all 119 migrations in the checkout.
- The current Railway workspace rejected native backup schedules and point-in-time recovery as Pro-only. The selected production recovery path uses the Hobby backup service and an owner-controlled age identity.
- The Hobby rehearsal encrypted a synthetic dump before uploading it to a private bucket, downloaded and decrypted it, and restored it into a separate database. Counts and content digests matched for 350 accounts, 1,400 enrollments, 9,800 attendance records, 28,000 grade scores, and 1,400 activity attempts. The rehearsal used a disposable key and the database volume was retained with compute stopped. [Encrypted backup rehearsal logs](https://railway.com/project/8d77c7d9-94e0-4bb3-9ac9-2098c15bb1f0/service/a0937b1b-99be-4df0-aa8c-b091f0677be5?id=51f6db0e-2266-41ad-a4b1-c913305f1edd)
- The larger synthetic rehearsal matched the source's `public` extension namespace and used 41.8 MB of application relations compared with 36.1 MB in production. Dump, restore, and comparison inside Railway took six seconds. The verified encrypted backup upload took four seconds. The maintenance gate, rollback connection, and logical recovery passed. Allow for the live Supabase export over the network and Railway service redeploys in the actual window. [Production-sized rehearsal logs](https://railway.com/project/8d77c7d9-94e0-4bb3-9ac9-2098c15bb1f0/service/a0937b1b-99be-4df0-aa8c-b091f0677be5?id=db45633e-5bc1-4cf0-8b17-3c64c92d819c)

## Production cutover record

- On December 5, 2026, the maintenance window began at 5:28 p.m. Manila time. The write gate returned an uncached HTTP 503 through Cloudflare and directly through Railway. The Celery queue, unacknowledged deliveries, and unfinished jobs were empty before the worker stopped.
- Supabase PostgreSQL 17.6 was restored into private Railway PostgreSQL 17 in Amsterdam. The snapshot comparison passed for every application table count, sequence, constraint, index, and critical-table digest. The final transfer, verification, and baseline backup took 93 seconds.
- Both the API and Celery worker verified the private database over TLS and the 119 applied migrations. The API health and CSRF endpoints returned HTTP 200 on both routes by 5:41 p.m. Manila time. Both services passed a write, read, and delete probe with the same Cloudflare R2 settings. The database had no public TCP proxy.
- The production backup service ran successfully on demand and is scheduled for 1:30 a.m. Manila time daily. The owner-held recovery key decrypted both the final Supabase archive and the first manually verified Railway backup. The decrypted source checksum matched. A verified encrypted Railway backup copy is also in the owner's local recovery folder. [Railway backup service](https://railway.com/project/8d77c7d9-94e0-4bb3-9ac9-2098c15bb1f0/service/91eaed6c-6678-4931-9ac4-995dd756a11a?id=cce8d68e-bcec-428c-8bac-edc394951212)
- The temporary runner was removed after verification. Supabase remains available for the observation period. Complete the school workflow checks and compare a representative school week of Supabase egress before retirement.

[Railway migration guide](https://railway.com/guides/migrate-database-minimal-downtime) · [Railway backup and recovery](https://railway.com/guides/postgres-backups-restores) · [Supabase connection options](https://supabase.com/docs/guides/database/connecting-to-postgres)
