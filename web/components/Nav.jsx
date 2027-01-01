import Logo from './Logo';

const SECTIONS = [
  { id: 'does', label: 'What it does' },
  { id: 'demo', label: 'Demo' },
];

export default function Nav() {
  return (
    <div className="nav">
      <header>
        <div className="nav-bar">
          <a className="nav-logo" href="#top" aria-label="Jorvel, top of page">
            <Logo width={134} height={36} fill="currentColor" aria-hidden="true" />
          </a>
          <nav aria-label="Main">
            {SECTIONS.map(({ id, label }) => (
              <a className="nav-link" data-to={id} href={`#${id}`} key={id}>
                {label}
              </a>
            ))}
            <a className="nav-link nav-docs" href="/docs" target="_blank" rel="noopener">
              Docs
            </a>
            <a className="nav-cta" href="#pilot">
              Join the pilot
            </a>
          </nav>
        </div>
      </header>
    </div>
  );
}
