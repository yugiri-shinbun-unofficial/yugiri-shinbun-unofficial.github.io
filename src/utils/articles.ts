import { getCollection, type CollectionEntry } from 'astro:content';

export type ArticleEntry =
  | (CollectionEntry<'news'> & { isDraft: false })
  | (CollectionEntry<'drafts'> & { isDraft: true });

export const CATEGORIES = [
  '配信速報',
  'エンタメ・雑談',
  'ゲーム・競技',
  'データ調査',
  '虚構コラム',
] as const;

/**
 * 本番(prod)では `news` のみ、開発プレビュー(dev/stg)では `drafts` も含めて返す。
 */
export async function getAllArticles(): Promise<ArticleEntry[]> {
  const published = (await getCollection('news')).map((entry) => ({
    ...entry,
    isDraft: false as const,
  }));

  const includeDrafts = import.meta.env.DEV || process.env.SHOW_DRAFTS === 'true';
  const drafts = includeDrafts
    ? (await getCollection('drafts')).map((entry) => ({
        ...entry,
        isDraft: true as const,
      }))
    : [];

  return [...drafts, ...published].sort(
    (a, b) => b.data.publishedAt.getTime() - a.data.publishedAt.getTime()
  );
}

export function formatJpDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}年${m}月${d}日`;
}

export function formatShortDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}/${m}/${d}`;
}

export function getActiveCategories(articles: ArticleEntry[]): string[] {
  const existing = new Set(articles.map((a) => a.data.category));
  return CATEGORIES.filter((cat) => existing.has(cat));
}

export function getActiveReporterIds(articles: ArticleEntry[]): Set<string> {
  return new Set(articles.map((a) => a.data.reporter));
}
