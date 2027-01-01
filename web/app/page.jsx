import BuiltWith from '../components/BuiltWith';
import Cases from '../components/Cases';
import Demo from '../components/Demo';
import Footer from '../components/Footer';
import Hero from '../components/Hero';
import Jobs from '../components/Jobs';
import Journey from '../components/Journey';
import Money from '../components/Money';
import Nav from '../components/Nav';
import PageEffects from '../components/PageEffects';
import Pilot from '../components/Pilot';

export default function Page() {
  return (
    <PageEffects>
      <Nav />
      <Hero />
      <Jobs />
      <BuiltWith />
      <Journey />
      <Demo />
      <Money />
      <Cases />
      <Pilot />
      <Footer />
    </PageEffects>
  );
}
