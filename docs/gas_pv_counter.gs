/**
 * ゆうぎり非公式新聞部 PVカウンター & 注目記事API (Google Apps Script用)
 *
 * 【セットアップ手順】
 * 1. Googleスプレッドシートを新規作成し、1シート目の名前を「pv」にする（1行目: slug | title | count）。
 * 2. 「拡張機能」→「Apps Script」を開き、このコードを貼り付けて保存。
 * 3. 「デプロイ」→「新しいデプロイ」→ 種類「ウェブアプリ」
 *    - 実行するユーザー：自分
 *    - アクセスできるユーザー：全員
 * 4. 発行されたURL（https://script.google.com/macros/s/.../exec）を
 *    src/data/site_config.ts の GAS_PV_ENDPOINT に貼り付ける。
 */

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
    const body = JSON.parse(e.postData.contents || '{}');
    const slug = String(body.slug || '').trim();
    const title = String(body.title || '').trim();
    if (!slug) {
      return ContentService.createTextOutput(JSON.stringify({ ok: false }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    const lock = LockService.getScriptLock();
    lock.waitLock(5000);
    try {
      const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('pv');
      const rows = sheet.getDataRange().getValues();
      let foundRow = -1;
      for (let i = 1; i < rows.length; i++) {
        if (String(rows[i][0]) === slug) {
          foundRow = i + 1;
          break;
        }
      }
      if (foundRow > 0) {
        const cur = Number(sheet.getRange(foundRow, 3).getValue() || 0);
        sheet.getRange(foundRow, 3).setValue(cur + 1);
        if (title) sheet.getRange(foundRow, 2).setValue(title);
      } else {
        sheet.appendRow([slug, title, 1]);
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
