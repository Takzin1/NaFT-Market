# NaFT EDGE FRONTIER (staging only)

R2 stores content-addressed blobs; D1 stores immutable Git snapshot/path indexes; Workers serves authenticated research valuation and verified data reads. No production chain or official certification. Existing Git files are retained. BigInt amounts remain strings; D1 only stores bounded byte counts as INTEGER.

## Local verification (no cloud account needed)
From repository root, Node 22 and Python 3:
```sh
node --test edge/test/worker.test.mjs valuation/test/engine.test.mjs
python edge/scripts/migrate.py
python edge/scripts/migrate.py --apply-local
cd edge
# Create .dev.vars locally with API_TOKEN (at least 32 random characters).
npx --yes wrangler@4.50.0 dev --local
```
Use the Git HEAD SHA as snapshot. Send Authorization: Bearer <token> for GET /v1/datasets?snapshot=SHA and GET /v1/dataset?snapshot=SHA&path=valuation/data/scenarios.v1.json. POST /v1/valuation accepts the five exact valuation fields from valuation/data/scenarios.v1.json (input object). /health is public and does not claim storage readiness. Colab can fetch the authenticated dataset URL and independently check the x-naft-sha256 header. Never embed tokens in notebooks or Git.

## Remote staging checklist (manual, no automatic deployment)
1. Review costs, permissions and target Cloudflare account; create private R2 bucket naft-research-staging and D1 database naft-research-staging. No public bucket or r2.dev.
2. Copy wrangler.toml to ignored wrangler.remote.toml and replace the placeholder D1 UUID. Check account selection and binding names. Use a narrowly scoped deployment credential locally.
3. Run dry-run and review the five synthetic/research files; then from root:
```sh
python edge/scripts/migrate.py --apply-remote --config edge/wrangler.remote.toml --confirm-staging naft-research-staging
```
4. Configure the Worker API_TOKEN through Wrangler secret management, not Git. Deploy only after verifying a private staging hostname/Cloudflare Access policy and cost controls; workers_dev and preview URLs are disabled by default. No routes configured.
5. Test health, list/read with exact snapshot, compare R2 SHA-256 against Git and confirm D1 index and access controls. Rollback by restoring previous Worker version and pointing clients to previous snapshot; do not delete shared content-addressed objects.

## Limits
Only five explicitly allowed synthetic/own research JSON files are included. Nationwide soil, agricultural observation files, official formulas and market prices require per-source rights/privacy review and a separate large-file streaming migration. No arbitrary user-supplied paths, real farm records, bulk historical transfer, KV, Queues, public endpoint, live Colab/R2 integration, or cloud latency claim. Read-back verifies bytes before index insertion; D1 insert is idempotent but existing index conflicts are not repaired automatically. R2 uploads can leave unindexed objects after interruption; rerun safely, no deletion. This is not an atomic cross-store transaction. CI uses mocks and Wrangler local storage, not actual cloud resources.
