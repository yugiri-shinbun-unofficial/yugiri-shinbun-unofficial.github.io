"""
YAPから出力されたサニタイズ済み中間JSON(.yap_cache/exported/*.json)を読み込み、
YNPの stg プレビュー用ドラフト(src/content/drafts/*.md)を複数案生成するスクリプト。

主な機能:
- 字幕ダイジェスト(timeline_digest) / peak_scenes / draft_candidates がある配信を対象に、
  同じ配信(video_id)から異なる切り口で複数案のドラフトを生成する。
- スラグは `{stream_date}-{video_id_lower}-{variant_suffix}.md` 形式で衝突を回避。
- 環境変数 GEMINI_API_KEY が設定されている場合は Gemini API による複数案生成を優先し、
  未設定時やAPI失敗時はローカルの構造化ルールで複数案を生成する。
"""

import argparse
import glob
import json
import os
import re
import urllib.error
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

YNP_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_IN_DIR = os.path.join(YNP_ROOT, ".yap_cache", "exported")
DRAFTS_DIR = os.path.join(YNP_ROOT, "src", "content", "drafts")
NEWS_DIR = os.path.join(YNP_ROOT, "src", "content", "news")

STYLE_TO_REPORTER = {
    "nikkei_like": ("admin", "データ調査"),
    "asahi_like": ("admin", "エンタメ・雑談"),
    "yomiuri_like": ("admin", "エンタメ・雑談"),
    "mainichi_like": ("admin", "コラム"),
    "sankei_like": ("admin", "ゲーム・競技"),
    "neutral": ("admin", "配信速報"),
}

ALLOWED_CATEGORIES = {
    "配信速報",
    "エンタメ・雑談",
    "ゲーム・競技",
    "データ調査",
    "コラム",
}


def sanitize_slug(text: str) -> str:
    return re.sub(r"[^a-zA-Z0-9_-]+", "-", text).strip("-").lower()


def escape_yaml_str(text: str) -> str:
    return (text or "").replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ").strip()


def has_subtitle_or_topic_data(data: Dict[str, Any]) -> bool:
    """字幕ダイジェスト・盛り上がりシーン・記事候補のいずれかが存在するか判定する。"""
    td_blocks = (data.get("timeline_digest") or {}).get("blocks") or []
    peaks = data.get("peak_scenes") or []
    candidates = data.get("draft_candidates") or []
    return bool(td_blocks or peaks or candidates)


def format_frontmatter_and_body(
    *,
    title: str,
    lead: str,
    published_at: str,
    category: str,
    reporter: str,
    member: str,
    video_id: str,
    start_sec: int,
    source_title: str,
    source_url: str,
    tags: List[str],
    body: str,
) -> str:
    safe_category = category if category in ALLOWED_CATEGORIES else "エンタメ・雑談"
    lines = [
        "---",
        f'title: "{escape_yaml_str(title)}"',
        f'lead: "{escape_yaml_str(lead)}"',
        f'publishedAt: "{escape_yaml_str(published_at)}"',
        f'category: "{safe_category}"',
        f'reporter: "{escape_yaml_str(reporter)}"',
        f'targetMember: "{escape_yaml_str(member)}"',
        f'youtubeId: "{escape_yaml_str(video_id)}"',
        f"youtubeStartSec: {max(0, int(start_sec))}",
        f'sourceTitle: "{escape_yaml_str(source_title)}"',
        f'sourceUrl: "{escape_yaml_str(source_url)}"',
        f"tags: {json.dumps(tags, ensure_ascii=False)}",
        "---",
        "",
        body.strip(),
        "",
    ]
    return "\n".join(lines)


