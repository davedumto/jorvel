import { APPS, LIMITS } from '../lib/signup';
import Lines from './Lines';

// initJorvel shows the matching data-when="<id>-error" message on a bad value.
function Field({ name, label, type = 'text', autoComplete, errorName, error }) {
  const id = `c-${name}`;
  return (
    <div>
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <input
        className="field-input"
        id={id}
        name={name}
        type={type}
        autoComplete={autoComplete}
        maxLength={LIMITS[name]}
        aria-describedby={error ? `${id}-e` : undefined}
      />
      {error && (
        <div className="field-error" id={`${id}-e`} role="alert" hidden data-when={errorName}>
          {error}
        </div>
      )}
    </div>
  );
}

export default function Pilot() {
  return (
    <section id="pilot" className="reveal panel on-dark pilot-panel">
      <div className="pilot container">
        <div data-when="open">
          <h2 className="display pilot-title">
            <Lines lines={['Go first.']} />
          </h2>
          <p className="pilot-text">
            Jorvel is still being tested and isn’t released yet. Tell us what you sell and what happens after someone pays. Pilots get early access, direct support and a say in what comes
            next.
          </p>
        </div>
        {/* method="post" so that nothing typed can end up in the address bar. */}
        <form className="pilot-form" method="post" noValidate data-pilot-form="" data-when="open">
          {/* Left empty by people, who cannot see it. */}
          <div className="pilot-trap" aria-hidden="true">
            <label>
              Leave this empty
              <input name="hp" type="text" tabIndex={-1} autoComplete="off" />
            </label>
          </div>
          <Field
            name="name"
            label="Name"
            autoComplete="name"
            errorName="name-error"
            error="Add your name so we know who we’re writing to."
          />
          <Field
            name="email"
            label="Email"
            type="email"
            autoComplete="email"
            errorName="email-error"
            error="Enter a full email address, like sam@example.com."
          />
          <Field name="what" label="What would you automate first?" />
          <fieldset className="field-group">
            <legend className="field-legend">Which workflow app do you use?</legend>
            <div className="radio-row">
              {APPS.map(({ value, label }) => (
                <label className="radio-option" key={value}>
                  <input className="radio-input" type="radio" name="app" value={value} />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>
          <div>
            {/* initJorvel enables it once it can send. */}
            <button type="submit" className="button pilot-submit" disabled>
              Join the pilot
            </button>
            <div className="field-error" role="alert" hidden data-when="send-error">
              That didn’t go through. Please try again.
            </div>
          </div>
        </form>
        <div role="status" hidden data-when="sent">
          <h2 className="display pilot-title">
            You’re on
            <br />
            the list.
          </h2>
          <p className="pilot-thanks-text">Thank you. We have your details and will email you about getting set up.</p>
        </div>
      </div>
    </section>
  );
}
