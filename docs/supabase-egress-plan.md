# Supabase egress plan

Use this baseline to measure the [PostgreSQL cutover to Railway](railway-postgres-cutover.md).

## 1. Reduce database transfers

Before the December 5, 2026 cutover, production Django connected to Supabase PostgreSQL. It now uses private Railway PostgreSQL. Cloudflare R2 continues to serve media. Include the one-time cutover dump when reading Supabase's usage chart for the migration week.

The first rollout trims established read paths while keeping the API response shapes and access checks:

- Module summaries select the metadata they serialize. Downloadable topic cards fetch PDF metadata and labels without loading the topic body. The module state request skips content prefetches and loads only the activity fields used to calculate state.
- Quiz workspace and attempt state calculations skip snapshot and draft JSON when reading attempt history. The individual attempt response still loads the data needed to resume work.
- Background job lists and polling requests skip internal payloads and owner rows. PDF status reads use only PDF metadata, access fields, and job status.

## 2. Compare production usage

In Supabase **Organization → Usage**, select AralForge and record the daily egress breakdown for a representative school week. Use the Shared Pooler series if Django connects through Supavisor. Record request counts for module summaries, module and quiz state, job status, and PDF status from the application logs. Record full backup runs separately.

After cutover, compare the same Supabase series over the next comparable school week. Check for residual production database traffic and compare it against API request volume and backup activity. Use Railway usage to track database resource and backup costs. The dashboard aggregates by service, so the production series alone cannot attribute savings to one route.

Check that a teacher can open the module catalog and poll a PDF job, and that a student can open a module, resume a draft, and view attempt history. If there is a regression, revert the egress commit and redeploy the previous application build. The change requires no database migration.

## 3. Use the breakdown to decide what comes next

- If Shared Pooler or Database still dominates, rank frequent queries by how much data they return and prioritize large, repeated reads. Check how often full backups run before changing their schedule, and preserve the recovery requirements.
- If Supabase Storage dominates, identify the most requested objects and their sizes. Use smaller image variants and browser caching for suitable assets. Confirm whether traffic is coming from a legacy bucket before considering a migration. Keep student files and signed downloads private.
- Review the next billing cycle against the baseline and keep the changes that measurably reduce bytes without affecting classroom workflows.

[Supabase usage and egress guide](https://supabase.com/docs/guides/platform/manage-your-usage/egress) · [Storage optimization guide](https://supabase.com/docs/guides/storage/production/scaling)
