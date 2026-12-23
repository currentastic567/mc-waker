const http = require('http');
const https = require('https');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_SECRET = process.env.ADMIN_SECRET || process.env.ADMIN_PASS || 'gemini56';
const TARGET_REPO = process.env.TARGET_REPO || 'currentastic567/mc-8gb-server-v2';
const SERVER_NAME = process.env.SERVER_NAME || 'CORNEA SMP';
const PUBLIC_DOMAIN = process.env.PUBLIC_DOMAIN || '';
const IDLE_STOP_MS = 15 * 60 * 1000;
const MONTHLY_LIMIT_SEC = 60 * 3600;
const GH_API = 'https://api.github.com';

const ACCOUNTS = [
  { id: 'acc1', name: 'Account 1 (currentastic567)', user: 'currentastic567', token: process.env.GH_TOKEN_1 || process.env.GH_TOKEN || '' },
  { id: 'acc2', name: 'Account 2 (CURRENTASTIC56)', user: 'CURRENTASTIC56', token: process.env.GH_TOKEN_2 || '' },
  { id: 'acc3', name: 'Account 3', user: 'account3', token: process.env.GH_TOKEN_3 || '' },
].filter((a) => a.token && a.token.trim());

const quotaState = {};
for (const a of ACCOUNTS) {
  const envHrs = parseFloat(process.env[`QUOTA_${a.id.toUpperCase()}_HOURS`] || '60');
  quotaState[a.id] = {
    id: a.id,
    name: a.name,
    user: a.user,
    limitSec: MONTHLY_LIMIT_SEC,
    remainingSec: Math.max(0, Math.round((isNaN(envHrs) ? 60 : envHrs) * 3600)),
    lastTickMs: Date.now(),
  };
}
if (!quotaState.acc1) {
  quotaState.acc1 = { id: 'acc1', name: 'Account 1 (currentastic567)', user: 'currentastic567', limitSec: MONTHLY_LIMIT_SEC, remainingSec: MONTHLY_LIMIT_SEC, lastTickMs: Date.now() };
}
if (!quotaState.acc2) {
  quotaState.acc2 = { id: 'acc2', name: 'Account 2 (CURRENTASTIC56)', user: 'CURRENTASTIC56', limitSec: MONTHLY_LIMIT_SEC, remainingSec: MONTHLY_LIMIT_SEC, lastTickMs: Date.now() };
}

let state = {
  name: SERVER_NAME,
  publicDomain: PUBLIC_DOMAIN,
  addr: 'sleeping',
  ts: 'offline',
  state: 'sleeping',
  players: 0,
  playerList: [],
  knownPlayers: [],
  ops: [],
  whitelist: [],
  bannedPlayers: [],
  bannedIps: [],
  worlds: ['world', 'lobby', 'world_nether', 'world_the_end'],
  plugins: [],
  configs: [],
  account: 'Account 1 (currentastic567)',
  accountId: 'acc1',
  codespace: '',
  uptimeSeconds: 0,
  memUsedMb: 0,
  memTotalMb: 7942,
  liveLogs: '',
  logFiles: [],
  lastHeartbeat: 0,
  lastWakeMsg: '',
  idleRemainingSec: 900,
};

let pendingTasks = [];
const taskResults = new Map();
let zeroPlayersSince = null;

function checkAuth(req) {
  const s = (req.headers['x-admin-secret'] || req.headers['x-admin-pass'] || '').toString().trim();
  return s === ADMIN_SECRET;
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 2e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
  });
}

function httpsJson(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: opts.method || 'GET',
      headers: Object.assign({ 'User-Agent': 'cornea-mc-waker', Accept: 'application/vnd.github+json' }, opts.headers || {}),
    }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(body || '{}') }); }
        catch { resolve({ status: res.statusCode, data: body }); }
      });
    });
    req.on('error', reject);
    if (opts.body) req.write(typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body));
    req.end();
  });
}

function queueTask(action, payload = {}, timeoutMs = 22000) {
  return new Promise((resolve) => {
    const id = crypto.randomBytes(6).toString('hex');
    pendingTasks.push(Object.assign({ id, action }, payload));
    const start = Date.now();
    const iv = setInterval(() => {
      if (taskResults.has(id)) {
        clearInterval(iv);
        const r = taskResults.get(id);
        taskResults.delete(id);
        return resolve(r);
      }
      if (Date.now() - start > timeoutMs) {
        clearInterval(iv);
        return resolve({ ok: false, output: 'Timed out waiting for Codespace agent (is the server online?)' });
      }
    }, 300);
  });
}

async function triggerWakeAll() {
  if (!ACCOUNTS.length) {
    state.lastWakeMsg = 'No GH_TOKEN_* configured on Render.';
    return state.lastWakeMsg;
  }
  for (const acc of ACCOUNTS) {
    try {
      const headers = { Authorization: `Bearer ${acc.token.trim()}` };
      const list = await httpsJson(`${GH_API}/user/codespaces`, { headers });
      const spaces = (list.data && list.data.codespaces) || [];
      const matching = spaces
        .filter((c) => c.repository && c.repository.full_name && c.repository.full_name.toLowerCase() === TARGET_REPO.toLowerCase())
        .sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
      const target = matching[0];
      if (!target) continue;
      if (target.state === 'Available') {
        state.codespace = target.name;
        state.account = acc.name;
        state.accountId = acc.id;
        state.lastWakeMsg = `${acc.name} (${target.name}) is already running.`;
        return state.lastWakeMsg;
      }
      if (target.state === 'Shutdown') {
        const res = await httpsJson(`${GH_API}/user/codespaces/${target.name}/start`, { method: 'POST', headers });
        if (res.status >= 200 && res.status < 300) {
          state.state = 'booting';
          state.codespace = target.name;
          state.account = acc.name;
          state.accountId = acc.id;
          state.lastWakeMsg = `Waking ${acc.name} (${target.name})...`;
          return state.lastWakeMsg;
        }
      }
    } catch {}
  }
  state.lastWakeMsg = 'Could not wake any Codespace (may still be shutting down — wait 30s and retry).';
  return state.lastWakeMsg;
}

async function stopAllCodespaces(reason = 'manual') {
  try { queueTask('stop', {}, 2500); } catch {}
  const stopped = [];
  for (const acc of ACCOUNTS) {
    try {
      const headers = { Authorization: `Bearer ${acc.token.trim()}` };
      const list = await httpsJson(`${GH_API}/user/codespaces`, { headers });
      const spaces = (list.data && list.data.codespaces) || [];
      const targets = spaces.filter(
        (c) => c.repository && c.repository.full_name && c.repository.full_name.toLowerCase() === TARGET_REPO.toLowerCase() && c.state !== 'Shutdown'
      );
      for (const cs of targets) {
        const res = await httpsJson(`${GH_API}/user/codespaces/${cs.name}/stop`, { method: 'POST', headers });
        if (res.status >= 200 && res.status < 300) stopped.push(`${acc.name} (${cs.name})`);
      }
    } catch {}
  }
  state.state = 'sleeping';
  state.addr = 'sleeping';
  state.players = 0;
  state.playerList = [];
  state.uptimeSeconds = 0;
  zeroPlayersSince = null;
  state.lastWakeMsg = stopped.length ? `Stopped (${reason}): ${stopped.join(', ')}` : 'All Codespaces already stopped.';
  return state.lastWakeMsg;
}

