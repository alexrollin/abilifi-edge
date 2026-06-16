# abilifi-edge — one-click edge worker

Deploy the abilifi edge worker to **your own Cloudflare** — no CLI, no `wrangler login`, no tokens.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/alexrollin/abilifi-edge)

Click → authorize your Cloudflare → it forks this repo, provisions a D1 database, and deploys. The worker is **yours**, on your account.

## After it deploys
1. Open the worker → **Settings → Variables** → add `GATEWAY_KEY` = your abilifi dev key (so frag runs bill + attribute royalties to you).
2. Hit `https://<your-worker>.workers.dev/rpc/health` → `{"core":true,...}`.
3. Configure + run frags from any surface — CLI (`abilifi frag config`), the chat setup agent, or labTUI. All hit this worker's org-scoped store.

The schema (runs + frag_config + frag_changelog) self-creates on first request — nothing to migrate.

## What it does
`verify-cft → enforce contract → sentinel reserve → run via gateway (+17%) → settle → activity`. Per-frag model + cost ceiling, org-scoped config + changelog. Source mirrors `abilifi-apps/abilifi-rpc`.
