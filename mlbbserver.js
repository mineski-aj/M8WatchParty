const express = require('express');
const axios = require('axios');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const os = require('os'); // ─── NEW: Added for network IP detection ───

const app = express();
app.use(cors());
app.use(express.json());

// ─── NEW: Serve static files in this folder (makes dashboard.html accessible) ───
// Only expose the dashboards and image/data folders — never config.json or source files.
['dashboard.html', 'apidashboard.html', 'live.html'].forEach(f =>
  app.get('/' + f, (req, res) => res.sendFile(path.join(__dirname, f))));
['item', 'square', 'heroname'].forEach(d =>
  app.use('/' + d, express.static(path.join(__dirname, d))));
app.get('/', (req, res) => res.redirect('/dashboard.html'));

// ─── NEW: Helper to get your local network IP ───
function getLocalIP() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return 'localhost';
}
const currentIP = getLocalIP();
// ─────────────────────────────────────────────────────────────────────────────

// ─── CONFIG ───────────────────────────────────────────────────────────────────
const CONFIG_PATH = path.join(__dirname, 'config.json');
let CONFIG = require('./config.json');
CONFIG.authKey = process.env.AUTH_KEY || CONFIG.authKey;
if (process.env.LIVE_DATA_URL) CONFIG.servers.liveData = process.env.LIVE_DATA_URL;

// ─── HERO NAME LOOKUP ─────────────────────────────────────────────────────────
const heroNameMap = {};
try {
  const heroList = require('./heroname/heronames.json');
  heroList.forEach(h => { heroNameMap[h.id] = h.name; });
} catch (e) {
  console.warn('⚠  Could not load heronames.json');
}

// ─── ROSTER ───────────────────────────────────────────────────────────────────
const ROSTER = (() => {
  try { return require('./mainroster.json'); }
  catch (e) { console.warn('⚠  Could not load mainroster.json'); return { players: {}, seatOrder: {} }; }
})();

// Cumulative EXP required to reach each level (index = level - 1) — best minimums across observed games
const EXP_THRESHOLDS = [0, 247, 740, 1381, 2081, 2800, 3781, 4901, 6162, 7561, 9103, 10781, 12605, 14509, 16665];
// EXP needed to go from level N to N+1 (index = level - 1, valid for levels 1–14)
const EXP_PER_LEVEL  = [247, 493, 641, 700, 719, 981, 1120, 1261, 1399, 1542, 1678, 1824, 1904, 2156];

function calcLevelPercent(totalExp, level) {
  if (level >= 15) return 100;
  if (!level || level < 1) return 0;
  const startExp = EXP_THRESHOLDS[level - 1] || 0;
  const needed   = EXP_PER_LEVEL[level - 1]  || 1;
  const pct = Math.round(((totalExp - startExp) / needed) * 100);
  // Clamp 0–99: p.level is authoritative; never show 100% mid-level
  // (p.exp lags behind on level-up until the next poll)
  return Math.max(0, Math.min(99, pct));
}

const ROSTER_ROLE_FORMAT = {
  'EXP LANER':  'exp_laner',
  'JUNGLER':    'jungler',
  'MID LANER':  'mid_laner',
  'ROAMER':     'roamer',
  'GOLD LANER': 'gold_laner',
  'MULTIROLE':  'multirole',
};

function sortPlayersByRoster(playerList) {
  return [...playerList].sort((a, b) => {
    const rA = ROSTER.players[String(a.roleid)];
    const rB = ROSTER.players[String(b.roleid)];
    const seatA = rA ? (ROSTER.seatOrder[rA.role] || 99) : 99;
    const seatB = rB ? (ROSTER.seatOrder[rB.role] || 99) : 99;
    return seatA - seatB;
  });
}

function saveConfig() {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(CONFIG, null, 2));
}

// ─── CACHE ────────────────────────────────────────────────────────────────────
const cache = {
  scoreboard: null,
  battleData: null,
  lastUpdated: null,
  pollTimer: null,
  isDebug: false,
};

let pollAbortController = null;

// ─── EXP THRESHOLD OBSERVER ───────────────────────────────────────────────────
// Records p.exp at the moment a player's level ticks up — gives us real thresholds
const expThresholdObservations = {}; // level -> [{ player, exp, campId }]
const prevLevelState = {};           // roleid -> last seen level

function observeLevelUps(raw) {
  const battle = raw?.data?.data || raw?.data || raw;
  (battle?.camp_list || []).filter(c => c.campid === 1 || c.campid === 2).forEach(camp => {
    (camp.player_list || []).forEach(p => {
      const key = String(p.roleid);
      const prev = prevLevelState[key];
      if (prev !== undefined && p.level > prev) {
        // Level ticked up — record exp at this exact moment
        if (!expThresholdObservations[p.level]) expThresholdObservations[p.level] = [];
        expThresholdObservations[p.level].push({ player: p.name, exp: p.exp, campId: camp.campid });
        console.log(`📈 Level-up observed: ${p.name} → level ${p.level} at exp=${p.exp}`);
      }
      prevLevelState[key] = p.level;
    });
  });
}

// ─── EVENTS STORE ─────────────────────────────────────────────────────────────
// Keyed by battleId — persists across refreshes of same battle, resets on new battle
const eventStore = {};
let prevPlayerState = {};

function getEvents(battleId) {
  if (!eventStore[battleId]) eventStore[battleId] = [];
  return eventStore[battleId];
}

function addEvent(battleId, event) {
  if (!eventStore[battleId]) eventStore[battleId] = [];
  eventStore[battleId].push({ ...event, recordedAt: new Date().toISOString() });
}

function detectEvents(raw, battleId) {
  const battle = raw?.data?.data || raw?.data || raw;
  const campList = (battle?.camp_list || []).filter(c => c.campid === 1 || c.campid === 2);
  const gameTime = battle?.game_time || 0;

  campList.forEach(camp => {
    (camp.player_list || []).forEach(p => {
      const key = `${battleId}_${p.roleid}`;
      const prev = prevPlayerState[key];

      if (!prev) {
        prevPlayerState[key] = {
          items: [...(p.equip_list || [])],
          level: p.level,
          kills: p.kill_num,
          deaths: p.dead_num,
        };
        return;
      }

      // ── Item acquired ──
      const prevItems = prev.items || [];
      const currItems = p.equip_list || [];
      currItems.forEach(item => {
        if (item && !prevItems.includes(item)) {
          addEvent(battleId, {
            type: 'item_acquired',
            gameTime,
            gameTimeFormatted: fmtTime(gameTime),
            player: p.name,
            team: camp.team_simple_name,
            campId: camp.campid,
            itemId: item,
          });
        }
      });

      // ── Level up ──
      if (p.level > prev.level) {
        addEvent(battleId, {
          type: 'level_up',
          gameTime,
          gameTimeFormatted: fmtTime(gameTime),
          player: p.name,
          team: camp.team_simple_name,
          campId: camp.campid,
          level: p.level,
        });
      }

      // ── Kill ──
      if (p.kill_num > prev.kills) {
        addEvent(battleId, {
          type: 'kill',
          gameTime,
          gameTimeFormatted: fmtTime(gameTime),
          player: p.name,
          team: camp.team_simple_name,
          campId: camp.campid,
          totalKills: p.kill_num,
        });
      }

      // ── Death ──
      if (p.dead_num > prev.deaths) {
        addEvent(battleId, {
          type: 'death',
          gameTime,
          gameTimeFormatted: fmtTime(gameTime),
          player: p.name,
          team: camp.team_simple_name,
          campId: camp.campid,
          totalDeaths: p.dead_num,
        });
      }

      // Update stored state
      prevPlayerState[key] = {
        items: [...currItems],
        level: p.level,
        kills: p.kill_num,
        deaths: p.dead_num,
      };
    });
  });
}

// ─── TIMER STATE ──────────────────────────────────────────────────────────────
const timerState = {
  countdown: null,
  phase: null,           // 'draft' | 'starting' | 'live'
  activeTeam: null,
  activeTeamName: null,
  intervalRef: null,
  postDraftStarted: false,
};

function startCountdown(seconds, phase, teamId, teamName) {
  if (timerState.intervalRef) clearInterval(timerState.intervalRef);
  timerState.countdown = seconds;
  timerState.phase = phase;
  timerState.activeTeam = teamId || null;
  timerState.activeTeamName = teamName || null;

  timerState.intervalRef = setInterval(() => {
    if (timerState.countdown > 0) {
      timerState.countdown--;
    } else {
      clearInterval(timerState.intervalRef);
      timerState.intervalRef = null;
      if (phase === 'starting') {
        // 30s post-draft expired — go blank
        timerState.countdown = null;
        timerState.phase = 'live';
        timerState.activeTeam = null;
        timerState.activeTeamName = null;
      }
    }
  }, 1000);
}

