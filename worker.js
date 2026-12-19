// 醫療紀錄：家人問答伺服器（Cloudflare Worker）
//
// 需要的設定（Cloudflare 後台 → 這個 Worker → Settings）：
//   Bindings：D1 資料庫，變數名稱 DB；Workers AI，變數名稱 AI
//   Secrets：ANTHROPIC_API_KEY、FAMILY_TOKEN、ADMIN_KEY
//
// 網址：
//   POST /ask    家人版 app 送問題（要帶 FAMILY_TOKEN）
//   GET  /quota  今天還剩幾題
//   GET  /admin  你自己看所有問答、下載 CSV（要輸入 ADMIN_KEY）
//   GET  /transcribe  錄音轉文字（要輸入 ADMIN_KEY）
//   GET  /data?folder=…  家人版取得最新的加密資料（從雲端硬碟的發佈資料夾）

const ALLOWED_ORIGIN = 'https://yasuko8017-coder.github.io';
const DAILY_LIMIT = 20;
const MODEL = 'claude-sonnet-5-5';
const TIDY_MODEL = 'claude-haiku-5-5';
const STT_MODEL = '@cf/openai/whisper-large-v3-turbo';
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

/* ---------- 家人版資料：從公開的雲端硬碟資料夾取最新的加密檔 ---------- */
async function data(url, origin) {
  const folder = url.searchParams.get('folder') || '';
  if (!/^[\w-]{10,80}$/.test(folder)) return json({ error: 'bad_folder' }, 400, origin);
  const list = await fetch(`https://drive.google.com/embeddedfolderview?id=${folder}`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!list.ok) return json({ error: 'folder_unavailable' }, 502, origin);
  const html = await list.text();
  // 每個檔案是一個連結，名稱是 family-data-YYYYMMDDTHHMMSS.json；取名稱最新的那個
  const found = [];
  for (const m of html.matchAll(/\/file\/d\/([\w-]{20,})[\s\S]{0,800}?(family-data-[\dT]+\.json)/g)) found.push({ id: m[1], name: m[2] });
  if (!found.length) return json({ error: 'no_data' }, 404, origin);
  found.sort((a, b) => b.name.localeCompare(a.name));
  const r = await fetch(`https://drive.google.com/uc?export=download&id=${found[0].id}`, { redirect: 'follow' });
  if (!r.ok) return json({ error: 'download_failed' }, 502, origin);
  const text = await r.text();
  let pkg;
  try { pkg = JSON.parse(text); } catch { return json({ error: 'not_data' }, 502, origin); }
  // 只轉送我們自己的加密格式，避免被拿去當成任意檔案的轉送站
  if (!pkg || pkg.v !== 1 || !pkg.ct || !pkg.iv || !pkg.salt) return json({ error: 'not_data' }, 502, origin);
  return new Response(text, { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...cors(origin) } });
}

/* ---------- 錄音轉文字 ---------- */
const isAdmin = (req, env) => env.ADMIN_KEY && same((req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, ''), env.ADMIN_KEY);

async function stt(req, env) {
  if (!isAdmin(req, env)) return json({ error: 'unauthorized' }, 401);
  if (!env.AI) return json({ error: 'no_ai_binding' }, 500);
  const { audio } = await req.json();
  if (typeof audio !== 'string' || !audio || audio.length > 4_000_000) return json({ error: 'bad_audio' }, 400);
  try {
    const r = await env.AI.run(STT_MODEL, { audio, language: 'zh', initial_prompt: '以下是台灣醫院門診的繁體中文對話，內容包含醫師說明、檢查報告與治療安排。', vad_filter: true });
    return json({ text: String(r?.text || '').trim() }, 200);
  } catch (e) {
    const msg = String(e?.message || e);
    return json({ error: /neuron|limit|quota|429/i.test(msg) ? 'daily_limit' : 'stt_failed', detail: msg.slice(0, 200) }, 502);
  }
}

