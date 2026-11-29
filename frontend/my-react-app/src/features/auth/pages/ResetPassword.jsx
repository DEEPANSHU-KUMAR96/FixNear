import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import useAuth from '../hooks/useAuth';

const ResetPassword = () => {
  const [searchParams] = useSearchParams();
  const token = searchParams.get('token') || '';

  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [localError, setLocalError] = useState('');
  const [successMessage, setSuccessMessage] = useState('');
  const [isSuccess, setIsSuccess] = useState(false);

  const { resetPassword, isLoading, error } = useAuth();
  const navigate = useNavigate();

  const handleSubmit = async (e) => {
    e.preventDefault();
    setSuccessMessage('');
    setLocalError('');

    if (!token.trim()) {
      setLocalError('Password reset token is missing or invalid. Please request a new link.');
      return;
    }

    if (password.length < 6) {
      setLocalError('Password must be at least 6 characters long.');
      return;
    }

    if (password !== confirmPassword) {
      setLocalError('Passwords do not match. Please verify and try again.');
      return;
    }

    try {
      const res = await resetPassword(token.trim(), password);
      setIsSuccess(true);
      setSuccessMessage(res?.message || 'Password reset successfully! Redirecting to login...');
      setTimeout(() => {
        navigate('/login', { replace: true });
      }, 2500);
    } catch (err) {
      setLocalError(
        err?.message || (typeof err === 'string' ? err : 'Reset token is invalid or expired. Please request a new link.')
      );
    }
  };

  const displayError = localError || (typeof error === 'string' ? error : error?.message);

  return (
    <main className="min-h-screen bg-slate-50 flex flex-col justify-center items-center p-4">
      <Link to="/" className="flex items-center gap-2 mb-8 group">
        <div className="w-8 h-8 rounded-lg bg-emerald-600 flex items-center justify-center text-white font-bold text-sm shadow-xs">
          FN
        </div>
        <span className="text-2xl font-bold text-slate-900">
          Fix<span className="text-emerald-600">Near</span>
        </span>
      </Link>

      <div className="w-full max-w-md p-8 bg-white rounded-2xl shadow-xl border border-slate-100">
        <h1 className="text-2xl font-extrabold text-slate-900 text-center mb-1">Reset Password</h1>
        <p className="text-center text-xs sm:text-sm text-slate-500 mb-6">
          Enter your new password below to secure your FixNear account.
        </p>

        {/* Missing Token Warning */}
        {!token.trim() && (
          <div className="mb-6 p-4 bg-amber-50 border border-amber-200 text-amber-900 rounded-xl text-xs space-y-3">
            <div className="flex items-center gap-2 font-semibold">
              <span>⚠️</span>
              <span>Missing or Invalid Reset Link</span>
            </div>
            <p className="text-slate-600">
              No reset token was found in the URL. Password reset links expire after 15 minutes and can only be used once.
            </p>
            <Link
              to="/forgot-password"
              className="inline-block text-center w-full py-2 px-3 bg-amber-600 hover:bg-amber-700 text-white font-semibold rounded-lg text-xs transition shadow-2xs"
            >
              Request a New Reset Link
            </Link>
          </div>
        )}

        {/* Success Alert */}
        {successMessage && (
          <div className="mb-4 p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-lg text-xs space-y-2">
            <div className="flex items-center gap-1.5 font-semibold">
              <span>✓</span>
              <span>{successMessage}</span>
            </div>
            <p className="text-[11px] text-emerald-700">
              You will be redirected to the sign in page momentarily.
            </p>
            <Link
              to="/login"
              className="inline-block text-center w-full py-2 px-3 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold rounded-lg text-xs transition shadow-2xs"
            >
              Sign In Now
            </Link>
          </div>
        )}

        {/* Error Alert */}
        {displayError && !isSuccess && (
          <div className="mb-4 p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-lg text-xs">
            <div className="flex items-start gap-1.5">
              <span className="shrink-0 mt-0.5">⚠️</span>
              <div className="space-y-1">
                <p className="font-semibold">{displayError}</p>
                {displayError.toLowerCase().includes('expired') || displayError.toLowerCase().includes('invalid') ? (
                  <p className="text-[11px] text-rose-700">
                    Need a new link?{' '}
                    <Link to="/forgot-password" className="underline font-semibold hover:text-rose-900">
                      Request another password reset
                    </Link>
                  </p>
                ) : null}
              </div>
            </div>
          </div>
        )}

        {/* Password Form (only active if token is present and not already successfully reset) */}
        {token.trim() && !isSuccess && (
          <form className="flex flex-col gap-4" onSubmit={handleSubmit}>
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-xs font-semibold text-slate-700" htmlFor="password">
                  New Password (min. 6 characters)
                </label>
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="text-xs text-slate-500 hover:text-slate-700 font-medium cursor-pointer"
                >
                  {showPassword ? 'Hide' : 'Show'}
                </button>
              </div>
              <input
                className="w-full p-2.5 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500"
                type={showPassword ? 'text' : 'password'}
                name="password"
                id="password"
                required
                minLength={6}
                placeholder="••••••••"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={isLoading}
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1" htmlFor="confirmPassword">
                Confirm New Password
              </label>
              <input
                className="w-full p-2.5 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500"
                type={showPassword ? 'text' : 'password'}
                name="confirmPassword"
                id="confirmPassword"
                required
                minLength={6}
                placeholder="••••••••"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                disabled={isLoading}
              />
            </div>

            <button
              className="w-full mt-2 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold p-2.5 rounded-lg shadow-sm hover:shadow transition disabled:opacity-50 cursor-pointer"
              type="submit"
              disabled={isLoading}
            >
              {isLoading ? 'Resetting Password...' : 'Reset Password'}
            </button>
          </form>
        )}

        <p className="mt-6 pt-5 border-t border-slate-100 text-center text-xs text-slate-600">
          Remember your password?{' '}
          <Link to="/login" className="text-emerald-600 font-semibold hover:underline">
            Back to Sign In
          </Link>
        </p>
      </div>
    </main>
  );
};

export default ResetPassword;
