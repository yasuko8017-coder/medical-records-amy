// 醫療紀錄：家人問答伺服器（Cloudflare Worker）
//
// 需要的設定（Cloudflare 後台 → 這個 Worker → Settings）：
//   Bindings：D1 資料庫，變數名稱 DB
//   Secrets：ANTHROPIC_API_KEY、FAMILY_TOKEN、ADMIN_KEY
//
// 網址：
//   POST /ask    家人版 app 送問題（要帶 FAMILY_TOKEN）
//   GET  /quota  今天還剩幾題
//   GET  /admin  你自己看所有問答、下載 CSV（要輸入 ADMIN_KEY）

const ALLOWED_ORIGIN = 'https://yasuko8017-coder.github.io';
const DAILY_LIMIT = 20;
const MODEL = 'claude-sonnet-5-5';
const TZ = 'Asia/Taipei';

const SYSTEM = `你在協助一位癌症病人的家人看懂檢查紀錄。請用繁體中文、平易近人的語氣回答，先講結論，簡短清楚。
只根據提供的紀錄回答；紀錄裡沒有的資訊就直說沒有，不要推測。
可以解釋數值的意義、比較前後變化、指出超出參考範圍的項目，並建議可以問醫生的問題。
不要做診斷，不要預測病情或存活，不要建議改變治療或用藥；遇到這類問題，溫和地說明這需要由醫療團隊回答，並建議可以怎麼問醫生。
如果提問者看起來很焦慮或難過，先簡短地回應他的心情。`;

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });

function cors(origin) {
  return {
    'Access-Control-Allow-Origin': origin === ALLOWED_ORIGIN ? origin : ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}
const json = (obj, status, origin) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors(origin) } });

function same(a, b) {
  // 固定時間比較，避免從回應時間猜出通行碼
  const x = new TextEncoder().encode(String(a)), y = new TextEncoder().encode(String(b));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

async function setup(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS qa (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL, day TEXT NOT NULL, asker TEXT, question TEXT NOT NULL, answer TEXT, status TEXT NOT NULL
  )`).run();
}
async function usedToday(env) {
  const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM qa WHERE day = ? AND status = 'ok'`).bind(today()).first();
  return r?.n ?? 0;
}

async function ask(req, env, origin) {
  const auth = req.headers.get('Authorization') || '';
  if (!env.FAMILY_TOKEN || !same(auth.replace(/^Bearer\s+/i, ''), env.FAMILY_TOKEN)) return json({ error: 'unauthorized' }, 401, origin);

  let body;
  try { body = await req.json(); } catch { return json({ error: 'bad_request' }, 400, origin); }
  const question = String(body.question || '').trim().slice(0, 500);
  const asker = String(body.asker || '').trim().slice(0, 30);
  const records = JSON.stringify(body.records ?? []);
  if (!question) return json({ error: 'empty' }, 400, origin);
  if (records.length > 300000) return json({ error: 'too_large' }, 413, origin);

  await setup(env);
  const used = await usedToday(env);
  if (used >= DAILY_LIMIT) return json({ error: 'limit', remaining: 0, limit: DAILY_LIMIT }, 429, origin);

  const ins = await env.DB.prepare(`INSERT INTO qa (ts, day, asker, question, status) VALUES (?, ?, ?, ?, 'pending')`)
    .bind(new Date().toISOString(), today(), asker, question).run();
  const id = ins.meta.last_row_id;

  let answer = '';
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: MODEL, max_tokens: 1500, system: SYSTEM,
        messages: [{ role: 'user', content: `檢查紀錄（JSON）：\n${records}\n\n${asker ? `提問的人：${asker}\n` : ''}問題：${question}` }],
      }),
    });
    const out = await r.json();
    if (!r.ok) throw new Error(out?.error?.message || ('HTTP ' + r.status));
    answer = (out.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n').trim();
    if (!answer) throw new Error('empty answer');
  } catch (e) {
    await env.DB.prepare(`UPDATE qa SET status = 'error', answer = ? WHERE id = ?`).bind('錯誤：' + String(e.message || e).slice(0, 300), id).run();
    return json({ error: 'upstream' }, 502, origin);
  }

  await env.DB.prepare(`UPDATE qa SET status = 'ok', answer = ? WHERE id = ?`).bind(answer, id).run();
  return json({ answer, remaining: Math.max(0, DAILY_LIMIT - used - 1), limit: DAILY_LIMIT }, 200, origin);
}

