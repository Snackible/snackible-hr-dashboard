'use strict';
/* Postgres access. On Vercel/Neon this is a normal `pg` pool (DATABASE_URL).
   For local use without a database server, DATABASE_URL=pglite://./data/local uses an embedded Postgres (devDependency). */
const env = process.env, anyKey = re => Object.keys(env).sort().find(k => re.test(k) && env[k]);
// Vercel/Neon may add a prefix (e.g. STORAGE_DATABASE_URL), so accept any *DATABASE_URL / *POSTGRES_URL
const URL = env.DATABASE_URL || env.POSTGRES_URL || env[anyKey(/DATABASE_URL$/) || anyKey(/POSTGRES_URL$/)] || '';

let pool;
// No database configured: run an in-memory Postgres seeded from the register (data resets when Vercel restarts the function).
if (!URL || /^pglite:/.test(URL)) {
  const { PGlite } = require('@electric-sql/pglite');
  const pg = new PGlite(!URL || URL === 'pglite://memory' ? undefined : URL.replace(/^pglite:\/\//, ''));
  let tail = Promise.resolve(); // one connection: take turns, so a transaction is never interleaved with other queries
  const acquire = () => { let release; const prev = tail; tail = new Promise(r => (release = r)); return prev.then(() => release); };
  const query = async (sql, params) => { const r = params && params.length ? await pg.query(sql, params) : (await pg.exec(sql)).pop() || { rows: [] }; return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; };
  pool = { query: async (sql, params) => { const rel = await acquire(); try { return await query(sql, params); } finally { rel(); } },
    connect: async () => { const rel = await acquire(); return { query, release: rel }; } };
} else {
  const { Pool, types } = require('pg');
  types.setTypeParser(20, Number); // bigint (counts, timestamps) as numbers
  pool = !URL ? { query: async () => { const e = new Error('The database is not connected yet. In Vercel, add a Neon Postgres database under Storage, then redeploy.'); e.status = 503; throw e; }, connect: async () => pool.query() } : new Pool({ connectionString: URL, max: 3, idleTimeoutMillis: 10000, connectionTimeoutMillis: 8000 });
}

/* run fn(client) inside one transaction */
async function tx(fn) {
  const c = await pool.connect();
  try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
  catch (e) { try { await c.query('ROLLBACK'); } catch {} throw e; }
  finally { c.release(); }
}
const persistent = !!URL && !/^pglite:\/\/(memory)?$/.test(URL); // false = in-memory database that resets whenever the server restarts
module.exports = { pool, tx, persistent, query: (sql, params) => pool.query(sql, params) };
