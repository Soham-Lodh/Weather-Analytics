import 'leaflet/dist/leaflet.css';
import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  SachetAlert,
  UserLocation,
  RelevanceResult,
} from '../../types/disaster';
import { evaluateAllAlertsRelevance } from '../../lib/relevanceEngine';
import { IndiaLiveMap } from './IndiaLiveMap';
import { resolveAlertMapPoint } from './IndiaLiveMap';
import { UserLocationMap } from './UserLocationMap';
import { LocationIntelligencePanel } from './LocationIntelligencePanel';
import { AlertDetailDrawer } from './AlertDetailDrawer';
import { RealtimeWarningToast } from './RealtimeWarningToast';
import { ShareModal } from './ShareModal';
import { IndiaMapSkeleton, UserMapSkeleton, LocationSkeleton } from '../common/Skeletons';
import { Radio, Layers, MapPin, RefreshCw, AlertTriangle } from 'lucide-react';
import { uiText } from '../../lib/uiText';
import { apiUrl } from '../../lib/api';
import { canonicalEventToSachetAlert, type CanonicalEventDto } from '../../lib/canonicalEvents';
import { useRealtime } from '../../lib/useRealtime';
import { useAuth } from '../../lib/AuthContext';
import {
  fetchServerProximityAlerts,
  dismissProximityAlerts,
  topProximityAlert,
  type ProximityAlertDto,
} from '../../lib/proximityAlerts';

interface PresentWorkspaceProps {
  onFeedStatusChange?: (status: 'LIVE_FETCH' | 'ETAG_CACHED' | 'FALLBACK_SNAPSHOT' | 'ERROR', lastUpdated: string) => void;
}