def _select_digest_blocks(blocks: List[Dict[str, Any]], max_blocks: int = 12) -> List[Dict[str, Any]]:
    """序盤・ピーク・終盤をバランスよく抽出してLLM/テンプレートに渡す。"""
    if len(blocks) <= max_blocks:
        return blocks
    selected_idx = {0, 1, len(blocks) - 2, len(blocks) - 1}
    for idx, b in enumerate(blocks):
        if b.get("is_peak"):
            selected_idx.add(idx)
    step = max(1, len(blocks) // max_blocks)
    for idx in range(0, len(blocks), step):
        if len(selected_idx) >= max_blocks:
            break
        selected_idx.add(idx)
    return [blocks[i] for i in sorted(selected_idx)[:max_blocks]]


def generate_variants_with_gemini(
    data: Dict[str, Any], variants: int
) -> Optional[List[Tuple[str, Dict[str, Any]]]]:
    """GEMINI_API_KEY が設定されている場合、字幕ダイジェストから複数案を生成する。"""
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        return None

    meta = data.get("video_meta") or {}
    blocks = _select_digest_blocks((data.get("timeline_digest") or {}).get("blocks") or [], 16)
    peaks = data.get("peak_scenes") or []
    if not blocks and not peaks:
        return None

    digest_text = "\n".join(
        f"[{b.get('timestamp', '')}] {'★ピーク ' if b.get('is_peak') else ''}{b.get('text', '')[:260]}"
        for b in blocks
    )
    peaks_text = "\n".join(
        f"- {p.get('timestamp_str', '')} ({p.get('elapsed_sec', 0)}s): {p.get('transcript_excerpt', '')[:220]}"
        for p in peaks[:5]
    )

    prompt = f"""あなたは「ゆうぎり高校非公式新聞部」の記者です。以下の公開配信データをもとに、異なる切り口の新聞記事ドラフトを{variants}案作成してください。

厳守事項:
- 公式・公認と誤認される表現は禁止（「非公式」「ファンサイト」視点）。
- リスナー個人名・ID、スパチャ額、同時接続数は絶対に出さない。
- 常体（「〜だ」「〜である」）の新聞調。`データ調査` 以外のカテゴリではコメント数等の数値を主役にしない。
- 各案は `suffix`（英小文字: digest, highlight, column 等）、`category`（配信速報 / エンタメ・雑談 / ゲーム・競技 / データ調査 / コラム のいずれか）、`title`、`lead`、`youtubeStartSec`（整数）、`body`（Markdown、`##` 見出しで構造化）をJSON配列で返すこと。

配信メタ:
- 配信者: {meta.get('channel_display_name', 'ゆうぎり高校')}
- タイトル: {meta.get('title', '')}
- 配信日: {meta.get('stream_date', '')}

タイムライン抜粋:
{digest_text}

盛り上がりシーン:
{peaks_text}
"""

    model = os.environ.get("GEMINI_MODEL", "gemini-2.5-flash")
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={api_key}"
    payload = {
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {"responseMimeType": "application/json", "temperature": 0.7},
    }
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=45) as resp:
            res_json = json.loads(resp.read().decode("utf-8"))
        text = res_json["candidates"][0]["content"]["parts"][0]["text"]
        items = json.loads(text)
        if not isinstance(items, list) or not items:
            return None
        out: List[Tuple[str, Dict[str, Any]]] = []
        for idx, item in enumerate(items[:variants]):
            suffix = sanitize_slug(str(item.get("suffix") or f"v{idx + 1}")) or f"v{idx + 1}"
            out.append((suffix, item))
        return out
    except (urllib.error.URLError, KeyError, IndexError, json.JSONDecodeError, TimeoutError) as e:
        print(f"[warn] Gemini generation skipped ({e}); falling back to local template.")
        return None


