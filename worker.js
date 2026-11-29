import { DurableObject } from "cloudflare:workers";

const MAX_PLAYERS = 5;
const ROOM_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const DEFAULT_PASTEFY_URL = "https://pastefy.app/9C3c3XpX/raw";
const DEFAULT_PASTEFY_ID = "9C3c3XpX";
const WIN_LINES = [
  [0, 1, 2],
  [3, 4, 5],
  [6, 7, 8],
  [0, 3, 6],
  [1, 4, 7],
  [2, 5, 8],
  [0, 4, 8],
  [2, 4, 6]
];

const DEFAULT_USAGE_THRESHOLD_GB = 0.51;
const BYTES_PER_MB = 1024 * 1024;

let memoryPastefyCache = {
  config: null,
  expiresAt: 0
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders
    }
  });
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization"
  };
}

function normalizeRegion(value) {
  const region = String(value || "BR").trim().toUpperCase();
  return region === "EU" ? "EU" : "BR";
}

function makeRoomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (byte) => ROOM_CODE_CHARS[byte % ROOM_CODE_CHARS.length]).join("");
}

function safeRoomName(value) {
  return typeof value === "string" ? value.trim().slice(0, 32) : "";
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function getTodayDateStr(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function getNextMonthResetDateStr(referenceDateStr = null) {
  const base = referenceDateStr
    ? new Date(`${referenceDateStr}T00:00:00Z`)
    : new Date();
  const year = base.getUTCFullYear();
  const month = base.getUTCMonth();
  const nextReset = new Date(Date.UTC(year, month + 1, 1));
  return nextReset.toISOString().slice(0, 10);
}

function hasCycleResetReached(reiniciaEmStr, referenceDateStr = null) {
  if (!reiniciaEmStr) return false;
  const refStr = referenceDateStr || getTodayDateStr();
  return refStr >= String(reiniciaEmStr).slice(0, 10);
}

function isStatusDisabled(rawStatus) {
  const normalized = String(rawStatus || "").trim().toLowerCase();
  return normalized === "unavailable" || normalized === "disable" || normalized === "disabled";
}

function resolvePastefyTargets(env = {}) {
  const rawUrl = String(
    env.PASTEFY_ACCOUNTS_URL || env.METERED_ACCOUNTS_URL || DEFAULT_PASTEFY_URL
  ).trim();
  const pasteId = String(env.PASTEFY_PASTE_ID || "").trim();
  const apiKey = String(env.PASTEFY_API_KEY || "").trim();

  let resolvedUrl = rawUrl;
  let resolvedId = pasteId;

  if (!resolvedId && resolvedUrl) {
    const match = resolvedUrl.match(/pastefy\.app\/([A-Za-z0-9_-]+)/i);
    if (match) resolvedId = match[1];
  }

  if (!resolvedId) {
    resolvedId = DEFAULT_PASTEFY_ID;
  }

  if (!resolvedUrl && resolvedId) {
    resolvedUrl = `https://pastefy.app/${encodeURIComponent(resolvedId)}/raw`;
  }

  return {
    url: resolvedUrl,
    pasteId: resolvedId,
    apiKey
  };
}

function parsePastefyPayload(rawText) {
  let data = typeof rawText === "string" ? JSON.parse(rawText) : rawText;

  if (Array.isArray(data) && data[0]?.contents !== undefined) {
    data = typeof data[0].contents === "string" ? JSON.parse(data[0].contents) : data[0].contents;
  } else if (data && typeof data === "object" && !Array.isArray(data) && typeof data.contents === "string") {
    data = JSON.parse(data.contents);
  }

  const rawList = Array.isArray(data)
    ? data
    : Array.isArray(data?.contas)
      ? data.contas
      : Array.isArray(data?.accounts)
        ? data.accounts
        : [];

  if (!Array.isArray(rawList) || rawList.length === 0) {
    throw new Error("Lista de contas no Pastefy inválida ou vazia.");
  }

  const thresholdGb = Number(
    data?.limiteGb ?? data?.thresholdGb ?? DEFAULT_USAGE_THRESHOLD_GB
  ) || DEFAULT_USAGE_THRESHOLD_GB;

  const cacheSeconds = Math.max(
    10,
    Number(data?.cacheSeconds ?? data?.cacheSegundos ?? 60) || 60
  );

  const isWrappedObject = !Array.isArray(data) && data && typeof data === "object";
  const todayStr = getTodayDateStr();
  const defaultReset = getNextMonthResetDateStr(todayStr);

  const accounts = rawList
    .map((item, idx) => {
      const domain = String(item?.dominio || item?.domain || item?.host || "")
        .replace(/^https?:\/\//i, "")
        .replace(/\/+$/, "")
        .trim();
      const secretKey = String(item?.secretKey || item?.secret_key || "").trim();
      const username = String(item?.username || "").trim();
      const credential = item?.credential !== undefined && item?.credential !== null
        ? String(item.credential).trim()
        : "";
      const accountEmail = String(item?.account || "").trim();
      const disabledInPayload = isStatusDisabled(item?.status);
      let status = disabledInPayload ? "unavailable" : "active";
      const rawStatusLabel = disabledInPayload
        ? String(item?.status || "disable").trim().toLowerCase()
        : "active";
      let reiniciaEm = String(item?.reiniciaEm || item?.reinicia_em || defaultReset).trim();

      if (status === "unavailable" && reiniciaEm && hasCycleResetReached(reiniciaEm, todayStr)) {
        status = "active";
        reiniciaEm = getNextMonthResetDateStr(todayStr);
      }

      const prefix = domain ? domain.split(".")[0] : `Conta_${idx + 1}`;

      return {
        id: idx + 1,
        label: String(item?.label || item?.nome || prefix),
        domain,
        secretKey,
        username,
        credential,
        accountEmail,
        status,
        rawStatusLabel,
        reiniciaEm
      };
    })
    .filter((acc) => acc.username && (acc.credential || acc.secretKey));

  if (accounts.length === 0) {
    throw new Error("Nenhuma conta válida encontrada no Pastefy.");
  }

  return {
    accounts,
    thresholdGb,
    cacheSeconds,
    isWrappedObject,
    wrapperMeta: isWrappedObject ? data : null
  };
}

function serializePastefyPayload(configState) {
  const formattedAccounts = configState.accounts.map((acc) => {
    const out = {
      dominio: acc.domain || "",
      secretKey: acc.secretKey || "",
      username: acc.username || "",
      credential: acc.credential || ""
    };
    if (acc.accountEmail) {
      out.account = acc.accountEmail;
    }
    out.status = acc.status === "unavailable"
      ? (acc.rawStatusLabel === "disable" || acc.rawStatusLabel === "disabled" ? acc.rawStatusLabel : "unavailable")
      : "active";
    if (acc.reiniciaEm) {
      out.reiniciaEm = acc.reiniciaEm;
    }
    return out;
  });

  if (configState.isWrappedObject) {
    return JSON.stringify(
      {
        ...(configState.wrapperMeta || {}),
        limiteGb: configState.thresholdGb,
        contas: formattedAccounts
      },
      null,
      2
    );
  }

  return JSON.stringify(formattedAccounts, null, 2);
}

async function loadPastefyConfig(env, bypassCache = false) {
  const { url: pastefyUrl } = resolvePastefyTargets(env);
  if (!pastefyUrl) {
    throw new Error("URL do Pastefy não configurada.");
  }

  const now = Date.now();
  if (!bypassCache && memoryPastefyCache.config && now < memoryPastefyCache.expiresAt) {
    return memoryPastefyCache.config;
  }

  const cache = caches.default;
  const cacheKey = new Request(`https://cache.internal/pastefy-config?u=${encodeURIComponent(pastefyUrl)}`);

  if (!bypassCache) {
    const cachedResp = await cache.match(cacheKey);
    if (cachedResp) {
      const text = await cachedResp.text();
      const parsed = parsePastefyPayload(text);
      memoryPastefyCache = {
        config: parsed,
        expiresAt: now + parsed.cacheSeconds * 1000
      };
      return parsed;
    }
  }

  const resp = await fetch(pastefyUrl, {
    headers: { "Accept": "application/json, text/plain;q=0.9" },
    cf: { cacheTtl: bypassCache ? 0 : 60, cacheEverything: !bypassCache }
  });

  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} ao buscar dados no Pastefy.`);
  }

  const text = await resp.text();
  const parsed = parsePastefyPayload(text);

  await cache.put(
    cacheKey,
    new Response(text, {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${parsed.cacheSeconds}`
      }
    })
  );

  memoryPastefyCache = {
    config: parsed,
    expiresAt: now + parsed.cacheSeconds * 1000
  };

  return parsed;
}

