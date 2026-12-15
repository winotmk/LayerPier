import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import type { ReactNode } from 'react';
import { ToastProvider } from './components/ui';
import { SessionProvider, useSession } from './state/session';
import { LoginPage } from './pages/LoginPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { ProjectPage } from './pages/ProjectPage';
import { AdminPage } from './pages/AdminPage';

function RequireAuth({ children, admin = false }: { children: ReactNode; admin?: boolean }) {
  const location = useLocation();
  const { status, user } = useSession();
  if (status === 'loading') {
    return (
      <div className="flex h-full items-center justify-center text-[13px] text-muted">正在加载工作台…</div>
    );
  }
  if (status !== 'authenticated' || !user) {
    return <Navigate to={'/login?return=' + encodeURIComponent(location.pathname + location.search)} replace />;
  }
  if (admin && user.platformRole !== 'admin') {
    return (
      <div className="flex h-full items-center justify-center text-[13px] text-muted">当前账号没有管理后台权限</div>
    );
  }
  return <>{children}</>;
}

export function App() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        refetchOnWindowFocus: false,
        retry: 1,
        staleTime: 10_000
      }
    }
  });

  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <SessionProvider>
          <ToastProvider>
            <Routes>
              <Route path="/login" element={<LoginPage />} />
              <Route
                path="/projects"
                element={
                  <RequireAuth>
                    <ProjectsPage />
                  </RequireAuth>
                }
              />
              <Route
                path="/p/:projectId"
                element={
                  <RequireAuth>
                    <ProjectPage />
                  </RequireAuth>
                }
              />
              <Route
                path="/admin"
                element={
                  <RequireAuth admin>
                    <AdminPage />
                  </RequireAuth>
                }
              />
              <Route path="*" element={<Navigate to="/projects" replace />} />
            </Routes>
          </ToastProvider>
        </SessionProvider>
      </BrowserRouter>
    </QueryClientProvider>
  );
}