async function tidy(req, env) {
  if (!isAdmin(req, env)) return json({ error: 'unauthorized' }, 401);
  const { text, summary, name } = await req.json();
  const raw = String(text || '').slice(0, 60000);
  if (!raw.trim()) return json({ error: 'empty' }, 400);
  const task = `下面是一段門診錄音的語音辨識結果，可能是簡體字、沒有標點，也可能有同音錯字。
請做這幾件事：
1. 轉成台灣繁體中文，加上標點並適當分段。
2. 只修正明顯的同音錯字（特別是醫療用語、藥名），不要增加或刪除內容，不要改寫說話的意思。聽不清楚的地方保留原樣。
${summary ? '3. 先輸出「## 重點」，用 3～8 點條列醫師說明的重點、檢查結果、下次回診與要注意的事；再輸出「## 逐字稿」和整理後的全文。' : '3. 只輸出整理後的全文，不要加標題或說明。'}

語音辨識結果：
${raw}`;
  let out = '';
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: TIDY_MODEL, max_tokens: 16000, messages: [{ role: 'user', content: task }] }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j?.error?.message || ('HTTP ' + r.status));
    out = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n').trim();
  } catch (e) {
    out = '';
  }
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS stt (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, name TEXT, raw TEXT, result TEXT)`).run();
  await env.DB.prepare(`INSERT INTO stt (ts, name, raw, result) VALUES (?, ?, ?, ?)`).bind(new Date().toISOString(), String(name || '').slice(0, 200), raw, out || null).run();
  return json({ text: out || raw, tidied: !!out }, 200);
}

async function sttHistory(req, env) {
  if (!isAdmin(req, env)) return json({ error: 'unauthorized' }, 401);
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS stt (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, name TEXT, raw TEXT, result TEXT)`).run();
  const { results } = await env.DB.prepare(`SELECT id, ts, name, COALESCE(result, raw) AS text FROM stt ORDER BY id DESC LIMIT 20`).all();
  return json({ items: results }, 200);
}

