const http = require('http');
const crypto = require('crypto');

const TARGET_REPO = (process.env.TARGET_REPO || 'currentastic567/mc-8gb-server-v2').trim().toLowerCase();
const SELF_URL = (process.env.RENDER_EXTERNAL_URL || 'https://mc-waker-npdx.onrender.com').replace(/\/$/, '');
const ADMIN_SECRET = (process.env.ADMIN_PASS || 'gemini56').trim();
const DISCORD_TOKEN = (process.env.DISCORD_BOT_TOKEN || '').trim();

const ACCOUNTS = [
  { token: (process.env.GH_TOKEN_1 || '').trim(), label: "Account 1 (currentastic567)" },
  { token: (process.env.GH_TOKEN_2 || '').trim(), label: "Account 2 (CURRENTASTIC56)" },
  { token: (process.env.GH_TOKEN_3 || '').trim(), label: "Account 3" },
  { token: (process.env.GH_TOKEN_4 || '').trim(), label: "Account 4" },
].filter(a => a.token);

let currentBackendAddress = "sleeping";
let tailscaleAddress = "none";
let serverState = "sleeping"; // sleeping | booting | online
let playerCount = 0;
let playerList = [];
let installedPlugins = [];
let editableConfigs = [];
let activeAccount = "";
let activeCodespace = "";
let uptimeSeconds = 0;
let lastHeartbeat = 0;
let lastWakeAttempt = 0;
let lastWakeMessage = "Idle";

const pendingTasks = [];
const taskResults = new Map();

function ghHeaders(token) {
  return {
    'Accept': 'application/vnd.github+json',
    'Authorization': `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'MC-Cluster-Waker-v3'
  };
}

function fmtUptime(sec) {
  if (!sec || sec < 0) return "0m";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0 ? `${h}h ${m}m` : m > 0 ? `${m}m ${s}s` : `${s}s`;
}

async function wakeAccount(acc) {
  const headers = ghHeaders(acc.token);
  try {
    const listRes = await fetch('https://api.github.com/user/codespaces', { headers });
    const listData = await listRes.json();
    let cs = null;
    if (listRes.ok && Array.isArray(listData.codespaces)) {
      cs = listData.codespaces.find(
        c => c.repository && c.repository.full_name && c.repository.full_name.toLowerCase() === TARGET_REPO
      );
    }
    if (!cs) return { ok: false, msg: `${acc.label}: No Codespace found for ${TARGET_REPO}` };
    if (cs.state === 'Available' || cs.state === 'Starting' || cs.state === 'Rebuilding') {
      activeCodespace = cs.name;
      activeAccount = acc.label;
      return { ok: true, msg: `${acc.label}: Codespace ${cs.name} is already ${cs.state}` };
    }
    const res = await fetch(`https://api.github.com/user/codespaces/${cs.name}/start`, { method: 'POST', headers });
    if (res.ok) {
      activeCodespace = cs.name;
      activeAccount = acc.label;
      return { ok: true, msg: `Waking ${cs.name} on ${acc.label}` };
    }
    const errText = await res.text().catch(() => '');
    return { ok: false, msg: `${acc.label} start error ${res.status}: ${errText.slice(0, 120)}` };
  } catch (e) {
    return { ok: false, msg: `${acc.label} exception: ${e.message}` };
  }
}

async function triggerWakeAll(force = false) {
  const now = Date.now();
  if (!force && (now - lastWakeAttempt) < 25000) return lastWakeMessage;
  lastWakeAttempt = now;
  const logs = [];
  for (const acc of ACCOUNTS) {
    const r = await wakeAccount(acc);
    logs.push(r.msg);
    if (r.ok) break;
  }
  lastWakeMessage = logs.join(' | ') || 'No accounts configured';
  return lastWakeMessage;
}

function getEffectiveState() {
  const ageSec = lastHeartbeat ? Math.floor((Date.now() - lastHeartbeat) / 1000) : 999999;
  const alive = ageSec < 60 && currentBackendAddress && currentBackendAddress !== 'sleeping' && currentBackendAddress !== '127.0.0.1:25565';
  if (!alive) return { alive: false, state: 'sleeping', ageSec };
  return { alive: true, state: serverState === 'online' ? 'online' : 'booting', ageSec };
}

