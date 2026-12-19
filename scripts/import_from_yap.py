"""
YAPから出力されたサニタイズ済み中間JSON(.yap_cache/exported/*.json)を読み込み、
YNPの stg プレビュー用ドラフト(src/content/drafts/*.md)を生成するスクリプト。
"""

import argparse
import glob
import json
import os
import re
from typing import Any, Dict, Optional

YNP_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_IN_DIR = os.path.join(YNP_ROOT, ".yap_cache", "exported")
DRAFTS_DIR = os.path.join(YNP_ROOT, "src", "content", "drafts")
NEWS_DIR = os.path.join(YNP_ROOT, "src", "content", "news")

STYLE_TO_REPORTER = {
    "nikkei_like": ("admin", "データ調査"),
    "asahi_like": ("admin", "エンタメ・雑談"),
    "yomiuri_like": ("admin", "エンタメ・雑談"),
    "mainichi_like": ("admin", "虚構コラム"),
    "sankei_like": ("admin", "ゲーム・競技"),
    "neutral": ("admin", "配信速報"),
}


def sanitize_slug(text: str) -> str:
    return re.sub(r"[^a-zA-Z0-9_-]+", "-", text).strip("-").lower()


def escape_yaml_str(text: str) -> str:
    return (text or "").replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ").strip()


def pick_best_candidate(data: Dict[str, Any], preferred_style: Optional[str]) -> Optional[Dict[str, Any]]:
    candidates = data.get("draft_candidates") or []
    if not candidates:
        return None
    if preferred_style:
        matched = [c for c in candidates if c.get("style") == preferred_style]
        if matched:
            candidates = matched
    return sorted(candidates, key=lambda c: float(c.get("newsworthiness_score", 0)), reverse=True)[0]


def build_markdown(data: Dict[str, Any], preferred_style: Optional[str]) -> str:
    meta = data.get("video_meta") or {}
    stats = data.get("safe_stats") or {}
    peaks = stats.get("excitement_peaks") or []
    candidate = pick_best_candidate(data, preferred_style)

    video_id = meta.get("video_id", "unknown")
    stream_date = meta.get("stream_date") or "2026-12-18"
    member = meta.get("channel_display_name") or "ゆうぎり高校"
    source_title = meta.get("title") or video_id
    source_url = meta.get("youtube_url") or f"https://www.youtube.com/watch?v={video_id}"
    start_sec = int(peaks[0].get("peak_elapsed_sec", 0)) if peaks else 0

    if candidate:
        style = candidate.get("style", "neutral")
        reporter, category = STYLE_TO_REPORTER.get(style, ("asagiri", "配信速報"))
        title = candidate.get("headline") or source_title
        lead = candidate.get("lead") or f"{member}の公開配信アーカイブより注目トピックを報じる。"
        body = candidate.get("body") or ""
        listener_voice = candidate.get("listener_voice") or ""
        outlook = candidate.get("background_outlook") or ""
    else:
        reporter, category = ("data_team", "配信速報")
        title = f"【配信レポート】{source_title}"
        lead = f"{member}による公開配信（コメント総数 {stats.get('comment_count', 0)} 件）のハイライト。"
        body = "（YAPのトピック記事が未生成のため、統計サマリーからドラフトを作成しました。人間による加筆を行ってください。）"
        listener_voice = ""
        outlook = ""

    lines = [
        "---",
        f'title: "{escape_yaml_str(title)}"',
        f'lead: "{escape_yaml_str(lead)}"',
        f'publishedAt: "{stream_date}"',
        f'category: "{category}"',
        f'reporter: "{reporter}"',
        f'targetMember: "{escape_yaml_str(member)}"',
        f'youtubeId: "{video_id}"',
        f"youtubeStartSec: {start_sec}",
        f'sourceTitle: "{escape_yaml_str(source_title)}"',
        f'sourceUrl: "{source_url}"',
        'tags: ["YAP自動抽出", "要監修"]',
        "---",
        "",
        body.strip(),
        "",
    ]

    if listener_voice:
        lines.extend(["## 視聴者の反応（全体傾向）", "", listener_voice.strip(), ""])

    if outlook:
        lines.extend(["## 背景・今後の注目点", "", outlook.strip(), ""])

    if peaks:
        lines.append("## 配信内の盛り上がりピーク（YAP統計）")
        lines.append("")
        for p in peaks[:3]:
            ts = p.get("peak_timestamp_str", "")
            topic = p.get("inferred_topic", "")
            lines.append(f"- **{ts}頃**: {topic}")
        lines.append("")

    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser(description="YAP中間JSONからYNPドラフトMarkdownを生成")
    parser.add_argument("--in-dir", default=DEFAULT_IN_DIR, help="中間JSONディレクトリ")
    parser.add_argument("--style", default=None, help="優先する記事スタイル (例: asahi_like, nikkei_like)")
    parser.add_argument("--force", action="store_true", help="既存のドラフトを上書きする")
    args = parser.parse_args()

    os.makedirs(DRAFTS_DIR, exist_ok=True)
    json_files = sorted(glob.glob(os.path.join(args.in_dir, "*.json")))
    if not json_files:
        print(f"[info] no exported json files found in {args.in_dir}")
        return

    created = 0
    for path in json_files:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)

        meta = data.get("video_meta") or {}
        video_id = meta.get("video_id", os.path.splitext(os.path.basename(path))[0])
        stream_date = meta.get("stream_date") or "2026-12-18"
        slug = f"{stream_date}-{sanitize_slug(video_id)}"

        draft_path = os.path.join(DRAFTS_DIR, f"{slug}.md")
        prod_path = os.path.join(NEWS_DIR, f"{slug}.md")

        if os.path.exists(prod_path) and not args.force:
            print(f"[skip] already published: {prod_path}")
            continue
        if os.path.exists(draft_path) and not args.force:
            print(f"[skip] draft exists: {draft_path}")
            continue

        md_content = build_markdown(data, args.style)
        with open(draft_path, "w", encoding="utf-8") as f:
            f.write(md_content)
        created += 1
        print(f"[ok] draft created -> {draft_path}")

    print(f"Done. Created {created} draft(s).")


if __name__ == "__main__":
    main()
