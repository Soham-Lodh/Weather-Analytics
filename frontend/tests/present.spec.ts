import { test, expect, type Page } from '@playwright/test';

const user = { id: 'fixture-user', email: 'fixture@example.test' };

function events() {
  const effective = new Date(Date.now() - 60000).toISOString();
  const expires = new Date(Date.now() + 3600000).toISOString();
  return Array.from({ length: 51 }, (_, i) => ({
    id: String(i), eventKey: 'sachet-' + i, verificationMethod: 'SACHET_CAP',
    official: {
      feedOrigin: 'NDMA_SACHET_LIVE', headline: 'Flood warning ' + i,
      areaDesc: i === 50 ? 'Unmapped district' : 'Odisha', description: 'Flooding near the river.',
      instruction: 'Official test instruction', category: 'Flood', event: 'Flood',
      severity: 'Severe', urgency: 'Immediate', certainty: 'Likely', effective, expires, sent: effective,
      centroid: i === 50 ? undefined : [20 + i / 20, 85], sender: 'NDMA', source: 'NDMA SACHET',
    },
  }));
}

async function setup(page: Page, role?: string) {
  if (role) await page.addInitScript(user => {
    localStorage.setItem('aapda-drishti-auth', JSON.stringify({
      access_token: 'fixture', refresh_token: 'refresh', expires_at: Date.now() / 1000 + 3600, user,
    }));
  }, user);
  await page.route('**/*', route => {
    const { hostname, pathname } = new URL(route.request().url());
    if (pathname === '/auth/v1/user') return route.fulfill({ json: user });
    if (pathname === '/rest/v1/profiles') return route.fulfill({ json: [{ role }] });
    if (pathname === '/api/events/active') return route.fulfill({ json: { items: events() } });
    if (pathname.startsWith('/api/')) return route.fulfill({ json: { items: [], reports: [], alerts: [] } });
    if (hostname !== '127.0.0.1') return route.abort();
    return route.continue();
  });
}

async function fits(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
}

for (const width of [320, 375, 425, 768, 1024, 1440]) {
  test('overview without GPS, details, Team and Past at ' + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 840 });
    await setup(page);
    await page.goto('/present');
    await expect(page.getByText(/1 without map coordinates/)).toBeVisible();
    const markers = page.locator('.custom-disaster-marker');
    await expect(markers).toHaveCount(50);
    if (width >= 768) {
      const gaps = await page.locator('header > div').first().evaluate(el => {
        const [brand, nav, controls] = Array.from(el.children, child => child.getBoundingClientRect());
        return [nav.left - brand.right, controls.left - nav.right];
      });
      expect(Math.abs(gaps[0] - gaps[1])).toBeLessThanOrEqual(2);
    }
    if (width < 640) {
      await page.getByRole('button', { name: /Near Me/i }).first().click();
      await page.getByRole('button', { name: /India/i }).first().click();
      await expect(markers.first()).toBeVisible();
    }
    await fits(page);
    await expect(page.getByText('Admin Panel')).toHaveCount(0);
    if (width < 768) await page.getByLabel('Navigation menu').click();
    await page.getByRole('navigation').getByText('Team').click();
    await page.reload();
    await expect(page.getByText(/Meet the Builders/)).toBeVisible();
    await fits(page);
    await page.goto('/past');
    await expect(page.getByText(/Indian Historical Disaster Intelligence Archive/)).toBeVisible();
    await fits(page);
    await page.goto('/present');
    await markers.first().dispatchEvent('click');
    await expect(page.locator('h3').filter({ hasText: /^Flood$/ })).toBeVisible();
    await fits(page);
  });
  test('admin account dropdown at ' + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 840 });
    await setup(page, 'admin');
    await page.goto('/team');
    await expect(page.locator('nav')).not.toContainText('Admin');
    await page.getByTitle('Account', { exact: true }).click();
    await expect(page.getByRole('menuitem', { name: 'Admin Panel' })).toBeInViewport();
    await fits(page);
    await page.keyboard.press('Escape');
    await expect(page.getByText('Admin Panel')).toHaveCount(0);
  });
}

