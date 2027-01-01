import Link from 'next/link';
import { DocsNav, DocsPager } from '../../components/docs/DocsNav';
import { GITHUB_URL } from '../../components/links';
import Logo from '../../components/Logo';
import '../../components/docs/docs.css';

export const metadata = {
  title: { template: '%s · Jorvel docs', default: 'Jorvel docs' },
  description: 'How to take, charge for and send USDC and EURC on Arc from n8n, with Jorvel.',
};

export default function DocsLayout({ children }) {
  return (
    <div className="docs">
      <a className="docs-skip" href="#content">
        Skip to the page
      </a>
      <header className="docs-bar">
        {/* A plain link: Next's would fetch the landing page's large pictures ahead of any click. */}
        <a className="docs-logo" href="/" aria-label="Jorvel, home page">
          <Logo width={112} height={30} aria-hidden="true" />
        </a>
        <Link className="docs-home" href="/docs">
          Docs
        </Link>
        <a className="docs-github" href={GITHUB_URL}>
          GitHub
        </a>
      </header>
      <div className="docs-body">
        <DocsNav />
        <main className="docs-main" id="content">
          <article>{children}</article>
          <DocsPager />
        </main>
      </div>
    </div>
  );
}
