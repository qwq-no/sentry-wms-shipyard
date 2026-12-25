import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from './auth.jsx';
import { canAccessPath, getLandingPath, HIDDEN_PATHS } from './navigation.js';
import ErrorBoundary from './components/ErrorBoundary.jsx';
import Layout from './components/Layout.jsx';
import Login from './pages/Login.jsx';
import ChangePassword from './pages/ChangePassword.jsx';
import Bins from './pages/Bins.jsx';
import Zones from './pages/Zones.jsx';
import Data from './pages/Data.jsx';
import Warehouses from './pages/Warehouses.jsx';
import Users from './pages/Users.jsx';
import AuditLog from './pages/AuditLog.jsx';
import ShipyardOutbound from './pages/ShipyardOutbound.jsx';
import ShipyardInbound from './pages/ShipyardInbound.jsx';
import ShipyardInboundStage2 from './pages/ShipyardInboundStage2.jsx';
import ShipyardInboundExceptions from './pages/ShipyardInboundExceptions.jsx';
import ShipyardInventory from './pages/ShipyardInventory.jsx';
import ShipyardPrewarehouse from './pages/ShipyardPrewarehouse.jsx';
import ShipyardPrewarehouseLocations from './pages/ShipyardPrewarehouseLocations.jsx';
import ShipyardPrewarehousePools from './pages/ShipyardPrewarehousePools.jsx';
import ShipyardPrewarehouseCounting from './pages/ShipyardPrewarehouseCounting.jsx';
import ShipyardReports from './pages/ShipyardReports.jsx';
import ShipyardSettings from './pages/ShipyardSettings.jsx';

function DefaultLanding() {
  const { user } = useAuth();
  const { t } = useTranslation();
  const target = getLandingPath(user);
  if (target) return <Navigate to={target} replace />;
  return (
    <div style={{ padding: 24, color: 'var(--text-secondary)' }}>
      {t('nav.noAvailablePages')}
    </div>
  );
}

function ProtectedRoute({ children }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) return null;
  if (!user) return <Navigate to="/login" replace />;
  // Forced password change: block everything except the change-password
  // page until the server-side flag clears. The /api/auth/me response is
  // the source of truth; flipping the admin UI client-side would not
  // actually let the user past the middleware's 403 anyway.
  if (user.must_change_password && location.pathname !== '/change-password') {
    return <Navigate to="/change-password" replace />;
  }
  return children;
}

function PageAccess({ children }) {
  const { user } = useAuth();
  const location = useLocation();
  if (!canAccessPath(user, location.pathname)) {
    const target = getLandingPath(user);
    return <Navigate to={target || '/'} replace />;
  }
  return children;
}

export default function App() {
  const { t } = useTranslation();
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route element={<ProtectedRoute><PageAccess><Layout /></PageAccess></ProtectedRoute>}>
        <Route path="/change-password" element={<ErrorBoundary fallbackMessage={t('fallback.changePassword')}><ChangePassword /></ErrorBoundary>} />
        <Route path="/" element={<DefaultLanding />} />
        <Route path="/shipyard-inventory" element={<ErrorBoundary fallbackMessage={t('fallback.shipyardInventory')}><ShipyardInventory /></ErrorBoundary>} />
        <Route path="/shipyard-outbound" element={<ErrorBoundary fallbackMessage={t('fallback.shipyardOutbound')}><ShipyardOutbound /></ErrorBoundary>} />
        <Route path="/shipyard-inbound" element={<ErrorBoundary fallbackMessage={t('fallback.shipyardInbound')}><ShipyardInbound /></ErrorBoundary>} />
        <Route path="/shipyard-inbound-batches" element={<ErrorBoundary fallbackMessage={t('fallback.shipyardInboundStage2')}><ShipyardInboundStage2 /></ErrorBoundary>} />
        <Route path="/shipyard-inbound-exceptions" element={<ErrorBoundary fallbackMessage={t('fallback.shipyardInboundExceptions')}><ShipyardInboundExceptions /></ErrorBoundary>} />
        <Route path="/shipyard-prewarehouse" element={<ErrorBoundary fallbackMessage={t('fallback.shipyardPrewarehouse')}><ShipyardPrewarehouse /></ErrorBoundary>} />
        <Route path="/shipyard-prewarehouse/locations" element={<ErrorBoundary fallbackMessage={t('fallback.shipyardPrewarehouseLocations')}><ShipyardPrewarehouseLocations /></ErrorBoundary>} />
        <Route path="/shipyard-prewarehouse/pools" element={<ErrorBoundary fallbackMessage={t('fallback.shipyardPrewarehousePools')}><ShipyardPrewarehousePools /></ErrorBoundary>} />
        <Route path="/shipyard-prewarehouse/counting" element={<ErrorBoundary fallbackMessage={t('fallback.shipyardPrewarehouseCounting')}><ShipyardPrewarehouseCounting /></ErrorBoundary>} />
        <Route path="/shipyard-reports" element={<ErrorBoundary fallbackMessage={t('fallback.shipyardReports')}><ShipyardReports /></ErrorBoundary>} />
        <Route path="/shipyard-settings" element={<ErrorBoundary fallbackMessage={t('fallback.shipyardSettings')}><ShipyardSettings /></ErrorBoundary>} />
        {/* Warehouse layout stays under /data with only the three tabs used
            by the shipyard workflow. Preferred Bins is hidden like the other
            legacy WMS pages. */}
        <Route path="/data" element={<ErrorBoundary fallbackMessage={t('fallback.data')}><Data /></ErrorBoundary>}>
          <Route path="warehouses" element={<Warehouses />} />
          <Route path="bins" element={<Bins />} />
          <Route path="zones" element={<Zones />} />
          <Route path="preferred-bins" element={<Navigate to="/" replace />} />
        </Route>
        <Route path="/warehouses" element={<Navigate to="/data/warehouses" replace />} />
        <Route path="/bins" element={<Navigate to="/data/bins" replace />} />
        <Route path="/zones" element={<Navigate to="/data/zones" replace />} />
        <Route path="/users" element={<ErrorBoundary fallbackMessage={t('fallback.users')}><Users /></ErrorBoundary>} />
        <Route path="/audit-log" element={<ErrorBoundary fallbackMessage={t('fallback.auditLog')}><AuditLog /></ErrorBoundary>} />
        {HIDDEN_PATHS.map((path) => (
          <Route key={path} path={path} element={<Navigate to="/" replace />} />
        ))}
      </Route>
    </Routes>
  );
}