async function syncPastefyConfig(env, configState) {
  const { pasteId, apiKey } = resolvePastefyTargets(env);
  if (!apiKey || !pasteId) {
    return false;
  }

  const content = serializePastefyPayload(configState);

  const resp = await fetch(`https://pastefy.app/api/v2/paste/${encodeURIComponent(pasteId)}`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`
    },
    body: JSON.stringify({ content })
  });

  if (!resp.ok) {
    return false;
  }

  memoryPastefyCache = {
    config: configState,
    expiresAt: Date.now() + (configState.cacheSeconds || 60) * 1000
  };

  const cache = caches.default;
  const { url: pastefyUrl } = resolvePastefyTargets(env);
  if (pastefyUrl) {
    const cacheKey = new Request(`https://cache.internal/pastefy-config?u=${encodeURIComponent(pastefyUrl)}`);
    await cache.put(
      cacheKey,
      new Response(content, {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": `public, max-age=${configState.cacheSeconds || 60}`
        }
      })
    );
  }

  return true;
}

function buildIceServersForAccount(account) {
  const turnUser = account.username;
  const turnPass = account.credential || account.secretKey;
  const relayHost = "global.relay.metered.ca";

  return [
    {
      urls: [
        `turn:${relayHost}:80`,
        `turn:${relayHost}:80?transport=tcp`,
        `turn:${relayHost}:443`,
        `turns:${relayHost}:443?transport=tcp`
      ],
      username: turnUser,
      credential: turnPass
    }
  ];
}

function getCycleKeyAndDaysRemaining(nowMs = Date.now(), resetDateStr = null) {
  const now = new Date(nowMs);
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const cycleKey = `${year}-${String(month + 1).padStart(2, "0")}`;

  let targetMs = Date.UTC(year, month + 1, 1, 0, 0, 0, 0);
  if (resetDateStr) {
    const parsedReset = Date.parse(`${resetDateStr}T00:00:00Z`);
    if (Number.isFinite(parsedReset) && parsedReset > nowMs) {
      targetMs = parsedReset;
    }
  }

  const daysRemaining = Math.max(1, Math.ceil((targetMs - nowMs) / 86400000));
  return { cycleKey, daysRemaining };
}

async function fetchRealMeteredUsageForAccount(account, thresholdGb) {
  const secretKey = String(account?.secretKey || "").trim();
  if (!secretKey) return null;

  const domain = String(account?.domain || "").trim();
  const appName = domain ? domain.replace(/\.metered\.live$/i, "") : "";
  if (!appName) return null;

  try {
    const resp = await fetch(
      `https://${encodeURIComponent(appName)}.metered.live/api/v2/turn/usage_daily_by_user?secretKey=${encodeURIComponent(secretKey)}`,
      { cf: { cacheTtl: 30, cacheEverything: true } }
    );
    if (!resp.ok) return null;

    const payload = await resp.json();
    const days = Array.isArray(payload?.data) ? payload.data : [];
    let maxSingleGb = 0;
    let totalGb = 0;

    for (const day of days) {
      for (const u of day?.usage || []) {
        const gb = Number(u?.usageInGB) || 0;
        if (gb > maxSingleGb) maxSingleGb = gb;
        totalGb += gb;
      }
    }

    const limitMb = Math.round(thresholdGb * 1024);
    const usedGb = Math.max(maxSingleGb, totalGb);
    const usedMb = Number((usedGb * 1024).toFixed(2));
    const remainingMb = Math.max(0, Number((limitMb - usedMb).toFixed(2)));

    return {
      usedGb,
      usedMb,
      remainingMb,
      limitMb,
      thresholdGb,
      exhausted: maxSingleGb >= thresholdGb || totalGb >= thresholdGb
    };
  } catch {
    return null;
  }
}

