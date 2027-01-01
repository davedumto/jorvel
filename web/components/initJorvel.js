import { checkSignup } from '../lib/signup';

/**
 * Behaviour for the Jorvel landing page. No libraries.
 * initJorvel(root) wires up the page and returns a function that undoes everything,
 * so in React you can return it from useEffect. PageEffects.jsx does that.
 */
export function initJorvel(root) {
  const cleanups = [];
  const on = (target, type, fn, options) => {
    target.addEventListener(type, fn, options);
    cleanups.push(() => target.removeEventListener(type, fn, options));
  };
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Headlines below the hero slide up once, when their section comes into view.
  function revealSections() {
    if (reducedMotion) return;
    const observer = new IntersectionObserver(
      (entries) =>
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          observer.unobserve(entry.target);
          const section = entry.target.closest('.reveal');
          section.classList.remove('is-waiting');
          section.classList.add('is-revealed');
        }),
      { rootMargin: '0px 0px -18% 0px', threshold: 0.12 },
    );
    root.querySelectorAll('.reveal').forEach((section) => {
      section.classList.add('is-waiting');
      observer.observe(section.querySelector('.line'));
    });
    cleanups.push(() => observer.disconnect());
  }

  // "From first payment to final receipt": the panel you point at, tap or tab to opens.
  function journeyPanels() {
    const panels = [...root.querySelectorAll('.journey-panel')];
    const open = (index) =>
      panels.forEach((panel, i) => {
        panel.classList.toggle('is-open', i === index);
        panel.querySelector('button').setAttribute('aria-expanded', String(i === index));
      });
    panels.forEach((panel, i) => {
      const button = panel.querySelector('button');
      on(button, 'click', () => open(i));
      on(button, 'focus', () => {
        if (button.matches(':focus-visible')) open(i);
      });
      on(panel, 'pointerenter', (event) => {
        if (event.pointerType === 'mouse') open(i);
      });
    });
  }

  // The menu underlines the section you are in.
  function menu() {
    const links = [...root.querySelectorAll('.nav-link[data-to]')];
    const pilot = root.querySelector('#pilot');
    const update = () => {
      const middle = window.innerHeight * 0.45;
      let current = null;
      links.forEach((link) => {
        if (root.querySelector('#' + link.dataset.to).getBoundingClientRect().top <= middle) current = link;
      });
      if (pilot.getBoundingClientRect().top <= middle) current = null;
      links.forEach((link) => (link === current ? link.setAttribute('aria-current', 'true') : link.removeAttribute('aria-current')));
    };
    on(document, 'scroll', update, { capture: true, passive: true });
    on(window, 'resize', update);
    update();
  }

  // "Three jobs you can hand over": the floor stays put while the three scenes glide through.
  // Scrolling sets the goal, a spring follows it, and it never rests halfway.
  function jobsScene() {
    if (reducedMotion) return;
    const section = root.querySelector('.jobs'),
      jobs = [...root.querySelectorAll('.job')].map((x) => ({
        x,
        img: x.querySelector('img'),
        h: x.querySelector('h3'),
        p: x.querySelector('p'),
      }));
    const ease = (a, b, v) => {
      const t = Math.max(0, Math.min(1, (v - a) / (b - a)));
      return t * t * (3 - 2 * t);
    };
    let live = null,
      pos = null,
      vel = 0,
      goal = 0,
      raf = 0,
      last = 0,
      idle = 0;
    const draw = () => {
      const w = jobs[0].img.offsetWidth,
        k = section.offsetWidth < 821 ? 0.35 : 1;
      jobs.forEach(({ x, img, h, p }, i) => {
        const d = pos - i,
          a = Math.abs(d);
        x.style.opacity = a < 0.98 ? '1' : '0';
        img.style.transform = `translate3d(${(-d * w * 0.82).toFixed(1)}px,0,0)`;
        img.style.opacity = d > 0 ? (1 - ease(0.3, 0.85, d)).toFixed(3) : '1';
        h.style.transform = `translate3d(0,${(-d * 90 * k).toFixed(1)}px,0)`;
        h.style.opacity = (1 - ease(0.03, 0.3, a)).toFixed(3);
        p.style.transform = `translate3d(0,${(-d * 130 * k).toFixed(1)}px,0)`;
        p.style.opacity = (1 - ease(0.02, 0.25, a)).toFixed(3);
      });
    };
    const step = (now) => {
      raf = 0;
      if (!live) return;
      let dt = Math.min(0.05, (now - last) / 1000 || 0.016);
      last = now;
      for (; dt > 0; dt -= 0.008) {
        const t = Math.min(dt, 0.008);
        vel += ((goal - pos) * 70 - vel * 16.8) * t;
        pos += vel * t;
      }
      if (Math.abs(goal - pos) < 0.0006 && Math.abs(vel) < 0.004) {
        pos = goal;
        vel = 0;
        draw();
        return;
      }
      draw();
      raf = requestAnimationFrame(step);
    };
    const wake = () => {
      if (!raf && live) {
        last = performance.now();
        raf = requestAnimationFrame(step);
      }
    };
    const go = () => {
      const vh = window.innerHeight,
        on = vh <= 1900;
      root.style.setProperty('--vh', vh + 'px');
      if (on !== live) {
        live = on;
        root.classList.toggle('is-pinned', live);
        if (!live)
          jobs.forEach(({ x, img, h, p }) =>
            [x, img, h, p].forEach((n) => {
              n.style.transform = '';
              n.style.opacity = '';
            }),
          );
      }
      if (!live) return;
      const x = Math.max(0, Math.min(1, -section.getBoundingClientRect().top / (section.offsetHeight - vh))) * 3;
      goal = ease(0.7, 1.3, x) + ease(1.7, 2.3, x);
      if (pos === null) {
        pos = goal;
        draw();
      }
      // never rest halfway: when the scrolling stops, finish the nearer step
      clearTimeout(idle);
      idle = setTimeout(() => {
        goal = Math.round(goal);
        wake();
      }, 130);
      wake();
    };
    on(document, 'scroll', go, { capture: true, passive: true });
    on(window, 'resize', () => {
      go();
      if (live) draw();
    });
    go();
    cleanups.push(() => {
      clearTimeout(idle);
      cancelAnimationFrame(raf);
    });
  }

  // Pilot form: checks the fields, saves the signup, then shows the thank-you message.
  function pilotForm() {
    const form = root.querySelector('[data-pilot-form]');
    const button = form.querySelector('[type="submit"]');
    const show = (name, visible) =>
      root.querySelectorAll(`[data-when="${name}"]`).forEach((node) => {
        node.hidden = !visible;
      });
    button.disabled = false;
    on(form, 'submit', async (event) => {
      event.preventDefault();
      if (button.disabled) return; // already sending
      const data = Object.fromEntries(new FormData(form));
      const { errors = {} } = checkSignup(data);
      for (const field of ['name', 'email']) {
        show(`${field}-error`, Boolean(errors[field]));
        form.elements[field].setAttribute('aria-invalid', String(Boolean(errors[field])));
      }
      if (errors.name || errors.email) return;
      show('send-error', false);
      button.disabled = true;
      try {
        const response = await fetch('/api/waitlist', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(data),
          signal: AbortSignal.timeout(15000),
        });
        if (!response.ok) throw new Error(`the server answered ${response.status}`);
        show('open', false);
        show('sent', true);
      } catch {
        show('send-error', true);
        button.disabled = false;
      }
    });
  }

  revealSections();
  journeyPanels();
  jobsScene();
  menu();
  pilotForm();
  return () => cleanups.forEach((fn) => fn());
}
