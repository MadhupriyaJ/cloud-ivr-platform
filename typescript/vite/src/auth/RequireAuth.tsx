import { Navigate, Outlet, useLocation } from 'react-router-dom';

import { ScreenLoader } from '@/components/loaders';

import { useAuthContext } from './useAuthContext';

/** Staff session required. A user who must change their password is sent to /account first. */
const RequireAuth = () => {
  const { auth, loading, currentUser } = useAuthContext();
  const location = useLocation();

  if (loading) {
    return <ScreenLoader />;
  }
  if (!auth) {
    return <Navigate to="/auth/login" state={{ from: location }} replace />;
  }
  if (currentUser?.mustChangePassword && location.pathname !== '/account') {
    return <Navigate to="/account" replace />;
  }
  return <Outlet />;
};

/** Renders children only when the user holds every permission; otherwise a short notice. */
const RequirePermission = ({ permissions, children }: { permissions: string[]; children: JSX.Element }) => {
  const { hasPermission } = useAuthContext();
  if (hasPermission(...permissions)) return children;
  return (
    <div className="card p-10 text-center">
      <h3 className="text-lg font-semibold text-gray-900 mb-2">Not available for your role</h3>
      <p className="text-sm text-gray-600">Ask an administrator if you need access to this page.</p>
    </div>
  );
};

export { RequireAuth, RequirePermission };
