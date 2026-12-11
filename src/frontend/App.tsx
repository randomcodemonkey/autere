import { useState, useEffect, useCallback, useRef } from 'react';
import { Routes, Route } from 'react-router-dom';
import { LoginScreen } from './components/LoginScreen';
import { ChangePasswordScreen } from './components/ChangePassword';
import { AppPage } from './pages/AppPage';
import { RootRedirect } from './pages/RootRedirect';
import { NotFound } from './pages/NotFound';
import { useSSE } from './hooks/useSSE';
import { useAuth } from './hooks/useAuth';
import type { SSEMessage } from './types';

function App() {
  // Auth
  const { authenticated, loginError, userRole, username, mustChangePassword, impersonating, checkAuthStatus, login, logout } = useAuth();
  const [authChecked, setAuthChecked] = useState(false);
  const [restarting, setRestarting] = useState(false);

  const restartingRef = useRef(restarting);
  restartingRef.current = restarting;

  // Mutable ref for the active page's SSE handler.
  const pageHandlerRef = useRef<(msg: SSEMessage) => void>(() => {});

  // Scheduler pushes 'tasks' when a run starts/finishes (payload-free marker);
  // the counter lets the tasks card refetch instead of polling. 'issues' does
  // the same for the Issues view and its unacknowledged badge; 'tools' for the
  // scripted-tool library (an agent may add/edit one).
  const [tasksVersion, setTasksVersion] = useState(0);
  const [issuesVersion, setIssuesVersion] = useState(0);
  const [toolsVersion, setToolsVersion] = useState(0);
  const handleSSEMessage = useCallback((msg: SSEMessage) => {
    if (restartingRef.current && msg.type === 'status' && msg.data?.sessionId) {
      setRestarting(false);
    }
    if (msg.type === 'tasks') setTasksVersion((v) => v + 1);
    if (msg.type === 'issues') setIssuesVersion((v) => v + 1);
    if (msg.type === 'tools') setToolsVersion((v) => v + 1);
    pageHandlerRef.current(msg);
  }, []);

  const { connected: sseConnected, connecting: sseConnecting, connect: sseConnect, disconnect: sseDisconnect } = useSSE({
    onMessage: handleSSEMessage,
    autoConnect: authenticated,
  });

  // A connection attempt is in flight (initial load, SPA navigation remount,
  // or reconnect after a drop). Show "Loading" rather than "Disconnected" —
  // the backend is fine, we're just re-establishing the SSE stream.
  const sseLoading = !sseConnected && sseConnecting;
  const baseStatusType = !authenticated
    ? 'disconnected'
    : sseLoading
    ? 'loading'
    : !sseConnected
    ? 'disconnected'
    : restarting
    ? 'disconnected'
    : 'connected';
  const baseStatusText = !authenticated
    ? 'Disconnected'
    : sseLoading
    ? 'Loading…'
    : !sseConnected
    ? 'Disconnected'
    : restarting
    ? 'Disconnected'
    : 'Idle';

  useEffect(() => {
    checkAuthStatus().then(() => {
      setAuthChecked(true);
    });
  }, [checkAuthStatus]);

  const handleLogin = useCallback(async (user: string, password: string): Promise<boolean> => {
    return login(user, password);
  }, [login]);

  // Logged in but forced to pick a new password (first login / admin reset):
  // render ONLY the change-password screen — every other API call would 403.
  if (authenticated && mustChangePassword) {
    return (
      <ChangePasswordScreen
        username={username}
        onSuccess={() => { checkAuthStatus(); }}
        onLogout={() => { logout(); }}
      />
    );
  }

  if (!authChecked) return null;

  // Unauthenticated: show ONLY the login screen. Routes (and their data
  // fetching, e.g. RootRedirect's session list) stay unmounted until login
  // succeeds — otherwise they fire 401s on page load and get stuck in
  // error states that never retry after login.
  if (!authenticated) {
    return <LoginScreen open={true} error={loginError} onLogin={handleLogin} />;
  }

  return (
    <>
      <Routes>
        <Route path="/" element={
          <RootRedirect />
        } />
        <Route path="/session/:sessionId/:view?" element={
          <AppPage
            authenticated={authenticated}
            username={username}
            userRole={userRole}
            impersonating={impersonating}
            logout={logout}
            sseConnected={sseConnected}
            pageHandlerRef={pageHandlerRef}
            baseStatusType={baseStatusType}
            baseStatusText={baseStatusText}
            restarting={restarting}
            setRestarting={setRestarting}
            sseDisconnect={sseDisconnect}
            sseConnect={sseConnect}
            tasksVersion={tasksVersion}
            issuesVersion={issuesVersion}
            toolsVersion={toolsVersion}
          />
        } />
        <Route path="/settings" element={<RootRedirect />} />
        <Route path="*" element={
          <NotFound />
        } />
      </Routes>
    </>
  );
}

export default App;
