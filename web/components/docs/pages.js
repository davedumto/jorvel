// Every docs page, in reading order. The side menu and the next/previous links are made from this.
export const DOCS = [
  {
    heading: 'Get started',
    pages: [
      { href: '/docs', title: 'Start here' },
      { href: '/docs/install', title: '1. Install' },
      { href: '/docs/connect', title: '2. Connect to Arc' },
      { href: '/docs/take-payments', title: '3. Take your first payment' },
    ],
  },
  {
    heading: 'Nodes',
    pages: [
      { href: '/docs/payment-trigger', title: 'Arc Payment Trigger' },
      { href: '/docs/pay-to-run', title: 'Arc Pay-to-Run' },
      { href: '/docs/arc-send', title: 'Arc Send' },
    ],
  },
  {
    heading: 'Help',
    pages: [{ href: '/docs/troubleshooting', title: 'Troubleshooting' }],
  },
];

export const PAGES = DOCS.flatMap(({ pages }) => pages);
