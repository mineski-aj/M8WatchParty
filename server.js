const express = require('express');
const axios = require('axios');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const os = require('os');

const CONFIG = require('./config.json');

const app = express();
app.use(cors());
app.use(express.json());

// Only the two pages are served — never config.json, settings.json or source files.
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'dashboard.html')));
app.get('/dashboard.html', (req, res) => res.redirect('/'));
app.get('/live.html', (req, res) => res.sendFile(path.join(__dirname, 'live.html')));

function getLocalIP() {
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const iface of ifaces) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return 'localhost';
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ─── VENUE (WATCH PARTY) STATS ────────────────────────────────────────────────
// Upstream: GET /venue/getstat?venue_id=..&authkey=..  — max 1 request / 2 seconds.
// One background loop walks the tracked venues, so viewers never add upstream calls.
const VENUE_GAP_MS = 2200;
const VENUE_FIELDS = ['check_in_count', 'battle_count', 'win_count', 'team_battle_count', 'gold_count', 'hero_damage_count', 'follow_count'];

// Settings are edited on the dashboard (/) and saved to settings.json (git-ignored; holds the authkey).
// Precedence: settings.json > env (VENUE_BASE_URL / VENUE_AUTHKEY / VENUE_IDS) > config.json.
const SETTINGS_PATH = path.join(__dirname, 'settings.json');
const parseIds = v => [...new Set(String(v || '').split(/[\s,]+/).filter(s => /^\d{1,12}$/.test(s)))].slice(0, 50);
const settings = {
  baseUrl: process.env.VENUE_BASE_URL || CONFIG.servers.battleList,
  authKey: process.env.VENUE_AUTHKEY || '',
  venueIds: parseIds(process.env.VENUE_IDS),
};
try { Object.assign(settings, JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'))); } catch (e) { /* none saved yet */ }
const saveSettings = () => fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2));

const venueState = { ids: new Set(settings.venueIds), data: {} };

async function fetchVenueStat(id) {
  const base = String(settings.baseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('No base URL set');
  if (!settings.authKey) throw new Error('No authkey set');
  const url = `${base}/venue/getstat?venue_id=${encodeURIComponent(id)}&authkey=${encodeURIComponent(settings.authKey)}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { data } = await axios.get(url, { timeout: 8000 });
    if (data?.code === 10012 && attempt === 0) { await sleep(2500); continue; }
    return data;
  }
}

async function venueLoop() {
  for (;;) {
    const ids = [...venueState.ids];
    if (!ids.length) { await sleep(VENUE_GAP_MS); continue; }
    for (const id of ids) {
      try {
        const raw = await fetchVenueStat(id);
        venueState.data[id] = {
          fetchedAt: new Date().toISOString(),
          code: raw?.code,
          message: raw?.message,
          result: raw?.code === 0 ? raw.result : null,
        };
      } catch (e) {
        venueState.data[id] = { fetchedAt: new Date().toISOString(), code: -1, message: e.message, result: null };
      }
      await sleep(VENUE_GAP_MS);
    }
  }
}

/**
 * GET /api/venues            cached stats for all tracked venues + summed totals
 * GET /api/venues?ids=1,2,3  also start tracking those venue ids (in memory)
 * Or set VENUE_IDS=1,2,3 as an environment variable.
 */
app.get('/api/venues', (req, res) => {
  if (req.query.ids) {
    String(req.query.ids).split(',').map(s => s.trim()).filter(s => /^\d{1,12}$/.test(s))
      .forEach(id => { if (venueState.ids.size < 50) venueState.ids.add(id); });
  }
  const venues = [...venueState.ids].map(id => ({ venueId: id, ...(venueState.data[id] || { pending: true }) }));
  const totals = { total: {}, day: {} };
  for (const scope of ['total', 'day']) {
    for (const f of VENUE_FIELDS) {
      totals[scope][f] = venues.reduce((sum, v) => sum + (Number(v.result?.[scope]?.[f]) || 0), 0);
    }
  }
  res.json({
    success: true,
    venueCount: venues.length,
    okCount: venues.filter(v => v.result).length,
    totals,
    venues,
  });
});

// Raw passthrough for one venue — handy for testing an id / the authkey.
app.get('/api/venue/:id', async (req, res) => {
  try { res.json(await fetchVenueStat(req.params.id)); }
  catch (e) { res.status(500).json({ success: false, error: e?.response?.data || e?.message || 'Unknown error' }); }
});

const publicSettings = () => ({
  baseUrl: settings.baseUrl,
  venueIds: settings.venueIds,
  authKeySet: !!settings.authKey,
  authKeyHint: settings.authKey ? '••••' + settings.authKey.slice(-4) : '',
});

app.get('/api/settings', (req, res) => res.json({ success: true, ...publicSettings() }));

// Body: { baseUrl, venueIds: "1,2,3" | [1,2,3], authKey } — a blank/omitted authKey keeps the saved one.
app.post('/api/settings', (req, res) => {
  const { baseUrl, venueIds, authKey } = req.body || {};
  if (baseUrl !== undefined) {
    const u = String(baseUrl).trim();
    if (u && !/^https?:\/\/\S+$/i.test(u)) return res.status(400).json({ success: false, error: 'Base URL must start with http:// or https://' });
    settings.baseUrl = u;
  }
  if (venueIds !== undefined) {
    settings.venueIds = parseIds(Array.isArray(venueIds) ? venueIds.join(',') : venueIds);
    venueState.ids = new Set(settings.venueIds);
    for (const id of Object.keys(venueState.data)) if (!venueState.ids.has(id)) delete venueState.data[id];
  }
  if (authKey !== undefined && String(authKey).trim()) settings.authKey = String(authKey).trim();
  // Old results may belong to the previous url/key — drop them so the loop refetches.
  venueState.data = {};
  try { saveSettings(); } catch (e) { return res.status(500).json({ success: false, error: 'Could not save settings.json: ' + e.message }); }
  res.json({ success: true, ...publicSettings() });
});

app.get('/api/health', (req, res) => {
  res.json({ success: true, status: 'ok', uptime: process.uptime(), timestamp: new Date().toISOString() });
});

// ─── START ────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || CONFIG.port || 3003; // Render sets PORT

async function startServer() {
  // No authkey saved or in env: try the remote default; otherwise enter one on the dashboard.
  if (!settings.authKey) {
    try {
      const res = await axios.get('https://royal-rain-9cbc.andrewjames-s.workers.dev', {
        headers: { 'X-Access-Token': 'Mineski1' }, timeout: 8000
      });
      settings.authKey = res.data.authKey || '';
      if (settings.authKey) console.log('🔑 Auth key loaded from remote.');
    } catch (e) {
      console.warn('⚠  No authkey set and remote fetch failed — enter one on the dashboard.');
    }
  }

  venueLoop();

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`\n🎮 Watch Party stats running on http://localhost:${PORT}`);
    console.log(`🌐 Network:   http://${getLocalIP()}:${PORT}/`);
    console.log(`📺 Live page: http://localhost:${PORT}/live.html`);
  });
}

startServer();