function resetTimer() {
  if (timerState.intervalRef) clearInterval(timerState.intervalRef);
  timerState.countdown = null;
  timerState.phase = null;
  timerState.activeTeam = null;
  timerState.activeTeamName = null;
  timerState.postDraftStarted = false;
}

function updateTimer(raw) {
  const battle = raw?.data?.data || raw?.data || raw;
  const campList = (battle?.camp_list || []).filter(c => c.campid === 1 || c.campid === 2);

  // Check if all heroes have been picked (5 per team = 10 total)
  const totalPicked = campList.reduce((sum, camp) => {
    const picked = (camp.player_list || []).filter(p => p.heroid && p.heroid > 0 && !p.picking).length;
    return sum + picked;
  }, 0);
  const allPicked = totalPicked >= 10;

  // Find which team is currently picking or banning
  let activeCampId = null;
  let activeCampName = null;

  for (const camp of campList) {
    const isActive = (camp.player_list || []).some(p => p.picking === true || p.banning === true);
    if (isActive) {
      activeCampId = camp.campid;
      activeCampName = camp.team_name;
      break;
    }
  }

  // All heroes picked — start 30s countdown once
  if (allPicked) {
    if (!timerState.postDraftStarted && timerState.phase !== 'live') {
      timerState.postDraftStarted = true;
      startCountdown(30, 'starting', null, null);
    }
    return;
  }

  // Draft still in progress
  timerState.postDraftStarted = false;

  if (activeCampId && activeCampId !== timerState.activeTeam) {
    // Active team changed — reset to 48s
    startCountdown(48, 'draft', activeCampId, activeCampName);
  }
}

// ─── POLL ─────────────────────────────────────────────────────────────────────
async function pollNow() {
  const battleId = CONFIG.battleId;
  const dataId = CONFIG.dataId;
  if (!battleId || !dataId) return;

  pollAbortController = new AbortController();
  try {
    const raw = await fetchBattleData(battleId, dataId, pollAbortController.signal);
    cache.battleData = raw;
    cache.scoreboard = parseScoreboardByTeam(raw);
    cache.lastUpdated = new Date().toISOString();
    detectEvents(raw, battleId);
    observeLevelUps(raw);
    updateTimer(raw);
    console.log(`🔄 Cache updated at ${cache.lastUpdated}`);
  } catch (e) {
    if (axios.isCancel(e)) return;
    console.error(`❌ Poll failed: ${e.message}`);
  }
}

function startPolling(intervalSeconds) {
  if (cache.pollTimer) clearInterval(cache.pollTimer);
  if (!intervalSeconds || intervalSeconds <= 0) return;
  cache.pollTimer = setInterval(pollNow, intervalSeconds * 1000);
  console.log(`⏱  Background polling every ${intervalSeconds}s`);
  pollNow();
}

// ─── UPSTREAM API HELPERS ─────────────────────────────────────────────────────

async function fetchBattleList(judgeId) {
  const url = `${CONFIG.servers.battleList}/battlelist/judge?authkey=${CONFIG.authKey}&judgeid=${judgeId}`;
  const response = await axios.get(url, { timeout: 8000 });
  const data = response.data;

  const result = data?.data?.result || data?.result;
  const battleId = Array.isArray(result) && result.length > 0 ? String(result[0].battleid) : null;

  if (battleId) {
    CONFIG.battleId = battleId;
    saveConfig();
    console.log(`✅ battleId updated: ${CONFIG.battleId}`);
  } else {
    console.warn('⚠  Could not extract battleId from response');
    console.log('🔍 Raw response:', JSON.stringify(data).slice(0, 500));
  }

  return data;
}

async function fetchBattleListByDatetime(datetime) {
  const url = `${CONFIG.servers.battleList}/battlelist/datetime?authkey=${CONFIG.authKey}&datetime=${datetime}`;
  const response = await axios.get(url, { timeout: 8000 });
  return response.data;
}

async function fetchLiveData(judgeId) {
  const url = `${CONFIG.servers.liveData}/moonton/battle-data?judgeid=${judgeId}`;
  const { data } = await axios.get(url, { timeout: 8000 });
  return data;
}

async function fetchLiveDataSorted(judgeId) {
  const url = `${CONFIG.servers.liveData}/moonton/battle-data-sorted?judgeid=${judgeId}`;
  const { data } = await axios.get(url, { timeout: 8000 });
  return data;
}

async function fetchPostData(judgeId) {
  const url = `${CONFIG.servers.liveData}/moonton/post-data?judgeid=${judgeId}`;
  const { data } = await axios.get(url, { timeout: 8000 });
  return data;
}

async function removeData() {
  const url = `${CONFIG.servers.liveData}/remove-data`;
  const { data } = await axios.get(url, { timeout: 8000 });
  return data;
}

async function fetchPostDataByBattleId(battleId) {
  const url = `${CONFIG.servers.battleList}/postdata?authkey=${CONFIG.authKey}&battleid=${battleId}`;
  const { data } = await axios.get(url, { timeout: 8000 });
  return data;
}

async function fetchBattleData(battleId, dataId, signal = null) {
  const url = `${CONFIG.servers.battleList}/battledata?authkey=${CONFIG.authKey}&battleid=${battleId}&dataid=${dataId}`;
  const { data } = await axios.get(url, { timeout: 8000, ...(signal ? { signal } : {}) });
  return data;
}

// ─── UTILITY ──────────────────────────────────────────────────────────────────