function buildTurnPanelHtml() {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover" />
  <title>ONY - Painel de Conta TURN</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@500;600;700&display=swap" rel="stylesheet" />
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; -webkit-tap-highlight-color: transparent; }
    html, body {
      width: 100%; height: 100%; overflow: hidden;
      background: radial-gradient(circle at 50% 25%, #111827 0%, #030508 75%);
      font-family: 'Inter', system-ui, sans-serif;
      color: #f8fafc;
    }
    #turn-panel-btn {
      position: fixed;
      left: 14px;
      bottom: 236px;
      z-index: 122;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 10px;
      border-radius: 8px;
      background: rgba(12, 16, 26, 0.88);
      border: 1px solid rgba(56, 189, 248, 0.38);
      color: #e2e8f0;
      font-family: 'JetBrains Mono', monospace;
      font-size: 10px;
      font-weight: 600;
      cursor: pointer;
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.55);
    }
    #turn-panel-btn .dot {
      width: 7px; height: 7px; border-radius: 50%;
      background: #22c55e;
      box-shadow: 0 0 8px rgba(34, 197, 94, 0.8);
    }
    #turn-panel-btn.warn .dot {
      background: #f59e0b;
      box-shadow: 0 0 8px rgba(245, 158, 11, 0.8);
    }
    #ony-turn-panel {
      position: fixed;
      left: 12px;
      right: 12px;
      bottom: 274px;
      max-width: 420px;
      z-index: 130;
      display: none;
      flex-direction: column;
      gap: 10px;
      padding: 12px;
      border-radius: 14px;
      background: rgba(10, 13, 21, 0.92);
      border: 1px solid rgba(255, 255, 255, 0.14);
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.78);
    }
    #ony-turn-panel.open { display: flex; }
    .turn-panel-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding-bottom: 8px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    }
    .turn-panel-title {
      font-family: 'JetBrains Mono', monospace;
      font-size: 10.5px;
      font-weight: 700;
      letter-spacing: 0.04em;
      color: #38bdf8;
      text-transform: uppercase;
    }
    .turn-panel-actions { display: flex; align-items: center; gap: 6px; }
    .turn-mini-btn {
      padding: 4px 8px;
      border-radius: 6px;
      border: 1px solid rgba(255, 255, 255, 0.14);
      background: rgba(255, 255, 255, 0.06);
      color: #f1f5f9;
      font-family: 'JetBrains Mono', monospace;
      font-size: 9.5px;
      font-weight: 600;
      cursor: pointer;
    }
    .turn-mini-btn:active { transform: scale(0.96); }
    .turn-active-box {
      padding: 10px;
      border-radius: 10px;
      background: rgba(15, 23, 42, 0.85);
      border: 1px solid rgba(56, 189, 248, 0.25);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .turn-row-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .turn-domain {
      font-family: 'JetBrains Mono', monospace;
      font-size: 12px;
      font-weight: 700;
      color: #ffffff;
      word-break: break-all;
    }
    .turn-pill {
      padding: 2px 7px;
      border-radius: 999px;
      font-family: 'JetBrains Mono', monospace;
      font-size: 9px;
      font-weight: 700;
      text-transform: uppercase;
      flex-shrink: 0;
    }
    .turn-pill.active {
      background: rgba(34, 197, 94, 0.16);
      color: #4ade80;
      border: 1px solid rgba(34, 197, 94, 0.35);
    }
    .turn-pill.unavailable {
      background: rgba(245, 158, 11, 0.16);
      color: #fbbf24;
      border: 1px solid rgba(245, 158, 11, 0.35);
    }
    .turn-meta-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; font-size: 10.5px; }
    .turn-meta-cell {
      padding: 6px 8px;
      border-radius: 8px;
      background: rgba(2, 6, 23, 0.65);
      border: 1px solid rgba(255, 255, 255, 0.06);
    }
    .turn-meta-label { color: #94a3b8; font-size: 9px; display: block; margin-bottom: 2px; }
    .turn-meta-val {
      font-family: 'JetBrains Mono', monospace;
      font-size: 10.5px;
      font-weight: 600;
      color: #f8fafc;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      display: block;
    }
    .turn-progress-wrap { display: flex; flex-direction: column; gap: 4px; }
    .turn-progress-labels {
      display: flex;
      justify-content: space-between;
      font-family: 'JetBrains Mono', monospace;
      font-size: 9.5px;
      color: #cbd5e1;
    }
    .turn-progress-bar {
      width: 100%;
      height: 6px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.08);
      overflow: hidden;
    }
    .turn-progress-fill {
      height: 100%;
      width: 0%;
      background: linear-gradient(90deg, #38bdf8, #22c55e);
      transition: width 0.25s ease;
    }
    .turn-progress-fill.warn { background: linear-gradient(90deg, #f59e0b, #ef4444); }
    .turn-accounts-list { display: flex; flex-direction: column; gap: 5px; max-height: 120px; overflow-y: auto; }
    .turn-acc-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 8px;
      border-radius: 8px;
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid rgba(255, 255, 255, 0.07);
      font-size: 10px;
    }
    .turn-acc-item.is-current {
      border-color: rgba(56, 189, 248, 0.55);
      background: rgba(56, 189, 248, 0.08);
    }
    .turn-acc-left { display: flex; flex-direction: column; min-width: 0; }
    .turn-acc-name {
      font-family: 'JetBrains Mono', monospace;
      font-weight: 600;
      color: #e2e8f0;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .turn-acc-sub { color: #94a3b8; font-size: 9px; }
    .turn-acc-right { font-family: 'JetBrains Mono', monospace; font-size: 9.5px; text-align: right; flex-shrink: 0; }
    .turn-foot { font-size: 9.5px; color: #94a3b8; display: flex; justify-content: space-between; gap: 8px; }
  </style>
</head>
<body>
  <button id="turn-panel-btn" type="button" aria-label="Abrir painel de conta TURN">
    <span class="dot"></span>
    <span id="turn-btn-label">TURN: --</span>
  </button>

  <div id="ony-turn-panel" role="region" aria-label="Status da Conta TURN">
    <div class="turn-panel-top">
      <span class="turn-panel-title">Conta TURN • Worker & Pastefy</span>
      <div class="turn-panel-actions">
        <button id="turn-refresh-btn" class="turn-mini-btn" type="button">Atualizar</button>
        <button id="turn-close-btn" class="turn-mini-btn" type="button">X</button>
      </div>
    </div>

    <div class="turn-active-box">
      <div class="turn-row-head">
        <span id="tp-domain" class="turn-domain">Carregando...</span>
        <span id="tp-status-pill" class="turn-pill active">active</span>
      </div>

      <div class="turn-meta-grid">
        <div class="turn-meta-cell">
          <span class="turn-meta-label">Usuário TURN</span>
          <span id="tp-username" class="turn-meta-val">--</span>
        </div>
        <div class="turn-meta-cell">
          <span class="turn-meta-label">Reinicia em</span>
          <span id="tp-reset" class="turn-meta-val">--</span>
        </div>
        <div class="turn-meta-cell">
          <span class="turn-meta-label">Contagem p/ reinício</span>
          <span id="tp-days-left" class="turn-meta-val">--</span>
        </div>
        <div class="turn-meta-cell">
          <span class="turn-meta-label">Fonte das contas</span>
          <span id="tp-source" class="turn-meta-val">Worker / Pastefy</span>
        </div>
      </div>

      <div class="turn-progress-wrap">
        <div class="turn-progress-labels">
          <span id="tp-usage-gb">Uso: 0.00 / 0.51 GB</span>
          <span id="tp-usage-mb">0.0 MB</span>
        </div>
        <div class="turn-progress-bar">
          <div id="tp-progress-fill" class="turn-progress-fill"></div>
        </div>
      </div>
    </div>

    <div id="tp-accounts-list" class="turn-accounts-list"></div>

    <div class="turn-foot">
      <span id="tp-reason">Aguardando leitura...</span>
      <span id="tp-updated">--:--:--</span>
    </div>
  </div>

  <script>
    (() => {
      'use strict';
      const workerBase = (window.OnyGameState && window.OnyGameState.workerHttpBase) || window.location.origin;
      const panel = document.getElementById('ony-turn-panel');
      const toggleBtn = document.getElementById('turn-panel-btn');
      const btnLabel = document.getElementById('turn-btn-label');
      const refreshBtn = document.getElementById('turn-refresh-btn');
      const closeBtn = document.getElementById('turn-close-btn');

      function formatDateBR(isoDate) {
        if (!isoDate) return '--/--/----';
        const parts = String(isoDate).slice(0, 10).split('-');
        if (parts.length !== 3) return String(isoDate);
        return parts[2] + '/' + parts[1] + '/' + parts[0];
      }

      function formatDaysRemaining(days) {
        const n = Number(days);
        if (!Number.isFinite(n) || n <= 0) return 'Hoje / Reiniciando';
        return n === 1 ? '1 dia' : n + ' dias';
      }

      function renderPanel(data) {
        const limitMb = Number(data.limitMb) || 522;
        const usedMb = Number(data.usedMb) || 0;
        const usedGb = usedMb / 1024;
        const limitGb = limitMb / 1024;
        const pct = Math.min(100, Math.max(0, (usedMb / limitMb) * 100));
        const isWarn = Boolean(data.exhausted) || data.status === 'unavailable' || pct >= 85;
        const domain = data.domain || data.accountLabel || 'TURN';
        const shortHost = domain.split('.')[0] || 'TURN';

        toggleBtn.classList.toggle('warn', isWarn);
        btnLabel.textContent = 'TURN: ' + shortHost + ' (' + usedGb.toFixed(2) + '/' + limitGb.toFixed(2) + 'G)';

        document.getElementById('tp-domain').textContent = domain;
        const pill = document.getElementById('tp-status-pill');
        pill.textContent = data.status || (data.exhausted ? 'unavailable' : 'active');
        pill.className = 'turn-pill ' + (data.status === 'unavailable' || data.exhausted ? 'unavailable' : 'active');

        document.getElementById('tp-username').textContent = data.username || '--';
        document.getElementById('tp-reset').textContent = formatDateBR(data.reiniciaEm);
        document.getElementById('tp-days-left').textContent = formatDaysRemaining(data.daysRemaining);
        document.getElementById('tp-source').textContent = data.pastefyUrl ? 'Pastefy via Worker' : 'Worker';

        document.getElementById('tp-usage-gb').textContent = 'Uso: ' + usedGb.toFixed(2) + ' / ' + limitGb.toFixed(2) + ' GB';
        document.getElementById('tp-usage-mb').textContent = usedMb.toFixed(1) + ' MB';

        const fill = document.getElementById('tp-progress-fill');
        fill.style.width = pct.toFixed(1) + '%';
        fill.className = 'turn-progress-fill' + (isWarn ? ' warn' : '');

        const accounts = Array.isArray(data.accounts) ? data.accounts : [];
        const listEl = document.getElementById('tp-accounts-list');
        listEl.innerHTML = accounts.map((acc) => {
          const isCurrent = acc.username && acc.username === data.username;
          const accMb = Number(acc.usedMb) || 0;
          const accLim = Number(acc.limitMb) || limitMb;
          return '<div class="turn-acc-item' + (isCurrent ? ' is-current' : '') + '">' +
            '<div class="turn-acc-left">' +
              '<span class="turn-acc-name">' + (isCurrent ? '▶ ' : '') + (acc.domain || acc.label) + '</span>' +
              '<span class="turn-acc-sub">Reinicia: ' + formatDateBR(acc.reiniciaEm) + ' • ' + (acc.status || 'active') + '</span>' +
            '</div>' +
            '<div class="turn-acc-right">' +
              '<div>' + accMb.toFixed(1) + '/' + accLim + ' MB</div>' +
            '</div>' +
          '</div>';
        }).join('');

        document.getElementById('tp-reason').textContent = data.exhausted ? 'Limite atingido; failover ativo.' : 'Conta ativa pronta para voz.';
        document.getElementById('tp-updated').textContent = new Date().toLocaleTimeString('pt-BR');
        window.OnyTurnInfo = data;
      }

      async function refreshTurnPanel(force = false) {
        try {
          const qs = force ? '?force=1' : '';
          const resp = await fetch(workerBase + '/ice-config' + qs, { cache: 'no-store' });
          if (!resp.ok) throw new Error('HTTP ' + resp.status);
          const data = await resp.json();
          renderPanel(data);
        } catch (err) {
          document.getElementById('tp-reason').textContent = 'Erro: ' + (err.message || err);
          document.getElementById('tp-updated').textContent = new Date().toLocaleTimeString('pt-BR');
        }
      }

      toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        panel.classList.toggle('open');
        if (panel.classList.contains('open')) refreshTurnPanel(false);
      });

      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        panel.classList.remove('open');
      });

      refreshBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        refreshTurnPanel(true);
      });

      panel.classList.add('open');
      refreshTurnPanel(false);
      setInterval(() => refreshTurnPanel(false), 60000);
    })();
  </script>
