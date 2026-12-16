import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AuthProvider } from '../auth.jsx';
import Login from '../pages/Login.jsx';
import i18n from '../i18n/index.js';

function mockFetch({ loginOk = false } = {}) {
  return vi.fn().mockImplementation((input, options = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.includes('/api/auth/me')) {
      return Promise.resolve({
        status: 401,
        ok: false,
        json: async () => ({ error: 'Unauthorized' }),
      });
    }
    if (url.includes('/api/auth/login') && options.method === 'POST') {
      return Promise.resolve({
        status: loginOk ? 200 : 401,
        ok: loginOk,
        json: async () => (loginOk ? { user: {} } : { error: 'Invalid username or password' }),
      });
    }
    return Promise.resolve({ status: 200, ok: true, json: async () => ({}) });
  });
}

function renderLogin() {
  return render(
    <MemoryRouter initialEntries={['/login']}>
      <AuthProvider>
        <Login />
      </AuthProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe('login page redesign', () => {
  it('renders the brand column and keeps the form inside login-card', async () => {
    vi.stubGlobal('fetch', mockFetch());
    const { container } = renderLogin();
    await screen.findByRole('button', { name: '登录' });

    expect(container.querySelector('.login-page > .login-shell')).not.toBeNull();
    const brand = container.querySelector('.login-shell > .login-brand');
    expect(brand).not.toBeNull();
    expect(brand.querySelector('svg')).toHaveAttribute('width', '56');
    expect(brand.querySelector('.login-brand-name')).toHaveTextContent('Sentry WMS');
    expect(brand.querySelector('.login-brand-tagline')).toBeNull();

    const card = container.querySelector('.login-shell > .login-panel .login-card');
    expect(card).not.toBeNull();
    expect(card.querySelector('.login-heading')).toHaveTextContent('欢迎回来');
    expect(card.querySelector('.login-subheading')).toHaveTextContent(
      '请使用分配的账号登录管理端',
    );
    expect(card.querySelectorAll('input')).toHaveLength(2);
    expect(card.querySelector('button[type="submit"]')).toHaveTextContent('登录');
    const form = card.querySelector('form');
    const formChildren = [...form.children];
    const passwordGroup = card.querySelector('input[type="password"]').closest('.form-group');
    const feedback = card.querySelector('.login-feedback');
    const submit = card.querySelector('button[type="submit"]');
    expect(formChildren.indexOf(passwordGroup)).toBeLessThan(formChildren.indexOf(feedback));
    expect(formChildren.indexOf(feedback)).toBeLessThan(formChildren.indexOf(submit));
  });

  it('keeps the flash message as a role=status login-success without inline styles', async () => {
    sessionStorage.setItem('login_flash_message', '密码已修改');
    vi.stubGlobal('fetch', mockFetch());
    renderLogin();

    const status = await screen.findByRole('status');
    expect(status).toHaveClass('login-success');
    expect(status).toHaveTextContent('密码已修改');
    expect(status.getAttribute('style')).toBeNull();
    await waitFor(() => {
      expect(sessionStorage.getItem('login_flash_message')).toBeNull();
    });
  });

  it('shows a failed login inside the fixed feedback slot and clears the password', async () => {
    vi.stubGlobal('fetch', mockFetch({ loginOk: false }));
    const { container } = renderLogin();
    await screen.findByRole('button', { name: '登录' });

    fireEvent.change(container.querySelector('input[type="text"]'), {
      target: { value: 'demo_shipyard_manager' },
    });
    fireEvent.change(container.querySelector('input[type="password"]'), {
      target: { value: 'wrong-password' },
    });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));

    const error = await screen.findByText('用户名或密码错误');
    expect(error).toHaveClass('login-error');
    expect(error.closest('.login-feedback')).not.toBeNull();
    expect(container.querySelector('input[type="password"]').value).toBe('');
    expect(screen.getByRole('button', { name: '登录' })).toBeEnabled();
  });

  it('adds the heading and subheading copy in both locales', () => {
    expect(i18n.t('login.heading', { lng: 'zh-CN' })).toBe('欢迎回来');
    expect(i18n.t('login.subheading', { lng: 'zh-CN' })).toBe('请使用分配的账号登录管理端');
    expect(i18n.t('login.heading', { lng: 'en' })).toBe('Welcome back');
    expect(i18n.t('login.subheading', { lng: 'en' })).toBe(
      'Sign in with your assigned admin account',
    );
  });
});