function fmtTime(s) {
  if (s == null) return '0:00';
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${m}:${sec.toString().padStart(2, '0')}`;
}

function getJudgeId(req) {
  return (
    req.query.judgeid ||
    req.query.judgeId ||
    req.params.judgeId ||
    CONFIG.judgeIds.global
  );
}

function ok(res, data, meta = {}) {
  res.json({ success: true, ...meta, data });
}

function fail(res, error, status = 500) {
  const message = error?.response?.data || error?.message || 'Unknown error';
  res.status(status).json({ success: false, error: message });
}

// ─── ROUTES ───────────────────────────────────────────────────────────────────

/**
 * GET /api/refresh
 */
app.get('/api/refresh', async (req, res) => {
  const judgeId = CONFIG.judgeIds.global;
  try {
    // Abort any in-flight poll (e.g. from /api/debug) before fetching new battleId
    if (pollAbortController) pollAbortController.abort();
    if (cache.pollTimer) { clearInterval(cache.pollTimer); cache.pollTimer = null; }

    const prevBattleId = CONFIG.battleId;
    await fetchBattleList(judgeId);
    const newBattleId = CONFIG.battleId;

    // Clear cache
    cache.scoreboard = null;
    cache.battleData = null;
    cache.lastUpdated = null;
    cache.isDebug = false;

    // If new battle — reset events tracking and timer
    if (newBattleId !== prevBattleId) {
      prevPlayerState = {};
      resetTimer();
      console.log(`🆕 New battle detected — events and timer reset`);
    }

    startPolling(CONFIG.pollInterval || 10);
    ok(res, { battleId: CONFIG.battleId }, { judgeId, message: 'battleId updated, polling restarted' });
  } catch (e) {
    fail(res, e);
  }
});

/**
 * GET /api/debug
 * Load the most recent live battle (via /battlelist/datetime) without touching config.json.
 * Call /api/refresh to switch back to the judgeId game.
 */
app.get('/api/debug', async (req, res) => {
  try {
    // 1. Abort any in-flight poll request and stop the timer
    if (pollAbortController) pollAbortController.abort();
    if (cache.pollTimer) { clearInterval(cache.pollTimer); cache.pollTimer = null; }

    // 2. Wait for the abort to propagate and any in-flight request to clear
    await new Promise(r => setTimeout(r, 1000));

    // 3. Build datetime — go back 24h in UTC so the API returns recent battles
    //    The API returns battles sorted descending, so result[0] is the most recent.
    const pad = n => String(n).padStart(2, '0');
    const past = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const datetime = `${past.getUTCFullYear()}-${pad(past.getUTCMonth() + 1)}-${pad(past.getUTCDate())} ${pad(past.getUTCHours())}:${pad(past.getUTCMinutes())}:${pad(past.getUTCSeconds())}`;

    console.log(`🔍 /api/debug: fetching battlelist/datetime since ${datetime}`);
    let listData;
    const MAX_RETRIES = 6;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      listData = await fetchBattleListByDatetime(datetime);
      console.log(`   → attempt ${attempt}: code=${listData?.code} message=${listData?.message} results=${listData?.result?.length ?? 'n/a'}`);
      if (listData?.code !== 10012) break;
      if (attempt < MAX_RETRIES) {
        console.log(`   ⏳ Rate limited — retrying in 1.5s...`);
        await new Promise(r => setTimeout(r, 1500));
      }
    }

    if (listData?.code !== 0) {
      return res.status(502).json({
        success: false,
        error: `Upstream API error: ${listData?.message || 'unknown'} (code ${listData?.code})`,
      });
    }

    const result = listData?.result || listData?.data?.result || [];
    if (!Array.isArray(result) || result.length === 0) {
      return res.status(404).json({ success: false, error: 'No battles found in the last 24h.', datetime });
    }

    const debugBattleId = String(result[0].battleid);
    const debugJudgeId = result[0].judgeid;

    // 4. Override in-memory battleId only — do NOT save to config.json
    CONFIG.battleId = debugBattleId;

    cache.scoreboard = null;
    cache.battleData = null;
    cache.lastUpdated = null;
    cache.isDebug = true;
    prevPlayerState = {};
    resetTimer();

    startPolling(CONFIG.pollInterval || 10);

    ok(res, {
      debugBattleId,
      debugJudgeId,
      reporttime: result[0].reporttime,
      datetime,
      totalFound: result.length,
      message: 'Debug battle loaded. Call /api/refresh to restore judgeId game.',
    });
  } catch (e) {
    fail(res, e);
  }
});

/**
 * GET /api/debug/playing
 * Proof-of-concept: scan matches from the last 24h and load one that is in the
 * PLAYING phase and has only just started (smallest in-game clock > 0).
 *   ?battleid=123  force a specific battle instead of scanning
 *   ?limit=30      how many recent battles to scan (default 30)
 *   ?dry=1         only report candidates, don't switch the dashboard
 * In-memory only — config.json is not touched. /api/refresh restores the judge game.
 */
app.get('/api/debug/playing', async (req, res) => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const unwrap = raw => raw?.data?.data || raw?.data || raw;
  const limit = Math.min(Number(req.query.limit) || 30, 100);
  try {
    if (pollAbortController) pollAbortController.abort();
    if (cache.pollTimer) { clearInterval(cache.pollTimer); cache.pollTimer = null; }
    await sleep(1000);

    let chosen = null;
    const scanned = [];

    if (req.query.battleid) {
      chosen = { battleId: String(req.query.battleid) };
    } else {
      const pad = n => String(n).padStart(2, '0');
      const past = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const datetime = `${past.getUTCFullYear()}-${pad(past.getUTCMonth() + 1)}-${pad(past.getUTCDate())} ${pad(past.getUTCHours())}:${pad(past.getUTCMinutes())}:${pad(past.getUTCSeconds())}`;

      let listData;
      for (let attempt = 1; attempt <= 6; attempt++) {
        listData = await fetchBattleListByDatetime(datetime);
        if (listData?.code !== 10012) break;
        await sleep(1500);
      }
      if (listData?.code !== 0) {
        return res.status(502).json({ success: false, error: `Upstream error: ${listData?.message} (code ${listData?.code})` });
      }
      const list = (listData?.result || listData?.data?.result || []).slice(0, Math.max(limit * 4, 100));

      const seen = new Set();
      for (const item of list) {
        const battleId = String(item.battleid);
        if (seen.has(battleId)) continue; // the list repeats a battle once per report
        seen.add(battleId);
        let battle = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            const raw = await fetchBattleData(battleId, CONFIG.dataId);
            if (raw?.code === 10012) { await sleep(1500); continue; }
            battle = unwrap(raw);
          } catch (e) { /* skip unreachable battle */ }
          break;
        }
        if (!battle || !battle.battleid) continue;
        const info = {
          battleId,
          reporttime: item.reporttime,
          state: battle.state,
          gameTime: Number(battle.game_time) || 0,
          winCamp: battle.win_camp,
        };
        scanned.push(info);
        if (scanned.length >= limit) break;
        await sleep(250); // stay under the upstream rate limit
      }

      // "Playing" = past draft, no winner yet, clock running. Prefer the one that just started.
      const playing = scanned
        .filter(s => s.state === 'play' && s.gameTime > 0 && !s.winCamp)
        .sort((a, b) => a.gameTime - b.gameTime);
      chosen = playing[0] || null;

      if (!chosen) {
        return res.status(404).json({
          success: false,
          error: 'No match in the playing phase found in the scanned battles.',
          scannedCount: scanned.length,
          scanned,
        });
      }
    }

    if (req.query.dry) {
      return ok(res, { wouldLoad: chosen, scannedCount: scanned.length, scanned });
    }

    CONFIG.battleId = chosen.battleId; // in-memory only
    cache.scoreboard = null;
    cache.battleData = null;
    cache.lastUpdated = null;
    cache.isDebug = true;
    prevPlayerState = {};
    resetTimer();
    startPolling(CONFIG.pollInterval || 10);

    ok(res, { loaded: chosen, scannedCount: scanned.length, message: 'Playing-phase debug match loaded. Call /api/refresh to restore the judge game.' });
  } catch (e) {
    fail(res, e);
  }
});

// ─── VENUE (WATCH PARTY) STATS ────────────────────────────────────────────────
// Upstream: GET /venue/getstat?venue_id=..&authkey=..  — max 1 request / 2 seconds.
// One background loop walks the tracked venues, so viewers never add upstream calls.
const VENUE_GAP_MS = 2200;
const VENUE_FIELDS = ['check_in_count', 'battle_count', 'win_count', 'team_battle_count', 'gold_count', 'hero_damage_count', 'follow_count'];
const venueState = {
  ids: new Set((process.env.VENUE_IDS || '').split(',').map(s => s.trim()).filter(Boolean)),
  data: {},
};

async function fetchVenueStat(id) {
  // VENUE_BASE_URL / VENUE_AUTHKEY let you point at a test server (e.g. http://host:18400, key "devel_test").
  const base = (process.env.VENUE_BASE_URL || CONFIG.servers.battleList).replace(/\/+$/, '');
  const key = process.env.VENUE_AUTHKEY || CONFIG.authKey;
  const url = `${base}/venue/getstat?venue_id=${encodeURIComponent(id)}&authkey=${encodeURIComponent(key)}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { data } = await axios.get(url, { timeout: 8000 });
    if (data?.code === 10012 && attempt === 0) { await new Promise(r => setTimeout(r, 2500)); continue; }
    return data;
  }
}

async function venueLoop() {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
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
  try { res.json(await fetchVenueStat(req.params.id)); } catch (e) { fail(res, e); }
});

app.get('/api/battles', async (req, res) => {
  const judgeId = getJudgeId(req);
  try {
    const raw = await fetchBattleList(judgeId);
    ok(res, raw, { judgeId });
  } catch (e) {
    fail(res, e);
  }
});

app.get('/api/battles/:judgeId', async (req, res) => {
  const judgeId = req.params.judgeId;
  try {
    const raw = await fetchBattleList(judgeId);
    ok(res, raw, { judgeId });
  } catch (e) {
    fail(res, e);
  }
});

app.get('/api/live', async (req, res) => {
  const judgeId = getJudgeId(req);
  try { ok(res, await fetchLiveData(judgeId), { judgeId }); }
  catch (e) { fail(res, e); }
});

app.get('/api/live/sorted', async (req, res) => {
  const judgeId = getJudgeId(req);
  try { ok(res, await fetchLiveDataSorted(judgeId), { judgeId }); }
  catch (e) { fail(res, e); }
});

app.get('/api/live/summary', async (req, res) => {
  const judgeId = getJudgeId(req);
  try { ok(res, parseSummary(await fetchLiveDataSorted(judgeId)), { judgeId }); }
  catch (e) { fail(res, e); }
});

app.get('/api/live/teams', async (req, res) => {
  const judgeId = getJudgeId(req);
  try { ok(res, parseTeams(await fetchLiveData(judgeId)), { judgeId }); }
  catch (e) { fail(res, e); }
});

app.get('/api/live/scoreboard', async (req, res) => {
  const judgeId = getJudgeId(req);
  try { ok(res, parseScoreboard(await fetchLiveData(judgeId)), { judgeId }); }
  catch (e) { fail(res, e); }
});

app.get('/api/post', async (req, res) => {
  const judgeId = getJudgeId(req);
  try { ok(res, await fetchPostData(judgeId), { judgeId }); }
  catch (e) { fail(res, e); }
});

app.get('/api/post/stats', async (req, res) => {
  const judgeId = getJudgeId(req);
  try { ok(res, parsePostStats(await fetchPostData(judgeId)), { judgeId }); }
  catch (e) { fail(res, e); }
});

app.get('/api/postdata', async (req, res) => {
  const battleId = req.query.battleid || req.query.battleId || CONFIG.battleId;
  if (!battleId) return res.status(400).json({ success: false, error: 'No battleid available.' });
  try { ok(res, await fetchPostDataByBattleId(battleId), { battleId }); }
  catch (e) { fail(res, e); }
});

