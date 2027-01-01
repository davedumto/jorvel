import Icon from './Icon';
import Lines from './Lines';

export default function Demo() {
  return (
    <section id="demo" className="reveal">
      <div className="container demo-inner">
        <div className="section-head demo-head">
          <h2 className="display section-title">
            <Lines lines={['Watch it happen.']} />
          </h2>
          <p className="demo-text">A payment arrives, the workflow runs, a refund goes out. The recording is on its way.</p>
        </div>
        <div className="on-dark demo-video">
          {/* TODO: put the recording in .demo-video, then restore "Play the demo" and "Recorded on Arc’s testnet." */}
          <button className="demo-play" type="button" disabled>
            <Icon name="play" size={22} />
            Recording coming soon
          </button>
        </div>
      </div>
    </section>
  );
}