</body>
</html>`;
}

export class LobbyManager extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ready = ctx.blockConcurrencyWhile(async () => {
      const [rooms, turnQuota] = await Promise.all([
        ctx.storage.get("rooms"),
        ctx.storage.get("turnQuota")
      ]);
      this.rooms = rooms && typeof rooms === "object" ? rooms : {};
      this.turnQuota = turnQuota && typeof turnQuota === "object"
        ? turnQuota
        : { cycleKey: "", activeIndex: 0, accounts: {} };
    });
  }

  ensureTurnCycle(configState) {
    const accounts = configState.accounts;
    const todayStr = getTodayDateStr();
    const { cycleKey } = getCycleKeyAndDaysRemaining();
    const limitMb = Math.max(10, Math.round((configState.thresholdGb || DEFAULT_USAGE_THRESHOLD_GB) * 1024));
    let listChanged = false;

    if (this.turnQuota.cycleKey !== cycleKey) {
      this.turnQuota = {
        cycleKey,
        activeIndex: 0,
        accounts: {}
      };
    }

    for (let i = 0; i < accounts.length; i++) {
      const acc = accounts[i];
      if (acc.status === "unavailable" && acc.reiniciaEm && hasCycleResetReached(acc.reiniciaEm, todayStr)) {
        acc.status = "active";
        acc.rawStatusLabel = "active";
        acc.reiniciaEm = getNextMonthResetDateStr(todayStr);
        listChanged = true;
      }

      const key = acc.username || acc.domain || `acc_${i}`;
      if (!this.turnQuota.accounts[key]) {
        this.turnQuota.accounts[key] = {
          label: acc.label || `Conta_${i + 1}`,
          bytesUsed: 0,
          exhausted: acc.status === "unavailable",
          failures: 0,
          updatedAt: Date.now()
        };
      } else {
        this.turnQuota.accounts[key].label = acc.label || `Conta_${i + 1}`;
        if (acc.status === "unavailable") {
          this.turnQuota.accounts[key].exhausted = true;
        } else if (acc.status === "active" && !hasCycleResetReached(acc.reiniciaEm, todayStr)) {
          this.turnQuota.accounts[key].exhausted = false;
        }
      }
    }

    let safeIdx = Math.max(0, Number(this.turnQuota.activeIndex) || 0) % accounts.length;
    const isUnavailable = (idx) => {
      const a = accounts[idx];
      const k = a.username || a.domain || `acc_${idx}`;
      return a.status === "unavailable" || Boolean(this.turnQuota.accounts[k]?.exhausted);
    };

    if (isUnavailable(safeIdx)) {
      const nextAvailable = accounts.findIndex((_, idx) => !isUnavailable(idx));
      if (nextAvailable !== -1) {
        safeIdx = nextAvailable;
        this.turnQuota.activeIndex = safeIdx;
      }
    }

    const activeAccount = accounts[safeIdx];
    const { daysRemaining } = getCycleKeyAndDaysRemaining(Date.now(), activeAccount?.reiniciaEm);

    return { safeIdx, limitMb, daysRemaining, listChanged };
  }

  buildAccountsSummary(accounts, limitMb, overrideMap = {}) {
    return accounts.map((acc, idx) => {
      const key = acc.username || acc.domain || `acc_${idx}`;
      const rec = this.turnQuota.accounts[key] || { bytesUsed: 0, exhausted: false };
      const overrideMb = overrideMap[key];
      const usedMb = typeof overrideMb === "number"
        ? overrideMb
        : Number(((rec.bytesUsed || 0) / BYTES_PER_MB).toFixed(2));
      const remainingMb = Math.max(0, Number((limitMb - usedMb).toFixed(2)));
      const { daysRemaining } = getCycleKeyAndDaysRemaining(Date.now(), acc.reiniciaEm);
      const exhausted = acc.status === "unavailable" || Boolean(rec.exhausted) || usedMb >= limitMb;

      return {
        index: idx,
        label: acc.label || `Conta_${idx + 1}`,
        domain: acc.domain || "",
        username: acc.username,
        status: exhausted ? "unavailable" : acc.status,
        reiniciaEm: acc.reiniciaEm,
        usedMb,
        remainingMb,
        limitMb,
        daysRemaining,
        exhausted
      };
    });
  }

  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);

    if (url.pathname === "/internal/ice-config" && request.method === "GET") {
      const forceRefresh = url.searchParams.get("force") === "1";
      const { url: pastefyUrl } = resolvePastefyTargets(this.env);
      const configState = await loadPastefyConfig(this.env, forceRefresh);
      const accounts = configState.accounts;
      let { safeIdx, limitMb, listChanged } = this.ensureTurnCycle(configState);
      const rawIdx = url.searchParams.get("account");

      let chosenIdx = safeIdx;
      if (rawIdx !== null && rawIdx !== "") {
        chosenIdx = Math.max(0, Number(rawIdx) || 0) % accounts.length;
      }

      const selected = accounts[chosenIdx];
      const key = selected.username || selected.domain || `acc_${chosenIdx}`;
      const rec = this.turnQuota.accounts[key] || { bytesUsed: 0, exhausted: false };

      const realUsage = await fetchRealMeteredUsageForAccount(selected, configState.thresholdGb);
      const overrideMb = {};
      if (realUsage) {
        overrideMb[key] = realUsage.usedMb;
        if (realUsage.exhausted && selected.status !== "unavailable") {
          selected.status = "unavailable";
          selected.reiniciaEm = selected.reiniciaEm || getNextMonthResetDateStr();
          rec.exhausted = true;
          this.turnQuota.accounts[key] = rec;
          listChanged = true;

          const nextIdx = accounts.findIndex(
            (a, idx) => idx !== chosenIdx && a.status === "active" && !this.turnQuota.accounts[a.username || a.domain || `acc_${idx}`]?.exhausted
          );
          if (nextIdx !== -1) {
            chosenIdx = nextIdx;
            this.turnQuota.activeIndex = nextIdx;
          }
        }
      }

      if (listChanged) {
        await syncPastefyConfig(this.env, configState);
      }

      await this.ctx.storage.put("turnQuota", this.turnQuota);

      const finalAcc = accounts[chosenIdx];
      const finalKey = finalAcc.username || finalAcc.domain || `acc_${chosenIdx}`;
      const finalRec = this.turnQuota.accounts[finalKey] || { bytesUsed: 0, exhausted: false };
      const usedMb = overrideMb[finalKey] !== undefined
        ? overrideMb[finalKey]
        : Number(((finalRec.bytesUsed || 0) / BYTES_PER_MB).toFixed(2));
      const remainingMb = Math.max(0, Number((limitMb - usedMb).toFixed(2)));
      const { daysRemaining } = getCycleKeyAndDaysRemaining(Date.now(), finalAcc.reiniciaEm);

      return json({
        ok: true,
        pastefyUrl,
        accountIndex: chosenIdx,
        totalAccounts: accounts.length,
        accountLabel: finalAcc.label || `Conta_${chosenIdx + 1}`,
        domain: finalAcc.domain || "",
        username: finalAcc.username,
        status: finalAcc.status,
        reiniciaEm: finalAcc.reiniciaEm,
        usedMb,
        remainingMb,
        limitMb,
        daysRemaining,
        exhausted: finalAcc.status === "unavailable" || Boolean(finalRec.exhausted),
        accounts: this.buildAccountsSummary(accounts, limitMb, overrideMb),
        iceServers: buildIceServersForAccount(finalAcc)
      });
    }

    if (url.pathname === "/internal/ice-config/report-failure" && request.method === "POST") {
      const body = await readJson(request);
      const { url: pastefyUrl } = resolvePastefyTargets(this.env);
      const configState = await loadPastefyConfig(this.env, true);
      const accounts = configState.accounts;
      let { safeIdx, limitMb, listChanged } = this.ensureTurnCycle(configState);

      const reportedUser = String(body?.username || accounts[safeIdx].username || "").trim();
      const reason = String(body?.reason || "ice_failed").slice(0, 80);
      const force = Boolean(body?.force);

      let failedIdx = accounts.findIndex((a) => a.username === reportedUser);
      if (failedIdx === -1) failedIdx = safeIdx;

      const failedAcc = accounts[failedIdx];
      const failedKey = failedAcc.username || failedAcc.domain || `acc_${failedIdx}`;
      const failedRec = this.turnQuota.accounts[failedKey] || {
        label: failedAcc.label || `Conta_${failedIdx + 1}`,
        bytesUsed: 0,
        exhausted: false,
        failures: 0
      };

      failedRec.failures = (Number(failedRec.failures) || 0) + 1;
      failedRec.lastReason = reason;
      failedRec.updatedAt = Date.now();

      const shouldMarkUnavailable = force || failedRec.failures >= 2 || /quota|limit|401|407|exhaust/i.test(reason);
      if (shouldMarkUnavailable) {
        failedRec.exhausted = true;
        failedAcc.status = "unavailable";
        failedAcc.reiniciaEm = failedAcc.reiniciaEm || getNextMonthResetDateStr();
        listChanged = true;
      }
      this.turnQuota.accounts[failedKey] = failedRec;

      let nextIdx = -1;
      for (let offset = 1; offset <= accounts.length; offset++) {
        const candidateIdx = (failedIdx + offset) % accounts.length;
        const candAcc = accounts[candidateIdx];
        const candKey = candAcc.username || candAcc.domain || `acc_${candidateIdx}`;
        if (candAcc.status === "active" && !this.turnQuota.accounts[candKey]?.exhausted) {
          nextIdx = candidateIdx;
          break;
        }
      }

      if (nextIdx === -1) {
        const nextReset = getNextMonthResetDateStr();
        for (let i = 0; i < accounts.length; i++) {
          const a = accounts[i];
          const k = a.username || a.domain || `acc_${i}`;
          a.status = "active";
          a.rawStatusLabel = "active";
          a.reiniciaEm = nextReset;
          if (this.turnQuota.accounts[k]) {
            this.turnQuota.accounts[k].exhausted = false;
            this.turnQuota.accounts[k].failures = 0;
          }
        }
        nextIdx = (failedIdx + 1) % accounts.length;
        listChanged = true;
      }

      this.turnQuota.activeIndex = nextIdx;

      if (listChanged) {
        await syncPastefyConfig(this.env, configState);
      }

      await this.ctx.storage.put("turnQuota", this.turnQuota);

      const nextAcc = accounts[nextIdx];
      const nextKey = nextAcc.username || nextAcc.domain || `acc_${nextIdx}`;
      const nextRec = this.turnQuota.accounts[nextKey] || { bytesUsed: 0, exhausted: false };
      const usedMb = Number(((nextRec.bytesUsed || 0) / BYTES_PER_MB).toFixed(2));
      const remainingMb = Math.max(0, Number((limitMb - usedMb).toFixed(2)));
      const { daysRemaining } = getCycleKeyAndDaysRemaining(Date.now(), nextAcc.reiniciaEm);

      return json({
        ok: true,
        pastefyUrl,
        markedExhausted: shouldMarkUnavailable,
        accountIndex: nextIdx,
        totalAccounts: accounts.length,
        nextUsername: nextAcc.username,
        nextAccountLabel: nextAcc.label || `Conta_${nextIdx + 1}`,
        accountLabel: nextAcc.label || `Conta_${nextIdx + 1}`,
        domain: nextAcc.domain || "",
        status: nextAcc.status,
        reiniciaEm: nextAcc.reiniciaEm,
        usedMb,
        remainingMb,
        limitMb,
        daysRemaining,
        exhausted: nextAcc.status === "unavailable" || Boolean(nextRec.exhausted),
        accounts: this.buildAccountsSummary(accounts, limitMb),
        iceServers: buildIceServersForAccount(nextAcc)
      });
    }

    if (url.pathname === "/internal/ice-config/usage" && request.method === "POST") {
      const body = await readJson(request);
      const { url: pastefyUrl } = resolvePastefyTargets(this.env);
      const configState = await loadPastefyConfig(this.env, false);
      const accounts = configState.accounts;
      let { safeIdx, limitMb, listChanged } = this.ensureTurnCycle(configState);

      const targetUser = String(body?.username || accounts[safeIdx].username || "").trim();
      const deltaBytes = Math.max(0, Number(body?.bytes) || 0);

      let targetIdx = accounts.findIndex((a) => a.username === targetUser);
      if (targetIdx === -1) targetIdx = safeIdx;

      const targetAcc = accounts[targetIdx];
      const targetKey = targetAcc.username || targetAcc.domain || `acc_${targetIdx}`;
      const rec = this.turnQuota.accounts[targetKey] || {
        label: targetAcc.label || `Conta_${targetIdx + 1}`,
        bytesUsed: 0,
        exhausted: false,
        failures: 0
      };

      rec.bytesUsed = (Number(rec.bytesUsed) || 0) + deltaBytes;
      rec.updatedAt = Date.now();

      const limitBytes = limitMb * BYTES_PER_MB;
      if (rec.bytesUsed >= limitBytes) {
        rec.exhausted = true;
        targetAcc.status = "unavailable";
        targetAcc.reiniciaEm = targetAcc.reiniciaEm || getNextMonthResetDateStr();
        listChanged = true;

        const nextAvailable = accounts.findIndex(
          (a, idx) => idx !== targetIdx && a.status === "active" && !this.turnQuota.accounts[a.username || a.domain || `acc_${idx}`]?.exhausted
        );
        if (nextAvailable !== -1) {
          this.turnQuota.activeIndex = nextAvailable;
        }
      }

      this.turnQuota.accounts[targetKey] = rec;

      if (listChanged) {
        await syncPastefyConfig(this.env, configState);
      }

      await this.ctx.storage.put("turnQuota", this.turnQuota);

      const usedMb = Number((rec.bytesUsed / BYTES_PER_MB).toFixed(2));
      const remainingMb = Math.max(0, Number((limitMb - usedMb).toFixed(2)));
      const { daysRemaining } = getCycleKeyAndDaysRemaining(Date.now(), targetAcc.reiniciaEm);

      return json({
        ok: true,
        pastefyUrl,
        username: targetAcc.username,
        accountLabel: rec.label,
        status: targetAcc.status,
        reiniciaEm: targetAcc.reiniciaEm,
        usedMb,
        remainingMb,
        limitMb,
        daysRemaining,
        exhausted: targetAcc.status === "unavailable" || Boolean(rec.exhausted),
        accounts: this.buildAccountsSummary(accounts, limitMb)
      });
    }

    if (url.pathname === "/internal/room" && request.method === "GET") {
      const code = safeRoomName(url.searchParams.get("code")).toUpperCase();
      const room = this.rooms[code];
      return room
        ? json({ ok: true, room })
        : json({ ok: false, error: "Sala não encontrada." }, 404);
    }

    if (url.pathname === "/internal/update" && request.method === "POST") {
      const body = await readJson(request);
      if (!body || typeof body.code !== "string") {
        return json({ error: "Dados inválidos." }, 400);
      }
      const code = body.code.toUpperCase();
      const room = this.rooms[code];
      if (!room) {
        return json({ error: "Sala não encontrada." }, 404);
      }
      const players = Number(body.players);
      room.players = Number.isFinite(players)
        ? Math.max(0, Math.min(MAX_PLAYERS, Math.floor(players)))
        : room.players;
      room.updatedAt = Date.now();

      if (room.players === 0) {
        delete this.rooms[code];
      } else {
        room.status = room.players >= MAX_PLAYERS ? "full" : "waiting";
        this.rooms[code] = room;
      }

      await this.ctx.storage.put("rooms", this.rooms);
      return json({ ok: true });
    }

    if (url.pathname === "/rooms/create" && request.method === "POST") {
      const body = await readJson(request);
      const region = normalizeRegion(body?.region);
      const name = safeRoomName(body?.name) || "Partida ONY";
      const code = await this.createRoom({ region, name });
      return json({
        ok: true,
        code,
        room: this.rooms[code],
        maxPlayers: MAX_PLAYERS
      }, 201);
    }

    if (url.pathname === "/rooms/list" && request.method === "GET") {
      const requestedRegion = url.searchParams.get("region");
      const region = requestedRegion ? normalizeRegion(requestedRegion) : null;
      const rooms = Object.values(this.rooms)
        .filter((room) => room.players < MAX_PLAYERS && (!region || room.region === region))
        .sort((a, b) => b.updatedAt - a.updatedAt);
      return json({ ok: true, rooms, maxPlayers: MAX_PLAYERS });
    }

    if (url.pathname === "/rooms/join" && request.method === "POST") {
      const body = await readJson(request);
      const code = safeRoomName(body?.code).toUpperCase();
      const room = this.rooms[code];
      if (!room) {
        return json({ ok: false, error: "Código de sala inválido." }, 404);
      }
      if (room.players >= MAX_PLAYERS) {
        return json({ ok: false, error: "Esta sala está cheia." }, 409);
      }
      return json({
        ok: true,
        code,
        region: room.region,
        roomName: room.name,
        players: room.players,
        maxPlayers: MAX_PLAYERS
      });
    }

    if (url.pathname === "/matchmaking/find" && request.method === "POST") {
      const body = await readJson(request);
      const region = normalizeRegion(body?.region);
      const available = Object.values(this.rooms)
        .filter((room) => room.region === region && room.players < MAX_PLAYERS)
        .sort((a, b) => a.players - b.players || b.updatedAt - a.updatedAt)[0];

      if (available) {
        return json({
          ok: true,
          code: available.code,
          region: available.region,
          players: available.players,
          maxPlayers: MAX_PLAYERS,
          created: false
        });
      }

      const code = await this.createRoom({ region, name: "Partida rápida" });
      return json({
        ok: true,
        code,
        region,
        players: 0,
        maxPlayers: MAX_PLAYERS,
        created: true
      }, 201);
    }

    return json({ error: "Rota do LobbyManager não encontrada." }, 404);
  }

  async createRoom({ region, name }) {
    let code;
    do {
      code = makeRoomCode();
    } while (this.rooms[code]);

    this.rooms[code] = {
      code,
      name,
      region,
      players: 0,
      maxPlayers: MAX_PLAYERS,
      status: "waiting",
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    await this.ctx.storage.put("rooms", this.rooms);
    return code;
  }
}

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.moveSequence = 0;
    this.playerStates = new Map();
    this.tttPlayers = new Map();
    this.board = Array(9).fill(null);
    this.turn = "X";
    this.winner = null;
    this.draw = false;

    this.ready = ctx.blockConcurrencyWhile(async () => {
      const saved = await ctx.storage.get("gameState");
      if (saved) {
        this.board = Array.isArray(saved.board) && saved.board.length === 9 ? saved.board : this.board;
        this.turn = saved.turn || "X";
        this.winner = saved.winner || null;
        this.draw = Boolean(saved.draw);
        this.moveSequence = Number(saved.moveSequence) || 0;
        this.tttPlayers = new Map(Array.isArray(saved.tttPlayers) ? saved.tttPlayers : []);
      }

      for (const socket of this.ctx.getWebSockets()) {
        const attachment = socket.deserializeAttachment();
        if (attachment?.playerId) {
          this.playerStates.set(attachment.playerId, attachment.state || this.defaultPlayerState());
        }
      }
    });
  }

  defaultPlayerState() {
    return { x: 0, y: 0, z: 0, rotation: 0, micActive: false };
  }

  async fetch(request) {
    await this.ready;
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({
        ok: true,
        service: "ONY GameRoom",
        players: this.ctx.getWebSockets().length,
        maxPlayers: MAX_PLAYERS
      });
    }

    const activeSockets = this.ctx.getWebSockets();
    if (activeSockets.length >= MAX_PLAYERS) {
      return new Response("Sala cheia. Limite de 5 jogadores.", { status: 409 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const playerId = crypto.randomUUID();
    const state = this.defaultPlayerState();

    this.ctx.acceptWebSocket(server, [playerId]);
    server.serializeAttachment({ playerId, state });
    this.playerStates.set(playerId, state);

    this.send(server, {
      type: "welcome",
      id: playerId,
      serverTime: Date.now(),
      maxPlayers: MAX_PLAYERS,
      players: activeSockets.length + 1
    });

    for (const socket of activeSockets) {
      const attachment = socket.deserializeAttachment();
      if (!attachment?.playerId) continue;
      const existingState = attachment.state || this.defaultPlayerState();
      this.send(server, {
        type: "existingPlayer",
        id: attachment.playerId,
        ...existingState
      });
    }

    this.broadcast({
      type: "playerJoined",
      id: playerId,
      ...state,
      players: activeSockets.length + 1,
      maxPlayers: MAX_PLAYERS
    }, server);

    await this.updateLobbyCount(activeSockets.length + 1);
    return new Response(null, { status: 101, webSocket: client });
  }

  async getRoomSnapshot() {
    return {
      players: Array.from(this.tttPlayers.values()),
      board: this.board,
      turn: this.turn,
      winner: this.winner,
      draw: this.draw
    };
  }

  evaluateBoard() {
    for (const [a, b, c] of WIN_LINES) {
      if (this.board[a] && this.board[a] === this.board[b] && this.board[a] === this.board[c]) {
        this.winner = this.board[a];
        return;
      }
    }
    if (this.board.every((cell) => cell !== null)) {
      this.draw = true;
    }
  }

  async persistGameState() {
    await this.ctx.storage.put("gameState", {
      board: this.board,
      turn: this.turn,
      winner: this.winner,
      draw: this.draw,
      moveSequence: this.moveSequence,
      tttPlayers: Array.from(this.tttPlayers.entries())
    });
  }

  resetMatchIfNeeded() {
    this.board = Array(9).fill(null);
    this.turn = "X";
    this.winner = null;
    this.draw = false;
  }

  forwardSignalToTarget(senderSocket, senderId, data) {
    const payload = { ...data, from: senderId };
    if (typeof data.to === "string" && data.to.length > 0) {
      const targets = this.ctx.getWebSockets(data.to);
      for (const targetSocket of targets) {
        if (targetSocket !== senderSocket) {
          this.send(targetSocket, payload);
        }
      }
    } else {
      this.broadcast(payload, senderSocket);
    }
  }

  async webSocketMessage(socket, message) {
    await this.ready;
    let data;
    try {
      data = JSON.parse(message);
    } catch {
      return;
    }

    if (!data || typeof data.type !== "string") return;
    const attachment = socket.deserializeAttachment();
    const playerId = attachment?.playerId;
    if (!playerId) return;

    if (data.type === "ping") {
      this.send(socket, { type: "pong", t: data.t, serverTime: Date.now() });
      return;
    }

    if (data.type === "micState") {
      const active = Boolean(data.active);
      const state = this.playerStates.get(playerId) || this.defaultPlayerState();
      state.micActive = active;
      this.playerStates.set(playerId, state);
      socket.serializeAttachment({ playerId, state });
      this.broadcast({ type: "micState", from: playerId, id: playerId, active }, socket);
      return;
    }

    if (
      data.type === "webrtcSignal" ||
      data.type === "rtc-offer" ||
      data.type === "rtc-answer" ||
      data.type === "rtc-ice"
    ) {
      this.forwardSignalToTarget(socket, playerId, data);
      return;
    }

    if (data.type === "quickMessage") {
      const rawText = typeof data.message === "string"
        ? data.message
        : typeof data.text === "string"
          ? data.text
          : "";
      const cleanMessage = rawText.trim().slice(0, 120);
      if (!cleanMessage) return;
      this.broadcast({
        type: "quickMessage",
        id: playerId,
        from: playerId,
        senderId: playerId,
        message: cleanMessage
      }, socket);
      return;
    }

    if (data.type === "move") {
      const x = Number(data.x);
      const y = Number(data.y);
      const z = Number(data.z);
      const rotation = Number(data.rotation);
      if (![x, y, z, rotation].every(Number.isFinite)) return;
      if ([x, y, z, rotation].some((value) => Math.abs(value) > 1e5)) return;

      const previous = this.playerStates.get(playerId) || this.defaultPlayerState();
      const state = { x, y, z, rotation, micActive: previous.micActive };
      this.playerStates.set(playerId, state);
      socket.serializeAttachment({ playerId, state });

      const clientTime = Number(data.t);
      const timestamp = Number.isFinite(clientTime) && Math.abs(Date.now() - clientTime) < 6e4
        ? clientTime
        : Date.now();
      const sequence = ++this.moveSequence;

      this.broadcast({
        type: "playerMove",
        id: playerId,
        x,
        y,
        z,
        rotation,
        t: timestamp,
        seq: sequence,
        serverTime: Date.now()
      }, socket);
      return;
    }

    if (data.type === "join-room") {
      const cleanName = typeof data.name === "string" ? data.name.trim().slice(0, 20) : "";
      if (!cleanName) {
        this.send(socket, { type: "join-error", error: "Nome inválido." });
        return;
      }
      if (this.tttPlayers.size >= 2 && !this.tttPlayers.has(playerId)) {
        this.send(socket, { type: "join-error", error: "A sala já está cheia." });
        return;
      }
      const usedMarks = new Set(Array.from(this.tttPlayers.values()).map((player) => player.mark));
      const mark = usedMarks.has("X") ? "O" : "X";
      const existingPlayerIds = Array.from(this.tttPlayers.keys()).filter((id) => id !== playerId);
      this.tttPlayers.set(playerId, { id: playerId, name: cleanName, mark });

      await this.persistGameState();
      this.send(socket, { type: "joined-room", id: playerId, mark, existingPlayerIds });
      this.broadcast({ type: "room-state", state: await this.getRoomSnapshot() });
      return;
    }

    if (data.type === "make-move") {
      const index = Number(data.index);
      const player = this.tttPlayers.get(playerId);
      if (!player || this.winner || this.draw || this.tttPlayers.size < 2) return;
      if (player.mark !== this.turn) return;
      if (!Number.isInteger(index) || index < 0 || index > 8 || this.board[index] !== null) return;

      this.board[index] = player.mark;
      this.evaluateBoard();
      if (!this.winner && !this.draw) {
        this.turn = this.turn === "X" ? "O" : "X";
      }

      await this.persistGameState();
      this.broadcast({ type: "room-state", state: await this.getRoomSnapshot() });
      return;
    }

    if (data.type === "reset-game") {
      if (!this.tttPlayers.has(playerId)) return;
      this.resetMatchIfNeeded();
      await this.persistGameState();
      this.broadcast({ type: "room-state", state: await this.getRoomSnapshot() });
      return;
    }

    if (data.type === "leave-room") {
      await this.removePlayer(socket);
    }
  }

  async webSocketClose(socket) {
    await this.ready;
    await this.removePlayer(socket);
  }

  async webSocketError(socket) {
    await this.ready;
    await this.removePlayer(socket);
  }

  async removePlayer(socket) {
    const attachment = socket.deserializeAttachment();
    const playerId = attachment?.playerId;
    if (!playerId) return;

    this.playerStates.delete(playerId);
    this.tttPlayers.delete(playerId);
    this.resetMatchIfNeeded();
    await this.persistGameState();

    const remaining = Math.max(0, this.ctx.getWebSockets().length - 1);
    this.broadcast({ type: "playerLeft", id: playerId, players: remaining }, socket);
    this.broadcast({ type: "room-state", state: await this.getRoomSnapshot() }, socket);
    await this.updateLobbyCount(remaining);
  }

  async updateLobbyCount(players) {
    try {
      const lobbyId = this.env.LOBBY_MANAGER.idFromName("global-lobby");
      const lobby = this.env.LOBBY_MANAGER.get(lobbyId);
      await lobby.fetch("https://lobby.internal/internal/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: this.ctx.id.name, players })
      });
    } catch {}
  }

  send(socket, data) {
    try {
      if (socket.readyState === 1) {
        socket.send(JSON.stringify(data));
      }
    } catch {}
  }

  broadcast(data, exceptSocket = null) {
    const message = JSON.stringify(data);
    for (const socket of this.ctx.getWebSockets()) {
      if (socket === exceptSocket) continue;
      try {
        if (socket.readyState === 1) {
          socket.send(message);
        }
      } catch {}
    }
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cors = corsHeaders();

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    if ((url.pathname === "/turn-panel" || url.pathname === "/turn-panel.html") && request.method === "GET") {
      return new Response(buildTurnPanelHtml(), {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          ...cors
        }
      });
    }

    const lobbyId = env.LOBBY_MANAGER.idFromName("global-lobby");
    const lobby = env.LOBBY_MANAGER.get(lobbyId);

    if (url.pathname === "/ice-config" && request.method === "GET") {
      const query = new URLSearchParams();
      if (url.searchParams.has("account")) {
        query.set("account", url.searchParams.get("account"));
      }
      if (url.searchParams.has("force")) {
        query.set("force", url.searchParams.get("force"));
      }
      const qs = query.toString();

      const response = await lobby.fetch(`https://lobby.internal/internal/ice-config${qs ? `?${qs}` : ""}`);
      const headers = new Headers(response.headers);
      for (const [key, value] of Object.entries(cors)) {
        headers.set(key, value);
      }
      return new Response(response.body, { status: response.status, headers });
    }

    if (url.pathname === "/ice-config/report-failure" && request.method === "POST") {
      const response = await lobby.fetch(
        new Request("https://lobby.internal/internal/ice-config/report-failure", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: request.body
        })
      );
      const headers = new Headers(response.headers);
      for (const [key, value] of Object.entries(cors)) {
        headers.set(key, value);
      }
      return new Response(response.body, { status: response.status, headers });
    }

    if (url.pathname === "/ice-config/usage" && request.method === "POST") {
      const response = await lobby.fetch(
        new Request("https://lobby.internal/internal/ice-config/usage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: request.body
        })
      );
      const headers = new Headers(response.headers);
      for (const [key, value] of Object.entries(cors)) {
        headers.set(key, value);
      }
      return new Response(response.body, { status: response.status, headers });
    }

    if (
      url.pathname === "/rooms/create" ||
      url.pathname === "/rooms/list" ||
      url.pathname === "/rooms/join" ||
      url.pathname === "/matchmaking/find"
    ) {
      const response = await lobby.fetch(
        new Request(`https://lobby.internal${url.pathname}${url.search}`, request)
      );
      const headers = new Headers(response.headers);
      for (const [key, value] of Object.entries(cors)) {
        headers.set(key, value);
      }
      return new Response(response.body, { status: response.status, headers });
    }

    if (url.pathname === "/game") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Use WebSocket.", { status: 400, headers: cors });
      }

      const code = safeRoomName(url.searchParams.get("room")).toUpperCase();
      if (!code) {
        return new Response("Código da sala obrigatório.", { status: 400 });
      }

      const roomResponse = await lobby.fetch(
        `https://lobby.internal/internal/room?code=${encodeURIComponent(code)}`
      );
      if (!roomResponse.ok) {
        return new Response("Sala não encontrada.", { status: 404 });
      }

      const { room } = await roomResponse.json();
      const requestedRegion = url.searchParams.get("region");
      if (requestedRegion && normalizeRegion(requestedRegion) !== room.region) {
        return new Response("A região não corresponde à sala.", { status: 400 });
      }

      const id = env.GAME_ROOM.idFromName(code);
      const locationHint = room.region === "EU" ? "weur" : "sam";
      const gameRoom = env.GAME_ROOM.get(id, { locationHint });
      return gameRoom.fetch(request);
    }

    if (url.pathname === "/health") {
      return json({
        ok: true,
        service: "ONY Multiplayer",
        regions: ["BR", "EU"],
        maxPlayers: MAX_PLAYERS
      }, 200, cors);
    }

    return json({
      ok: true,
      service: "ONY Multiplayer Server",
      endpoints: [
        "POST /rooms/create",
        "GET /rooms/list?region=BR",
        "POST /rooms/join",
        "POST /matchmaking/find",
        "GET /game?room=CODIGO",
        "GET /ice-config",
        "POST /ice-config/report-failure",
        "POST /ice-config/usage",
        "GET /turn-panel",
        "GET /health"
      ]
    }, 200, cors);
  }
};
