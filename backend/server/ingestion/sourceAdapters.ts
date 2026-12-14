import { searchGoogleNews } from '../googleNews';
import { enrichSachet, getSachetAlerts, supplementBulletin } from '../sachet';
import type { SourceKey } from '../lib/sourceRegistry';

export type SourceType = 'OFFICIAL' | 'NEWS' | 'SOCIAL' | 'DATASET' | 'CITIZEN';

export interface RawObservation {
  sourceKey: SourceKey;
  sourceType: SourceType;
  externalId: string;
  title: string;
  rawContent: string;
  rawPayload: unknown;
  sourceUrl?: string;
  publisher?: string;
  publishedAt?: string;
  retrievedAt: string;
  locationText?: string;
  eventCategory?: string;
  instruction?: string;
  metadata?: Record<string, unknown>;
}

export interface SourceHealth {
  sourceKey: SourceKey;
  status: 'OK' | 'DISABLED' | 'ERROR';
  message?: string;
  checkedAt: string;
}

export interface SourceAdapter {
  sourceKey: SourceKey;
  type: SourceType;
  fetchRecent(): Promise<RawObservation[]>;
  healthCheck(): Promise<SourceHealth>;
}

export class SachetCapAdapter implements SourceAdapter {
  sourceKey: SourceKey = 'sachet-cap';
  type: SourceType = 'OFFICIAL';
  snapshot?: Awaited<ReturnType<typeof getSachetAlerts>>;

  async fetchRecent(): Promise<RawObservation[]> {
    if (process.env.SOURCE_SACHET_ENABLED === 'false') return [];
    const result = await getSachetAlerts();
    if (result.cacheStatus === 'FALLBACK_SNAPSHOT') throw new Error('SACHET refresh failed, retaining previous warnings');
    this.snapshot = { ...result, cancelled: [...result.cancelled] };
    const alerts = await enrichSachet(result.alerts, this.snapshot.cancelled);
    // Translation and geocoding are optional. Bound their impact on dispatch.
    let cursor = 0;
    const deadline = Date.now() + 4000;
    const workers = Array.from({ length: 2 }, async () => {
      while (cursor < alerts.length && Date.now() < deadline) {
        const i = cursor++;
        const copy = { ...alerts[i] };
        await supplementBulletin(copy);
        if (Date.now() < deadline) alerts[i] = copy;
      }
    });
    await Promise.race([Promise.allSettled(workers), new Promise(resolve => setTimeout(resolve, 4000).unref())]);
    return alerts.map((alert) => ({
      sourceKey: this.sourceKey,
      sourceType: this.type,
      externalId: alert.identifier,
      title: alert.headline || alert.event,
      rawContent: [alert.description, alert.instruction, alert.areaDesc].filter(Boolean).join('\n\n'),
      rawPayload: alert,
      sourceUrl: alert.webUrl || alert.officialPortalUrl,
      publisher: alert.sourceAgency || alert.sender || 'SACHET/CAP',
      publishedAt: alert.sent || alert.effective,
      retrievedAt: result.lastUpdated,
      locationText: alert.areaDesc,
      eventCategory: alert.category,
      instruction: alert.instruction,
      metadata: { lat: alert.centroid?.[0], lng: alert.centroid?.[1], etag: result.etag, cacheStatus: result.cacheStatus },
    }));
  }

  async healthCheck(): Promise<SourceHealth> {
    if (process.env.SOURCE_SACHET_ENABLED === 'false') {
      return { sourceKey: this.sourceKey, status: 'DISABLED', checkedAt: new Date().toISOString() };
    }
    return { sourceKey: this.sourceKey, status: 'OK', checkedAt: new Date().toISOString() };
  }
}

export class GoogleNewsAdapter implements SourceAdapter {
  sourceKey: SourceKey;
  type: SourceType = 'NEWS';

  constructor(
    sourceKey: SourceKey = 'google-news-rss',
    private readonly query = 'India (flood OR cyclone OR earthquake OR landslide)',
  ) {
    this.sourceKey = sourceKey;
  }

  async fetchRecent(): Promise<RawObservation[]> {
    if (process.env.SOURCE_GOOGLE_NEWS_ENABLED === 'false') return [];
    const articles = await searchGoogleNews(this.query, { isCurrentNews: true, windowHours: 72, maxResults: 20, throwOnError: true });
    const retrievedAt = new Date().toISOString();
    return articles.map((article) => ({
      sourceKey: this.sourceKey,
      sourceType: this.type,
      externalId: article.id,
      title: article.title,
      rawContent: article.summary,
      rawPayload: article,
      sourceUrl: article.url,
      publisher: article.publisher,
      publishedAt: article.publishedAt,
      retrievedAt,
      eventCategory: undefined,
      metadata: { query: article.query || this.query, recencyVerified: article.recencyVerified },
    }));
  }

  async healthCheck(): Promise<SourceHealth> {
    if (process.env.SOURCE_GOOGLE_NEWS_ENABLED === 'false') {
      return { sourceKey: this.sourceKey, status: 'DISABLED', checkedAt: new Date().toISOString() };
    }
    return { sourceKey: this.sourceKey, status: 'OK', checkedAt: new Date().toISOString() };
  }
}

export function getConfiguredSourceAdapters(): SourceAdapter[] {
  return [
    new SachetCapAdapter(),
    new GoogleNewsAdapter('google-news-rss', 'India (flood OR cyclone OR earthquake OR landslide)'),
    new GoogleNewsAdapter('national-news', 'India (thunderstorm OR lightning OR hailstorm OR wildfire)'),
    new GoogleNewsAdapter('regional-news', 'India ("heavy rain" OR "cold wave" OR heatwave OR avalanche)'),
  ];
}