app.get('/api/postdata/:battleId', async (req, res) => {
  try { ok(res, await fetchPostDataByBattleId(req.params.battleId), { battleId: req.params.battleId }); }
  catch (e) { fail(res, e); }
});

app.get('/api/battledata', async (req, res) => {
  const battleId = req.query.battleid || req.query.battleId || CONFIG.battleId;
  const dataId = req.query.dataid || req.query.dataId || CONFIG.dataId;
  if (!battleId) return res.status(400).json({ success: false, error: 'No battleid available.' });
  if (!dataId) return res.status(400).json({ success: false, error: 'Missing dataid.' });
  try { ok(res, await fetchBattleData(battleId, dataId), { battleId, dataId }); }
  catch (e) { fail(res, e); }
});

/**
 * GET /api/scoreboard — cached, campId 5 filtered, runeMap flattened, timer included
 */
app.get('/api/scoreboard', async (req, res) => {
  const timer = (timerState.phase === 'live' || timerState.countdown === null) ? {
    countdown: 0,
    phase: 'idle',
    activeTeam: 0,
    activeTeamName: '',
  } : {
    countdown: timerState.countdown,
    phase: timerState.phase,
    activeTeam: timerState.activeTeam || 0,
    activeTeamName: timerState.activeTeamName || '',
  };

  if (cache.scoreboard) {
    return res.json({
      success: true,
      battleId: CONFIG.battleId,
      dataId: CONFIG.dataId,
      lastUpdated: cache.lastUpdated,
      fromCache: true,
      timer,
      data: cache.scoreboard,
    });
  }

  const battleId = req.query.battleid || req.query.battleId || CONFIG.battleId;
  const dataId = req.query.dataid || req.query.dataId || CONFIG.dataId;
  if (!battleId) return res.status(400).json({ success: false, error: 'No battleid available. Call /api/refresh first.' });
  if (!dataId) return res.status(400).json({ success: false, error: 'Missing dataid in config.json.' });
  try {
    const raw = await fetchBattleData(battleId, dataId);
    cache.battleData = raw;
    cache.scoreboard = parseScoreboardByTeam(raw);
    cache.lastUpdated = new Date().toISOString();
    res.json({
      success: true,
      battleId,
      dataId,
      lastUpdated: cache.lastUpdated,
      fromCache: false,
      timer,
      data: cache.scoreboard,
    });
  } catch (e) { fail(res, e); }
});

/**
 * GET /api/timer
 */
app.get('/api/timer', (req, res) => {
  if (timerState.phase === 'live' || timerState.countdown === null) {
    return res.json({ countdown: 0, phase: 'idle', activeTeam: 0, activeTeamName: '' });
  }
  res.json({
    countdown: timerState.countdown,
    phase: timerState.phase,
    activeTeam: timerState.activeTeam || 0,
    activeTeamName: timerState.activeTeamName || '',
  });
});

/**
 * GET /api/events               — all events for current battleId
 * GET /api/events/:type         — filtered: item_acquired | kill | death | level_up
 * GET /api/events/battle/:id    — events for a specific battleId
 */
app.get('/api/events/battle/:battleId', (req, res) => {
  const events = getEvents(req.params.battleId);
  ok(res, events, { battleId: req.params.battleId, count: events.length });
});

app.get('/api/events/:type', (req, res) => {
  const battleId = CONFIG.battleId;
  if (!battleId) return res.status(400).json({ success: false, error: 'No battleId in config.' });
  const events = getEvents(battleId).filter(e => e.type === req.params.type);
  ok(res, events, { battleId, type: req.params.type, count: events.length });
});

app.get('/api/events', (req, res) => {
  const battleId = CONFIG.battleId;
  if (!battleId) return res.status(400).json({ success: false, error: 'No battleId in config.' });
  const events = getEvents(battleId);
  ok(res, events, { battleId, count: events.length });
});

app.get('/api/cache/status', (req, res) => {
  res.json({
    success: true,
    hasData: !!cache.scoreboard,
    lastUpdated: cache.lastUpdated,
    battleId: CONFIG.battleId,
    dataId: CONFIG.dataId,
    pollIntervalSeconds: CONFIG.pollInterval || 0,
  });
});

app.get('/api/cache/clear', (req, res) => {
  cache.scoreboard = null;
  cache.battleData = null;
  cache.lastUpdated = null;
  res.json({ success: true, message: 'Cache cleared' });
});

app.post('/api/reset', async (req, res) => {
  try { ok(res, await removeData()); } catch (e) { fail(res, e); }
});

app.get('/api/reset', async (req, res) => {
  try { ok(res, await removeData()); } catch (e) { fail(res, e); }
});

app.get('/api/judge/:region', async (req, res) => {
  const judgeId = CONFIG.judgeIds[req.params.region.toLowerCase()];
  if (!judgeId) return res.status(404).json({ success: false, error: `Unknown region: ${req.params.region}` });
  try { ok(res, await fetchLiveDataSorted(judgeId), { judgeId, region: req.params.region }); }
  catch (e) { fail(res, e); }
});

// ─── RECAP HELPERS ────────────────────────────────────────────────────────────

function parseDraft(postData, battleId) {
  const d = postData?.data?.data || postData?.data || postData;
  const campList = d?.camp_list || [];
  const gameTime = d?.game_time || 0;
  const winCamp = d?.win_camp || null;

  const teams = campList.map(camp => ({
    campId: camp.campid,
    teamName: camp.team_name,
    teamShortName: camp.team_simple_name,
    teamId: camp.team_id,
    winner: camp.campid === winCamp,
    picks: (camp.pick_hero_list || []).map((heroId, i) => ({
      heroId,
      order: (camp.pick_hero_order || [])[i] || null,
    })).sort((a, b) => a.order - b.order),
    bans: (camp.ban_hero_list || []).map((heroId, i) => ({
      heroId,
      order: (camp.ban_hero_order || [])[i] || null,
    })).sort((a, b) => a.order - b.order),
  }));

  return { battleId, gameTime, winCamp, teams };
}

async function getRecentValidGames(count = 5) {
  const threshold = CONFIG.remakeThreshold || 120;
  const judgeId = CONFIG.judgeIds.global;

  // Fetch battle list
  const listUrl = `${CONFIG.servers.battleList}/battlelist/judge?authkey=${CONFIG.authKey}&judgeid=${judgeId}`;
  const listRes = await axios.get(listUrl, { timeout: 8000 });
  const result = listRes.data?.data?.result || listRes.data?.result || [];

  const valid = [];

  for (const entry of result) {
    if (valid.length >= count) break;
    const battleId = String(entry.battleid);

    try {
      const postUrl = `${CONFIG.servers.battleList}/postdata?authkey=${CONFIG.authKey}&battleid=${battleId}`;
      const postRes = await axios.get(postUrl, { timeout: 8000 });
      const gameTime = postRes.data?.data?.data?.game_time || postRes.data?.data?.game_time || 0;

      if (gameTime < threshold) {
        console.log(`⏭  Skipping ${battleId} — remake (${gameTime}s)`);
        continue;
      }

      valid.push({ battleId, reportTime: entry.reporttime, postData: postRes.data });
    } catch (e) {
      console.warn(`⚠  Could not fetch postdata for ${battleId}: ${e.message}`);
    }
  }

  return valid;
}

function compareGames(game1, game2) {
  const draft1 = parseDraft(game1.postData, game1.battleId);
  const draft2 = parseDraft(game2.postData, game2.battleId);

  const annotatedTeams = draft2.teams.map(team2 => {
    const team1 = draft1.teams.find(t => t.teamId === team2.teamId);
    const enemyTeam1 = draft1.teams.find(t => t.teamId !== team2.teamId);

    const team1Picks = team1?.picks.map(p => p.heroId) || [];
    const enemyTeam1Picks = enemyTeam1?.picks.map(p => p.heroId) || [];

    // Check if team switched sides between games
    const sideSwapped = team1 ? team1.campId !== team2.campId : false;

    const annotatedPicks = team2.picks.map(pick => ({
      heroId: pick.heroId,
      order: pick.order,
      repicked: team1Picks.includes(pick.heroId),
      stolen: enemyTeam1Picks.includes(pick.heroId),
    }));

    const annotatedBans = team2.bans.map(ban => ({
      heroId: ban.heroId,
      order: ban.order,
      preventedEnemy: enemyTeam1Picks.includes(ban.heroId),
    }));

    return {
      campId: team2.campId,
      campIdPrevGame: team1?.campId || null,
      sideSwapped,
      teamName: team2.teamName,
      teamShortName: team2.teamShortName,
      teamId: team2.teamId,
      winner: team2.winner,
      picks: annotatedPicks,
      bans: annotatedBans,
    };
  });

  return {
    game1: { battleId: game1.battleId, reportTime: game1.reportTime, draft: draft1 },
    game2: { battleId: game2.battleId, reportTime: game2.reportTime, teams: annotatedTeams },
  };
}

