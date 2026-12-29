import { createContext, useContext, useState, useEffect } from 'react';
import { api } from './api.js';
import { useAuth } from './auth.jsx';
import { isPreferredShipyardWarehouse, pickDefaultWarehouse } from './utils/warehouseSelection.js';

const WarehouseContext = createContext(null);

export function WarehouseProvider({ children }) {
  const { user } = useAuth();
  const [warehouses, setWarehouses] = useState([]);
  const [warehouseId, setWarehouseIdState] = useState(() => {
    const saved = sessionStorage.getItem('sentry_warehouse_id');
    return saved ? Number(saved) : null;
  });

  useEffect(() => {
    if (!user) return undefined;
    let cancelled = false;

    async function loadWarehouses() {
      let list = [];
      try {
        // P6.1: topbar warehouse picker needs this list but a USER without
        // the "warehouses" page grant should not see the global modal.
        const res = await api.get('/admin/warehouses', { silentPermissionDenied: true });
        if (res?.ok) {
          const data = await res.json();
          list = data.warehouses || [];
        }
      } catch {
        // Fall through to the login-only endpoint below.
      }

      // Roles other than ADMIN (e.g. SHIPYARD_MANAGER) do not get the
      // "warehouses" page key, so /admin/warehouses is 403. Fall back to
      // /warehouses/list (login only) and map its fields to the shape the
      // rest of the admin expects.
      if (list.length === 0) {
        try {
          const res = await api.get('/warehouses/list');
          if (res?.ok) {
            const data = await res.json();
            list = (data.warehouses || []).map((w) => ({
              warehouse_id: w.id,
              warehouse_name: w.name,
              warehouse_code: w.code,
            }));
            if (user.warehouse_id != null) {
              // Non-admin roles only get their own warehouse from the legacy
              // fallback. The shipyard warehouse must stay reachable for the
              // demo roles whose multi-warehouse grant ({1,3}) is not part of
              // /auth/me; old WMS pages keep their original scoped list.
              list = list.filter(
                (w) => w.warehouse_id === user.warehouse_id || isPreferredShipyardWarehouse(w),
              );
            }
          }
        } catch {
          // Leave the list empty; nothing else to select from.
        }
      }

      if (cancelled) return;
      setWarehouses(list);
      // Auto-select the real shipyard warehouse (DEMO-QD / 启东前置仓) when no
      // valid saved selection exists; otherwise fall back to the first one.
      if (list.length > 0) {
        const saved = sessionStorage.getItem('sentry_warehouse_id');
        const savedId = saved ? Number(saved) : null;
        const exists = list.some((w) => (w.warehouse_id || w.id) === savedId);
        if (!exists) {
          const nextId = pickDefaultWarehouse(list, null);
          setWarehouseIdState(nextId);
          sessionStorage.setItem('sentry_warehouse_id', String(nextId));
        }
      }
    }

    loadWarehouses();
    return () => { cancelled = true; };
  }, [user]);

  function setWarehouseId(id) {
    setWarehouseIdState(id);
    sessionStorage.setItem('sentry_warehouse_id', String(id));
  }

  const warehouse = warehouses.find((w) => (w.warehouse_id || w.id) === warehouseId) || null;

  return (
    <WarehouseContext.Provider value={{ warehouses, warehouseId, warehouse, setWarehouseId }}>
      {children}
    </WarehouseContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useWarehouse() {
  return useContext(WarehouseContext);
}
