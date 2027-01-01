// The "Three jobs" scene grows when initJorvel pins it, pushing every section below
// down. In plain HTML that happens before the browser jumps to a #section; after React
// hydrates, the jump has already been made. So: run the change, then jump again, but
// only if the browser had jumped and nobody has scrolled since.
export function keepAnchor(change) {
  const target = document.getElementById(window.location.hash.slice(1));
  let jumped = false;
  if (target) {
    const margin = parseFloat(getComputedStyle(target).scrollMarginTop) || 0;
    const lowest = document.documentElement.scrollHeight - window.innerHeight;
    // Where a jump lands: the section at the top, or as far down as the page goes.
    const landing = Math.min(target.getBoundingClientRect().top + window.scrollY - margin, lowest);
    jumped = Math.abs(window.scrollY - landing) < 2;
  }
  const result = change();
  if (jumped) target.scrollIntoView({ behavior: 'instant' });
  document.documentElement.setAttribute('data-wired', '');
  return result;
}
