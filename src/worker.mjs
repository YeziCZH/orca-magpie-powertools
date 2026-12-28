// Read-only local Magpie telemetry worker for Orca.
// Zero network access; strictly strips providerKeyId/providerAccount/rid and redacts secret-like strings.
import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';

const STATUS_ID = 'live';
const POLL_MS = 3000;
const STATUS_ALERT_MS = 15_000;
const DEFAULT_SLOW_TTFT_MS = 15_000;

let timer = null;
let agentTimer = null;
let agentSub = null;
let stopped = false;
let cache = { stamp: '', records: [], served: {}, compacts: null };

function defaultMagpieDir() {
  return join(os.homedir(), '.config', 'magpie');
}

function resolveDir(settingVal) {
  const s = typeof settingVal === 'string' ? settingVal.trim() : '';
  if (!s) return defaultMagpieDir();
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return join(os.homedir(), s.slice(2));
  return s;
}

function redactText(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(/\bBearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_\-]{8,}\b/g, 'sk-[REDACTED]')
    .replace(/([?&](?:api_?key|key|token|access_token)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/((?:api[_-]?key|authorization|token)["']?\s*[:=]\s*["']?)[A-Za-z0-9._\-]{10,}/gi, '$1[REDACTED]');
}

function baseModel(s) {
  if (!s) return '';
  const str = String(s).trim();
  const idx = str.indexOf('/');
  return idx >= 0 ? str.slice(idx + 1) : str;
}

function quantile(arr, q) {
  if (!arr.length) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return sorted[base + 1] !== undefined ? sorted[base] + rest * (sorted[base + 1] - sorted[base]) : sorted[base];
}

function fmtSpeed(v) {
  return v != null && Number.isFinite(v) ? v.toFixed(1) : '—';
}

function fmtMs(ms) {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return '—';
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

function fmtPct(r) {
  return r != null && Number.isFinite(r) ? `${(r * 100).toFixed(1)}%` : '—';
}

function parseUsage(rawText, slowTtftMs) {
  if (!rawText) return [];
  const lines = rawText.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    const isProbe = obj.source === 'probe' || obj.kind === 'provider_test' || obj.kind === 'model_list';
    if (isProbe) continue;

    const ts = Date.parse(obj.t || '');
    const inp = Number(obj.in || 0);
    const outTok = Number(obj.out || 0);
    const cacheRead = Number(obj.cache_read || 0);
    const cacheWrite = Number(obj.cache_write || 0);
    const totalIn = inp + cacheRead + cacheWrite;
    const ms = Number(obj.ms || 0);
    const ttft = obj.ttft_ms != null ? Number(obj.ttft_ms) : null;
    const status = Number(obj.status || 0);
    const upstreamStatus = obj.upstream_status != null ? Number(obj.upstream_status) : null;
    const upstreamFailed = upstreamStatus != null && upstreamStatus >= 400;
    const canceled = status === 499 && !upstreamFailed &&
      (!obj.err || /^the agent cancell?ed the request[.]?$/i.test(String(obj.err).trim()));
    const isErr = !canceled && (status >= 400 || upstreamFailed || Boolean(obj.err));
    const completed = !isErr && !canceled;
    // Magpie also logs search metadata without a model invocation.
    if (obj.source === 'search' && !isErr && !totalIn && !outTok) continue;
    const kind = obj.kind || (obj.source === 'search' ? 'web_search' : 'chat');
    const genMs = ttft != null && ms > ttft ? ms - ttft : ms;
    const tokPerSec = completed && outTok >= 2 && genMs >= 50 ? outTok / (genMs / 1000) : null;
    const cacheHit = totalIn > 0 ? cacheRead / totalIn : null;

    const reqStr = String(obj.req || obj.model || '');
    const servedStr = obj.served ? String(obj.served) : '';
    const isGroupRoute = reqStr.startsWith('group/');
    const modelRewritten = Boolean(
      !isGroupRoute && servedStr && reqStr && baseModel(servedStr).toLowerCase() !== baseModel(reqStr).toLowerCase()
    );
    const effortChanged = Boolean(obj.asked_effort && obj.effort && String(obj.asked_effort) !== String(obj.effort));
    const slowTtft = completed && ttft != null && ttft >= slowTtftMs;
    const upParts = obj.up_parts && typeof obj.up_parts === 'object'
      ? {
          system: Number(obj.up_parts.system || 0),
          tools: Number(obj.up_parts.tools || 0),
          images: Number(obj.up_parts.images || 0),
        }
      : null;

    out.push({
      id: `${obj.t || i}_${i}`,
      t: obj.t || '',
      ts: Number.isFinite(ts) ? ts : 0,
      agent: String(obj.agent || 'unknown'),
      kind: String(kind),
      provider: String(obj.provider || obj.host || 'unknown'),
      model: String(obj.model || baseModel(reqStr) || 'unknown'),
      req: reqStr,
      served: servedStr,
      ep: String(obj.ep || ''),
      effort: String(obj.effort || ''),
      askedEffort: String(obj.asked_effort || ''),
      in: inp,
      out: outTok,
      cacheRead,
      cacheWrite,
      totalIn,
      ms,
      ttft,
      tokPerSec,
      cacheHit,
      status,
      canceled,
      isErr,
      err: canceled ? '' : redactText(obj.err || '').slice(0, 260),
      session: String(obj.session || obj.native_session || ''),
      nativeSession: String(obj.native_session || ''),
      upBytes: Number(obj.up_bytes || 0),
      upParts,
      isGroupRoute,
      modelRewritten,
      effortChanged,
      slowTtft,
      cacheDrop: false,
      anomalies: [],
    });
  }

  out.sort((a, b) => a.ts - b.ts);
  const lastByStream = new Map();
  for (const r of out) {
    if (r.canceled) continue;
    if (r.session && !r.isErr && r.totalIn > 0 && r.ts) {
      const key = JSON.stringify([r.session, r.provider, r.served || r.model, r.kind]);
      const prev = lastByStream.get(key);
      if (prev && prev.cacheRead >= 8000 && r.ts - prev.ts <= 5 * 60 * 1000) {
        // A shorter prompt can read fewer tokens while keeping the same hit rate.
        r.cacheDrop = r.cacheRead < prev.cacheRead * 0.5 && r.cacheHit < prev.cacheHit * 0.5;
      }
      lastByStream.set(key, r);
    }
    const tags = [];
    if (r.isErr) tags.push({ key: 'err', label: `HTTP ${r.status || 'ERR'}`, tone: 'err' });
    if (r.modelRewritten) tags.push({ key: 'rewrite', label: '模型改写', tone: 'warn' });
    if (r.effortChanged) tags.push({ key: 'effort', label: '思考改档', tone: 'warn' });
    if (r.cacheDrop) tags.push({ key: 'cache', label: '掉缓存', tone: 'warn' });
    if (r.slowTtft) tags.push({ key: 'slow', label: '首字慢', tone: 'warn' });
    r.anomalies = tags;
  }
  return out;
}

function summarize(records) {
  let reqs = 0, errs = 0, totalIn = 0, freshIn = 0, cacheRead = 0, totalOut = 0, anomalies = 0;
  const speeds = [], ttfts = [];
  for (const r of records) {
    reqs++;
    if (r.isErr) errs++;
    freshIn += r.in;
    cacheRead += r.cacheRead;
    totalIn += r.totalIn;
    totalOut += r.out;
    if (r.anomalies.length) anomalies++;
    if (r.tokPerSec != null) speeds.push(r.tokPerSec);
    if (!r.canceled && !r.isErr && r.ttft != null) ttfts.push(r.ttft);
  }
  return {
    reqs,
    errs,
    freshIn,
    cacheRead,
    totalIn,
    totalOut,
    cacheHit: totalIn > 0 ? cacheRead / totalIn : null,
    avgSpeed: speeds.length ? speeds.reduce((a, b) => a + b, 0) / speeds.length : null,
    p50Speed: quantile(speeds, 0.5),
    p50Ttft: quantile(ttfts, 0.5),
    p95Ttft: quantile(ttfts, 0.95),
    anomalies,
  };
}

function resolveCompaction(entry, compacts) {
  if (!compacts || !entry) return { compactAt: null, maxOut: null };
  const mc = compacts.modelCompacts || {};
  const ac = compacts.agentCompacts || {};
  const mo = compacts.modelOutputs || {};
  const reqKey = entry.req || (entry.provider && entry.model ? `${entry.provider}/${entry.model}` : '');
  let compactAt = null;
  if (reqKey && typeof mc[reqKey] === 'number') compactAt = mc[reqKey];
  else if (entry.provider && typeof mc[`${entry.provider}/*`] === 'number') compactAt = mc[`${entry.provider}/*`];
  else if (entry.agent && ac[entry.agent] && typeof ac[entry.agent].at === 'number') compactAt = ac[entry.agent].at;
  let maxOut = null;
  if (reqKey && typeof mo[reqKey] === 'number') maxOut = mo[reqKey];
  else if (entry.provider && typeof mo[`${entry.provider}/*`] === 'number') maxOut = mo[`${entry.provider}/*`];
  return { compactAt, maxOut };
}

async function readSettings(orca) {
  try {
    const res = await orca.settings.get();
    return res?.settings ?? res ?? {};
  } catch {
    return {};
  }
}

async function loadMagpie(orca, force = false) {
  const settings = await readSettings(orca);
  const dir = resolveDir(settings.magpieDir);
  const slowTtftMs = Number(settings.slowTtftMs) > 0 ? Number(settings.slowTtftMs) : DEFAULT_SLOW_TTFT_MS;
  const usagePath = join(dir, 'usage.jsonl');
  const servedPath = join(dir, 'served.json');
  const settingsPath = join(dir, 'settings.json');

  let st;
  try {
    st = await stat(usagePath);
  } catch {
    return { error: `未找到 Magpie 日志：${usagePath}`, dir, records: [], served: {}, compacts: null, changed: true };
  }

  const stamp = `${dir}|${slowTtftMs}|${st.mtimeMs}|${st.size}`;
  if (!force && stamp === cache.stamp) {
    return { error: '', dir, records: cache.records, served: cache.served, compacts: cache.compacts, changed: false };
  }

  const [usageRaw, servedRaw, settingsRaw] = await Promise.all([
    readFile(usagePath, 'utf8'),
    readFile(servedPath, 'utf8').catch(() => '{}'),
    readFile(settingsPath, 'utf8').catch(() => '{}'),
  ]);

  let served = {};
  try { served = JSON.parse(servedRaw) || {}; } catch { served = {}; }
  let compacts = null;
  try {
    const s = JSON.parse(settingsRaw);
    if (s && typeof s === 'object') {
      compacts = {
        agentCompacts: s.agentCompacts || {},
        modelCompacts: s.modelCompacts || {},
        modelOutputs: s.modelOutputs || {},
      };
    }
  } catch {
    compacts = null;
  }

  const records = parseUsage(usageRaw, slowTtftMs);
  cache = { stamp, records, served, compacts };
  return { error: '', dir, records, served, compacts, changed: true };
}

function buildSessions(records) {
  const map = new Map();
  for (const r of records) {
    const k = r.session || '(no-session)';
    if (!map.has(k)) map.set(k, { key: k, count: 0, errs: 0, latest: r });
    const g = map.get(k);
    g.count++;
    if (r.isErr) g.errs++;
    if (r.ts >= g.latest.ts) g.latest = r;
    if (r.kind === 'chat' && !r.canceled) g.latestChat = r;
  }
  return [...map.values()]
    .sort((a, b) => b.latest.ts - a.latest.ts)
    .slice(0, 30)
    .map(({ key, count, errs, latestChat, latest }) => {
      const entry = latestChat || latest;
      return { key, count, errs, agent: entry.agent, model: baseModel(entry.served || entry.model), ep: entry.ep, t: latest.t };
    });
}

async function detectActiveOrcaSession(orca) {
  try {
    const res = await orca.host.call('agents.list', {});
    const agents = Array.isArray(res?.agents) ? res.agents : [];
    // Prefer actively working agent, else most recently changed one with a sessionId
    const sorted = [...agents].sort((a, b) => {
      const aw = a.state === 'working' ? 1 : 0;
      const bw = b.state === 'working' ? 1 : 0;
      if (aw !== bw) return bw - aw;
      return (b.stateStartedAt || 0) - (a.stateStartedAt || 0);
    });
    const hit = sorted.find((a) => a.sessionId);
    return hit ? { sessionId: hit.sessionId, agent: hit.agent || '', state: hit.state || '' } : null;
  } catch {
    return null;
  }
}

async function buildPayload(orca, { sessionKey = '', force = false } = {}) {
  const loaded = await loadMagpie(orca, force);
  const sessions = buildSessions(loaded.records);
  const orcaAgent = await detectActiveOrcaSession(orca);

  let exactKey = '';
  if (orcaAgent?.sessionId) {
    const hit = loaded.records.find(
      (r) => r.session === orcaAgent.sessionId || r.nativeSession === orcaAgent.sessionId
    );
    if (hit) exactKey = hit.session || hit.nativeSession;
  }

  let mode = 'latest';
  let selectedKey = '';
  if (sessionKey && sessions.some((s) => s.key === sessionKey)) {
    selectedKey = sessionKey;
    mode = 'manual';
  } else if (exactKey) {
    selectedKey = exactKey;
    mode = 'exact';
  } else if (orcaAgent?.agent) {
    const fam = orcaAgent.agent.toLowerCase();
    const match = sessions.find((entry) => {
      if (fam.includes('claude')) return entry.agent === 'claude' || entry.ep.includes('/v1/messages');
      if (fam.includes('codex')) return entry.agent === 'codex' || entry.ep.includes('/v1/responses');
      return false;
    });
    if (match) {
      selectedKey = match.key;
      mode = 'agent';
    } else if (sessions.length) {
      selectedKey = sessions[0].key;
      mode = 'latest';
    }
  } else if (sessions.length) {
    selectedKey = sessions[0].key;
    mode = 'latest';
  }

  const sessionRecords = selectedKey
    ? loaded.records.filter((r) => (r.session || '(no-session)') === selectedKey)
    : [];
  const groups = Map.groupBy(sessionRecords, (r) => r.kind);
  const chats = groups.get('chat') || [];
  const byKind = Array.from(groups, ([kind, items]) => ({ kind, ...summarize(items) }));
  const summary = byKind.find((group) => group.kind === 'chat') || summarize([]);
  const latest = chats.findLast((r) => !r.canceled) || null;
  const latestWithParts = chats.findLast((r) => !r.canceled && r.upParts);
  const limits = resolveCompaction(latest, loaded.compacts);

  // Today's per-model rollup
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const todayRecords = loaded.records.filter((r) => r.kind === 'chat' && r.ts >= todayStart);
  const todaySummary = summarize(todayRecords);
  const modelMap = new Map();
  for (const r of todayRecords) {
    const k = `${r.provider}/${baseModel(r.served || r.model)}`;
    if (!modelMap.has(k)) modelMap.set(k, []);
    modelMap.get(k).push(r);
  }
  const byModel = [...modelMap.entries()]
    .map(([key, items]) => ({ key, ...summarize(items) }))
    .sort((a, b) => b.reqs - a.reqs)
    .slice(0, 10);

  const servedList = Object.entries(loaded.served || {})
    .map(([k, ts]) => ({ name: k.split('#')[0], ts }))
    .sort((a, b) => Date.parse(b.ts || '') - Date.parse(a.ts || ''));

  return {
    updatedAt: new Date().toISOString(),
    dir: loaded.dir,
    error: loaded.error,
    changed: loaded.changed,
    mode,
    selectedKey,
    orcaAgent,
    sessions,
    summary,
    byKind,
    requestCount: sessionRecords.length,
    todaySummary,
    latest,
    activeAlert: currentAlert(chats.at(-1)),
    latestWithParts: latestWithParts
      ? { upBytes: latestWithParts.upBytes, upParts: latestWithParts.upParts }
      : null,
    limits,
    trend: chats.filter((r) => !r.canceled && !r.isErr && r.totalIn > 0).slice(-24).map((r) => ({
      t: r.t,
      tokPerSec: r.tokPerSec,
      ttft: r.ttft,
      cacheHit: r.cacheHit,
      slowTtft: r.slowTtft,
    })),
    recent: [...sessionRecords].reverse().slice(0, 10),
    byModel,
    servedList,
  };
}

function currentAlert(latest) {
  if (!latest || !latest.anomalies.length) return null;
  // Magpie timestamps the start of a request, but writes its usage on completion.
  const age = Date.now() - (latest.ts + latest.ms);
  return age >= 0 && age < STATUS_ALERT_MS ? latest.anomalies[0] : null;
}

function statusFromPayload(p) {
  if (p.error) {
    return { text: 'Magpie —', tone: 'danger', tooltip: p.error };
  }
  if (!p.latest) {
    return { text: '等待主对话请求', tone: 'neutral', tooltip: 'Magpie Speed — 暂无主对话记录' };
  }
  const sps = fmtSpeed(p.latest.tokPerSec ?? p.summary.avgSpeed);
  const ttft = fmtMs(p.latest.ttft);
  const cacheStr = fmtPct(p.summary.cacheHit);
  let tone = p.summary.cacheHit >= 0.7 ? 'success' : 'neutral';
  let flag = '';
  if (p.activeAlert) {
    tone = p.latest.isErr ? 'danger' : 'warning';
    flag = p.latest.isErr ? ' 错误' : ` ${p.activeAlert.label}`;
  }
  const text = `${sps} t/s · ${ttft} · ${cacheStr}${flag}`.slice(0, 64);
  const model = baseModel(p.latest.served || p.latest.model);
  const tooltip = `Magpie (${p.latest.agent}) · ${model} · effort: ${p.latest.effort || 'default'} · ${p.summary.reqs} reqs`.slice(0, 256);
  return { text, tone, tooltip };
}

async function poll(orca, { force = false, push = true } = {}) {
  if (stopped) return;
  try {
    const payload = await buildPayload(orca, { force });
    await orca.host.call('statusBar.update', { id: STATUS_ID, ...statusFromPayload(payload) });
    if (push && (payload.changed || force)) {
      try {
        orca.panels.post('magpie.updated', { updatedAt: payload.updatedAt });
      } catch {
        // panel may not be open
      }
    }
  } catch (err) {
    orca.log(`Magpie Speed poll error: ${err?.message ?? err}`);
  }
}

export default function activate(orca) {
  stopped = false;
  orca.log(`Magpie Speed activated (Node ${process.version})`);

  orca.panels.handle('magpie.snapshot', async (input) => {
    const sessionKey = typeof input?.sessionKey === 'string' ? input.sessionKey : '';
    const force = Boolean(input?.force);
    const payload = await buildPayload(orca, { sessionKey, force });
    if (force) {
      await orca.host.call('statusBar.update', { id: STATUS_ID, ...statusFromPayload(payload) });
    }
    return payload;
  });

  try {
    agentSub = orca.events.on('agent.status.changed', () => {
      if (stopped) return;
      clearTimeout(agentTimer);
      agentTimer = setTimeout(() => { void poll(orca, { force: true }); }, 600);
      agentTimer.unref?.();
    });
  } catch (err) {
    orca.log(`Magpie Speed event subscribe skipped: ${err?.message ?? err}`);
  }

  void poll(orca, { force: true });
  timer = setInterval(() => { void poll(orca, { force: false }); }, POLL_MS);
  timer.unref?.();
}

export function deactivate() {
  stopped = true;
  if (timer) { clearInterval(timer); timer = null; }
  if (agentTimer) { clearTimeout(agentTimer); agentTimer = null; }
  try { agentSub?.dispose?.(); } catch { /* ignore */ }
  agentSub = null;
}
