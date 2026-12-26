/**
 * Gate 1: 決定論的 記事クオリティ＆ガイドライン検証スクリプト
 *
 * 使い方:
 *   node scripts/lint_article.mjs <path/to/article.md>
 *   node scripts/lint_article.mjs --all
 *   node scripts/lint_article.mjs --json <path/to/article.md>
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const GLOSSARY_PATH = path.join(ROOT, 'docs', 'glossary.yaml');
const REPORTERS_PATH = path.join(ROOT, 'src', 'data', 'reporters.json');
const NEWS_DIR = path.join(ROOT, 'src', 'content', 'news');
const DRAFTS_DIR = path.join(ROOT, 'src', 'content', 'drafts');

export const ALLOWED_CATEGORIES = new Set([
  '配信速報',
  'エンタメ・雑談',
  'ゲーム・競技',
  'データ調査',
  'コラム',
]);

const ALLOWED_OG_FOCUS = new Set(['left', 'right', 'center']);
const ALLOWED_OG_STYLE = new Set(['auto', 'text']);

// 誤検知を避けるため、短すぎる・一般語と衝突する語は厳密チェック対象から除外
const GLOSSARY_IGNORE_SUBSTRINGS = new Set([
  'ヘルプ',
  'リリー',
  'りりぃ',
  'メイナ',
  '名な',
  'シャノンちゃん',
]);

// 絶対NG（ブロック対象）
const BLOCKING_PATTERNS = [
  {
    id: 'forbidden-kirinuki-brand',
    label: '切り抜きチャンネル言及禁止（ポリシー違反）',
    regex: /yt_kirinuki_labo/i,
  },
  {
    id: 'member-only-content',
    label: '限定コンテンツ（メン限・有料作品）への言及',
    regex: /(メンバーシップ限定|メン限|有料限定配信|有料会員限定)(?![^\n。]{0,20}(?:取り扱わない|扱わない|禁止|除外))/,
  },
  {
    id: 'superchat-revenue',
    label: 'スパチャ総額・収益関連の記載禁止',
    regex: /(スパチャ総額|スーパーチャット総額|推定収益|収益推定|スパチャ額\s*[0-9０-９])/,
  },
  {
    id: 'concurrent-viewers',
    label: '同時接続数（同接）の記載禁止',
    regex: /(最大同接|同時接続数|同接\s*[0-9０-９]+)(?![^\n。]{0,25}(?:記載せず|記載しない|非公開|禁止))/,
  },
  {
    id: 'official-impersonation',
    label: '公式・公認と誤認される表現',
    regex: /((?<!非)公式新聞部|ゆうぎり高校公式新聞|株式会社viviON公認|運営公認ニュース)/,
  },
];

// 警告（人間レビュー推奨・要確認フラグ）
const WARNING_PATTERNS = [
  {
    id: 'cliche-closing',
    label: 'テンプレ的な締め・誘導表現（執筆ガイドライン非推奨）',
    regex: /(いかがでしたか[？?]?|ぜひ元配信アーカイブで確かめてほしい|ぜひアーカイブで確かめてみてください)/,
  },
  {
    id: 'analytics-tone',
    label: '通常記事での数値分析官口調',
    regex: /(公開統計によれば|毎分\s*[0-9０-９.]+\s*件|コメント総数\s*[0-9０-９,]+\s*件)/,
    skipForCategories: ['データ調査'],
  },
  {
    id: 'possible-handle',
    label: 'SNSハンドル/IDらしき表記（リスナー個人名でないか確認）',
    regex: /(?:^|[\s（(])@[a-zA-Z0-9_]{3,}\b/,
  },
];

export function parseFrontmatter(raw) {
  const clean = raw.replace(/^\uFEFF/, '');
  const m = clean.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { hasFrontmatter: false, data: {}, body: clean };

  const fmText = m[1];
  const body = m[2];
  const data = {};
  const lines = fmText.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const kv = line.match(/^([a-zA-Z0-9_]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();

    if (val === '' && i + 1 < lines.length && /^\s+-\s+/.test(lines[i + 1])) {
      const arr = [];
      while (i + 1 < lines.length && /^\s+-\s+/.test(lines[i + 1])) {
        i++;
        const item = lines[i].replace(/^\s+-\s+/, '').trim();
        arr.push(stripQuotes(item));
      }
      data[key] = arr;
      continue;
    }

    if (val === 'true') data[key] = true;
    else if (val === 'false') data[key] = false;
    else if (/^-?\d+$/.test(val)) data[key] = Number(val);
    else if (val.startsWith('[') && val.endsWith(']')) {
      try {
        data[key] = JSON.parse(val);
      } catch {
        data[key] = val
          .slice(1, -1)
          .split(',')
          .map((s) => stripQuotes(s.trim()))
          .filter(Boolean);
      }
    } else {
      data[key] = stripQuotes(val);
    }
  }
  return { hasFrontmatter: true, data, body };
}

function stripQuotes(val) {
  if (
    (val.startsWith('"') && val.endsWith('"')) ||
    (val.startsWith("'") && val.endsWith("'"))
  ) {
    return val.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return val;
}

export function loadGlossary(glossaryPath = GLOSSARY_PATH) {
  if (!fs.existsSync(glossaryPath)) return [];
  const raw = fs.readFileSync(glossaryPath, 'utf8');
  const entries = [];
  let current = null;

  for (const line of raw.split(/\r?\n/)) {
    const offMatch = line.match(/^\s*-\s*official_name:\s*(.+)$/);
    if (offMatch) {
      if (current) entries.push(current);
      current = {
        official_name: stripQuotes(offMatch[1].trim()),
        common_misrecognitions: [],
      };
      continue;
    }
    const misMatch = line.match(/^\s*common_misrecognitions:\s*(\[.*\])$/);
    if (misMatch && current) {
      try {
        current.common_misrecognitions = JSON.parse(misMatch[1]);
      } catch {
        current.common_misrecognitions = misMatch[1]
          .slice(1, -1)
          .split(',')
          .map((s) => stripQuotes(s.trim()))
          .filter(Boolean);
      }
    }
  }
  if (current) entries.push(current);
  return entries;
}

export function loadReporterIds(reportersPath = REPORTERS_PATH) {
  if (!fs.existsSync(reportersPath)) return new Set(['admin']);
  try {
    const list = JSON.parse(fs.readFileSync(reportersPath, 'utf8'));
    return new Set(list.map((r) => String(r.id)));
  } catch {
    return new Set(['admin']);
  }
}

export function lintArticleFile(filePath, options = {}) {
  const errors = [];
  const warnings = [];
  const checkNotes = [];

  if (!fs.existsSync(filePath)) {
    return {
      filePath,
      ok: false,
      needsReview: true,
      errors: [{ id: 'file-not-found', message: `ファイルが見つかりません: ${filePath}` }],
      warnings: [],
      checkNotes: [],
      meta: {},
    };
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  const { hasFrontmatter, data, body } = parseFrontmatter(raw);
  const reporters = options.reporters || loadReporterIds();
  const glossary = options.glossary || loadGlossary();

  if (!hasFrontmatter) {
    errors.push({ id: 'missing-frontmatter', message: 'YAMLフロントマターが存在しません。' });
  }

  // 1. 必須スキーマ検証 (src/content.config.ts 準拠)
  const requiredStrings = ['title', 'lead', 'category', 'reporter'];
  for (const field of requiredStrings) {
    if (!data[field] || typeof data[field] !== 'string' || !data[field].trim()) {
      errors.push({ id: `missing-${field}`, message: `必須フィールド "${field}" が未設定です。` });
    }
  }

  if (!data.publishedAt) {
    errors.push({ id: 'missing-publishedAt', message: '必須フィールド "publishedAt" が未設定です。' });
  } else {
    const d = new Date(String(data.publishedAt));
    if (Number.isNaN(d.getTime())) {
      errors.push({
        id: 'invalid-publishedAt',
        message: `publishedAt の日付形式が不正です: ${data.publishedAt}`,
      });
    }
  }

  if (data.category && !ALLOWED_CATEGORIES.has(data.category)) {
    errors.push({
      id: 'invalid-category',
      message: `不正な category: "${data.category}"（許可値: ${[...ALLOWED_CATEGORIES].join(', ')}）`,
    });
  }

  if (data.reporter && !reporters.has(String(data.reporter))) {
    errors.push({
      id: 'invalid-reporter',
      message: `未登録の reporter: "${data.reporter}"（src/data/reporters.json に存在しません）`,
    });
  }

  // 編集ポリシー必須: 配信記事は sourceTitle / sourceUrl 必須（youtubeId がある場合）
  if (data.youtubeId) {
    if (!data.sourceTitle || !String(data.sourceTitle).trim()) {
      errors.push({ id: 'missing-sourceTitle', message: '元配信タイトル "sourceTitle" が未設定です。' });
    }
    if (!data.sourceUrl || !/^https?:\/\/.+/.test(String(data.sourceUrl))) {
      errors.push({ id: 'missing-sourceUrl', message: '元配信URL "sourceUrl" が未設定または不正です。' });
    }
  } else if (data.sourceUrl && !/^https?:\/\/.+/.test(String(data.sourceUrl))) {
    errors.push({ id: 'invalid-sourceUrl', message: `sourceUrl の形式が不正です: ${data.sourceUrl}` });
  }

  if (data.youtubeStartSec !== undefined) {
    if (typeof data.youtubeStartSec !== 'number' || !Number.isInteger(data.youtubeStartSec) || data.youtubeStartSec < 0) {
      errors.push({
        id: 'invalid-youtubeStartSec',
        message: `youtubeStartSec は0以上の整数である必要があります: ${data.youtubeStartSec}`,
      });
    }
  }

  if (data.ogFocus !== undefined && !ALLOWED_OG_FOCUS.has(data.ogFocus)) {
    errors.push({ id: 'invalid-ogFocus', message: `不正な ogFocus: ${data.ogFocus}` });
  }

  if (data.ogStyle !== undefined && !ALLOWED_OG_STYLE.has(data.ogStyle)) {
    errors.push({ id: 'invalid-ogStyle', message: `不正な ogStyle: ${data.ogStyle}` });
  }

  if (data.tags !== undefined && !Array.isArray(data.tags)) {
    errors.push({ id: 'invalid-tags', message: 'tags は配列である必要があります。' });
  }

  // 2. 本文の構造・ボリューム検査
  const trimmedBody = body.trim();
  if (trimmedBody.length < 300) {
    errors.push({
      id: 'body-too-short',
      message: `本文が短すぎます（${trimmedBody.length}文字 / 最低300文字）。`,
    });
  }
  if (!/^##\s+.+/m.test(trimmedBody)) {
    warnings.push({
      id: 'missing-h2',
      message: '本文に H2 見出し（##）が含まれていません。',
    });
  }
  if (data.title && String(data.title).length < 10) {
    warnings.push({ id: 'title-too-short', message: `見出しが短すぎます: "${data.title}"` });
  }
  if (data.lead && String(data.lead).length < 40) {
    warnings.push({ id: 'lead-too-short', message: `リード文が短すぎます（${String(data.lead).length}文字）。` });
  }

  // 3. 禁止表現・プライバシー検査（タイトル + リード + 本文）
  const combinedText = `${data.title || ''}\n${data.lead || ''}\n${trimmedBody}`;

  for (const rule of BLOCKING_PATTERNS) {
    const match = combinedText.match(rule.regex);
    if (match) {
      errors.push({
        id: rule.id,
        message: `${rule.label}: "${match[0]}"`,
      });
    }
  }

  for (const rule of WARNING_PATTERNS) {
    if (rule.skipForCategories && rule.skipForCategories.includes(data.category)) {
      continue;
    }
    const match = combinedText.match(rule.regex);
    if (match) {
      warnings.push({
        id: rule.id,
        message: `${rule.label}: "${match[0].trim()}"`,
      });
    }
  }

  // 4. <!-- 要確認: ... --> コメントの検出
  const checkMatches = [...trimmedBody.matchAll(/<!--\s*要確認[:：]?\s*([\s\S]*?)-->/g)];
  for (const m of checkMatches) {
    const note = (m[1] || '').trim() || '要確認箇所あり';
    checkNotes.push(note);
    warnings.push({
      id: 'needs-verification-comment',
      message: `要確認コメントが残っています: ${note}`,
    });
  }

  // 5. glossary.yaml 誤変換ワード検査（正式名称を先にマスクして部分一致の誤検知を防止）
  let maskedText = combinedText;
  for (const entry of glossary) {
    if (entry.official_name) {
      maskedText = maskedText.split(entry.official_name).join('【OFFICIAL】');
    }
  }
  for (const entry of glossary) {
    for (const bad of entry.common_misrecognitions || []) {
      if (!bad || GLOSSARY_IGNORE_SUBSTRINGS.has(bad)) continue;
      if (maskedText.includes(bad)) {
        warnings.push({
          id: 'glossary-misrecognition',
          message: `字幕誤変換の可能性: "${bad}" → 正式表記 "${entry.official_name}"`,
        });
      }
    }
  }

  const ok = errors.length === 0;
  const needsReview = !ok || warnings.length > 0 || checkNotes.length > 0;

  return {
    filePath,
    ok,
    needsReview,
    errors,
    warnings,
    checkNotes,
    meta: {
      title: data.title || '',
      lead: data.lead || '',
      publishedAt: data.publishedAt ? String(data.publishedAt) : '',
      category: data.category || '',
      reporter: data.reporter || '',
      targetMember: data.targetMember || '',
      youtubeId: data.youtubeId || '',
      youtubeStartSec: data.youtubeStartSec ?? 0,
      sourceTitle: data.sourceTitle || '',
      sourceUrl: data.sourceUrl || '',
      tags: Array.isArray(data.tags) ? data.tags : [],
    },
  };
}

function collectTargetFiles(args) {
  const files = [];
  if (args.includes('--all')) {
    for (const dir of [NEWS_DIR, DRAFTS_DIR]) {
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir)) {
        if (f.endsWith('.md')) files.push(path.join(dir, f));
      }
    }
    return files;
  }
  for (const a of args) {
    if (!a.startsWith('-')) files.push(path.resolve(a));
  }
  return files;
}

function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const files = collectTargetFiles(args);

  if (files.length === 0) {
    console.error('Usage: node scripts/lint_article.mjs [--all | <file.md>...] [--json]');
    process.exit(1);
  }

  const reporters = loadReporterIds();
  const glossary = loadGlossary();
  const results = files.map((f) => lintArticleFile(f, { reporters, glossary }));

  if (asJson) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    let errCount = 0;
    let warnCount = 0;
    for (const r of results) {
      const rel = path.relative(ROOT, r.filePath);
      const badge = !r.ok ? '❌ FAIL' : r.warnings.length > 0 ? '⚠️ WARN' : '✅ PASS';
      console.log(`${badge}  ${rel}`);
      for (const e of r.errors) {
        errCount++;
        console.log(`   [ERROR] ${e.id}: ${e.message}`);
      }
      for (const w of r.warnings) {
        warnCount++;
        console.log(`   [WARN]  ${w.id}: ${w.message}`);
      }
    }
    console.log(`\nSummary: ${results.length} file(s) checked, ${errCount} error(s), ${warnCount} warning(s).`);
  }

  const hasError = results.some((r) => !r.ok);
  process.exit(hasError ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
