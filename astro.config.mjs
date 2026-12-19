import { defineConfig } from 'astro/config';

/**
 * Markdown内の外部リンク（http/https）に target="_blank" rel="noopener noreferrer" を自動付与する
 */
function rehypeExternalLinks() {
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (
      node.type === 'element' &&
      node.tagName === 'a' &&
      node.properties &&
      typeof node.properties.href === 'string' &&
      /^https?:\/\//.test(node.properties.href)
    ) {
      node.properties.target = '_blank';
      node.properties.rel = ['noopener', 'noreferrer'];
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        visit(child);
      }
    }
  }
  return (tree) => visit(tree);
}

export default defineConfig({
  site: 'https://yugiri-shinbun-unofficial.github.io',
  output: 'static',
  markdown: {
    rehypePlugins: [rehypeExternalLinks],
  },
});