/**
 * GET /api/recap/recent
 * Last N valid (non-remake) games with full draft
 * Query: ?count=5 (default 5)
 */
app.get('/api/recap/recent', async (req, res) => {
  const count = parseInt(req.query.count) || 5;
  try {
    const games = await getRecentValidGames(count);
    const drafts = games.map(g => ({
      battleId: g.battleId,
      reportTime: g.reportTime,
      gameTime: g.postData?.data?.data?.game_time || g.postData?.data?.game_time || 0,
      draft: parseDraft(g.postData, g.battleId),
    }));
    ok(res, drafts, { count: drafts.length });
  } catch (e) {
    fail(res, e);
  }
});

/**
 * GET /api/recap/compare
 * Compares last 2 valid games — flags repicks, stolen heroes, prevented bans
 */
app.get('/api/recap/compare', async (req, res) => {
  try {
    const games = await getRecentValidGames(2);
    if (games.length < 2) {
      return res.status(400).json({ success: false, error: 'Not enough valid games to compare (need at least 2)' });
    }
    // games[0] = most recent, games[1] = one before
    const comparison = compareGames(games[1], games[0]);
    ok(res, comparison);
  } catch (e) {
    fail(res, e);
  }
});

app.get('/api/debug/levelups', (req, res) => {
  const summary = {};
  for (const [level, obs] of Object.entries(expThresholdObservations)) {
    const exps = obs.map(o => o.exp);
    summary[`level_${level}`] = {
      observations: obs,
      min: Math.min(...exps),
      max: Math.max(...exps),
    };
  }
  res.json({ success: true, note: 'exp = total exp at the moment player reached that level', data: summary });
});

app.get('/api/debug/exp', (req, res) => {
  if (!cache.battleData) return res.status(400).json({ success: false, error: 'No cached data. Call /api/gamedata first.' });
  const battle = cache.battleData?.data?.data || cache.battleData?.data || cache.battleData;
  const players = (battle?.camp_list || [])
    .filter(c => c.campid === 1 || c.campid === 2)
    .flatMap(c => (c.player_list || []).map(p => ({
      name: p.name,
      campId: c.campid,
      team: c.team_simple_name,
      level: p.level,
      exp: p.exp,
      level_percent_computed: calcLevelPercent(p.exp || 0, p.level || 0),
      exp_threshold_for_level: EXP_THRESHOLDS[p.level - 1] || null,
      exp_needed_for_next: EXP_PER_LEVEL[p.level - 1] || null,
    })));
  res.json({ success: true, players });
});

app.get('/api/health', (req, res) => {
  res.json({
    success: true,
    status: 'ok',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    judgeIds: CONFIG.judgeIds,
    battleId: CONFIG.battleId,
    polling: !!cache.pollTimer,
    lastUpdated: cache.lastUpdated,
  });
});

// ─── PARSERS ──────────────────────────────────────────────────────────────────

function parseScoreboardByTeam(raw) {
  const battle = raw?.data?.data || raw?.data || raw;
  const campList = (battle?.camp_list || [])
    .filter(camp => camp.campid === 1 || camp.campid === 2);
  const eventList = battle?.event_list || [];
  const gameTime = battle?.game_time || 0;
  const killLordMoneyAdvantage = battle?.kill_lord_money_advantage || 0;

  // Build steal counts per roleid
  const lordSteals = {};
  const turtleSteals = {};

  // Build lord kill tracking per camp
  const lordKills = {}; // campid -> array of game_time

  eventList.forEach(e => {
    if (e.event_type === 'kill_boss' && Array.isArray(e.extra_param) && e.extra_param.includes('steal')) {
      const id = e.killer_id;
      if (!id) return;
      if (e.boss_name === 'lord') {
        lordSteals[id] = (lordSteals[id] || 0) + 1;
      } else if (e.boss_name === 'tortoise') {
        turtleSteals[id] = (turtleSteals[id] || 0) + 1;
      }
    }

    if (e.event_type === 'kill_boss' && e.boss_name === 'lord') {
      const camp = e.killer_camp;
      if (!lordKills[camp]) lordKills[camp] = [];
      lordKills[camp].push(e.game_time);
    }
  });

  // Lord buff duration in seconds
  const LORD_BUFF_DURATION = 120;

  return campList.map((camp) => {
    const campLordKills = lordKills[camp.campid] || [];
    const lordCount = campLordKills.length;
    const lastLordKillTime = lordCount > 0 ? campLordKills[campLordKills.length - 1] : null;
    const buffEndTime = lastLordKillTime !== null ? lastLordKillTime + LORD_BUFF_DURATION : null;
    const lordBuffActive = buffEndTime !== null && gameTime <= buffEndTime;
    const timeRemaining = lordBuffActive ? buffEndTime - gameTime : 0;

    return {
      campId: camp.campid,
      teamName: camp.team_name,
      teamShortName: camp.team_simple_name,
      teamId: camp.team_id,
      score: camp.score,
      kills: camp.score,
      towers: camp.kill_tower,
      lords: camp.kill_lord,
      turtles: camp.kill_tortoise,
      totalGold: camp.total_money,
      lordAdvantage: {
        active: lordBuffActive,
        timeRemaining,
        totalGoldFromLord: lordBuffActive ? killLordMoneyAdvantage : 0,
        lordCount,
        lastLordKillTime,
        lastLordKillTimeFormatted: lastLordKillTime !== null ? fmtTime(lastLordKillTime) : null,
      },
      players: (cache.isDebug ? (camp.player_list || []) : sortPlayersByRoster(camp.player_list || [])).map((p) => ({
      name: p.name,
      heroId: p.heroid,
      position: p.pos,
      level: p.level,
      kills: p.kill_num,
      deaths: p.dead_num,
      assists: p.assist_num,
      gold: p.gold,
      totalDamageDealt: p.total_hurt,
      damageToHeroes: p.total_damage,
      damageToTurrets: p.total_damage_tower,
      healing: p.total_heal,
      items: p.equip_list,
      runeId: p.rune_id,
      runeMap1: p.rune_map?.['1'] || null,
      runeMap2: p.rune_map?.['2'] || null,
      runeMap3: p.rune_map?.['3'] || null,
      xpm: p.xpm,
      controlTimeMs: p.control_time_ms,
      isDead: p.dead,
      lordSteals: lordSteals[p.roleid] || 0,
      turtleSteals: turtleSteals[p.roleid] || 0,
      minionGold: p.gold_map?.['1'] || 0,
      jungleGold: p.gold_map?.['2'] || 0,
      assistGold: p.gold_map?.['3'] || 0,
      killGold: p.gold_map?.['4'] || 0,
      objectiveGold: p.gold_map?.['5'] || 0,
      towerGold: p.gold_map?.['6'] || 0,
      otherGold: p.gold_map?.['9'] || 0,
    })),
  };
  });
}

function parseSummary(raw) {
  if (!raw) return null;
  const battle = raw?.data || raw?.battleData || raw?.battle || raw;
  return {
    matchId: battle?.battleId || battle?.match_id || battle?.id || null,
    status: battle?.status || battle?.battleStatus || null,
    duration: battle?.duration || battle?.battleDuration || null,
    map: battle?.mapId || battle?.map || null,
    mode: battle?.modeId || battle?.mode || null,
    winTeam: battle?.winTeam || battle?.winner || null,
    timestamp: battle?.startTime || battle?.createTime || null,
  };
}

function parseTeams(raw) {
  const battle = raw?.data || raw?.battleData || raw?.battle || raw;
  const players = battle?.playerList || battle?.players || battle?.teamData || [];
  const team1 = [], team2 = [];
  (Array.isArray(players) ? players : []).forEach((p) => {
    const player = {
      name: p?.nickName || p?.name || p?.playerName,
      heroId: p?.heroId || p?.hero_id,
      heroName: p?.heroName || p?.hero_name,
      roleId: p?.roleId || p?.role,
      teamId: p?.teamId || p?.camp,
    };
    if (p?.teamId === 1 || p?.camp === 1) team1.push(player);
    else team2.push(player);
  });
  return { team1, team2 };
}

