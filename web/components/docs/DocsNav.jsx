'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { DOCS, PAGES } from './pages';

export function DocsNav() {
  const path = usePathname();
  return (
    <nav className="docs-menu" aria-label="Docs pages">
      {DOCS.map(({ heading, pages }) => (
        <div className="docs-group" key={heading}>
          <p className="docs-group-heading">{heading}</p>
          <ul>
            {pages.map(({ href, title }) => (
              <li key={href}>
                <Link href={href} aria-current={href === path ? 'page' : undefined}>
                  {title}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  );
}

/** The links to the previous and next page, at the foot of a page. */
export function DocsPager() {
  const path = usePathname();
  const index = PAGES.findIndex(({ href }) => href === path);
  if (index === -1) return null;
  const previous = PAGES[index - 1];
  const next = PAGES[index + 1];
  return (
    <nav className="docs-pager" aria-label="Previous and next page">
      {previous && (
        <Link className="docs-previous" href={previous.href}>
          <span>Previous</span>
          {previous.title}
        </Link>
      )}
      {next && (
        <Link className="docs-next" href={next.href}>
          <span>Next</span>
          {next.title}
        </Link>
      )}
    </nav>
  );
}
