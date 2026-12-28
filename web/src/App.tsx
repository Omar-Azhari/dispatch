import { lazy, Suspense } from "react";
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation } from "react-router";
import { SessionProvider, useSession } from "./app/session";
import { LiveProvider } from "./app/live";
import { ToastProvider } from "./app/toast";
import { Shell } from "./app/Shell";
import { LoginPage } from "./pages/Login";
import { ErrorState, SkeletonRows } from "./components/ui";

const LiveBoardPage = lazy(() => import("./pages/LiveBoard").then((m) => ({ default: m.LiveBoardPage })));
const OrdersPage = lazy(() => import("./pages/Orders").then((m) => ({ default: m.OrdersPage })));
const OrderDetailPage = lazy(() => import("./pages/OrderDetail").then((m) => ({ default: m.OrderDetailPage })));
const DriversPage = lazy(() => import("./pages/Drivers").then((m) => ({ default: m.DriversPage })));
const DriverDetailPage = lazy(() => import("./pages/DriverDetail").then((m) => ({ default: m.DriverDetailPage })));
const RoutesPage = lazy(() => import("./pages/Routes").then((m) => ({ default: m.RoutesPage })));
const HistoryPage = lazy(() => import("./pages/History").then((m) => ({ default: m.HistoryPage })));
const SettingsPage = lazy(() => import("./pages/Settings").then((m) => ({ default: m.SettingsPage })));
const DriverApp = lazy(() => import("./driver/DriverApp").then((m) => ({ default: m.DriverApp })));

function Loading() {
  return (
    <div style={{ padding: 24 }}>
      <SkeletonRows rows={5} />
    </div>
  );
}

/** One layout for every console route, so the shell and the realtime socket survive navigation. */
function ConsoleLayout() {
  const { me, loading, error, refresh } = useSession();
  const loc = useLocation();
  if (loading) return <Loading />;
  if (error && !me) return <ErrorState error={error} onRetry={refresh} />;
  if (!me) return <Navigate to="/login" replace state={{ from: loc.pathname + loc.search }} />;
  if (me.principal.role === "driver") return <Navigate to="/driver" replace />;
  return (
    <LiveProvider enabled>
      <Shell>
        <Suspense fallback={<Loading />}>
          <Outlet />
        </Suspense>
      </Shell>
    </LiveProvider>
  );
}

function LoginRoute() {
  const { me, loading } = useSession();
  if (loading) return <Loading />;
  if (me) return <Navigate to={me.principal.role === "driver" ? "/driver" : "/board"} replace />;
  return <LoginPage />;
}

export function App() {
  return (
    <BrowserRouter>
      <ToastProvider>
        <SessionProvider>
          <Routes>
            <Route path="/login" element={<LoginRoute />} />
            <Route
              path="/driver/*"
              element={
                <Suspense fallback={<Loading />}>
                  <DriverApp />
                </Suspense>
              }
            />
            <Route element={<ConsoleLayout />}>
              <Route path="/board" element={<LiveBoardPage />} />
              <Route path="/orders" element={<OrdersPage />} />
              <Route path="/orders/:id" element={<OrderDetailPage />} />
              <Route path="/drivers" element={<DriversPage />} />
              <Route path="/drivers/:id" element={<DriverDetailPage />} />
              <Route path="/routes" element={<RoutesPage />} />
              <Route path="/history" element={<HistoryPage />} />
              <Route path="/settings" element={<SettingsPage />} />
            </Route>
            <Route path="*" element={<Navigate to="/board" replace />} />
          </Routes>
        </SessionProvider>
      </ToastProvider>
    </BrowserRouter>
  );
}
