import React, { useEffect, useState, lazy, Suspense } from 'react';
import { Navbar } from './components/Navbar';
import { HeroPage } from './components/HeroPage';
import { AuthProvider, useAuth } from './lib/AuthContext';
import { updateMetadata } from './lib/metadata';
import { apiUrl } from './lib/api';

// Route-level code splitting: each workspace loads on demand so the landing
// page ships only the shell. Heavy deps (Leaflet, react-markdown) ride along
// in their page chunks instead of the entry bundle.
const TeamPage = lazy(() =>
  import('./components/TeamPage').then((m) => ({ default: m.TeamPage })),
);
const PresentWorkspace = lazy(() =>
  import('./components/present/PresentWorkspace').then((m) => ({ default: m.PresentWorkspace })),
);
const PastWorkspace = lazy(() =>
  import('./components/past/PastWorkspace').then((m) => ({ default: m.PastWorkspace })),
);
const ProfilePage = lazy(() =>
  import('./components/auth/ProfilePage').then((m) => ({ default: m.ProfilePage })),
);
const ReportIncidentPage = lazy(() =>
  import('./components/reports/ReportIncidentPage').then((m) => ({ default: m.ReportIncidentPage })),
);
const AdminPage = lazy(() =>
  import('./components/admin/AdminPage').then((m) => ({ default: m.AdminPage })),
);
const AdminRoute = lazy(() =>
  import('./components/auth/AdminRoute').then((m) => ({ default: m.AdminRoute })),
);
const AdminLoginPage = lazy(() =>
  import('./components/auth/AdminLoginPage').then((m) => ({ default: m.AdminLoginPage })),
);
const UpdatePasswordPage = lazy(() =>
  import('./components/auth/UpdatePasswordPage').then((m) => ({ default: m.UpdatePasswordPage })),
);
// Chatbot payload (react-markdown + remark-gfm) is deferred until first open;
// once opened it stays mounted so conversation state persists exactly as before.
const AIAssistantDrawer = lazy(() =>
  import('./components/past/AIAssistantDrawer').then((m) => ({ default: m.AIAssistantDrawer })),
);

export function App() {
  return (
    <AuthProvider>
      <AppShell />
    </AuthProvider>
  );
}

/**
 * All chrome + routing lives here, inside AuthProvider, so the navbar can
 * react to auth state (Sign up button vs. profile avatar) without prop drilling.
 */