function parseScoreboard(raw) {
  const battle = raw?.data || raw?.battleData || raw?.battle || raw;
  const players = battle?.playerList || battle?.players || [];
  return (Array.isArray(players) ? players : []).map((p) => ({
    name: p?.nickName || p?.name,
    teamId: p?.teamId || p?.camp,
    heroName: p?.heroName || p?.hero_name,
    kills: p?.killNum || p?.kills || 0,
    deaths: p?.deathNum || p?.deaths || 0,
    assists: p?.assistNum || p?.assists || 0,
    gold: p?.totalMoney || p?.gold || 0,
    damage: p?.totalHurt || p?.damage || 0,
    mvpScore: p?.mvpScore || p?.score || 0,
  }));
}

function parsePostStats(raw) {
  const battle = raw?.data || raw?.battleData || raw?.battle || raw;
  const players = battle?.playerList || battle?.players || [];
  return (Array.isArray(players) ? players : []).map((p) => ({
    name: p?.nickName || p?.name,
    teamId: p?.teamId || p?.camp,
    heroName: p?.heroName || p?.hero_name,
    kills: p?.killNum || p?.kills || 0,
    deaths: p?.deathNum || p?.deaths || 0,
    assists: p?.assistNum || p?.assists || 0,
    gold: p?.totalMoney || p?.gold || 0,
    damage: p?.totalHurt || p?.damage || 0,
    healing: p?.totalHealing || p?.healing || 0,
    turretDamage: p?.turretDamage || 0,
    mvpScore: p?.mvpScore || p?.score || 0,
    items: p?.equipList || p?.items || [],
  }));
}

// ─── GAMEDATA PARSER ──────────────────────────────────────────────────────────

function itemObj(id) {
  return {
    image_Square: `path/to/${id}.png`,
    image_circle: `path/static/item/${id}.png`,
    value: id,
  };
}

function buildEventStats(events) {
  const stats = {};
  const get = id => {
    if (!stats[id]) stats[id] = {
      first_blood: 0, double_kill: 0, triple_kill: 0,
      quadra_kill: 0, penta_kill: 0, legendary: 0,
      kill_lord: 0, kill_tortoise: 0, steal: 0,
    };
    return stats[id];
  };
  (events || []).forEach(e => {
    if (!e.killer_id) return;
    const s = get(e.killer_id);
    const params = Array.isArray(e.extra_param) ? e.extra_param : [];
    if (e.event_type === 'kill_hero') {
      if (params.includes('first_blood')) s.first_blood = 1;
      if (params.includes('double_kill')) s.double_kill++;
      if (params.includes('triple_kill')) s.triple_kill++;
      if (params.includes('quadra_kill')) s.quadra_kill++;
      if (params.includes('penta_kill')) s.penta_kill++;
      if (params.includes('legendary')) s.legendary++;
    }
    if (e.event_type === 'kill_boss') {
      if (e.boss_name === 'lord') s.kill_lord++;
      if (e.boss_name === 'tortoise') s.kill_tortoise++;
      if (params.includes('steal')) s.steal++;
    }
  });
  return stats;
}

const ICON_BASE = 'theapi.dpdns.org/static/icons';
const ZERO_AREA = { end_time: 0, monster_gold: 0, orange_buffer_num: 0, purple_buffer_num: 0 };
const ZERO_LORD_ADV = { begin_time: 0, end_time: 0, exp: 0, gold: 0, tower_hp: 0 };
const asList = v => Array.isArray(v) ? v : (v && typeof v === 'object' ? [v] : []);
const fmtClock = sec => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
const pctOf = (a, b) => (a + b) > 0 ? Math.round(a / (a + b) * 100) : 0;
const sortKeys = o => Object.fromEntries(Object.keys(o).sort().map(k => [k, o[k]]));

