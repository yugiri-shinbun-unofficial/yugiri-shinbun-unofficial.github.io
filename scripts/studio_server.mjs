/**
 * ゆうぎり非公式新聞部 ローカル編集部スタジオ (dev/stg管理画面)
 * 本番ビルド(dist/)には一切含まれないローカル専用ツール。
 * 起動: npm run studio (http://localhost:4325)
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

const PORT = 4325;
const ROOT = process.cwd();
const DRAFTS_DIR = path.join(ROOT, 'src', 'content', 'drafts');
const NEWS_DIR = path.join(ROOT, 'src', 'content', 'news');
const REPORTERS_PATH = path.join(ROOT, 'src', 'data', 'reporters.json');
const EDITORIAL_NOTE_PATH = path.join(ROOT, 'src', 'data', 'editorial_note.json');
const YAP_EXPORT_DIR = path.join(ROOT, '.yap_cache', 'exported');
const YAP_EXPORT_SCRIPT = 'c:\\Users\\htlab\\dev\\yg_analyze_portal\\tools\\export_for_newsportal.py';
const YNP_IMPORT_SCRIPT = path.join(ROOT, 'scripts', 'import_from_yap.py');

fs.mkdirSync(DRAFTS_DIR, { recursive: true });
fs.mkdirSync(NEWS_DIR, { recursive: true });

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

const HTML_UI = `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>ゆうぎり非公式新聞部｜編集部スタジオ (DEV)</title>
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
    <h1>ゆうぎり非公式新聞部｜編集部スタジオ (DEV / STG)</h1>
    <div style="font-size:12px; color:#ccc;">プレビュー先: <a href="http://localhost:4321" target="_blank" style="color:#93c5fd;">http://localhost:4321</a></div>
  </header>

  <div class="tabs">
    <button class="tab active" onclick="switchTab('articles', this)">記事編集・承認</button>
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
                <option value="虚構コラム">虚構コラム</option>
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
        <button class="btn-primary" onclick="runYapSync()">最新5件をエクスポート＆ドラフト取り込み</button>
        <button class="btn-sub" onclick="loadExportedList()">エクスポート一覧を更新</button>
      </div>
      <pre id="yap-log" class="hidden" style="margin-bottom:14px; background:#111; color:#e5e5e5; padding:12px; border-radius:4px; font-size:12px; white-space:pre-wrap;"></pre>

      <div style="border-top:2px solid var(--border); padding-top:14px;">
        <label>エクスポート済み配信を選択 (.yap_cache/exported/*.json)</label>
        <select id="yap-select" onchange="loadTimelineDigest(this.value)"></select>
        <div id="yap-digest-stats" style="font-size:12px; color:var(--muted); margin:10px 0;"></div>
        <div id="yap-digest-blocks" style="display:flex; flex-direction:column; gap:8px;"></div>
      </div>
    </section>
  </main>

  <div id="toast" class="toast"></div>

  <script>
    let articles = [];
    let reporters = [];
    let currentArt = null;

    function toast(msg) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.style.display = 'block';
      setTimeout(() => el.style.display = 'none', 2500);
    }

    function switchTab(name, btn) {
      document.querySelectorAll('main > section').forEach(s => s.classList.add('hidden'));
      document.getElementById('tab-' + name).classList.remove('hidden');
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      btn.classList.add('active');
    }

    async function loadAll() {
      reporters = await (await fetch('/api/reporters')).json();
      renderReporterOptions();
      renderReportersEditor();
      const note = await (await fetch('/api/editorial-note')).json();
      document.getElementById('en-title').value = note.title || '編集手帳';
      document.getElementById('en-date').value = note.updatedAt || '';
      document.getElementById('en-body').value = note.body || '';
      await loadArticles();
    }

    async function loadArticles() {
      articles = await (await fetch('/api/articles')).json();
      const list = document.getElementById('article-list');
      list.innerHTML = '';
      articles.forEach(a => {
        const div = document.createElement('div');
        div.className = 'art-item' + (currentArt && currentArt.slug === a.slug && currentArt.status === a.status ? ' active' : '');
        div.innerHTML = '<div><span class="badge ' + (a.status === 'draft' ? 'badge-draft' : 'badge-prod') + '">' + (a.status === 'draft' ? '下書き' : '公開') + '</span><small>' + (a.data.publishedAt || '') + '</small></div><div style="font-size:13px;font-weight:700;margin-top:4px;">' + (a.data.title || a.slug) + '</div>';
        div.onclick = () => selectArticle(a);
        list.appendChild(div);
      });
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
      loadArticles();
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
      await fetch('/api/articles/move', { method: 'POST', body: JSON.stringify({ slug: currentArt.slug, from: currentArt.status, action }) });
      currentArt.status = action === 'publish' ? 'news' : 'draft';
      toast(action === 'publish' ? '本番公開へ移動しました' : '下書きに戻しました');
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

      (td.blocks || []).forEach(b => {
        const card = document.createElement('div');
        card.style = 'padding:10px 12px; border:1px solid ' + (b.is_peak ? '#8b1e24' : '#d4d0c8') + '; background:' + (b.is_peak ? '#fef2f2' : '#faf9f6') + '; border-left:4px solid ' + (b.is_peak ? '#8b1e24' : '#1c2e4a') + '; border-radius:4px;';
        const wordsHtml = (b.peak_words && b.peak_words.length)
          ? '<span style="font-size:11px; color:#8b1e24; font-weight:700; margin-left:8px;">★盛り上がり: ' + b.peak_words.join(', ') + '</span>'
          : '';
        card.innerHTML = '<div style="font-size:12px; font-weight:700; color:#1c2e4a; margin-bottom:4px;">[' + b.timestamp + ']' + wordsHtml + '</div>' +
          '<div style="font-size:13px; color:#1a1a1a; white-space:pre-wrap;">' + (b.text || '').replace(/</g, '&lt;') + '</div>';
        blocksEl.appendChild(card);
      });
    }

    loadAll();
    loadExportedList();
    if (location.search.includes('tab=yap')) {
      const btn = document.querySelectorAll('.tab')[3];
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
    sendJson(res, 200, { ok: true });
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
    const r1 = await runPy(YAP_EXPORT_SCRIPT, ['--with-news-only', '--latest', '5']);
    const r2 = await runPy(YNP_IMPORT_SCRIPT);
    sendJson(res, 200, {
      ok: r1.ok && r2.ok,
      log: `[Export]\n${r1.stdout}${r1.stderr}\n[Import]\n${r2.stdout}${r2.stderr}`,
    });
    return;
  }

  res.writeHead(404);
  res.end('Not Found');
});

server.listen(PORT, () => {
  console.log(`Editorial Studio running at http://localhost:${PORT}`);
});
