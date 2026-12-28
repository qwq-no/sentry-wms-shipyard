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
  '/shipyard-inventory',
  '/shipyard-inbound',
  '/shipyard-inbound-batches',
  '/shipyard-inbound-exceptions',
  '/shipyard-outbound',
  '/shipyard-reports',
  '/shipyard-settings',
  '/shipyard-prewarehouse/pools',
];

// F204: the admin navigation is grouped by the shipyard work flow. URLs,
// item labels and permission keys are unchanged from F158/F192/F195; keep
// this list as the single source for both the sidebar and the `/` default
// landing. `LANDING_ORDER` below stays independent of the group order.
export const NAV = [
  {
    labelKey: 'nav.group.overview',
    items: [
      {
        to: '/shipyard-prewarehouse/home',
        labelKey: 'nav.shipyard-prewarehouse-home',
        pageKeys: ['inbound', 'shipyard-outbound'],
        end: true,
      },
    ],
  },
  {
    labelKey: 'nav.group.inbound',
    items: [
      {
        to: '/shipyard-prewarehouse',
        labelKey: 'nav.shipyard-prewarehouse',
        pageKey: 'inbound',
        end: true,
      },
      {
        to: '/shipyard-prewarehouse/counting',
        labelKey: 'nav.shipyard-prewarehouse-counting',
        pageKey: 'inbound',
        end: true,
      },
      {
        to: '/shipyard-prewarehouse/inbound-exceptions',
        labelKey: 'nav.shipyard-prewarehouse-inbound-exceptions',
        pageKey: 'inbound',
        end: true,
      },
    ],
  },
  {
    labelKey: 'nav.group.inventory',
    items: [
      {
        to: '/shipyard-prewarehouse/locations',
        labelKey: 'nav.shipyard-prewarehouse-locations',
        pageKey: 'inbound',
        end: true,
      },
    ],
  },
  {
    labelKey: 'nav.group.outboundDelivery',
    items: [
      {
        to: '/shipyard-prewarehouse/outbound',
        labelKey: 'nav.shipyard-prewarehouse-outbound',
        pageKey: 'shipyard-outbound',
        end: true,
      },
      {
        to: '/shipyard-prewarehouse/daily-needs',
        labelKey: 'nav.shipyard-prewarehouse-daily-needs',
        pageKey: 'shipyard-outbound',
        end: true,
      },
    ],
  },
  {
    labelKey: 'nav.group.masterData',
    items: [
      { to: '/data', labelKey: 'nav.data', pageKeys: ['warehouses', 'bins', 'zones'] },
      {
        to: '/shipyard-prewarehouse/manufacturers',
        labelKey: 'nav.shipyard-prewarehouse-manufacturers',
        pageKey: 'shipyard-settings',
      },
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
  '/shipyard-prewarehouse/home',
  '/shipyard-prewarehouse',
  '/shipyard-prewarehouse/locations',
  '/shipyard-prewarehouse/counting',
  '/shipyard-prewarehouse/inbound-exceptions',
  '/shipyard-prewarehouse/outbound',
  '/shipyard-prewarehouse/daily-needs',
  '/shipyard-prewarehouse/manufacturers',
  '/data',
  '/users',
  '/audit-log',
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
