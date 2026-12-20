'use strict';

function isUsableStockTicket(ticket) {
  return Boolean(ticket && ticket.ticket_id && ticket.ticket_no)
    && Number.isFinite(Number(ticket.pallet_count))
    && Number(ticket.pallet_count) > 0
    && Number.isFinite(Number(ticket.on_hand_quantity))
    && Number(ticket.on_hand_quantity) > 0;
}

async function selectStockTickets(api) {
  const data = await api.listTickets('IN_STOCK');
  const items = Array.isArray(data.items) ? data.items : [];
  const usable = items.filter(isUsableStockTicket);
  const overrides = [process.env.E2E_STOCK_TICKET_1, process.env.E2E_STOCK_TICKET_2]
    .map((value) => String(value || '').trim())
    .filter(Boolean);
  const selected = [];

  for (const ticketNo of overrides) {
    const ticket = usable.find((item) => item.ticket_no === ticketNo);
    if (!ticket) {
      throw new Error(
        `E2E_STOCK_TICKET 指定的票 ${ticketNo} 不在可用 IN_STOCK 票中`
        + `（当前可用 ${usable.length} 张，列表共 ${items.length} 张）`,
      );
    }
    if (selected.some((item) => item.ticket_id === ticket.ticket_id)) {
      throw new Error(`E2E_STOCK_TICKET 指定的票重复：${ticketNo}`);
    }
    selected.push(ticket);
  }

  for (const ticket of usable) {
    if (selected.length >= 2) break;
    if (!selected.some((item) => item.ticket_id === ticket.ticket_id)) {
      selected.push(ticket);
    }
  }

  if (selected.length < 2) {
    throw new Error(
      `IN_STOCK 可用票不足 2 张：当前可用 ${usable.length} 张（列表共 ${items.length} 张）`,
    );
  }
  return selected.slice(0, 2);
}

module.exports = { selectStockTickets };
