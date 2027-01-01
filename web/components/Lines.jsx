// Headline lines that initJorvel slides up one by one.
export default function Lines({ lines }) {
  return lines.map((line) => (
    <span className="line" key={line}>
      <span>{line}</span>
    </span>
  ));
}
