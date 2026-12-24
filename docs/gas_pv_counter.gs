/**
 * ゆうぎり非公式新聞部 PVカウンター・注目記事API・アクセス解析 (Google Apps Script用)
 *
 * 【セットアップ手順】
 * 1. Googleスプレッドシートを新規作成し、1シート目の名前を「pv」にする（1行目: slug | title | count）。
 *    ※アクセスログ用の「access_log」シートは初回POST時に自動作成されます。
 * 2. 「拡張機能」→「Apps Script」を開き、このコードを貼り付けて保存。
 * 3. 「デプロイ」→「新しいデプロイ」（更新時は「デプロイを管理」→新バージョン）→ 種類「ウェブアプリ」
 *    - 実行するユーザー：自分
 *    - アクセスできるユーザー：全員
 * 4. 発行されたURL（https://script.google.com/macros/s/.../exec）を
 *    src/data/site_config.ts の GAS_PV_ENDPOINT に貼り付ける。
 */

const ACCESS_LOG_HEADERS = [
  'timestamp',
  'date',
  'hour',
  'path',
  'slug',
  'title',
  'referrer',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'ip',
  'device',
  'ua',
  'session_id',
];

function getOrCreateAccessLogSheet(ss) {
  let sheet = ss.getSheetByName('access_log');
  if (!sheet) {
    sheet = ss.insertSheet('access_log');
    sheet.appendRow(ACCESS_LOG_HEADERS);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function doGet(e) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('pv');
  const rows = sheet.getDataRange().getValues();
  const items = [];
  for (let i = 1; i < rows.length; i++) {
    if (rows[i][0]) {
      items.push({
        slug: String(rows[i][0]),
        title: String(rows[i][1] || ''),
        count: Number(rows[i][2] || 0),
      });
    }
  }
  items.sort((a, b) => b.count - a.count);
  return ContentService.createTextOutput(JSON.stringify({ top: items.slice(0, 5) }))
    .setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const slug = String(body.slug || '').trim();
    const title = String(body.title || '').trim();
    const path = String(body.path || (slug ? '/news/' + slug : '')).trim();
    const referrer = String(body.referrer || '').trim();
    const utmSource = String(body.utmSource || '').trim();
    const utmMedium = String(body.utmMedium || '').trim();
    const utmCampaign = String(body.utmCampaign || '').trim();
    const ip = String(body.ip || '').trim();
    const device = String(body.device || '').trim();
    const ua = String(body.ua || '').trim();
    const sessionId = String(body.sessionId || '').trim();
    const shouldCountPv = body.countPv !== undefined ? Boolean(body.countPv) : Boolean(slug);

    if (!path && !slug) {
      return ContentService.createTextOutput(JSON.stringify({ ok: false }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    const now = new Date();
    const timestamp = Utilities.formatDate(now, 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss');
    const dateStr = Utilities.formatDate(now, 'Asia/Tokyo', 'yyyy-MM-dd');
    const hourStr = Utilities.formatDate(now, 'Asia/Tokyo', 'HH');

    const lock = LockService.getScriptLock();
    lock.waitLock(5000);
    try {
      const ss = SpreadsheetApp.getActiveSpreadsheet();

      // 1. 全ページのアクセスログを記録
      const logSheet = getOrCreateAccessLogSheet(ss);
      logSheet.appendRow([
        timestamp,
        dateStr,
        hourStr,
        path,
        slug,
        title,
        referrer,
        utmSource,
        utmMedium,
        utmCampaign,
        ip,
        device,
        ua,
        sessionId,
      ]);

      // 2. 記事ページのPVカウンターを更新（1セッション1記事1回）
      if (slug && shouldCountPv) {
        const pvSheet = ss.getSheetByName('pv');
        const rows = pvSheet.getDataRange().getValues();
        let foundRow = -1;
        for (let i = 1; i < rows.length; i++) {
          if (String(rows[i][0]) === slug) {
            foundRow = i + 1;
            break;
          }
        }
        if (foundRow > 0) {
          const cur = Number(pvSheet.getRange(foundRow, 3).getValue() || 0);
          pvSheet.getRange(foundRow, 3).setValue(cur + 1);
          if (title) pvSheet.getRange(foundRow, 2).setValue(title);
        } else {
          pvSheet.appendRow([slug, title, 1]);
        }
      }
    } finally {
      lock.releaseLock();
    }
    return ContentService.createTextOutput(JSON.stringify({ ok: true }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}
