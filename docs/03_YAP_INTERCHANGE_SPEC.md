# YAP ↔ YNP サニタイズ済み中間JSON 連携仕様 (v1.0)

## 1. 基本方針（ホワイトリスト方式）
`yg_analyze_portal` (YAP) から `yg-newsportal` (YNP) へデータを渡す際は、ブラックリストではなく**ホワイトリスト方式（明示的に許可されたフィールドのみを抽出）**を採用します。

### 絶対に渡さないデータ（YAP側で完全遮断）
- リスナー個人の識別情報（`author`, `author_id`, `user_ranking`, `superchat_ranking`, `superchat_events`）
- 収益関連指標（`total_superchat`, `comment_flow[].superchat_amount`）
- 同接詳細（`concurrent_viewers`）
- メンバー限定・有料限定コンテンツ（タイトル等から除外判定）

---

## 2. 中間JSONスキーマ (`<video_id>.json`)

```json
{
  "schema_version": "1.0",
  "exported_at": "2026-12-18T19:55:00+09:00",
  "video_meta": {
    "video_id": "aJqThgAu5mE",
    "title": "配信タイトル",
    "channel_name": "篠崎シャノン / ゆうぎり高校",
    "channel_display_name": "篠崎シャノン",
    "stream_date": "2026-11-10",
    "stream_duration_str": "01:24:15",
    "category": "stream",
    "youtube_url": "https://www.youtube.com/watch?v=aJqThgAu5mE"
  },
  "safe_stats": {
    "comment_count": 1240,
    "excitement_peaks": [
      {
        "peak_elapsed_sec": 1480,
        "peak_timestamp_str": "00:24:40",
        "comment_count": 55,
        "frequent_words": [{ "word": "猫", "count": 5 }],
        "inferred_topic": "「猫」に関する盛り上がり"
      }
    ],
    "comment_flow": [
      {
        "start_str": "00:00:00",
        "start_elapsed_sec": 0,
        "comment_count": 85,
        "comments_per_min": 42.5
      }
    ]
  },
  "topics": [
    {
      "topic_id": "T1",
      "topic_title": "トピック見出し",
      "keywords": ["キーワード1", "キーワード2"],
      "core_event": "出来事の要約",
      "streamer_statements": ["発言抜粋"],
      "newsworthiness_score": 8.5,
      "article_type": "entertainment",
      "time_span_str": "00:24:00 - 00:30:00"
    }
  ],
  "draft_candidates": [
    {
      "topic_id": "T1",
      "style": "asahi_like",
      "headline": "記事見出し",
      "lead": "リード文",
      "body": "本文",
      "listener_voice": "全体傾向としての視聴者反応",
      "background_outlook": "背景・今後の展望",
      "newsworthiness_score": 8.5
    }
  ]
}
```

---

## 3. 実行コマンド例

1. **YAP側で中間JSONをエクスポート（ローカルキャッシュへ出力）**
   ```powershell
   # news_data が生成済みの配信を最大5件エクスポート
   python c:\Users\htlab\dev\yg_analyze_portal\tools\export_for_newsportal.py --with-news-only --latest 5
   ```

2. **YNP側で中間JSONから `src/content/drafts/` へドラフトMarkdownを生成**
   ```powershell
   python scripts\import_from_yap.py
   ```

3. **stgプレビュー確認 → 監修 → 本番公開**
   - `npm run dev` でブラウザ確認・加筆修正
   - 問題なければ `src/content/drafts/<slug>.md` を `src/content/news/<slug>.md` へ移動して `git push`
