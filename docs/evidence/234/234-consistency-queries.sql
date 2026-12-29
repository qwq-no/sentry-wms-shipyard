SELECT 'daily_needs_w3=' || count(*) FROM shipyard_prewarehouse_daily_needs WHERE warehouse_id=3
UNION ALL SELECT 'daily_need_applications_w3=' || count(*) FROM shipyard_prewarehouse_daily_need_applications a JOIN shipyard_prewarehouse_daily_needs n ON n.need_id=a.need_id WHERE n.warehouse_id=3
UNION ALL SELECT 'outbound_orders_w3=' || count(*) FROM shipyard_prewarehouse_outbound_orders WHERE warehouse_id=3
UNION ALL SELECT 'outbound_order_lines_w3=' || count(*) FROM shipyard_prewarehouse_outbound_order_lines l JOIN shipyard_prewarehouse_outbound_orders o ON o.order_id=l.order_id WHERE o.warehouse_id=3
UNION ALL SELECT 'outbound_confirmations_w3=' || count(*) FROM shipyard_prewarehouse_outbound_confirmations c JOIN shipyard_prewarehouse_outbound_orders o ON o.order_id=c.order_id WHERE o.warehouse_id=3
UNION ALL SELECT 'outbound_allocations_w3=' || count(*) FROM shipyard_prewarehouse_outbound_allocations a JOIN shipyard_prewarehouse_outbound_orders o ON o.order_id=a.order_id WHERE o.warehouse_id=3
UNION ALL SELECT 'outbound_loading_w3=' || count(*) FROM shipyard_prewarehouse_outbound_loading_confirmations c JOIN shipyard_prewarehouse_outbound_orders o ON o.order_id=c.order_id WHERE o.warehouse_id=3
UNION ALL SELECT 'outbound_logistics_w3=' || count(*) FROM shipyard_prewarehouse_outbound_logistics_confirmations c JOIN shipyard_prewarehouse_outbound_orders o ON o.order_id=c.order_id WHERE o.warehouse_id=3
UNION ALL SELECT 'outbound_withdrawals_w3=' || count(*) FROM shipyard_prewarehouse_outbound_withdrawals w JOIN shipyard_prewarehouse_outbound_orders o ON o.order_id=w.order_id WHERE o.warehouse_id=3
UNION ALL SELECT 'outbound_withdrawal_items_w3=' || count(*) FROM shipyard_prewarehouse_outbound_withdrawal_items i JOIN shipyard_prewarehouse_outbound_withdrawals w ON w.withdrawal_id=i.withdrawal_id JOIN shipyard_prewarehouse_outbound_orders o ON o.order_id=w.order_id WHERE o.warehouse_id=3
UNION ALL SELECT 'outbound_imports_w3=' || count(*) FROM shipyard_prewarehouse_outbound_imports WHERE warehouse_id=3
UNION ALL SELECT 'outbound_import_rows_w3=' || count(*) FROM shipyard_prewarehouse_outbound_import_rows r JOIN shipyard_prewarehouse_outbound_imports i ON i.import_id=r.import_id WHERE i.warehouse_id=3
UNION ALL SELECT 'inbound_imports_w3=' || count(*) FROM shipyard_prewarehouse_imports WHERE warehouse_id=3
UNION ALL SELECT 'pallet_groups_w3=' || count(*) FROM shipyard_prewarehouse_pallet_groups WHERE warehouse_id=3
UNION ALL SELECT 'items_w3=' || count(*) FROM shipyard_prewarehouse_items i JOIN shipyard_prewarehouse_pallet_groups g ON g.group_id=i.group_id WHERE g.warehouse_id=3
UNION ALL SELECT 'inbound_exceptions_open_w3=' || count(*) FROM shipyard_prewarehouse_inbound_exceptions WHERE warehouse_id=3 AND status='OPEN'
UNION ALL SELECT 'drawing_count_sessions_w3=' || count(*) FROM shipyard_prewarehouse_drawing_count_sessions WHERE warehouse_id=3
UNION ALL SELECT 'drawing_count_receipts_w3=' || count(*) FROM shipyard_prewarehouse_drawing_count_receipts r JOIN shipyard_prewarehouse_drawing_count_sessions s ON s.session_id=r.session_id WHERE s.warehouse_id=3
UNION ALL SELECT 'stock_moves_w3=' || count(*) FROM shipyard_prewarehouse_stock_moves WHERE warehouse_id=3
UNION ALL SELECT 'manufacturers=' || count(*) FROM shipyard_manufacturers
UNION ALL SELECT 'audit_log=' || count(*) FROM audit_log
ORDER BY 1;
SELECT 'order|' || source_document_no || '|' || status || '|' || origin_type || '|' || created_by FROM shipyard_prewarehouse_outbound_orders WHERE warehouse_id=3 AND source_document_no IN ('QD-TH-20261229-05','QD-TH-20261229-06') ORDER BY source_document_no;
SELECT 'need|' || ship_no || '|' || pallet_no || '|' || application_status || '|' || COALESCE(applicant_name,'') FROM shipyard_prewarehouse_daily_needs WHERE warehouse_id=3 AND pallet_no IN ('D20FP140148','126FE110141') ORDER BY pallet_no;
SELECT 'outbound_import|' || source_document_no || '|' || status || '|' || file_name || '|' || COALESCE(created_order_id::text,'-') FROM shipyard_prewarehouse_outbound_imports WHERE warehouse_id=3 AND source_document_no IN ('QD-TH-20261229-05','QD-TH-20261229-06') ORDER BY source_document_no;
SELECT 'logistics|' || o.source_document_no || '|' || COALESCE(l.stage,'-') || '|' || COALESCE(l.counterparty,'-') || '|' || COALESCE(l.voided_at::text,'active') FROM shipyard_prewarehouse_outbound_orders o LEFT JOIN shipyard_prewarehouse_outbound_logistics_confirmations l ON l.order_id=o.order_id WHERE o.warehouse_id=3 AND o.source_document_no IN ('QD-TH-20261229-05','QD-TH-20261229-06') ORDER BY o.source_document_no, l.stage;
SELECT 'withdraw|' || o.source_document_no || '|' || w.reason || '|' || w.withdrawn_by || '|' || COALESCE(jsonb_array_length(w.released_daily_need_ids),0) FROM shipyard_prewarehouse_outbound_withdrawals w JOIN shipyard_prewarehouse_outbound_orders o ON o.order_id=w.order_id WHERE o.warehouse_id=3 AND o.source_document_no IN ('QD-TH-20261229-05','QD-TH-20261229-06') ORDER BY o.source_document_no;
