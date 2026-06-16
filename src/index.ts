// abilifi-rpc — the edge worker that runs frags on a client's CF (BEB-1333, sidecar pattern).
// Core = frag execute/status/health. Sidecars (billing/activity/frags) toggle via env. Every run:
// verify-cft auth → enforce contract → sentinel reserve → run via gateway (17% billed) → settle → activity emit.
export interface Env {
  DB: D1Database;               // run records (D1, not KV — free-tier write limits)
  GATEWAY_KEY: string;          // bb_ key → gateway (model calls, 17%)
  IDENTITY?: string; SENTINEL?: string; ACTIVITY?: string;
  SIDE_BILLING?: string; SIDE_ACTIVITY?: string; SIDE_FRAGS?: string;  // "true"/"false"
}
async function putRun(env: Env, r: { runId: string; org: string; fragId: string; status: string; output?: any; ts: number }) {
  await env.DB.prepare('INSERT OR REPLACE INTO runs(run_id,org,frag,status,output,ts) VALUES(?,?,?,?,?,?)')
    .bind(r.runId, r.org, r.fragId, r.status, JSON.stringify(r.output ?? null), r.ts).run();
}
async function getRun(env: Env, runId: string) {
  const r: any = await env.DB.prepare('SELECT * FROM runs WHERE run_id=?').bind(runId).first();
  return r ? { runId: r.run_id, org: r.org, fragId: r.frag, status: r.status, output: JSON.parse(r.output || 'null'), ts: r.ts } : null;
}

// Self-initializing schema (non-destructive). Lets a fresh deploy from ANY surface (button/CLI/labTUI)
// work with no migration step. Runs once per isolate; CREATE IF NOT EXISTS = idempotent.
let schemaReady: Promise<void> | null = null;
function ensureSchema(env: Env): Promise<void> {
  if (!schemaReady) schemaReady = (async () => {
    await env.DB.exec('CREATE TABLE IF NOT EXISTS runs(run_id TEXT PRIMARY KEY,org TEXT,frag TEXT,status TEXT,output TEXT,ts INTEGER)');
    await env.DB.exec('CREATE TABLE IF NOT EXISTS frag_config(org TEXT NOT NULL,frag TEXT NOT NULL,model TEXT,cost_ceiling INTEGER,estimate_credits INTEGER,inputs TEXT,version INTEGER,ts INTEGER,PRIMARY KEY(org,frag))');
    await env.DB.exec('CREATE TABLE IF NOT EXISTS frag_changelog(id INTEGER PRIMARY KEY AUTOINCREMENT,frag TEXT NOT NULL,org TEXT,type TEXT NOT NULL,version INTEGER,changes TEXT,cost_credits REAL,pass INTEGER,model TEXT,run_id TEXT,ticket TEXT,actor TEXT,ts INTEGER NOT NULL)');
  })();
  return schemaReady;
}

