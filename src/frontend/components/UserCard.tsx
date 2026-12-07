import { useState } from 'react';
import { API } from '../../shared/api-paths';
import { THEMES, applyTheme, activeTheme, type ThemeId } from '../theme';
import { apiSend } from '../api';

/**
 * Self-service card for non-admin users: change their UI theme and their
 * own password. Nothing else is self-changeable — roles/dirs stay admin-only.
 */
export function UserCard({ username }: { username: string | null }) {
  const [theme, setTheme] = useState<ThemeId>(activeTheme());
  const [themeMsg, setThemeMsg] = useState('');
  const [oldPw, setOldPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [confirm, setConfirm] = useState('');
  const [pwMsg, setPwMsg] = useState('');

  const changeTheme = async (id: ThemeId) => {
    setTheme(id);
    applyTheme(id); // immediate visual feedback
    try {
      await apiSend(API.auth.theme, 'PUT', { theme: id });
      setThemeMsg('');
    } catch (err: any) {
      setThemeMsg(err.message || 'Theme save failed');
    }
  };

  const changePassword = async () => {
    setPwMsg('');
    if (newPw !== confirm) { setPwMsg('Passwords do not match'); return; }
    try {
      await apiSend(API.auth.changePassword, 'POST', { oldPassword: oldPw, newPassword: newPw });
      setPwMsg('Password updated');
      setOldPw(''); setNewPw(''); setConfirm('');
    } catch (err: any) {
      setPwMsg(err.message || 'Password change failed');
    }
  };

  const pwField = (label: string, value: string, set: (v: string) => void) => (
    <div className="field">
      <div className="field-row">
        <label className="field-label">{label}</label>
      </div>
      <input type="password" className="input" value={value} onChange={(e) => set(e.target.value)} autoComplete="new-password" />
    </div>
  );

  return (
    <div className="card user-card">
      <div className="card-header">
        <span className="card-title">User</span>
        <span className="user-card-name">{username ?? '—'}</span>
      </div>
      <div className="form-stack">
        <div className="form-section">
          <div className="form-section-head"><h3 className="form-section-title">Appearance</h3></div>
          <div className="stack">
            <div className="field">
              <div className="field-row">
                <label className="field-label">Theme</label>
              </div>
              <div className="field-hint">Select theme, applies to all clients</div>
              <select className="select" value={theme} onChange={(e) => void changeTheme(e.target.value as ThemeId)}>
                {THEMES.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            </div>
            {themeMsg && <div className="user-card-msg">{themeMsg}</div>}
          </div>
        </div>
        <div className="form-section">
          <div className="form-section-head"><h3 className="form-section-title">Password</h3></div>
          <div className="stack">
            {pwField('Current password', oldPw, setOldPw)}
            {pwField('New password', newPw, setNewPw)}
            {pwField('Confirm new password', confirm, setConfirm)}
            <div className="form-actions">
              <button className="btn btn-primary" onClick={() => void changePassword()} disabled={!oldPw || !newPw || !confirm}>Save password</button>
            </div>
            {pwMsg && <div className="user-card-msg">{pwMsg}</div>}
          </div>
        </div>
      </div>
    </div>
  );
}