function parseGameData(raw) {
  const battle = raw?.data?.data || raw?.data || raw;
  const campList = battle?.camp_list || [];
  const gameTime = Math.max(battle?.game_time || 1, 1);
  const evStats = buildEventStats(battle?.incre_event_list || battle?.event_list);

  // All real players (campid 1 & 2) sorted by pos — used for cross-team rankings
  const realCamps = campList.filter(c => c.campid === 1 || c.campid === 2);
  const allPlayers = realCamps.flatMap(c =>
    cache.isDebug
      ? [...(c.player_list || [])].sort((a, b) => (a.pos || 0) - (b.pos || 0))
      : sortPlayersByRoster(c.player_list || [])
  );

  // Metric arrays across all 10 players
  const gpmArr          = allPlayers.map(p => (p.gold || 0) / (gameTime / 60));
  const kdaArr          = allPlayers.map(p => ((p.kill_num || 0) + (p.assist_num || 0)) / Math.max(p.dead_num || 0, 1));
  const killArr         = allPlayers.map(p => p.kill_num || 0);
  const assistArr       = allPlayers.map(p => p.assist_num || 0);
  const dmgTowerArr     = allPlayers.map(p => p.total_damage_tower || 0);
  const dmgDealtGoldArr = allPlayers.map(p => (p.total_damage || 0) / Math.max(p.gold || 1, 1));
  const dmgTknDeathArr  = allPlayers.map(p => (p.total_hurt || 0) / Math.max(p.dead_num || 0, 1));
  const gm1Arr = allPlayers.map(p => p.gold_map?.['1'] || 0);
  const gm2Arr = allPlayers.map(p => p.gold_map?.['2'] || 0);
  const gm3Arr = allPlayers.map(p => p.gold_map?.['3'] || 0);
  const gm4Arr = allPlayers.map(p => p.gold_map?.['4'] || 0);
  const gm5Arr = allPlayers.map(p => p.gold_map?.['5'] || 0);
  const gm6Arr = allPlayers.map(p => p.gold_map?.['6'] || 0);

  // rank = (value / max) * 100
  const ratioRank = (val, arr) => {
    const max = Math.max(...arr);
    return max === 0 ? 0 : parseFloat((val / max * 100).toFixed(2));
  };

  // ordinal rank descending: 1 = highest value
  const ordRankDesc = (val, arr) => {
    const sorted = [...arr].sort((a, b) => b - a);
    const idx = sorted.indexOf(val);
    return idx === -1 ? 0 : idx + 1;
  };

  // Camp players sorted by pos for goldDiffPlayer matching by seat index
  const campSorted = {};
  realCamps.forEach(c => {
    campSorted[c.campid] = cache.isDebug
      ? [...(c.player_list || [])].sort((a, b) => (a.pos || 0) - (b.pos || 0))
      : sortPlayersByRoster(c.player_list || []);
  });

  const teamAgg = {};
  realCamps.forEach(c => {
    const ps = campSorted[c.campid];
    const sum = f => ps.reduce((t, p) => t + (f(p) || 0), 0);
    teamAgg[c.campid] = {
      dmg: sum(p => p.total_damage), taken: sum(p => p.total_hurt),
      tower: sum(p => p.total_damage_tower), heal: sum(p => p.total_heal),
      kills: sum(p => p.kill_num), assists: sum(p => p.assist_num), deaths: sum(p => p.dead_num),
      passive: sum(p => p.gold_map_passive),
    };
  });
  const moneyOf = id => (realCamps.find(c => c.campid === id)?.total_money) || 0;
  const clock = fmtClock(Math.floor(battle?.game_time || 0));

  const transformedCamps = campList.map(camp => {
    const areaList = asList(camp.enemy_area_get);
    const lordAdvList = asList(camp.kill_lord_advantage);
    const campExtras = {
      enemy_area_get: [...areaList].reverse().find(a => a.end_time < gameTime) || areaList[areaList.length - 1] || ZERO_AREA,
      jungle_stolen: (({ monster_gold, orange_buffer_num, purple_buffer_num }) => ({ monster_gold, orange_buffer_num, purple_buffer_num }))(areaList[areaList.length - 1] || ZERO_AREA),
      kill_lord_advantage: lordAdvList[lordAdvList.length - 1] || ZERO_LORD_ADV,
    };
    if (camp.campid !== 1 && camp.campid !== 2) {
      const { player_list, ...rest } = camp;
      return sortKeys({ ...rest, ...campExtras });
    }
    const agg = teamAgg[camp.campid];
    const oppAgg = teamAgg[camp.campid === 1 ? 2 : 1] || { dmg: 0, taken: 0, tower: 0, heal: 0 };
    const sorted = cache.isDebug
      ? [...(camp.player_list || [])].sort((a, b) => (a.pos || 0) - (b.pos || 0))
      : sortPlayersByRoster(camp.player_list || []);
    const teamTotal = Math.max(camp.total_money || 1, 1);
    const oppId = camp.campid === 1 ? 2 : camp.campid === 2 ? 1 : null;
    const oppPlayers = oppId ? (campSorted[oppId] || []) : [];

    const seats = {};
    sorted.forEach((p, i) => {
      const gpm           = (p.gold || 0) / (gameTime / 60);
      const dmgDealtGold  = (p.total_damage || 0) / Math.max(p.gold || 1, 1);
      const dmgTknDeath   = (p.total_hurt || 0) / Math.max(p.dead_num || 0, 1);
      const health_percent = p.max_health_point > 0 ? Math.round((p.cur_health_point || 0) / p.max_health_point * 100) : 0;
      const mana_percent   = p.max_mana > 0 ? Math.round((p.cur_mana || 0) / p.max_mana * 100) : 0;
      const kda_rate       = ((p.kill_num || 0) + (p.assist_num || 0)) / Math.max(p.dead_num || 0, 1);
      const goldrate       = `${((p.gold || 0) / teamTotal * 100).toFixed(2)}%`;
      const goldk          = `${parseFloat(((p.gold || 0) / 1000).toFixed(2))}k`;
      const goldDiffPlayer = oppPlayers[i] ? (p.gold || 0) - (oppPlayers[i].gold || 0) : 0;
      const oppGold        = oppPlayers[i] ? (oppPlayers[i].gold || 0) : 0;
      const kp             = agg.kills > 0 ? parseFloat((((p.kill_num || 0) + (p.assist_num || 0)) / agg.kills * 100).toFixed(2)) : 0;
      const reviveShow     = (p.revive_left_time || 0) > 0 ? p.revive_left_time + 1 : '';
      const ev             = evStats[p.roleid] || {};
      const ri             = allPlayers.findIndex(q => q.roleid === p.roleid);
      const rosterEntry    = ROSTER.players[String(p.roleid)];
      const rosterRole     = rosterEntry ? (ROSTER_ROLE_FORMAT[rosterEntry.role] || null) : null;

      seats[`seat_${i + 1}`] = {
        ...p,
        role: rosterRole || p.role || '',
        dmg_dealt_gold: parseFloat(dmgDealtGold.toFixed(2)),
        dmg_tkn_death: parseFloat(dmgTknDeath.toFixed(2)),
        emblem_list: p.emblem_list || [1, 2, 3],
        exp_current_target: p.exp_current_target || '0%',
        extra_param: p.extra_param || {
          double_kill:  ev.double_kill  || 0,
          first_blood:  ev.first_blood  || 0,
          goldk,
          gpm: Math.round(gpm),
          herodead:     `${p.heroid || 0}_${p.dead ? 'True' : 'False'}`,
          kda:          `${p.kill_num || 0}/${p.dead_num || 0}/${p.assist_num || 0}`,
          kill_lord:    ev.kill_lord    || 0,
          kill_tortoise:ev.kill_tortoise|| 0,
          legendary:    ev.legendary    || 0,
          namedead:     `${p.name || ''}_${p.dead ? 'True' : 'False'}`,
          penta_kill:   ev.penta_kill   || 0,
          quadra_kill:  ev.quadra_kill  || 0,
          steal:        ev.steal        || 0,
          triple_kill:  ev.triple_kill  || 0,
        },
        goldDiffPlayer: goldDiffPlayer > 0 ? goldDiffPlayer : '',
        goldDiffPlayerPercent: pctOf(p.gold || 0, oppGold),
        gold_map_1: p.gold_map?.['1'] || 0,
        gold_map_2: p.gold_map?.['2'] || 0,
        gold_map_3: p.gold_map?.['3'] || 0,
        gold_map_4: p.gold_map?.['4'] || 0,
        gold_map_5: p.gold_map?.['5'] || 0,
        gold_map_6: p.gold_map?.['6'] || 0,
        gold_map_7: p.gold_map?.['7'] || 0,
        gold_map_8: p.gold_map?.['8'] || 0,
        gold_map_9: p.gold_map?.['9'] || 0,
        gold_map_passive: p.gold_map_passive || 0,
        goldrate,
        health_percent,
        hero_name: p.heroid ? (heroNameMap[p.heroid] || `Hero_${p.heroid}`) : '',
        hit_rate: (Array.isArray(p.hit_rate) && p.hit_rate.length ? p.hit_rate : [{}, {}]).map(h => ({
          cast_times: h.cast_times || 0,
          hit_percentage: h.cast_times > 0 ? Math.round((h.hit_times || 0) / h.cast_times * 100) : 0,
          hit_times: h.hit_times || 0,
          skill_name: h.skill_name || 'Unknown',
          skillid: String(h.skillid || '0'),
        })),
        core_item: p.core_item || { difference: 0, fastestTime: 0, item_1: 0, item_2: 0, item_3: 0, status: 'building', time: 0 },
        first_item: p.first_item || { build_rate: 0, difference: 0, fastestTime: 0, item: 0, status: 'not_built', time: 0 },
        kp,
        sky_piercer_stack: p.sky_piercer_stack || { active: false, dead: 0, kill: 0, stack: 0 },
        smooth_revive_countdown_timer: reviveShow === '' ? 0 : reviveShow,
        kda_rate: parseFloat(kda_rate.toFixed(4)),
        last_emblem: p.last_emblem || [],
        level_eta: p.level_eta || '',
        level_percent: calcLevelPercent(p.exp || 0, p.level || 0),
        mana_percent,
        rank_assist:              ri >= 0 ? ratioRank(assistArr[ri],       assistArr)       : 0,
        rank_damage_tower:        ri >= 0 ? ratioRank(dmgTowerArr[ri],     dmgTowerArr)     : 0,
        rank_dmg_dealt_gold:      ri >= 0 ? ratioRank(dmgDealtGoldArr[ri], dmgDealtGoldArr) : 0,
        rank_dmg_dealt_tkn_death: ri >= 0 ? ratioRank(dmgTknDeathArr[ri],  dmgTknDeathArr)  : 0,
        rank_gold_map_1: ri >= 0 ? ordRankDesc(gm1Arr[ri], gm1Arr) : 0,
        rank_gold_map_2: ri >= 0 ? ordRankDesc(gm2Arr[ri], gm2Arr) : 0,
        rank_gold_map_3: ri >= 0 ? ordRankDesc(gm3Arr[ri], gm3Arr) : 0,
        rank_gold_map_4: ri >= 0 ? ordRankDesc(gm4Arr[ri], gm4Arr) : 0,
        rank_gold_map_5: ri >= 0 ? ordRankDesc(gm5Arr[ri], gm5Arr) : 0,
        rank_gold_map_6: ri >= 0 ? ordRankDesc(gm6Arr[ri], gm6Arr) : 0,
        rank_gpm:  ri >= 0 ? ratioRank(gpmArr[ri],  gpmArr)  : 0,
        rank_kda:  ri >= 0 ? ratioRank(kdaArr[ri],  kdaArr)  : 0,
        rank_kill: ri >= 0 ? ratioRank(killArr[ri], killArr) : 0,
        revive_left_time_show: reviveShow,
        roaming_type: p.roaming_type || 'None',
        rune_map_1: p.rune_map?.['1'] || 0,
        rune_map_2: p.rune_map?.['2'] || 0,
        rune_map_3: p.rune_map?.['3'] || 0,
        ultimate_ready: (p.level >= 4 && (p.major_left_time || 0) === 0) ? 'true' : 'false',
        equip_list: (p.equip_list || []).map(id =>
          typeof id === 'object' ? id : itemObj(id)
        ),
      };
    });

    const { player_list, ...campWithoutPlayers } = camp;
    const total = camp.total_money || 0;
    const lead = total - moneyOf(camp.campid === 1 ? 2 : 1);
    const gdKey = camp.campid === 1 ? 'golddiffLeft' : 'golddiffRight';
    const kpVals = Object.values(seats).map(x => x.kp);
    const gameMin = gameTime / 60;
    const hasResult = (battle?.win_camp || 0) > 0;
    return sortKeys({
      ...campWithoutPlayers,
      ...campExtras,
      ...seats,
      blessing_gold: agg.passive,
      [gdKey]: lead > 0
        ? { image: `${ICON_BASE}/gold icon.png`, value: `+${parseFloat((lead / 1000).toFixed(2))}k` }
        : { image: `${ICON_BASE}/0.png`, value: ' ' },
      game_time: clock,
      // No upstream source for historical first-blood/tower/turtle/lord rates — placeholders
      firstBloodRate: '0.00%', firstEvolveLordRate: '0.00%', firstEvolveLordWinrate: '0.00%',
      firstInnerTowerRate: '0.00%', firstInnerTowerWinrate: '0.00%', firstLordRate: '0.00%',
      firstTowerRate: '0.00%', firstTowerWinrate: '0.00%', firstTurtleRate: '0.00%',
      firstTurtleWinrate: '0.00%', firtLordWinrate: '0.00%',
      kill_turtle_advantage: camp.kill_turtle_advantage || {
        current_gold: total, kill_turtle: camp.kill_tortoise || 0,
        previous_gold: total, previous_turtle: camp.kill_tortoise || 0, turtle_gold_advantage: 0,
      },
      result: hasResult ? (battle.win_camp === camp.campid ? 'win' : 'lose') : '',
      team_dmg_tkn_d: agg.taken / 2,
      team_dpm: parseFloat((agg.dmg / gameMin).toFixed(2)),
      team_gpm: parseFloat((total / gameMin).toFixed(2)),
      team_kda: parseFloat(((agg.kills + agg.assists) / Math.max(agg.deaths, 1)).toFixed(2)),
      team_kp: kpVals.length ? parseFloat((kpVals.reduce((a, b) => a + b, 0) / kpVals.length).toFixed(2)) : 0,
      team_total_damage_dealt: agg.dmg,
      team_total_damage_percent: pctOf(agg.dmg, oppAgg.dmg),
      team_total_damage_taken: agg.taken,
      team_total_damage_taken_percent: pctOf(agg.taken, oppAgg.taken),
      team_total_damage_tower_percent: pctOf(agg.tower, oppAgg.tower),
      team_total_heal: agg.heal,
      team_total_heal_percent: pctOf(agg.heal, oppAgg.heal),
      team_total_tower_damage: agg.tower,
      total_money_k: `${(total / 1000).toFixed(2)}k`,
    });
  });

  return {
    code: raw?.code ?? 0,
    data: (({ incre_event_list, ...b }) => ({
      ...b,
      camp_list: transformedCamps,
      map_name: b.map_name || CONFIG.mapName || '',
      matchCnt: b.matchCnt || CONFIG.matchCnt || '',
    }))(battle),
    dataid: raw?.dataid ?? battle?.dataid ?? CONFIG.dataId,
    message: raw?.message || 'success',
  };
}