const TRANSCRIBE_PAGE = `<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>錄音轉文字</title>
<style>:root{--bg:#fbf8f3;--ink:#2b2f36;--mute:#6b717c;--line:#ece4d8;--main:#3d6fb6;--acc:#e0694a;--soft:#eaf2fb}
*{box-sizing:border-box;min-width:0}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.6 "PingFang TC","Noto Sans TC",system-ui,sans-serif}
header{background:#dcebf8;padding:20px 16px}header h1{margin:0;font-size:28px}main{max-width:720px;margin:0 auto;padding:16px}
.card{background:#fff;border:1px solid var(--line);border-radius:14px;padding:16px;margin-bottom:12px}
input,button,textarea{font:inherit;font-size:16px}input[type=password]{width:100%;min-height:48px;border:1px solid var(--line);border-radius:10px;padding:0 12px}
button{min-height:44px;border-radius:10px;border:1px solid var(--line);background:#fff;padding:0 16px}button.pri{background:var(--main);color:#fff;border-color:var(--main);font-weight:700}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.muted{color:var(--mute);font-size:15px}.err{color:var(--acc)}
.bar{height:10px;background:var(--soft);border-radius:99px;overflow:hidden;margin:10px 0}.bar i{display:block;height:100%;width:0;background:var(--main)}
textarea{width:100%;min-height:260px;border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin-top:8px}
.h{border-top:1px solid var(--line);padding:10px 0}.h pre{white-space:pre-wrap;font:inherit;margin:6px 0 0;max-height:8em;overflow:hidden}
:focus-visible{outline:3px solid var(--acc);outline-offset:2px}</style></head><body>
<header><h1>錄音轉文字</h1><div class="muted">選一個錄音檔，轉成繁體中文的文字，再貼到管理 app 的筆記裡。</div></header>
<main>
<div class="card" id="login"><label class="muted" for="key">管理密碼（ADMIN_KEY）</label><input id="key" type="password" autocomplete="current-password">
<div class="row" style="margin-top:10px"><button class="pri" id="go">確認</button></div><p id="lmsg" class="err"></p></div>
<div id="app" hidden>
<div class="card">
<input type="file" id="file" accept="audio/*,video/mp4">
<label class="row" style="margin-top:10px"><input type="checkbox" id="sum" checked style="width:22px;height:22px"> 同時整理重點</label>
<div class="row" style="margin-top:10px"><button class="pri" id="start" disabled>開始轉文字</button><button id="stop" hidden>停止</button></div>
<div class="bar"><i id="prog"></i></div><div id="msg" class="muted" role="status"></div>
<p class="muted">每天約有 200 分鐘的免費轉換額度（台灣時間早上 8 點重算）。錄音在你的手機上先切成小段再送出，30 分鐘以內的錄音最穩定。</p>
</div>
<div class="card" id="res" hidden><div class="row"><b style="flex:1">結果</b><button id="copy">複製</button></div><textarea id="out"></textarea>
<p class="muted">可以直接在這裡修改，再按「複製」，貼到管理 app 的「筆記」。</p></div>
<div class="card"><b>最近的轉換紀錄</b><div id="hist" class="muted">載入中…</div></div>
</div>
</main>
<script>
{
const $ = id => document.getElementById(id);
let key = '', stopFlag = false;
const api = (path, body) => fetch(path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key }, body: body ? JSON.stringify(body) : undefined });
async function loadHist(){
  const r = await api('/stt/history'); if (!r.ok) return false;
  const { items } = await r.json(); const h = $('hist'); h.textContent = '';
  if (!items.length) { h.textContent = '還沒有紀錄。'; return true; }
  for (const it of items) {
    const d = document.createElement('div'); d.className = 'h';
    const t = document.createElement('div'); t.textContent = new Date(it.ts).toLocaleString('zh-TW') + (it.name ? ' · ' + it.name : '');
    const pre = document.createElement('pre'); pre.textContent = it.text || '';
    const b = document.createElement('button'); b.textContent = '打開'; b.onclick = () => { $('out').value = it.text || ''; $('res').hidden = false; $('res').scrollIntoView(); };
    d.append(t, pre, b); h.append(d);
  }
  return true;
}
$('go').onclick = async () => { key = $('key').value; $('lmsg').textContent = '';
  if (await loadHist()) { $('login').hidden = true; $('app').hidden = false; } else $('lmsg').textContent = '密碼不對。'; };
$('key').onkeydown = e => { if (e.key === 'Enter') $('go').click(); };
$('file').onchange = () => { $('start').disabled = !$('file').files[0]; };
$('stop').onclick = () => { stopFlag = true; };
$('copy').onclick = async () => { try { await navigator.clipboard.writeText($('out').value); $('copy').textContent = '已複製'; setTimeout(() => $('copy').textContent = '複製', 1500); } catch { $('out').select(); } };

function wavB64(samples){
  const n = samples.length, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0,'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8,'WAVE'); w(12,'fmt '); v.setUint32(16,16,true); v.setUint16(20,1,true); v.setUint16(22,1,true);
  v.setUint32(24,16000,true); v.setUint32(28,32000,true); v.setUint16(32,2,true); v.setUint16(34,16,true); w(36,'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) { const x = Math.max(-1, Math.min(1, samples[i])); v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true); }
  const u = new Uint8Array(buf); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}
$('start').onclick = async () => {
  const f = $('file').files[0]; if (!f) return;
  stopFlag = false; $('start').disabled = true; $('stop').hidden = false; $('res').hidden = true; $('prog').style.width = '0';
  const say = t => $('msg').textContent = t;
  try {
    say('讀取錄音中…');
    const ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
    const audio = await ctx.decodeAudioData(await f.arrayBuffer());
    const ch = audio.numberOfChannels, len = audio.length, mono = new Float32Array(len);
    for (let c = 0; c < ch; c++) { const d = audio.getChannelData(c); for (let i = 0; i < len; i++) mono[i] += d[i] / ch; }
    ctx.close?.();
    const SEG = 16000 * 30, parts = Math.ceil(len / SEG), texts = [];
    for (let i = 0; i < parts; i++) {
      if (stopFlag) throw new Error('已停止');
      say(\`辨識中：第 \${i + 1} / \${parts} 段（約 \${Math.round(len / 16000 / 60)} 分鐘的錄音）\`);
      let tries = 0, r;
      while (true) {
        r = await api('/stt', { audio: wavB64(mono.subarray(i * SEG, Math.min(len, (i + 1) * SEG))) });
        if (r.ok || tries++ >= 1) break;
        await new Promise(ok => setTimeout(ok, 2000));
      }
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error === 'daily_limit' ? '今天的免費轉換額度用完了，明天早上 8 點後再試。' : j.error === 'no_ai_binding' ? '伺服器還沒加上 Workers AI 綁定（變數名稱 AI）。' : '辨識失敗，請稍後再試。');
      if (j.text) texts.push(j.text);
      $('prog').style.width = Math.round((i + 1) / parts * 90) + '%';
    }
    say('整理文字中（轉繁體、加標點' + ($('sum').checked ? '、整理重點' : '') + '）…');
    const r = await api('/stt/tidy', { text: texts.join('\\n'), summary: $('sum').checked, name: f.name });
    const j = await r.json().catch(() => ({}));
    $('out').value = j.text || texts.join('\\n'); $('res').hidden = false; $('prog').style.width = '100%';
    say(j.tidied ? '完成。' : '完成，但整理文字的步驟失敗，下面是原始辨識結果（可能是簡體字）。');
    loadHist();
  } catch (e) {
    say(e.name === 'EncodingError' ? '這個錄音格式讀不了，請換成 m4a、mp3 或 wav 再試。' : (e.message || '發生錯誤'));
  } finally { $('start').disabled = !$('file').files[0]; $('stop').hidden = true; }
};
}
</script></body></html>`;

