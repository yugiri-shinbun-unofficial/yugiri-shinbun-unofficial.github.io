/**
 * ゆうぎり非公式新聞部 ローカル編集部スタジオ (dev/stg管理画面)
 * 本番ビルド(dist/)には一切含まれないローカル専用ツール。
 * 起動: npm run studio (http://localhost:4325)
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';

const PORT = 4325;
const SITE_BASE_URL = 'https://yugiri-shinbun-unofficial.github.io';
const ROOT = process.cwd();
const DRAFTS_DIR = path.join(ROOT, 'src', 'content', 'drafts');
const NEWS_DIR = path.join(ROOT, 'src', 'content', 'news');
const REPORTERS_PATH = path.join(ROOT, 'src', 'data', 'reporters.json');
const EDITORIAL_NOTE_PATH = path.join(ROOT, 'src', 'data', 'editorial_note.json');
const SNS_QUEUE_PATH = path.join(ROOT, 'src', 'data', 'sns_queue.json');
const YAP_EXPORT_DIR = path.join(ROOT, '.yap_cache', 'exported');
const YAP_TOPICS_DIR = path.join(ROOT, '.yap_cache', 'topics');
const YAP_EXPORT_SCRIPT = 'c:\\Users\\htlab\\dev\\yg_analyze_portal\\tools\\export_for_newsportal.py';
const YNP_IMPORT_SCRIPT = path.join(ROOT, 'scripts', 'import_from_yap.py');
const AGY_RUNNER_SCRIPT = path.join(ROOT, 'scripts', 'run_agy_task.py');

fs.mkdirSync(DRAFTS_DIR, { recursive: true });
fs.mkdirSync(NEWS_DIR, { recursive: true });
fs.mkdirSync(YAP_TOPICS_DIR, { recursive: true });

function parseFrontmatter(raw) {
  const clean = raw.replace(/^\uFEFF/, '');
  const m = clean.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { data: {}, body: clean };
  const fmText = m[1];
  const body = m[2];
  const data = {};
  for (const line of fmText.split(/\r?\n/)) {
    const kv = line.match(/^([a-zA-Z0-9_]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();
    if (val === 'true') data[key] = true;
    else if (val === 'false') data[key] = false;
    else if (/^\d+$/.test(val)) data[key] = Number(val);
    else if (val.startsWith('[') && val.endsWith(']')) {
      try {
        data[key] = JSON.parse(val);
      } catch {
        data[key] = [];
      }
    } else if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      data[key] = val.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    } else {
      data[key] = val;
    }
  }
  return { data, body };
}

function escapeYaml(str) {
  return String(str ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, ' ')
    .trim();
}

function serializeMarkdown(data, body) {
  const lines = ['---'];
  lines.push(`title: "${escapeYaml(data.title)}"`);
  lines.push(`lead: "${escapeYaml(data.lead)}"`);
  lines.push(`publishedAt: "${escapeYaml(data.publishedAt || '2026-12-18')}"`);
  lines.push(`category: "${escapeYaml(data.category || 'エンタメ・雑談')}"`);
  lines.push(`reporter: "${escapeYaml(data.reporter || 'admin')}"`);
  lines.push(`targetMember: "${escapeYaml(data.targetMember || 'ゆうぎり高校')}"`);
  if (data.youtubeId) lines.push(`youtubeId: "${escapeYaml(data.youtubeId)}"`);
  if (data.youtubeStartSec !== undefined && data.youtubeStartSec !== '' && Number(data.youtubeStartSec) > 0) {
    lines.push(`youtubeStartSec: ${Number(data.youtubeStartSec)}`);
  }
  if (data.sourceTitle) lines.push(`sourceTitle: "${escapeYaml(data.sourceTitle)}"`);
  if (data.sourceUrl) lines.push(`sourceUrl: "${escapeYaml(data.sourceUrl)}"`);
  if (data.isLead) lines.push('isLead: true');
  if (data.ogFocus && data.ogFocus !== 'right') lines.push(`ogFocus: "${escapeYaml(data.ogFocus)}"`);
  if (data.ogStyle && data.ogStyle !== 'auto') lines.push(`ogStyle: "${escapeYaml(data.ogStyle)}"`);
  const tags = Array.isArray(data.tags) ? data.tags : String(data.tags || '').split(',').map((s) => s.trim()).filter(Boolean);
  lines.push(`tags: ${JSON.stringify(tags)}`);
  lines.push('---', '');
  return lines.join('\n') + (body || '').replace(/^\r?\n/, '');
}

function listArticles(dir, status) {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .map((file) => {
      const raw = fs.readFileSync(path.join(dir, file), 'utf8');
      const { data, body } = parseFrontmatter(raw);
      return {
        slug: file.replace(/\.md$/, ''),
        file,
        status,
        data,
        body,
      };
    })
    .sort((a, b) => String(b.data.publishedAt || '').localeCompare(String(a.data.publishedAt || '')));
}

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function runPy(scriptPath, args = []) {
  return new Promise((resolve) => {
    execFile('python', [scriptPath, ...args], { env: { ...process.env, PYTHONIOENCODING: 'utf-8' } }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

function runShellCmd(cmd, args = [], useShell = false) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { cwd: ROOT, env: { ...process.env, PYTHONIOENCODING: 'utf-8' }, maxBuffer: 10 * 1024 * 1024, shell: useShell },
      (err, stdout, stderr) => {
        resolve({ ok: !err, code: err ? err.code : 0, stdout: stdout || '', stderr: stderr || '' });
      }
    );
  });
}

function resolveAgyBin() {
  if (process.env.AGY_BIN && fs.existsSync(process.env.AGY_BIN)) {
    return process.env.AGY_BIN;
  }
  const localAgy = path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe');
  if (fs.existsSync(localAgy)) {
    return localAgy;
  }
  return 'agy';
}

function runAgyPrompt(prompt, onProgress = null) {
  const agyBin = resolveAgyBin();
  return new Promise((resolve) => {
    const child = spawn(
      agyBin,
      ['--mode', 'auto', '--dangerously-skip-permissions', '--output-format', 'stream-json', '--print-timeout', '600s', '-p', prompt],
      {
        cwd: ROOT,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    let stdout = '';
    let stderr = '';
    let lineBuf = '';
    let settled = false;
    let lastActiveStep = -1;

    const emit = (kind, text) => {
      if (onProgress && text) onProgress({ kind, text });
    };

    child.stdout.on('data', (d) => {
      const chunk = d.toString();
      lineBuf += chunk;
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() || '';
      for (const line of lines) {
        const s = line.trim();
        if (!s) continue;
        try {
          const ev = JSON.parse(s);
          if (ev.event === 'init') {
            emit('status', '🚀 agy セッション開始\n');
          } else if (ev.event === 'step_update' && ev.step_update) {
            const su = ev.step_update;
            if (su.text_delta) {
              stdout += su.text_delta;
              emit('delta', su.text_delta);
            } else if (su.state === 'ACTIVE' && su.step_type && su.step_type !== 'user_input' && su.step_index !== lastActiveStep) {
              lastActiveStep = su.step_index;
              emit('status', `\n⚙️ [${su.step_type}] 処理中...\n`);
            } else if (su.state === 'DONE' && su.step_type && su.step_type !== 'user_input' && su.step_type !== 'agent_response' && su.duration_seconds) {
              emit('status', `✓ [${su.step_type}] 完了 (${Number(su.duration_seconds).toFixed(1)}s)\n`);
            }
          } else if (ev.event === 'result' && ev.result) {
            const dur = ev.result.duration_seconds ? `${Number(ev.result.duration_seconds).toFixed(1)}s` : '';
            emit('status', `\n🏁 完了 (${ev.result.status || 'DONE'}${dur ? ', ' + dur : ''})\n`);
            if (!stdout && ev.result.response) {
              stdout = ev.result.response;
              emit('delta', ev.result.response);
            }
          }
        } catch {
          stdout += s + '\n';
          emit('delta', s + '\n');
        }
      }
    });

    child.stderr.on('data', (d) => {
      const t = d.toString();
      stderr += t;
      emit('stderr', t);
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (err.code !== 'ENOENT') {
        resolve({ ok: false, stdout, stderr: stderr || err.message });
        return;
      }
      const tmpPath = path.join(os.tmpdir(), `yg_agy_prompt_${Date.now()}_${Math.random().toString(36).slice(2)}.txt`);
      fs.writeFileSync(tmpPath, prompt, 'utf8');
      emit('status', '🐍 Python SDK へフォールバック実行中...\n');
      execFile(
        'python',
        [AGY_RUNNER_SCRIPT, '--prompt-file', tmpPath],
        { cwd: ROOT, env: { ...process.env, PYTHONIOENCODING: 'utf-8' }, maxBuffer: 10 * 1024 * 1024 },
        (err2, stdout2, stderr2) => {
          try { fs.unlinkSync(tmpPath); } catch {}
          if (stdout2) emit('delta', stdout2);
          resolve({ ok: !err2, stdout: stdout2 || '', stderr: stderr2 || '' });
        }
      );
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      resolve({ ok: code === 0, stdout, stderr });
    });
  });
}

async function streamAgyResponse(res, prompt) {
  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-cache',
    'X-Accel-Buffering': 'no',
  });
  const startMs = Date.now();
  const writeEvent = (obj) => {
    if (!res.writableEnded) res.write(JSON.stringify(obj) + '\n');
  };
  writeEvent({ type: 'heartbeat', elapsedSec: 0 });
  const timer = setInterval(() => {
    writeEvent({ type: 'heartbeat', elapsedSec: Math.floor((Date.now() - startMs) / 1000) });
  }, 1500);
  const r = await runAgyPrompt(prompt, ({ text }) => {
    writeEvent({ type: 'log', text });
  });
  clearInterval(timer);
  writeEvent({ type: 'done', ok: r.ok, elapsedSec: Math.floor((Date.now() - startMs) / 1000), stderr: r.stderr });
  res.end();
}

function truncateForTweet(text, maxLen) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 1)) + '…';
}

function buildTweetPatterns(slug, data) {
  const url = `${SITE_BASE_URL}/news/${encodeURIComponent(slug)}`;
  const title = String(data.title || slug);
  const lead = String(data.lead || '');
  const category = String(data.category || '配信速報');
  const member = String(data.targetMember || 'ゆうぎり高校');
  const footer = `\n${url}\n#ゆうぎり高校非公式新聞部 #ゆうぎり高校`;

  // XではURLは一律23文字換算、日本語は1文字2ウェイト(最大280ウェイト≒日本語140文字)
  const p1Head = `【非公式・${category}】${truncateForTweet(title, 68)}`;
  const p2Head = `【非公式】${member}の話題を記事にまとめました📰\n${truncateForTweet(title, 58)}`;
  const p3Head = `【非公式ファン新聞】${truncateForTweet(lead || title, 64)}`;

  return [
    { label: '①速報風', text: `${p1Head}${footer}` },
    { label: '②記者の一言風', text: `${p2Head}${footer}` },
    { label: '③見どころ紹介風', text: `${p3Head}${footer}` },
  ];
}

function enqueueSnsForArticle(slug, data) {
  const queue = readJson(SNS_QUEUE_PATH, []);
  const patterns = buildTweetPatterns(slug, data);
  const url = `${SITE_BASE_URL}/news/${encodeURIComponent(slug)}`;
  const existing = queue.find((item) => item.slug === slug && item.status === 'pending');

  if (existing) {
    existing.title = data.title || slug;
    existing.category = data.category || '';
    existing.targetMember = data.targetMember || 'ゆうぎり高校';
    existing.url = url;
    existing.patterns = patterns;
    fs.writeFileSync(SNS_QUEUE_PATH, JSON.stringify(queue, null, 2) + '\n', 'utf8');
    return existing;
  }

  const item = {
    id: `${slug}-${Date.now()}`,
    slug,
    title: data.title || slug,
    url,
    category: data.category || '',
    targetMember: data.targetMember || 'ゆうぎり高校',
    patterns,
    text: patterns[0].text,
    status: 'pending',
    createdAt: new Date().toISOString(),
    postedAt: null,
    postUrl: '',
  };
  queue.unshift(item);
  fs.writeFileSync(SNS_QUEUE_PATH, JSON.stringify(queue, null, 2) + '\n', 'utf8');
  return item;
}

function buildSnsAgyPrompt(slug, itemId) {
  const safeSlug = path.basename(String(slug || ''));
  const articlePath = path.join(NEWS_DIR, `${safeSlug}.md`);
  if (!fs.existsSync(articlePath)) return null;
  const articleUrl = `${SITE_BASE_URL}/news/${encodeURIComponent(safeSlug)}`;
  return [
    `公開記事 src/content/news/${safeSlug}.md と .agents/skills/draft-sns-post/SKILL.md を読み込み、X（旧Twitter）告知用の3パターン（①速報風、②記者の一言風、③見どころ小ネタ風）を作成してください。`,
    `必ず src/data/sns_queue.json 内の id="${itemId}"（または slug="${safeSlug}"）のエントリの patterns（配列3件: {label, text}）と text（patterns[0].text）を直接更新して保存してください。`,
    `各パターンには必ず「【非公式】」または「#ゆうぎり高校非公式新聞部」と記事URL（${articleUrl}）を含め、Xの文字数制限内に収めてください。`,
  ].join('\n');
}

async function generateSnsViaAgy(slug, itemId) {
  const prompt = buildSnsAgyPrompt(slug, itemId);
  if (!prompt) {
    return { ok: false, log: '公開記事が見つかりません: ' + slug };
  }
  return await runAgyPrompt(prompt);
}

function getXApiConfig() {
  const apiKey = process.env.X_API_KEY || process.env.TWITTER_API_KEY || '';
  const apiSecret = process.env.X_API_SECRET || process.env.TWITTER_API_SECRET || '';
  const accessToken = process.env.X_ACCESS_TOKEN || process.env.TWITTER_ACCESS_TOKEN || '';
  const accessSecret = process.env.X_ACCESS_SECRET || process.env.TWITTER_ACCESS_SECRET || '';
  if (!apiKey || !apiSecret || !accessToken || !accessSecret) return null;
  return { apiKey, apiSecret, accessToken, accessSecret };
}

function pctEncode(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function buildOAuth1Header(method, url, cfg) {
  const oauthParams = {
    oauth_consumer_key: cfg.apiKey,
    oauth_nonce: crypto.randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_token: cfg.accessToken,
    oauth_version: '1.0',
  };
  const paramString = Object.keys(oauthParams)
    .sort()
    .map((k) => `${pctEncode(k)}=${pctEncode(oauthParams[k])}`)
    .join('&');
  const baseString = `${method.toUpperCase()}&${pctEncode(url)}&${pctEncode(paramString)}`;
  const signingKey = `${pctEncode(cfg.apiSecret)}&${pctEncode(cfg.accessSecret)}`;
  const signature = crypto.createHmac('sha1', signingKey).update(baseString).digest('base64');
  oauthParams.oauth_signature = signature;
  return (
    'OAuth ' +
    Object.keys(oauthParams)
      .sort()
      .map((k) => `${pctEncode(k)}="${pctEncode(oauthParams[k])}"`)
      .join(', ')
  );
}

async function postToXApi(text) {
  const cfg = getXApiConfig();
  if (!cfg) {
    return { ok: false, error: 'X API環境変数 (X_API_KEY, X_API_SECRET, X_ACCESS_TOKEN, X_ACCESS_SECRET) が未設定です。' };
  }
  const endpoint = 'https://api.twitter.com/2/tweets';
  const authHeader = buildOAuth1Header('POST', endpoint, cfg);
  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: authHeader,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ text }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    return { ok: false, error: data.detail || data.title || `HTTP ${resp.status}` };
  }
  const tweetId = data?.data?.id;
  return {
    ok: true,
    tweetId,
    postUrl: tweetId ? `https://x.com/i/web/status/${tweetId}` : '',
  };
}

const HTML_UI = `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>ゆうぎり高校非公式新聞部｜編集部スタジオ (DEV)</title>
  <style>
    :root { --bg:#f4f3ef; --card:#fff; --ink:#1a1a1a; --muted:#666; --border:#d4d0c8; --accent:#8b1e24; --navy:#1c2e4a; }
    * { box-sizing:border-box; margin:0; padding:0; }
    body { font-family:"Segoe UI","Noto Sans JP",sans-serif; background:var(--bg); color:var(--ink); line-height:1.6; }
    header { background:#1a1a1a; color:#fff; padding:12px 18px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; }
    header h1 { font-size:16px; }
    .tabs { display:flex; gap:8px; background:#fff; border-bottom:1px solid var(--border); padding:8px 16px; overflow-x:auto; }
    .tab { border:1px solid var(--border); background:#f9f8f5; padding:6px 14px; border-radius:4px; cursor:pointer; font-size:13px; font-weight:700; white-space:nowrap; }
    .tab.active { background:var(--navy); color:#fff; border-color:var(--navy); }
    main { max-width:1160px; margin:16px auto; padding:0 16px; }
    .grid { display:grid; grid-template-columns:320px 1fr; gap:16px; }
    @media (max-width:860px) { .grid { grid-template-columns:1fr; } }
    .panel { background:var(--card); border:1px solid var(--border); padding:16px; border-radius:6px; }
    .art-item { border-bottom:1px solid var(--border); padding:10px 6px; cursor:pointer; }
    .art-item:hover, .art-item.active { background:#f0ede4; }
    .badge { display:inline-block; font-size:11px; padding:2px 6px; border-radius:3px; font-weight:700; margin-right:6px; }
    .badge-draft { background:#fef3c7; color:#92400e; }
    .badge-prod { background:#dcfce7; color:#166534; }
    label { display:block; font-size:12px; font-weight:700; margin:10px 0 4px; color:var(--muted); }
    input, select, textarea { width:100%; padding:8px; border:1px solid var(--border); border-radius:4px; font-size:14px; font-family:inherit; }
    textarea { min-height:200px; line-height:1.7; }
    .row2 { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
    @media (max-width:600px) { .row2 { grid-template-columns:1fr; } }
    .actions { display:flex; gap:8px; flex-wrap:wrap; margin-top:14px; }
    button { padding:8px 14px; border:none; border-radius:4px; font-weight:700; cursor:pointer; font-size:13px; }
    .btn-primary { background:var(--navy); color:#fff; }
    .btn-approve { background:#15803d; color:#fff; }
    .btn-warn { background:#b45309; color:#fff; }
    .btn-danger { background:var(--accent); color:#fff; }
    .btn-sub { background:#e5e7eb; color:#111; }
    .og-preview { margin-top:12px; border:1px solid var(--border); padding:8px; background:#faf9f6; }
    .og-preview img { width:100%; max-width:480px; display:block; border:1px solid #ccc; }
    .hidden { display:none; }
    .toast { position:fixed; bottom:16px; right:16px; background:#1a1a1a; color:#fff; padding:10px 16px; border-radius:6px; font-size:13px; display:none; }
  </style>
</head>
<body>
  <header>
    <h1>ゆうぎり高校非公式新聞部｜編集部スタジオ (DEV / STG)</h1>
    <div style="font-size:12px; color:#ccc;">プレビュー先: <a href="http://localhost:4321" target="_blank" style="color:#93c5fd;">http://localhost:4321</a></div>
  </header>

  <div class="tabs">
    <button class="tab active" onclick="switchTab('articles', this)">記事編集・承認</button>
    <button class="tab" onclick="switchTab('sns', this)">SNS投稿管理</button>
    <button class="tab" onclick="switchTab('deploy', this)">本番デプロイ (Git)</button>
    <button class="tab" onclick="switchTab('editorial', this)">編集手帳</button>
    <button class="tab" onclick="switchTab('reporters', this)">記者・寄稿者管理</button>
    <button class="tab" onclick="switchTab('yap', this)">YAPデータ連携</button>
  </div>

  <main>
    <!-- 記事管理 -->
    <section id="tab-articles" class="grid">
      <div class="panel">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
          <strong style="font-size:14px;">記事一覧</strong>
          <button class="btn-sub" onclick="loadArticles()">更新</button>
        </div>
        <div id="article-list">読み込み中...</div>
      </div>

      <div class="panel">
        <div id="editor-empty" style="color:var(--muted); font-size:14px;">左の一覧から記事を選択してください。</div>
        <form id="editor-form" class="hidden" onsubmit="saveArticle(event)">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
            <strong id="ed-slug-label" style="font-size:15px;"></strong>
            <a id="ed-preview-link" href="#" target="_blank" style="font-size:12px; color:var(--navy);">STGページを開く ↗</a>
          </div>

          <label>見出し (title)</label>
          <input id="ed-title" required />

          <label>リード文 (lead)</label>
          <textarea id="ed-lead" style="min-height:70px;" required></textarea>

          <div class="row2">
            <div>
              <label>公開日 (publishedAt)</label>
              <input id="ed-date" type="date" required />
            </div>
            <div>
              <label>カテゴリ</label>
              <select id="ed-category">
                <option value="配信速報">配信速報</option>
                <option value="エンタメ・雑談">エンタメ・雑談</option>
                <option value="ゲーム・競技">ゲーム・競技</option>
                <option value="データ調査">データ調査</option>
                <option value="コラム">コラム</option>
              </select>
            </div>
          </div>

          <div class="row2">
            <div>
              <label>担当記者 / 寄稿者</label>
              <select id="ed-reporter"></select>
            </div>
            <div>
              <label>対象メンバー</label>
              <input id="ed-member" />
            </div>
          </div>

          <div class="row2">
            <div>
              <label>YouTube ID</label>
              <input id="ed-ytid" placeholder="例: obx1C-PKxbQ" />
            </div>
            <div>
              <label>開始秒数 (youtubeStartSec)</label>
              <input id="ed-ytsec" type="number" min="0" />
            </div>
          </div>

          <div class="row2">
            <div>
              <label>OGP焦点位置 (ogFocus)</label>
              <select id="ed-ogfocus">
                <option value="right">right (右にキャラ・左に文字)</option>
                <option value="left">left (左にキャラ・右に文字)</option>
                <option value="center">center (中央)</option>
              </select>
            </div>
            <div>
              <label>OGPスタイル (ogStyle)</label>
              <select id="ed-ogstyle">
                <option value="auto">auto (配信加工+中吊り)</option>
                <option value="text">text (文字のみ)</option>
              </select>
            </div>
          </div>

          <div class="row2">
            <div>
              <label>元配信タイトル (sourceTitle)</label>
              <input id="ed-srctitle" />
            </div>
            <div>
              <label>元配信URL (sourceUrl)</label>
              <input id="ed-srcurl" />
            </div>
          </div>

          <div class="row2">
            <div>
              <label>タグ (カンマ区切り)</label>
              <input id="ed-tags" />
            </div>
            <div style="display:flex; align-items:center; gap:8px; padding-top:26px;">
              <input id="ed-islead" type="checkbox" style="width:auto;" />
              <label for="ed-islead" style="margin:0;">一面トップに固定 (isLead)</label>
            </div>
          </div>

          <label>本文 (Markdown)</label>
          <textarea id="ed-body"></textarea>

          <div style="margin-top:12px; padding:12px; border:1px solid var(--border); border-radius:6px; background:#f9f8f5;">
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:8px;">
              <strong style="font-size:13px;">agy で下書き・記事を修正する（選択コメント / フリープロンプト）</strong>
              <button type="button" class="btn-sub" style="padding:4px 10px; font-size:12px;" onclick="captureSelectionForRevise()">本文/リードの選択範囲を取り込む</button>
            </div>
            <div id="revise-selection-box" class="hidden" style="margin-bottom:8px; padding:8px; background:#fff; border:1px solid var(--border); border-radius:4px;">
              <div style="font-size:11px; color:var(--muted); margin-bottom:4px;">選択箇所の引用:</div>
              <div id="revise-quote-preview" style="font-size:12px; background:#fef3c7; padding:6px 8px; border-radius:4px; margin-bottom:6px; white-space:pre-wrap;"></div>
              <div style="display:flex; gap:8px; align-items:center;">
                <input id="revise-quote-comment" placeholder="この箇所をどう直したいか入力..." style="flex:1; font-size:13px;" />
                <button type="button" class="btn-sub" onclick="addReviseCommentItem()">コメント追加</button>
              </div>
            </div>
            <div id="revise-comments-list" style="display:flex; flex-direction:column; gap:6px; margin-bottom:8px;"></div>
            <label for="ed-revise-prompt" style="margin-top:4px;">全体へのフリープロンプト（任意）</label>
            <textarea id="ed-revise-prompt" style="min-height:64px; font-size:13px;" placeholder="例: 見出しをもっとキャッチーにして / ネタバレを抑えて / 誤字を直して"></textarea>
            <div style="display:flex; gap:8px; align-items:center; margin-top:8px; flex-wrap:wrap;">
              <button type="button" class="btn-primary" onclick="reviseArticleWithAgy()">agy で修正を実行</button>
              <span id="revise-status" style="font-size:12px; color:var(--muted);"></span>
            </div>
            <pre id="revise-log" class="hidden" style="margin-top:8px; max-height:220px; overflow:auto; background:#111; color:#e5e5e5; padding:10px; border-radius:4px; font-size:12px; white-space:pre-wrap;"></pre>
          </div>

          <div class="actions">
            <button type="submit" class="btn-primary">保存する</button>
            <button type="button" id="btn-approve" class="btn-approve" onclick="moveArticle('publish')">承認して本番公開へ移動</button>
            <button type="button" id="btn-unpublish" class="btn-warn" onclick="moveArticle('unpublish')">下書きに戻す</button>
            <button type="button" class="btn-danger" onclick="deleteArticle()">削除</button>
          </div>

          <div class="og-preview">
            <div style="font-size:12px; color:var(--muted); margin-bottom:6px;">OGP画像プレビュー（保存後に再読み込み）</div>
            <img id="ed-og-img" src="" alt="OGP Preview" />
          </div>
        </form>
      </div>
    </section>

    <!-- SNS投稿管理 -->
    <section id="tab-sns" class="panel hidden">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:12px;">
        <div>
          <h2 style="font-size:16px;">X (旧Twitter) 告知ポスト管理 (src/data/sns_queue.json)</h2>
          <p id="sns-api-status" style="font-size:12px; color:var(--muted);"></p>
        </div>
        <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
          <select id="sns-filter" onchange="renderSnsQueue()" style="width:auto;">
            <option value="all">すべて表示</option>
            <option value="pending" selected>未投稿のみ</option>
            <option value="posted">投稿済みのみ</option>
            <option value="skipped">スキップ</option>
          </select>
          <button class="btn-sub" onclick="loadSnsQueue()">更新</button>
        </div>
      </div>

      <div style="background:#f9f8f5; border:1px solid var(--border); padding:10px 12px; border-radius:4px; margin-bottom:14px; display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
        <span style="font-size:12px; font-weight:700;">公開済み記事から作成:</span>
        <select id="sns-prod-select" style="width:auto; flex:1; min-width:220px;"></select>
        <button class="btn-primary" onclick="generateSnsFromArticle()">ツイート案を作成</button>
      </div>
      <pre id="sns-log" class="hidden" style="margin-bottom:12px; max-height:180px; overflow:auto; background:#111; color:#e5e5e5; padding:10px; border-radius:4px; font-size:12px; white-space:pre-wrap;"></pre>

      <div id="sns-queue-list" style="display:flex; flex-direction:column; gap:12px;">読み込み中...</div>
    </section>

    <!-- 本番デプロイ (Git) -->
    <section id="tab-deploy" class="panel hidden">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:12px;">
        <div>
          <h2 style="font-size:16px;">本番デプロイ（Git コミット ＆ プッシュ）</h2>
          <p style="font-size:12px; color:var(--muted);"><code>origin/main</code> へプッシュすると GitHub Actions で約50秒〜1分で本番反映されます。</p>
        </div>
        <div style="display:flex; gap:8px;">
          <a href="https://github.com/yugiri-shinbun-unofficial/yugiri-shinbun-unofficial.github.io/actions" target="_blank" style="font-size:12px; color:var(--navy); padding:6px 10px; border:1px solid var(--border); border-radius:4px; text-decoration:none;">GitHub Actions を見る ↗</a>
          <button type="button" class="btn-sub" onclick="loadGitStatus()">状態を更新</button>
        </div>
      </div>

      <div style="margin-bottom:14px; padding:12px; background:#f9f8f5; border:1px solid var(--border); border-radius:6px;">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:8px;">
          <strong style="font-size:13px;">未コミットの変更ファイル</strong>
          <div style="display:flex; gap:6px; flex-wrap:wrap;">
            <button type="button" class="btn-sub" style="padding:4px 8px; font-size:11px;" onclick="selectDeployPreset('articles')">公開記事・SNSのみ選択</button>
            <button type="button" class="btn-sub" style="padding:4px 8px; font-size:11px;" onclick="selectDeployPreset('all')">全変更を選択</button>
            <button type="button" class="btn-sub" style="padding:4px 8px; font-size:11px;" onclick="selectDeployPreset('none')">全解除</button>
          </div>
        </div>
        <div id="deploy-files-list" style="display:flex; flex-direction:column; gap:4px; font-size:13px;">読み込み中...</div>
      </div>

      <div style="margin-bottom:14px; padding:12px; background:#fff; border:1px solid var(--border); border-radius:6px;">
        <strong style="font-size:13px;">未プッシュのローカルコミット (origin/main..HEAD)</strong>
        <div id="deploy-unpushed" style="font-size:12px; color:var(--muted); margin-top:6px;">確認中...</div>
      </div>

      <div style="display:flex; flex-direction:column; gap:10px; margin-bottom:12px;">
        <div>
          <label for="deploy-msg" style="margin-top:0;">コミットメッセージ（新規変更がある場合）</label>
          <input id="deploy-msg" value="feat: publish news articles" />
        </div>
        <label style="display:flex; align-items:center; gap:8px; margin:0; color:var(--ink); font-weight:400; cursor:pointer;">
          <input id="deploy-run-build" type="checkbox" checked style="width:auto;" />
          <span>プッシュ前に <code>npm run build</code> でビルドエラーがないか検証する</span>
        </label>
      </div>

      <div class="actions">
        <button type="button" class="btn-approve" onclick="runGitDeploy()">コミットして本番デプロイ (git push)</button>
      </div>
      <pre id="deploy-log" class="hidden" style="margin-top:14px; background:#111; color:#e5e5e5; padding:12px; border-radius:4px; font-size:12px; white-space:pre-wrap;"></pre>
    </section>

    <!-- 編集手帳 -->
    <section id="tab-editorial" class="panel hidden">
      <h2 style="font-size:16px; margin-bottom:10px;">編集手帳 (src/data/editorial_note.json)</h2>
      <label>タイトル</label>
      <input id="en-title" />
      <label>更新日</label>
      <input id="en-date" type="date" />
      <label>本文</label>
      <textarea id="en-body" style="min-height:140px;"></textarea>
      <div class="actions">
        <button class="btn-primary" onclick="saveEditorial()">編集手帳を保存</button>
      </div>
    </section>

    <!-- 記者管理 -->
    <section id="tab-reporters" class="panel hidden">
      <h2 style="font-size:16px; margin-bottom:10px;">記者・寄稿者マスタ (src/data/reporters.json)</h2>
      <div id="reporters-editor"></div>
      <div class="actions">
        <button class="btn-sub" onclick="addReporterRow()">+ 記者／ゲスト寄稿者を追加</button>
        <button class="btn-primary" onclick="saveReporters()">記者データを保存</button>
      </div>
    </section>

    <!-- YAPデータ連携・タイムライン可視化 -->
    <section id="tab-yap" class="panel hidden">
      <h2 style="font-size:16px; margin-bottom:10px;">YAP → YNP データ取り込み & タイムラインダイジェスト可視化</h2>
      <p style="font-size:13px; color:var(--muted); margin-bottom:12px;">
        <code>yg_analyze_portal</code> からサニタイズ済み中間JSONを出力し、圧縮された配信全体のタイムラインを確認できます。
      </p>
      <div class="actions" style="margin-bottom:16px;">
        <button class="btn-primary" onclick="runYapSync()">最新10件を中間JSONへエクスポート</button>
        <button class="btn-sub" onclick="loadExportedList()">エクスポート一覧を更新</button>
      </div>
      <pre id="yap-log" class="hidden" style="margin-bottom:14px; max-height:260px; overflow:auto; background:#111; color:#e5e5e5; padding:12px; border-radius:4px; font-size:12px; white-space:pre-wrap;"></pre>

      <div style="border-top:2px solid var(--border); padding-top:14px;">
        <label>エクスポート済み配信を選択 (.yap_cache/exported/*.json)</label>
        <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
          <select id="yap-select" onchange="loadTimelineDigest(this.value)" style="flex:1; min-width:260px;"></select>
        </div>

        <div style="margin-top:14px; padding:14px; border:1px solid var(--border); border-radius:6px; background:#f9f8f5;">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:10px;">
            <strong style="font-size:14px;">agy 連携：話題リスト抽出 → 選んで記事作成</strong>
            <div style="display:flex; gap:8px; flex-wrap:wrap;">
              <button type="button" class="btn-primary" onclick="runAgyTopicExtract()">Step 1: agyで話題抽出を自動実行</button>
              <button type="button" class="btn-sub" onclick="copyTopicExtractPrompt()">プロンプトをコピー</button>
              <button type="button" class="btn-sub" onclick="loadTopicsForSelected()">話題リスト再読込</button>
            </div>
          </div>
          <div id="yap-topics-list" style="display:flex; flex-direction:column; gap:6px; margin-bottom:10px;">
            <span style="font-size:12px; color:var(--muted);">配信を選択すると話題リストを表示します。</span>
          </div>
          <div style="margin-bottom:10px;">
            <label for="yap-custom-prompt" style="margin-top:4px;">追加指示・任意プロンプト（話題を選ばずここだけ入力してもOK）</label>
            <textarea id="yap-custom-prompt" style="min-height:68px; font-size:13px;" placeholder="例: 配信後半の〇〇のやり取りを中心にコラム調で書いて／話題を跨いで告知まとめ記事にして など"></textarea>
          </div>
          <div style="display:flex; gap:10px; align-items:center; flex-wrap:wrap; border-top:1px solid var(--border); padding-top:10px;">
            <button type="button" class="btn-sub" onclick="toggleAllTopics(true)">全選択</button>
            <button type="button" class="btn-sub" onclick="toggleAllTopics(false)">全解除</button>
            <button type="button" class="btn-sub" onclick="selectRecommendedTopics()">おすすめのみ選択</button>
            <select id="yap-write-mode" style="width:auto;">
              <option value="separate">話題ごとに個別記事を作成</option>
              <option value="combined">選択した話題を1本の記事にまとめる</option>
            </select>
            <button type="button" class="btn-approve" onclick="runAgyArticleWrite()">Step 2: agyで記事作成を自動実行</button>
            <button type="button" class="btn-sub" onclick="copyArticleWritePrompt()">プロンプトをコピー</button>
          </div>
        </div>

        <div id="yap-digest-stats" style="font-size:12px; color:var(--muted); margin:12px 0 8px;"></div>
        <div id="yap-digest-blocks" style="display:flex; flex-direction:column; gap:8px;"></div>
      </div>
    </section>
  </main>

  <div id="toast" class="toast"></div>

  <script>
    let articles = [];
    let reporters = [];
    let snsQueue = [];
    let xApiConfigured = false;
    let currentArt = null;

    function toast(msg) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.style.display = 'block';
      setTimeout(() => el.style.display = 'none', 2500);
    }

    async function streamPost(url, payload, logEl, statusEl, label) {
      if (logEl) {
        logEl.classList.remove('hidden');
        logEl.textContent = '⏳ ' + label + ' 開始...\\n';
      }
      if (statusEl) statusEl.textContent = '⏳ ' + label + ' (0秒経過)...';
      const resp = await fetch(url, { method: 'POST', body: JSON.stringify(payload) });
      if (!resp.body) {
        const d = await resp.json();
        if (logEl) logEl.textContent = d.log || '';
        return d;
      }
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let fullLog = '';
      let ok = false;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split(/\\r?\\n/);
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const ev = JSON.parse(line);
            if (ev.type === 'heartbeat') {
              if (statusEl) statusEl.textContent = '⏳ ' + label + ' (' + ev.elapsedSec + '秒経過)...';
            } else if (ev.type === 'log') {
              fullLog += ev.text;
              if (logEl) {
                logEl.textContent += ev.text;
                logEl.scrollTop = logEl.scrollHeight;
              }
            } else if (ev.type === 'done') {
              ok = Boolean(ev.ok);
              if (statusEl) statusEl.textContent = (ok ? '✅ 完了' : '❌ 失敗') + ' (' + ev.elapsedSec + '秒)';
              if (ev.stderr && logEl) {
                logEl.textContent += '\\n[stderr]\\n' + ev.stderr;
                logEl.scrollTop = logEl.scrollHeight;
              }
            }
          } catch {}
        }
      }
      return { ok, log: fullLog };
    }

    let yapLoaded = false;
    let snsLoaded = false;

    function switchTab(name, btn) {
      document.querySelectorAll('main > section').forEach(s => s.classList.add('hidden'));
      document.getElementById('tab-' + name).classList.remove('hidden');
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      btn.classList.add('active');
      if (name === 'yap' && !yapLoaded) {
        yapLoaded = true;
        loadExportedList();
      }
      if (name === 'sns' && !snsLoaded) {
        snsLoaded = true;
        loadSnsQueue();
      }
      if (name === 'deploy') {
        loadGitStatus();
      }
    }

    async function loadAll() {
      const [repRes, noteRes] = await Promise.all([
        fetch('/api/reporters').then(r => r.json()),
        fetch('/api/editorial-note').then(r => r.json()),
      ]);
      reporters = repRes;
      renderReporterOptions();
      renderReportersEditor();
      document.getElementById('en-title').value = noteRes.title || '編集手帳';
      document.getElementById('en-date').value = noteRes.updatedAt || '';
      document.getElementById('en-body').value = noteRes.body || '';
      await loadArticles();
    }

    async function loadArticles() {
      articles = await (await fetch('/api/articles')).json();
      const list = document.getElementById('article-list');
      list.innerHTML = '';
      articles.forEach(a => {
        const div = document.createElement('div');
        div.dataset.slug = a.slug;
        div.dataset.status = a.status;
        div.className = 'art-item' + (currentArt && currentArt.slug === a.slug && currentArt.status === a.status ? ' active' : '');
        const ytTag = a.data.youtubeId ? '<span style="font-size:10px;color:#555;margin-left:6px;">[' + a.data.youtubeId + ']</span>' : '';
        div.innerHTML = '<div><span class="badge ' + (a.status === 'draft' ? 'badge-draft' : 'badge-prod') + '">' + (a.status === 'draft' ? '下書き' : '公開') + '</span><small>' + (a.data.publishedAt || '') + '</small>' + ytTag + '</div><div style="font-size:13px;font-weight:700;margin-top:4px;">' + (a.data.title || a.slug) + '</div>';
        div.onclick = () => selectArticle(a);
        list.appendChild(div);
      });
      const prodSel = document.getElementById('sns-prod-select');
      if (prodSel) {
        prodSel.innerHTML = '';
        articles.filter(a => a.status === 'news').forEach(a => {
          const opt = document.createElement('option');
          opt.value = a.slug;
          opt.textContent = '[' + (a.data.publishedAt || '') + '] ' + (a.data.title || a.slug);
          prodSel.appendChild(opt);
        });
      }
      if (!currentArt && articles.length > 0) {
        selectArticle(articles[0]);
      }
    }

    function renderReporterOptions() {
      const sel = document.getElementById('ed-reporter');
      sel.innerHTML = '';
      reporters.forEach(r => {
        const opt = document.createElement('option');
        opt.value = r.id;
        opt.textContent = r.name + ' (' + r.id + ')';
        sel.appendChild(opt);
      });
    }

    function selectArticle(a) {
      currentArt = a;
      document.getElementById('editor-empty').classList.add('hidden');
      document.getElementById('editor-form').classList.remove('hidden');
      document.getElementById('ed-slug-label').textContent = '[' + a.status.toUpperCase() + '] ' + a.slug;
      document.getElementById('ed-preview-link').href = 'http://localhost:4321/news/' + a.slug;
      document.getElementById('ed-title').value = a.data.title || '';
      document.getElementById('ed-lead').value = a.data.lead || '';
      document.getElementById('ed-date').value = a.data.publishedAt || '';
      document.getElementById('ed-category').value = a.data.category || 'エンタメ・雑談';
      document.getElementById('ed-reporter').value = a.data.reporter || 'admin';
      document.getElementById('ed-member').value = a.data.targetMember || '';
      document.getElementById('ed-ytid').value = a.data.youtubeId || '';
      document.getElementById('ed-ytsec').value = a.data.youtubeStartSec || 0;
      document.getElementById('ed-ogfocus').value = a.data.ogFocus || 'right';
      document.getElementById('ed-ogstyle').value = a.data.ogStyle || 'auto';
      document.getElementById('ed-srctitle').value = a.data.sourceTitle || '';
      document.getElementById('ed-srcurl').value = a.data.sourceUrl || '';
      document.getElementById('ed-tags').value = (a.data.tags || []).join(', ');
      document.getElementById('ed-islead').checked = Boolean(a.data.isLead);
      document.getElementById('ed-body').value = a.body || '';
      document.getElementById('ed-og-img').src = 'http://localhost:4321/og/' + a.slug + '.png?t=' + Date.now();
      document.getElementById('btn-approve').style.display = a.status === 'draft' ? 'inline-block' : 'none';
      document.getElementById('btn-unpublish').style.display = a.status === 'news' ? 'inline-block' : 'none';
      reviseComments = [];
      pendingSelectionQuote = '';
      document.getElementById('revise-selection-box').classList.add('hidden');
      document.getElementById('revise-quote-comment').value = '';
      document.getElementById('ed-revise-prompt').value = '';
      document.getElementById('revise-status').textContent = '';
      document.getElementById('revise-log').classList.add('hidden');
      document.getElementById('revise-log').textContent = '';
      renderReviseComments();
      document.querySelectorAll('#article-list .art-item').forEach(el => {
        const isMatch = el.dataset.slug === a.slug && el.dataset.status === a.status;
        el.classList.toggle('active', isMatch);
      });
    }

    let pendingSelectionQuote = '';
    let reviseComments = [];

    function captureSelectionForRevise() {
      const bodyEl = document.getElementById('ed-body');
      const leadEl = document.getElementById('ed-lead');
      let selected = '';
      let sourceLabel = '本文';
      if (bodyEl && bodyEl.selectionStart !== bodyEl.selectionEnd) {
        selected = bodyEl.value.slice(bodyEl.selectionStart, bodyEl.selectionEnd).trim();
        sourceLabel = '本文';
      } else if (leadEl && leadEl.selectionStart !== leadEl.selectionEnd) {
        selected = leadEl.value.slice(leadEl.selectionStart, leadEl.selectionEnd).trim();
        sourceLabel = 'リード文';
      }
      if (!selected) {
        alert('先に「リード文」または「本文」内の修正したい箇所をドラッグで選択してください。');
        return;
      }
      pendingSelectionQuote = '[' + sourceLabel + '] ' + selected;
      document.getElementById('revise-quote-preview').textContent = pendingSelectionQuote;
      document.getElementById('revise-selection-box').classList.remove('hidden');
      document.getElementById('revise-quote-comment').focus();
    }

    function addReviseCommentItem() {
      const comment = (document.getElementById('revise-quote-comment')?.value || '').trim();
      if (!pendingSelectionQuote || !comment) {
        alert('選択箇所とコメントの両方を入力してください。');
        return;
      }
      reviseComments.push({ quote: pendingSelectionQuote, comment });
      pendingSelectionQuote = '';
      document.getElementById('revise-selection-box').classList.add('hidden');
      document.getElementById('revise-quote-comment').value = '';
      renderReviseComments();
    }

    function removeReviseComment(idx) {
      reviseComments.splice(idx, 1);
      renderReviseComments();
    }

    function renderReviseComments() {
      const wrap = document.getElementById('revise-comments-list');
      if (!wrap) return;
      wrap.innerHTML = '';
      reviseComments.forEach((c, idx) => {
        const div = document.createElement('div');
        div.style = 'display:flex; justify-content:space-between; align-items:flex-start; gap:8px; padding:6px 8px; background:#fff; border:1px solid var(--border); border-radius:4px; font-size:12px;';
        div.innerHTML =
          '<div style="flex:1;">' +
            '<div style="color:#92400e; background:#fef3c7; padding:2px 6px; border-radius:3px; margin-bottom:3px; white-space:pre-wrap;">' + c.quote.replace(/</g, '&lt;') + '</div>' +
            '<div><strong>指示:</strong> ' + c.comment.replace(/</g, '&lt;') + '</div>' +
          '</div>' +
          '<button type="button" class="btn-sub" style="padding:2px 6px; font-size:11px;" onclick="removeReviseComment(' + idx + ')">×</button>';
        wrap.appendChild(div);
      });
    }

    async function reviseArticleWithAgy() {
      if (!currentArt) return;
      const inlineComment = (document.getElementById('revise-quote-comment')?.value || '').trim();
      if (pendingSelectionQuote && inlineComment) {
        reviseComments.push({ quote: pendingSelectionQuote, comment: inlineComment });
        pendingSelectionQuote = '';
        document.getElementById('revise-selection-box').classList.add('hidden');
        document.getElementById('revise-quote-comment').value = '';
        renderReviseComments();
      }
      const freePrompt = (document.getElementById('ed-revise-prompt')?.value || '').trim();
      if (reviseComments.length === 0 && !freePrompt) {
        alert('選択箇所へのコメント、またはフリープロンプトを入力してください。');
        return;
      }
      const statusEl = document.getElementById('revise-status');
      const logEl = document.getElementById('revise-log');
      statusEl.textContent = '現在の編集内容を保存中...';

      // 先に現在の編集内容を保存
      await saveArticle({ preventDefault: () => {} });

      const targetSlug = currentArt.slug;
      const targetStatus = currentArt.status;
      const res = await streamPost(
        '/api/articles/agy-revise',
        { slug: targetSlug, status: targetStatus, comments: reviseComments, freePrompt },
        logEl,
        statusEl,
        'agy で記事を修正中'
      );

      if (res.ok) {
        toast('agy による修正が完了しました！');
        reviseComments = [];
        document.getElementById('ed-revise-prompt').value = '';
        renderReviseComments();
        await loadArticles();
        const updated = articles.find(a => a.slug === targetSlug && a.status === targetStatus);
        if (updated) selectArticle(updated);
      } else {
        alert('修正エラーが発生しました。ログ欄を確認してください。');
      }
    }

    async function saveArticle(e) {
      e.preventDefault();
      if (!currentArt) return;
      const payload = {
        slug: currentArt.slug,
        status: currentArt.status,
        data: {
          title: document.getElementById('ed-title').value,
          lead: document.getElementById('ed-lead').value,
          publishedAt: document.getElementById('ed-date').value,
          category: document.getElementById('ed-category').value,
          reporter: document.getElementById('ed-reporter').value,
          targetMember: document.getElementById('ed-member').value,
          youtubeId: document.getElementById('ed-ytid').value.trim(),
          youtubeStartSec: Number(document.getElementById('ed-ytsec').value || 0),
          ogFocus: document.getElementById('ed-ogfocus').value,
          ogStyle: document.getElementById('ed-ogstyle').value,
          sourceTitle: document.getElementById('ed-srctitle').value,
          sourceUrl: document.getElementById('ed-srcurl').value,
          tags: document.getElementById('ed-tags').value,
          isLead: document.getElementById('ed-islead').checked,
        },
        body: document.getElementById('ed-body').value,
      };
      await fetch('/api/articles/save', { method: 'POST', body: JSON.stringify(payload) });
      toast('保存しました');
      document.getElementById('ed-og-img').src = 'http://localhost:4321/og/' + currentArt.slug + '.png?t=' + Date.now();
      await loadArticles();
    }

    async function moveArticle(action) {
      if (!currentArt) return;
      const res = await (await fetch('/api/articles/move', { method: 'POST', body: JSON.stringify({ slug: currentArt.slug, from: currentArt.status, action }) })).json();
      currentArt.status = action === 'publish' ? 'news' : 'draft';
      if (action === 'publish' && res.snsItem) {
        toast('本番公開へ移動＆X告知ツイート案を作成しました');
        await loadSnsQueue();
      } else {
        toast(action === 'publish' ? '本番公開へ移動しました' : '下書きに戻しました');
      }
      selectArticle(currentArt);
    }

    async function deleteArticle() {
      if (!currentArt || !confirm('削除しますか？')) return;
      await fetch('/api/articles/delete', { method: 'POST', body: JSON.stringify({ slug: currentArt.slug, status: currentArt.status }) });
      currentArt = null;
      document.getElementById('editor-form').classList.add('hidden');
      document.getElementById('editor-empty').classList.remove('hidden');
      toast('削除しました');
      await loadArticles();
    }

    async function saveEditorial() {
      const payload = {
        title: document.getElementById('en-title').value,
        updatedAt: document.getElementById('en-date').value,
        author: 'admin',
        body: document.getElementById('en-body').value,
      };
      await fetch('/api/editorial-note', { method: 'POST', body: JSON.stringify(payload) });
      toast('編集手帳を保存しました');
    }

    function renderReportersEditor() {
      const wrap = document.getElementById('reporters-editor');
      wrap.innerHTML = '';
      reporters.forEach((r, idx) => {
        const box = document.createElement('div');
        box.style = 'border:1px solid var(--border); padding:12px; margin-bottom:10px; border-radius:4px;';
        box.innerHTML =
          '<div class="row2">' +
            '<div><label>ID</label><input value="' + (r.id||'') + '" onchange="reporters['+idx+'].id=this.value"/></div>' +
            '<div><label>表示名</label><input value="' + (r.name||'') + '" onchange="reporters['+idx+'].name=this.value"/></div>' +
          '</div>' +
          '<div class="row2">' +
            '<div><label>肩書</label><input value="' + (r.role||'') + '" onchange="reporters['+idx+'].role=this.value"/></div>' +
            '<div><label>アイコンURL (任意)</label><input value="' + (r.avatarUrl||'') + '" onchange="reporters['+idx+'].avatarUrl=this.value"/></div>' +
          '</div>' +
          '<label>プロフィール</label><input value="' + (r.bio||'') + '" onchange="reporters['+idx+'].bio=this.value"/>';
        wrap.appendChild(box);
      });
    }

    function addReporterRow() {
      reporters.push({ id: 'guest_' + (reporters.length + 1), name: 'ゲスト寄稿者', role: '特別寄稿', bio: '', badge: '寄', badgeColor: '#4b5563', avatarUrl: '', isGuest: true });
      renderReportersEditor();
    }

    async function saveReporters() {
      await fetch('/api/reporters', { method: 'POST', body: JSON.stringify(reporters) });
      renderReporterOptions();
      toast('記者データを保存しました');
    }

    async function runYapSync() {
      const logEl = document.getElementById('yap-log');
      logEl.classList.remove('hidden');
      logEl.textContent = '実行中...';
      const res = await (await fetch('/api/yap-sync', { method: 'POST' })).json();
      logEl.textContent = res.log || '';
      toast('YAP同期完了');
      await loadArticles();
      await loadExportedList();
    }

    let currentTopics = [];

    async function loadTopicsForSelected() {
      const videoId = document.getElementById('yap-select')?.value;
      const listEl = document.getElementById('yap-topics-list');
      if (!videoId || !listEl) return;
      const res = await (await fetch('/api/yap-topics/' + encodeURIComponent(videoId))).json();
      currentTopics = res.topics || [];
      renderTopicsList();
    }

    function renderTopicsList() {
      const listEl = document.getElementById('yap-topics-list');
      if (!listEl) return;
      listEl.innerHTML = '';
      if (currentTopics.length === 0) {
        listEl.innerHTML = '<span style="font-size:12px; color:var(--muted);">まだ話題リストが抽出されていません。「Step 1」ボタンでプロンプトをコピーし、agy に貼り付けて話題リストを作成してください。</span>';
        return;
      }
      currentTopics.forEach((t, idx) => {
        const isRec = Boolean(t.recommended);
        const row = document.createElement('label');
        row.style = 'display:flex; align-items:flex-start; gap:8px; padding:8px 10px; background:' + (isRec ? '#fffbeb' : '#fff') + '; border:1px solid ' + (isRec ? '#f59e0b' : 'var(--border)') + '; border-radius:4px; margin:0; cursor:pointer; color:var(--ink); font-weight:400;';
        row.innerHTML =
          '<input type="checkbox" class="yap-topic-chk" data-idx="' + idx + '"' + (isRec ? ' checked' : '') + ' style="width:auto; margin-top:4px;" />' +
          '<div style="flex:1;">' +
            '<div style="font-size:13px; font-weight:700;">' +
              (isRec ? '<span class="badge" style="background:#fef3c7; color:#92400e;">★おすすめ</span>' : '') +
              '<span class="badge" style="background:#e0e7ff; color:#1e3a8a;">' + (t.category || '話題') + '</span>' +
              '<span style="font-size:11px; color:var(--muted); margin-right:6px;">[' + (t.timestamp || '') + ']</span>' +
              (t.title || '').replace(/</g, '&lt;') +
            '</div>' +
            '<div style="font-size:12px; color:var(--muted); margin-top:2px;">' + (t.summary || '').replace(/</g, '&lt;') + '</div>' +
          '</div>';
        listEl.appendChild(row);
      });
    }

    function toggleAllTopics(checked) {
      document.querySelectorAll('.yap-topic-chk').forEach(el => { el.checked = checked; });
    }

    function selectRecommendedTopics() {
      document.querySelectorAll('.yap-topic-chk').forEach(el => {
        const t = currentTopics[Number(el.dataset.idx)];
        el.checked = Boolean(t && t.recommended);
      });
    }

    async function copyTextToClipboard(text, okMsg) {
      try {
        await navigator.clipboard.writeText(text);
        toast(okMsg);
      } catch {
        prompt('以下をコピーして agy に貼り付けてください:', text);
      }
    }

    function copyTopicExtractPrompt() {
      const videoId = document.getElementById('yap-select')?.value;
      if (!videoId) return;
      const msg =
        '.yap_cache/exported/' + videoId + '.json の timeline_digest と peak_scenes を通読し、記事化できそうな話題リストをすべて抽出して .yap_cache/topics/' + videoId + '.json に保存してください。\\n' +
        '各話題には id, title, timestamp, start_sec, category, summary, appeal, recommended (おすすめなら true / それ以外は false) を含めてください。';
      copyTextToClipboard(msg, 'Step 1: 話題抽出プロンプトをコピーしました！');
    }

    async function runAgyTopicExtract() {
      const videoId = document.getElementById('yap-select')?.value;
      if (!videoId) return;
      const logEl = document.getElementById('yap-log');
      const res = await streamPost('/api/yap-agy-topics', { videoId }, logEl, null, 'agy 話題抽出');
      toast(res.ok ? '話題リストの抽出が完了しました！' : '話題抽出に失敗しました');
      await loadTopicsForSelected();
    }

    async function runAgyArticleWrite() {
      const videoId = document.getElementById('yap-select')?.value;
      if (!videoId) return;
      const checked = Array.from(document.querySelectorAll('.yap-topic-chk:checked'))
        .map(el => currentTopics[Number(el.dataset.idx)])
        .filter(Boolean);
      const customPrompt = (document.getElementById('yap-custom-prompt')?.value || '').trim();
      if (checked.length === 0 && !customPrompt) {
        alert('話題を1つ以上チェックするか、任意プロンプトを入力してください。');
        return;
      }
      const mode = document.getElementById('yap-write-mode')?.value || 'separate';
      const logEl = document.getElementById('yap-log');
      const label = checked.length > 0 ? 'agy 記事執筆 (' + checked.length + '件)' : 'agy 任意プロンプト執筆';
      const res = await streamPost('/api/yap-agy-write', { videoId, topics: checked, mode, customPrompt }, logEl, null, label);
      toast(res.ok ? '記事ドラフトの作成が完了しました！' : '記事作成に失敗しました');
      await loadArticles();
    }

    function copyArticleWritePrompt() {
      const videoId = document.getElementById('yap-select')?.value;
      if (!videoId) return;
      const checked = Array.from(document.querySelectorAll('.yap-topic-chk:checked'))
        .map(el => currentTopics[Number(el.dataset.idx)])
        .filter(Boolean);
      const customPrompt = (document.getElementById('yap-custom-prompt')?.value || '').trim();
      if (checked.length === 0 && !customPrompt) {
        alert('話題を1つ以上チェックするか、任意プロンプトを入力してください。');
        return;
      }
      const mode = document.getElementById('yap-write-mode')?.value || 'separate';
      const parts = [
        '.yap_cache/exported/' + videoId + '.json と write-news-article スキル（Step 2）をもとに、新聞記事ドラフトを執筆してください。'
      ];
      if (checked.length > 0) {
        const topicLines = checked.map((t, i) =>
          (i + 1) + '. [' + (t.timestamp || '') + ' / start_sec:' + (t.start_sec || 0) + ' / ' + (t.category || '') + '] ' + t.title + ' — ' + (t.summary || '')
        ).join('\\n');
        parts.push('', '【選択した話題】', topicLines);
      }
      if (customPrompt) {
        parts.push('', '【追加指示・任意プロンプト】', customPrompt);
      }
      const modeInst = checked.length <= 1 || mode === 'combined'
        ? '必ず src/content/drafts/ 配下に .md ファイルとして保存してください（画面出力だけで終わらずファイル書き込みを実行すること）。'
        : '選択した話題ごとにそれぞれ独立した記事（計' + checked.length + '本）として、必ず src/content/drafts/ 配下に .md ファイルとして保存してください（画面出力だけで終わらずファイル書き込みを実行すること）。';
      parts.push('', '【出力形式】', modeInst);
      copyTextToClipboard(parts.join('\\n'), 'Step 2: 記事作成プロンプトをコピーしました！');
    }

    async function loadSnsQueue() {
      const res = await (await fetch('/api/sns-queue')).json();
      snsQueue = res.items || [];
      xApiConfigured = Boolean(res.xApiConfigured);
      const statusEl = document.getElementById('sns-api-status');
      if (statusEl) {
        statusEl.textContent = xApiConfigured
          ? 'X API接続: 有効（Studioから直接投稿できます）'
          : 'X API環境変数未設定（Web Intentで投稿画面を開いて手動投稿できます）';
      }
      renderSnsQueue();
    }

    function renderSnsQueue() {
      const wrap = document.getElementById('sns-queue-list');
      if (!wrap) return;
      const filter = document.getElementById('sns-filter')?.value || 'pending';
      const items = filter === 'all' ? snsQueue : snsQueue.filter(i => i.status === filter);
      wrap.innerHTML = '';
      if (items.length === 0) {
        wrap.innerHTML = '<div style="color:var(--muted); font-size:13px;">該当するSNS投稿案はありません。</div>';
        return;
      }
      items.forEach(item => {
        const card = document.createElement('div');
        card.style = 'border:1px solid var(--border); border-radius:6px; padding:14px; background:#fff;';
        const badgeStyle = item.status === 'posted' ? 'background:#dcfce7;color:#166534;' : item.status === 'skipped' ? 'background:#e5e7eb;color:#374151;' : 'background:#fef3c7;color:#92400e;';
        const badgeText = item.status === 'posted' ? '投稿済み' : item.status === 'skipped' ? 'スキップ' : '未投稿';
        const patBtns = (item.patterns || []).map((p, idx) =>
          '<button type="button" class="btn-sub" style="padding:4px 8px;font-size:11px;" onclick="applySnsPattern(\\'' + item.id + '\\',' + idx + ')">' + p.label + '</button>'
        ).join('');
        card.innerHTML =
          '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">' +
            '<div><span class="badge" style="' + badgeStyle + '">' + badgeText + '</span><strong style="font-size:14px;">' + (item.title || item.slug).replace(/</g, '&lt;') + '</strong></div>' +
            '<span style="font-size:11px;color:var(--muted);">slug: ' + item.slug + '</span>' +
          '</div>' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;">' + patBtns + '</div>' +
          '<textarea id="sns-txt-' + item.id + '" style="min-height:96px;font-size:13px;" oninput="updateSnsCount(\\'' + item.id + '\\')">' + (item.text || '').replace(/</g, '&lt;') + '</textarea>' +
          '<div style="display:flex;justify-content:space-between;align-items:center;font-size:11px;color:var(--muted);margin:4px 0 10px;">' +
            '<span id="sns-cnt-' + item.id + '">文字数: ' + (item.text || '').length + '</span>' +
            '<span id="sns-urlchk-' + item.id + '">本番URL: <a href="' + item.url + '" target="_blank">' + item.url + '</a></span>' +
          '</div>' +
          '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">' +
            '<button type="button" class="btn-sub" onclick="checkSnsUrl(\\'' + item.id + '\\', \\'' + item.slug + '\\')">本番URL疎通確認</button>' +
            '<button type="button" class="btn-primary" onclick="agyRegenSns(\\'' + item.id + '\\', \\'' + item.slug + '\\')">agyでツイート案を再生成</button>' +
            '<button type="button" class="btn-primary" onclick="saveSnsItem(\\'' + item.id + '\\')">文面保存</button>' +
            '<button type="button" class="btn-approve" onclick="openSnsIntent(\\'' + item.id + '\\')">X投稿画面を開く ↗</button>' +
            (xApiConfigured ? '<button type="button" class="btn-approve" onclick="postSnsItem(\\'' + item.id + '\\')">X APIで直接投稿</button>' : '') +
            '<button type="button" class="btn-warn" onclick="setSnsStatus(\\'' + item.id + '\\', \\'posted\\')">投稿済みにする</button>' +
            '<button type="button" class="btn-sub" onclick="setSnsStatus(\\'' + item.id + '\\', \\'skipped\\')">スキップ</button>' +
            '<button type="button" class="btn-danger" onclick="deleteSnsItem(\\'' + item.id + '\\')">削除</button>' +
          '</div>' +
          (item.postUrl ? '<div style="margin-top:8px;font-size:12px;">投稿URL: <a href="' + item.postUrl + '" target="_blank">' + item.postUrl + '</a></div>' : '');
        wrap.appendChild(card);
      });
    }

    function updateSnsCount(id) {
      const ta = document.getElementById('sns-txt-' + id);
      const cnt = document.getElementById('sns-cnt-' + id);
      if (ta && cnt) cnt.textContent = '文字数: ' + ta.value.length;
    }

    function applySnsPattern(id, idx) {
      const item = snsQueue.find(i => i.id === id);
      const ta = document.getElementById('sns-txt-' + id);
      if (item && item.patterns && item.patterns[idx] && ta) {
        ta.value = item.patterns[idx].text;
        updateSnsCount(id);
      }
    }

    async function generateSnsFromArticle() {
      const slug = document.getElementById('sns-prod-select').value;
      if (!slug) return;
      await fetch('/api/sns-queue/generate', { method: 'POST', body: JSON.stringify({ slug }) });
      toast('ツイート案を作成しました');
      await loadSnsQueue();
    }

    async function agyRegenSns(id, slug) {
      const logEl = document.getElementById('sns-log');
      const res = await streamPost('/api/sns-queue/agy-generate', { id, slug }, logEl, null, 'agy ツイート案生成');
      toast(res.ok ? 'agyでツイート案を更新しました！' : 'agy生成に失敗しました');
      await loadSnsQueue();
    }

    async function saveSnsItem(id) {
      const ta = document.getElementById('sns-txt-' + id);
      if (!ta) return;
      await fetch('/api/sns-queue/save', { method: 'POST', body: JSON.stringify({ id, text: ta.value }) });
      toast('ツイート文面を保存しました');
      await loadSnsQueue();
    }

    async function setSnsStatus(id, status) {
      const ta = document.getElementById('sns-txt-' + id);
      await fetch('/api/sns-queue/save', { method: 'POST', body: JSON.stringify({ id, text: ta ? ta.value : undefined, status }) });
      toast('ステータスを更新しました');
      await loadSnsQueue();
    }

    async function checkSnsUrl(id, slug) {
      const el = document.getElementById('sns-urlchk-' + id);
      if (el) el.textContent = '確認中...';
      const res = await (await fetch('/api/sns-queue/check-url', { method: 'POST', body: JSON.stringify({ slug }) })).json();
      if (el) {
        el.innerHTML = res.ok
          ? '<span style="color:#15803d;font-weight:700;">✓ 公開済み (HTTP ' + res.status + ')</span> ' + res.url
          : '<span style="color:#8b1e24;font-weight:700;">✕ 未反映/エラー (HTTP ' + res.status + ')</span> ' + res.url;
      }
    }

    function openSnsIntent(id) {
      const ta = document.getElementById('sns-txt-' + id);
      const text = ta ? ta.value : '';
      window.open('https://twitter.com/intent/tweet?text=' + encodeURIComponent(text), '_blank', 'noopener');
    }

    async function postSnsItem(id) {
      const ta = document.getElementById('sns-txt-' + id);
      if (!confirm('この内容でXに自動投稿しますか？')) return;
      const res = await (await fetch('/api/sns-queue/post', { method: 'POST', body: JSON.stringify({ id, text: ta ? ta.value : '' }) })).json();
      if (res.ok) {
        toast('Xへ投稿しました！');
        await loadSnsQueue();
      } else {
        alert('投稿失敗: ' + (res.error || '不明なエラー'));
      }
    }

    async function deleteSnsItem(id) {
      if (!confirm('このツイート案を削除しますか？')) return;
      await fetch('/api/sns-queue/delete', { method: 'POST', body: JSON.stringify({ id }) });
      toast('削除しました');
      await loadSnsQueue();
    }

    async function loadExportedList() {
      const list = await (await fetch('/api/yap-exported')).json();
      const sel = document.getElementById('yap-select');
      sel.innerHTML = '';
      list.forEach(item => {
        const opt = document.createElement('option');
        opt.value = item.video_id;
        opt.textContent = '[' + item.stream_date + '] ' + item.channel_display_name + ' - ' + item.title + ' (blocks:' + item.blocks_count + ')';
        sel.appendChild(opt);
      });
      if (list.length > 0) {
        const firstWithBlocks = list.find(x => x.blocks_count > 0) || list[0];
        sel.value = firstWithBlocks.video_id;
        await loadTimelineDigest(firstWithBlocks.video_id);
      }
    }

    async function loadTimelineDigest(videoId) {
      if (!videoId) return;
      await loadTopicsForSelected();
      const d = await (await fetch('/api/yap-exported/' + encodeURIComponent(videoId))).json();
      const statsEl = document.getElementById('yap-digest-stats');
      const blocksEl = document.getElementById('yap-digest-blocks');
      blocksEl.innerHTML = '';
      const td = d.timeline_digest;
      if (!td) {
        statsEl.textContent = 'この中間JSONには timeline_digest が含まれていません（再エクスポートしてください）。';
        return;
      }
      const st = td.stats || {};
      statsEl.innerHTML = '<strong>' + (d.video_meta?.title || '') + '</strong><br>' +
        '圧縮統計: ' + (st.input_segments || 0) + 'セグメント → ' + (td.blocks?.length || 0) + 'ブロック (' + td.block_seconds + '秒単位) / ' +
        '削減率: ' + (st.reduction_ratio || 0) + '%';

      const blocks = td.blocks || [];
      const renderBlock = (b) => {
        const card = document.createElement('div');
        card.style = 'padding:10px 12px; border:1px solid ' + (b.is_peak ? '#8b1e24' : '#d4d0c8') + '; background:' + (b.is_peak ? '#fef2f2' : '#faf9f6') + '; border-left:4px solid ' + (b.is_peak ? '#8b1e24' : '#1c2e4a') + '; border-radius:4px;';
        const wordsHtml = (b.peak_words && b.peak_words.length)
          ? '<span style="font-size:11px; color:#8b1e24; font-weight:700; margin-left:8px;">★盛り上がり: ' + b.peak_words.join(', ') + '</span>'
          : '';
        card.innerHTML = '<div style="font-size:12px; font-weight:700; color:#1c2e4a; margin-bottom:4px;">[' + b.timestamp + ']' + wordsHtml + '</div>' +
          '<div style="font-size:13px; color:#1a1a1a; white-space:pre-wrap;">' + (b.text || '').replace(/</g, '&lt;') + '</div>';
        return card;
      };
      const INITIAL_LIMIT = 30;
      blocks.slice(0, INITIAL_LIMIT).forEach(b => blocksEl.appendChild(renderBlock(b)));
      if (blocks.length > INITIAL_LIMIT) {
        const moreBtn = document.createElement('button');
        moreBtn.type = 'button';
        moreBtn.className = 'btn-sub';
        moreBtn.textContent = '残りのタイムラインを表示 (' + (blocks.length - INITIAL_LIMIT) + '件)';
        moreBtn.onclick = () => {
          moreBtn.remove();
          blocks.slice(INITIAL_LIMIT).forEach(b => blocksEl.appendChild(renderBlock(b)));
        };
        blocksEl.appendChild(moreBtn);
      }
    }

    let deployFiles = [];

    async function loadGitStatus() {
      const res = await (await fetch('/api/git/status')).json();
      deployFiles = res.files || [];
      renderDeployFiles();
      const unpushedEl = document.getElementById('deploy-unpushed');
      if (unpushedEl) {
        unpushedEl.innerHTML = (res.unpushed && res.unpushed.length > 0)
          ? res.unpushed.map(line => '<div><code>' + line.replace(/</g, '&lt;') + '</code></div>').join('')
          : '未プッシュのコミットはありません。';
      }
    }

    function renderDeployFiles() {
      const wrap = document.getElementById('deploy-files-list');
      if (!wrap) return;
      wrap.innerHTML = '';
      if (deployFiles.length === 0) {
        wrap.innerHTML = '<span style="color:var(--muted);">未コミットの変更はありません。</span>';
        return;
      }
      deployFiles.forEach((f, idx) => {
        const isNoise = f.path.startsWith('logs/') || f.path.includes('__pycache__/');
        const defaultChecked = !isNoise;
        const row = document.createElement('label');
        row.style = 'display:flex; align-items:center; gap:8px; margin:0; font-weight:400; color:var(--ink); cursor:pointer;';
        row.innerHTML =
          '<input type="checkbox" class="deploy-file-chk" data-idx="' + idx + '"' + (defaultChecked ? ' checked' : '') + ' style="width:auto;" />' +
          '<span class="badge" style="background:#e5e7eb;color:#111;">' + f.code + '</span>' +
          '<code>' + f.path.replace(/</g, '&lt;') + '</code>';
        wrap.appendChild(row);
      });
    }

    function selectDeployPreset(preset) {
      document.querySelectorAll('.deploy-file-chk').forEach(el => {
        const f = deployFiles[Number(el.dataset.idx)];
        if (!f) return;
        if (preset === 'none') el.checked = false;
        else if (preset === 'all') el.checked = !(f.path.startsWith('logs/') || f.path.includes('__pycache__/'));
        else if (preset === 'articles') {
          el.checked = f.path.startsWith('src/content/news/') || f.path === 'src/data/sns_queue.json';
        }
      });
    }

    async function runGitDeploy() {
      const selectedFiles = Array.from(document.querySelectorAll('.deploy-file-chk:checked'))
        .map(el => deployFiles[Number(el.dataset.idx)]?.path)
        .filter(Boolean);
      const message = (document.getElementById('deploy-msg')?.value || '').trim() || 'feat: publish news articles';
      const runBuild = Boolean(document.getElementById('deploy-run-build')?.checked);
      const logEl = document.getElementById('deploy-log');
      logEl.classList.remove('hidden');
      logEl.textContent = 'デプロイ処理を実行中...（ビルド＋コミット＋プッシュ）';

      const res = await (await fetch('/api/git/deploy', {
        method: 'POST',
        body: JSON.stringify({ files: selectedFiles, message, runBuild }),
      })).json();
      logEl.textContent = res.log || '';
      toast(res.ok ? '本番デプロイ（git push）が完了しました！' : 'デプロイ処理でエラーが発生しました');
      await loadGitStatus();
    }

    loadAll();
    if (location.search.includes('tab=yap')) {
      const btn = document.querySelectorAll('.tab')[5];
      if (btn) switchTab('yap', btn);
    }
  </script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://localhost:${PORT}`);

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML_UI);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/articles') {
    const drafts = listArticles(DRAFTS_DIR, 'draft');
    const news = listArticles(NEWS_DIR, 'news');
    sendJson(res, 200, [...drafts, ...news]);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/articles/save') {
    const body = await readBody(req);
    const dir = body.status === 'news' ? NEWS_DIR : DRAFTS_DIR;
    const filePath = path.join(dir, `${path.basename(body.slug)}.md`);
    fs.writeFileSync(filePath, serializeMarkdown(body.data, body.body), 'utf8');
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/articles/move') {
    const body = await readBody(req);
    const safeSlug = path.basename(body.slug);
    const src = path.join(body.from === 'news' ? NEWS_DIR : DRAFTS_DIR, `${safeSlug}.md`);
    const dst = path.join(body.action === 'publish' ? NEWS_DIR : DRAFTS_DIR, `${safeSlug}.md`);
    if (fs.existsSync(src)) fs.renameSync(src, dst);
    let snsItem = null;
    if (body.action === 'publish' && fs.existsSync(dst)) {
      const raw = fs.readFileSync(dst, 'utf8');
      const { data } = parseFrontmatter(raw);
      snsItem = enqueueSnsForArticle(safeSlug, data);
      generateSnsViaAgy(safeSlug, snsItem.id).catch(() => {});
    }
    sendJson(res, 200, { ok: true, snsItem });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/articles/delete') {
    const body = await readBody(req);
    const safeSlug = path.basename(body.slug);
    const target = path.join(body.status === 'news' ? NEWS_DIR : DRAFTS_DIR, `${safeSlug}.md`);
    if (fs.existsSync(target)) fs.unlinkSync(target);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/articles/agy-revise') {
    const body = await readBody(req);
    const safeSlug = path.basename(String(body.slug || ''));
    const relDir = body.status === 'news' ? 'src/content/news' : 'src/content/drafts';
    const relPath = `${relDir}/${safeSlug}.md`;
    const absPath = path.join(ROOT, relPath);
    if (!fs.existsSync(absPath)) {
      sendJson(res, 404, { ok: false, log: '記事ファイルが見つかりません: ' + relPath });
      return;
    }
    const comments = Array.isArray(body.comments) ? body.comments : [];
    const freePrompt = String(body.freePrompt || '').trim();
    const parts = [
      `記事ファイル ${relPath} を読み込み、以下の修正指示に従って内容を修正し、同じファイル ${relPath} を直接上書き保存してください。`,
      'フロントマターのスキーマ（src/content.config.ts）や編集ポリシー（.agents/rules/editorial-policy.md）は厳守してください。',
    ];
    if (comments.length > 0) {
      parts.push('', '【箇所指定の修正コメント】');
      comments.forEach((c, i) => {
        parts.push(`${i + 1}. 対象箇所: ${c.quote}\n   修正指示: ${c.comment}`);
      });
    }
    if (freePrompt) {
      parts.push('', '【全体へのフリープロンプト】', freePrompt);
    }
    await streamAgyResponse(res, parts.join('\n'));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/git/status') {
    const st = await runShellCmd('git', ['status', '--porcelain']);
    const unpushedRes = await runShellCmd('git', ['log', 'origin/main..HEAD', '--oneline']);
    const files = st.stdout
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => ({
        code: line.slice(0, 2).trim() || 'M',
        path: line.slice(3).trim().replace(/^"|"$/g, ''),
      }));
    const unpushed = unpushedRes.stdout.split(/\r?\n/).filter(Boolean);
    sendJson(res, 200, { ok: st.ok, files, unpushed });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/git/deploy') {
    const body = await readBody(req);
    const files = Array.isArray(body.files) ? body.files.map(String).filter(Boolean) : [];
    const message = String(body.message || 'feat: publish news articles').trim();
    const runBuild = body.runBuild !== false;
    const logs = [];

    if (runBuild) {
      const b = await runShellCmd('npm', ['run', 'build'], true);
      logs.push(`[npm run build]\n${b.stdout}${b.stderr}`);
      if (!b.ok) {
        sendJson(res, 200, { ok: false, log: logs.join('\n\n') });
        return;
      }
    }

    if (files.length > 0) {
      const addRes = await runShellCmd('git', ['add', '--', ...files]);
      logs.push(`[git add]\n${addRes.stdout}${addRes.stderr || 'OK (' + files.length + ' file(s))'}`);
      if (!addRes.ok) {
        sendJson(res, 200, { ok: false, log: logs.join('\n\n') });
        return;
      }
      const commitRes = await runShellCmd('git', ['commit', '-m', message]);
      logs.push(`[git commit]\n${commitRes.stdout}${commitRes.stderr}`);
      if (!commitRes.ok && !/nothing to commit/i.test(commitRes.stdout + commitRes.stderr)) {
        sendJson(res, 200, { ok: false, log: logs.join('\n\n') });
        return;
      }
    }

    const pushRes = await runShellCmd('git', ['push', 'origin', 'main']);
    logs.push(`[git push origin main]\n${pushRes.stdout}${pushRes.stderr}`);
    sendJson(res, 200, { ok: pushRes.ok, log: logs.join('\n\n') });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/reporters') {
    sendJson(res, 200, readJson(REPORTERS_PATH, []));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/reporters') {
    const body = await readBody(req);
    fs.writeFileSync(REPORTERS_PATH, JSON.stringify(body, null, 2) + '\n', 'utf8');
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/editorial-note') {
    sendJson(res, 200, readJson(EDITORIAL_NOTE_PATH, {}));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/editorial-note') {
    const body = await readBody(req);
    fs.writeFileSync(EDITORIAL_NOTE_PATH, JSON.stringify(body, null, 2) + '\n', 'utf8');
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/yap-exported') {
    const files = fs.existsSync(YAP_EXPORT_DIR)
      ? fs.readdirSync(YAP_EXPORT_DIR).filter((f) => f.endsWith('.json'))
      : [];
    const items = files.map((f) => {
      const d = readJson(path.join(YAP_EXPORT_DIR, f), {});
      const m = d.video_meta || {};
      const td = d.timeline_digest || {};
      return {
        video_id: m.video_id || f.replace(/\.json$/, ''),
        stream_date: m.stream_date || '',
        channel_display_name: m.channel_display_name || '',
        title: m.title || '',
        blocks_count: (td.blocks || []).length,
      };
    }).sort((a, b) => String(b.stream_date).localeCompare(String(a.stream_date)));
    sendJson(res, 200, items);
    return;
  }

  if (req.method === 'GET' && url.pathname.startsWith('/api/yap-exported/')) {
    const vid = path.basename(url.pathname.slice('/api/yap-exported/'.length));
    const p = path.join(YAP_EXPORT_DIR, `${vid}.json`);
    if (!fs.existsSync(p)) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    sendJson(res, 200, readJson(p, {}));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/yap-sync') {
    const r1 = await runPy(YAP_EXPORT_SCRIPT, ['--latest', '10']);
    sendJson(res, 200, {
      ok: r1.ok,
      log: `[Export]\n${r1.stdout}${r1.stderr}`,
    });
    return;
  }

  if (req.method === 'GET' && url.pathname.startsWith('/api/yap-topics/')) {
    const vid = path.basename(url.pathname.slice('/api/yap-topics/'.length));
    const p = path.join(YAP_TOPICS_DIR, `${vid}.json`);
    sendJson(res, 200, readJson(p, { video_id: vid, topics: [] }));
    return;
  }

  if (req.method === 'POST' && url.pathname.startsWith('/api/yap-topics/')) {
    const vid = path.basename(url.pathname.slice('/api/yap-topics/'.length));
    const body = await readBody(req);
    const p = path.join(YAP_TOPICS_DIR, `${vid}.json`);
    const payload = { video_id: vid, updated_at: new Date().toISOString(), topics: body.topics || [] };
    fs.writeFileSync(p, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    sendJson(res, 200, { ok: true, data: payload });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/yap-agy-topics') {
    const body = await readBody(req);
    const vid = path.basename(String(body.videoId || ''));
    const prompt = [
      `.yap_cache/exported/${vid}.json の timeline_digest と peak_scenes を通読し、記事化できそうな話題リストをすべて抽出して .yap_cache/topics/${vid}.json に保存してください。`,
      '各話題には id, title, timestamp, start_sec, category, summary, appeal, recommended (記事化をおすすめする重要・面白い話題なら true / それ以外は false) を含めてください。',
      'write-news-article スキル（Step 1）のJSON形式に厳密に従ってください。',
    ].join('\n');
    await streamAgyResponse(res, prompt);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/yap-agy-write') {
    const body = await readBody(req);
    const vid = path.basename(String(body.videoId || ''));
    const topics = Array.isArray(body.topics) ? body.topics : [];
    const customPrompt = String(body.customPrompt || '').trim();
    if (topics.length === 0 && !customPrompt) {
      sendJson(res, 400, { ok: false, log: '話題または任意プロンプトを指定してください。' });
      return;
    }
    const mode = body.mode === 'combined' ? 'combined' : 'separate';
    const promptParts = [
      `.yap_cache/exported/${vid}.json と write-news-article スキル（Step 2）をもとに、新聞記事ドラフトを執筆してください。`,
    ];
    if (topics.length > 0) {
      const topicLines = topics.map((t, i) =>
        `${i + 1}. [${t.timestamp || ''} / start_sec:${t.start_sec || 0} / ${t.category || ''}] ${t.title || ''} — ${t.summary || ''}`
      ).join('\n');
      promptParts.push('', '【選択した話題】', topicLines);
    }
    if (customPrompt) {
      promptParts.push('', '【追加指示・任意プロンプト】', customPrompt);
    }
    const modeInst = topics.length <= 1 || mode === 'combined'
      ? '必ず src/content/drafts/ 配下に .md ファイルとして保存してください（画面出力だけで終わらずファイル書き込みを実行すること）。'
      : `選択した話題ごとにそれぞれ独立した記事（計${topics.length}本）として、必ず src/content/drafts/ 配下に .md ファイルとして保存してください（画面出力だけで終わらずファイル書き込みを実行すること）。`;
    promptParts.push('', '【出力形式】', modeInst);
    await streamAgyResponse(res, promptParts.join('\n'));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/yap-generate-drafts') {
    const body = await readBody(req);
    const args = ['--variants', String(Number(body.variants || 3))];
    if (body.videoId) args.push('--video-id', String(body.videoId));
    if (body.force) args.push('--force');
    const r = await runPy(YNP_IMPORT_SCRIPT, args);
    sendJson(res, 200, { ok: r.ok, log: `${r.stdout}${r.stderr}` });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/sns-queue') {
    const items = readJson(SNS_QUEUE_PATH, []);
    sendJson(res, 200, { items, xApiConfigured: Boolean(getXApiConfig()) });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/sns-queue/generate') {
    const body = await readBody(req);
    const safeSlug = path.basename(String(body.slug || ''));
    const prodPath = path.join(NEWS_DIR, `${safeSlug}.md`);
    if (!fs.existsSync(prodPath)) {
      sendJson(res, 404, { ok: false, error: '記事が見つかりません' });
      return;
    }
    const { data } = parseFrontmatter(fs.readFileSync(prodPath, 'utf8'));
    const item = enqueueSnsForArticle(safeSlug, data);
    sendJson(res, 200, { ok: true, item });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/sns-queue/agy-generate') {
    const body = await readBody(req);
    const prompt = buildSnsAgyPrompt(body.slug, body.id);
    if (!prompt) {
      sendJson(res, 404, { ok: false, log: '公開記事が見つかりません' });
      return;
    }
    await streamAgyResponse(res, prompt);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/sns-queue/save') {
    const body = await readBody(req);
    const queue = readJson(SNS_QUEUE_PATH, []);
    const item = queue.find((i) => i.id === body.id);
    if (!item) {
      sendJson(res, 404, { ok: false });
      return;
    }
    if (body.text !== undefined) item.text = String(body.text);
    if (body.status !== undefined) {
      item.status = String(body.status);
      if (item.status === 'posted' && !item.postedAt) item.postedAt = new Date().toISOString();
    }
    if (body.postUrl !== undefined) item.postUrl = String(body.postUrl);
    fs.writeFileSync(SNS_QUEUE_PATH, JSON.stringify(queue, null, 2) + '\n', 'utf8');
    sendJson(res, 200, { ok: true, item });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/sns-queue/check-url') {
    const body = await readBody(req);
    const safeSlug = path.basename(String(body.slug || ''));
    const targetUrl = `${SITE_BASE_URL}/news/${encodeURIComponent(safeSlug)}`;
    try {
      const resp = await fetch(targetUrl, { method: 'HEAD' });
      sendJson(res, 200, { ok: resp.ok, status: resp.status, url: targetUrl });
    } catch {
      sendJson(res, 200, { ok: false, status: 0, url: targetUrl });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/sns-queue/post') {
    const body = await readBody(req);
    const queue = readJson(SNS_QUEUE_PATH, []);
    const item = queue.find((i) => i.id === body.id);
    if (!item) {
      sendJson(res, 404, { ok: false, error: '対象が見つかりません' });
      return;
    }
    const text = String(body.text || item.text || '').trim();
    const posted = await postToXApi(text);
    if (!posted.ok) {
      sendJson(res, 400, posted);
      return;
    }
    item.text = text;
    item.status = 'posted';
    item.postedAt = new Date().toISOString();
    item.postUrl = posted.postUrl || '';
    fs.writeFileSync(SNS_QUEUE_PATH, JSON.stringify(queue, null, 2) + '\n', 'utf8');
    sendJson(res, 200, { ok: true, item });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/sns-queue/delete') {
    const body = await readBody(req);
    const queue = readJson(SNS_QUEUE_PATH, []).filter((i) => i.id !== body.id);
    fs.writeFileSync(SNS_QUEUE_PATH, JSON.stringify(queue, null, 2) + '\n', 'utf8');
    sendJson(res, 200, { ok: true });
    return;
  }

  res.writeHead(404);
  res.end('Not Found');
});

server.listen(PORT, () => {
  console.log(`Editorial Studio running at http://localhost:${PORT}`);
});
