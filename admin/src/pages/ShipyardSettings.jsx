import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import PageHeader from '../components/PageHeader.jsx';
import Modal from '../components/Modal.jsx';
import { useWarehouse } from '../warehouse.jsx';

const EMPTY_BINDING = {
  ship_no: '',
  engineering_no: '',
  production_drawing_no: '',
  manufacturer_name: '',
  effective_from: '',
};

const EMPTY_MAPPING = {
  bin_id: '',
  ship_no: '',
  is_primary: true,
  effective_from: '',
};

async function requireJson(response, fallback) {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.message || data.error || fallback);
  }
  return data;
}

function toIsoOrNull(value) {
  return value ? new Date(value).toISOString() : null;
}

function isoToLocalInput(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

async function loadSettingsData(warehouseId, t) {
  const [bindingResponse, mappingResponse, locationResponse] = await Promise.all([
    api.get('/shipyard/bindings?active_only=false'),
    api.get(`/shipyard/zone-mappings?warehouse_id=${warehouseId}&active_only=false`),
    api.get(`/shipyard/zone-mapping-options?warehouse_id=${warehouseId}`),
  ]);
  const [bindingData, mappingData, locationData] = await Promise.all([
    requireJson(bindingResponse, t('shipyardSettings.errors.loadBindings')),
    requireJson(mappingResponse, t('shipyardSettings.errors.loadMappings')),
    requireJson(locationResponse, t('shipyardSettings.errors.loadLocations')),
  ]);
  return {
    bindings: bindingData.bindings || [],
    mappings: mappingData.mappings || [],
    locations: locationData.locations || [],
  };
}

export default function ShipyardSettings() {
  const { t } = useTranslation();
  const { warehouseId } = useWarehouse();
  const [bindings, setBindings] = useState([]);
  const [mappings, setMappings] = useState([]);
  const [locations, setLocations] = useState([]);
  const [bindingForm, setBindingForm] = useState(EMPTY_BINDING);
  const [mappingForm, setMappingForm] = useState(EMPTY_MAPPING);
  const [editingBinding, setEditingBinding] = useState(null);
  const [editingMapping, setEditingMapping] = useState(null);
  const [bindingModalOpen, setBindingModalOpen] = useState(false);
  const [mappingModalOpen, setMappingModalOpen] = useState(false);
  const [bindingError, setBindingError] = useState('');
  const [mappingError, setMappingError] = useState('');
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState(null);

  const locationsByZone = useMemo(() => {
    const grouped = new Map();
    for (const location of locations) {
      const key = `${location.zone_code} · ${location.zone_name}`;
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(location);
    }
    return Array.from(grouped.entries());
  }, [locations]);

  const load = useCallback(async () => {
    if (!warehouseId) return;
    setBusy('load');
    try {
      const data = await loadSettingsData(warehouseId, t);
      setBindings(data.bindings);
      setMappings(data.mappings);
      setLocations(data.locations);
    } catch (error) {
      setNotice({ type: 'error', message: error.message });
    } finally {
      setBusy('');
    }
  }, [warehouseId, t]);

  useEffect(() => {
    if (!warehouseId) return undefined;
    let cancelled = false;
    loadSettingsData(warehouseId, t)
      .then((data) => {
        if (cancelled) return;
        setBindings(data.bindings);
        setMappings(data.mappings);
        setLocations(data.locations);
      })
      .catch((error) => {
        if (!cancelled) setNotice({ type: 'error', message: error.message });
      });
    return () => {
      cancelled = true;
    };
  }, [warehouseId, t]);

  function openCreateBinding() {
    setEditingBinding(null);
    setBindingForm(EMPTY_BINDING);
    setBindingError('');
    setBindingModalOpen(true);
  }

  function openEditBinding(binding) {
    setEditingBinding(binding);
    setBindingForm({
      ship_no: binding.ship_no,
      engineering_no: binding.engineering_no,
      production_drawing_no: binding.production_drawing_no,
      manufacturer_name: binding.manufacturer_name,
      effective_from: isoToLocalInput(binding.effective_from),
    });
    setBindingError('');
    setBindingModalOpen(true);
  }

  function closeBindingModal() {
    if (busy === 'binding') return;
    setBindingModalOpen(false);
    setEditingBinding(null);
    setBindingForm(EMPTY_BINDING);
    setBindingError('');
  }

  async function saveBinding(event) {
    event?.preventDefault?.();
    if (busy === 'binding') return;
    setBusy('binding');
    setNotice(null);
    setBindingError('');
    const body = {
      ship_no: bindingForm.ship_no,
      engineering_no: bindingForm.engineering_no,
      production_drawing_no: bindingForm.production_drawing_no,
      manufacturer_name: bindingForm.manufacturer_name,
    };
    if (bindingForm.effective_from) {
      body.effective_from = toIsoOrNull(bindingForm.effective_from);
    }
    try {
      const response = editingBinding
        ? await api.put(`/shipyard/bindings/${editingBinding.binding_id}`, body)
        : await api.post('/shipyard/bindings', body);
      await requireJson(response, t('shipyardSettings.errors.saveBinding'));
      setNotice({
        type: 'success',
        message: editingBinding
          ? t('shipyardSettings.messages.bindingUpdated')
          : t('shipyardSettings.messages.bindingCreated'),
      });
      setBindingModalOpen(false);
      setEditingBinding(null);
      setBindingForm(EMPTY_BINDING);
      await load();
    } catch (error) {
      setBindingError(error.message);
    } finally {
      setBusy('');
    }
  }

  async function setBindingStatus(binding, status) {
    setBusy(`binding-${binding.binding_id}`);
    try {
      const response = await api.put(`/shipyard/bindings/${binding.binding_id}`, {
        status,
        ...(status === 'ACTIVE' ? { effective_to: null } : {}),
      });
      await requireJson(response, t('shipyardSettings.errors.bindingStatus'));
      setNotice({
        type: 'success',
        message: status === 'ACTIVE'
          ? t('shipyardSettings.messages.bindingEnabled')
          : t('shipyardSettings.messages.bindingDisabled'),
      });
      await load();
    } catch (error) {
      setNotice({ type: 'error', message: error.message });
    } finally {
      setBusy('');
    }
  }

  function openCreateMapping() {
    setEditingMapping(null);
    setMappingForm(EMPTY_MAPPING);
    setMappingError('');
    setMappingModalOpen(true);
  }

  function openEditMapping(mapping) {
    setEditingMapping(mapping);
    setMappingForm({
      bin_id: String(mapping.bin_id),
      ship_no: mapping.ship_no,
      is_primary: mapping.is_primary,
      effective_from: isoToLocalInput(mapping.effective_from),
    });
    setMappingError('');
    setMappingModalOpen(true);
  }

  function closeMappingModal() {
    if (busy === 'mapping') return;
    setMappingModalOpen(false);
    setEditingMapping(null);
    setMappingForm(EMPTY_MAPPING);
    setMappingError('');
  }

  async function saveMapping(event) {
    event?.preventDefault?.();
    if (busy === 'mapping' || !warehouseId) return;
    setBusy('mapping');
    setNotice(null);
    setMappingError('');
    const body = {
      bin_id: Number(mappingForm.bin_id),
      ship_no: mappingForm.ship_no,
      is_primary: mappingForm.is_primary,
    };
    if (mappingForm.effective_from) {
      body.effective_from = toIsoOrNull(mappingForm.effective_from);
    }
    try {
      const response = editingMapping
        ? await api.put(`/shipyard/zone-mappings/${editingMapping.mapping_id}`, body)
        : await api.post('/shipyard/zone-mappings', {
            ...body,
            warehouse_id: warehouseId,
          });
      await requireJson(response, t('shipyardSettings.errors.saveMapping'));
      setNotice({
        type: 'success',
        message: editingMapping
          ? t('shipyardSettings.messages.mappingUpdated')
          : t('shipyardSettings.messages.mappingCreated'),
      });
      setMappingModalOpen(false);
      setEditingMapping(null);
      setMappingForm(EMPTY_MAPPING);
      await load();
    } catch (error) {
      setMappingError(error.message);
    } finally {
      setBusy('');
    }
  }

  async function setMappingStatus(mapping, status) {
    setBusy(`mapping-${mapping.mapping_id}`);
    try {
      const response = await api.put(`/shipyard/zone-mappings/${mapping.mapping_id}`, {
        status,
        ...(status === 'ACTIVE' ? { effective_to: null } : {}),
      });
      await requireJson(response, t('shipyardSettings.errors.mappingStatus'));
      setNotice({
        type: 'success',
        message: status === 'ACTIVE'
          ? t('shipyardSettings.messages.mappingEnabled')
          : t('shipyardSettings.messages.mappingDisabled'),
      });
      await load();
    } catch (error) {
      setNotice({ type: 'error', message: error.message });
    } finally {
      setBusy('');
    }
  }

  if (!warehouseId) {
    return (
      <div>
        <PageHeader title={t('shipyardSettings.page.title')} hideTitle />
        <div className="settings-section">{t('shipyardSettings.page.warehouseRequired')}</div>
      </div>
    );
  }

  return (
    <div className="shipyard-page">
      <PageHeader title={t('shipyardSettings.page.title')} hideTitle>
        <button className="btn" onClick={load} disabled={busy === 'load'}>
          {busy === 'load'
            ? t('shipyardSettings.page.loading')
            : t('shipyardSettings.page.refresh')}
        </button>
      </PageHeader>

      {notice && (
        <div className={`shipyard-notice shipyard-notice-${notice.type}`} role="status">
          <span>{notice.message}</span>
          <button className="btn btn-sm" onClick={() => setNotice(null)}>
            {t('common.close')}
          </button>
        </div>
      )}

      <section className="settings-section">
        <div className="shipyard-section-heading">
          <div>
            <h3>{t('shipyardSettings.bindings.title')}</h3>
            <p className="settings-note">
              {t('shipyardSettings.bindings.note')}
            </p>
          </div>
          <button type="button" className="btn btn-primary" onClick={openCreateBinding}>
            {t('shipyardSettings.actions.createBinding')}
          </button>
        </div>

        <div className="table-wrap shipyard-table-wrap">
          <table>
            <thead>
              <tr>
                <th>{t('shipyardSettings.bindings.columns.shipNo')}</th>
                <th>{t('shipyardSettings.bindings.columns.engineeringNo')}</th>
                <th>{t('shipyardSettings.bindings.columns.drawing')}</th>
                <th>{t('shipyardSettings.bindings.columns.manufacturer')}</th>
                <th>{t('shipyardSettings.bindings.columns.effectiveFrom')}</th>
                <th>{t('shipyardSettings.bindings.columns.status')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {bindings.map((binding) => (
                <tr key={binding.binding_id}>
                  <td>{binding.ship_no}</td>
                  <td>{binding.engineering_no || '—'}</td>
                  <td>{binding.production_drawing_no || '—'}</td>
                  <td>{binding.manufacturer_name || '—'}</td>
                  <td>{binding.effective_from?.slice(0, 16).replace('T', ' ')}</td>
                  <td>
                    <span className={`shipyard-status shipyard-status-${binding.status.toLowerCase()}`}>
                      {binding.status === 'ACTIVE'
                        ? t('shipyardSettings.status.active')
                        : t('shipyardSettings.status.inactive')}
                    </span>
                  </td>
                  <td className="shipyard-actions">
                    <button className="btn btn-sm" onClick={() => openEditBinding(binding)}>
                      {t('common.edit')}
                    </button>
                    <button
                      className="btn btn-sm"
                      onClick={() => setBindingStatus(
                        binding,
                        binding.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE',
                      )}
                      disabled={busy === `binding-${binding.binding_id}`}
                    >
                      {binding.status === 'ACTIVE'
                        ? t('shipyardSettings.actions.deactivate')
                        : t('shipyardSettings.actions.activate')}
                    </button>
                  </td>
                </tr>
              ))}
              {!bindings.length && (
                <tr>
                  <td colSpan="7" className="empty-state">
                    {t('shipyardSettings.bindings.empty')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="settings-section">
        <div className="shipyard-section-heading">
          <div>
            <h3>{t('shipyardSettings.mappings.title')}</h3>
            <p className="settings-note">
              {t('shipyardSettings.mappings.note')}
            </p>
          </div>
          <button type="button" className="btn btn-primary" onClick={openCreateMapping}>
            {t('shipyardSettings.actions.createMapping')}
          </button>
        </div>

        <div className="table-wrap shipyard-table-wrap">
          <table>
            <thead>
              <tr>
                <th>{t('shipyardSettings.mappings.columns.shipNo')}</th>
                <th>{t('shipyardSettings.mappings.columns.zoneBin')}</th>
                <th>{t('shipyardSettings.mappings.columns.primary')}</th>
                <th>{t('shipyardSettings.mappings.columns.effectiveFrom')}</th>
                <th>{t('shipyardSettings.mappings.columns.status')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {mappings.map((mapping) => (
                <tr key={mapping.mapping_id}>
                  <td>{mapping.ship_no}</td>
                  <td>{mapping.location_path}</td>
                  <td>
                    {mapping.is_primary
                      ? t('shipyardSettings.mappings.yes')
                      : t('shipyardSettings.mappings.no')}
                  </td>
                  <td>{mapping.effective_from?.slice(0, 16).replace('T', ' ')}</td>
                  <td>
                    <span className={`shipyard-status shipyard-status-${mapping.status.toLowerCase()}`}>
                      {mapping.status === 'ACTIVE'
                        ? t('shipyardSettings.status.active')
                        : t('shipyardSettings.status.inactive')}
                    </span>
                  </td>
                  <td className="shipyard-actions">
                    <button
                      className="btn btn-sm"
                      onClick={() => openEditMapping(mapping)}
                    >
                      {t('common.edit')}
                    </button>
                    <button
                      className="btn btn-sm"
                      onClick={() => setMappingStatus(
                        mapping,
                        mapping.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE',
                      )}
                      disabled={busy === `mapping-${mapping.mapping_id}`}
                    >
                      {mapping.status === 'ACTIVE'
                        ? t('shipyardSettings.actions.deactivate')
                        : t('shipyardSettings.actions.activate')}
                    </button>
                  </td>
                </tr>
              ))}
              {!mappings.length && (
                <tr>
                  <td colSpan="6" className="empty-state">
                    {t('shipyardSettings.mappings.empty')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {bindingModalOpen && (
        <Modal
          title={editingBinding
            ? t('shipyardSettings.actions.editBinding')
            : t('shipyardSettings.actions.createBinding')}
          onClose={closeBindingModal}
          disableClose={busy === 'binding'}
          footer={(
            <>
              <button
                type="button"
                className="btn"
                onClick={closeBindingModal}
                disabled={busy === 'binding'}
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                form="shipyard-binding-form"
                className="btn btn-primary"
                disabled={busy === 'binding'}
              >
                {editingBinding
                  ? t('shipyardSettings.actions.saveChanges')
                  : t('shipyardSettings.actions.createBinding')}
              </button>
            </>
          )}
        >
          {bindingError && (
            <div className="form-error" role="alert" style={{ marginBottom: 12 }}>
              {bindingError}
            </div>
          )}
          <form
            id="shipyard-binding-form"
            className="shipyard-settings-modal-form"
            onSubmit={saveBinding}
          >
            <label>
              <span>{t('shipyardSettings.fields.shipNo')}</span>
              <input
                className="input"
                required
                value={bindingForm.ship_no}
                onChange={(event) => setBindingForm({
                  ...bindingForm,
                  ship_no: event.target.value,
                })}
              />
            </label>
            <label>
              <span>{t('shipyardSettings.fields.engineeringNo')}</span>
              <input
                className="input"
                value={bindingForm.engineering_no}
                onChange={(event) => setBindingForm({
                  ...bindingForm,
                  engineering_no: event.target.value,
                })}
              />
            </label>
            <label>
              <span>{t('shipyardSettings.fields.productionDrawingNo')}</span>
              <input
                className="input"
                value={bindingForm.production_drawing_no}
                onChange={(event) => setBindingForm({
                  ...bindingForm,
                  production_drawing_no: event.target.value,
                })}
              />
            </label>
            <label>
              <span>{t('shipyardSettings.fields.manufacturer')}</span>
              <input
                className="input"
                value={bindingForm.manufacturer_name}
                onChange={(event) => setBindingForm({
                  ...bindingForm,
                  manufacturer_name: event.target.value,
                })}
              />
            </label>
            <label>
              <span>{t('shipyardSettings.fields.effectiveFrom')}</span>
              <input
                className="input"
                type="datetime-local"
                value={bindingForm.effective_from}
                onChange={(event) => setBindingForm({
                  ...bindingForm,
                  effective_from: event.target.value,
                })}
              />
            </label>
          </form>
        </Modal>
      )}

      {mappingModalOpen && (
        <Modal
          title={editingMapping
            ? t('shipyardSettings.actions.editMapping')
            : t('shipyardSettings.actions.createMapping')}
          onClose={closeMappingModal}
          disableClose={busy === 'mapping'}
          footer={(
            <>
              <button
                type="button"
                className="btn"
                onClick={closeMappingModal}
                disabled={busy === 'mapping'}
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                form="shipyard-mapping-form"
                className="btn btn-primary"
                disabled={busy === 'mapping'}
              >
                {editingMapping
                  ? t('shipyardSettings.actions.saveChanges')
                  : t('shipyardSettings.actions.createMapping')}
              </button>
            </>
          )}
        >
          {mappingError && (
            <div className="form-error" role="alert" style={{ marginBottom: 12 }}>
              {mappingError}
            </div>
          )}
          <form
            id="shipyard-mapping-form"
            className="shipyard-settings-modal-form"
            onSubmit={saveMapping}
          >
            <label>
              <span>{t('shipyardSettings.fields.bin')}</span>
              <select
                className="input"
                required
                value={mappingForm.bin_id}
                onChange={(event) => setMappingForm({
                  ...mappingForm,
                  bin_id: event.target.value,
                })}
              >
                <option value="">{t('shipyardSettings.fields.binPlaceholder')}</option>
                {locationsByZone.map(([zoneLabel, zoneLocations]) => (
                  <optgroup key={zoneLabel} label={zoneLabel}>
                    {zoneLocations.map((location) => (
                      <option key={location.bin_id} value={location.bin_id}>
                        {location.location_path}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>
            <label>
              <span>{t('shipyardSettings.fields.shipNo')}</span>
              <input
                className="input"
                required
                list="shipyard-setting-ships"
                value={mappingForm.ship_no}
                onChange={(event) => setMappingForm({
                  ...mappingForm,
                  ship_no: event.target.value,
                })}
              />
              <datalist id="shipyard-setting-ships">
                {[...new Set(bindings.map((binding) => binding.ship_no))].map((shipNo) => (
                  <option key={shipNo} value={shipNo} />
                ))}
              </datalist>
            </label>
            <label className="shipyard-checkbox">
              <input
                type="checkbox"
                checked={mappingForm.is_primary}
                onChange={(event) => setMappingForm({
                  ...mappingForm,
                  is_primary: event.target.checked,
                })}
              />
              <span>{t('shipyardSettings.fields.isPrimary')}</span>
            </label>
            <label>
              <span>{t('shipyardSettings.fields.effectiveFrom')}</span>
              <input
                className="input"
                type="datetime-local"
                value={mappingForm.effective_from}
                onChange={(event) => setMappingForm({
                  ...mappingForm,
                  effective_from: event.target.value,
                })}
              />
            </label>
          </form>
        </Modal>
      )}
    </div>
  );
}
