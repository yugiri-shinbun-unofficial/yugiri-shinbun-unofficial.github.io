---
name: write-news-article
description: YAPのサニタイズ済み中間JSON(.yap_cache/exported/*.json)と固有名詞辞書をもとに、話題リスト抽出(.yap_cache/topics/*.json)や担当記者ペルソナ別の高品質な新聞記事ドラフト執筆を src/content/drafts/ に実行する。
---

# 新聞記事ドラフト執筆スキル (`write-news-article`)

## Step 1: 話題リスト抽出モード（`.yap_cache/topics/<video_id>.json` 生成）
Studio の「Step 1: 話題抽出プロンプト」等から話題リスト作成を依頼された場合：
1. `.yap_cache/exported/<video_id>.json` の `timeline_digest` と `peak_scenes` を通読する。
2. 記事化できそうな話題をすべて抽出し、`.yap_cache/topics/<video_id>.json` に以下の形式で保存する：
```json
{
  "video_id": "<video_id>",
  "updated_at": "ISO8601",
  "topics": [
    {
      "id": "topic-1",
      "title": "新聞見出し風の話題タイトル",
      "timestamp": "HH:MM:SS - HH:MM:SS",
      "start_sec": 120,
      "category": "配信速報 | エンタメ・雑談 | ゲーム・競技 | データ調査 | コラム",
      "summary": "何が起きたか・どんなやり取りがあったかの要約",
      "appeal": "記事にしたときの面白さ・注目点"
    }
  ]
}
```

## Step 2: 記事執筆モード（`src/content/drafts/` 生成）
1. 対象の中間JSON（`.yap_cache/exported/<video_id>.json`）を読み込む。
2. [docs/glossary.yaml](../../docs/glossary.yaml) と [src/data/reporters.ts](../../src/data/reporters.ts) を確認する。
3. **`timeline_digest`（配信全体の圧縮タイムライン）を通読**し、指定された話題の前後文脈・導入・転機・オチを把握する。その上で `peak_scenes` を補助的に参照する。
4. カテゴリ（`配信速報`, `エンタメ・雑談`, `ゲーム・競技`, `データ調査`, `コラム`）と担当記者（初期は `admin`）を選定する。
5. 自動字幕特有の誤表記を `glossary.yaml` と `frequent_words` を使って文脈補正する。確信度の低い引用には `<!-- 要確認: 字幕引用 MM:SS -->` を残す。
6. [src/content.config.ts](../../src/content.config.ts) のスキーマに厳密に従い、1配信から複数記事を作る場合は `src/content/drafts/<stream_date>-<video_id_lower>-<topic_slug>.md`（例: `-goods`, `-choco`, `-collab` 等）として保存する。

## 執筆のコツ（定性記事らしさ・ネタバレ配慮・元配信誘導）
- **ネタバレしすぎない（引きを作る）**：配信内容を最初から最後まで逐一書き起こさず、「何が起きてどんな空気感だったか」の見どころ・入り口を中心に描く。オチや細部の掛け合いまで全部書き切らず、読者が「元配信を見てみたい」と思える余白を残す。
- **ボリューム感と構成**：1記事あたり本文 400〜700字程度を目安に、テンポ良く読める新聞記事にする。
- **他トピックへの言及＋元配信誘導**：記事の末尾では、今回深掘りしなかった他の注目トピックにも1〜2行で軽く触れ、「実際の掛け合いや詳細はぜひ元配信アーカイブで確認してほしい」と元配信へ誘導する。
- **数字を並べない**：`データ調査` 以外の記事では、コメント総数や毎分速度などの数字を見出し・本文の主役にしない。「公開統計によれば〜件が観測された」といった分析官口調を避け、現場を見守るファン兼記者の視点で描く。
- **具体的な場面を描く**：`timeline_digest` や `peak_scenes` の字幕テキストから、配信者の特徴的な発言・ツッコミ・予想外の展開を拾い、読み物として面白いストーリーに仕立てる。
- **見出しの工夫**：「〇〇について言及」のような機械的見出しを避け、出来事の面白さや愛嬌が伝わる新聞見出しにする。
- 個人名（リスナー）・スパチャ額・同接数は絶対に書かない。
