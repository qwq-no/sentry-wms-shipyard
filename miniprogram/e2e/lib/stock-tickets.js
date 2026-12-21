'use strict';

function isUsableStockTicket(ticket) {
  return Boolean(ticket && ticket.ticket_id && ticket.ticket_no)
    && Number.isFinite(Number(ticket.pallet_count))
    && Number(ticket.pallet_count) > 0
    && Number.isFinite(Number(ticket.on_hand_quantity))
    && Number(ticket.on_hand_quantity) > 0;
}

async function selectStockTicket(api, {
  excludeTicketIds = [],
  overrideEnv = 'E2E_STOCK_TICKET_2',
} = {}) {
  const data = await api.listTickets('IN_STOCK');
  const items = Array.isArray(data.items) ? data.items : [];
  const excluded = new Set(excludeTicketIds);
  const usable = items.filter(
    (ticket) => isUsableStockTicket(ticket) && !excluded.has(ticket.ticket_id),
  );
  const override = String(process.env[overrideEnv] || '').trim();
  if (override) {
    const ticket = usable.find((item) => item.ticket_no === override);
    if (!ticket) {
      throw new Error(
        `${overrideEnv} 指定的票 ${override} 不在可用 IN_STOCK 票中`
        + `（当前可用 ${usable.length} 张，列表共 ${items.length} 张）`,
      );
    }
    return ticket;
  }
  if (usable.length < 1) {
    throw new Error(
      `IN_STOCK 可用票不足 1 张：当前可用 ${usable.length} 张（列表共 ${items.length} 张）`,
    );
  }
  return usable[0];
}

module.exports = { selectStockTicket };
