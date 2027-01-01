# Jorvel website

The landing page, built with the Next.js App Router. It is a separate app from
the n8n node package at the repository root, with its own dependencies.

```sh
cd web
npm ci
npm run db:local   # once: a local database for the waitlist
echo 'TURSO_DATABASE_URL=file:node_modules/.cache/waitlist-dev.db' > .env.development.local
npm run dev        # http://localhost:3000
npm test        # builds, then runs the tests in your installed Google Chrome
```

## Layout

| Path | What it is |
| --- | --- |
| `app/` | The page, its title, description, icon and sharing image |
| `components/` | One component per section, plus the shared icon, logo and headline |
| `components/jorvel.css` | All styles. Colours are listed at the top |
| `components/initJorvel.js` | Menu highlight, "Three jobs" scroll scene, journey panels, headline reveal, form checks |
| `components/keepAnchor.js` | Makes links such as `/#cases` land on their section |
| `app/api/waitlist/` | Saves a signup. `lib/signup.js` holds the rules, shared with the form |
| `lib/db.js`, `schema.sql` | The Turso database and its one table |
| `public/` | Pictures, the Archivo font with its licence, and the logo files |
| `tests/` | Browser and server tests. They use a local database, never the real one |

The build output goes to `node_modules/.next`, not `.next`, so that the node
package's `npm run lint` at the repository root does not check it. For the same
reason, files containing JSX end in `.jsx`.

## The waitlist

Signups are in the Turso database `jorvel-waitlist`:

```sh
turso db shell jorvel-waitlist "select created_at, name, email, app, what from signups order by created_at desc"
```

An address is stored once. There is no rate limit; add one in Vercel's firewall if bots get past the hidden field.

## Deploying

The Vercel project is `jorvel`, with `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` set for production only.

```sh
vercel link --project jorvel   # once; name the project, as another one is called "web"
vercel deploy --prod
```

## Before launch

- [ ] **Demo:** the button says the recording is coming. Put it in `.demo-video` (`components/Demo.jsx`).
- [ ] **Contact:** fill in `CONTACT_EMAIL` and `X_HANDLE` in `components/links.js`; the footer column appears then.
- [ ] **Sharing image:** `public/brand/og-image-1200x630.png` has its own headline and names only USDC.
- [ ] **Release:** the page says Jorvel isn't released. Change that line when it is.
- [ ] **GitHub:** the page says open source and links to `github.com/davedumto/jorvel`. It must be public.
- [ ] **Domain:** for a custom domain, set `SITE_URL` so the sharing image uses it.
- [ ] **Privacy:** the form stores names and email addresses, and the page has no privacy note yet.
