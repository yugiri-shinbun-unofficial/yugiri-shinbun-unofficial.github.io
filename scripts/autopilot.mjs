/**
 * ゆうぎり高校非公式新聞部 Autopilot パイプライン (案A: PR承認・半自動型)
 *
 * フロー:
 *   1. YAP同期 (export_for_newsportal.py)
 *   2. 未処理配信の選定 (メン限・既出記事を除外)
 *   3. 話題抽出 (agy / write-news-article Step 1)
 *   4. 記事ドラフト執筆 (agy / write-news-article Step 2)
 *   5. 品質ゲート: Gate 1 (lint_article.mjs) + Gate 2 (別セッション agy / proofread-article)
 *   6. Astroビルド検証 (npm run build)
 *   7. 隔離 git worktree で autopilot/* ブランチ作成 & push → PR作成 → Discord通知
 *
 * 使い方:
 *   node scripts/autopilot.mjs [--dry-run] [--mode draft|pr|auto-low-risk] [--video-id <id>] [--max <n>] [--skip-sync] [--skip-build] [--force]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { lintArticleFile, parseFrontmatter } from './lint_article.mjs';

const ROOT = process.cwd();
const CONFIG_PATH = path.join(ROOT, 'autopilot.config.json');
const ENV_PATH = path.join(ROOT, '.env');
const DRAFTS_DIR = path.join(ROOT, 'src', 'content', 'drafts');
const NEWS_DIR = path.join(ROOT, 'src', 'content', 'news');
const YAP_CACHE_DIR = path.join(ROOT, '.yap_cache');
const YAP_EXPORT_DIR = path.join(YAP_CACHE_DIR, 'exported');
const YAP_TOPICS_DIR = path.join(YAP_CACHE_DIR, 'topics');
const WORKTREE_BASE = path.join(YAP_CACHE_DIR, 'worktree');
const PROMOTED_ARCHIVE_DIR = path.join(YAP_CACHE_DIR, 'promoted');
const STATE_PATH = path.join(YAP_CACHE_DIR, 'pipeline_state.json');
const LOGS_DIR = path.join(ROOT, 'logs');
const YAP_EXPORT_SCRIPT = 'c:\\Users\\htlab\\dev\\yg_analyze_portal\\tools\\export_for_newsportal.py';
const AGY_RUNNER_SCRIPT = path.join(ROOT, 'scripts', 'run_agy_task.py');

const MEMBER_ONLY_TITLE_RE = /(メン限|メンバー限定|メンバーシップ限定|会員限定)/;

// ---------------------------------------------------------------------------
// Utility helpers
// ---------------------------------------------------------------------------

function loadDotenv() {
  if (!fs.existsSync(ENV_PATH)) return;
  const raw = fs.readFileSync(ENV_PATH, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#') || !s.includes('=')) continue;
    const idx = s.indexOf('=');
    const k = s.slice(0, idx).trim();
    const v = s.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
    if (k && process.env[k] === undefined) {
      process.env[k] = v;
    }
  }
}

function readJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

function parseCliArgs(argv) {
  const opts = {
    dryRun: false,
    mode: null,
    videoId: null,
    max: null,
    skipSync: false,
    skipBuild: false,
    force: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--skip-sync') opts.skipSync = true;
    else if (a === '--skip-build') opts.skipBuild = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--mode' && argv[i + 1]) opts.mode = argv[++i];
    else if (a.startsWith('--mode=')) opts.mode = a.slice('--mode='.length);
    else if (a === '--video-id' && argv[i + 1]) opts.videoId = argv[++i];
    else if (a.startsWith('--video-id=')) opts.videoId = a.slice('--video-id='.length);
    else if (a === '--max' && argv[i + 1]) opts.max = Number(argv[++i]);
    else if (a.startsWith('--max=')) opts.max = Number(a.slice('--max='.length));
  }
  return opts;
}

function createLogger() {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const logFile = path.join(LOGS_DIR, `autopilot-${stamp}.log`);
  const log = (msg) => {
    const line = `[${new Date().toISOString()}] ${msg}`;
    console.log(line);
    fs.appendFileSync(logFile, line + '\n', 'utf8');
  };
  return { log, logFile };
}

function runCmd(cmd, args = [], { cwd = ROOT, useShell = false, timeoutMs = 600000 } = {}) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        cwd,
        shell: useShell,
        timeout: timeoutMs,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
        maxBuffer: 20 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err ? err.code : 0,
          stdout: stdout || '',
          stderr: stderr || (err ? err.message : ''),
        });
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

function runAgyPrompt(prompt, log) {
  const agyBin = resolveAgyBin();
  return new Promise((resolve) => {
    const child = spawn(
      agyBin,
      [
        '--mode',
        'auto',
        '--dangerously-skip-permissions',
        '--output-format',
        'stream-json',
        '--print-timeout',
        '600s',
        '-p',
        prompt,
      ],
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

    child.stdout.on('data', (d) => {
      lineBuf += d.toString();
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() || '';
      for (const line of lines) {
        const s = line.trim();
        if (!s) continue;
        try {
          const ev = JSON.parse(s);
          if (ev.event === 'step_update' && ev.step_update?.text_delta) {
            stdout += ev.step_update.text_delta;
          } else if (ev.event === 'result' && ev.result) {
            if (!stdout && ev.result.response) stdout = ev.result.response;
            const dur = ev.result.duration_seconds
              ? ` (${Number(ev.result.duration_seconds).toFixed(1)}s)`
              : '';
            log(`  agy finished: ${ev.result.status || 'DONE'}${dur}`);
          }
        } catch {
          stdout += s + '\n';
        }
      }
    });

    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (err.code !== 'ENOENT') {
        resolve({ ok: false, stdout, stderr: stderr || err.message });
        return;
      }
      log('  agy CLI not found, falling back to Python SDK runner...');
      const tmpPath = path.join(os.tmpdir(), `yg_autopilot_${Date.now()}.txt`);
      fs.writeFileSync(tmpPath, prompt, 'utf8');
      execFile(
        'python',
        [AGY_RUNNER_SCRIPT, '--prompt-file', tmpPath],
        { cwd: ROOT, env: { ...process.env, PYTHONIOENCODING: 'utf-8' }, maxBuffer: 20 * 1024 * 1024 },
        (err2, stdout2, stderr2) => {
          try {
            fs.unlinkSync(tmpPath);
          } catch {}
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

function extractJsonBlock(text) {
  if (!text) return null;
  const fenced = [...text.matchAll(/```json\s*([\s\S]*?)```/gi)];
  for (let i = fenced.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(fenced[i][1].trim());
    } catch {}
  }
  const braceMatch = text.match(/\{[\s\S]*"risk_level"[\s\S]*\}/);
  if (braceMatch) {
    try {
      return JSON.parse(braceMatch[0]);
    } catch {}
  }
  return null;
}

function getPublishedVideoIds() {
  const ids = new Set();
  if (!fs.existsSync(NEWS_DIR)) return ids;
  for (const f of fs.readdirSync(NEWS_DIR)) {
    if (!f.endsWith('.md')) continue;
    const raw = fs.readFileSync(path.join(NEWS_DIR, f), 'utf8');
    const { data } = parseFrontmatter(raw);
    if (data.youtubeId) ids.add(String(data.youtubeId).trim());
  }
  return ids;
}

function snapshotDrafts() {
  const map = new Map();
  if (!fs.existsSync(DRAFTS_DIR)) return map;
  for (const f of fs.readdirSync(DRAFTS_DIR)) {
    if (!f.endsWith('.md')) continue;
    const full = path.join(DRAFTS_DIR, f);
    map.set(f, fs.statSync(full).mtimeMs);
  }
  return map;
}

function diffDrafts(beforeMap) {
  const changed = [];
  if (!fs.existsSync(DRAFTS_DIR)) return changed;
  for (const f of fs.readdirSync(DRAFTS_DIR)) {
    if (!f.endsWith('.md')) continue;
    const full = path.join(DRAFTS_DIR, f);
    const mtime = fs.statSync(full).mtimeMs;
    if (!beforeMap.has(f) || mtime > beforeMap.get(f)) {
      changed.push(full);
    }
  }
  return changed.sort();
}

function hasUsableContent(exportedJson) {
  const blocks = exportedJson?.timeline_digest?.blocks || [];
  const peaks = exportedJson?.peak_scenes || [];
  return blocks.length > 0 || peaks.length > 0;
}

function selectCandidateVideos(config, state, opts) {
  if (!fs.existsSync(YAP_EXPORT_DIR)) return [];
  const publishedIds = getPublishedVideoIds();
  const candidates = [];

  for (const f of fs.readdirSync(YAP_EXPORT_DIR)) {
    if (!f.endsWith('.json')) continue;
    const data = readJson(path.join(YAP_EXPORT_DIR, f), null);
    if (!data) continue;
    const meta = data.video_meta || {};
    const vid = String(meta.video_id || f.replace(/\.json$/, '')).trim();
    if (!vid) continue;

    if (opts.videoId && vid !== opts.videoId) continue;

    const title = String(meta.title || '');
    if (MEMBER_ONLY_TITLE_RE.test(title)) continue;
    if (!hasUsableContent(data)) continue;

    if (!opts.force) {
      if (config.skipExistingVideoIds && publishedIds.has(vid)) continue;
      const st = state.videos?.[vid]?.status;
      if (st === 'pr_opened' || st === 'published' || st === 'skipped') continue;
    }

    candidates.push({
      videoId: vid,
      title,
      channel: meta.channel_display_name || meta.channel_name || '',
      streamDate: String(meta.stream_date || ''),
      exportedAt: String(data.exported_at || ''),
      youtubeUrl: meta.youtube_url || `https://www.youtube.com/watch?v=${vid}`,
      blocksCount: (data.timeline_digest?.blocks || []).length,
    });
  }

  candidates.sort((a, b) => {
    const d = b.streamDate.localeCompare(a.streamDate);
    if (d !== 0) return d;
    return b.exportedAt.localeCompare(a.exportedAt);
  });

  const limit = opts.max ?? config.maxVideosPerRun ?? 1;
  return candidates.slice(0, Math.max(1, limit));
}

// ---------------------------------------------------------------------------
// Pipeline steps
// ---------------------------------------------------------------------------

async function stepSyncYap(config, log) {
  if (!fs.existsSync(YAP_EXPORT_SCRIPT)) {
    log(`⚠️ YAP export script not found (${YAP_EXPORT_SCRIPT}), using existing .yap_cache/exported`);
    return { ok: true, skipped: true };
  }
  const latest = String(config.yapSyncLatest || 10);
  log(`Step 1: Syncing latest ${latest} videos from YAP...`);
  const res = await runCmd('python', [YAP_EXPORT_SCRIPT, '--latest', latest]);
  if (!res.ok) {
    log(`⚠️ YAP sync returned non-zero: ${res.stderr.trim()}`);
  } else {
    log(`  YAP sync complete.`);
  }
  return res;
}

async function stepExtractTopics(video, opts, log) {
  const topicsPath = path.join(YAP_TOPICS_DIR, `${video.videoId}.json`);
  const existing = readJson(topicsPath, null);
  if (!opts.force && existing && Array.isArray(existing.topics) && existing.topics.length > 0) {
    log(`Step 2: Reusing existing topics for ${video.videoId} (${existing.topics.length} topics).`);
    return existing;
  }

  log(`Step 2: Extracting topics via agy for ${video.videoId} (${video.title})...`);
  const prompt = [
    `.yap_cache/exported/${video.videoId}.json の timeline_digest と peak_scenes を通読し、記事化できそうな話題リストをすべて抽出して .yap_cache/topics/${video.videoId}.json に保存してください。`,
    '各話題には id, title, timestamp, start_sec, category, summary, appeal, recommended (記事化をおすすめする重要・面白い話題なら true / それ以外は false) を含めてください。',
    'write-news-article スキル（Step 1）のJSON形式に厳密に従ってください。',
  ].join('\n');

  const res = await runAgyPrompt(prompt, log);
  const parsed = readJson(topicsPath, null);
  if (!res.ok || !parsed || !Array.isArray(parsed.topics) || parsed.topics.length === 0) {
    throw new Error(`Topic extraction failed for ${video.videoId}: ${res.stderr || 'topics file empty'}`);
  }
  log(`  Extracted ${parsed.topics.length} topic(s).`);
  return parsed;
}

function pickTopicsForArticle(topicsData, config) {
  const all = Array.isArray(topicsData?.topics) ? topicsData.topics : [];
  const recommended = all.filter((t) => t.recommended === true);
  const pool = recommended.length > 0 ? recommended : all.slice(0, 3);
  return pool.slice(0, config.maxTopicsPerArticle || 5);
}

async function stepWriteDrafts(video, topics, config, log) {
  const before = snapshotDrafts();
  const mode = config.articleMode === 'separate' ? 'separate' : 'combined';
  const topicLines = topics
    .map(
      (t, i) =>
        `${i + 1}. [${t.timestamp || ''} / start_sec:${t.start_sec || 0} / ${t.category || ''}] ${t.title || ''} — ${t.summary || ''}`
    )
    .join('\n');

  const modeInst =
    topics.length <= 1 || mode === 'combined'
      ? '選択した話題を1本の読み応えのある記事にまとめ、必ず src/content/drafts/ 配下に .md ファイルとして保存してください（画面出力だけで終わらずファイル書き込みを実行すること）。'
      : `選択した話題ごとにそれぞれ独立した記事（計${topics.length}本）として、必ず src/content/drafts/ 配下に .md ファイルとして保存してください（画面出力だけで終わらずファイル書き込みを実行すること）。`;

  const prompt = [
    `.yap_cache/exported/${video.videoId}.json と write-news-article スキル（Step 2）をもとに、新聞記事ドラフトを執筆してください。`,
    '',
    '【選択した話題】',
    topicLines,
    '',
    '【出力形式】',
    modeInst,
  ].join('\n');

  log(`Step 3: Writing draft(s) via agy (${mode}, ${topics.length} topic(s))...`);
  const res = await runAgyPrompt(prompt, log);
  const created = diffDrafts(before);
  if (!res.ok || created.length === 0) {
    throw new Error(`Draft generation failed for ${video.videoId}: ${res.stderr || 'no .md created in src/content/drafts/'}`);
  }
  log(`  Generated ${created.length} draft(s): ${created.map((p) => path.basename(p)).join(', ')}`);
  return created;
}

async function stepProofreadGate(video, draftPath, config, log) {
  const relDraft = path.relative(ROOT, draftPath).replace(/\\/g, '/');
  let lint = lintArticleFile(draftPath);
  log(
    `Step 4a (Gate 1 Lint): ${path.basename(draftPath)} -> ok=${lint.ok}, errors=${lint.errors.length}, warnings=${lint.warnings.length}`
  );

  const lintSummary = [
    lint.errors.length > 0
      ? `【機械チェック ERROR】\n${lint.errors.map((e) => `- ${e.id}: ${e.message}`).join('\n')}`
      : '【機械チェック ERROR】なし',
    lint.warnings.length > 0
      ? `【機械チェック WARN】\n${lint.warnings.map((w) => `- ${w.id}: ${w.message}`).join('\n')}`
      : '【機械チェック WARN】なし',
  ].join('\n');

  const proofPrompt = [
    `あなたは『ゆうぎり高校非公式新聞部』の校閲デスクです。proofread-article スキルと .agents/rules/editorial-policy.md、docs/glossary.yaml に従い、以下のドラフト記事を厳格に校閲してください。`,
    '',
    `- ドラフト記事: ${relDraft}`,
    `- 元配信データ: .yap_cache/exported/${video.videoId}.json`,
    '',
    lintSummary,
    '',
    '【作業指示】',
    '1. 明確な誤字・字幕誤変換・スキーマ不備・機械チェックERRORがあれば、対象ファイルを直接編集して修正してください。',
    '2. 事実関係に確信が持てない引用には <!-- 要確認: ... --> を残し、無理に創作しないでください。',
    '3. 最後に必ず以下の形式の JSON ブロックのみ（```json ... ```）で校閲判定とX告知ポスト案1つを出力してください：',
    '```json',
    '{',
    '  "passed": true,',
    '  "risk_level": "low | medium | high",',
    '  "summary": "校閲結果の簡潔な要約（1〜2文）",',
    '  "issues": ["残存する懸念点や人間確認してほしい点（なければ空配列）"],',
    '  "sns_post": "【非公式】記事告知ポスト案（URLは含めず本文のみ100文字以内、#ゆうぎり高校非公式新聞部 を付与）"',
    '}',
    '```',
  ].join('\n');

  log(`Step 4b (Gate 2 AI Proofread): Running fresh agy session for ${path.basename(draftPath)}...`);
  const proofRes = await runAgyPrompt(proofPrompt, log);
  let verdict = extractJsonBlock(proofRes.stdout) || {
    passed: false,
    risk_level: 'medium',
    summary: 'AI校閲の構造化JSON出力を解析できなかったため人間確認を推奨します。',
    issues: ['AI校閲JSONパース不可'],
    sns_post: '',
  };

  // Re-run Gate 1 after Gate 2 edits
  lint = lintArticleFile(draftPath);

  // Retry loop if blocking errors remain
  let retries = 0;
  const maxRetries = config.maxProofreadRetries ?? 1;
  while (!lint.ok && retries < maxRetries) {
    retries++;
    log(`  Gate 1 still has ${lint.errors.length} blocking error(s). Retry ${retries}/${maxRetries}...`);
    const fixPrompt = [
      `${relDraft} に以下の必須修正エラーが残っています。src/content.config.ts と .agents/rules/editorial-policy.md に準拠するようファイルを直接修正してください。`,
      ...lint.errors.map((e) => `- ${e.id}: ${e.message}`),
    ].join('\n');
    await runAgyPrompt(fixPrompt, log);
    lint = lintArticleFile(draftPath);
  }

  log(
    `  Final Gate Result: lintOk=${lint.ok}, risk=${verdict.risk_level}, warnings=${lint.warnings.length}, issues=${(verdict.issues || []).length}`
  );
  return { lint, verdict };
}

async function stepBuildCheck(log) {
  log('Step 5: Running Astro build check (npm run build)...');
  const res =
    process.platform === 'win32'
      ? await runCmd('cmd.exe', ['/d', '/s', '/c', 'npm run build'])
      : await runCmd('npm', ['run', 'build']);
  if (!res.ok) {
    log(`❌ Astro build failed:\n${res.stdout}\n${res.stderr}`);
  } else {
    log('  Astro build succeeded.');
  }
  return res;
}

function buildPrDescription({ video, results, config }) {
  const lines = [
    '## 📰 Autopilot 自動生成記事レビュー',
    '',
    'このPRは `scripts/autopilot.mjs` により自動生成・自動校閲された記事です。内容をご確認のうえ、問題なければ **Merge pull request** を押すと GitHub Pages へ自動デプロイされます。',
    '',
    '### 元配信情報',
    `- **タイトル**: ${video.title}`,
    `- **チャンネル**: ${video.channel}`,
    `- **配信日**: ${video.streamDate}`,
    `- **YouTube**: ${video.youtubeUrl}`,
    '',
  ];

  for (const item of results) {
    const slug = path.basename(item.draftPath, '.md');
    const meta = item.lint.meta;
    const raw = fs.readFileSync(item.draftPath, 'utf8');
    const { body } = parseFrontmatter(raw);
    const jumpUrl =
      meta.youtubeId && meta.youtubeStartSec > 0
        ? `https://youtu.be/${meta.youtubeId}?t=${meta.youtubeStartSec}`
        : meta.sourceUrl || video.youtubeUrl;
    const articleUrl = `${config.siteBaseUrl}/news/${encodeURIComponent(slug)}`;
    const riskEmoji =
      item.verdict.risk_level === 'low'
        ? '🟢 low'
        : item.verdict.risk_level === 'high'
          ? '🔴 high'
          : '🟡 medium';

    lines.push(
      `---`,
      `### 📄 ${meta.title || slug}`,
      `- **ファイル**: \`src/content/news/${slug}.md\``,
      `- **公開予定URL**: ${articleUrl}`,
      `- **カテゴリ / 対象**: ${meta.category} / ${meta.targetMember || video.channel}`,
      `- **該当タイムスタンプ**: ${jumpUrl}`,
      `- **品質ゲート判定**: Gate 1 (${item.lint.ok ? '✅ PASS' : '❌ FAIL'} / 警告 ${item.lint.warnings.length}件) ｜ Gate 2 リスク: **${riskEmoji}**`,
      `- **校閲サマリ**: ${item.verdict.summary || '—'}`,
      ''
    );

    if (item.lint.warnings.length > 0) {
      lines.push('#### ⚠️ Gate 1 警告・要確認事項');
      for (const w of item.lint.warnings) {
        lines.push(`- \`${w.id}\`: ${w.message}`);
      }
      lines.push('');
    }

    if (Array.isArray(item.verdict.issues) && item.verdict.issues.length > 0) {
      lines.push('#### 🔍 Gate 2 AI校閲の指摘・確認ポイント');
      for (const iss of item.verdict.issues) {
        lines.push(`- ${iss}`);
      }
      lines.push('');
    }

    const snsText = item.verdict.sns_post
      ? `${item.verdict.sns_post}\n${articleUrl}`
      : `【非公式】${meta.title}\n${articleUrl}\n#ゆうぎり高校非公式新聞部`;
    lines.push('#### 🐦 X（旧Twitter）告知ポスト案', '```text', snsText, '```', '');

    lines.push(
      '<details>',
      '<summary>記事本文プレビューを開く</summary>',
      '',
      `> **リード文**: ${meta.lead}`,
      '',
      body.trim(),
      '',
      '</details>',
      ''
    );
  }

  lines.push(
    '---',
    '### ✅ 公開前チェックリスト',
    '- [ ] 字幕引用・固有名詞・日程告知に誤りがないか',
    '- [ ] 二次創作ガイドライン・編集ポリシーに抵触しないか',
    '- [ ] Merge して本番公開（GitHub Pages 自動デプロイ）'
  );

  return lines.join('\n');
}

async function createPullRequestViaApiOrGh({ config, branchName, prTitle, prBody, log }) {
  const token = process.env[config.githubTokenEnv || 'GITHUB_TOKEN'];
  const repo = config.githubRepo;

  // 1. Try GitHub REST API if GITHUB_TOKEN is available
  if (token && repo) {
    try {
      const resp = await fetch(`https://api.github.com/repos/${repo}/pulls`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'yg-newsportal-autopilot',
        },
        body: JSON.stringify({
          title: prTitle,
          head: branchName,
          base: config.baseBranch || 'main',
          body: prBody,
        }),
      });
      const json = await resp.json();
      if (resp.ok && json.html_url) {
        log(`  PR created via GitHub API: ${json.html_url}`);
        return { ok: true, url: json.html_url, method: 'api' };
      }
      log(`  GitHub API PR creation failed (${resp.status}): ${json.message || 'unknown'}`);
    } catch (err) {
      log(`  GitHub API error: ${err.message}`);
    }
  }

  // 2. Try local gh CLI if installed
  const ghCheck = await runCmd('gh', ['--version']);
  if (ghCheck.ok) {
    const tmpBody = path.join(os.tmpdir(), `yg_pr_body_${Date.now()}.md`);
    fs.writeFileSync(tmpBody, prBody, 'utf8');
    const prRes = await runCmd('gh', [
      'pr',
      'create',
      '--base',
      config.baseBranch || 'main',
      '--head',
      branchName,
      '--title',
      prTitle,
      '--body-file',
      tmpBody,
    ]);
    try {
      fs.unlinkSync(tmpBody);
    } catch {}
    if (prRes.ok) {
      const url = prRes.stdout.trim().split(/\r?\n/).pop();
      log(`  PR created via gh CLI: ${url}`);
      return { ok: true, url, method: 'gh' };
    }
    log(`  gh pr create failed: ${prRes.stderr.trim()}`);
  }

  // 3. Fallback: GitHub Actions (.github/workflows/autopilot-pr.yml) opens PR automatically on autopilot/** push
  const fallbackUrl = repo
    ? `https://github.com/${repo}/pulls`
    : '';
  log(`  Branch pushed. GitHub Actions (autopilot-pr.yml) will open the PR automatically: ${fallbackUrl}`);
  return { ok: true, url: fallbackUrl, method: 'actions-auto' };
}

async function stepPushViaWorktree({ video, results, config, mode, log }) {
  const baseBranch = config.baseBranch || 'main';
  const fetchRes = await runCmd('git', ['fetch', 'origin', baseBranch]);
  if (!fetchRes.ok) {
    throw new Error(`git fetch origin ${baseBranch} failed: ${fetchRes.stderr}`);
  }

  const firstTitle = results[0]?.lint?.meta?.title || video.title;
  const shortTitle = firstTitle.length > 56 ? firstTitle.slice(0, 55) + '…' : firstTitle;
  const prTitle = `[記事承認] ${shortTitle}`;
  const prBody = buildPrDescription({ video, results, config });

  const allLowRiskClean =
    mode === 'auto-low-risk' &&
    results.every((r) => r.lint.ok && !r.lint.needsReview && r.verdict.risk_level === 'low' && r.verdict.passed);

  const dateTag = (video.streamDate || new Date().toISOString().slice(0, 10)).replace(/-/g, '');
  const vidSafe = video.videoId.toLowerCase().replace(/[^a-z0-9]/g, '');
  const rand = crypto.randomBytes(2).toString('hex');
  const branchName = allLowRiskClean
    ? `${config.branchPrefix || 'autopilot'}-direct-${dateTag}-${vidSafe}-${rand}`
    : `${config.branchPrefix || 'autopilot'}/${dateTag}-${vidSafe}-${rand}`;

  const worktreeDir = path.join(WORKTREE_BASE, `${dateTag}-${vidSafe}-${rand}`);
  fs.mkdirSync(WORKTREE_BASE, { recursive: true });

  const addWt = await runCmd('git', ['worktree', 'add', '-b', branchName, worktreeDir, `origin/${baseBranch}`]);
  if (!addWt.ok) {
    throw new Error(`git worktree add failed: ${addWt.stderr}`);
  }

  try {
    const wtNewsDir = path.join(worktreeDir, 'src', 'content', 'news');
    fs.mkdirSync(wtNewsDir, { recursive: true });

    const copiedRelPaths = [];
    for (const item of results) {
      const fileName = path.basename(item.draftPath);
      const dest = path.join(wtNewsDir, fileName);
      fs.copyFileSync(item.draftPath, dest);
      copiedRelPaths.push(`src/content/news/${fileName}`);
    }

    const addRes = await runCmd('git', ['add', '--', ...copiedRelPaths], { cwd: worktreeDir });
    if (!addRes.ok) throw new Error(`git add failed: ${addRes.stderr}`);

    const commitMsgFile = path.join(os.tmpdir(), `yg_commit_msg_${Date.now()}.txt`);
    fs.writeFileSync(commitMsgFile, `${prTitle}\n\n${prBody}\n`, 'utf8');
    const commitRes = await runCmd('git', ['commit', '-F', commitMsgFile], { cwd: worktreeDir });
    try {
      fs.unlinkSync(commitMsgFile);
    } catch {}
    if (!commitRes.ok) throw new Error(`git commit failed: ${commitRes.stderr}`);

    if (allLowRiskClean) {
      log(`Step 6: Pushing low-risk verified article directly to origin/${baseBranch}...`);
      const pushRes = await runCmd('git', ['push', 'origin', `HEAD:${baseBranch}`], { cwd: worktreeDir });
      if (!pushRes.ok) throw new Error(`git push to ${baseBranch} failed: ${pushRes.stderr}`);
      return {
        outcome: 'published',
        branchName: baseBranch,
        prUrl: config.siteBaseUrl,
        prTitle,
      };
    }

    log(`Step 6: Pushing PR branch ${branchName} to origin...`);
    const pushRes = await runCmd('git', ['push', '-u', 'origin', branchName], { cwd: worktreeDir });
    if (!pushRes.ok) throw new Error(`git push ${branchName} failed: ${pushRes.stderr}`);

    const pr = await createPullRequestViaApiOrGh({ config, branchName, prTitle, prBody, log });
    return {
      outcome: 'pr_opened',
      branchName,
      prUrl: pr.url,
      prTitle,
      prMethod: pr.method,
    };
  } finally {
    await runCmd('git', ['worktree', 'remove', '--force', worktreeDir]);
    await runCmd('git', ['branch', '-D', branchName]);
  }
}

async function sendDiscordNotification(config, payload, log) {
  const webhookUrl = process.env[config.discordWebhookEnv || 'DISCORD_WEBHOOK_URL'];
  if (!webhookUrl) return;
  try {
    const resp = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!resp.ok) {
      log(`⚠️ Discord notification failed (${resp.status})`);
    } else {
      log('  Discord notification sent.');
    }
  } catch (err) {
    log(`⚠️ Discord notification error: ${err.message}`);
  }
}

function archivePromotedDrafts(results) {
  fs.mkdirSync(PROMOTED_ARCHIVE_DIR, { recursive: true });
  for (const item of results) {
    if (!fs.existsSync(item.draftPath)) continue;
    const dest = path.join(PROMOTED_ARCHIVE_DIR, path.basename(item.draftPath));
    fs.copyFileSync(item.draftPath, dest);
    fs.unlinkSync(item.draftPath);
  }
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------

async function main() {
  loadDotenv();
  const opts = parseCliArgs(process.argv.slice(2));
  const config = readJson(CONFIG_PATH, {});
  const { log, logFile } = createLogger();

  if (config.enabled === false && !opts.force) {
    log('Autopilot is disabled in autopilot.config.json (enabled: false). Use --force to override.');
    return;
  }

  const mode = opts.mode || config.mode || 'pr';
  log(`=== Autopilot start (mode=${mode}, dryRun=${opts.dryRun}) ===`);
  log(`Log file: ${path.relative(ROOT, logFile)}`);

  if (!opts.skipSync && !opts.dryRun) {
    await stepSyncYap(config, log);
  }

  const state = readJson(STATE_PATH, { videos: {} });
  const candidates = selectCandidateVideos(config, state, opts);

  if (candidates.length === 0) {
    log('No new candidate videos to process. Done.');
    return;
  }

  log(`Selected ${candidates.length} candidate video(s):`);
  for (const v of candidates) {
    log(`  - [${v.streamDate}] ${v.videoId} | ${v.channel} | ${v.title} (${v.blocksCount} digest blocks)`);
  }

  if (opts.dryRun) {
    for (const v of candidates) {
      const topicsPath = path.join(YAP_TOPICS_DIR, `${v.videoId}.json`);
      const existing = readJson(topicsPath, null);
      if (existing?.topics?.length) {
        const picked = pickTopicsForArticle(existing, config);
        log(`  [dry-run] Would reuse ${picked.length}/${existing.topics.length} topic(s) for ${v.videoId}:`);
        for (const t of picked) log(`    * (${t.category}) ${t.title}`);
      } else {
        log(`  [dry-run] Would extract topics via agy for ${v.videoId}`);
      }
    }
    log('=== Dry run complete ===');
    return;
  }

  for (const video of candidates) {
    state.videos[video.videoId] = {
      ...(state.videos[video.videoId] || {}),
      title: video.title,
      streamDate: video.streamDate,
      lastAttemptAt: new Date().toISOString(),
    };

    try {
      const topicsData = await stepExtractTopics(video, opts, log);
      const pickedTopics = pickTopicsForArticle(topicsData, config);
      if (pickedTopics.length === 0) {
        log(`⚠️ No topics available for ${video.videoId}, marking skipped.`);
        state.videos[video.videoId].status = 'skipped';
        writeJson(STATE_PATH, state);
        continue;
      }

      const draftPaths = await stepWriteDrafts(video, pickedTopics, config, log);
      const results = [];
      for (const draftPath of draftPaths) {
        const gate = await stepProofreadGate(video, draftPath, config, log);
        results.push({ draftPath, ...gate });
      }

      const failedLint = results.filter((r) => !r.lint.ok);
      if (failedLint.length > 0) {
        log(`❌ ${failedLint.length} draft(s) failed Gate 1 blocking checks. Keeping in src/content/drafts/ for manual review.`);
        state.videos[video.videoId].status = 'failed_lint';
        state.videos[video.videoId].errors = failedLint.flatMap((r) => r.lint.errors);
        writeJson(STATE_PATH, state);
        await sendDiscordNotification(
          config,
          {
            content: `⚠️ **[Autopilot 校閲エラー]** \`${video.videoId}\` (${video.title}) の記事生成でブロッキングエラーが検出されました。\`src/content/drafts/\` を確認してください。`,
          },
          log
        );
        continue;
      }

      if (config.runBuildCheck !== false && !opts.skipBuild) {
        const buildRes = await stepBuildCheck(log);
        if (!buildRes.ok) {
          state.videos[video.videoId].status = 'failed_build';
          writeJson(STATE_PATH, state);
          await sendDiscordNotification(
            config,
            {
              content: `❌ **[Autopilot ビルド失敗]** \`${video.videoId}\` (${video.title}) の記事で \`npm run build\` が失敗しました。`,
            },
            log
          );
          continue;
        }
      }

      if (mode === 'draft') {
        log(`Mode is "draft": leaving verified draft(s) in src/content/drafts/.`);
        state.videos[video.videoId].status = 'drafted';
        state.videos[video.videoId].articles = results.map((r) => ({
          slug: path.basename(r.draftPath, '.md'),
          riskLevel: r.verdict.risk_level,
          warnings: r.lint.warnings.length,
        }));
        writeJson(STATE_PATH, state);
        continue;
      }

      const pushResult = await stepPushViaWorktree({ video, results, config, mode, log });
      archivePromotedDrafts(results);

      state.videos[video.videoId].status = pushResult.outcome;
      state.videos[video.videoId].branch = pushResult.branchName;
      state.videos[video.videoId].prUrl = pushResult.prUrl;
      state.videos[video.videoId].articles = results.map((r) => ({
        slug: path.basename(r.draftPath, '.md'),
        title: r.lint.meta.title,
        riskLevel: r.verdict.risk_level,
        warnings: r.lint.warnings.length,
      }));
      writeJson(STATE_PATH, state);

      const warnTotal = results.reduce((acc, r) => acc + r.lint.warnings.length, 0);
      const highestRisk = results.some((r) => r.verdict.risk_level === 'high')
        ? '🔴 high'
        : results.some((r) => r.verdict.risk_level === 'medium')
          ? '🟡 medium'
          : '🟢 low';

      await sendDiscordNotification(
        config,
        {
          embeds: [
            {
              title: pushResult.prTitle,
              url: pushResult.prUrl || undefined,
              description:
                pushResult.outcome === 'published'
                  ? '低リスク判定のため自動公開されました。'
                  : 'PRを作成しました。内容を確認し **Merge** すると本番サイトへ自動デプロイされます。',
              color: pushResult.outcome === 'published' ? 0x22c55e : 0x3b82f6,
              fields: [
                { name: '配信', value: `${video.channel} / ${video.streamDate}`, inline: true },
                { name: '校閲リスク', value: highestRisk, inline: true },
                { name: '警告・要確認', value: `${warnTotal}件`, inline: true },
              ],
            },
          ],
        },
        log
      );

      log(`✅ Completed ${video.videoId}: ${pushResult.outcome} (${pushResult.prUrl || pushResult.branchName})`);
    } catch (err) {
      log(`❌ Error processing ${video.videoId}: ${err.message}`);
      state.videos[video.videoId].status = 'error';
      state.videos[video.videoId].errorMessage = err.message;
      writeJson(STATE_PATH, state);
      await sendDiscordNotification(
        config,
        {
          content: `❌ **[Autopilot エラー]** \`${video.videoId}\`: ${err.message}`,
        },
        log
      );
    }
  }

  log('=== Autopilot finished ===');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