def build_variants_from_candidates(
    data: Dict[str, Any], preferred_style: Optional[str], variants: int
) -> List[Tuple[str, str]]:
    """YAP側の draft_candidates が存在する場合、異なる切り口の上位N件を複数案として生成する。"""
    meta = data.get("video_meta") or {}
    stats = data.get("safe_stats") or {}
    peaks = stats.get("excitement_peaks") or []
    candidates = list(data.get("draft_candidates") or [])

    if preferred_style:
        preferred = [c for c in candidates if c.get("style") == preferred_style]
        others = [c for c in candidates if c.get("style") != preferred_style]
        candidates = sorted(preferred, key=lambda c: float(c.get("newsworthiness_score", 0)), reverse=True) + \
                     sorted(others, key=lambda c: float(c.get("newsworthiness_score", 0)), reverse=True)
    else:
        candidates = sorted(candidates, key=lambda c: float(c.get("newsworthiness_score", 0)), reverse=True)

    # 同じ切り口(style + topic)の重複を避けつつ最大 variants 件を選ぶ
    picked: List[Dict[str, Any]] = []
    seen_keys = set()
    for c in candidates:
        key = (c.get("style", ""), c.get("topic_id", c.get("headline", "")))
        if key in seen_keys:
            continue
        seen_keys.add(key)
        picked.append(c)
        if len(picked) >= variants:
            break

    video_id = meta.get("video_id", "unknown")
    stream_date = meta.get("stream_date") or "2026-12-18"
    member = meta.get("channel_display_name") or "ゆうぎり高校"
    source_title = meta.get("title") or video_id
    source_url = meta.get("youtube_url") or f"https://www.youtube.com/watch?v={video_id}"
    start_sec = int(peaks[0].get("peak_elapsed_sec", 0)) if peaks else 0

    results: List[Tuple[str, str]] = []
    for idx, candidate in enumerate(picked):
        style = candidate.get("style", "neutral")
        reporter, category = STYLE_TO_REPORTER.get(style, ("admin", "配信速報"))
        title = candidate.get("headline") or source_title
        lead = candidate.get("lead") or f"{member}の公開配信アーカイブより注目トピックを報じる。"
        body_parts = [str(candidate.get("body") or "").strip()]
        if candidate.get("listener_voice"):
            body_parts.extend(["", "## 視聴者の反応（全体傾向）", "", str(candidate["listener_voice"]).strip()])
        if candidate.get("background_outlook"):
            body_parts.extend(["", "## 背景・今後の注目点", "", str(candidate["background_outlook"]).strip()])

        suffix = sanitize_slug(style.replace("_like", "")) or f"v{idx + 1}"
        if any(s == suffix for s, _ in results):
            suffix = f"{suffix}-{idx + 1}"

        md = format_frontmatter_and_body(
            title=title,
            lead=lead,
            published_at=stream_date,
            category=category,
            reporter=reporter,
            member=member,
            video_id=video_id,
            start_sec=start_sec,
            source_title=source_title,
            source_url=source_url,
            tags=["YAP自動抽出", "複数案", "要監修"],
            body="\n".join(body_parts),
        )
        results.append((suffix, md))
    return results


