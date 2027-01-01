import Icon from './Icon';

// The square that holds an icon. `jorvel` marks the steps Jorvel does, in blue.
export default function Tile({ icon, size, jorvel = false }) {
  return (
    <span className={jorvel ? 'tile tile-jorvel' : 'tile'}>
      <Icon name={icon} size={size} />
    </span>
  );
}
