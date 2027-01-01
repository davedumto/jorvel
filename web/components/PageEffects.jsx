'use client';

import { useEffect, useRef } from 'react';
import { initJorvel } from './initJorvel';
import { keepAnchor } from './keepAnchor';

// The one client component. initJorvel changes classes on the whole page, so it
// is wired up once on the shared parent; the sections inside stay server-rendered.
export default function PageEffects({ children }) {
  const root = useRef(null);
  useEffect(() => keepAnchor(() => initJorvel(root.current)), []);
  return (
    <div className="page" ref={root}>
      <div className="grain" aria-hidden="true"></div>
      {children}
    </div>
  );
}
