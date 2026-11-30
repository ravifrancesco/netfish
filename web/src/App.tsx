import { Suspense, lazy, useEffect, useLayoutEffect, useState } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError, api, setUnauthorizedHandler } from './api';
import { desktop, onTunnelLog } from './lib/desktop';
import { Nav } from './components/Nav';
import { Splash, shouldShowSplash } from './components/Splash';
import { PageLoader, ToastProvider } from './components/ui';
import { useConfig, useMe } from './lib/hooks';
import { isTV, manageFocus } from './lib/tv';
import ActivityPage from './pages/Activity';
import Browse from './pages/Browse';
import Home, { Discover } from './pages/Home';
import Login from './pages/Login';
import PersonPage from './pages/Person';
import Search from './pages/Search';
import Settings from './pages/Settings';
import Setup from './pages/Setup';
import Title from './pages/Title';
import { t } from './i18n';
import { useReadyNotifications, useTogetherNotifications } from './lib/notify';
import { JoinRoom } from './components/Together';
import { useLive } from './lib/together';
import { useOfflineAware } from './lib/offline';
import { usePreload } from './lib/preload';
import { keepPages } from './lib/keep';
import { CastBar, RemoteBar } from './components/PlayOn';
import { forgetPicked, ProfilePicker, useProfiles, wasPicked } from './components/ProfilePicker';

// The player pulls in hls.js; only load it when someone presses play.
const Watch = lazy(() => import('./pages/Watch'));
const Remote = lazy(() => import('./pages/Remote'));
const ChannelsPage = lazy(() => import('./pages/Channels'));
const ChannelPlayer = lazy(() => import('./pages/ChannelPlayer'));
const Photos = lazy(() => import('./pages/Photos'));

function ScrollToTop() {
  const { pathname } = useLocation();
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);
  return null;
}

/** TV: focus the first thing on each page, or where you were when you come back. */
function TvFocus() {
  const location = useLocation();
  // The player starts with nothing focused, so the remote's arrows skip and Select pauses.
  useEffect(
    () => (isTV() && !location.pathname.startsWith('/watch/') && !location.pathname.startsWith('/channels/') ? manageFocus(location.key) : undefined),
    [location.key, location.pathname],
  );
  return null;
}

/** "Switch profile" from the menu. */
function SwitchProfile() {
  const navigate = useNavigate();
  return (
    <ProfilePicker
      onAdd={() => navigate('/profiles/add')}
      onPicked={() => navigate('/', { replace: true })}
      onSignIn={(name) => navigate(`/profiles/add?again=${encodeURIComponent(name)}`)}
    />
  );
}

/** Adding someone, or someone signing in again (`?again=<name>`). */
function AddProfile() {
  const navigate = useNavigate();
  const again = new URLSearchParams(useLocation().search).get('again') ?? undefined;
  return <Login adding again={again} onCancel={() => navigate('/profiles', { replace: true })} onDone={() => navigate('/', { replace: true })} />;
}

/** What the app's tunnel did away from home, into Netfish's log (the app says when there's more). */
function useTunnelLog(userId: string) {
  useEffect(() => {
    const app = desktop();
    const take = app?.tunnel?.log;
    if (!take) return;
    const pass = async () => {
      const lines = await take().catch(() => undefined);
      if (lines?.length) await api.appLog(app.platform, lines).catch(() => undefined);
    };
    void pass();
    return onTunnelLog(() => void pass());
  }, [userId]);
}

