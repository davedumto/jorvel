'use client';

import { useRef, useState } from 'react';

/** A code block with a button that copies it. */
export default function Pre(props) {
  const code = useRef(null);
  const [label, setLabel] = useState('Copy');

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code.current.textContent.replace(/\n$/, ''));
      setLabel('Copied');
    } catch {
      // No clipboard, such as on a page served over plain HTTP.
      setLabel('Select and copy');
    }
    setTimeout(() => setLabel('Copy'), 2000);
  };

  return (
    <div className="docs-code">
      <pre {...props} ref={code} tabIndex={0} />
      <button type="button" onClick={copy} aria-live="polite">
        {label}
      </button>
    </div>
  );
}