async function quota(req, env, origin) {
  const auth = req.headers.get('Authorization') || '';
  if (!env.FAMILY_TOKEN || !same(auth.replace(/^Bearer\s+/i, ''), env.FAMILY_TOKEN)) return json({ error: 'unauthorized' }, 401, origin);
  await setup(env);
  return json({ remaining: Math.max(0, DAILY_LIMIT - await usedToday(env)), limit: DAILY_LIMIT }, 200, origin);
}

/* ---------- 管理頁：看所有問答、下載 CSV ---------- */
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const page = (inner) => new Response(`<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>家人問答紀錄</title>
<style>body{margin:0;font:16px/1.6 system-ui,"PingFang TC","Noto Sans TC",sans-serif;background:#f7f4ef;color:#1d2129}main{max-width:760px;margin:0 auto;padding:20px 16px}
h1{font-size:28px;margin:0 0 12px}input,button{font:inherit;font-size:16px;min-height:44px;border-radius:10px;border:1px solid #ccc;padding:0 12px}button{background:#2f4b7c;color:#fff;border-color:#2f4b7c;font-weight:700}
.q{background:#fff;border:1px solid #e3ddd3;border-radius:14px;padding:14px;margin:10px 0}.m{color:#5d6470;font-size:14px}.a{white-space:pre-wrap}.err{color:#d9512c}</style></head><body><main>${inner}</main></body></html>`,
  { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' } });

const loginForm = (msg = '') => page(`<h1>家人問答紀錄</h1>${msg ? `<p class="err">${esc(msg)}</p>` : ''}
<form method="post" action="/admin"><p><input type="password" name="key" placeholder="管理密碼（ADMIN_KEY）" autocomplete="current-password" required style="width:100%"></p>
<p><button name="view" value="list">查看</button> <button name="view" value="csv">下載 CSV</button></p></form>`);

async function admin(req, env) {
  if (req.method === 'GET') return loginForm();
  const form = await req.formData();
  if (!env.ADMIN_KEY || !same(form.get('key') || '', env.ADMIN_KEY)) return loginForm('密碼不對');
  await setup(env);
  const { results } = await env.DB.prepare(`SELECT ts, day, asker, question, answer, status FROM qa ORDER BY id DESC LIMIT 2000`).all();
  if (form.get('view') === 'csv') {
    const cell = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
    const csv = '\uFEFF' + [['時間', '日期', '提問的人', '問題', '回答', '狀態'], ...results.map(r =>
      [new Date(r.ts).toLocaleString('zh-TW', { timeZone: TZ }), r.day, r.asker, r.question, r.answer, r.status])].map(r => r.map(cell).join(',')).join('\r\n');
    return new Response(csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="family-qa-${today()}.csv"`, 'Cache-Control': 'no-store' } });
  }
  const used = results.filter(r => r.day === today() && r.status === 'ok').length;
  return page(`<h1>家人問答紀錄</h1><p class="m">今天已問 ${used} / ${DAILY_LIMIT} 題，共 ${results.length} 筆紀錄。</p>
  ${results.map(r => `<div class="q"><div class="m">${esc(new Date(r.ts).toLocaleString('zh-TW', { timeZone: TZ }))}${r.asker ? ' · ' + esc(r.asker) : ''}${r.status !== 'ok' ? ' · <span class="err">沒有成功回答</span>' : ''}</div>
  <p><b>${esc(r.question)}</b></p><div class="a">${esc(r.answer)}</div></div>`).join('') || '<p>還沒有人問問題。</p>'}`);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), origin = req.headers.get('Origin') || '';
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(origin) });
    try {
      if (url.pathname === '/ask' && req.method === 'POST') return await ask(req, env, origin);
      if (url.pathname === '/quota' && req.method === 'GET') return await quota(req, env, origin);
      if (url.pathname === '/admin') return await admin(req, env);
      return new Response('Not found', { status: 404 });
    } catch (e) {
      return json({ error: 'server' }, 500, origin);
    }
  },
};