setInterval(() => {
  const now = Date.now();
  const hbAge = state.lastHeartbeat ? now - state.lastHeartbeat : 999999;

  if ((state.state === 'online' || state.state === 'booting') && state.lastHeartbeat && hbAge > 90000) {
    state.state = 'sleeping';
    state.addr = 'sleeping';
    state.uptimeSeconds = 0;
    state.players = 0;
    state.playerList = [];
    zeroPlayersSince = null;
  }

  if (state.state === 'online' || state.state === 'booting') {
    const q = quotaState[state.accountId] || quotaState.acc1;
    if (q && q.remainingSec > 0) q.remainingSec = Math.max(0, q.remainingSec - 1);
  }

  if (state.state === 'online' && state.players === 0) {
    if (!zeroPlayersSince) zeroPlayersSince = now;
    const elapsed = now - zeroPlayersSince;
    state.idleRemainingSec = Math.max(0, Math.round((IDLE_STOP_MS - elapsed) / 1000));
    if (elapsed >= IDLE_STOP_MS) {
      zeroPlayersSince = null;
      stopAllCodespaces('15-min idle auto-stop');
    }
  } else {
    zeroPlayersSince = null;
    state.idleRemainingSec = 900;
  }
}, 1000);

function detectAccountFromBody(body) {
  const raw = `${body.account || ''} ${body.codespace || ''}`.toLowerCase();
  if (raw.includes('fluffy') || (raw.includes('currentastic56') && !raw.includes('567'))) {
    return { id: 'acc2', name: 'Account 2 (CURRENTASTIC56)' };
  }
  return { id: state.accountId || 'acc1', name: state.account || 'Account 1 (currentastic567)' };
}

