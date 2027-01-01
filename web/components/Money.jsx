import Lines from './Lines';
import Tile from './Tile';

const FACTS = [
  { value: '0.5 s', label: 'until a payment is final on Arc.' },
  { value: '0 held', label: 'by Jorvel, at any point.' },
  { value: '$0.000001', label: 'is the smallest price per run.' },
];

function MoneyNode({ className, icon, jorvel, name, note }) {
  return (
    <div className={`money-node ${className}`}>
      <Tile icon={icon} size={38} jorvel={jorvel} />
      <span className="money-node-label">
        <b>{name}</b>
        {note}
      </span>
    </div>
  );
}

export default function Money() {
  return (
    <section id="money" className="reveal">
      <div className="money container">
        <div>
          <h2 className="display section-title">
            <Lines lines={['Your money', 'never touches', 'Jorvel.']} />
          </h2>
          <p className="money-text">Wallet payments go straight to your wallet. Pay-per-run earnings collect in your own Circle Gateway balance until you move them.</p>
          <dl className="facts">
            {FACTS.map(({ value, label }) => (
              <div key={value}>
                <dt className="display fact-value">{value}</dt>
                <dd className="fact-label">{label}</dd>
              </div>
            ))}
          </dl>
        </div>
        <div
          className="money-map"
          role="img"
          aria-label="A buyer sends 5.00 USDC straight to your wallet. Jorvel watches the wallet from the side and starts your workflow."
        >
          <MoneyNode className="row-top wire" icon="user" name="Buyer" note="pays" />
          <MoneyNode className="row-top wire-watch" icon="wallet" name="Your wallet" note="on Arc" />
          {/* Two empty cells keep the bottom row under the right columns. */}
          <div></div>
          <div></div>
          <MoneyNode className="row-bottom wire" icon="bolt" jorvel name="Jorvel" note="watches, never holds" />
          <MoneyNode className="row-bottom" icon="flow" name="Your workflow" note="runs" />
        </div>
      </div>
    </section>
  );
}