// per-frag config (model + cost ceiling + inputs). The RPC's server-side source of truth.
const DEFAULT_MODEL = '@cf/moonshotai/kimi-k2.6';   // CF Kimi default (model policy)
const FRAG_FIELDS = ['model', 'cost_ceiling', 'estimate_credits', 'inputs'];
async function getFragConfig(env: Env, org: string, fragId: string) {
  const r: any = await env.DB.prepare('SELECT * FROM frag_config WHERE org=? AND frag=?').bind(org, fragId).first();
  return r ? { org: r.org, frag: r.frag, model: r.model, cost_ceiling: r.cost_ceiling, estimate_credits: r.estimate_credits, inputs: r.inputs ? JSON.parse(r.inputs) : null, version: r.version } : null;
}
// upsert config + append a 'config' changelog row for whatever changed. Scoped per (org, frag).
async function putFragConfig(env: Env, org: string, fragId: string, patch: any, actor: string, ticket: string | null) {
  const prev: any = await getFragConfig(env, org, fragId);
  const cur: any = {
    model: patch.model ?? prev?.model ?? DEFAULT_MODEL,
    cost_ceiling: patch.cost_ceiling ?? prev?.cost_ceiling ?? null,
    estimate_credits: patch.estimate_credits ?? prev?.estimate_credits ?? null,
    inputs: patch.inputs ?? prev?.inputs ?? null,
  };
  const changes: any = {};
  for (const f of FRAG_FIELDS) { const a = JSON.stringify(prev?.[f] ?? null), b = JSON.stringify(cur[f] ?? null); if (a !== b) changes[f] = { from: prev?.[f] ?? null, to: cur[f] ?? null }; }
  const version = (prev?.version || 0) + (Object.keys(changes).length ? 1 : 0);
  const now = Date.now();
  await env.DB.prepare('INSERT OR REPLACE INTO frag_config(org,frag,model,cost_ceiling,estimate_credits,inputs,version,ts) VALUES(?,?,?,?,?,?,?,?)')
    .bind(org, fragId, cur.model, cur.cost_ceiling, cur.estimate_credits, JSON.stringify(cur.inputs ?? null), version, now).run();
  if (Object.keys(changes).length)
    await env.DB.prepare('INSERT INTO frag_changelog(org,frag,type,version,changes,ticket,actor,ts) VALUES(?,?,?,?,?,?,?,?)')
      .bind(org, fragId, 'config', version, JSON.stringify(changes), ticket, actor, now).run();
  return { org, frag: fragId, ...cur, version };
}

const ID = (e: Env) => e.IDENTITY || 'https://identity.bebond.net';
const SENT = (e: Env) => e.SENTINEL || 'https://abilifi-sentinel-kv.alex-rollin.workers.dev';
const ACT = (e: Env) => e.ACTIVITY || 'https://abilifi-activity.alex-rollin.workers.dev';
const GW = 'https://gateway.bebond.net';
const j = (b: any, s = 200) => Response.json(b, { status: s });
const on = (v?: string) => v !== 'false'; // sidecars on unless explicitly false

