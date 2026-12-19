import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

const articleSchema = z.object({
  title: z.string(),
  lead: z.string(),
  publishedAt: z.coerce.date(),
  category: z.enum([
    '配信速報',
    'エンタメ・雑談',
    'ゲーム・競技',
    'データ調査',
    '虚構コラム',
  ]),
  reporter: z.string(),
  targetMember: z.string().default('ゆうぎり高校'),
  youtubeId: z.string().optional(),
  youtubeStartSec: z.number().int().nonnegative().optional(),
  sourceTitle: z.string().optional(),
  sourceUrl: z.string().url().optional(),
  isLead: z.boolean().default(false),
  ogFocus: z.enum(['left', 'right', 'center']).default('right'),
  ogStyle: z.enum(['auto', 'text']).default('auto'),
  tags: z.array(z.string()).default([]),
});

export const collections = {
  news: defineCollection({
    loader: glob({ pattern: '**/*.md', base: './src/content/news' }),
    schema: articleSchema,
  }),
  drafts: defineCollection({
    loader: glob({ pattern: '**/*.md', base: './src/content/drafts' }),
    schema: articleSchema,
  }),
};