test('standard account cannot enter admin and can submit a report', async ({ page, context }) => {
  await page.setViewportSize({ width: 375, height: 840 });
  await setup(page, 'user');
  await context.grantPermissions(['geolocation']);
  await context.setGeolocation({ latitude: 20.29, longitude: 85.82, accuracy: 10 });
  await page.goto('/admin');
  await expect(page.getByText('Access restricted')).toBeVisible();
  await page.getByTitle('Account', { exact: true }).click();
  await expect(page.getByText('Admin Panel')).toHaveCount(0);
  const text = 'Flood water entered houses in Bhubaneswar near the river market today.';
  const report = { id: 'reference', report_text: text, reported_at: new Date().toISOString(), reported_category: 'Flood',
    status: 'VERIFYING', verification_phase: 'RETRY_SCHEDULED', verification_reason: 'Retrying shortly.' };
  let sent = false;
  await page.route('**/api/reports', route => {
    sent = true;
    return route.fulfill({ status: 201, json: { report } });
  });
  await page.route('**/api/reports/mine', route => route.fulfill({
    json: { reports: sent ? [{ ...report, status: 'VERIFIED', verification_reason: 'Verified by matching local evidence.' }] : [] },
  }));
  await page.goto('/report');
  await page.locator('textarea').first().fill(text);
  await page.getByText('Use my current location').click();
  await page.getByRole('button', { name: 'Submit report', exact: true }).click();
  await expect(page.getByText(/Verified by matching local evidence/).first()).toBeVisible();
  await fits(page);
});

test('feed failure and confirmed empty feed have distinct messages', async ({ page }) => {
  await setup(page);
  await page.route('**/api/events/active', route => route.fulfill({ status: 503 }));
  await page.goto('/present');
  await expect(page.getByText(/Could not refresh alerts/)).toBeVisible();
  await page.route('**/api/events/active', route => route.fulfill({ json: { items: [] } }));
  await page.reload();
  await expect(page.getByText(/No current alerts/)).toBeVisible();
});

test('mobile saved-home warning opens the full official instructions and logout clears privileges', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await setup(page, 'admin');
  await page.route('**/auth/v1/logout**', route => route.fulfill({ status: 204 }));
  await page.route('**/api/events/nearby-alerts**', route => route.fulfill({
    json: { location: { source: 'home_location', lat: 20, lng: 85 }, alerts: [{
      eventId: '0', eventKey: 'sachet-0', title: 'Flood warning', severity: 'Severe', eventType: 'Flood',
      locationName: 'Odisha', distanceKm: 0, radiusKm: 10, alertLevel: 'HIGH', dedupeKey: 'sachet-0:Severe',
    }] },
  }));
  await page.goto('/present');
  await expect(page.getByText('SACHET WARNING')).toBeInViewport();
  await fits(page);
  await page.getByRole('button', { name: /View Details/i }).first().click();
  await expect(page.getByText('Official test instruction').first()).toBeVisible();
  await page.goto('/team');
  await page.getByTitle('Account', { exact: true }).click();
  await expect(page.getByText('Admin Panel')).toBeVisible();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page.getByTitle('Account', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Admin Panel')).toHaveCount(0);
});

test('public links update metadata and share archive prefetch with navigation', async ({ page }) => {
  await setup(page);
  const apiCalls: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/')) apiCalls.push(path);
  });
  await page.goto('/');
  const canonical = page.locator('link[rel=canonical]');
  await expect(canonical).toHaveAttribute('href', 'https://weather-analytics-kappa.vercel.app/');
  const nav = page.getByRole('navigation');
  await nav.locator('a[href="/team"]').click();
  await expect(page).toHaveTitle(/Meet the Team/);
  const schema = page.locator('script[type="application/ld+json"]');
  await expect(schema).toHaveCount(1);
  expect(JSON.parse((await schema.textContent())!)['@type']).toBe('AboutPage');
  await expect(canonical).toHaveAttribute('href', /\/team$/);
  expect(apiCalls).not.toContain('/api/health');
  expect(apiCalls).not.toContain('/api/past/archive');
  await nav.locator('a[href="/past"]').hover();
  await nav.locator('a[href="/past"]').click();
  await expect(page.getByText(/Indian Historical Disaster Intelligence Archive/)).toBeVisible();
  await expect(canonical).toHaveAttribute('href', /\/past$/);
  expect(apiCalls.filter(path => path === '/api/past/archive')).toHaveLength(1);
  await page.goBack();
  await expect(canonical).toHaveAttribute('href', /\/team$/);
  await page.goto('/profile');
  await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', /noindex/);
  await expect(canonical).toHaveCount(0);
  await expect(schema).toHaveCount(0);
});