function renderPublicHtml() {
  const online = state.state === 'online';
  const booting = state.state === 'booting';
  const badgeColor = online ? '#22c55e' : booting ? '#f59e0b' : '#64748b';
  const badgeText = online ? 'ONLINE • Purpur 1.21.1' : booting ? 'STARTING SERVER...' : 'OFFLINE / SLEEPING';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<meta http-equiv="refresh" content="10"/><title>${SERVER_NAME} — Live Server</title>
<style>*{box-sizing:border-box;font-family:Inter,system-ui,-apple-system,sans-serif}body{margin:0;min-height:100vh;background:radial-gradient(circle at top,#1b2434,#0b0f17);color:#e5e7eb;display:flex;align-items:center;justify-content:center;padding:20px}
.card{width:100%;max-width:560px;background:#131a26;border:1px solid #243045;border-radius:18px;padding:28px;box-shadow:0 24px 60px rgba(0,0,0,.55)}
.title{font-size:28px;font-weight:800;margin:0 0 6px;color:#fff}.sub{color:#94a3b8;font-size:14px;margin:0 0 18px}
.badge{display:inline-flex;align-items:center;gap:8px;padding:6px 14px;border-radius:999px;font-weight:700;font-size:13px;background:${badgeColor}22;color:${badgeColor};border:1px solid ${badgeColor}55;margin-bottom:20px}
.dot{width:9px;height:9px;border-radius:50%;background:${badgeColor}}.box{background:#0d131d;border:1px solid #1f2b3e;border-radius:12px;padding:14px;margin-bottom:12px}
.lbl{font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:#94a3b8;margin-bottom:6px}.row{display:flex;gap:8px;align-items:center;justify-content:space-between}
code{font-family:ui-monospace,Menlo,monospace;font-size:14px;color:#38bdf8;word-break:break-all}
button{background:#2563eb;color:#fff;border:0;border-radius:8px;padding:8px 14px;font-weight:600;cursor:pointer}button:hover{background:#1d4ed8}
.meta{display:flex;justify-content:space-between;align-items:center;font-size:13px;color:#94a3b8;margin-top:16px;padding-top:14px;border-top:1px solid #1f2b3e}
a{color:#38bdf8;text-decoration:none;font-weight:600}</style></head><body>
<div class="card"><h1 class="title">${SERVER_NAME}</h1><p class="sub">8GB Purpur 1.21.1 • Cracked + Java &amp; Bedrock (GeyserMC) • Lobby Login</p>
<div class="badge"><span class="dot"></span>${badgeText}</div>
<div class="box"><div class="lbl">Live Public Java IP (Asia • No App Needed)</div><div class="row"><code id="pub">${state.addr}</code><button onclick="navigator.clipboard.writeText(document.getElementById('pub').innerText);this.innerText='Copied!'">Copy</button></div></div>
<div class="box"><div class="lbl">Private Tailscale IP (Tailscale App Required)</div><div class="row"><code id="ts">${state.ts}</code><button onclick="navigator.clipboard.writeText(document.getElementById('ts').innerText);this.innerText='Copied!'">Copy</button></div></div>
<div class="meta"><span>Players: <b style="color:#fff">${state.players}/55</b> • ${state.account}</span><a href="/admin">Open Admin Panel →</a></div></div></body></html>`;
}

function renderAdminHtml() {
  return String.raw`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${SERVER_NAME} — Aternos Control Panel</title>
<style>
:root{--bg:#0b0f17;--sidebar:#101622;--card:#141c2b;--card2:#0e1420;--border:#223047;--text:#e5e7eb;--muted:#94a3b8;--green:#22c55e;--blue:#3b82f6;--amber:#f59e0b;--red:#ef4444;--cyan:#38bdf8}
*{box-sizing:border-box;font-family:Inter,system-ui,-apple-system,sans-serif}
body{margin:0;background:var(--bg);color:var(--text);min-height:100vh;display:flex;overflow-x:hidden}
.sidebar{width:236px;background:var(--sidebar);border-right:1px solid var(--border);display:flex;flex-direction:column;padding:18px 12px;position:fixed;top:0;bottom:0;left:0;z-index:20;transition:transform .25s ease}
.brand{display:flex;align-items:center;gap:10px;padding:6px 10px 18px;border-bottom:1px solid var(--border);margin-bottom:12px}
.brand-dot{width:12px;height:12px;border-radius:4px;background:linear-gradient(135deg,#22c55e,#38bdf8);box-shadow:0 0 14px #22c55e66}
.brand h1{font-size:17px;margin:0;font-weight:800;letter-spacing:.4px}
.nav-item{display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:10px;color:var(--muted);cursor:pointer;font-size:14px;font-weight:600;transition:all .15s ease;margin-bottom:4px;border:1px solid transparent}
.nav-item:hover{background:#192335;color:#fff}
.nav-item.active{background:linear-gradient(90deg,#2563eb28,#38bdf814);color:#fff;border-color:#3b82f655}
.main{margin-left:236px;flex:1;padding:24px 28px;max-width:1300px;width:100%}
.topbar{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;margin-bottom:22px}
.pill{display:inline-flex;align-items:center;gap:8px;padding:7px 14px;border-radius:999px;font-weight:700;font-size:12px;border:1px solid var(--border);background:var(--card)}
.pill.online{color:var(--green);border-color:#22c55e55;background:#22c55e18}
.pill.booting{color:var(--amber);border-color:#f59e0b55;background:#f59e0b18}
.pill.sleeping{color:var(--muted)}
.dot{width:8px;height:8px;border-radius:50%;background:currentColor}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:14px;margin-bottom:18px}
.card{background:var(--card);border:1px solid var(--border);border-radius:14px;padding:18px;box-shadow:0 10px 30px rgba(0,0,0,.22)}
.card h3{margin:0 0 12px;font-size:14px;color:var(--muted);text-transform:uppercase;letter-spacing:.06em}
.big{font-size:24px;font-weight:800;font-variant-numeric:tabular-nums;color:#fff}
.sub{font-size:12px;color:var(--muted);margin-top:4px}
.bar{height:8px;border-radius:999px;background:#1e293b;overflow:hidden;margin-top:10px}
.bar>div{height:100%;border-radius:999px;transition:width .4s ease}
.btn{border:0;border-radius:10px;padding:10px 16px;font-weight:700;font-size:13px;cursor:pointer;color:#fff;display:inline-flex;align-items:center;gap:6px;transition:transform .1s,opacity .15s}
.btn:active{transform:scale(.97)}.btn:hover{opacity:.92}
.btn.green{background:linear-gradient(135deg,#16a34a,#22c55e)}
.btn.amber{background:linear-gradient(135deg,#d97706,#f59e0b)}
.btn.red{background:linear-gradient(135deg,#dc2626,#ef4444)}
.btn.blue{background:linear-gradient(135deg,#2563eb,#3b82f6)}
.btn.ghost{background:#1e293b;color:#e2e8f0;border:1px solid var(--border)}
.btn.sm{padding:6px 10px;font-size:12px;border-radius:8px}
.row{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
.tab{display:none;animation:fade .18s ease}.tab.active{display:block}
@keyframes fade{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}
.ip-box{background:var(--card2);border:1px solid var(--border);border-radius:12px;padding:12px 14px;display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:10px}
code{font-family:ui-monospace,Menlo,monospace;color:var(--cyan);font-size:13px;word-break:break-all}
.term{background:#070b12;border:1px solid var(--border);border-radius:12px;padding:14px;height:420px;overflow-y:auto;font-family:ui-monospace,Menlo,monospace;font-size:12px;line-height:1.5;white-space:pre-wrap;color:#cbd5e1}
input,select,textarea{background:var(--card2);border:1px solid var(--border);color:#fff;border-radius:10px;padding:9px 12px;font-size:13px;outline:none}
input:focus,select:focus,textarea:focus{border-color:var(--blue)}
.subtabs{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:14px}
.subtab{padding:7px 14px;border-radius:999px;background:var(--card2);border:1px solid var(--border);color:var(--muted);font-size:12px;font-weight:700;cursor:pointer}
.subtab.active{background:var(--blue);color:#fff;border-color:var(--blue)}
.p-card{display:flex;align-items:center;justify-content:space-between;gap:12px;background:var(--card2);border:1px solid var(--border);border-radius:12px;padding:12px 14px;margin-bottom:8px;transition:border-color .15s}
.p-card:hover{border-color:#3b82f688}
.p-left{display:flex;align-items:center;gap:12px}
.avatar{width:38px;height:38px;border-radius:8px;background:linear-gradient(135deg,#2563eb,#38bdf8);color:#fff;font-weight:800;font-size:16px;display:flex;align-items:center;justify-content:center}
.tag{font-size:10px;font-weight:800;padding:2px 7px;border-radius:999px;text-transform:uppercase}
.tag.on{background:#22c55e22;color:#4ade80}.tag.off{background:#64748b22;color:#94a3b8}.tag.op{background:#f59e0b22;color:#fbbf24}.tag.ban{background:#ef444422;color:#f87171}
.modal-bg{position:fixed;inset:0;background:rgba(0,0,0,.72);backdrop-filter:blur(4px);display:none;align-items:center;justify-content:center;z-index:50;padding:16px}
.modal-bg.open{display:flex}
.modal{background:var(--card);border:1px solid var(--border);border-radius:16px;max-width:760px;width:100%;max-height:90vh;overflow-y:auto;padding:22px}
.inv-grid{display:grid;grid-template-columns:repeat(9,1fr);gap:6px;margin-top:8px}
.slot{background:#0b111c;border:1px solid #26354d;border-radius:8px;padding:6px 4px;min-height:54px;display:flex;flex-direction:column;justify-content:space-between;align-items:center;text-align:center;font-size:10px;color:#cbd5e1;position:relative}
.slot.filled{border-color:#38bdf866;background:#132036}
.slot .cnt{position:absolute;bottom:3px;right:5px;font-weight:800;color:#fbbf24;font-size:10px}
.toast{position:fixed;bottom:20px;right:20px;background:#1e293b;border:1px solid #38bdf866;color:#fff;padding:12px 16px;border-radius:12px;font-size:13px;font-weight:600;box-shadow:0 12px 32px rgba(0,0,0,.5);display:none;z-index:80}
.opt-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}
.opt-item{background:var(--card2);border:1px solid var(--border);border-radius:10px;padding:12px;display:flex;flex-direction:column;gap:6px}
.lock-screen{position:fixed;inset:0;background:var(--bg);z-index:90;display:flex;align-items:center;justify-content:center;padding:20px}
@media(max-width:860px){.sidebar{transform:translateX(-100%)}.sidebar.open{transform:none}.main{margin-left:0;padding:16px}.inv-grid{grid-template-columns:repeat(5,1fr)}}
</style></head><body>

<div id="lockScreen" class="lock-screen">
  <div class="card" style="max-width:380px;width:100%">
    <h2 style="margin:0 0 8px">${SERVER_NAME} Admin</h2>
    <p class="sub" style="margin-bottom:14px">Enter your Admin Secret to unlock the Aternos-grade panel.</p>
    <input id="secretIn" type="password" value="gemini56" placeholder="Admin Secret" style="width:100%;margin-bottom:12px"/>
    <button class="btn blue" style="width:100%;justify-content:center" onclick="unlock()">Unlock Panel</button>
  </div>
</div>

<aside class="sidebar" id="sidebar">
  <div class="brand"><div class="brand-dot"></div><h1>${SERVER_NAME}</h1></div>
  <div class="nav-item active" onclick="showTab('server',this)">⚡ Server</div>
  <div class="nav-item" onclick="showTab('players',this)">👥 Players</div>
  <div class="nav-item" onclick="showTab('console',this)">💻 Console</div>
  <div class="nav-item" onclick="showTab('log',this)">📜 Log</div>
  <div class="nav-item" onclick="showTab('worlds',this)">🌍 Worlds</div>
  <div class="nav-item" onclick="showTab('options',this)">⚙️ Options</div>
  <div class="nav-item" onclick="showTab('plugins',this)">🧩 Plugins</div>
  <div class="nav-item" onclick="showTab('files',this)">📁 Files</div>
  <div class="nav-item" onclick="showTab('accounts',this)">🔋 Accounts &amp; Quota</div>
</aside>

<main class="main">
  <div class="topbar">
    <div class="row">
      <button class="btn ghost sm" onclick="document.getElementById('sidebar').classList.toggle('open')">☰</button>
      <span id="statusPill" class="pill sleeping"><span class="dot"></span><span id="statusText">LOADING...</span></span>
      <span id="activeAccPill" class="pill">Account 1</span>
    </div>
    <div class="row">
      <button class="btn green sm" onclick="act('/api/start')">▶ Start</button>
      <button class="btn amber sm" onclick="act('/api/restart')">↻ Restart</button>
      <button class="btn red sm" onclick="act('/api/stop')">⏹ Stop Codespace</button>
    </div>
  </div>

  <section id="tab-server" class="tab active">
    <div class="grid">
      <div class="card">
        <h3>Live Uptime</h3>
        <div class="big" id="uptimeClock">00h 00m 00s</div>
        <div class="sub" id="idleSub">Auto-hibernates after 15m idle</div>
      </div>
      <div class="card">
        <h3>Active Account Time Left</h3>
        <div class="big" id="quotaClock">60h 00m 00s</div>
        <div class="sub" id="quotaSub">Account 1 (currentastic567)</div>
        <div class="bar"><div id="quotaBar" style="width:100%;background:linear-gradient(90deg,#22c55e,#38bdf8)"></div></div>
      </div>
      <div class="card">
        <h3>RAM Usage</h3>
        <div class="big" id="ramText">0 / 7942 MB</div>
        <div class="sub" id="csNameSub">Codespace: —</div>
        <div class="bar"><div id="ramBar" style="width:0%;background:linear-gradient(90deg,#3b82f6,#a855f7)"></div></div>
      </div>
      <div class="card">
        <h3>Players Online</h3>
        <div class="big" id="playersCount">0 / 55</div>
        <div class="sub" id="playersKnownSub">0 past players recorded</div>
      </div>
    </div>

    <div class="card" style="margin-bottom:16px">
      <h3>Connection Addresses</h3>
      <div class="ip-box"><div><div class="sub" style="margin:0 0 4px">Public Java IP (Pinggy Asia • Zero Apps Needed)</div><code id="pubIp">sleeping</code></div><button class="btn blue sm" onclick="copyEl('pubIp')">Copy</button></div>
      <div class="ip-box"><div><div class="sub" style="margin:0 0 4px">Private Tailscale IP (Java :25565 / Bedrock UDP :19132)</div><code id="tsIp">offline</code></div><button class="btn ghost sm" onclick="copyEl('tsIp')">Copy</button></div>
      <div class="sub" id="wakeMsg"></div>
    </div>
  </section>

  <section id="tab-players" class="tab">
    <div class="card">
      <div class="row" style="justify-content:space-between;margin-bottom:14px">
        <div class="subtabs" style="margin:0">
          <button class="subtab active" onclick="setPlayerFilter('all',this)">All &amp; Past Players</button>
          <button class="subtab" onclick="setPlayerFilter('online',this)">Online</button>
          <button class="subtab" onclick="setPlayerFilter('ops',this)">OPs</button>
          <button class="subtab" onclick="setPlayerFilter('whitelist',this)">Whitelist</button>
          <button class="subtab" onclick="setPlayerFilter('banned',this)">Banned</button>
          <button class="subtab" onclick="setPlayerFilter('banned_ips',this)">Banned IPs</button>
        </div>
        <div class="row">
          <input id="playerQuickIn" placeholder="Player name or IP..." style="width:180px"/>
          <button class="btn blue sm" onclick="quickPlayerAdd()">+ Add / Inspect</button>
        </div>
      </div>
      <div id="playersList"></div>
    </div>
  </section>

  <section id="tab-console" class="tab">
    <div class="card">
      <div class="row" style="justify-content:space-between;margin-bottom:10px">
        <h3 style="margin:0">Live Server Console</h3>
        <div class="row">
          <button class="btn ghost sm" onclick="sendCmd('plugins')">plugins</button>
          <button class="btn ghost sm" onclick="sendCmd('list')">list</button>
          <button class="btn ghost sm" onclick="sendCmd('mv list')">mv list</button>
          <button class="btn ghost sm" onclick="sendCmd('tps')">tps</button>
          <button class="btn ghost sm" onclick="sendCmd('save-all')">save-all</button>
        </div>
      </div>
      <div id="consoleBox" class="term">Waiting for logs...</div>
      <div class="row" style="margin-top:10px">
        <input id="cmdIn" placeholder="Type any Minecraft command (without /)..." style="flex:1" onkeydown="if(event.key==='Enter')runCmdInput()"/>
        <button class="btn blue" onclick="runCmdInput()">Send</button>
      </div>
    </div>
  </section>

  <section id="tab-log" class="tab">
    <div class="card">
      <div class="row" style="margin-bottom:12px">
        <select id="logSelect" style="min-width:240px"></select>
        <button class="btn blue sm" onclick="loadLogFile()">View Log</button>
      </div>
      <div id="logViewer" class="term">Select a log file and click View Log.</div>
    </div>
  </section>

  <section id="tab-worlds" class="tab">
    <div class="card" style="margin-bottom:14px">
      <h3>Loaded Worlds</h3>
      <div id="worldsList" class="row"></div>
    </div>
    <div class="card">
      <h3>World Controls &amp; Gamerules</h3>
      <div class="row" style="margin-bottom:12px">
        <button class="btn ghost sm" onclick="worldAct('time','day')">☀ Day</button>
        <button class="btn ghost sm" onclick="worldAct('time','noon')">🌞 Noon</button>
        <button class="btn ghost sm" onclick="worldAct('time','night')">🌙 Night</button>
        <button class="btn ghost sm" onclick="worldAct('weather','clear')">🌤 Clear</button>
        <button class="btn ghost sm" onclick="worldAct('weather','rain')">🌧 Rain</button>
        <button class="btn ghost sm" onclick="worldAct('weather','thunder')">⛈ Thunder</button>
      </div>
      <div class="row" style="margin-bottom:12px">
        <button class="btn ghost sm" onclick="worldAct('difficulty','peaceful')">Peaceful</button>
        <button class="btn ghost sm" onclick="worldAct('difficulty','easy')">Easy</button>
        <button class="btn ghost sm" onclick="worldAct('difficulty','normal')">Normal</button>
        <button class="btn ghost sm" onclick="worldAct('difficulty','hard')">Hard</button>
      </div>
      <div class="row" style="margin-bottom:14px">
        <button class="btn ghost sm" onclick="worldAct('gamerule','keepInventory true')">keepInventory ON</button>
        <button class="btn ghost sm" onclick="worldAct('gamerule','keepInventory false')">keepInventory OFF</button>
        <button class="btn ghost sm" onclick="worldAct('gamerule','mobGriefing false')">mobGriefing OFF</button>
        <button class="btn ghost sm" onclick="worldAct('gamerule','mobGriefing true')">mobGriefing ON</button>
        <button class="btn ghost sm" onclick="worldAct('gamerule','pvp true')">PvP ON</button>
        <button class="btn ghost sm" onclick="worldAct('gamerule','pvp false')">PvP OFF</button>
      </div>
      <div class="row">
        <button class="btn green" onclick="worldAct('backup_now','')">💾 Save &amp; Backup World Now</button>
      </div>
    </div>
  </section>

  <section id="tab-options" class="tab">
    <div class="card">
      <div class="row" style="justify-content:space-between;margin-bottom:14px">
        <h3 style="margin:0">Server Options (server.properties)</h3>
        <div class="row">
          <button class="btn ghost sm" onclick="loadOptions()">Reload</button>
          <button class="btn green sm" onclick="saveOptions()">Save Options</button>
        </div>
      </div>
      <div id="optGrid" class="opt-grid"></div>
    </div>
  </section>

  <section id="tab-plugins" class="tab">
    <div class="card" style="margin-bottom:14px">
      <h3>Install Custom .jar URL</h3>
      <div class="row">
        <input id="jarUrl" placeholder="Direct .jar URL" style="flex:2"/>
        <input id="jarName" placeholder="Filename.jar" style="flex:1"/>
        <button class="btn blue" onclick="installJar()">Install</button>
      </div>
    </div>
    <div class="card">
      <h3>Installed Plugins</h3>
      <div id="pluginsList"></div>
    </div>
  </section>

  <section id="tab-files" class="tab">
    <div class="card">
      <div class="row" style="margin-bottom:12px">
        <select id="fileSelect" style="min-width:240px"></select>
        <button class="btn ghost sm" onclick="loadFile()">Load File</button>
        <button class="btn green sm" onclick="saveFile()">Save File</button>
      </div>
      <textarea id="fileEditor" style="width:100%;height:420px;font-family:ui-monospace,Menlo,monospace;font-size:12px"></textarea>
    </div>
  </section>

  <section id="tab-accounts" class="tab">
    <div class="card">
      <h3>GitHub Codespaces Monthly Quota (60h / account)</h3>
      <p class="sub" style="margin-bottom:14px">Live countdown ticks every second while an account's Codespace is running. Calibrate any account anytime to match your GitHub Billing page.</p>
      <div id="accountsGrid" class="grid"></div>
    </div>
  </section>
</main>

<div id="playerModal" class="modal-bg" onclick="if(event.target===this)closeModal()">
  <div class="modal">
    <div class="row" style="justify-content:space-between;margin-bottom:14px">
      <div class="p-left">
        <div id="mAvatar" class="avatar" style="width:48px;height:48px;font-size:20px">P</div>
        <div>
          <h2 id="mName" style="margin:0;font-size:20px">Player</h2>
          <div id="mStats" class="sub">Loading live data...</div>
        </div>
      </div>
      <button class="btn ghost sm" onclick="closeModal()">✕ Close</button>
    </div>

    <div class="card" style="background:var(--card2);margin-bottom:14px;padding:14px">
      <h3>Quick Player Actions</h3>
      <div class="row" style="margin-bottom:8px">
        <button class="btn ghost sm" onclick="pAct('gamemode','survival')">Survival</button>
        <button class="btn ghost sm" onclick="pAct('gamemode','creative')">Creative</button>
        <button class="btn ghost sm" onclick="pAct('gamemode','adventure')">Adventure</button>
        <button class="btn ghost sm" onclick="pAct('gamemode','spectator')">Spectator</button>
        <button class="btn green sm" onclick="pAct('heal','')">❤ Heal</button>
        <button class="btn green sm" onclick="pAct('feed','')">🍗 Feed</button>
        <button class="btn blue sm" onclick="pAct('tp_spawn','')">🏠 TP Lobby</button>
        <button class="btn blue sm" onclick="pAct('tp_world','')">🌍 TP World</button>
      </div>
      <div class="row" style="margin-bottom:8px">
        <button class="btn amber sm" onclick="pAct('op','')">⭐ OP</button>
        <button class="btn ghost sm" onclick="pAct('deop','')">De-OP</button>
        <button class="btn ghost sm" onclick="pAct('whitelist_add','')">+ Whitelist</button>
        <button class="btn ghost sm" onclick="pAct('whitelist_remove','')">- Whitelist</button>
        <button class="btn amber sm" onclick="pAct('clear','')">🧹 Clear Inv</button>
        <button class="btn red sm" onclick="pAct('kill','')">💀 Kill</button>
        <button class="btn red sm" onclick="pActPrompt('kick','Kick reason:','Kicked by Admin')">👢 Kick</button>
        <button class="btn red sm" onclick="pActPrompt('ban','Ban reason:','Banned by Admin')">🔨 Ban</button>
        <button class="btn ghost sm" onclick="pAct('pardon','')">Unban</button>
        <button class="btn ghost sm" onclick="pAct('authme_unregister','')">Reset AuthMe</button>
      </div>
      <div class="row">
        <input id="giveIn" placeholder="Give item (e.g. diamond 64)" style="flex:1"/>
        <button class="btn blue sm" onclick="pAct('give',document.getElementById('giveIn').value)">🎁 Give</button>
        <input id="tpIn" placeholder="TP coords (e.g. 0 70 0)" style="flex:1"/>
        <button class="btn blue sm" onclick="pAct('tp_coords',document.getElementById('tpIn').value)">📍 TP</button>
      </div>
    </div>

    <div class="card" style="background:var(--card2);padding:14px">
      <div class="row" style="justify-content:space-between;margin-bottom:6px">
        <h3 style="margin:0">Inventory &amp; Armor</h3>
        <button class="btn ghost sm" onclick="inspectPlayer(curPlayer.name, curPlayer.uuid)">↻ Refresh Inventory</button>
      </div>
      <div class="sub" style="margin-bottom:6px">Armor (Helmet / Chest / Legs / Boots) &amp; Offhand</div>
      <div id="mArmor" class="inv-grid" style="grid-template-columns:repeat(5,1fr);margin-bottom:12px"></div>
      <div class="sub" style="margin-bottom:6px">Main Inventory &amp; Hotbar</div>
      <div id="mInv" class="inv-grid"></div>
    </div>
  </div>
</div>

<div id="toast" class="toast"></div>

<script>
let SECRET = localStorage.getItem('cornea_secret') || '';
let S = null;
let localUptime = 0;
let localQuotas = {};
let playerFilter = 'all';
let curPlayer = { name: '', uuid: '' };
let rawProps = '';

function fmtHMS(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return String(h).padStart(2,'0') + 'h ' + String(m).padStart(2,'0') + 'm ' + String(s).padStart(2,'0') + 's';
}

function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.style.display = 'block';
  clearTimeout(t._tm);
  t._tm = setTimeout(() => t.style.display = 'none', 3600);
}

function copyEl(id) {
  navigator.clipboard.writeText(document.getElementById(id).innerText);
  toast('Copied to clipboard!');
}

function showTab(name, el) {
  document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  document.getElementById('tab-' + name).classList.add('active');
  document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
  if (el) el.classList.add('active');
  document.getElementById('sidebar').classList.remove('open');
  if (name === 'options' && !rawProps) loadOptions();
}

async function api(path, body) {
  const r = await fetch(path, {
    method: body !== undefined ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': SECRET },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return r.json();
}

async function unlock() {
  SECRET = document.getElementById('secretIn').value.trim();
  const r = await api('/api/ping', {});
  if (r.ok) {
    localStorage.setItem('cornea_secret', SECRET);
    document.getElementById('lockScreen').style.display = 'none';
    poll();
  } else {
    toast('Wrong Admin Secret');
  }
}

async function act(path) {
  toast('Sending request...');
  const r = await api(path, {});
  toast(r.output || 'Done');
  poll();
}

async function sendCmd(c) {
  const r = await api('/api/cmd', { command: c });
  toast((r.output || 'Sent').slice(0, 140));
  poll();
}

function runCmdInput() {
  const inp = document.getElementById('cmdIn');
  const v = inp.value.trim();
  if (!v) return;
  inp.value = '';
  sendCmd(v);
}

function setPlayerFilter(f, el) {
  playerFilter = f;
  document.querySelectorAll('.subtab').forEach(b => b.classList.remove('active'));
  if (el) el.classList.add('active');
  renderPlayers();
}

function renderPlayers() {
  if (!S) return;
  const el = document.getElementById('playersList');
  if (playerFilter === 'banned_ips') {
    const ips = S.bannedIps || [];
    el.innerHTML = ips.length ? ips.map(ip => '<div class="p-card"><code>'+ip+'</code><button class="btn ghost sm" onclick="pActDirect(\''+ip+'\',\'pardon_ip\')">Unban IP</button></div>').join('') : '<div class="sub">No banned IPs.</div>';
    return;
  }
  let list = S.knownPlayers || [];
  if (playerFilter === 'online') list = list.filter(p => p.online);
  if (playerFilter === 'ops') list = list.filter(p => p.op);
  if (playerFilter === 'whitelist') list = list.filter(p => p.whitelisted);
  if (playerFilter === 'banned') list = list.filter(p => p.banned);
  if (!list.length) {
    el.innerHTML = '<div class="sub">No players in this list yet.</div>';
    return;
  }
  el.innerHTML = list.map(p => {
    const badges = [
      p.online ? '<span class="tag on">ONLINE</span>' : '<span class="tag off">OFFLINE</span>',
      p.op ? '<span class="tag op">OP</span>' : '',
      p.banned ? '<span class="tag ban">BANNED</span>' : ''
    ].join(' ');
    const safeName = p.name.replace(/'/g, '');
    const safeUuid = (p.uuid || '').replace(/'/g, '');
    const init = (p.name || 'P').slice(0, 2).toUpperCase();
    return '<div class="p-card"><div class="p-left"><div class="avatar">'+init+'</div><div><div style="font-weight:700">'+p.name+' '+badges+'</div><div class="sub">'+(p.lastSeen ? 'Last seen: '+p.lastSeen : 'Recorded player')+'</div></div></div><div class="row"><button class="btn blue sm" onclick="inspectPlayer(\''+safeName+'\',\''+safeUuid+'\')">🎒 Inspect &amp; Manage</button></div></div>';
  }).join('');
}

function quickPlayerAdd() {
  const v = document.getElementById('playerQuickIn').value.trim();
  if (!v) return;
  if (playerFilter === 'banned_ips') { pActDirect(v, 'ban_ip'); return; }
  inspectPlayer(v, '');
}

async function inspectPlayer(name, uuid) {
  curPlayer = { name, uuid };
  document.getElementById('mName').textContent = name;
  document.getElementById('mAvatar').textContent = (name || 'P').slice(0, 2).toUpperCase();
  document.getElementById('mStats').textContent = 'Loading inventory & stats...';
  document.getElementById('mArmor').innerHTML = '';
  document.getElementById('mInv').innerHTML = '';
  document.getElementById('playerModal').classList.add('open');
  const r = await api('/api/player/inspect', { player: name, uuid });
  if (!r.ok) {
    document.getElementById('mStats').textContent = r.output || 'Could not inspect player';
    return;
  }
  let d = {};
  try { d = JSON.parse(r.output); } catch {}
  const posStr = d.pos ? d.pos.join(', ') : '—';
  document.getElementById('mStats').textContent = (d.online ? '🟢 Online' : '⚫ Offline') + ' • Mode: ' + (d.gamemode || '?') + ' • ❤ ' + (d.health ?? '—') + ' • 🍗 ' + (d.food ?? '—') + ' • XP: ' + (d.xp ?? '—') + ' • ' + (d.dimension || '?') + ' (' + posStr + ')';
  const bySlot = {};
  (d.inventory || []).forEach(it => bySlot[it.slot] = it);
  const armorSlots = [[103,'Helmet'],[102,'Chest'],[101,'Legs'],[100,'Boots'],[-106,'Offhand']];
  document.getElementById('mArmor').innerHTML = armorSlots.map(([s,lbl]) => {
    const it = bySlot[s];
    return '<div class="slot '+(it?'filled':'')+'"><div style="color:#64748b;font-size:9px">'+lbl+'</div><div>'+(it?it.id.replace(/_/g,' '):'—')+'</div>'+(it&&it.count>1?'<span class="cnt">'+it.count+'</span>':'')+'</div>';
  }).join('');
  let invHtml = '';
  for (let i = 9; i < 36; i++) {
    const it = bySlot[i];
    invHtml += '<div class="slot '+(it?'filled':'')+'"><div>'+(it?it.id.replace(/_/g,' '):'')+'</div>'+(it&&it.count>1?'<span class="cnt">'+it.count+'</span>':'')+'</div>';
  }
  for (let i = 0; i < 9; i++) {
    const it = bySlot[i];
    invHtml += '<div class="slot '+(it?'filled':'')+'" style="border-color:'+(it?'#fbbf24':'#334155')+'"><div style="color:#94a3b8;font-size:8px">H'+(i+1)+'</div><div>'+(it?it.id.replace(/_/g,' '):'')+'</div>'+(it&&it.count>1?'<span class="cnt">'+it.count+'</span>':'')+'</div>';
  }
  document.getElementById('mInv').innerHTML = invHtml;
}

function closeModal() { document.getElementById('playerModal').classList.remove('open'); }

async function pAct(type, value) {
  const r = await api('/api/player/action', { player: curPlayer.name, type, value });
  toast(r.output || 'Done');
  setTimeout(() => { poll(); inspectPlayer(curPlayer.name, curPlayer.uuid); }, 600);
}

async function pActDirect(player, type) {
  const r = await api('/api/player/action', { player, type, value: '' });
  toast(r.output || 'Done');
  poll();
}

function pActPrompt(type, msg, defVal) {
  const v = prompt(msg, defVal);
  if (v !== null) pAct(type, v);
}

async function worldAct(type, value) {
  const r = await api('/api/world/action', { type, value });
  toast(r.output || 'Done');
}

async function loadLogFile() {
  const f = document.getElementById('logSelect').value;
  document.getElementById('logViewer').textContent = 'Loading ' + f + '...';
  const r = await api('/api/log/read', { file: f });
  document.getElementById('logViewer').textContent = r.output || 'Empty';
}

const OPT_DEFS = [
  ['motd','Server MOTD','text'], ['max-players','Max Players','number'], ['gamemode','Default Gamemode','select',['survival','creative','adventure','spectator']],
  ['difficulty','Difficulty','select',['peaceful','easy','normal','hard']], ['online-mode','Cracked Mode (false = Cracked)','select',['false','true']],
  ['white-list','Whitelist','select',['false','true']], ['pvp','PvP','select',['true','false']], ['enable-command-block','Command Blocks','select',['true','false']],
  ['allow-flight','Allow Flight','select',['true','false']], ['view-distance','View Distance','number'], ['simulation-distance','Simulation Distance','number'],
  ['pause-when-empty-seconds','Pause When Empty (keep 0!)','number']
];

async function loadOptions() {
  const r = await api('/api/config/read', { file: 'server.properties' });
  if (!r.ok) return toast(r.output || 'Server must be online to load options');
  rawProps = r.output;
  const map = {};
  rawProps.split(/\r?\n/).forEach(l => { if (l && !l.startsWith('#') && l.includes('=')) { const i = l.indexOf('='); map[l.slice(0,i).trim()] = l.slice(i+1).trim(); }});
  document.getElementById('optGrid').innerHTML = OPT_DEFS.map(([k,lbl,t,opts]) => {
    const v = map[k] ?? '';
    if (t === 'select') {
      return '<div class="opt-item"><label class="sub" style="margin:0">'+lbl+'</label><select data-opt="'+k+'">'+opts.map(o => '<option value="'+o+'" '+(v===o?'selected':'')+'>'+o+'</option>').join('')+'</select></div>';
    }
    return '<div class="opt-item"><label class="sub" style="margin:0">'+lbl+'</label><input type="'+t+'" data-opt="'+k+'" value="'+v.replace(/"/g,'&quot;')+'"/></div>';
  }).join('');
}

async function saveOptions() {
  if (!rawProps) return;
  const edits = {};
  document.querySelectorAll('[data-opt]').forEach(el => edits[el.dataset.opt] = el.value);
  const seen = new Set();
  const lines = rawProps.split(/\r?\n/).map(l => {
    if (l && !l.startsWith('#') && l.includes('=')) {
      const k = l.slice(0, l.indexOf('=')).trim();
      if (k in edits) { seen.add(k); return k + '=' + edits[k]; }
    }
    return l;
  });
  Object.keys(edits).forEach(k => { if (!seen.has(k)) lines.push(k + '=' + edits[k]); });
  const r = await api('/api/config/write', { file: 'server.properties', content: lines.join('\n') + '\n' });
  toast(r.output || 'Saved! Restart server to apply.');
}

async function installJar() {
  const url = document.getElementById('jarUrl').value.trim();
  const filename = document.getElementById('jarName').value.trim();
  if (!url || !filename) return toast('Enter URL and Filename.jar');
  toast('Downloading plugin...');
  const r = await api('/api/plugin/install', { url, filename });
  toast(r.output || 'Installed');
  poll();
}

async function deletePlugin(fn) {
  const r = await api('/api/plugin/delete', { filename: fn });
  toast(r.output || 'Deleted');
  poll();
}

async function loadFile() {
  const f = document.getElementById('fileSelect').value;
  const r = await api('/api/config/read', { file: f });
  document.getElementById('fileEditor').value = r.ok ? r.output : (r.output || 'Failed');
}

async function saveFile() {
  const f = document.getElementById('fileSelect').value;
  const r = await api('/api/config/write', { file: f, content: document.getElementById('fileEditor').value });
  toast(r.output || 'Saved');
}

async function calibrateQuota(id) {
  const curH = ((localQuotas[id]?.remainingSec || 0) / 3600).toFixed(2);
  const v = prompt('Enter exact remaining hours for this account (e.g. 42.5):', curH);
  if (v === null) return;
  const hrs = parseFloat(v);
  if (isNaN(hrs) || hrs < 0) return toast('Invalid number');
  const r = await api('/api/quota/set', { id, remainingSec: Math.round(hrs * 3600) });
  toast(r.output || 'Quota updated');
  poll();
}

function renderAccounts() {
  const el = document.getElementById('accountsGrid');
  const activeId = S ? S.accountId : 'acc1';
  el.innerHTML = Object.values(localQuotas).map(q => {
    const pct = Math.min(100, Math.round((q.remainingSec / (q.limitSec || 216000)) * 100));
    const isAct = q.id === activeId;
    return '<div class="card" style="border-color:'+(isAct?'#22c55e88':'var(--border)')+'"><div class="row" style="justify-content:space-between"><strong>'+q.name+'</strong>'+(isAct?'<span class="tag on">ACTIVE</span>':'<span class="tag off">STANDBY</span>')+'</div><div class="big" style="margin-top:10px" id="q_'+q.id+'">'+fmtHMS(q.remainingSec)+'</div><div class="sub">Remaining of 60h monthly free quota ('+pct+'%)</div><div class="bar"><div style="width:'+pct+'%;background:'+(pct<20?'#ef4444':'linear-gradient(90deg,#22c55e,#38bdf8)')+'"></div></div><button class="btn ghost sm" style="margin-top:12px" onclick="calibrateQuota(\''+q.id+'\')">⚙ Calibrate Hours</button></div>';
  }).join('');
}

async function poll() {
  try {
    const s = await api('/status');
    S = s;
    localUptime = s.uptimeSeconds || 0;
    if (s.quotas) localQuotas = s.quotas;

    const pill = document.getElementById('statusPill');
    pill.className = 'pill ' + (s.state || 'sleeping');
    document.getElementById('statusText').textContent = s.state === 'online' ? 'ONLINE • Purpur 1.21.1' : s.state === 'booting' ? 'STARTING...' : 'OFFLINE / SLEEPING';
    document.getElementById('activeAccPill').textContent = s.account || 'Account 1';
    document.getElementById('uptimeClock').textContent = fmtHMS(localUptime);
    document.getElementById('idleSub').textContent = (s.state === 'online' && s.players === 0) ? ('Idle auto-stop in ' + fmtHMS(s.idleRemainingSec)) : 'Auto-hibernates after 15m idle';

    const aq = localQuotas[s.accountId] || Object.values(localQuotas)[0];
    if (aq) {
      document.getElementById('quotaClock').textContent = fmtHMS(aq.remainingSec);
      document.getElementById('quotaSub').textContent = aq.name;
      const pct = Math.min(100, Math.round((aq.remainingSec / (aq.limitSec || 216000)) * 100));
      document.getElementById('quotaBar').style.width = pct + '%';
    }

    document.getElementById('ramText').textContent = (s.memUsedMb || 0) + ' / ' + (s.memTotalMb || 7942) + ' MB';
    document.getElementById('ramBar').style.width = Math.min(100, Math.round(((s.memUsedMb||0)/(s.memTotalMb||7942))*100)) + '%';
    document.getElementById('csNameSub').textContent = 'Codespace: ' + (s.codespace || '—');
    document.getElementById('playersCount').textContent = (s.players || 0) + ' / 55';
    document.getElementById('playersKnownSub').textContent = (s.knownPlayers || []).length + ' total / past players recorded';
    document.getElementById('pubIp').textContent = s.addr || 'sleeping';
    document.getElementById('tsIp').textContent = s.ts || 'offline';
    document.getElementById('wakeMsg').textContent = s.lastWakeMsg || '';

    const cb = document.getElementById('consoleBox');
    const atBottom = cb.scrollTop + cb.clientHeight >= cb.scrollHeight - 40;
    if (s.liveLogs) cb.textContent = s.liveLogs;
    if (atBottom) cb.scrollTop = cb.scrollHeight;

    const fs = document.getElementById('fileSelect');
    if (s.configs && s.configs.length && fs.options.length !== s.configs.length) {
      fs.innerHTML = s.configs.map(f => '<option value="'+f+'">'+f+'</option>').join('');
    }
    const ls = document.getElementById('logSelect');
    if (s.logFiles && s.logFiles.length && ls.options.length !== s.logFiles.length) {
      ls.innerHTML = s.logFiles.map(f => '<option value="'+f+'">'+f+'</option>').join('');
    }
    document.getElementById('worldsList').innerHTML = (s.worlds || []).map(w => '<span class="pill online">🌍 '+w+'</span>').join('');
    document.getElementById('pluginsList').innerHTML = (s.plugins || []).map(p => '<div class="p-card"><code>'+p+'</code><button class="btn red sm" onclick="deletePlugin(\''+p+'\')">Delete</button></div>').join('') || '<div class="sub">No plugins found.</div>';

    renderPlayers();
    renderAccounts();
  } catch {}
}

setInterval(() => {
  if (!S) return;
  if (S.state === 'online') {
    localUptime++;
    document.getElementById('uptimeClock').textContent = fmtHMS(localUptime);
    if (S.players === 0 && S.idleRemainingSec > 0) {
      S.idleRemainingSec--;
      document.getElementById('idleSub').textContent = 'Idle auto-stop in ' + fmtHMS(S.idleRemainingSec);
    }
  }
  if (S.state === 'online' || S.state === 'booting') {
    const aq = localQuotas[S.accountId];
    if (aq && aq.remainingSec > 0) {
      aq.remainingSec--;
      document.getElementById('quotaClock').textContent = fmtHMS(aq.remainingSec);
      const qEl = document.getElementById('q_' + aq.id);
      if (qEl) qEl.textContent = fmtHMS(aq.remainingSec);
    }
  }
}, 1000);

setInterval(() => { if (SECRET && document.getElementById('lockScreen').style.display === 'none') poll(); }, 3500);
if (SECRET) {
  document.getElementById('secretIn').value = SECRET;
  unlock();
}
</script></body></html>`;
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = urlObj.pathname;

  if (p === '/' || p === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(renderPublicHtml());
  }
  if (p === '/admin') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(renderAdminHtml());
  }
  if (p === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(Object.assign({}, state, { quotas: quotaState })));
  }

  if (p === '/agent/heartbeat' && req.method === 'POST') {
    if (!checkAuth(req)) { res.writeHead(403); return res.end('Forbidden'); }
    const body = await readBody(req);
    const accInfo = detectAccountFromBody(body);
    Object.assign(state, {
      addr: body.addr || state.addr,
      ts: body.ts || state.ts,
      state: body.state || state.state,
      players: typeof body.players === 'number' ? body.players : state.players,
      playerList: Array.isArray(body.playerList) ? body.playerList : state.playerList,
      knownPlayers: Array.isArray(body.knownPlayers) ? body.knownPlayers : state.knownPlayers,
      ops: Array.isArray(body.ops) ? body.ops : state.ops,
      whitelist: Array.isArray(body.whitelist) ? body.whitelist : state.whitelist,
      bannedPlayers: Array.isArray(body.bannedPlayers) ? body.bannedPlayers : state.bannedPlayers,
      bannedIps: Array.isArray(body.bannedIps) ? body.bannedIps : state.bannedIps,
      worlds: Array.isArray(body.worlds) ? body.worlds : state.worlds,
      plugins: Array.isArray(body.plugins) ? body.plugins : state.plugins,
      configs: Array.isArray(body.configs) ? body.configs : state.configs,
      account: accInfo.name,
      accountId: accInfo.id,
      codespace: body.codespace || state.codespace,
      uptimeSeconds: typeof body.uptimeSeconds === 'number' ? body.uptimeSeconds : state.uptimeSeconds,
      memUsedMb: typeof body.memUsedMb === 'number' ? body.memUsedMb : state.memUsedMb,
      memTotalMb: typeof body.memTotalMb === 'number' ? body.memTotalMb : state.memTotalMb,
      liveLogs: typeof body.liveLogs === 'string' ? body.liveLogs : state.liveLogs,
      logFiles: Array.isArray(body.logFiles) ? body.logFiles : state.logFiles,
      lastHeartbeat: Date.now(),
    });
    const out = pendingTasks;
    pendingTasks = [];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ tasks: out }));
  }

  if (p === '/agent/result' && req.method === 'POST') {
    if (!checkAuth(req)) { res.writeHead(403); return res.end('Forbidden'); }
    const body = await readBody(req);
    if (body.id) taskResults.set(body.id, { ok: !!body.ok, output: body.output || '' });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (p.startsWith('/api/') && req.method === 'POST') {
    if (!checkAuth(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, output: 'Invalid Admin Secret' }));
    }
    const body = await readBody(req);
    let r = { ok: false, output: 'Unknown endpoint' };
    if (p === '/api/ping') r = { ok: true, output: 'ok' };
    else if (p === '/api/start') r = { ok: true, output: await triggerWakeAll() };
    else if (p === '/api/restart') r = await queueTask('restart');
    else if (p === '/api/stop') r = { ok: true, output: await stopAllCodespaces('manual') };
    else if (p === '/api/cmd') r = await queueTask('cmd', { command: body.command || '' });
    else if (p === '/api/log/read') r = await queueTask('read_log', { file: body.file || 'latest.log' });
    else if (p === '/api/plugin/install') r = await queueTask('install_plugin', { url: body.url, filename: body.filename });
    else if (p === '/api/plugin/delete') r = await queueTask('delete_plugin', { filename: body.filename });
    else if (p === '/api/config/read') r = await queueTask('read_config', { file: body.file });
    else if (p === '/api/config/write') r = await queueTask('write_config', { file: body.file, content: body.content });
    else if (p === '/api/player/inspect') r = await queueTask('player_inspect', { player: body.player, uuid: body.uuid || '' });
    else if (p === '/api/player/action') r = await queueTask('player_action', { player: body.player, type: body.type, value: body.value || '' });
    else if (p === '/api/world/action') r = await queueTask('world_action', { type: body.type, value: body.value || '' });
    else if (p === '/api/quota/set') {
      if (quotaState[body.id]) {
        quotaState[body.id].remainingSec = Math.max(0, parseInt(body.remainingSec, 10) || 0);
        r = { ok: true, output: `Updated ${quotaState[body.id].name} remaining quota!` };
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(r));
  }

  res.writeHead(404);
  res.end('Not Found');
});

server.listen(PORT, () => console.log(`[${SERVER_NAME}] Control Panel v5.0 running on :${PORT}`));