def build_variants_from_timeline(data: Dict[str, Any], variants: int) -> List[Tuple[str, str]]:
    """timeline_digest / peak_scenes から異なる切り口の複数案(最大3案)をローカル生成する。"""
    meta = data.get("video_meta") or {}
    stats = data.get("safe_stats") or {}
    td_blocks = (data.get("timeline_digest") or {}).get("blocks") or []
    peaks = data.get("peak_scenes") or []
    excitement_peaks = stats.get("excitement_peaks") or []

    video_id = meta.get("video_id", "unknown")
    stream_date = meta.get("stream_date") or "2026-12-18"
    member = meta.get("channel_display_name") or "ゆうぎり高校"
    source_title = meta.get("title") or video_id
    source_url = meta.get("youtube_url") or f"https://www.youtube.com/watch?v={video_id}"
    duration_str = meta.get("stream_duration_str") or ""

    default_start = int(
        (peaks[0].get("elapsed_sec") if peaks else 0)
        or (excitement_peaks[0].get("peak_elapsed_sec") if excitement_peaks else 0)
    )

    sample_blocks = _select_digest_blocks(td_blocks, 6)
    timeline_lines = [
        f"- **{b.get('timestamp', '00:00')}**: {(b.get('text') or '').strip()[:180]}"
        for b in sample_blocks
        if (b.get("text") or "").strip()
    ]
    peak_lines = [
        f"- **{p.get('timestamp_str', '')}頃**（盛り上がりワード: {', '.join(p.get('peak_words') or []) or '注目場面'}）\n  > {(p.get('transcript_excerpt') or '').strip()[:200]}"
        for p in peaks[:3]
    ]

    all_specs: List[Tuple[str, str, str, str, int, str]] = []

    # 案1: 配信速報（全体ダイジェスト）
    body1 = [
        f"{member}による公開配信「{source_title}」{f'（配信時間：{duration_str}）' if duration_str else ''}の全体構成と主なトピックを速報としてまとめた。",
        "",
        "## 配信の流れ（タイムライン抜粋）",
        "",
        *(timeline_lines or ["- （タイムライン抜粋を確認して加筆してください）"]),
        "",
        "## 編集部メモ（要確認）",
        "",
        "<!-- 要確認: 自動字幕をもとに構成しているため、固有名詞・発言ニュアンスを元配信で確認のうえ調整してください -->",
    ]
    all_specs.append((
        "digest",
        "配信速報",
        f"{member}、公開配信「{source_title}」を実施　序盤から終盤までの見どころを総括",
        f"{member}の公開配信アーカイブから、配信全体の流れと注目トピックをタイムラインに沿って整理した。",
        default_start,
        "\n".join(body1),
    ))

    # 案2: エンタメ・雑談（盛り上がりシーン深掘り）
    peak_start = int(peaks[0].get("elapsed_sec", default_start)) if peaks else default_start
    body2 = [
        f"配信「{source_title}」の中で、チャット欄が大きく沸いた注目シーンに焦点を当てて振り返る。",
        "",
        "## 注目されたハイライト場面",
        "",
        *(peak_lines or ["- （盛り上がりシーンを元配信からピックアップして加筆してください）"]),
        "",
        "## コメント欄の雰囲気",
        "",
        "配信当日は終始温かい声援やツッコミが飛び交い、印象的な場面ではチャット欄が一斉に盛り上がりを見せた。",
    ]
    all_specs.append((
        "highlight",
        "エンタメ・雑談",
        f"{member}、「{source_title}」で名場面連発　視聴者が沸いた注目シーンを振り返る",
        f"{member}の配信で特に反響が大きかった場面を中心に、印象的なやり取りや見どころをピックアップした。",
        peak_start,
        "\n".join(body2),
    ))

    # 案3: コラム（構成・振り返り視点）
    tail_start = int(peaks[-1].get("elapsed_sec", default_start)) if peaks else default_start
    body3 = [
        f"今回の配信「{source_title}」は、導入から終盤にかけてのテンポや掛け合いが光る内容となった。",
        "",
        "## 配信の構成と空気感",
        "",
        "序盤の企画導入から中盤の展開、そして終盤の締めくくりまで、配信者ならではの空気感が随所に表れていた。",
        "",
        "## 今後の注目ポイント",
        "",
        "<!-- 要確認: 次回配信の告知や関連企画があれば追記してください -->",
        "今回の配信で語られたエピソードや今後の展開についても、引き続きファンの間で注目が集まりそうだ。",
    ]
    all_specs.append((
        "column",
        "コラム",
        f"【視点】{member}「{source_title}」に見る配信の魅力と空気感",
        f"配信全体のトーンや視聴者との掛け合いに注目し、今回のアーカイブが持つ魅力をコラムとしてまとめた。",
        tail_start,
        "\n".join(body3),
    ))

    results: List[Tuple[str, str]] = []
    for suffix, category, title, lead, start_sec, body in all_specs[:variants]:
        md = format_frontmatter_and_body(
            title=title,
            lead=lead,
            published_at=stream_date,
            category=category,
            reporter="admin",
            member=member,
            video_id=video_id,
            start_sec=start_sec,
            source_title=source_title,
            source_url=source_url,
            tags=["YAP自動抽出", "複数案", "要監修"],
            body=body,
        )
        results.append((suffix, md))
    return results


