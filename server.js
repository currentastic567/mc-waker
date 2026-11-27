const http = require('http');

const TARGET_REPO = (process.env.TARGET_REPO || 'currentastic567/mc-8gb-server-v2').trim().toLowerCase();
const SELF_URL = (process.env.RENDER_EXTERNAL_URL || 'https://mc-waker-npdx.onrender.com').replace(/\/$/, '');

const ACCOUNTS = [
  { token: (process.env.GH_TOKEN_1 || '').trim(), name: (process.env.CS_NAME_1 || '').trim(), label: "Account 1 (currentastic567)" },
  { token: (process.env.GH_TOKEN_2 || '').trim(), name: (process.env.CS_NAME_2 || '').trim(), label: "Account 2 (CURRENTASTIC56)" }
];

let currentBackendAddress = "sleeping";
let tailscaleAddress = "none";
let serverState = "sleeping";
let playerCount = 0;
let activeAccount = "";
let lastHeartbeat = 0;
let lastWakeAttempt = 0;
let lastWakeMessage = "Idle";

function ghHeaders(token) {
  return {
    'Accept': 'application/vnd.github+json',
    'Authorization': `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'MC-Cluster-Waker-v2'
  };
}

async function wakeAccount(acc) {
  if (!acc.token) return { ok: false, msg: `${acc.label}: Missing token` };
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

    if (!cs) {
      return { ok: false, msg: `${acc.label}: No Codespace found for ${TARGET_REPO}` };
    }

    if (cs.state === 'Available' || cs.state === 'Starting' || cs.state === 'Rebuilding') {
      return { ok: true, msg: `${acc.label}: Codespace ${cs.name} is already ${cs.state}` };
    }

    const res = await fetch(`https://api.github.com/user/codespaces/${cs.name}/start`, {
      method: 'POST',
      headers
    });
    if (res.ok) {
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
  if (!force && (now - lastWakeAttempt) < 25000) {
    return lastWakeMessage;
  }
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
  const alive = ageSec < 95 && currentBackendAddress && currentBackendAddress !== 'sleeping' && currentBackendAddress !== '127.0.0.1:25565';
  if (!alive) return { alive: false, state: 'sleeping', ageSec };
  return { alive: true, state: serverState === 'online' ? 'online' : 'booting', ageSec };
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok\n');
  }

  if (url.pathname === '/set-ip') {
    const addr = (url.searchParams.get('addr') || '').trim();
    const ts = (url.searchParams.get('ts') || '').trim();
    const state = (url.searchParams.get('state') || '').trim().toLowerCase();
    const players = parseInt(url.searchParams.get('players') || '0', 10);
    const acc = (url.searchParams.get('account') || '').trim();

    if (addr) currentBackendAddress = addr;
    if (ts && ts !== 'none') tailscaleAddress = ts;
    if (acc) activeAccount = acc;
    if (!Number.isNaN(players)) playerCount = players;

    if (addr === 'sleeping' || state === 'sleeping') {
      currentBackendAddress = 'sleeping';
      serverState = 'sleeping';
      playerCount = 0;
      lastHeartbeat = 0;
    } else {
      serverState = state === 'online' ? 'online' : 'booting';
      lastHeartbeat = Date.now();
    }

    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end(`Saved: ${currentBackendAddress} (${serverState})\n`);
  }

  if (url.pathname === '/get-ip') {
    const st = getEffectiveState();
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end(st.alive ? currentBackendAddress : 'sleeping');
  }

  if (url.pathname === '/status') {
    const st = getEffectiveState();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      targetRepo: TARGET_REPO,
      state: st.state,
      alive: st.alive,
      publicIp: st.alive ? currentBackendAddress : 'sleeping',
      tailscaleIp: tailscaleAddress,
      players: st.alive ? playerCount : 0,
      activeAccount,
      heartbeatAgeSeconds: st.ageSec,
      lastWakeMessage
    }, null, 2));
  }

  if (url.pathname === '/wake') {
    const msg = await triggerWakeAll(true);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end(msg + '\n');
  }

  const st = getEffectiveState();
  let wakeStatus = st.state === 'online'
    ? `Purpur 1.21.1 is ONLINE and accepting connections (heartbeat ${st.ageSec}s ago).`
    : st.state === 'booting'
      ? `Tunnel is active; Purpur 1.21.1 is finishing startup (${st.ageSec}s ago)...`
      : await triggerWakeAll(false);

  const badgeText = st.state === 'online'
    ? '● ONLINE (Purpur 1.21.1)'
    : st.state === 'booting'
      ? '⚡ BOOTING PURPUR (~20s)...'
      : '💤 WAKING 8GB CODESPACE (~45s)...';

  const badgeColor = st.state === 'online' ? '#16a34a' : st.state === 'booting' ? '#2563eb' : '#d97706';
  const showIp = st.alive ? currentBackendAddress : 'Starting Asia Pinggy tunnel...';

  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="refresh" content="${st.state === 'online' ? 30 : 8}">
  <title>8GB India Minecraft Cluster</title>
  <style>
    body { background:#0f172a; color:#f8fafc; font-family:system-ui,-apple-system,sans-serif; text-align:center; padding:24px; margin:0; }
    .card { background:#1e293b; max-width:480px; margin:24px auto; padding:26px; border-radius:16px; box-shadow:0 12px 32px rgba(0,0,0,0.35); }
    .badge { display:inline-block; padding:7px 16px; border-radius:999px; font-weight:700; font-size:14px; background:${badgeColor}; color:#fff; margin:8px 0 12px; }
    .sub { font-size:13px; color:#94a3b8; margin:0 0 18px; line-height:1.45; }
    .label { font-size:13px; color:#cbd5e1; font-weight:600; margin:16px 0 6px; text-align:left; }
    .ip-box { background:#090d16; padding:14px; border-radius:10px; font-family:ui-monospace,monospace; font-size:15px; color:#38bdf8; word-break:break-all; border:1px solid #334155; }
    .btn { background:#3b82f6; color:#fff; border:none; padding:11px 18px; border-radius:9px; font-weight:600; font-size:14px; cursor:pointer; margin-top:10px; width:100%; }
    .btn:hover { background:#2563eb; }
    .btn-sec { background:#334155; margin-top:14px; }
    .meta { margin-top:16px; font-size:12px; color:#64748b; }
  </style>
</head>
<body>
  <div class="card">
    <h2 style="margin:0 0 6px;">🇮🇳 8GB Purpur Cluster</h2>
    <div class="badge">${badgeText}</div>
    <p class="sub">${wakeStatus}</p>

    <div class="label">Public Low-Ping Asia IP (No VPN / No App needed):</div>
    <div class="ip-box" id="pubIp">${showIp}</div>
    <button class="btn" onclick="copyText('${st.alive ? currentBackendAddress : ''}', this)">Copy Public Server IP</button>

    ${tailscaleAddress && tailscaleAddress !== 'none' ? `
    <div class="label">Direct Tailscale IP (~30ms Ultra-Low Ping):</div>
    <div class="ip-box">${tailscaleAddress}</div>
    <button class="btn btn-sec" onclick="copyText('${tailscaleAddress}', this)">Copy Tailscale IP</button>
    ` : ''}

    <div class="meta">Players online: ${st.alive ? playerCount : 0} &bull; Repo: ${TARGET_REPO}</div>
  </div>
  <script>
    function copyText(val, btn) {
      if (!val || val === 'sleeping') return;
      navigator.clipboard.writeText(val).then(() => {
        const old = btn.textContent;
        btn.textContent = 'Copied!';
        setTimeout(() => btn.textContent = old, 1500);
      });
    }
  </script>
</body>
</html>`);
}).listen(process.env.PORT || 3000, () => {
  console.log(`MC Waker v2 listening on port ${process.env.PORT || 3000} for ${TARGET_REPO}`);
});

setInterval(() => {
  fetch(`${SELF_URL}/health`).catch(() => {});
}, 600000);
