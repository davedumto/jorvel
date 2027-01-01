const ITEMS = ['Works with n8n first', 'Paid in USDC or EURC', 'Built on Arc', 'Open source'];

export default function BuiltWith() {
  return (
    <section aria-label="Built with">
      <div className="container built-with-inner">
        <div className="built-with">
          {ITEMS.map((item) => (
            <span key={item}>{item}</span>
          ))}
        </div>
      </div>
    </section>
  );
}
