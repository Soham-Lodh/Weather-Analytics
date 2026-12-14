import React, { useEffect, useRef } from 'react';
import L from 'leaflet';
import { SachetAlert, UserLocation } from '../../types/disaster';
import { getCategoryIconSvg, resolveAlertMapPoint } from './IndiaLiveMap';
import { Locate } from 'lucide-react';
import { uiText } from '../../lib/uiText';

interface UserLocationMapProps {
  alerts: SachetAlert[];
  nearbyAlerts: SachetAlert[];
  userLocation: UserLocation | null;
  selectedAlertId: string | null;
  onSelectAlert: (alert: SachetAlert) => void;
}

export const UserLocationMap: React.FC<UserLocationMapProps> = ({
  alerts,
  nearbyAlerts,
  userLocation,
  selectedAlertId,
  onSelectAlert,
}) => {
  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapInstanceRef = useRef<L.Map | null>(null);
  const layerGroupRef = useRef<L.LayerGroup | null>(null);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const onSelectAlertRef = useRef(onSelectAlert);
  const hasUserInteractedRef = useRef(false);
  const hasInitializedViewRef = useRef(false);
  const activeSelectionRef = useRef<string | null>(null);

  useEffect(() => {
    onSelectAlertRef.current = onSelectAlert;
  }, [onSelectAlert]);

  useEffect(() => {
    if (!mapContainerRef.current) return;

    if (!mapInstanceRef.current) {
      const map = L.map(mapContainerRef.current, {
        center: userLocation ? [userLocation.lat, userLocation.lng] : [21.5, 82.0],
        zoom: userLocation ? 11 : 5,
        zoomControl: false,
      });

      L.tileLayer(
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        {
          attribution: 'Tiles &copy; Esri — Source: Esri, Maxar, Earthstar Geographics',
          maxZoom: 19,
        }
      ).addTo(map);

      L.control.zoom({ position: 'topright' }).addTo(map);

      const layerGroup = L.layerGroup().addTo(map);
      layerGroupRef.current = layerGroup;
      mapInstanceRef.current = map;

      map.on('movestart zoomstart dragstart', () => {
        hasUserInteractedRef.current = true;
      });

      window.setTimeout(() => {
        map.invalidateSize();
        if (userLocation) {
          map.setView([userLocation.lat, userLocation.lng], 11, { animate: false });
        }
      }, 0);
    } else {
      if (userLocation) {
        mapInstanceRef.current.setView([userLocation.lat, userLocation.lng], 11, { animate: false });
        hasInitializedViewRef.current = true;
      }
    }

    if (mapContainerRef.current && !resizeObserverRef.current) {
      resizeObserverRef.current = new ResizeObserver(() => {
        window.requestAnimationFrame(() => {
          mapInstanceRef.current?.invalidateSize();
        });
      });
      resizeObserverRef.current.observe(mapContainerRef.current);
    }

    return () => {
      resizeObserverRef.current?.disconnect();
      resizeObserverRef.current = null;
      if (mapInstanceRef.current) {
        mapInstanceRef.current.remove();
        mapInstanceRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!mapInstanceRef.current || !layerGroupRef.current) return;
    const map = mapInstanceRef.current;
    const layerGroup = layerGroupRef.current;
    layerGroup.clearLayers();

    const allAlerts = alerts.length > 0 ? alerts : nearbyAlerts;
    const fitPoints: [number, number][] = [];
    const selectedAlert = selectedAlertId ? allAlerts.find((alert) => alert.id === selectedAlertId) : null;

    if (userLocation) {
      const userIconHtml = `
        <div class="relative flex items-center justify-center">
          <div class="absolute w-7 h-7 rounded-full bg-indigo-500/20 animate-ping"></div>
          <div class="w-4 h-4 rounded-full bg-indigo-600 ring-4 ring-indigo-200 shadow-xl"></div>
        </div>
      `;
      const userIcon = L.divIcon({
        html: userIconHtml,
        className: 'user-pin-marker',
        iconSize: [28, 28],
        iconAnchor: [14, 14],
      });
      L.marker([userLocation.lat, userLocation.lng], { icon: userIcon, zIndexOffset: 2000 })
        .bindPopup(`<strong>${uiText('present.yourLocation')}</strong><br/>${userLocation.cityName || 'Coordinates'}<br/>${userLocation.lat.toFixed(4)}, ${userLocation.lng.toFixed(4)}`)
        .addTo(layerGroup);
      fitPoints.push([userLocation.lat, userLocation.lng]);
    }

    // 2. Nearby alert polygons and markers
    allAlerts.forEach((alert, index) => {
      const isSelected = alert.id === selectedAlertId;
      const isNearby = nearbyAlerts.some((item) => item.id === alert.id);
      const strokeColor = isSelected ? '#4f46e5' : isNearby ? '#e11d48' : '#f59e0b';

      for (const area of alert.polygons ?? (alert.polygon ? [alert.polygon] : [])) {
        const polygon = L.polygon(area.coordinates, {
          color: strokeColor,
          weight: 3,
          fillColor: '#f43f5e',
          fillOpacity: 0.25,
          smoothFactor: 1,
        });
        polygon.on('click', () => onSelectAlertRef.current(alert));
        polygon.addTo(layerGroup);
      }

      for (const zone of alert.circles ?? (alert.circle ? [alert.circle] : [])) {
        L.circle(zone.center, {
          radius: zone.radiusKm * 1000,
          color: strokeColor,
          fillColor: '#f43f5e',
          fillOpacity: 0.2,
        }).addTo(layerGroup);
      }

      const markerPos = resolveAlertMapPoint(alert, index);

      if (markerPos) {
        fitPoints.push(markerPos);
        const iconHtml = `
          <div class="cursor-pointer flex flex-col items-center">
            <div class="w-7 h-7 rounded-2xl bg-white border border-slate-200 ring-2 ${isNearby ? 'ring-rose-200' : 'ring-amber-200'} flex items-center justify-center shadow-md">
              ${getCategoryIconSvg(alert.category, alert.severity)}
            </div>
          </div>
        `;
        const marker = L.marker(markerPos, {
          icon: L.divIcon({ html: iconHtml, className: 'near-disaster-marker', iconSize: [30, 30], iconAnchor: [15, 15] }),
        });
        marker.on('click', () => onSelectAlertRef.current(alert));
        marker.addTo(layerGroup);

        if (userLocation && isNearby) {
          // Draw dotted proximity line to user for nearby hazards only
          L.polyline([[userLocation.lat, userLocation.lng], markerPos], {
            color: '#6366f1',
            weight: 2,
            dashArray: '5, 8',
            opacity: 0.8,
          }).addTo(layerGroup);
        }
      }
    });

    const selectedPoint = selectedAlert ? resolveAlertMapPoint(selectedAlert, allAlerts.indexOf(selectedAlert)) : null;
    const selectionChanged = activeSelectionRef.current !== selectedAlertId;
    activeSelectionRef.current = selectedAlertId;

    if (userLocation && (!hasInitializedViewRef.current || selectionChanged)) {
      map.setView([userLocation.lat, userLocation.lng], 11, { animate: false });
      hasInitializedViewRef.current = true;
    } else if (selectedPoint && !hasUserInteractedRef.current) {
      map.setView(selectedPoint, 10, { animate: false });
      hasInitializedViewRef.current = true;
    } else if (fitPoints.length > 0 && (!hasInitializedViewRef.current || selectionChanged) && !hasUserInteractedRef.current) {
      const bounds = L.latLngBounds(fitPoints.map((pos) => L.latLng(pos[0], pos[1])));
      if (bounds.isValid()) {
        map.fitBounds(bounds.pad(0.12), { padding: [28, 28], maxZoom: 10, animate: false });
        hasInitializedViewRef.current = true;
      }
    }
  }, [alerts, nearbyAlerts, userLocation, selectedAlertId]);

  const handleRecenter = () => {
    if (mapInstanceRef.current && userLocation) {
      mapInstanceRef.current.setView([userLocation.lat, userLocation.lng], 10, { animate: true });
    }
  };

  return (
    <div className="relative w-full h-[320px] sm:h-[360px] rounded-2xl overflow-hidden border border-slate-200 shadow-sm bg-white">
      <div ref={mapContainerRef} className="w-full h-full z-0" />

      {/* Map Actions */}
      <div className="absolute top-3 right-3 z-10 flex flex-col gap-1.5">
        <button
          type="button"
          onClick={handleRecenter}
          disabled={!userLocation}
          className="p-2 rounded-xl bg-white/95 text-indigo-600 hover:text-indigo-800 border border-slate-200 shadow-md backdrop-blur-sm transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          title={uiText('present.yourLocation')}
        >
          <Locate className="w-4 h-4" />
        </button>
      </div>

      <div className="absolute bottom-3 left-3 z-10 px-3 py-1.5 rounded-full bg-white/95 border border-slate-200 text-[11px] text-slate-700 backdrop-blur-md flex items-center gap-2 shadow-sm">
        <span className="w-2.5 h-2.5 rounded-full bg-indigo-600 ring-2 ring-indigo-200"></span>
        <span className="font-medium">
          {userLocation
            ? `${uiText(userLocation.isCustomLookup ? 'present.monitoredLocation' : 'present.liveGps')} (${userLocation.cityName || `${userLocation.lat.toFixed(2)}, ${userLocation.lng.toFixed(2)}`})`
            : uiText('present.indiaOverview', { count: alerts.length || nearbyAlerts.length })}
        </span>
      </div>
    </div>
  );
};

