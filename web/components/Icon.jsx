import { iconPaths } from './iconPaths';

export default function Icon({ name, size }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 256 256" aria-hidden="true">
      <path fill="currentColor" d={iconPaths[name]} />
    </svg>
  );
}
