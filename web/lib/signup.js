// What a waitlist signup may hold. The form and the server both check with this.
export const LIMITS = { name: 100, email: 254, what: 500 };
export const APPS = [
  { value: 'n8n', label: 'n8n' },
  { value: 'other', label: 'Another one' },
  { value: 'none', label: 'None yet' },
];

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const text = (value) => (typeof value === 'string' ? value.trim() : '');

// Returns { errors } naming the bad fields, or { signup } ready to store.
export function checkSignup(input) {
  const signup = {
    name: text(input.name),
    // One address is one signup, however it is capitalised.
    email: text(input.email).toLowerCase(),
    what: text(input.what),
    app: text(input.app),
  };
  const errors = {};
  if (!signup.name || signup.name.length > LIMITS.name) errors.name = true;
  if (!EMAIL.test(signup.email) || signup.email.length > LIMITS.email) errors.email = true;
  if (signup.what.length > LIMITS.what) errors.what = true;
  if (signup.app && !APPS.some(({ value }) => value === signup.app)) errors.app = true;
  return Object.keys(errors).length > 0 ? { errors } : { signup };
}