export const PresentWorkspace: React.FC<PresentWorkspaceProps> = ({
  onFeedStatusChange,
}) => {
  const { user } = useAuth();
  const [alerts, setAlerts] = useState<SachetAlert[]>([]);
  const [feedNotice, setFeedNotice] = useState('');
  const [offline, setOffline] = useState(false);
  const refreshing = useRef(false);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [selectedAlert, setSelectedAlert] = useState<SachetAlert | null>(null);
  const [mobileTab, setMobileTab] = useState<'india' | 'nearme'>('india');
  const [serverProximity, setServerProximity] = useState<ReturnType<typeof topProximityAlert>>(null);
  const [serverProximityError, setServerProximityError] = useState<string | null>(null);

  const [userLocation, setUserLocation] = useState<UserLocation | null>(null);

  const [shareAlert, setShareAlert] = useState<SachetAlert | null>(null);
  const [shareRelevance, setShareRelevance] = useState<RelevanceResult | null>(null);
  const etagRef = useRef<string | null>(null);

  useEffect(() => {
    if (!navigator.geolocation) return;

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setUserLocation({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracyMeters: pos.coords.accuracy,
          cityName: 'Current GPS Point',
          timestamp: Date.now(),
          isCustomLookup: false,
        });
      },
      (err) => {
        console.log('Geolocation unavailable or denied:', err.message);
      },
      { timeout: 5000 }
    );
  }, []);

  const fetchAlerts = async () => {
    if (refreshing.current || document.hidden) return;
    refreshing.current = true;
    try {
      const headers: Record<string, string> = {};
      if (etagRef.current) headers['If-None-Match'] = etagRef.current;
      const res = await fetch(apiUrl('/api/events/active'), { headers, signal: AbortSignal.timeout(45000) });
      if (res.status === 304) {
        setOffline(false);
        onFeedStatusChange?.('ETAG_CACHED', new Date().toISOString());
        return;
      }
      if (!res.ok) throw new Error(`Active feed HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data.items)) throw new Error('Invalid active feed');
      const items = (data.items as CanonicalEventDto[]).map(canonicalEventToSachetAlert);
      setAlerts(items);
      setSelectedAlert(current => current && (items.find(item => item.identifier === current.identifier) ?? null));
      etagRef.current = res.headers.get('ETag');
      setOffline(false);
      setFeedNotice((data.notices || []).join(' '));
      onFeedStatusChange?.(data.notices?.length ? 'FALLBACK_SNAPSHOT' : 'LIVE_FETCH', data.retrievedAt);
    } catch (err) {
      setOffline(true);
      etagRef.current = null;
      console.warn('Present feed unavailable', err);
      onFeedStatusChange?.('ERROR', new Date().toISOString());
    } finally {
      refreshing.current = false;
      setIsLoading(false);
    }
  };

  // Expire local results even while the API is offline.
  useEffect(() => {
    const next = Math.min(...alerts.map(a => Date.parse(a.expires)).filter(Number.isFinite),
      serverProximity ? Date.parse(serverProximity.alert.expires) : Infinity);
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => {
      setAlerts(items => items.filter(a => Date.parse(a.expires) > Date.now()));
      setServerProximity(r => r && Date.parse(r.alert.expires) > Date.now() ? r : null);
      setSelectedAlert(a => a && Date.parse(a.expires) > Date.now() ? a : null);
    }, Math.max(0, Math.min(2147483647, next - Date.now() + 10)));
    return () => window.clearTimeout(timer);
  }, [alerts, serverProximity]);

  // Initial fetch and 30-sec polling
  useEffect(() => {
    void fetchAlerts();
    const interval = setInterval(fetchAlerts, 30000);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void fetchAlerts();
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []);

  const relevanceResults = useMemo(() => !offline && userLocation
    ? evaluateAllAlertsRelevance(alerts, userLocation) : [], [alerts, userLocation, offline]);
  const coordinates = useMemo<[number, number] | undefined>(() =>
    userLocation ? [userLocation.lat, userLocation.lng] : undefined, [userLocation]);

  // ---- Server-driven proximity alerts (spec section 1) ---------------------
  // The BACKEND decides whether the active disaster set intersects the user's
  // location (saved home location for registered users, explicit browser
  // location for guests). Guests without granted location access are skipped
  // silently — a proximity check must never nag for permissions.
  useEffect(() => {
    if (!user && !userLocation) {
      setServerProximity(null);
      return;
    }
    setServerProximity(null);
    let cancelled = false;
    let checking = false;
    const check = async () => {
      if (checking || document.hidden) return;
      checking = true;
      try {
        const location = userLocation && (userLocation.isCustomLookup || Date.now() - userLocation.timestamp < 30 * 60000) ? userLocation : null;
        const result = await fetchServerProximityAlerts(location, Boolean(user));
        if (cancelled) return;
        setServerProximityError(null);
        setServerProximity(topProximityAlert(result.all));
        const freshDtos: ProximityAlertDto[] = result.fresh.map((entry) => entry.dto);
        if (freshDtos.length > 0) {
          // Surface the strongest fresh alert, then remember ALL of them so a
          // 60s poll never re-toasts the same disaster.
          dismissProximityAlerts(freshDtos);
        }
      } catch (err) {
        if (!cancelled) {
          setServerProximity(null);
          setServerProximityError((err as Error).message);
          // Distinguish "no nearby disasters" from "the check failed" in logs
          console.warn('[present] proximity check failed:', (err as Error).message);
        }
      } finally {
        checking = false;
      }
    };
    void check();
    document.addEventListener('visibilitychange', check);
    const timer = setInterval(check, 60_000);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', check);
      clearInterval(timer);
    };
  }, [user, userLocation]);

  // True realtime: database-triggered broadcast when a verified event appears
  // or changes. Refresh the map immediately instead of waiting for polling;
  // a SACHET-style toast surfaces the event through the relevance engine.
  useRealtime({
    eventRadiusKm: null,
    referenceLat: userLocation?.lat ?? null,
    referenceLng: userLocation?.lng ?? null,
    onEvent: () => {
      void fetchAlerts();

    },
  });

  const displayAlerts = useMemo(
    () => alerts.filter((alert, index) => Boolean(resolveAlertMapPoint(alert, index))),
    [alerts]
  );

  // Nearby alerts for user location map
  const nearbyAlerts = useMemo(() => relevanceResults
    .filter((r) => r.status !== 'NOT_RELEVANT')
    .map((r) => r.alert), [relevanceResults]);

  const matched = serverProximity && alerts.find(a =>
    !a.stale && !a.approximate && Date.parse(a.effective) <= Date.now() &&
    a.severity === serverProximity.alert.severity &&
    (a.id === serverProximity.alert.id || a.identifier === serverProximity.alert.identifier));
  const topRelevance = !offline && matched && serverProximity ? { ...serverProximity, alert: matched } : null;

  // The list contains the full canonical DTO. A second lookup could be stale
  // or race a subsequent selection, especially during a cold start.
  const handleSelectAlert = (alert: SachetAlert) => setSelectedAlert(alert);

  const handleCheckCustomLocation = (loc: UserLocation) => {
    setUserLocation(loc);
  };

  const handleResetToGPS = () => {
    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          setUserLocation({
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
            accuracyMeters: pos.coords.accuracy,
            cityName: 'Current GPS Point',
            timestamp: Date.now(),
            isCustomLookup: false,
          });
        },
        () => {
          setUserLocation(null);
        }
      );
    }
  };

  const handleOpenShare = (alert: SachetAlert, rel?: RelevanceResult) => {
    setShareAlert(alert);
    setShareRelevance(rel || null);
  };

  return (
    <div className="max-w-7xl mx-auto px-3 sm:px-6 py-4 sm:py-6 space-y-6">
      {/* Mobile Tab Switcher */}
      <div className="flex sm:hidden bg-white p-1 rounded-xl border border-[#DDDDDD]">
        <button
          type="button"
          onClick={() => setMobileTab('india')}
          className={`flex-1 py-1.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
            mobileTab === 'india' ? 'bg-[#0F1B29] text-white shadow-sm' : 'text-[#747F8D]'
          }`}
        >
          <Layers className="w-3.5 h-3.5" />
          <span>{uiText('present.indiaOverview', { count: alerts.length })}</span>
        </button>
        <button
          type="button"
          onClick={() => setMobileTab('nearme')}
          className={`flex-1 py-1.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
            mobileTab === 'nearme' ? 'bg-[#0F1B29] text-white shadow-sm' : 'text-[#747F8D]'
          }`}
        >
          <MapPin className="w-3.5 h-3.5" />
          <span>{uiText('present.nearMe', { count: nearbyAlerts.length })}</span>
        </button>
      </div>

      {/* Top Map: India Live Disaster Map */}
      <div className={`${mobileTab === 'india' ? 'block' : 'hidden sm:block'} space-y-2`}>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Radio className="w-4 h-4 text-[#0F1B29] animate-pulse" />
            <h2 className="font-bold text-sm sm:text-base text-[#0F1B29]">
              {uiText('present.mapTitle')}
            </h2>
            <span className="text-xs px-2.5 py-0.5 rounded-full bg-[#ECF8F8] text-[#0F1B29] font-mono font-medium border border-[#DDDDDD]">
              {uiText('present.indiaOverview', { count: alerts.length })}
            </span>
          </div>
        </div>

        {serverProximityError && <p role="status" className="text-sm text-amber-800">Nearby warning check unavailable. Retrying automatically.</p>}
        {offline ? (
          <p role="alert" className="text-sm text-amber-800">Could not refresh alerts. Any remaining alerts are cached. Retrying automatically.</p>
        ) : feedNotice ? (
          <p role="status" className="text-sm text-amber-800">{feedNotice}</p>
        ) : !isLoading && !alerts.length && (
          <p role="status" className="text-sm text-slate-600">No current alerts in the latest update.</p>
        )}
        {isLoading ? (
          <IndiaMapSkeleton />
        ) : (
          <div className="space-y-3">
            <IndiaLiveMap
              alerts={displayAlerts}
              selectedAlertId={selectedAlert?.id || null}
              onSelectAlert={handleSelectAlert}
              userCoordinates={coordinates}
            />

            {alerts.length > 0 && (
              <details className="rounded-2xl border border-[#DDDDDD] bg-white" open={displayAlerts.length < alerts.length || undefined}>
                <summary className="cursor-pointer px-4 py-3 text-sm font-semibold">
                  All alerts ({alerts.length}){displayAlerts.length < alerts.length ? ` · ${alerts.length - displayAlerts.length} without map coordinates` : ''}
                </summary>
                <div className="max-h-72 overflow-y-auto divide-y divide-slate-100">
                  {alerts.map(a => (
                    <button key={a.id} onClick={() => handleSelectAlert(a)}
                      className="block text-left w-full px-4 py-3 text-sm break-words hover:bg-[#ECF8F8]">
                      <span className="block font-semibold">
                        {a.feedOrigin === 'NDMA_SACHET_LIVE' ? 'SACHET' : a.sourceAgency || 'Verified event'} · {a.severity} · {a.areaDesc}
                      </span>
                      {Date.parse(a.effective) > Date.now() && <span>Starts {new Date(a.effective).toLocaleString('en-IN')} · </span>}
                      {a.headline}
                    </button>
                  ))}
                </div>
              </details>
            )}
            {!userLocation && (
              <div className="rounded-2xl bg-white border border-dashed border-[#DDDDDD] px-4 py-3 shadow-sm flex items-center gap-3">
                <MapPin className="w-5 h-5 text-[#0F1B29] shrink-0" />
                <p className="text-xs text-[#747F8D] leading-relaxed">
                  {uiText('present.locationOptional')}
                </p>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Bottom Dual-Panel Layout: Location Intelligence + User Location Map */}
      <div className={`grid grid-cols-1 lg:grid-cols-12 gap-6 ${mobileTab === 'nearme' ? 'block' : 'hidden sm:grid'}`}>
        {/* Bottom Left: Location Intelligence Panel */}
        <div className="lg:col-span-6 space-y-4">
          {isLoading ? (
            <LocationSkeleton />
          ) : (
            <LocationIntelligencePanel
              userLocation={userLocation}
              relevanceResults={relevanceResults}
              selectedAlert={selectedAlert}
              onSelectAlert={handleSelectAlert}
              onCheckCustomLocation={handleCheckCustomLocation}
              onResetToGPS={handleResetToGPS}
              onOpenShareModal={(a, r) => handleOpenShare(a, r)}
            />
          )}
        </div>

        {/* Bottom Right: User Proximity Map */}
        <div className="lg:col-span-6 space-y-4">
          {isLoading ? (
            <UserMapSkeleton />
          ) : (
            <UserLocationMap
              alerts={displayAlerts}
              nearbyAlerts={nearbyAlerts}
              userLocation={userLocation}
              selectedAlertId={selectedAlert?.id || null}
              onSelectAlert={handleSelectAlert}
            />
          )}
        </div>
      </div>

      {/* Non-blocking Realtime Warning Toast */}
      <RealtimeWarningToast
        topRelevance={topRelevance}
        onViewDetails={handleSelectAlert}
        onShare={(a, r) => handleOpenShare(a, r)}
      />

      {/* Slide-over Alert Details Drawer */}
      {selectedAlert && (
        <AlertDetailDrawer
          alert={selectedAlert}
          onClose={() => setSelectedAlert(null)}
          onShare={(a) => handleOpenShare(a)}
        />
      )}

      {/* Share Modal */}
      {shareAlert && (
        <ShareModal
          alert={shareAlert}
          relevanceResult={shareRelevance}
          onClose={() => {
            setShareAlert(null);
            setShareRelevance(null);
          }}
        />
      )}
    </div>
  );
};