async function verify(auth: string | null, env: Env) {
  const m = (auth || '').match(/^Bearer\s+(cft_[a-f0-9]+)$/); if (!m) return { active: false };
  try { const r = await fetch(`${ID(env)}/oauth/introspect`, { headers: { Authorization: `Bearer ${m[1]}` } }); return r.ok ? await r.json() : { active: false }; }
  catch { return { active: false }; }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url); const p = url.pathname;

    // health — core + which sidecars are live
    if (p === '/rpc/health') return j({ core: true, sidecars: { billing: on(env.SIDE_BILLING), activity: on(env.SIDE_ACTIVITY), frags: on(env.SIDE_FRAGS) } });

    await ensureSchema(env);   // self-init tables on first request (fresh button-deploy works with no migration)

    // auth gate (all /rpc/* except health)
    const id: any = await verify(req.headers.get('Authorization'), env);
    if (!id.active) return j({ error: 'unauthorized' }, 401);
    const org = id.site || '';

    // CORE — execute a frag
    if (req.method === 'POST' && p === '/rpc/frag/execute') {
      const { fragId, inputs, model } = await req.json() as any;
      if (!fragId) return j({ error: 'fragId required' }, 400);
      const runId = 'run_' + crypto.randomUUID();
      const fc = await getFragConfig(env, org, fragId);     // per-(org,frag) model + ceiling
      const cap = fc?.cost_ceiling ?? 50, idem = runId;
      await putRun(env, { runId, org, fragId, status: 'running', ts: Date.now() });
      // sentinel reserve → gateway run (17%) → settle
      await fetch(`${SENT(env)}/reserve`, { method: 'POST', body: JSON.stringify({ site: org, max_cents: cap, idem }) }).catch(() => {});
      let out: any, status = 'ok';
      try {
        const m = model || fc?.model || DEFAULT_MODEL;
        const route = m.startsWith('@cf/') ? '/ai/workers/chat' : '/v1/proxy/chat';
        const r = await fetch(`${GW}${route}`, { method: 'POST', headers: { 'X-API-Key': env.GATEWAY_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: m, messages: [{ role: 'user', content: `${fragId}: ${typeof inputs === 'string' ? inputs : JSON.stringify(inputs || {})}` }], max_tokens: 256 }) });
        out = r.ok ? await r.json() : { error: `gateway ${r.status}` }; if (!r.ok) status = 'error';
      } catch (e: any) { out = { error: e?.message }; status = 'error'; }
      await fetch(`${SENT(env)}/settle`, { method: 'POST', body: JSON.stringify({ site: org, idem, dev_share: 0.8 }) }).catch(() => {});
      await putRun(env, { runId, org, fragId, status, output: out, ts: Date.now() });
      if (on(env.SIDE_ACTIVITY)) fetch(`${ACT(env)}/emit`, { method: 'POST', body: JSON.stringify({ type: 'Invoke', object: { name: fragId, server: 'abilifi-rpc' }, context: { org, app: 'abilifi-rpc' }, result: { status } }) }).catch(() => {});
      return j({ runId, status, output: out });
    }

    // CORE — run status
    if (p.startsWith('/rpc/frag/status/')) {
      const rec = await getRun(env, p.split('/rpc/frag/status/')[1]);
      return rec ? j(rec) : j({ error: 'not_found' }, 404);
    }

    // CONFIG — write per-frag config (model/ceiling/inputs) + append changelog
    if (req.method === 'PUT' && p === '/rpc/frag/config') {
      const { fragId, model, cost_ceiling, estimate_credits, inputs, ticket } = await req.json() as any;
      if (!fragId) return j({ error: 'fragId required' }, 400);
      const saved = await putFragConfig(env, org, fragId, { model, cost_ceiling, estimate_credits, inputs }, org || 'rpc', ticket || null);
      return j(saved);
    }
    // CONFIG — read (scoped to caller's org)
    if (p.startsWith('/rpc/frag/config/')) {
      const fc = await getFragConfig(env, org, p.split('/rpc/frag/config/')[1]);
      return fc ? j(fc) : j({ error: 'not_found' }, 404);
    }
    // CHANGELOG — the frag changelog database (config diffs + sandbox cost snaps), scoped to org
    if (p === '/rpc/frag/changelog') {
      const frag = url.searchParams.get('frag');
      const q = frag
        ? env.DB.prepare('SELECT * FROM frag_changelog WHERE org=? AND frag=? ORDER BY ts DESC LIMIT 100').bind(org, frag)
        : env.DB.prepare('SELECT * FROM frag_changelog WHERE org=? ORDER BY ts DESC LIMIT 100').bind(org);
      const { results } = await q.all();
      return j({ changelog: (results || []).map((e: any) => ({ ...e, changes: e.changes ? JSON.parse(e.changes) : null, pass: e.pass == null ? null : !!e.pass })) });
    }

    // SIDECAR billing — balance (guarded; never throw a 1101)
    if (p === '/rpc/balance' && on(env.SIDE_BILLING)) {
      try { const r = await fetch(`${SENT(env)}/balance/${encodeURIComponent(org)}`); return j(await r.json()); }
      catch (e: any) { return j({ error: 'billing_sidecar', detail: e?.message }, 502); }
    }
    // SIDECAR activity — recent (guarded)
    if (p === '/rpc/activity/list' && on(env.SIDE_ACTIVITY)) {
      try { const r = await fetch(`${ACT(env)}/feed?org=${encodeURIComponent(org)}`); return j(await r.json()); }
      catch (e: any) { return j({ error: 'activity_sidecar', detail: e?.message }, 502); }
    }
    // SIDECAR frags — discovery (stub: lists installed frags for the org)
    if (p === '/rpc/frags' && on(env.SIDE_FRAGS)) return j({ frags: [{ id: 'echo', label: 'Echo (demo)' }] });

    return j({ error: 'not_found_or_sidecar_disabled' }, 404);
  },
};
