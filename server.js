const http = require('http');
const https = require('https');
const crypto = require('crypto');

const PORT = process.env.PORT || 10000;
const TARGET_REPO = process.env.TARGET_REPO || 'currentastic567/mc-8gb-server-v2';
const SELF_URL = (process.env.RENDER_EXTERNAL_URL || 'https://mc-waker-npdx.onrender.com').replace(/\/$/, '');
const ADMIN_SECRET = (process.env.ADMIN_PASS || 'gemini56').trim();
const PUBLIC_DOMAIN = (process.env.PUBLIC_DOMAIN || '').trim(); // Optional permanent SRV domain e.g. play.corneasmp.xyz
const IDLE_STOP_MS = 15 * 60 * 1000;
let zeroPlayersSince = null;

const ACCOUNTS = [
  { name: 'Account 1', token: process.env.GH_TOKEN_1 },
  { name: 'Account 2', token: process.env.GH_TOKEN_2 },
  { name: 'Account 3', token: process.env.GH_TOKEN_3 },
  { name: 'Account 4', token: process.env.GH_TOKEN_4 },
].filter((a) => a.token && a.token.trim());

let state = {
  addr: 'sleeping',
  ts: 'none',
  state: 'sleeping',
  players: 0,
  playerList: [],
  plugins: [],
  configs: [
    'server.properties',
    'geyser-config.yml',
    'floodgate-config.yml',
    'authme-config.yml',
    'multiverse-worlds.yml',
    'bukkit.yml',
    'spigot.yml',
    'ops.json',
    'whitelist.json',
  ],
  account: 'currentastic567',
  codespace: 'none',
  uptimeSeconds: 0,
  memUsedMb: 0,
  memTotalMb: 8192,
  liveLogs: '',
  logFiles: ['latest.log'],
  lastHeartbeat: 0,
  lastWakeMsg: 'Idle',
  discordReady: false,
};

let pendingTasks = [];
const taskResults = new Map();
let lastWakeAttempt = 0;

function checkAuth(req) {
  const secret = (req.headers['x-admin-secret'] || '').toString().trim();
  return secret === ADMIN_SECRET;
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => {
      if (data.length < 2_000_000) data += c;
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function httpsJson(urlStr, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request(
      {
        hostname: u.hostname,
        path: u.pathname + u.search,
        method: opts.method || 'GET',
        headers: {
          'User-Agent': 'CORNEA-SMP-Waker/4.1',
          Accept: 'application/vnd.github+json',
          ...(opts.headers || {}),
        },
        timeout: 12000,
      },
      (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, data: body ? JSON.parse(body) : {} });
          } catch {
            resolve({ status: res.statusCode, data: body });
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('Request timeout'));
    });
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function triggerWakeAll(force = false) {
  const now = Date.now();
  if (!force && now - lastWakeAttempt < 30000) {
    return state.lastWakeMsg;
  }
  lastWakeAttempt = now;
  if (!ACCOUNTS.length) {
    state.lastWakeMsg = 'No GH_TOKEN_* configured on Render.';
    return state.lastWakeMsg;
  }
  for (const acc of ACCOUNTS) {
    try {
      const headers = { Authorization: `Bearer ${acc.token.trim()}` };
      const list = await httpsJson('https://api.github.com/user/codespaces', { headers });
      const spaces = (list.data && list.data.codespaces) || [];
      const matching = spaces
        .filter((c) => c.repository && c.repository.full_name && c.repository.full_name.toLowerCase() === TARGET_REPO.toLowerCase())
        .sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
      const target = matching[0];
      if (!target) continue;
      if (target.state === 'Available') {
        state.codespace = target.name;
        state.lastWakeMsg = `${acc.name} (${target.name}) is already running.`;
        return state.lastWakeMsg;
      }
      const start = await httpsJson(`https://api.github.com/user/codespaces/${target.name}/start`, {
        method: 'POST',
        headers,
      });
      if (start.status >= 200 && start.status < 300) {
        state.state = 'booting';
        state.codespace = target.name;
        state.lastWakeMsg = `Waking ${acc.name} (${target.name})...`;
        return state.lastWakeMsg;
      }
    } catch (e) {
      state.lastWakeMsg = `${acc.name} error: ${e.message}`;
    }
  }
  state.lastWakeMsg = 'Could not wake any Codespace (check quotas/tokens).';
  return state.lastWakeMsg;
}

