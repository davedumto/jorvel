import { DESCRIPTION } from './description';
import { flowPaths } from './flowPaths';

const DESKTOP_LABELS = [
  { x: '590', y: '1284', name: 'Final', value: '0.5 s' },
  { x: '956', y: '1302', name: 'Your wallet', value: '5.00 USDC' },
  { x: '1448', y: '1324', name: 'Jorvel', value: 'starts in about 3 s' },
];

function Flow({ className, viewBox, paths, labels = [] }) {
  return (
    <svg className={className} viewBox={viewBox} preserveAspectRatio="xMidYMax slice" aria-hidden="true">
      {paths.map(({ pulse, d }) => (
        <path className={`pulse pulse-${pulse}`} pathLength="100" d={d} key={d} />
      ))}
      {labels.map(({ x, y, name, value }) => (
        <text x={x} y={y} textAnchor="middle" key={name}>
          <tspan className="flow-name">{name}</tspan>
          <tspan x={x} dy="36">
            {value}
          </tspan>
        </text>
      ))}
    </svg>
  );
}

export default function Hero() {
  return (
    <section id="top" className="panel hero on-dark">
      <picture>
        <source media="(max-width: 820px)" srcSet="/images/hero-phone.jpg" />
        <img
          className="hero-image"
          src="/images/hero-desktop.jpg"
          alt="A payment settles in a chain of blocks, lands in a wallet, reaches the Jorvel step, and sets off three more: file, spreadsheet and receipt."
          width={2040}
          height={1275}
        />
      </picture>
      <Flow className="flow flow-desktop" viewBox="0 0 2400 1500" paths={flowPaths.desktop} labels={DESKTOP_LABELS} />
      <Flow className="flow flow-phone" viewBox="0 0 1100 1300" paths={flowPaths.phone} />
      <div className="hero-content">
        <h1 className="hero-title display">
          Get paid.
          <br />
          The rest falls into place.
        </h1>
        <p className="hero-text">{DESCRIPTION}</p>
        <div className="hero-actions">
          <a className="button button-light button-link" href="#pilot">
            Join the pilot
          </a>
          <a className="button button-dark button-link" href="#does">
            See how it works
          </a>
        </div>
      </div>
    </section>
  );
}
