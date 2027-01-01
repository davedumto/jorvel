import { JOBS } from './jobsContent';
import { CONTACT_EMAIL, GITHUB_URL, X_HANDLE } from './links';
import Logo from './Logo';

const COLUMNS = [
  { heading: 'Product', links: JOBS.map(({ name }) => ({ label: name, href: '#does' })) },
  {
    heading: 'Project',
    links: [
      { label: 'GitHub', href: GITHUB_URL },
      { label: 'Demo', href: '#demo' },
      { label: 'Join the pilot', href: '#pilot' },
    ],
  },
  {
    heading: 'Contact',
    links: [
      X_HANDLE && { label: `X @${X_HANDLE}`, href: `https://x.com/${X_HANDLE}` },
      CONTACT_EMAIL && { label: CONTACT_EMAIL, href: `mailto:${CONTACT_EMAIL}` },
    ].filter(Boolean),
  },
].filter(({ links }) => links.length > 0);

export default function Footer() {
  return (
    <footer className="panel footer">
      <div className="container footer-inner">
        <div className="footer-grid">
          <div>
            <Logo width={150} height={40} role="img" aria-label="Jorvel" />
            <p className="footer-tagline">Get paid. The rest falls into place.</p>
          </div>
          {COLUMNS.map(({ heading, links }) => (
            <div key={heading}>
              <p className="footer-heading">{heading}</p>
              {links.map(({ label, href }) => (
                <a className="footer-link" href={href} key={label}>
                  {label}
                </a>
              ))}
            </div>
          ))}
        </div>
      </div>
    </footer>
  );
}
