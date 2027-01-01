// What the Markdown in app/docs turns into. Next.js needs this file at the app's root.
import Link from 'next/link';
import Pre from './components/docs/Pre';
import Shot from './components/docs/Shot';

const components = {
  pre: Pre,
  Shot,
  a: ({ href = '', ...props }) => (href.startsWith('/') && !href.includes('.') ? <Link href={href} {...props} /> : <a href={href} {...props} />),
  // A wide table scrolls by itself, not the whole page.
  table: (props) => (
    <div className="docs-table" tabIndex={0}>
      <table {...props} />
    </div>
  ),
};

export function useMDXComponents() {
  return components;
}
