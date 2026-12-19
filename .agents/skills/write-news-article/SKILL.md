---
name: write-news-article
description: YAPのサニタイズ済み中間JSON(.yap_cache/exported/*.json)と固有名詞辞書をもとに、担当記者ペルソナ別の高品質な新聞記事ドラフトを src/content/drafts/ に執筆する。
---

# 新聞記事ドラフト執筆スキル (`write-news-article`)

## 手順
1. 対象の中間JSON（`.yap_cache/exported/<video_id>.json`）を読み込む。
2. [docs/glossary.yaml](../../docs/glossary.yaml) と [src/data/reporters.ts](../../src/data/reporters.ts) を確認する。
3. **`timeline_digest`（配信全体の圧縮タイムライン）を通読**し、配信の「導入（企画・テーマ）」「中盤の転機・ハプニング」「終盤の結末・告知の核心」を把握する。その上で `peak_scenes` や `frequent_words` を補助的に参照する（ピークの一瞬だけを切り抜くのは避ける）。
4. カテゴリ（`配信速報`, `エンタメ・雑談`, `ゲーム・競技`, `データ調査`, `虚構コラム`）と担当記者（初期は `admin`）を選定する。
5. 自動字幕特有の誤表記を `glossary.yaml` と `frequent_words` を使って文脈補正する。確信度の低い引用には `<!-- 要確認: 字幕引用 MM:SS -->` を残す。
6. [src/content.config.ts](../../src/content.config.ts) のスキーマに厳密に従い、`src/content/drafts/<stream_date>-<video_id_lower>.md` として保存する。

## 執筆のコツ（定性記事らしさ・ファン愛）
- **数字を並べない**：`データ調査` 以外の記事では、コメント総数や毎分速度などの数字を見出し・本文の主役にしない。「公開統計によれば〜件が観測された」といった分析官口調を避け、現場を見守るファン兼記者の視点で描く。
- **具体的な場面を描く**：`peak_scenes` の字幕テキストから、配信者の特徴的な発言・ツッコミ・予想外の展開を拾い、読み物として面白いストーリーに仕立てる。
- **見出しの工夫**：「〇〇について言及」のような機械的見出しを避け、出来事の面白さや愛嬌が伝わる新聞見出しにする。
- 個人名（リスナー）・スパチャ額・同接数は絶対に書かない。
