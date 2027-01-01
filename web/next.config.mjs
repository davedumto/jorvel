import createMDX from '@next/mdx';

/** @type {import('next').NextConfig} */
const nextConfig = {
  // The docs pages under app/docs are .mdx files.
  pageExtensions: ['js', 'jsx', 'mdx'],
  // The node package's `npm run lint` checks every file in the repository except
  // those under a node_modules, so the build output goes there. Vercel looks in .next.
  distDir: process.env.VERCEL ? '.next' : 'node_modules/.next',
  // This app has its own lockfile inside the node package's repository.
  turbopack: { root: import.meta.dirname },
  // Stops `next dev` writing AGENTS.md into the project.
  agentRules: false,
  experimental: { agentUpgrade: false },
};

// Plugins are named, not imported, because Turbopack needs options it can serialise.
const withMDX = createMDX({
  options: { remarkPlugins: ['remark-gfm'], rehypePlugins: ['rehype-slug'] },
});

export default withMDX(nextConfig);
