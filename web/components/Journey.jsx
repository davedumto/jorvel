import Lines from './Lines';

const OPEN_AT_FIRST = 'Started';
const PANELS = [
  { time: '0 s', label: 'Paid', text: 'A customer sends 5.00 USDC to your wallet.', image: 'journey-1-paid-token' },
  { time: '0.5 s', label: 'Final', text: 'The payment is settled on Arc. It can’t bounce.', image: 'journey-2-final-block' },
  { time: '~3 s', label: 'Started', text: 'Jorvel notices the money and sets your workflow going.', image: 'journey-3-started-jorvel' },
  { time: 'Then', label: 'Delivered', text: 'Your workflow does the rest: send the file, log the sale, email a receipt.', image: 'journey-4-delivered-receipt' },
];

export default function Journey() {
  return (
    <section id="journey" className="reveal">
      <div className="container journey-head">
        <h2 className="display section-title">
          <Lines lines={['From first payment', 'to final receipt.']} />
        </h2>
      </div>
      <ol className="journey-strip">
        {PANELS.map(({ time, label, text, image }, i) => {
          const open = label === OPEN_AT_FIRST;
          return (
            <li className={`journey-panel${open ? ' is-open' : ''} journey-panel-${i + 1}`} key={label}>
              <img src={`/images/${image}.webp`} alt="" loading="lazy" width={900} height={900} />
              <button type="button" aria-expanded={open}>
                <strong className="display journey-time">{time}</strong>
                <span className="journey-label">
                  <b>{label}</b>
                  <span>{text}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
