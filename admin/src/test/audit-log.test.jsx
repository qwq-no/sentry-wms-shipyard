import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const entries = [
  {
    log_id: 1,
    created_at: '2026-12-16T10:00:00Z',
    action_type: 'SHIPYARD_TICKET_RECEIVED',
    entity_type: 'shipyard_cargo_ticket',
    entity_id: 0,
    entity_name: null,
    user_id: 1,
    username: 'admin',
    details: JSON.stringify({ ticket_no: 'SY-123', manifest_no: 'IN-1' }),
  },
  {
    log_id: 2,
    created_at: '2026-12-16T09:00:00Z',
    action_type: 'SHIPYARD_PROJECT_BINDING_CREATED',
    entity_type: 'shipyard_project_binding',
    entity_id: 0,
    entity_name: null,
    user_id: 1,
    username: 'admin',
    details: JSON.stringify({ after: { ship_no: 'H9909' }, status: 'ACTIVE' }),
  },
  {
    log_id: 3,
    created_at: '2026-12-16T08:00:00Z',
    action_type: 'SHIPYARD_FUTURE_THING',
    entity_type: 'shipyard_cargo_ticket',
    entity_id: 0,
    entity_name: null,
    user_id: 1,
    username: 'admin',
    details: JSON.stringify({ ticket_no: 'SY-UNKNOWN' }),
  },
  {
    log_id: 4,
    created_at: '2026-12-16T07:00:00Z',
    action_type: 'RECEIVE',
    entity_type: 'shipyard_count',
    entity_id: 0,
    entity_name: null,
    user_id: 1,
    username: 'admin',
    details: null,
  },
];

vi.mock('../api.js', () => ({
  api: {
    get: vi.fn(() => Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({
        entries,
        page: 1,
        pages: 1,
        total: entries.length,
        per_page: 50,
      }),
    })),
  },
}));

import AuditLog from '../pages/AuditLog.jsx';

function renderPage() {
  return render(<MemoryRouter><AuditLog /></MemoryRouter>);
}

describe('AuditLog page', () => {
  it('defaults to the full audit feed without the legacy item-history entry', async () => {
    renderPage();
    expect(await screen.findByRole('heading', { name: '审计日志' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '商品历史' })).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/SKU/)).not.toBeInTheDocument();
    expect(screen.queryByText('商品历史')).not.toBeInTheDocument();
  });

  it('offers shipyard and legacy actions and localizes rows', async () => {
    renderPage();
    expect((await screen.findAllByText('票货收货')).length).toBeGreaterThan(0);

    const select = screen.getByRole('combobox');
    const shipyard = screen.getByRole('option', { name: '票货收货' });
    expect(shipyard).toHaveAttribute('value', 'SHIPYARD_TICKET_RECEIVED');
    expect(screen.getByRole('option', { name: '盘点' }))
      .toHaveAttribute('value', 'COUNT');
    expect(screen.getByRole('option', { name: '创建船号绑定' }))
      .toHaveAttribute('value', 'SHIPYARD_PROJECT_BINDING_CREATED');
    expect(screen.getByRole('option', { name: '创建船号绑定' }).closest('optgroup'))
      .toHaveAttribute('label', '船厂动作');
    expect(select).toHaveValue('');

    expect(screen.getAllByText('货票').length).toBe(2);
    expect(screen.getAllByText('SY-123').length).toBeGreaterThan(0);
    expect(screen.getByText('船号绑定')).toBeInTheDocument();
    expect(screen.getByText('H9909')).toBeInTheDocument();
    expect(screen.getAllByText('SY-UNKNOWN').length).toBeGreaterThan(0);
    expect(screen.getByText('SHIPYARD_FUTURE_THING')).toBeInTheDocument();
    expect(screen.getByText('盘点单')).toBeInTheDocument();
    expect(screen.queryByText('#0')).not.toBeInTheDocument();
    expect(screen.queryByText('id 0')).not.toBeInTheDocument();
  });

  it('opens the detail modal with the full JSON payload and stays read-only', async () => {
    renderPage();
    const ticket = (await screen.findAllByText('SY-123'))[0];
    fireEvent.click(ticket.closest('tr'));

    expect(await screen.findByRole('heading', { name: '审计日志条目' }))
      .toBeInTheDocument();
    expect(screen.getAllByText('ticket_no').length).toBeGreaterThan(0);
    expect(screen.getAllByText('manifest_no').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: /新建|编辑|删除|保存/ }))
      .not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '复制 JSON' })).toBeInTheDocument();
    });
  });
});
