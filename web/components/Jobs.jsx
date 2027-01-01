import { JOBS } from './jobsContent';

export default function Jobs() {
  return (
    <section id="does" className="jobs">
      <div className="jobs-stage">
        <div className="jobs-head">
          <h2 className="container jobs-heading">Three jobs you can hand over.</h2>
        </div>
        <ol className="jobs-list">
          {JOBS.map(({ name, title, text, image }) => (
            <li className="job" key={name}>
              {/* A plain img: initJorvel moves it, and it must stay the only img in .job. */}
              <img src={image} alt="" width={2040} height={1275} />
              <div className="job-content container">
                <h3 className="display job-title">
                  {title[0]}
                  <br />
                  {title[1]}
                </h3>
                <p className="job-text">{text}</p>
              </div>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