function Shell({ user }: { user: NonNullable<ReturnType<typeof useMe>['data']> }) {
  const { pathname } = useLocation();
  const qc = useQueryClient();
  // The apps open on the pages as they were last time, for this person.
  useLayoutEffect(() => keepPages(qc, user.id), [qc, user.id]);
  useReadyNotifications(user.id);
  useTogetherNotifications(user.id);
  // The players (a film, a channel) and the profile picker fill the screen without the menu bar.
  const watching = pathname.startsWith('/watch/') || pathname.startsWith('/channels/') || pathname.startsWith('/profiles');
  // Open as long as Netfish is: rooms, screens, and films sent here from another device.
  useLive();
  // The apps: downloads watched offline reach the server, and a lost server means offline mode.
  useOfflineAware();
  // The rest of the menu, ready before it's opened.
  usePreload();
  useTunnelLog(user.id);
  return (
    <>
      <ScrollToTop />
      <TvFocus />
      {!watching && <Nav user={user} />}
      <main className={watching ? 'main main--player' : 'main'}>
        <Suspense fallback={<div className="page container"><PageLoader /></div>}>
          <Routes>
            <Route path="/" element={<Home />} />
            <Route path="/discover" element={<Discover />} />
            <Route path="/movies" element={<Browse key="movie" mediaType="movie" />} />
            <Route path="/shows" element={<Browse key="tv" mediaType="tv" />} />
            <Route path="/search" element={<Search />} />
            <Route path="/title/:type/:id" element={<Title />} />
            <Route path="/person/:id" element={<PersonPage />} />
            <Route path="/activity" element={<ActivityPage />} />
            <Route path="/settings" element={<Settings />} />
            <Route path="/watch/:itemId" element={<Watch />} />
            <Route path="/together/:id" element={<JoinRoom />} />
            <Route path="/remote/:id" element={<Remote />} />
            <Route path="/channels" element={<ChannelsPage />} />
            <Route path="/channels/:number" element={<ChannelPlayer />} />
            <Route path="/photos" element={<Photos key="top" />} />
            <Route path="/photos/:id" element={<Photos />} />
            <Route path="/profiles" element={<SwitchProfile />} />
            <Route path="/profiles/add" element={<AddProfile />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Suspense>
      </main>
      {/* Playing on another device from here: a way back to its remote. */}
      {!watching && !pathname.startsWith('/remote/') && <RemoteBar />}
      {/* A film on a Chromecast: a way back to its player. */}
      {!watching && <CastBar />}
    </>
  );
}

export function App() {
  const qc = useQueryClient();
  const config = useConfig();
  const me = useMe();
  const [splash, setSplash] = useState(shouldShowSplash);

  useEffect(() => {
    setUnauthorizedHandler(() => qc.setQueryData(['me'], null));
  }, [qc]);

  const signedOut = me.data === null || (me.error instanceof ApiError && me.error.status === 401);
  const profiles = useProfiles();
  const [adding, setAdding] = useState(false);
  /** Someone picked whose sign-in has run out: their name, for signing in again. */
  const [again, setAgain] = useState<string>();
  const [picked, setPicked] = useState(wasPicked);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  // TVs keep apps running in the background: coming back after a while is like opening it, so
  // a TV several people use asks who's watching again.
  useEffect(() => {
    if (!isTV()) return;
    let hiddenAt = 0;
    const onVisibility = () => {
      if (document.hidden) hiddenAt = Date.now();
      else if (hiddenAt && Date.now() - hiddenAt > 10 * 60_000) {
        forgetPicked();
        setPicked(false);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);
  /** Someone picked (or signed in) when Netfish opened: on to Home if it opened on the profiles page. */
  const choose = () => {
    setPicked(true);
    if (pathname.startsWith('/profiles')) navigate('/', { replace: true });
  };
  const ready = !config.isLoading && (me.isSuccess || me.isError) && (profiles.isSuccess || profiles.isError);
  const known = profiles.data?.profiles ?? [];
  // A device several people use asks who's watching when Netfish opens.
  const ask = !picked && known.length > 1 && profiles.data?.ask;
  // Whoever just signed in is who's watching.
  const signedIn = () => {
    setAdding(false);
    setAgain(undefined);
    choose();
  };

  return (
    <ToastProvider>
      {splash && <Splash ready={ready} onDone={() => setSplash(false)} />}
      {ready &&
        (config.data?.setupRequired ? (
          <Setup />
        ) : again ? (
          <Login adding again={again} onCancel={() => setAgain(undefined)} onDone={signedIn} />
        ) : signedOut && known.length && !adding ? (
          <ProfilePicker onAdd={() => setAdding(true)} onPicked={choose} onSignIn={setAgain} />
        ) : signedOut ? (
          <Login adding={adding} onCancel={known.length ? () => setAdding(false) : undefined} onDone={signedIn} />
        ) : me.data && ask ? (
          <ProfilePicker onAdd={() => setAdding(true)} onPicked={choose} onSignIn={setAgain} />
        ) : me.data && adding ? (
          <Login adding onCancel={() => setAdding(false)} onDone={signedIn} />
        ) : me.data ? (
          <Shell user={me.data} />
        ) : (
          <div className="page container empty">
            <p>{(me.error as Error)?.message ?? t("Can't reach the Netfish server.")}</p>
            <button className="btn btn--ghost" onClick={() => void me.refetch()}>
              {t('Try again')}
            </button>
          </div>
        ))}
    </ToastProvider>
  );
}
