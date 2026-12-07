import React, { useState } from 'react';
import { url } from '../base-path';

interface LoginScreenProps {
  open: boolean;
  error: string;
  onLogin: (user: string, password: string) => Promise<boolean>;
}

export const LoginScreen: React.FC<LoginScreenProps> = ({ open, error, onLogin }) => {
  const [user, setUser] = useState('admin');
  const [password, setPassword] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const success = await onLogin(user, password);
    if (success) {
      setPassword('');
    }
  };

  return (
    <div className={`login${open ? ' open' : ''}`}>
      <main className="login-main">
        <header className="login-header">
          <h1 className="login-title">
            <img className="logo-icon" src={url('/logo.svg')} alt="" /> autere
          </h1>
          <p className="login-desc">Sign in to continue.</p>
        </header>
        <form id="login-form" className="card login-box" onSubmit={handleSubmit}>
          <div className="field">
            <label className="field-label" htmlFor="login-user">Username</label>
            <input
              id="login-user"
              className="input"
              type="text"
              placeholder="Username"
              autoComplete="username"
              value={user}
              onChange={(e) => setUser(e.target.value)}
              autoFocus
            />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="login-pass">Password</label>
            <input
              id="login-pass"
              className="input"
              type="password"
              placeholder="Password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          {error && <div className="alert danger" role="alert">{error}</div>}
          <div className="login-actions">
            <button type="submit" className="btn btn-primary btn-block">Login</button>
          </div>
        </form>
      </main>
    </div>
  );

};