def build_draft_variants(
    data: Dict[str, Any], preferred_style: Optional[str], variants: int
) -> List[Tuple[str, str]]:
    """中間JSONから複数案 (suffix, markdown) のリストを生成する。"""
    meta = data.get("video_meta") or {}
    video_id = meta.get("video_id", "unknown")
    stream_date = meta.get("stream_date") or "2026-12-18"
    member = meta.get("channel_display_name") or "ゆうぎり高校"
    source_title = meta.get("title") or video_id
    source_url = meta.get("youtube_url") or f"https://www.youtube.com/watch?v={video_id}"

    # 1) Gemini API が利用可能でタイムライン/ピークがある場合はLLMで複数案を生成
    gemini_items = generate_variants_with_gemini(data, variants)
    if gemini_items:
        results: List[Tuple[str, str]] = []
        for suffix, item in gemini_items:
            md = format_frontmatter_and_body(
                title=str(item.get("title") or source_title),
                lead=str(item.get("lead") or f"{member}の公開配信より注目トピックを報じる。"),
                published_at=stream_date,
                category=str(item.get("category") or "エンタメ・雑談"),
                reporter="admin",
                member=member,
                video_id=video_id,
                start_sec=int(item.get("youtubeStartSec") or 0),
                source_title=source_title,
                source_url=source_url,
                tags=["YAP自動抽出", "AI複数案", "要監修"],
                body=str(item.get("body") or ""),
            )
            results.append((suffix, md))
        return results

    # 2) YAP側に draft_candidates がある場合は複数候補から生成
    if data.get("draft_candidates"):
        return build_variants_from_candidates(data, preferred_style, variants)

    # 3) timeline_digest / peak_scenes からローカル複数案を生成
    return build_variants_from_timeline(data, variants)


def main() -> None:
    parser = argparse.ArgumentParser(description="YAP中間JSONからYNPドラフトMarkdown(複数案)を生成")
    parser.add_argument("--in-dir", default=DEFAULT_IN_DIR, help="中間JSONディレクトリ")
    parser.add_argument("--video-id", default=None, help="特定の video_id のみ処理する")
    parser.add_argument("--style", default=None, help="優先する記事スタイル (例: asahi_like, nikkei_like)")
    parser.add_argument("--variants", type=int, default=3, help="1配信あたりの生成案数 (デフォルト: 3)")
    parser.add_argument("--include-empty", action="store_true", help="字幕・ダイジェストが無い配信も対象にする")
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
        if args.video_id and video_id != args.video_id:
            continue

        if not args.include_empty and not has_subtitle_or_topic_data(data):
            print(f"[skip] no subtitle/digest/topic data: {video_id}")
            continue

        stream_date = meta.get("stream_date") or "2026-12-18"
        base_slug = f"{stream_date}-{sanitize_slug(video_id)}"
        variants = build_draft_variants(data, args.style, max(1, args.variants))

        for suffix, md_content in variants:
            slug = f"{base_slug}-{suffix}" if len(variants) > 1 or args.variants > 1 else base_slug
            draft_path = os.path.join(DRAFTS_DIR, f"{slug}.md")
            prod_path = os.path.join(NEWS_DIR, f"{slug}.md")

            if os.path.exists(prod_path) and not args.force:
                print(f"[skip] already published: {prod_path}")
                continue
            if os.path.exists(draft_path) and not args.force:
                print(f"[skip] draft exists: {draft_path}")
                continue

            with open(draft_path, "w", encoding="utf-8") as f:
                f.write(md_content)
            created += 1
            print(f"[ok] draft created -> {draft_path}")

    print(f"Done. Created {created} draft(s).")


if __name__ == "__main__":
    main()
