import { useEffect, useState } from 'react';
import { useNavigate, Navigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../auth.jsx';

export default function Login() {
  const { t } = useTranslation();
  const { user, login } = useAuth();
  const navigate = useNavigate();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  // v1.4.2 #98: ChangePassword writes a flash message to sessionStorage
  // before resetting auth state, because React Router's location.state
  // does not survive the AuthProvider state flip that logout() triggers
  // between navigations. Read + clear on mount so the banner shows once
  // and a later login does not re-surface it.
  const [flashMessage] = useState(() => {
    try {
      return sessionStorage.getItem('login_flash_message') || '';
    } catch {
      return '';
    }
  });
  useEffect(() => {
    if (!flashMessage) return;
    try {
      sessionStorage.removeItem('login_flash_message');
    } catch { /* noop */ }
  }, [flashMessage]);

  if (user) return <Navigate to="/" replace />;

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      await login(username, password);
      navigate('/');
    } catch (err) {
      setError(err.message === 'Not authorized' ? t('errors.not_authorized_contact_admin') : t('errors.bad_credentials'));
      setPassword('');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="login-page">
      <div className="login-shell">
        <aside className="login-brand">
          <div className="login-brand-mark">
            <svg width="56" height="56" viewBox="0 0 32 32" aria-hidden="true">
              <rect x="1" y="1" width="30" height="30" rx="5" fill="#8e2715"/>
              <rect x="7" y="6" width="7.5" height="20" rx="1.5" fill="none" stroke="#FCF4E3" strokeWidth="1.6"/>
              <rect x="17.5" y="6" width="7.5" height="20" rx="1.5" fill="none" stroke="#FCF4E3" strokeWidth="1.6"/>
              <line x1="8.5" y1="12" x2="13" y2="12" stroke="#FCF4E3" strokeWidth="1" opacity="0.4"/>
              <line x1="8.5" y1="16" x2="13" y2="16" stroke="#FCF4E3" strokeWidth="1" opacity="0.4"/>
              <line x1="8.5" y1="20" x2="13" y2="20" stroke="#FCF4E3" strokeWidth="1" opacity="0.4"/>
              <line x1="19" y1="12" x2="23.5" y2="12" stroke="#FCF4E3" strokeWidth="1" opacity="0.4"/>
              <line x1="19" y1="16" x2="23.5" y2="16" stroke="#FCF4E3" strokeWidth="1" opacity="0.4"/>
              <line x1="19" y1="20" x2="23.5" y2="20" stroke="#FCF4E3" strokeWidth="1" opacity="0.4"/>
            </svg>
            <span className="login-brand-name">{t('login.brandName')}</span>
          </div>
        </aside>
        <main className="login-panel">
          <div className="login-card">
            <h1 className="login-heading">{t('login.heading')}</h1>
            <p className="login-subheading">{t('login.subheading')}</p>
            <form onSubmit={handleSubmit}>
              <div className="form-group">
                <label>{t('login.username')}</label>
                <input
                  className="form-input"
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  autoFocus
                />
              </div>
              <div className="form-group login-password-group">
                <label>{t('login.password')}</label>
                <input
                  className="form-input"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>
              <div className="login-feedback">
                {flashMessage && (
                  <div role="status" className="login-success">
                    {flashMessage}
                  </div>
                )}
                {error && <div className="login-error">{error}</div>}
              </div>
              <button className="btn btn-primary" type="submit" disabled={loading}>
                {loading ? t('login.signingIn') : t('login.signIn')}
              </button>
            </form>
          </div>
        </main>
      </div>
    </div>
  );
}