/* ---------- 管理頁：看所有問答、下載 CSV ---------- */
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const page = (inner) => new Response(`<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>家人問答紀錄</title>
<style>body{margin:0;font:16px/1.6 system-ui,"PingFang TC","Noto Sans TC",sans-serif;background:#f7f4ef;color:#1d2129}main{max-width:760px;margin:0 auto;padding:20px 16px}
h1{font-size:28px;margin:0 0 12px}input,button{font:inherit;font-size:16px;min-height:44px;border-radius:10px;border:1px solid #ccc;padding:0 12px}button{background:#2f4b7c;color:#fff;border-color:#2f4b7c;font-weight:700}
.q{background:#fff;border:1px solid #e3ddd3;border-radius:14px;padding:14px;margin:10px 0}.m{color:#5d6470;font-size:14px}.a{white-space:pre-wrap}.err{color:#d9512c}</style></head><body><main>${inner}</main></body></html>`,
  { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' } });

const loginForm = (msg = '') => page(`<h1>家人問答紀錄</h1>${msg ? `<p class="err">${esc(msg)}</p>` : ''}
<form method="post" action="/admin"><p><input type="password" name="key" placeholder="管理密碼（ADMIN_KEY）" autocomplete="current-password" required style="width:100%"></p>
<p><button name="view" value="list">查看</button> <button name="view" value="csv">下載 CSV</button></p></form><p><a href="/transcribe">錄音轉文字 →</a></p>`);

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
      if (url.pathname === '/data' && req.method === 'GET') return await data(url, origin);
      if (url.pathname === '/admin') return await admin(req, env);
      if (url.pathname === '/transcribe') return new Response(TRANSCRIBE_PAGE, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' } });
      if (url.pathname === '/stt' && req.method === 'POST') return await stt(req, env);
      if (url.pathname === '/stt/tidy' && req.method === 'POST') return await tidy(req, env);
      if (url.pathname === '/stt/history') return await sttHistory(req, env);
      return new Response('Not found', { status: 404 });
    } catch (e) {
      return json({ error: 'server' }, 500, origin);
    }
  },
};
