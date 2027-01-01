import { getDb } from '../../../lib/db.js';
import { checkSignup } from '../../../lib/signup.js';

const MAX_BODY = 10_000;
const reply = (status, body = {}) => Response.json(body, { status });

export async function POST(request) {
  // Only JSON: another site cannot send that from a visitor's browser without permission.
  if (!request.headers.get('content-type')?.startsWith('application/json')) return reply(415);
  const raw = await request.text();
  if (raw.length > MAX_BODY) return reply(413);

  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return reply(400);
  }
  if (!input || typeof input !== 'object') return reply(400);

  // A field people cannot see. Only a bot fills it, and it is told all went well.
  if (input.hp) return reply(200);

  const { errors, signup } = checkSignup(input);
  if (errors) return reply(400, { errors });

  try {
    // An address already listed is left as it was, and answered the same as a new one,
    // so nobody can learn who has signed up or change another person's entry.
    await getDb().execute({
      sql: 'INSERT INTO signups (email, name, what, app) VALUES (:email, :name, :what, :app) ON CONFLICT (email) DO NOTHING',
      args: signup,
    });
  } catch (error) {
    // The code only: the message can quote what the visitor typed.
    console.error('waitlist: could not save a signup', error?.code ?? error?.name);
    return reply(503);
  }
  return reply(200);
}