function AppShell() {
  const { user, loading } = useAuth();
  const [currentRoute, setCurrentRoute] = useState<string>(() =>
    typeof window === 'undefined' ? '/' : window.location.pathname
  );
  const [feedStatus, setFeedStatus] = useState<'LIVE_FETCH' | 'ETAG_CACHED' | 'FALLBACK_SNAPSHOT' | 'ERROR'>('LIVE_FETCH');
  const [lastUpdated, setLastUpdated] = useState<string>(new Date().toISOString());
  const [isVoiceAssistantOpen, setIsVoiceAssistantOpen] = useState<boolean>(false);
  // Drawer module loads on first open; afterwards the component stays mounted
  // (it renders null while closed) so conversation state survives reopen.
  const [chatbotLoaded, setChatbotLoaded] = useState<boolean>(false);

  // Only the landing page needs a cold-start hint. Data pages already
  // reach the API, and navigation to Team does not require a database.
  useEffect(() => {
    if (window.location.pathname !== '/') return;
    const timer = window.setTimeout(() => { void fetch(apiUrl('/api/ready')).catch(() => {}); }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (isVoiceAssistantOpen) setChatbotLoaded(true);
  }, [isVoiceAssistantOpen]);

  useEffect(() => { updateMetadata(currentRoute); }, [currentRoute]);

  // Synchronize browser history and navigation
  useEffect(() => {
    const handlePopState = () => {
      setCurrentRoute(window.location.pathname);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const handleRouteChange = (route: string) => {
    window.history.pushState({}, '', route);
    setCurrentRoute(route);
  };

  // Admin is gated: signed-out visitors land on the auth page instead.
  useEffect(() => {
    if (!loading && !user && currentRoute === '/admin') {
      setCurrentRoute('/profile');
      window.history.replaceState({}, '', '/profile');
    }
  }, [user, loading, currentRoute]);

  const isKnownRoute = ['/', '/present', '/past', '/report', '/profile', '/admin', '/admin/login', '/update-password', '/team'].includes(currentRoute);

  if (!isKnownRoute) {
    return (
      <div className="min-h-screen bg-[#ECF8F8] text-[#0F1B29] flex flex-col justify-center items-center px-4 font-sans select-none">
        <div className="max-w-md w-full bg-white border border-[#DDDDDD] rounded-3xl shadow-sm p-8 text-center space-y-4">
          <div className="mx-auto w-14 h-14 rounded-2xl bg-[#DDDDDD]/50 border border-[#DDDDDD] flex items-center justify-center text-[#0F1B29] font-bold text-xl">
            404
          </div>
          <div className="space-y-1">
            <h1 className="text-2xl font-bold text-[#0F1B29]">Page not found</h1>
            <p className="text-xs text-[#747F8D]">
              The requested Aapda Drishti workspace is not available.
            </p>
          </div>
          <button
            type="button"
            onClick={() => handleRouteChange('/')}
            className="inline-flex items-center justify-center px-4 py-2.5 rounded-xl bg-[#0F1B29] hover:bg-[#0f1b29]/90 text-white font-semibold text-xs shadow-sm transition-all cursor-pointer"
          >
            Return Home
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="h-screen bg-[#ECF8F8] text-[#0F1B29] flex flex-col selection:bg-[#747F8D] selection:text-white font-sans overflow-hidden">
      {/* Top Navigation Bar */}
      <Navbar
        currentRoute={currentRoute}
        onRouteChange={handleRouteChange}
        feedStatus={feedStatus}
        lastUpdated={lastUpdated}
        onOpenVoiceAssistant={() => setIsVoiceAssistantOpen(true)}
      />

      {/* Main Workspace based on selected Route. One Suspense boundary covers
          all lazy routes; the fallback paints the page background while a
          route chunk arrives, then each page's own skeletons take over. */}
      <main className="flex-1 min-h-0 bg-[#ECF8F8] pt-16 overflow-y-auto">
        <Suspense fallback={<div className="h-full" />}>
        {currentRoute === '/' && (
          <HeroPage
            onExplore={() => handleRouteChange('/past')}
          />
        )}

        {currentRoute === '/present' && (
          <PresentWorkspace
            onFeedStatusChange={(status, time) => {
              setFeedStatus(status);
              setLastUpdated(time);
            }}
          />
        )}

        {currentRoute === '/past' && (
          <PastWorkspace
            isVoiceAssistantOpen={isVoiceAssistantOpen}
            onCloseVoiceAssistant={() => setIsVoiceAssistantOpen(false)}
            onOpenVoiceAssistant={() => setIsVoiceAssistantOpen(true)}
          />
        )}

        {currentRoute === '/team' && (
          <TeamPage />
        )}

        {currentRoute === '/report' && <ReportIncidentPage />}

        {currentRoute === '/profile' && <ProfilePage />}

        {currentRoute === '/admin' && <AdminRoute><AdminPage /></AdminRoute>}

        {currentRoute === '/admin/login' && <AdminLoginPage />}

        {currentRoute === '/update-password' && <UpdatePasswordPage />}
        </Suspense>
      </main>

      {/* Floating Global Chatbot Drawer (accessible from navbar bot button) —
          lazily imported on first open to keep react-markdown out of the
          critical path; remains mounted after first open to preserve state. */}
      {chatbotLoaded && (
        <Suspense fallback={null}>
          <AIAssistantDrawer
            isOpen={isVoiceAssistantOpen}
            onClose={() => setIsVoiceAssistantOpen(false)}
          />
        </Suspense>
      )}
    </div>
  );
}

export default App;
