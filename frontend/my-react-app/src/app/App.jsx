import { useCallback, useEffect, useState } from 'react';
import { RouterProvider } from 'react-router';
import { useDispatch, useSelector } from 'react-redux';
import { getUserSuccess, getUserUnavailable, getUserFail } from '../features/auth/state/authSlice';
import { getUser } from '../features/auth/services/auth.service';
import { rehydrateAuthSession, SERVICE_UNAVAILABLE_MESSAGE } from '../utils/api-error.utils';
import router from './router';

const App = () => {
  const dispatch = useDispatch();
  const { serviceUnavailable, error: authError } = useSelector((state) => state.auth);
  const [authChecked, setAuthChecked] = useState(false);
  const [isRetryingAuth, setIsRetryingAuth] = useState(false);

  const checkAuthSession = useCallback(async () => {
    const raw = localStorage.getItem('token');
    if (!raw) {
      return { status: 'unauthenticated' };
    }

    return rehydrateAuthSession({
      token: raw,
      fetchUser: getUser,
      dispatch,
      actions: {
        getUserSuccess,
        getUserFail,
        getUserUnavailable: (message) => getUserUnavailable({ message, token: raw }),
      },
      storage: localStorage,
    });
  }, [dispatch]);

  useEffect(() => {
    checkAuthSession().finally(() => {
      setAuthChecked(true);
    });
  }, [checkAuthSession]);

  const handleRetryConnection = async () => {
    setIsRetryingAuth(true);
    try {
      await checkAuthSession();
    } finally {
      setIsRetryingAuth(false);
    }
  };

  // Show a minimal full-screen loader until we know auth state
  if (!authChecked) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-white">
        <div className="flex flex-col items-center gap-3">
          <div className="w-10 h-10 border-4 border-emerald-600 border-t-transparent rounded-full animate-spin" />
          <p className="text-sm text-slate-500 font-medium">Loading FixNear...</p>
        </div>
      </div>
    );
  }

  return (
    <>
      {serviceUnavailable && (
        <div
          role="status"
          aria-live="polite"
          className="w-full bg-amber-50 border-b border-amber-200 px-4 py-2.5 text-sm text-amber-900 flex flex-wrap items-center justify-center gap-3"
        >
          <span>{authError || SERVICE_UNAVAILABLE_MESSAGE}</span>
          <button
            type="button"
            onClick={handleRetryConnection}
            disabled={isRetryingAuth}
            className="px-3 py-1 rounded-md bg-amber-900 text-white text-xs font-medium hover:bg-amber-800 disabled:opacity-50 cursor-pointer"
          >
            {isRetryingAuth ? 'Retrying...' : 'Try again'}
          </button>
        </div>
      )}
      <RouterProvider router={router} />
    </>
  );
};

export default App;
