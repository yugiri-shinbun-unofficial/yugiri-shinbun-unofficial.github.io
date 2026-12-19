import reportersData from './reporters.json';

export interface Reporter {
  id: string;
  name: string;
  role: string;
  bio: string;
  badge: string;
  badgeColor: string;
  avatarUrl?: string;
  isGuest?: boolean;
}

const list: Reporter[] = reportersData;

export const REPORTERS: Record<string, Reporter> = Object.fromEntries(
  list.map((r) => [r.id, r])
);

export const REPORTER_LIST: Reporter[] = list;

export function getReporter(id: string): Reporter {
  return (
    REPORTERS[id] ?? {
      id,
      name: id,
      role: '特派員・寄稿',
      bio: 'ゆうぎり高校非公式新聞部 寄稿者',
      badge: '寄',
      badgeColor: '#4b5563',
      isGuest: true,
    }
  );
}
