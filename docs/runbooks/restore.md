# Backup and Restore Runbook

## 1. What is backed up

- **Database (Supabase Pro Postgres, Singapore):** Daily physical backups plus Point-in-Time Recovery (PITR) for `auth.*` and `public.*` tables (`app.schema_migrations` tracks applied SQL migrations).
- **Object Storage buckets:**
  - `recordings`: `<tenant_id>/<call_id>.wav` (retained per `tenant_limits.recording_retention_days`)
  - `knowledge`: uploaded source documents (`knowledge_documents`)
  - `lead-uploads`: source register photos and CSVs (`lead_batches`, retained 30 days)
  - `tts-cache`: regenerable cached TTS audio (`prewarm`) — non-critical if lost, rebuilt by `agent.prewarm`

## 2. Restore Drill to a New Project (SOP)

> **Human verification gate (P7-07 / P0-14):** Before first paid production traffic, perform this restore drill once to a **new** Supabase project and record the elapsed time below.

### Step 1: Capture baseline (or pick PITR timestamp)

If production is reachable, capture a read-only verification snapshot or prepare the production `DATABASE_DIRECT_URL`:

```bash
node --env-file=.env scripts/verify-restore.ts "$PROD_DB_URL" --out /tmp/prod-snapshot.json
```

### Step 2: Restore Postgres to a new Supabase project

1. In Supabase Dashboard → **Database → Backups → Restore to a New Project** (region: Singapore).
2. Select the target PITR timestamp (or latest daily snapshot).
3. Record start time (`T_start`). Wait for the new project to become healthy (`T_db_ready`).
4. Note the new project's direct Postgres connection string (`RESTORED_DB_URL`), `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY`.

### Step 3: Verify database integrity

Run the restore verification script against the restored database:

```bash
node scripts/verify-restore.ts "$RESTORED_DB_URL" "$PROD_DB_URL"
# Or against a captured baseline snapshot:
node scripts/verify-restore.ts "$RESTORED_DB_URL" --snapshot /tmp/prod-snapshot.json
```

Confirm `"ok": true` and `diffs: []` across:
- `app.schema_migrations` (names and SHA-256 hashes)
- Row counts on every `public.*` table
- `credit_ledger`, `subscriptions`, `revenue_ledger`, and `provider_cost_events` sums
- `subscriptions` vs `credit_ledger` per-tenant balance integrity
- Newest row IDs and timestamps on live tables (`calls`, `call_turns`, `credit_ledger`, `revenue_ledger`, `provider_cost_events`, `audit_log`, `leads`, `campaigns`, `tasks`, `chats`, `chat_messages`, `appointments`, `agent_versions`)

### Step 4: Verify encryption keys, RLS, and Storage

1. Confirm `ENCRYPTION_KEY` in Render matches the key used to encrypt `public.secrets` (and test decrypting a `telephony_accounts` credential in a staging worker).
2. Sync non-cache storage objects (`recordings`, `knowledge`, `lead-uploads`) from the backup bucket / mirror if restoring to a separate project; run `agent.prewarm` for active agents if `tts-cache` is empty.
3. Run `psql "$RESTORED_DB_URL" -c "select tablename from pg_tables where schemaname='public' and not rowsecurity;"` and confirm zero rows.

### Step 5: Cutover (only in a real disaster)

1. Scale `worker` and `voice` to drain (`SIGTERM` — `voice` drains up to 270 s).
2. Update `DATABASE_URL`, `DATABASE_DIRECT_URL`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` in Render (`web`, `voice`, `worker`).
3. Verify `/healthz` and `/readyz`, place one test call, and delete the temporary `/tmp/prod-snapshot.json`.

## 3. Restore Drill Log

| Date | Operator | Target Project | PITR / Snapshot | Elapsed Time | `verify-restore.ts` Result | Notes |
|---|---|---|---|---|---|---|
| _pending P0-14 / H4_ | — | — | — | — | — | Complete first timed restore to a new Supabase project once H4 project exists |