async function stopAllCodespaces() {
  // 1. Ask agent to gracefully save & stop Purpur first (short 5s timeout)
  try {
    await enqueueTask('stop', {}, 5000);
  } catch {}

  // 2. Always stop any running target Codespace directly via GitHub API
  const stopped = [];
  for (const acc of ACCOUNTS) {
    try {
      const headers = { Authorization: `Bearer ${acc.token.trim()}` };
      const list = await httpsJson('https://api.github.com/user/codespaces', { headers });
      const spaces = (list.data && list.data.codespaces) || [];
      const targets = spaces.filter(
        (c) =>
          c.repository &&
          c.repository.full_name &&
          c.repository.full_name.toLowerCase() === TARGET_REPO.toLowerCase() &&
          c.state !== 'Shutdown'
      );
      for (const cs of targets) {
        const res = await httpsJson(`https://api.github.com/user/codespaces/${cs.name}/stop`, {
          method: 'POST',
          headers,
        });
        if (res.status >= 200 && res.status < 300) {
          stopped.push(`${acc.name} (${cs.name})`);
        }
      }
    } catch {}
  }

  state.state = 'sleeping';
  state.addr = 'sleeping';
  state.players = 0;
  state.playerList = [];
  state.uptimeSeconds = 0;
  state.lastWakeMsg = stopped.length ? `Stopped: ${stopped.join(', ')}` : 'Stop signal sent (all Codespaces already stopped).';
  return { ok: true, output: state.lastWakeMsg };
}

function enqueueTask(action, payload = {}, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const id = crypto.randomBytes(6).toString('hex');
    pendingTasks.push({ id, action, ...payload });
    const start = Date.now();
    const timer = setInterval(() => {
      if (taskResults.has(id)) {
        const res = taskResults.get(id);
        taskResults.delete(id);
        clearInterval(timer);
        resolve(res);
      } else if (Date.now() - start > timeoutMs) {
        pendingTasks = pendingTasks.filter((t) => t.id !== id);
        clearInterval(timer);
        resolve({ ok: false, output: 'Timed out waiting for Codespace agent (is the server online?)' });
      }
    }, 350);
  });
}

function getStatusObject() {
  const stale = Date.now() - state.lastHeartbeat > 45000;
  const effectiveState = stale && state.state === 'online' ? 'sleeping' : state.state;
  return {
    name: 'CORNEA SMP',
    publicDomain: PUBLIC_DOMAIN,
    addr: effectiveState === 'sleeping' ? 'sleeping' : state.addr,
    ts: state.ts,
    state: effectiveState,
    players: effectiveState === 'online' ? state.players : 0,
    playerList: effectiveState === 'online' ? state.playerList : [],
    plugins: state.plugins,
    configs: state.configs,
    account: state.account,
    codespace: state.codespace,
    uptimeSeconds: effectiveState === 'online' ? state.uptimeSeconds : 0,
    memUsedMb: state.memUsedMb,
    memTotalMb: state.memTotalMb,
    liveLogs: state.liveLogs,
    logFiles: state.logFiles,
    lastHeartbeatAgeSec: state.lastHeartbeat ? Math.floor((Date.now() - state.lastHeartbeat) / 1000) : null,
    lastWakeMsg: state.lastWakeMsg,
    discordReady: state.discordReady,
  };
}

