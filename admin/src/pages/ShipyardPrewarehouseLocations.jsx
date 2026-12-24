import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import PageHeader from '../components/PageHeader.jsx';
import { useWarehouse } from '../warehouse.jsx';

function locationCount(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function LocationOverviewContent({ warehouseId }) {
  const { t } = useTranslation();
  const [locations, setLocations] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(async () => {
      if (cancelled) return;
      setLoading(true);
      setError('');
      try {
        const response = await api.get(
          `/shipyard/prewarehouse/storage-locations?warehouse_id=${warehouseId}`,
        );
        const data = await response.json().catch(() => null);
        if (cancelled) return;
        if (!response.ok || !data) {
          setLocations([]);
          setError(t('shipyardPrewarehouse.locations.loadError'));
          return;
        }
        setLocations(
          Array.isArray(data.storage_locations) ? data.storage_locations : [],
        );
      } catch {
        if (!cancelled) {
          setLocations([]);
          setError(t('shipyardPrewarehouse.locations.loadError'));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [reloadTick, t, warehouseId]);

  return (
    <div
      className="shipyard-page prewarehouse-page prewarehouse-locations-page"
      data-testid="prewarehouse-locations-page"
    >
      <PageHeader title={t('shipyardPrewarehouse.locations.title')}>
        <button
          type="button"
          className="btn"
          onClick={() => setReloadTick((value) => value + 1)}
          disabled={loading}
        >
          {loading ? t('common.loading') : t('shipyardPrewarehouse.refresh')}
        </button>
      </PageHeader>

      <section className="settings-section">
        <div className="shipyard-section-heading">
          <div>
            <h3>{t('shipyardPrewarehouse.locations.sectionTitle')}</h3>
            <p className="settings-note">{t('shipyardPrewarehouse.locations.note')}</p>
          </div>
        </div>

        {error && (
          <div className="shipyard-notice shipyard-notice-error" role="alert">
            <span>{error}</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setReloadTick((value) => value + 1)}
            >
              {t('common.retry')}
            </button>
          </div>
        )}

        {!error && loading && (
          <div className="prewarehouse-empty" role="status">
            {t('shipyardPrewarehouse.locations.loading')}
          </div>
        )}

        {!error && !loading && locations.length === 0 && (
          <div className="prewarehouse-empty prewarehouse-locations-empty" role="status">
            <p>{t('shipyardPrewarehouse.locations.empty')}</p>
            <Link className="btn btn-primary" to="/shipyard-prewarehouse">
              {t('shipyardPrewarehouse.locations.emptyAction')}
            </Link>
          </div>
        )}

        {!error && !loading && locations.length > 0 && (
          <div
            className="prewarehouse-location-grid"
            data-testid="prewarehouse-location-grid"
          >
            {locations.map((location, index) => {
              const pallets = locationCount(location.pallet_count);
              const items = locationCount(location.item_count);
              const occupied = pallets > 0;
              const params = new URLSearchParams({
                actual_storage_location: String(location.actual_storage_location ?? ''),
              });
              return (
                <Link
                  key={`${location.actual_storage_location ?? 'location'}-${index}`}
                  to={`/shipyard-prewarehouse?${params.toString()}`}
                  className={`prewarehouse-location-card${occupied ? ' is-occupied' : ' is-empty'}`}
                  data-testid="prewarehouse-location-card"
                  data-state={occupied ? 'occupied' : 'empty'}
                >
                  <span className="prewarehouse-location-card-head">
                    <span className="prewarehouse-location-card-name">
                      {location.actual_storage_location ?? '—'}
                    </span>
                    <span className="prewarehouse-location-card-state">
                      {occupied
                        ? t('shipyardPrewarehouse.locations.occupied')
                        : t('shipyardPrewarehouse.locations.emptyStatus')}
                    </span>
                  </span>
                  <span className="prewarehouse-location-card-counts">
                    {t('shipyardPrewarehouse.locations.counts', { pallets, items })}
                  </span>
                </Link>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

export default function ShipyardPrewarehouseLocations() {
  const { t } = useTranslation();
  const { warehouseId } = useWarehouse();

  if (!warehouseId) {
    return (
      <div
        className="shipyard-page prewarehouse-page prewarehouse-locations-page"
        data-testid="prewarehouse-locations-page"
      >
        <PageHeader title={t('shipyardPrewarehouse.locations.title')} />
        <div className="shipyard-notice shipyard-notice-warning" role="status">
          <span>{t('shipyardPrewarehouse.warehouseRequired')}</span>
        </div>
      </div>
    );
  }

  return <LocationOverviewContent key={warehouseId} warehouseId={warehouseId} />;
}