/**
 * GET /api/gamedata — full battle data in sub-info_sample format
 */
app.get('/api/gamedata', async (req, res) => {
  if (cache.battleData) {
    return res.json(parseGameData(cache.battleData));
  }

  const battleId = req.query.battleid || req.query.battleId || CONFIG.battleId;
  const dataId = req.query.dataid || req.query.dataId || CONFIG.dataId;
  if (!battleId) return res.status(400).json({ success: false, error: 'No battleId. Call /api/refresh first.' });
  if (!dataId) return res.status(400).json({ success: false, error: 'Missing dataId in config.json.' });

  try {
    const raw = await fetchBattleData(battleId, dataId);
    res.json(parseGameData(raw));
  } catch (e) {
    fail(res, e);
  }
});

function titleCaseRole(role) {
  if (!role) return 'Unknown';
  return role.toLowerCase().split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

// Replicates theapi.dpdns.org/sql/draft-info-only/ shape.
// Hero ban/pick/win history (banCnt, banRate, bpCnt, contentionRate, pickCnt,
// pickRate, winCnt, winRate) isn't tracked anywhere in this project — those
// come back as 0 placeholders until a stats source is wired in.
function parseDraftInfo(raw) {
  const battle = raw?.data?.data || raw?.data || raw;
  const realCamps = (battle?.camp_list || []).filter(c => c.campid === 1 || c.campid === 2);
  const stateTime = battle?.state_left_time || 0;

  // No draft data published yet (between games) — theapi.dpdns.org omits camp_list entirely here.
  if (realCamps.length === 0) {
    return { BattleID: battle?.battleid || '', phase: 'loading', state_time: stateTime, success: true };
  }

  const allPlayers = realCamps.flatMap(c => c.player_list || []);
  const phase = allPlayers.some(p => p.banning) ? 'ban'
    : allPlayers.some(p => p.picking) ? 'pick'
    : 'loading';

  const camp_list = realCamps.map(camp => {
    const players = camp.player_list || [];
    const activeSeat = players.find(p => p.banning || p.picking);
    const state = activeSeat?.banning ? 'banning' : activeSeat?.picking ? 'picking' : 'waiting';
    const sequence_order = activeSeat ? (activeSeat.banning ? (activeSeat.ban_order || 0) : (activeSeat.pick_order || 0)) : 0;

    return {
      adjust: camp.adjust || '',
      coach_in: camp.coach_in || 'Unknown',
      phase_time: stateTime,
      sequence_order,
      state,
      team_name: camp.team_name || '',
      team_name_simple: camp.team_simple_name || camp.team_name_simple || '',
      player_list: players.map(p => {
        const rosterEntry = ROSTER.players[String(p.roleid)];
        const role = rosterEntry ? titleCaseRole(rosterEntry.role) : 'Unknown';
        const hasBan = (p.ban_heroid || 0) > 0;

        return {
          Buffstatus: p.buffstatus || 'NONE',
          banCnt: 0,
          banRate: 0,
          ban_heroid: p.ban_heroid || 0,
          ban_order: p.ban_order || 0,
          banning: p.banning || false,
          banning_status: p.banning ? 'banning' : hasBan ? 'done_ban' : 'empty',
          bpCnt: 0,
          campid: p.campid,
          contentionRate: 0,
          hero_name: p.heroid ? (heroNameMap[p.heroid] || '') : '',
          heroid: p.heroid || 0,
          lossCnt: 0,
          name: p.name || '',
          pickCnt: 0,
          pickRate: 0,
          pick_order: p.pick_order || 0,
          picking: p.picking || false,
          role,
          winCnt: 0,
          winRate: 0,
        };
      }),
    };
  });

  return {
    BattleID: battle?.battleid || '',
    camp_list,
    phase,
    state_time: stateTime,
    success: true,
  };
}

/**
 * GET /api/draft-info — pick/ban draft state, replicating theapi.dpdns.org/sql/draft-info-only/
 */
app.get('/api/draft-info', async (req, res) => {
  if (cache.battleData) {
    return res.json(parseDraftInfo(cache.battleData));
  }

  const battleId = req.query.battleid || req.query.battleId || CONFIG.battleId;
  const dataId = req.query.dataid || req.query.dataId || CONFIG.dataId;
  if (!battleId) return res.status(400).json({ success: false, error: 'No battleId. Call /api/refresh first.' });
  if (!dataId) return res.status(400).json({ success: false, error: 'Missing dataId in config.json.' });

  try {
    const raw = await fetchBattleData(battleId, dataId);
    res.json(parseDraftInfo(raw));
  } catch (e) {
    fail(res, e);
  }
});

// ─── START ────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || CONFIG.port || 3000; // Render sets PORT

async function startServer() {
  try {
    const res = await axios.get('https://royal-rain-9cbc.andrewjames-s.workers.dev', {
      headers: { 'X-Access-Token': 'Mineski1' }
    });
    CONFIG.authKey = res.data.authKey;
    console.log('🔑 Auth key loaded from remote.');
  } catch (e) {
    console.error('❌ Could not fetch remote auth key. Shutting down.');
    process.exit(1);
  }

  venueLoop();

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`\n🎮 MLBB Proxy Server running on http://localhost:${PORT}`);
    console.log(`🌐 Network Dashboard: http://${currentIP}:${PORT}/dashboard.html`);
    console.log(`🌐 Network API Dash:  http://${currentIP}:${PORT}/apidashboard.html`);
    console.log(`\nKey Endpoints:`);
    console.log(`  GET  /api/recap/recent         ← last 5 valid games with draft`);
    console.log(`  GET  /api/recap/compare        ← compare last 2 games (steals, bans, repicks)`);
    console.log(`  GET  /api/refresh              ← call when new match starts`);
    console.log(`  GET  /api/scoreboard           ← cached scoreboard for graphics engine`);
    console.log(`  GET  /api/draft-info           ← pick/ban draft state (theapi.dpdns.org shape)`);
    console.log(`  GET  /api/timer                ← draft/start countdown timer`);
    console.log(`  GET  /api/events               ← all events for current battle`);
    console.log(`  GET  /api/events/item_acquired ← item events only`);
    console.log(`  GET  /api/events/kill          ← kill events only`);
    console.log(`  GET  /api/events/death         ← death events only`);
    console.log(`  GET  /api/events/level_up      ← level up events only`);
    console.log(`  GET  /api/events/battle/:id    ← events for a specific battleId`);
    console.log(`  GET  /api/battledata           ← raw API data`);
    console.log(`  GET  /api/postdata             ← post-match data`);
    console.log(`  GET  /api/cache/status         ← cache info`);
    console.log(`  GET  /api/cache/clear          ← force clear cache`);
    console.log(`  GET  /api/health               ← server health`);

    if (CONFIG.battleId && CONFIG.dataId) {
      startPolling(CONFIG.pollInterval || 10);
    } else {
      console.log(`\n⚠  No battleId/dataId in config.json — hit /api/refresh to start polling`);
    }
  });
}

startServer();