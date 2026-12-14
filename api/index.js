// Vercel function: vercel.json rewrites every /api/* request here (?__p=<rest of the path>).
let handler, loadError;
try { handler = require('../lib/app').handler; } catch (e) { loadError = e; console.error(e); }
module.exports = (req, res) => {
  if (handler) return handler(req, res);
  res.statusCode = 500; res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({ error: `The server could not start (${loadError.code || loadError.name}: ${String(loadError.message).slice(0, 160)}).` }));
};
