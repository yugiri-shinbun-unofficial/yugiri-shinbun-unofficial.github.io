import type { APIRoute } from 'astro';
import fs from 'node:fs';
import path from 'node:path';
import satori from 'satori';
import { Resvg } from '@resvg/resvg-js';
import sharp from 'sharp';
import { getAllArticles, formatJpDate } from '../../utils/articles';
import { getReporter } from '../../data/reporters';

function loadFont(relPath: string): Buffer {
  return fs.readFileSync(path.resolve(process.cwd(), relPath));
}

const minchoJp = loadFont(
  'node_modules/@fontsource/shippori-mincho/files/shippori-mincho-japanese-800-normal.woff'
);
const minchoLatin = loadFont(
  'node_modules/@fontsource/shippori-mincho/files/shippori-mincho-latin-800-normal.woff'
);
const sansJp = loadFont(
  'node_modules/@fontsource/noto-sans-jp/files/noto-sans-jp-japanese-700-normal.woff'
);
const sansLatin = loadFont(
  'node_modules/@fontsource/noto-sans-jp/files/noto-sans-jp-latin-700-normal.woff'
);

async function fetchYoutubeThumb(videoId: string): Promise<Buffer | null> {
  const urls = [
    `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`,
    `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
  ];
  for (const url of urls) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        return Buffer.from(await res.arrayBuffer());
      }
    } catch {
      // ignore and try fallback
    }
  }
  return null;
}

async function buildProcessedBg(
  rawBuf: Buffer,
  focus: 'left' | 'right' | 'center'
): Promise<string> {
  const gradStops =
    focus === 'left'
      ? `<stop offset="0%" stop-color="#faf9f6" stop-opacity="0.20"/>
         <stop offset="22%" stop-color="#faf9f6" stop-opacity="0.35"/>
         <stop offset="52%" stop-color="#faf9f6" stop-opacity="0.92"/>
         <stop offset="100%" stop-color="#faf9f6" stop-opacity="0.98"/>`
      : focus === 'center'
        ? `<stop offset="0%" stop-color="#faf9f6" stop-opacity="0.50"/>
           <stop offset="18%" stop-color="#faf9f6" stop-opacity="0.86"/>
           <stop offset="50%" stop-color="#faf9f6" stop-opacity="0.92"/>
           <stop offset="82%" stop-color="#faf9f6" stop-opacity="0.86"/>
           <stop offset="100%" stop-color="#faf9f6" stop-opacity="0.50"/>`
        : `<stop offset="0%" stop-color="#faf9f6" stop-opacity="0.98"/>
           <stop offset="48%" stop-color="#faf9f6" stop-opacity="0.92"/>
           <stop offset="78%" stop-color="#faf9f6" stop-opacity="0.35"/>
           <stop offset="100%" stop-color="#faf9f6" stop-opacity="0.20"/>`;

  const fadeMaskSvg = Buffer.from(`
<svg width="1200" height="630" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="fade" x1="0%" y1="0%" x2="100%" y2="0%">
      ${gradStops}
    </linearGradient>
    <pattern id="grid" width="6" height="6" patternUnits="userSpaceOnUse">
      <circle cx="3" cy="3" r="0.8" fill="#1a1a1a" fill-opacity="0.12"/>
    </pattern>
  </defs>
  <rect width="1200" height="630" fill="url(#grid)"/>
  <rect width="1200" height="630" fill="url(#fade)"/>
</svg>
`);

  const pos = focus === 'left' ? 'left' : focus === 'center' ? 'center' : 'right';
  const buf = await sharp(rawBuf)
    .resize(1200, 630, { fit: 'cover', position: pos })
    .modulate({ saturation: 0.9 })
    .composite([{ input: fadeMaskSvg, blend: 'over' }])
    .png()
    .toBuffer();

  return `data:image/png;base64,${buf.toString('base64')}`;
}

export async function getStaticPaths() {
  const articles = await getAllArticles();
  return articles.map((article) => ({
    params: { slug: article.id },
    props: { article },
  }));
}

export const GET: APIRoute = async ({ props }) => {
  const { article } = props as {
    article: Awaited<ReturnType<typeof getAllArticles>>[number];
  };
  const reporter = getReporter(article.data.reporter);
  const dateStr = formatJpDate(article.data.publishedAt);
  const focus = article.data.ogFocus ?? 'right';

  let bgDataUri: string | null = null;
  if (article.data.youtubeId && article.data.ogStyle !== 'text') {
    const raw = await fetchYoutubeThumb(article.data.youtubeId);
    if (raw) {
      bgDataUri = await buildProcessedBg(raw, focus);
    }
  }

  const alignTextRight = Boolean(bgDataUri && focus === 'left');
  const alignTextCenter = Boolean(bgDataUri && focus === 'center');

  const containerStyle: Record<string, unknown> = {
    width: '1200px',
    height: '630px',
    backgroundColor: '#faf9f6',
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'space-between',
    padding: '36px 48px',
    borderTop: '14px solid #1a1a1a',
    borderBottom: '10px solid #8b1e24',
    fontFamily: '"Shippori Mincho", "Noto Sans JP"',
  };

  if (bgDataUri) {
    containerStyle.backgroundImage = `url(${bgDataUri})`;
    containerStyle.backgroundSize = '1200px 630px';
  }

  const svg = await satori(
    {
      type: 'div',
      props: {
        style: containerStyle,
        children: [
          {
            type: 'div',
            props: {
              style: {
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                borderBottom: '3px solid #1a1a1a',
                paddingBottom: '12px',
              },
              children: [
                {
                  type: 'div',
                  props: {
                    style: { display: 'flex', alignItems: 'center', gap: '14px' },
                    children: [
                      {
                        type: 'span',
                        props: {
                          style: {
                            backgroundColor: '#8b1e24',
                            color: '#ffffff',
                            fontSize: '22px',
                            padding: '4px 14px',
                            fontFamily: '"Noto Sans JP"',
                          },
                          children: 'ゆうぎり高校非公式新聞部',
                        },
                      },
                      {
                        type: 'span',
                        props: {
                          style: {
                            fontSize: '18px',
                            fontFamily: '"Noto Sans JP"',
                            color: '#1a1a1a',
                          },
                          children: `${article.data.category}｜${article.data.targetMember}`,
                        },
                      },
                    ],
                  },
                },
                {
                  type: 'span',
                  props: {
                    style: {
                      backgroundColor: '#1a1a1a',
                      color: '#facc15',
                      fontSize: '16px',
                      padding: '4px 12px',
                      fontFamily: '"Noto Sans JP"',
                    },
                    children: '非公式',
                  },
                },
              ],
            },
          },
          {
            type: 'div',
            props: {
              style: {
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'center',
                alignSelf: alignTextRight ? 'flex-end' : alignTextCenter ? 'center' : 'flex-start',
                width: bgDataUri ? (alignTextCenter ? '920px' : '780px') : '100%',
                flex: 1,
                gap: '14px',
                padding: '16px 0',
              },
              children: [
                {
                  type: 'div',
                  props: {
                    style: {
                      fontSize: bgDataUri ? '44px' : '46px',
                      fontWeight: 800,
                      color: '#1a1a1a',
                      lineHeight: 1.3,
                      textAlign: alignTextCenter ? 'center' : 'left',
                    },
                    children: article.data.title,
                  },
                },
              ],
            },
          },
          {
            type: 'div',
            props: {
              style: {
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                fontFamily: '"Noto Sans JP"',
                fontSize: '16px',
                color: '#1a1a1a',
                backgroundColor: bgDataUri ? 'rgba(250,249,246,0.88)' : 'transparent',
                padding: bgDataUri ? '8px 14px' : '12px 0 0 0',
                borderLeft: bgDataUri ? '5px solid #1a1a1a' : 'none',
                borderTop: bgDataUri ? 'none' : '1px solid #d4d0c8',
              },
              children: [
                {
                  type: 'span',
                  props: {
                    children: bgDataUri && article.data.sourceTitle
                      ? `出典：${article.data.targetMember}（YouTube公開動画より加工）`
                      : `執筆：${reporter.role}`,
                  },
                },
                {
                  type: 'span',
                  props: {
                    children: `${dateStr}｜非公式ファンサイト`,
                  },
                },
              ],
            },
          },
        ],
      },
    },
    {
      width: 1200,
      height: 630,
      fonts: [
        { name: 'Shippori Mincho', data: minchoJp, weight: 800, style: 'normal' },
        { name: 'Shippori Mincho', data: minchoLatin, weight: 800, style: 'normal' },
        { name: 'Noto Sans JP', data: sansJp, weight: 700, style: 'normal' },
        { name: 'Noto Sans JP', data: sansLatin, weight: 700, style: 'normal' },
      ],
    }
  );

  const resvg = new Resvg(svg, { fitTo: { mode: 'width', value: 1200 } });
  const pngBuffer = resvg.render().asPng();

  return new Response(new Uint8Array(pngBuffer), {
    headers: {
      'Content-Type': 'image/png',
      'Cache-Control': 'public, max-age=31536000, immutable',
    },
  });
};
