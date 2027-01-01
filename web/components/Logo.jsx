import { logoPaths } from './logoPaths';

export default function Logo(props) {
  return (
    <svg viewBox="-1.5 1 568.4 153" {...props}>
      {logoPaths.map((d, i) => (
        <path key={d} d={d} fill="currentColor" fillRule={i === 0 ? 'evenodd' : undefined} />
      ))}
    </svg>
  );
}
