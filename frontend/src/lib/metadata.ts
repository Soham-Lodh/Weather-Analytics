const origin = 'https://weather-analytics-kappa.vercel.app';
export const publicPages = new Map([
  ['/', {
    title: 'Aapda Drishti — Disaster Intelligence Platform',
    description: 'Explore live disaster alerts across India, historical event records, community reports and source-cited research.',
  }],
  ['/present', {
    title: 'Live Disaster Alerts in India | Aapda Drishti',
    description: 'View current SACHET alerts and verified incidents on an interactive map of India. Check affected areas, alert validity and official instructions.',
  }],
  ['/past', {
    title: 'Historical Disaster Archive of India | Aapda Drishti',
    description: 'Search historical disasters in India by state, decade and hazard. Explore timelines, impacts and source documents.',
  }],
  ['/team', {
    title: 'Meet the Team | Aapda Drishti',
    description: 'Meet the team building Aapda Drishti and learn about their work on disaster intelligence for India.',
  }],
]);

// Both the build and client navigation use these exact tags.
export function routeHead(route: string) {
  const page = publicPages.get(route);
  const title = page?.title ?? 'Aapda Drishti';
  const description = page?.description ?? 'Aapda Drishti disaster intelligence platform.';
  // Only exact matches in publicPages may contribute route-specific markup.
  const url = origin + route;
  const schema = {
    '@context': 'https://schema.org',
    '@type': route === '/' ? 'WebSite' : route === '/team' ? 'AboutPage' : 'WebPage',
    name: route === '/' ? 'Aapda Drishti' : title,
    inLanguage: 'en-IN', description, url,
  };
  return [
    `<title>${title}</title>`,
    `<meta name="description" content="${description}">`,
    `<meta name="robots" content="${page ? 'index, follow' : 'noindex, nofollow'}">`,
    `<meta property="og:title" content="${title}">`,
    `<meta property="og:description" content="${description}">`,
    `<meta name="twitter:title" content="${title}">`,
    `<meta name="twitter:description" content="${description}">`,
    ...(page ? [
      `<link rel="canonical" href="${url}">`,
      `<meta property="og:url" content="${url}">`,
      `<script type="application/ld+json">${JSON.stringify(schema)}</script>`,
    ] : []),
  ].map(tag => tag.replace('>', ' data-route-head>')).join('\n');
}

export function updateMetadata(route: string) {
  document.head.querySelectorAll('[data-route-head]').forEach(tag => tag.remove());
  document.head.insertAdjacentHTML('beforeend', routeHead(route));
}
