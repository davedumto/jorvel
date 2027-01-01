import { preload } from 'react-dom';
import '../components/jorvel.css';
import '../components/keepAnchor.css';
import { DESCRIPTION } from '../components/description';

export const metadata = {
  // Set SITE_URL once there is a domain, so the sharing image gets a full address.
  metadataBase: process.env.SITE_URL ? new URL(process.env.SITE_URL) : undefined,
  title: 'Jorvel: get paid, the rest falls into place',
  description: DESCRIPTION,
  openGraph: { images: '/brand/og-image-1200x630.png' },
  icons: { icon: { url: '/brand/jorvel-symbol-light.svg', type: 'image/svg+xml' } },
};

export default function RootLayout({ children }) {
  preload('/fonts/archivo-variable.woff2', { as: 'font', type: 'font/woff2', crossOrigin: 'anonymous' });
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
