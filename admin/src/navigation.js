// B86: legacy WMS pages stay in the repo but are no longer routed. Every
// hidden URL falls back to `/`, where DefaultLanding picks the first page the
// signed-in user can use. F92 adds the old /dashboard URL to this list.
export const HIDDEN_PATHS = [
  '/dashboard',
  '/inventory',
  '/cycle-counts',
  '/count-approvals',
  '/purchase-orders',
  '/receiving',
  '/putaway',
  '/inbound',
  '/sales-orders',
  '/pos-activity',
  '/fraud',
  '/backorders',
  '/picking-tickets',
  '/picking-tickets/print-all',
  '/picking-tickets/:soId/print',
  '/picking-batches',
  '/returns',
  '/returns/*',
  '/rma',
  '/items',
  '/vendors',
  '/adjustments',
  '/inter-warehouse-transfers',
  '/transfer-orders',
  '/api-tokens',
  '/consumer-groups',
  '/webhooks',
  '/channels',
  '/notifications',
  '/imports',
  '/integrations',
  '/settings',
  '/preferred-bins',
  '/shipyard-acceptance',
  '/shipyard-workbench',
];

// B86: the shipyard admin only exposes the pages the shipyard workflow uses.
// Keep this list as the single source for both the sidebar and the `/`
// default landing; hidden WMS pages keep their component/API code but are no
// longer reachable from the admin navigation or direct URLs.
export const NAV = [
  {
    labelKey: 'nav.group.floor',
    items: [
      { to: '/shipyard-inventory', labelKey: 'nav.shipyard-inventory', pageKey: 'inventory' },
      // Reports are read-only and reuse the inventory page key; the backend
      // endpoints are restricted to SHIPYARD_MANAGER (ADMIN bypasses).
      {
        to: '/shipyard-reports',
        labelKey: 'nav.shipyard-reports',
        pageKey: 'inventory',
        roles: ['ADMIN', 'SHIPYARD_MANAGER'],
      },
    ],
  },
  {
    labelKey: 'nav.group.inbound',
    items: [
      {
        to: '/shipyard-inbound',
        labelKey: 'nav.shipyard-inbound',
        pageKey: 'inbound',
        roles: ['ADMIN', 'SHIPYARD_MANAGER'],
      },
      {
        to: '/shipyard-inbound-batches',
        labelKey: 'nav.shipyard-inbound-batches',
        pageKey: 'inbound',
        roles: ['ADMIN', 'SHIPYARD_MANAGER'],
      },
      {
        to: '/shipyard-inbound-exceptions',
        labelKey: 'nav.shipyard-inbound-exceptions',
        pageKey: 'inbound',
        roles: ['ADMIN', 'SHIPYARD_MANAGER', 'VIEWER'],
      },
      {
        to: '/shipyard-prewarehouse',
        labelKey: 'nav.shipyard-prewarehouse',
        pageKey: 'inbound',
        end: true,
      },
      {
        to: '/shipyard-prewarehouse/locations',
        labelKey: 'nav.shipyard-prewarehouse-locations',
        pageKey: 'inbound',
        end: true,
      },
      {
        to: '/shipyard-prewarehouse/pools',
        labelKey: 'nav.shipyard-prewarehouse-pools',
        pageKey: 'inbound',
        end: true,
      },
      {
        to: '/shipyard-prewarehouse/counting',
        labelKey: 'nav.shipyard-prewarehouse-counting',
        pageKey: 'inbound',
        end: true,
      },
    ],
  },
  {
    labelKey: 'nav.group.outbound',
    items: [
      { to: '/shipyard-outbound', labelKey: 'nav.shipyard-outbound', pageKey: 'shipyard-outbound' },
    ],
  },
  {
    labelKey: 'nav.group.warehouse',
    items: [
      { to: '/shipyard-settings', labelKey: 'nav.shipyard-settings', pageKey: 'shipyard-settings' },
      { to: '/data', labelKey: 'nav.data', pageKeys: ['warehouses', 'bins', 'zones'] },
    ],
  },
  {
    labelKey: 'nav.group.system',
    items: [
      { to: '/users', labelKey: 'nav.users', pageKey: 'users' },
      { to: '/audit-log', labelKey: 'nav.audit-log', pageKey: 'audit-log' },
    ],
  },
];

// `/` priority from the task book. `/data` lands on the first readable tab.
export const LANDING_ORDER = [
  '/shipyard-inventory',
  '/shipyard-outbound',
  '/shipyard-inbound',
  '/shipyard-reports',
  '/shipyard-settings',
  '/users',
  '/audit-log',
  '/data',
];

const DATA_TABS = [
  ['warehouses', '/data/warehouses'],
  ['bins', '/data/bins'],
  ['zones', '/data/zones'],
];

export function canSeeItem(item, user) {
  if (item.roles && !item.roles.includes(user?.role)) return false;
  if (user?.role === 'ADMIN') return true;
  const allowedPages = Array.isArray(user?.allowed_pages) ? user.allowed_pages : [];
  if (item.pageKey) return allowedPages.includes(item.pageKey);
  if (Array.isArray(item.pageKeys)) {
    return item.pageKeys.some((pageKey) => allowedPages.includes(pageKey));
  }
  return true;
}

const DATA_ROUTE_KEYS = {
  warehouses: 'warehouses',
  bins: 'bins',
  zones: 'zones',
};

// R03: direct URLs must obey the same navigation visibility as the sidebar.
// Unknown paths (including the old hidden WMS routes handled in App.jsx) are
// left to their existing redirects and route definitions.
export function canAccessPath(user, pathname) {
  const path = String(pathname || '/').replace(/\/+$/, '') || '/';
  if (path === '/' || path === '/login' || path === '/change-password') return true;

  const dataMatch = /^\/data\/([^/]+)$/.exec(path);
  if (dataMatch) {
    const pageKey = DATA_ROUTE_KEYS[dataMatch[1]];
    if (!pageKey) return true;
    if (user?.role === 'ADMIN') return true;
    const allowedPages = Array.isArray(user?.allowed_pages) ? user.allowed_pages : [];
    return allowedPages.includes(pageKey);
  }

  const item = NAV
    .flatMap((group) => group.items)
    .find((candidate) => candidate.to === path);
  if (!item) return true;
  return canSeeItem(item, user);
}

export function visibleNavGroups(user) {
  return NAV.map((group) => ({
    ...group,
    items: group.items.filter((item) => canSeeItem(item, user)),
  })).filter((group) => group.items.length > 0);
}

function dataLanding(user) {
  if (user?.role === 'ADMIN') return '/data/warehouses';
  const allowedPages = Array.isArray(user?.allowed_pages) ? user.allowed_pages : [];
  const match = DATA_TABS.find(([pageKey]) => allowedPages.includes(pageKey));
  return match ? match[1] : '/data';
}

export function getLandingPath(user) {
  const visiblePaths = new Set(
    visibleNavGroups(user).flatMap((group) => group.items.map((item) => item.to)),
  );
  for (const path of LANDING_ORDER) {
    if (!visiblePaths.has(path)) continue;
    return path === '/data' ? dataLanding(user) : path;
  }
  return null;
}