function enqueueTask(task) {
  const id = crypto.randomBytes(6).toString('hex');
  pendingTasks.push({ id, ...task, createdAt: Date.now() });
  return id;
}

async function waitForTask(id, timeoutMs = 18000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (taskResults.has(id)) {
      const res = taskResults.get(id);
      taskResults.delete(id);
      return res;
    }
    await new Promise(r => setTimeout(r, 500));
  }
  return { id, ok: false, output: 'Timed out waiting for Codespace agent (is the server awake?)' };
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', chunk => { data += chunk; if (data.length > 2e6) req.destroy(); });
    req.on('end', () => resolve(data));
  });
}

function getStatusObject() {
  const st = getEffectiveState();
  const tsHost = tailscaleAddress && tailscaleAddress !== 'none' ? tailscaleAddress.split(':')[0] : 'none';
  return {
    targetRepo: TARGET_REPO,
    state: st.state,
    alive: st.alive,
    publicIp: st.alive ? currentBackendAddress : 'sleeping',
    tailscaleIp: tailscaleAddress,
    bedrockTailscaleIp: tsHost !== 'none' ? `${tsHost}:19132` : 'none',
    players: st.alive ? playerCount : 0,
    playerList: st.alive ? playerList : [],
    plugins: installedPlugins,
    configs: editableConfigs,
    activeAccount,
    activeCodespace,
    uptimeSeconds: st.alive ? uptimeSeconds : 0,
    uptimeText: st.alive ? fmtUptime(uptimeSeconds) : '0m',
    heartbeatAgeSeconds: st.ageSec,
    discordBotConnected: discordReady,
    lastWakeMessage,
  };
}

// --- Optional Built-in Discord Bot (activates automatically when DISCORD_BOT_TOKEN is set) ---
let discordReady = false;
async function discordSend(channelId, content) {
  if (!DISCORD_TOKEN) return;
  await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
    method: 'POST',
    headers: { 'Authorization': `Bot ${DISCORD_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: String(content).slice(0, 1950) })
  }).catch(() => {});
}

async function handleDiscordCommand(channelId, content) {
  const txt = content.trim();
  if (!txt.startsWith('!')) return;
  const [rawCmd, ...rest] = txt.slice(1).split(/\s+/);
  const cmd = rawCmd.toLowerCase();
  const arg = rest.join(' ');
  const st = getStatusObject();

  if (cmd === 'help') {
    return discordSend(channelId,
      `**8GB Purpur Cluster Commands**\n` +
      `\`!status\` — Online/offline, uptime, Codespace, IPs & joined players\n` +
      `\`!players\` — Who is currently online\n` +
      `\`!start\` — Wake the server\n` +
      `\`!restart\` — Restart Purpur cleanly\n` +
      `\`!stop\` — Save world & hibernate Codespace\n` +
      `\`!plugins\` — List installed plugins\n` +
      `\`!cmd <command>\` — Run Minecraft console command (e.g. \`!cmd op Steve\`)`
    );
  }
  if (cmd === 'status') {
    const pStr = st.playerList.length ? st.playerList.join(', ') : 'None';
    return discordSend(channelId,
      `**Status:** ${st.state.toUpperCase()} | **Uptime:** ${st.uptimeText}\n` +
      `**Codespace:** \`${st.activeCodespace || 'none'}\` (${st.activeAccount || 'n/a'})\n` +
      `**Public Asia IP (Java):** \`${st.publicIp}\`\n` +
      `**Tailscale IP (Java / Bedrock):** \`${st.tailscaleIp}\` / \`${st.bedrockTailscaleIp}\`\n` +
      `**Players (${st.players}/55):** ${pStr}\n` +
      `**Admin Panel:** ${SELF_URL}/admin`
    );
  }
  if (cmd === 'players') {
    return discordSend(channelId, `**Players (${st.players}/55):** ${st.playerList.length ? st.playerList.join(', ') : 'No one online right now.'}`);
  }
  if (cmd === 'plugins') {
    return discordSend(channelId, `**Installed Plugins (${st.plugins.length}):** ${st.plugins.join(', ') || 'None reported yet'}`);
  }
  if (cmd === 'start') {
    const msg = await triggerWakeAll(true);
    return discordSend(channelId, `⚡ **Start triggered:** ${msg}\nCheck \`!status\` in ~30s for the live IP.`);
  }
  if (cmd === 'restart') {
    const id = enqueueTask({ action: 'restart' });
    const res = await waitForTask(id, 15000);
    return discordSend(channelId, `🔄 **Restart:** ${res.output}`);
  }
  if (cmd === 'stop') {
    const id = enqueueTask({ action: 'stop' });
    const res = await waitForTask(id, 15000);
    return discordSend(channelId, `💤 **Stop:** ${res.output}`);
  }
  if (cmd === 'cmd') {
    if (!arg) return discordSend(channelId, 'Usage: `!cmd <minecraft command>`');
    const id = enqueueTask({ action: 'cmd', command: arg });
    const res = await waitForTask(id, 15000);
    return discordSend(channelId, `\`\`\`\n${res.output}\n\`\`\``);
  }
}