function renderPublicHtml() {
  const s = getStatusObject();
  const isOnline = s.state === 'online';
  const refreshSec = isOnline ? 30 : 8;
  const badgeColor = isOnline ? '#22c55e' : s.state === 'booting' ? '#f59e0b' : '#64748b';
  const badgeText = isOnline ? 'ONLINE • Purpur 1.21.1' : s.state === 'booting' ? 'STARTING SERVER...' : 'WAKING CODESPACE...';
  const bedrockIp = s.ts && s.ts !== 'none' ? s.ts.replace(':25565', ':19132') : 'Connect via Tailscale :19132';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta http-equiv="refresh" content="${refreshSec}" />
<title>CORNEA SMP — Live Server</title>
<style>
  *{box-sizing:border-box;font-family:Inter,system-ui,-apple-system,sans-serif}
  body{margin:0;min-height:100vh;background:#12161f;color:#e5e7eb;display:flex;align-items:center;justify-content:center;padding:20px}
  .card{width:100%;max-width:560px;background:#1a202c;border:1px solid #2d3748;border-radius:16px;padding:28px;box-shadow:0 20px 50px rgba(0,0,0,.45)}
  .title{font-size:28px;font-weight:800;letter-spacing:.5px;margin:0 0 6px;color:#fff}
  .sub{color:#9ca3af;font-size:14px;margin:0 0 18px}
  .badge{display:inline-flex;align-items:center;gap:8px;padding:6px 14px;border-radius:999px;font-weight:700;font-size:13px;background:${badgeColor}22;color:${badgeColor};border:1px solid ${badgeColor}55;margin-bottom:20px}
  .dot{width:9px;height:9px;border-radius:50%;background:${badgeColor}}
  .box{background:#111827;border:1px solid #2d3748;border-radius:10px;padding:14px;margin-bottom:12px}
  .lbl{font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:#9ca3af;margin-bottom:6px}
  .row{display:flex;gap:8px;align-items:center;justify-content:space-between}
  code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:14px;color:#38bdf8;word-break:break-all}
  button{background:#2b87d3;color:#fff;border:0;border-radius:8px;padding:8px 14px;font-weight:600;cursor:pointer;white-space:nowrap}
  button:hover{background:#2374b8}
  .meta{display:flex;justify-content:space-between;align-items:center;font-size:13px;color:#9ca3af;margin-top:16px;padding-top:14px;border-top:1px solid #2d3748}
  a{color:#38bdf8;text-decoration:none;font-weight:600}
</style>
</head>
<body>
  <div class="card">
    <h1 class="title">CORNEA SMP</h1>
    <p class="sub">8GB Purpur 1.21.1 • Cracked + Java &amp; Bedrock (GeyserMC) • Lobby Login</p>
    <div class="badge"><span class="dot"></span>${badgeText}</div>

    ${s.publicDomain ? `
    <div class="box" style="border-color:#22c55e55">
      <div class="lbl">Permanent Java Address (No App Needed)</div>
      <div class="row">
        <code id="perm">${s.publicDomain}</code>
        <button onclick="navigator.clipboard.writeText(document.getElementById('perm').innerText);this.innerText='Copied!'">Copy</button>
      </div>
    </div>` : ''}

    <div class="box">
      <div class="lbl">Live Public Java IP (Asia Low-Ping • No App Needed)</div>
      <div class="row">
        <code id="pub">${s.addr}</code>
        <button onclick="navigator.clipboard.writeText(document.getElementById('pub').innerText);this.innerText='Copied!'">Copy</button>
      </div>
    </div>

    <div class="box">
      <div class="lbl">Private Tailscale IP (Tailscale App Required • ~30ms)</div>
      <div class="row">
        <code id="ts">${s.ts}</code>
        <button onclick="navigator.clipboard.writeText(document.getElementById('ts').innerText);this.innerText='Copied!'">Copy</button>
      </div>
      <div style="font-size:12px;color:#9ca3af;margin-top:6px">Bedrock: <code>${bedrockIp}</code></div>
    </div>

    <div class="meta">
      <span>Players: <b style="color:#fff">${s.players}/55</b> ${s.playerList.length ? '(' + s.playerList.join(', ') + ')' : ''}</span>
      <a href="/admin">Open Aternos Panel →</a>
    </div>
  </div>
</body>
</html>`;
}

function renderAdminHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>CORNEA SMP — Control Panel</title>
<style>
  :root{--bg:#141820;--side:#1b212d;--card:#1f2735;--border:#2d3748;--accent:#2b87d3;--green:#1fb141;--red:#e53e3e;--yellow:#d69e2e;--text:#e5e7eb;--muted:#9ca3af}
  *{box-sizing:border-box;font-family:Inter,system-ui,-apple-system,sans-serif}
  body{margin:0;background:var(--bg);color:var(--text);display:flex;min-height:100vh}
  .sidebar{width:230px;background:var(--side);border-right:1px solid var(--border);display:flex;flex-direction:column;padding:18px 12px;flex-shrink:0}
  .brand{font-size:20px;font-weight:900;letter-spacing:.6px;padding:6px 12px 16px;color:#fff;border-bottom:1px solid var(--border);margin-bottom:12px}
  .brand span{color:var(--accent)}
  .nav-btn{display:flex;align-items:center;gap:10px;width:100%;padding:11px 14px;border:0;background:transparent;color:#cbd5e1;font-size:14px;font-weight:600;border-radius:8px;cursor:pointer;text-align:left;margin-bottom:4px}
  .nav-btn:hover{background:#263042;color:#fff}
  .nav-btn.active{background:var(--accent);color:#fff}
  .pass-box{margin-top:auto;padding-top:12px;border-top:1px solid var(--border)}
  .pass-box label{font-size:11px;color:var(--muted);display:block;margin-bottom:4px}
  .pass-box input{width:100%;padding:8px 10px;border-radius:6px;border:1px solid var(--border);background:#111827;color:#fff;font-size:13px}
  .main{flex:1;padding:24px;overflow-y:auto;max-width:1200px}
  .tab{display:none}
  .tab.active{display:block}
  .status-banner{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:24px;text-align:center;margin-bottom:20px}
  .status-title{font-size:28px;font-weight:900;margin:0 0 8px}
  .pill{display:inline-block;padding:5px 14px;border-radius:999px;font-size:13px;font-weight:700;margin-bottom:16px}
  .pill.online{background:#1fb14122;color:#22c55e;border:1px solid #22c55e55}
  .pill.booting{background:#d69e2e22;color:#f59e0b;border:1px solid #f59e2e55}
  .pill.sleeping{background:#64748b22;color:#94a3b8;border:1px solid #64748b55}
  .actions{display:flex;gap:10px;justify-content:center;flex-wrap:wrap}
  .btn{border:0;border-radius:8px;padding:11px 20px;font-weight:700;font-size:14px;cursor:pointer;color:#fff;background:var(--accent)}
  .btn.green{background:var(--green)}
  .btn.yellow{background:var(--yellow)}
  .btn.red{background:var(--red)}
  .btn.ghost{background:#2d3748}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:14px;margin-bottom:18px}
  .card{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:18px;margin-bottom:16px}
  .card h3{margin:0 0 12px;font-size:15px;color:#fff}
  .metric-lbl{font-size:12px;color:var(--muted);margin-bottom:6px}
  .metric-val{font-size:16px;font-weight:700;word-break:break-all}
  .console-box{background:#0b0f17;border:1px solid var(--border);border-radius:10px;padding:14px;height:430px;overflow-y:auto;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;line-height:1.5;white-space:pre-wrap;word-break:break-word;color:#d1d5db}
  .log-warn{color:#fbbf24}
  .log-err{color:#f87171}
  .log-info{color:#93c5fd}
  .cmd-row{display:flex;gap:8px;margin-top:10px}
  input[type=text],select,textarea{background:#111827;border:1px solid var(--border);color:#fff;border-radius:8px;padding:10px 12px;font-size:14px}
  .cmd-row input{flex:1}
  .opt-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px}
  .opt-item{background:#141820;border:1px solid var(--border);border-radius:8px;padding:12px}
  .opt-item label{display:block;font-size:12px;color:var(--muted);margin-bottom:6px}
  .opt-item input,.opt-item select{width:100%}
  .plugin-pill{display:inline-flex;align-items:center;gap:8px;background:#141820;border:1px solid var(--border);border-radius:999px;padding:6px 12px;margin:4px;font-size:13px}
  .plugin-pill button{background:none;border:0;color:#f87171;cursor:pointer;font-weight:700}
  .player-row{display:flex;align-items:center;justify-content:space-between;background:#141820;border:1px solid var(--border);border-radius:8px;padding:10px 14px;margin-bottom:8px;flex-wrap:wrap;gap:8px}
  .toast{position:fixed;bottom:20px;right:20px;background:#111827;border:1px solid var(--accent);color:#fff;padding:12px 18px;border-radius:10px;display:none;z-index:99;max-width:420px;font-size:13px}
  @media(max-width:760px){body{flex-direction:column}.sidebar{width:100%;flex-direction:row;overflow-x:auto;padding:10px;gap:4px}.brand,.pass-box{display:none}.nav-btn{width:auto;white-space:nowrap}}
</style>
</head>
<body>
  <aside class="sidebar">
    <div class="brand">CORNEA <span>SMP</span></div>
    <button class="nav-btn active" onclick="showTab('server',this)">Server</button>
    <button class="nav-btn" onclick="showTab('console',this)">Console</button>
    <button class="nav-btn" onclick="showTab('logs',this)">Log</button>
    <button class="nav-btn" onclick="showTab('options',this)">Options</button>
    <button class="nav-btn" onclick="showTab('players',this)">Players</button>
    <button class="nav-btn" onclick="showTab('plugins',this)">Plugins</button>
    <button class="nav-btn" onclick="showTab('files',this)">Files</button>
    <div class="pass-box">
      <label>Admin Secret</label>
      <input id="pass" type="password" value="gemini56" />
    </div>
  </aside>

  <main class="main">
    <section id="tab-server" class="tab active">
      <div class="status-banner">
        <h1 class="status-title">CORNEA SMP</h1>
        <div id="status-pill" class="pill sleeping">Checking status...</div>
        <div class="actions">
          <button class="btn green" onclick="serverAction('/api/start')">Start</button>
          <button class="btn yellow" onclick="serverAction('/api/restart')">Restart</button>
          <button class="btn red" onclick="serverAction('/api/stop')">Stop Codespace</button>
          <button class="btn ghost" onclick="refreshAll(true)">Refresh</button>
        </div>
      </div>

      <div class="grid">
        <div class="card">
          <div class="metric-lbl">Live Public Java Address (Asia)</div>
          <div class="metric-val" id="m-addr">—</div>
          <button class="btn ghost" style="margin-top:10px;padding:6px 12px;font-size:12px" onclick="copyText('m-addr')">Copy IP</button>
        </div>
        <div class="card">
          <div class="metric-lbl">Private Tailscale IP (Tailscale App Only)</div>
          <div class="metric-val" id="m-ts">—</div>
          <div style="font-size:12px;color:#9ca3af;margin-top:6px" id="m-bedrock">Bedrock UDP: :19132</div>
        </div>
        <div class="card">
          <div class="metric-lbl">Players Online</div>
          <div class="metric-val" id="m-players">0 / 55</div>
          <div style="font-size:12px;color:#9ca3af;margin-top:6px" id="m-plist">None</div>
        </div>
        <div class="card">
          <div class="metric-lbl">RAM &amp; Uptime</div>
          <div class="metric-val" id="m-ram">—</div>
          <div style="font-size:12px;color:#9ca3af;margin-top:6px" id="m-cs">Codespace: —</div>
        </div>
      </div>
    </section>

    <section id="tab-console" class="tab">
      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
          <h3 style="margin:0">Live Console (<code>logs/latest.log</code>)</h3>
          <label style="font-size:12px;color:#9ca3af"><input type="checkbox" id="autoscroll" checked /> Auto-scroll</label>
        </div>
        <div id="live-console" class="console-box">Waiting for live logs from Codespace agent...</div>
        <div class="cmd-row">
          <input id="cmd-input" type="text" placeholder="Run server command (e.g. list, op Player, say Hello CORNEA SMP)" onkeydown="if(event.key==='Enter')sendCmd()" />
          <button class="btn" onclick="sendCmd()">Send</button>
        </div>
        <pre id="cmd-out" style="margin:10px 0 0;font-size:12px;color:#93c5fd;white-space:pre-wrap"></pre>
      </div>
    </section>

    <section id="tab-logs" class="tab">
      <div class="card">
        <h3>Server Logs (Current &amp; Past Archived Logs)</h3>
        <div style="display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap">
          <select id="log-select" style="flex:1;min-width:220px"></select>
          <button class="btn" onclick="loadPastLog()">View Log</button>
        </div>
        <div id="past-log-view" class="console-box">Select a log file above and click "View Log".</div>
      </div>
    </section>

    <section id="tab-options" class="tab">
      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;flex-wrap:wrap;gap:8px">
          <h3 style="margin:0">Server Options (<code>server.properties</code>)</h3>
          <div style="display:flex;gap:8px">
            <button class="btn ghost" onclick="loadOptions()">Load Current</button>
            <button class="btn green" onclick="saveOptions()">Save Options</button>
          </div>
        </div>
        <div class="opt-grid">
          <div class="opt-item"><label>MOTD</label><input id="opt-motd" type="text" value="CORNEA SMP | 8GB Purpur 1.21.1" /></div>
          <div class="opt-item"><label>Max Players</label><input id="opt-max-players" type="text" value="55" /></div>
          <div class="opt-item"><label>Gamemode</label><select id="opt-gamemode"><option>survival</option><option>creative</option><option>adventure</option><option>spectator</option></select></div>
          <div class="opt-item"><label>Difficulty</label><select id="opt-difficulty"><option>normal</option><option>easy</option><option>hard</option><option>peaceful</option></select></div>
          <div class="opt-item"><label>Cracked Mode (online-mode)</label><select id="opt-online-mode"><option value="false">Cracked (false)</option><option value="true">Premium Only (true)</option></select></div>
          <div class="opt-item"><label>PvP</label><select id="opt-pvp"><option value="true">Enabled</option><option value="false">Disabled</option></select></div>
          <div class="opt-item"><label>Whitelist</label><select id="opt-white-list"><option value="false">Disabled</option><option value="true">Enabled</option></select></div>
          <div class="opt-item"><label>View Distance</label><input id="opt-view-distance" type="text" value="7" /></div>
          <div class="opt-item"><label>Simulation Distance</label><input id="opt-simulation-distance" type="text" value="4" /></div>
        </div>
      </div>
    </section>

    <section id="tab-players" class="tab">
      <div class="card">
        <h3>Online Players</h3>
        <div id="players-list">No players online.</div>
      </div>
      <div class="card">
        <h3>Quick Player Actions</h3>
        <div class="cmd-row">
          <input id="p-name" type="text" placeholder="Enter player username" />
          <button class="btn green" onclick="quickPlayer('op')">OP</button>
          <button class="btn ghost" onclick="quickPlayer('deop')">De-OP</button>
          <button class="btn yellow" onclick="quickPlayer('whitelist add')">Whitelist</button>
          <button class="btn red" onclick="quickPlayer('ban')">Ban</button>
        </div>
      </div>
    </section>

    <section id="tab-plugins" class="tab">
      <div class="card">
        <h3>Installed Plugins</h3>
        <div id="plugin-list">Loading...</div>
      </div>
      <div class="card">
        <h3>1-Click Modrinth Install</h3>
        <div class="actions" style="justify-content:flex-start;margin-bottom:14px">
          <button class="btn ghost" onclick="installModrinth('authmereloaded')">+ AuthMeReloaded</button>
          <button class="btn ghost" onclick="installModrinth('multiverse-core')">+ Multiverse-Core</button>
          <button class="btn ghost" onclick="installModrinth('essentialsx')">+ EssentialsX</button>
          <button class="btn ghost" onclick="installModrinth('luckperms')">+ LuckPerms</button>
          <button class="btn ghost" onclick="installModrinth('chunky')">+ Chunky</button>
          <button class="btn ghost" onclick="installModrinth('skinsrestorer')">+ SkinsRestorer</button>
        </div>
        <h3>Install Custom .jar URL</h3>
        <div class="cmd-row">
          <input id="plug-url" type="text" placeholder="Direct .jar download URL" />
          <input id="plug-fn" type="text" placeholder="Filename.jar" style="max-width:200px" />
          <button class="btn" onclick="installCustom()">Install</button>
        </div>
      </div>
    </section>

    <section id="tab-files" class="tab">
      <div class="card">
        <h3>Config File Editor</h3>
        <div style="display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap">
          <select id="cfg-select" style="flex:1;min-width:220px"></select>
          <button class="btn ghost" onclick="loadCfg()">Load File</button>
          <button class="btn green" onclick="saveCfg()">Save File</button>
        </div>
        <textarea id="cfg-editor" rows="20" style="width:100%;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px"></textarea>
      </div>
    </section>
  </main>

  <div id="toast" class="toast"></div>

<script>
let rawProps = '';

function toast(msg) {
  const t = document.getElementById('toast');
  t.innerText = msg;
  t.style.display = 'block';
  clearTimeout(window._tt);
  window._tt = setTimeout(() => t.style.display = 'none', 4500);
}

function showTab(name, btn) {
  document.querySelectorAll('.tab').forEach(el => el.classList.remove('active'));
  document.querySelectorAll('.nav-btn').forEach(el => el.classList.remove('active'));
  document.getElementById('tab-' + name).classList.add('active');
  if (btn) btn.classList.add('active');
  if (name === 'options' && !rawProps) loadOptions();
}

function secret() {
  return (document.getElementById('pass').value || 'gemini56').trim();
}

async function api(path, body = {}) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Secret': secret() },
    body: JSON.stringify(body),
  });
  const txt = await res.text();
  try { return JSON.parse(txt); } catch { return { ok: res.ok, output: txt }; }
}

function escapeHtml(s) {
  return (s || '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

function colorizeLogs(raw) {
  if (!raw) return 'No console logs received yet. Click Stop Codespace then Start once so the Codespace pulls the new agent_daemon.py.';
  return raw.split('\\n').map(line => {
    const e = escapeHtml(line);
    if (e.includes('ERROR') || e.includes('SEVERE') || e.includes('Exception')) return '<span class="log-err">' + e + '</span>';
    if (e.includes('WARN')) return '<span class="log-warn">' + e + '</span>';
    if (e.includes('INFO')) return '<span class="log-info">' + e + '</span>';
    return e;
  }).join('\\n');
}

function fmtUptime(sec) {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  return h > 0 ? h + 'h ' + m + 'm' : m + 'm';
}

function copyText(id) {
  const v = document.getElementById(id).innerText;
  navigator.clipboard.writeText(v);
  toast('Copied: ' + v);
}

async function refreshAll(manual = false) {
  try {
    const r = await fetch('/status?t=' + Date.now());
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const s = await r.json();

    const pill = document.getElementById('status-pill');
    pill.className = 'pill ' + (s.state || 'sleeping');
    pill.innerText = s.state === 'online'
      ? 'ONLINE • Purpur 1.21.1'
      : s.state === 'booting'
        ? 'STARTING...'
        : 'OFFLINE / SLEEPING';

    document.getElementById('m-addr').innerText = s.addr || 'sleeping';
    document.getElementById('m-ts').innerText = s.ts || 'none';
    document.getElementById('m-bedrock').innerText = s.ts && s.ts !== 'none'
      ? 'Bedrock UDP: ' + s.ts.replace(':25565', ':19132')
      : 'Bedrock UDP: :19132 (via Tailscale)';
    document.getElementById('m-players').innerText = (s.players || 0) + ' / 55';
    document.getElementById('m-plist').innerText = (s.playerList && s.playerList.length) ? s.playerList.join(', ') : 'No players online';
    document.getElementById('m-ram').innerText = (s.memUsedMb || 0) + ' MB / ' + (s.memTotalMb || 8192) + ' MB • ' + fmtUptime(s.uptimeSeconds || 0);
    document.getElementById('m-cs').innerText = 'Codespace: ' + (s.codespace || 'none') + ' (' + (s.account || '') + ')';

    const box = document.getElementById('live-console');
    box.innerHTML = colorizeLogs(s.liveLogs);
    if (document.getElementById('autoscroll').checked) box.scrollTop = box.scrollHeight;

    const logSel = document.getElementById('log-select');
    const curLog = logSel.value;
    const files = s.logFiles && s.logFiles.length ? s.logFiles : ['latest.log'];
    logSel.innerHTML = files.map(f => '<option value="' + escapeHtml(f) + '">' + escapeHtml(f) + '</option>').join('');
    if (curLog && files.includes(curLog)) logSel.value = curLog;

    const cfgSel = document.getElementById('cfg-select');
    if (!cfgSel.options.length && s.configs) {
      cfgSel.innerHTML = s.configs.map(c => '<option value="' + escapeHtml(c) + '">' + escapeHtml(c) + '</option>').join('');
    }

    const plistEl = document.getElementById('plugin-list');
    if (s.plugins && s.plugins.length) {
      plistEl.innerHTML = s.plugins.map(p =>
        '<span class="plugin-pill">' + escapeHtml(p) + ' <button onclick="delPlugin(\\'' + escapeHtml(p) + '\\')">✕</button></span>'
      ).join('');
    } else {
      plistEl.innerHTML = '<span style="color:#9ca3af">No plugins reported yet (stop &amp; start the Codespace once to load the updated agent).</span>';
    }

    const plEl = document.getElementById('players-list');
    if (s.playerList && s.playerList.length) {
      plEl.innerHTML = s.playerList.map(p =>
        '<div class="player-row"><b>' + escapeHtml(p) + '</b><div>' +
        '<button class="btn ghost" style="padding:5px 10px;font-size:12px" onclick="runRaw(\\'op ' + escapeHtml(p) + '\\')">OP</button> ' +
        '<button class="btn yellow" style="padding:5px 10px;font-size:12px" onclick="runRaw(\\'kick ' + escapeHtml(p) + '\\')">Kick</button> ' +
        '<button class="btn red" style="padding:5px 10px;font-size:12px" onclick="runRaw(\\'ban ' + escapeHtml(p) + '\\')">Ban</button>' +
        '</div></div>'
      ).join('');
    } else {
      plEl.innerHTML = '<span style="color:#9ca3af">No players currently online.</span>';
    }

    if (manual) toast('Status refreshed');
  } catch (e) {
    document.getElementById('status-pill').innerText = 'Error: ' + e.message;
  }
}

async function serverAction(ep) {
  toast('Sending request...');
  const r = await api(ep);
  toast(r.output || JSON.stringify(r));
  setTimeout(refreshAll, 1500);
}

async function sendCmd() {
  const inp = document.getElementById('cmd-input');
  const cmd = inp.value.trim();
  if (!cmd) return;
  inp.value = '';
  const r = await api('/api/cmd', { command: cmd });
  document.getElementById('cmd-out').innerText = '> ' + cmd + '\\n' + (r.output || '(no output)');
  setTimeout(refreshAll, 1200);
}

async function runRaw(cmd) {
  const r = await api('/api/cmd', { command: cmd });
  toast(r.output || 'Executed: ' + cmd);
  setTimeout(refreshAll, 1200);
}

function quickPlayer(action) {
  const name = document.getElementById('p-name').value.trim();
  if (!name) return toast('Enter a player name first');
  runRaw(action + ' ' + name);
}

async function loadPastLog() {
  const file = document.getElementById('log-select').value;
  document.getElementById('past-log-view').innerText = 'Loading ' + file + '...';
  const r = await api('/api/log/read', { file });
  document.getElementById('past-log-view').innerHTML = colorizeLogs(r.output || '');
}

async function installModrinth(slug) {
  toast('Installing ' + slug + '...');
  const r = await api('/api/plugin/modrinth', { slug });
  toast(r.output || 'Done');
  setTimeout(refreshAll, 1500);
}

async function installCustom() {
  const url = document.getElementById('plug-url').value.trim();
  const filename = document.getElementById('plug-fn').value.trim() || 'custom.jar';
  if (!url) return toast('Enter a .jar URL');
  const r = await api('/api/plugin/install', { url, filename });
  toast(r.output || 'Done');
  setTimeout(refreshAll, 1500);
}

async function delPlugin(filename) {
  if (!confirm('Delete ' + filename + '?')) return;
  const r = await api('/api/plugin/delete', { filename });
  toast(r.output || 'Deleted');
  setTimeout(refreshAll, 1200);
}

async function loadCfg() {
  const file = document.getElementById('cfg-select').value;
  toast('Loading ' + file + '...');
  const r = await api('/api/config/read', { file });
  if (r.ok) document.getElementById('cfg-editor').value = r.output || '';
  else toast(r.output || 'Failed to read');
}

async function saveCfg() {
  const file = document.getElementById('cfg-select').value;
  const content = document.getElementById('cfg-editor').value;
  const r = await api('/api/config/write', { file, content });
  toast(r.output || 'Saved');
}

async function loadOptions() {
  const r = await api('/api/config/read', { file: 'server.properties' });
  if (!r.ok) return toast(r.output || 'Start server to load options');
  rawProps = r.output || '';
  const map = {};
  rawProps.split('\\n').forEach(l => {
    if (l.includes('=') && !l.trim().startsWith('#')) {
      const i = l.indexOf('=');
      map[l.slice(0, i).trim()] = l.slice(i + 1).trim();
    }
  });
  ['motd','max-players','gamemode','difficulty','online-mode','pvp','white-list','view-distance','simulation-distance'].forEach(k => {
    const el = document.getElementById('opt-' + k);
    if (el && map[k] !== undefined) el.value = map[k];
  });
  toast('Loaded server.properties');
}

async function saveOptions() {
  const updates = {};
  ['motd','max-players','gamemode','difficulty','online-mode','pvp','white-list','view-distance','simulation-distance'].forEach(k => {
    const el = document.getElementById('opt-' + k);
    if (el) updates[k] = el.value;
  });
  const lines = (rawProps || '').split('\\n');
  const seen = new Set();
  const out = lines.map(l => {
    if (l.includes('=') && !l.trim().startsWith('#')) {
      const k = l.slice(0, l.indexOf('=')).trim();
      if (updates[k] !== undefined) { seen.add(k); return k + '=' + updates[k]; }
    }
    return l;
  });
  Object.keys(updates).forEach(k => { if (!seen.has(k)) out.push(k + '=' + updates[k]); });
  const r = await api('/api/config/write', { file: 'server.properties', content: out.join('\\n') + '\\n' });
  toast(r.ok ? 'Saved! Click Restart to apply changes.' : (r.output || 'Save failed'));
}

refreshAll();
setInterval(refreshAll, 5000);
</script>
</body>
</html>`;
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = u.pathname;

  if (p === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }

  if (p === '/set-ip') {
    if (u.searchParams.get('addr')) state.addr = u.searchParams.get('addr');
    if (u.searchParams.get('ts')) state.ts = u.searchParams.get('ts');
    if (u.searchParams.get('state')) state.state = u.searchParams.get('state');
    state.lastHeartbeat = Date.now();
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }

  if (p === '/get-ip') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end(getStatusObject().addr);
  }

  if (p === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(getStatusObject()));
  }

  if (p === '/wake') {
    const msg = await triggerWakeAll(true);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end(msg);
  }

  if (p === '/admin') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(renderAdminHtml());
  }

  if (p === '/agent/heartbeat' && req.method === 'POST') {
    if (!checkAuth(req)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    const body = await readBody(req);
    Object.assign(state, {
      addr: body.addr || state.addr,
      ts: body.ts || state.ts,
      state: body.state || state.state,
      players: typeof body.players === 'number' ? body.players : state.players,
      playerList: Array.isArray(body.playerList) ? body.playerList : state.playerList,
      plugins: Array.isArray(body.plugins) ? body.plugins : state.plugins,
      configs: Array.isArray(body.configs) ? body.configs : state.configs,
      account: body.account || state.account,
      codespace: body.codespace || state.codespace,
      uptimeSeconds: typeof body.uptimeSeconds === 'number' ? body.uptimeSeconds : state.uptimeSeconds,
      memUsedMb: typeof body.memUsedMb === 'number' ? body.memUsedMb : state.memUsedMb,
      memTotalMb: typeof body.memTotalMb === 'number' ? body.memTotalMb : state.memTotalMb,
      liveLogs: typeof body.liveLogs === 'string' ? body.liveLogs : state.liveLogs,
      logFiles: Array.isArray(body.logFiles) ? body.logFiles : state.logFiles,
      lastHeartbeat: Date.now(),
    }); if (state.state === 'online' && state.players === 0) { if (!zeroPlayersSince) zeroPlayersSince = Date.now(); } else { zeroPlayersSince = null; }
    const out = pendingTasks;
    pendingTasks = [];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ tasks: out }));
  }

  if (p === '/agent/result' && req.method === 'POST') {
    if (!checkAuth(req)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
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
    let result = { ok: false, output: 'Unknown API route' };

    if (p === '/api/start') {
      result = { ok: true, output: await triggerWakeAll(true) };
    } else if (p === '/api/restart') {
      result = await enqueueTask('restart');
    } else if (p === '/api/stop') {
      result = await stopAllCodespaces();
    } else if (p === '/api/cmd') {
      result = await enqueueTask('cmd', { command: body.command || '' });
    } else if (p === '/api/log/read') {
      result = await enqueueTask('read_log', { file: body.file || 'latest.log' }, 15000);
    } else if (p === '/api/plugin/install') {
      result = await enqueueTask('install_plugin', { url: body.url, filename: body.filename }, 25000);
    } else if (p === '/api/plugin/modrinth') {
      try {
        const slug = (body.slug || '').trim().toLowerCase();
        const r = await httpsJson(`https://api.modrinth.com/v2/project/${encodeURIComponent(slug)}/version`);
        const fileObj = r.data && r.data[0] && r.data[0].files && r.data[0].files[0];
        if (fileObj && fileObj.url) {
          result = await enqueueTask('install_plugin', { url: fileObj.url, filename: fileObj.filename || `${slug}.jar` }, 25000);
        } else {
          result = { ok: false, output: `Could not find Modrinth download for ${slug}` };
        }
      } catch (e) {
        result = { ok: false, output: e.message };
      }
    } else if (p === '/api/plugin/delete') {
      result = await enqueueTask('delete_plugin', { filename: body.filename });
    } else if (p === '/api/config/read') {
      result = await enqueueTask('read_config', { file: body.file });
    } else if (p === '/api/config/write') {
      result = await enqueueTask('write_config', { file: body.file, content: body.content });
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(result));
  }

  if (getStatusObject().state === 'sleeping') {
    triggerWakeAll(false).catch(() => {});
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(renderPublicHtml());
});

server.listen(PORT, () => {
  console.log(`CORNEA SMP Waker & Aternos Panel running on port ${PORT}`);
});

setInterval(() => {
  httpsJson(`${SELF_URL}/health`).catch(() => {});
}, 10 * 60 * 1000);
setInterval(() => { if (state.state === 'online' && zeroPlayersSince && Date.now() - zeroPlayersSince >= IDLE_STOP_MS) { stopAllCodespaces('15-min idle auto-stop').catch(() => {}); } }, 30000);
