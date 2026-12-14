import { readPages, supabaseRest, isSupabaseConfigured } from '../db/supabase';
import {
  sendNotificationEmail,
  sendNotificationSms,
  recordNotification,
  isEmailConfigured,
  isSmsConfigured,
} from '../providers/notifications';
import { coverageDistanceKm, effectiveRadiusKm } from '../lib/proximityAlerts';
import { listActiveCanonicalEvents } from '../repositories/canonicalEvents';
import { severityValue } from '../lib/verification';
import { runPresentJob, safeJobError, type JobResult } from './jobRunner';

/**
 * Location-aware notification dispatch:
 *   verified nearby event -> nearest saved location -> subscription thresholds
 *   -> channel fan-out -> provider -> status lifecycle (QUEUED/SENDING/SENT/FAILED)
 * Providers that fail NEVER mark a notification SENT; the error is stored.
 */
let inFlight: Promise<JobResult> | undefined;
export function runNotificationJob(): Promise<JobResult> {
  return inFlight ??= runPresentJob('notification', dispatch).finally(() => { inFlight = undefined; });
}

async function dispatch(): Promise<JobResult> {
  const result: JobResult = {
    jobType: 'notification',
    status: 'COMPLETED',
    recordsProcessed: 0,
    recordsCreated: 0,
    recordsUpdated: 0,
    recordsRejected: 0,
  };

  if (!isSupabaseConfigured()) {
    result.status = 'FAILED';
    result.errorMessage = 'Supabase is not configured';
    return result;
  }

  try {
    // The same paged, expiry-filtered set as Present. Live-only IDs do not
    // yet have a canonical row for the notifications foreign key.
    const active = await listActiveCanonicalEvents();
    if (active.databaseReachable === false) throw new Error('Notification database unavailable');
    const events = active.items.filter(e => !e.stale && !e.id.startsWith('sachet-') && (!e.startedAt || Date.parse(e.startedAt) <= Date.now()));
    result.recordsProcessed = events.length;
    if (!events.length) return result;
    const emailReady = isEmailConfigured();
    const smsReady = isSmsConfigured();
    const maxSeverity = events.reduce((highest, event) => Math.max(highest, severityValue(event.severity)), 0);
    const rows = await readPages<{ user_id: string; nearby_radius_km: number; severity_threshold: string; push_enabled: boolean; email_enabled: boolean; sms_enabled: boolean }>(
      'subscriptions?select=user_id,nearby_radius_km,severity_threshold,push_enabled,email_enabled,sms_enabled&order=user_id.asc');
    const subscriptions = rows.filter(sub => maxSeverity >= severityValue(sub.severity_threshold) &&
      (sub.push_enabled !== false || (emailReady && sub.email_enabled) || (smsReady && sub.sms_enabled)));
    const [profiles, phoneRows] = await Promise.all([
      emailReady && subscriptions.some(sub => sub.email_enabled)
        ? readPages<{id: string; email: string}>('profiles?select=id,email&order=id.asc') : [],
      smsReady && subscriptions.some(sub => sub.sms_enabled)
        ? readPages<{user_id: string; phone_number: string}>('phone_numbers?verified=eq.true&select=user_id,phone_number&order=id.asc') : [],
    ]);
    const profileMap = new Map(profiles.map(p => [p.id, p]));
    const phoneMap = new Map(phoneRows.map(row => [row.user_id, row.phone_number]));
    let cursor = 0;
    const workers = await Promise.allSettled(Array.from({ length: Math.min(6, subscriptions.length) }, async () => {
      while (cursor < subscriptions.length) {
        const sub = subscriptions[cursor++];
        const radiusKm = Math.max(1, Math.min(Number(sub.nearby_radius_km) || 50, 500));
        const candidates = events.filter(e => severityValue(e.severity) >= severityValue(sub.severity_threshold));
        if (!candidates.length) continue;
        const locations = await supabaseRest<Array<{latitude: number; longitude: number; location_type: string; updated_at: string}>>(
          'rpc/user_locations_geo', { method: 'POST', body: JSON.stringify({ p_user_id: sub.user_id }) },
        );
        for (const event of candidates) {
          if (event.presentUntil && Date.parse(event.presentUntil) <= Date.now()) continue;
          const nearest = Math.min(...locations.filter(l => l.latitude != null && l.longitude != null &&
              (l.location_type !== 'CURRENT_SESSION' || Date.parse(l.updated_at) > Date.now() - 30 * 60000))
            .map(l => coverageDistanceKm(event, l.latitude, l.longitude)));
          if (!Number.isFinite(nearest) || nearest > effectiveRadiusKm(event.eventType, radiusKm)) continue;
          const version = event.official ? 'sachet-' + event.severity : 'v1';
          const location = event.locationName || 'your area';
          const reason = `${event.eventType} (${event.severity}) ${nearest.toFixed(1)} km from a saved location near ${location}`;

          // ---- IN_APP ----
          const inAppKey = `${sub.user_id}:${event.id}:IN_APP:${version}`;
          const inApp = sub.push_enabled === false ? 'disabled' : await recordNotification({
            userId: sub.user_id,
            eventId: event.id,
            channel: 'IN_APP',
            reason,
            dedupeKey: inAppKey,
          });
          if (inApp === 'created') result.recordsCreated++;
          else if (inApp === 'failed') result.recordsRejected++;

          // ---- EMAIL ----
          if (event.presentUntil && Date.parse(event.presentUntil) <= Date.now()) continue;
          if (sub.email_enabled && emailReady) {
            const email = profileMap.get(sub.user_id)?.email || '';
            if (email) {
              const emailKey = `${sub.user_id}:${event.id}:EMAIL:${version}`;
              const outcome = await recordNotification({
                userId: sub.user_id,
                eventId: event.id,
                channel: 'EMAIL',
                reason,
                dedupeKey: emailKey,
                send: async () => {
                  const sent = await sendNotificationEmail({
                    to: email,
                    eventType: event.eventType,
                    severity: event.severity,
                    location,
                    description: event.description || event.title,
                    sourceSummary: event.citations[0]?.sourceName || '',
                    sourceUrls: event.citations.flatMap(c => c.url ? [c.url] : []).slice(0, 3),
                    platformUrl: process.env.FRONTEND_URL || 'http://localhost:5173',
                  });
                  if (!sent.success) {
                    // Never swallow provider errors: the failure is stored on
                    // the notification row and logged without the address.
                    console.error(`[notifications] email dispatch failed user=${sub.user_id.slice(0, 8)}… event=${event.id.slice(0, 8)}…: ${sent.error}`);
                    throw new Error(sent.error || 'Email provider failed');
                  }
                },
              });
              if (outcome === 'created') result.recordsCreated++;
              else if (outcome === 'failed') {
                result.recordsRejected++;
                console.warn(`[notifications] email notification FAILED for user=${sub.user_id.slice(0, 8)}… event=${event.id.slice(0, 8)}…`);
              }
            } else {
              console.warn(`[notifications] email alert skipped: subscription ${sub.user_id.slice(0, 8)}… has no email address on the profile`);
            }
          }

          // ---- SMS ----
          if (event.presentUntil && Date.parse(event.presentUntil) <= Date.now()) continue;
          if (sub.sms_enabled && smsReady) {
            const phone = phoneMap.get(sub.user_id);
            if (phone) {
              const smsKey = `${sub.user_id}:${event.id}:SMS:${version}`;
              const outcome = await recordNotification({
                userId: sub.user_id,
                eventId: event.id,
                channel: 'SMS',
                reason,
                dedupeKey: smsKey,
                send: async () => {
                  const sent = await sendNotificationSms({
                    to: phone,
                    eventType: event.eventType,
                    severity: event.severity,
                    location,
                  });
                  if (!sent.success) throw new Error(sent.error || 'SMS provider failed');
                },
              });
              if (outcome === 'created') result.recordsCreated++;
              else if (outcome === 'failed') result.recordsRejected++;
            }
          }

        }
      }
    }));
    for (const worker of workers) if (worker.status === 'rejected') throw worker.reason;
    if (result.recordsRejected) result.status = 'PARTIAL';
  } catch (err) {
    result.status = 'FAILED';
    result.errorMessage = safeJobError(err);
  }

  return result;
}