function startDiscordBot() {
  if (!DISCORD_TOKEN || typeof WebSocket === 'undefined') return;
  let hbTimer = null;
  let seq = null;
  const connect = () => {
    const ws = new WebSocket('wss://gateway.discord.gg/?v=10&encoding=json');
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.s) seq = msg.s;
        if (msg.op === 10) {
          const interval = msg.d.heartbeat_interval;
          clearInterval(hbTimer);
          hbTimer = setInterval(() => {
            if (ws.readyState === 1) ws.send(JSON.stringify({ op: 1, d: seq }));
          }, interval);
          ws.send(JSON.stringify({
            op: 2,
            d: {
              token: DISCORD_TOKEN,
              intents: 33281, // GUILDS + GUILD_MESSAGES + MESSAGE_CONTENT
              properties: { os: 'linux', browser: 'mc-waker', device: 'mc-waker' }
            }
          }));
        } else if (msg.t === 'READY') {
          discordReady = true;
          console.log('[Discord] Bot connected as', msg.d.user.username);
        } else if (msg.t === 'MESSAGE_CREATE' && msg.d && !msg.d.author?.bot) {
          handleDiscordCommand(msg.d.channel_id, msg.d.content || '').catch(() => {});
        }
      } catch {}
    };
    ws.onclose = () => {
      discordReady = false;
      clearInterval(hbTimer);
      setTimeout(connect, 8000);
    };
    ws.onerror = () => {};
  };
  connect();
}
startDiscordBot();

function renderAdminHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>MC Cluster Admin Panel</title>
  <style>
    body{background:#0b1120;color:#f1f5f9;font-family:system-ui,sans-serif;margin:0;padding:18px}
    .wrap{max-width:860px;margin:auto}
    .card{background:#1e293b;border-radius:14px;padding:18px;margin-bottom:16px;border:1px solid #334155}
    h2,h3{margin:0 0 12px}
    .row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
    button{background:#3b82f6;color:#fff;border:none;padding:9px 15px;border-radius:8px;font-weight:600;cursor:pointer}
    button.green{background:#16a34a} button.amber{background:#d97706} button.red{background:#dc2626} button.gray{background:#475569}
    input,select,textarea{background:#0f172a;color:#f8fafc;border:1px solid #334155;border-radius:8px;padding:9px;font-family:ui-monospace,monospace}
    textarea{width:100%;min-height:240px;box-sizing:border-box;font-size:13px}
    pre{background:#090d16;padding:12px;border-radius:8px;overflow:auto;font-size:13px;color:#38bdf8;white-space:pre-wrap}
    .pill{display:inline-block;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:700;background:#334155;margin-right:6px}
  </style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <div class="row" style="justify-content:space-between">
      <h2>⚙️ 8GB Purpur Admin Control Panel</h2>
      <a href="/" style="color:#60a5fa;text-decoration:none;font-size:14px">← Public Status Page</a>
    </div>
    <div class="row">
      <input id="pass" type="password" placeholder="Admin password" value="gemini56" style="width:200px">
      <button class="green" onclick="doAction('/api/start')">▶ Start / Wake</button>
      <button class="amber" onclick="doAction('/api/restart')">🔄 Restart</button>
      <button class="red" onclick="doAction('/api/stop')">⏹ Stop & Hibernate</button>
      <button class="gray" onclick="refreshStatus()">↻ Refresh</button>
    </div>
    <div id="statusBox" style="margin-top:14px;font-size:14px;line-height:1.6">Loading status...</div>
  </div>

  <div class="card">
    <h3>🖥️ Live Server Console (RCON)</h3>
    <div class="row">
      <input id="cmdIn" placeholder="e.g. op YourName, say Hello, plugins, whitelist add Steve" style="flex:1;min-width:240px" onkeydown="if(event.key==='Enter')runCmd()">
      <button onclick="runCmd()">Send Command</button>
    </div>
    <pre id="cmdOut">Ready.</pre>
  </div>

  <div class="card">
    <h3>🧩 Plugin Manager (Cracked + GeyserMC Ready)</h3>
    <div id="pluginList" style="margin-bottom:12px">Loading plugins...</div>
    <div class="row" style="margin-bottom:10px">
      <input id="plugUrl" placeholder="Direct .jar download URL (Modrinth / Hangar / GitHub)" style="flex:2;min-width:220px">
      <input id="plugName" placeholder="PluginName.jar" style="flex:1;min-width:140px">
      <button class="green" onclick="installPlugin()">Install Plugin</button>
    </div>
    <div class="row" style="font-size:12px;color:#94a3b8">
      Quick install:
      <button class="gray" onclick="quickInstall('https://cdn.modrinth.com/data/hXiMcJxT/versions/latest','EssentialsX.jar','essentialsx')">EssentialsX</button>
      <button class="gray" onclick="quickInstall('','LuckPerms.jar','luckperms')">LuckPerms</button>
      <button class="gray" onclick="quickInstall('','Chunky.jar','chunky')">Chunky</button>
      <button class="gray" onclick="quickInstall('','AuthMe.jar','authmereloaded')">AuthMe (Cracked Login)</button>
    </div>
    <pre id="plugOut" style="margin-top:10px">Changes apply after clicking Restart.</pre>
  </div>

  <div class="card">
    <h3>📝 Config File Editor</h3>
    <div class="row" style="margin-bottom:10px">
      <select id="cfgSelect">
        <option value="server.properties">server.properties (Cracked / MOTD / Max Players)</option>
        <option value="geyser-config.yml">Geyser-Spigot/config.yml (Bedrock Crossplay)</option>
        <option value="floodgate-config.yml">floodgate/config.yml</option>
        <option value="spigot.yml">spigot.yml</option>
        <option value="bukkit.yml">bukkit.yml</option>
        <option value="ops.json">ops.json</option>
        <option value="whitelist.json">whitelist.json</option>
      </select>
      <button class="gray" onclick="loadCfg()">Load File</button>
      <button class="green" onclick="saveCfg()">Save File</button>
    </div>
    <textarea id="cfgText" placeholder="Click Load File to view and edit..."></textarea>
    <pre id="cfgOut" style="margin-top:10px">Select a file and click Load File.</pre>
  </div>
</div>
<script>
const hdr = () => ({'Content-Type':'application/json','X-Admin-Secret':document.getElementById('pass').value});
async function refreshStatus() {
  const st = await (await fetch('/status')).json();
  document.getElementById('statusBox').innerHTML =
    '<span class="pill">State: '+st.state.toUpperCase()+'</span>' +
    '<span class="pill">Uptime: '+st.uptimeText+'</span>' +
    '<span class="pill">Codespace: '+(st.activeCodespace||'none')+' ('+(st.activeAccount||'n/a')+')</span>' +
    '<span class="pill">Discord Bot: '+(st.discordBotConnected?'ONLINE':'Not Configured')+'</span><br>' +
    '<b>Public Java IP:</b> <code>'+st.publicIp+'</code> &nbsp;|&nbsp; ' +
    '<b>Tailscale (Java / Bedrock):</b> <code>'+st.tailscaleIp+'</code> / <code>'+st.bedrockTailscaleIp+'</code><br>' +
    '<b>Players ('+st.players+'/55):</b> '+(st.playerList.length?st.playerList.join(', '):'None online');
  const pl = document.getElementById('pluginList');
  pl.innerHTML = st.plugins.length ? st.plugins.map(p =>
    '<span class="pill" style="margin-bottom:6px">'+p+' <a href="#" onclick="delPlugin(\''+p+'\');return false" style="color:#f87171;margin-left:4px;text-decoration:none">✕</a></span>'
  ).join('') : '<i>No plugins reported yet (wake server first).</i>';
}
async function doAction(ep) {
  document.getElementById('cmdOut').textContent = 'Running '+ep+'...';
  const r = await (await fetch(ep,{method:'POST',headers:hdr()})).json();
  document.getElementById('cmdOut').textContent = r.output || JSON.stringify(r);
  setTimeout(refreshStatus, 2000);
}
async function runCmd() {
  const command = document.getElementById('cmdIn').value.trim();
  if (!command) return;
  document.getElementById('cmdOut').textContent = 'Executing: '+command+'...';
  const r = await (await fetch('/api/cmd',{method:'POST',headers:hdr(),body:JSON.stringify({command})})).json();
  document.getElementById('cmdOut').textContent = r.output || JSON.stringify(r);
}
async function installPlugin() {
  const url = document.getElementById('plugUrl').value.trim();
  const filename = document.getElementById('plugName').value.trim();
  if (!url || !filename) return;
  document.getElementById('plugOut').textContent = 'Downloading '+filename+'...';
  const r = await (await fetch('/api/plugin/install',{method:'POST',headers:hdr(),body:JSON.stringify({url,filename})})).json();
  document.getElementById('plugOut').textContent = r.output || JSON.stringify(r);
  refreshStatus();
}
async function quickInstall(_, filename, slug) {
  document.getElementById('plugOut').textContent = 'Fetching latest '+slug+' from Modrinth...';
  const r = await (await fetch('/api/plugin/modrinth',{method:'POST',headers:hdr(),body:JSON.stringify({slug,filename})})).json();
  document.getElementById('plugOut').textContent = r.output || JSON.stringify(r);
  refreshStatus();
}
async function delPlugin(filename) {
  if (!confirm('Delete '+filename+'?')) return;
  const r = await (await fetch('/api/plugin/delete',{method:'POST',headers:hdr(),body:JSON.stringify({filename})})).json();
  document.getElementById('plugOut').textContent = r.output || JSON.stringify(r);
  refreshStatus();
}
async function loadCfg() {
  const file = document.getElementById('cfgSelect').value;
  document.getElementById('cfgOut').textContent = 'Loading '+file+'...';
  const r = await (await fetch('/api/config/read',{method:'POST',headers:hdr(),body:JSON.stringify({file})})).json();
  if (r.ok) { document.getElementById('cfgText').value = r.output; document.getElementById('cfgOut').textContent = 'Loaded '+file; }
  else { document.getElementById('cfgOut').textContent = r.output; }
}
async function saveCfg() {
  const file = document.getElementById('cfgSelect').value;
  const content = document.getElementById('cfgText').value;
  document.getElementById('cfgOut').textContent = 'Saving '+file+'...';
  const r = await (await fetch('/api/config/write',{method:'POST',headers:hdr(),body:JSON.stringify({file,content})})).json();
  document.getElementById('cfgOut').textContent = r.output || JSON.stringify(r);
}
refreshStatus();
setInterval(refreshStatus, 8000);
</script>
</body></html>`;
}

function checkAuth(req) {
  return (req.headers['x-admin-secret'] || '').trim() === ADMIN_SECRET;
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok\n');
  }

  // Legacy GET /set-ip compatibility
  if (url.pathname === '/set-ip') {
    const addr = (url.searchParams.get('addr') || '').trim();
    const ts = (url.searchParams.get('ts') || '').trim();
    const state = (url.searchParams.get('state') || '').trim().toLowerCase();
    if (addr === 'sleeping' || state === 'sleeping') {
      currentBackendAddress = 'sleeping';
      serverState = 'sleeping';
      playerCount = 0;
      playerList = [];
      lastHeartbeat = 0;
    } else if (addr) {
      currentBackendAddress = addr;
      if (ts && ts !== 'none') tailscaleAddress = ts;
      serverState = state === 'online' ? 'online' : 'booting';
      lastHeartbeat = Date.now();
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end(`Saved: ${currentBackendAddress}\n`);
  }

  // New rich JSON heartbeat from agent_daemon.py
  if (url.pathname === '/agent/heartbeat' && req.method === 'POST') {
    if (!checkAuth(req)) { res.writeHead(403); return res.end('Forbidden'); }
    const body = JSON.parse((await readBody(req)) || '{}');
    if (body.addr && body.addr !== 'booting') currentBackendAddress = body.addr;
    if (body.ts && body.ts !== 'none') tailscaleAddress = body.ts;
    serverState = body.state === 'online' ? 'online' : 'booting';
    playerCount = Number(body.players || 0);
    if (Array.isArray(body.playerList)) playerList = body.playerList;
    if (Array.isArray(body.plugins)) installedPlugins = body.plugins;
    if (Array.isArray(body.configs)) editableConfigs = body.configs;
    if (body.account) activeAccount = body.account;
    if (body.codespace) activeCodespace = body.codespace;
    if (typeof body.uptimeSeconds === 'number') uptimeSeconds = body.uptimeSeconds;
    lastHeartbeat = Date.now();

    const tasks = pendingTasks.splice(0, pendingTasks.length);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, tasks }));
  }

  if (url.pathname === '/agent/result' && req.method === 'POST') {
    if (!checkAuth(req)) { res.writeHead(403); return res.end('Forbidden'); }
    const body = JSON.parse((await readBody(req)) || '{}');
    if (body.id) taskResults.set(body.id, body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (url.pathname === '/get-ip') {
    const st = getEffectiveState();
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end(st.alive ? currentBackendAddress : 'sleeping');
  }

  if (url.pathname === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(getStatusObject(), null, 2));
  }

  if (url.pathname === '/wake') {
    const msg = await triggerWakeAll(true);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end(msg + '\n');
  }

  if (url.pathname === '/admin') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(renderAdminHtml());
  }

  // Admin API routes
  if (url.pathname.startsWith('/api/') && req.method === 'POST') {
    if (!checkAuth(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, output: 'Invalid admin password.' }));
    }
    const body = JSON.parse((await readBody(req)) || '{}');
    let out;
    if (url.pathname === '/api/start') {
      out = { ok: true, output: await triggerWakeAll(true) };
    } else if (url.pathname === '/api/restart') {
      out = await waitForTask(enqueueTask({ action: 'restart' }));
    } else if (url.pathname === '/api/stop') {
      out = await waitForTask(enqueueTask({ action: 'stop' }));
    } else if (url.pathname === '/api/cmd') {
      out = await waitForTask(enqueueTask({ action: 'cmd', command: body.command || '' }));
    } else if (url.pathname === '/api/plugin/install') {
      out = await waitForTask(enqueueTask({ action: 'install_plugin', url: body.url, filename: body.filename }), 25000);
    } else if (url.pathname === '/api/plugin/modrinth') {
      try {
        const mr = await (await fetch(`https://api.modrinth.com/v2/project/${encodeURIComponent(body.slug)}/version`)).json();
        const dlUrl = mr?.[0]?.files?.[0]?.url;
        if (!dlUrl) out = { ok: false, output: `Could not find Modrinth download for ${body.slug}` };
        else out = await waitForTask(enqueueTask({ action: 'install_plugin', url: dlUrl, filename: body.filename }), 25000);
      } catch (e) {
        out = { ok: false, output: e.message };
      }
    } else if (url.pathname === '/api/plugin/delete') {
      out = await waitForTask(enqueueTask({ action: 'delete_plugin', filename: body.filename }));
    } else if (url.pathname === '/api/config/read') {
      out = await waitForTask(enqueueTask({ action: 'read_config', file: body.file }));
    } else if (url.pathname === '/api/config/write') {
      out = await waitForTask(enqueueTask({ action: 'write_config', file: body.file, content: body.content }));
    } else {
      res.writeHead(404); return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(out));
  }

  // Public Player Dashboard
  const st = getStatusObject();
  let wakeStatus = st.state === 'online'
    ? `Purpur 1.21.1 (Cracked + GeyserMC) is ONLINE — Uptime: ${st.uptimeText}`
    : st.state === 'booting'
      ? `Tunnel is active; Purpur 1.21.1 is finishing startup...`
      : await triggerWakeAll(false);

  const badgeText = st.state === 'online'
    ? '● ONLINE (Purpur 1.21.1)'
    : st.state === 'booting'
      ? '⚡ BOOTING PURPUR (~20s)...'
      : '💤 WAKING 8GB CODESPACE (~45s)...';
  const badgeColor = st.state === 'online' ? '#16a34a' : st.state === 'booting' ? '#2563eb' : '#d97706';

  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <meta http-equiv="refresh" content="${st.state === 'online' ? 30 : 8}">
  <title>8GB India Minecraft Cluster</title>
  <style>
    body{background:#0f172a;color:#f8fafc;font-family:system-ui,sans-serif;text-align:center;padding:24px;margin:0}
    .card{background:#1e293b;max-width:480px;margin:20px auto;padding:26px;border-radius:16px;box-shadow:0 12px 32px rgba(0,0,0,.35)}
    .badge{display:inline-block;padding:7px 16px;border-radius:999px;font-weight:700;font-size:14px;background:${badgeColor};color:#fff;margin:8px 0 12px}
    .sub{font-size:13px;color:#94a3b8;margin:0 0 18px}
    .label{font-size:13px;color:#cbd5e1;font-weight:600;margin:16px 0 6px;text-align:left}
    .ip-box{background:#090d16;padding:14px;border-radius:10px;font-family:ui-monospace,monospace;font-size:15px;color:#38bdf8;word-break:break-all;border:1px solid #334155}
    .btn{background:#3b82f6;color:#fff;border:none;padding:11px 18px;border-radius:9px;font-weight:600;font-size:14px;cursor:pointer;margin-top:10px;width:100%}
    .btn-sec{background:#334155}
    .meta{margin-top:16px;font-size:12px;color:#94a3b8;line-height:1.6}
  </style>
</head>
<body>
  <div class="card">
    <h2 style="margin:0 0 6px">🇮🇳 8GB Purpur Cluster</h2>
    <div class="badge">${badgeText}</div>
    <p class="sub">${wakeStatus}</p>

    <div class="label">Public Low-Ping Asia IP (Java, Cracked OK, No App):</div>
    <div class="ip-box">${st.alive ? st.publicIp : 'Starting Asia Pinggy tunnel...'}</div>
    <button class="btn" onclick="copyText('${st.alive ? st.publicIp : ''}',this)">Copy Public Java IP</button>

    ${st.tailscaleIp && st.tailscaleIp !== 'none' ? `
    <div class="label">Direct Tailscale IP (~30ms — Java :25565 / Bedrock :19132):</div>
    <div class="ip-box">${st.tailscaleIp}</div>
    <button class="btn btn-sec" onclick="copyText('${st.tailscaleIp}',this)">Copy Tailscale IP</button>` : ''}

    <div class="meta">
      Players (${st.players}/55): ${st.playerList.length ? st.playerList.join(', ') : 'None'}<br>
      Codespace: ${st.activeCodespace || 'idle'} &bull; <a href="/admin" style="color:#60a5fa">Admin Panel</a>
    </div>
  </div>
  <script>
    function copyText(v,b){if(!v||v==='sleeping')return;navigator.clipboard.writeText(v).then(()=>{const o=b.textContent;b.textContent='Copied!';setTimeout(()=>b.textContent=o,1500);});}
  </script>
</body></html>`);
}).listen(process.env.PORT || 3000, () => {
  console.log(`MC Waker v3 listening on port ${process.env.PORT || 3000}`);
});

setInterval(() => {
  fetch(`${SELF_URL}/health`).catch(() => {});
}, 600000);
