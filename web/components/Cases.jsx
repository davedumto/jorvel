import Lines from './Lines';
import Tile from './Tile';

const step = (icon, label) => ({ icon, label, jorvel: false });
const jorvelStep = (icon, label) => ({ icon, label, jorvel: true });

const CASES = [
  {
    title: 'Sell a file',
    note: 'The buyer has it seconds after paying.',
    steps: [jorvelStep('wallet', 'Get 5.00 USDC'), step('mail', 'Send the file'), step('table', 'Log the sale'), step('receipt', 'Send a receipt')],
  },
  {
    title: 'Charge per run',
    note: 'AI assistants pay each time they ask.',
    steps: [step('robot', 'Request in'), jorvelStep('lock', 'Take 0.01 USDC'), step('gear', 'Do the work'), step('chat', 'Send the answer')],
  },
  {
    title: 'Refund a buyer',
    note: 'You approve it. The rest is automatic.',
    steps: [step('check', 'Refund approved'), jorvelStep('send', 'Send 5.00 USDC'), step('mail', 'Tell the buyer'), step('table', 'Update the sheet')],
  },
  {
    title: 'Pay a commission',
    note: 'Partners get their share as you sell.',
    steps: [jorvelStep('wallet', 'Get 100 USDC'), step('percent', 'Work out 10%'), jorvelStep('send', 'Send 10 USDC'), step('mail', 'Tell the partner')],
  },
];

export default function Cases() {
  return (
    <section id="cases" className="reveal panel cases">
      <div className="container cases-inner">
        <h2 className="display section-title cases-title">
          <Lines lines={['Four ways to use it.']} />
        </h2>
        <ol className="cases-list">
          {CASES.map(({ title, note, steps }) => (
            <li className="case" key={title}>
              <div>
                <h3 className="display case-title">{title}</h3>
                <p className="case-note">{note}</p>
              </div>
              <ol className="case-steps">
                {steps.map(({ icon, label, jorvel }) => (
                  <li key={label}>
                    <Tile icon={icon} size={25} jorvel={jorvel} />
                    <span>{label}</span>
                  </li>
                ))}
              </ol>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
