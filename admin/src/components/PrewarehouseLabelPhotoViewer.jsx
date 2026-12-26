import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import Modal from './Modal.jsx';

const LABEL_PHOTO_PATH = '/shipyard/prewarehouse/drawing-counting/label-photos';

function formatFileSize(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function photoErrorKey(status) {
  if (status === 403) return 'forbidden';
  if (status === 404) return 'notFound';
  return 'loadError';
}

export default function PrewarehouseLabelPhotoViewer({ photos, contextKey }) {
  const { t } = useTranslation();
  const items = Array.isArray(photos) ? photos : [];
  const [viewer, setViewer] = useState(null);
  const requestRef = useRef(0);
  const abortRef = useRef(null);
  const objectUrlRef = useRef('');

  function releaseObjectUrl() {
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = '';
    }
  }

  function invalidate() {
    requestRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    releaseObjectUrl();
  }

  useEffect(() => {
    invalidate();
    return invalidate;
    // contextKey changes when the detail switches group/session/warehouse.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contextKey]);

  async function openPhoto(photo) {
    invalidate();
    const requestId = requestRef.current;
    const controller = typeof AbortController === 'undefined' ? null : new AbortController();
    abortRef.current = controller;
    setViewer({
      contextKey,
      photo,
      loading: true,
      errorKey: '',
      url: '',
    });
    try {
      const response = await api.get(
        `${LABEL_PHOTO_PATH}/${encodeURIComponent(photo.photo_id)}`,
        {
          signal: controller?.signal,
          cache: 'no-store',
          silentPermissionDenied: true,
        },
      );
      if (requestRef.current !== requestId) return;
      if (!response.ok) {
        setViewer({
          contextKey,
          photo,
          loading: false,
          errorKey: photoErrorKey(response.status),
          url: '',
        });
        return;
      }
      const blob = await response.blob();
      if (requestRef.current !== requestId) return;
      if (!blob || blob.size === 0) {
        setViewer({
          contextKey,
          photo,
          loading: false,
          errorKey: 'loadError',
          url: '',
        });
        return;
      }
      const url = URL.createObjectURL(blob);
      if (requestRef.current !== requestId) {
        URL.revokeObjectURL(url);
        return;
      }
      releaseObjectUrl();
      objectUrlRef.current = url;
      setViewer({
        contextKey,
        photo,
        loading: false,
        errorKey: '',
        url,
      });
    } catch {
      if (requestRef.current !== requestId) return;
      if (controller?.signal?.aborted) return;
      setViewer({
        contextKey,
        photo,
        loading: false,
        errorKey: 'loadError',
        url: '',
      });
    }
  }

  function closeViewer() {
    invalidate();
    setViewer(null);
  }

  const activeViewer = viewer?.contextKey === contextKey ? viewer : null;
  const activePhoto = activeViewer?.photo || null;

  return (
    <section
      className="prewarehouse-label-photos"
      data-testid="prewarehouse-label-photos"
    >
      <h4>
        {t('shipyardPrewarehouse.labelPhotos.title', {
          count: items.length,
        })}
      </h4>
      {items.length === 0 ? (
        <div className="prewarehouse-muted" data-testid="prewarehouse-label-photos-empty">
          {t('shipyardPrewarehouse.labelPhotos.empty')}
        </div>
      ) : (
        <ul className="prewarehouse-label-photo-list">
          {items.map((photo, index) => (
            <li
              key={photo?.photo_id || `photo-${index}`}
              className="prewarehouse-label-photo-item"
              data-testid="prewarehouse-label-photo-item"
            >
              <span className="prewarehouse-label-photo-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7">
                  <rect x="3" y="4" width="18" height="16" rx="2" />
                  <circle cx="8.5" cy="9" r="1.5" />
                  <path d="m4 17 5-4 4 3 3-2 4 3" />
                </svg>
              </span>
              <span className="prewarehouse-label-photo-file">
                <span className="prewarehouse-label-photo-name">{photo?.file_name || '—'}</span>
                <span className="prewarehouse-label-photo-meta">
                  {[textType(photo?.content_type), formatFileSize(photo?.file_size)]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </span>
              <button
                type="button"
                className="btn btn-sm"
                aria-label={t('shipyardPrewarehouse.labelPhotos.viewAria', {
                  fileName: photo?.file_name || '',
                })}
                onClick={() => openPhoto(photo)}
              >
                {t('shipyardPrewarehouse.labelPhotos.view')}
              </button>
            </li>
          ))}
        </ul>
      )}

      {activeViewer && activePhoto && (
        <Modal
          title={t('shipyardPrewarehouse.labelPhotos.modalTitle', {
            fileName: activePhoto.file_name || '',
          })}
          onClose={closeViewer}
          size="wide"
          footer={(
            <button type="button" className="btn" onClick={closeViewer}>
              {t('common.close')}
            </button>
          )}
        >
          <div
            className="prewarehouse-label-photo-viewer"
            data-testid="prewarehouse-label-photo-viewer"
          >
            {activeViewer.loading && (
              <div className="prewarehouse-empty" role="status">
                {t('shipyardPrewarehouse.labelPhotos.loading')}
              </div>
            )}
            {activeViewer.errorKey && (
              <div className="prewarehouse-empty prewarehouse-detail-error" role="alert">
                <span>
                  {t(`shipyardPrewarehouse.labelPhotos.errors.${activeViewer.errorKey}`)}
                </span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => openPhoto(activePhoto)}
                >
                  {t('common.retry')}
                </button>
              </div>
            )}
            {!activeViewer.loading && !activeViewer.errorKey && activeViewer.url && (
              <div className="prewarehouse-label-photo-original">
                <img
                  src={activeViewer.url}
                  alt={t('shipyardPrewarehouse.labelPhotos.imageAlt', {
                    fileName: activePhoto.file_name || '',
                  })}
                />
              </div>
            )}
          </div>
        </Modal>
      )}
    </section>
  );
}

function textType(value) {
  if (!value) return '';
  return String(value);
}
