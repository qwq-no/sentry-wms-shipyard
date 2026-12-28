"""B186 real-concurrency locks, exercised after the in-transaction suites."""

from __future__ import annotations

import hashlib
import os
import threading
import uuid

import psycopg2
import pytest
from sqlalchemy.orm import sessionmaker

from models import database
from services.shipyard import prewarehouse_inbound_exception_service as service
from services.shipyard import prewarehouse_in_stock_service as in_stock
from services.shipyard import prewarehouse_outbound_service as outbound_service
from services.shipyard.errors import (
    PreWarehouseInboundExceptionConflictError,
    PreWarehouseOutboundConflictError,
)
from tests.shipyard import test_prewarehouse_inbound_exceptions as b186
from tests.shipyard.helpers import PNG_BYTES


@pytest.fixture(autouse=True)
def _silence_committed_action_audits(monkeypatch):
    """These committed tests must not leak audit rows into unrelated suites.

    Audit success and rollback are covered by the in-transaction B186 suite;
    here the lock races are the subject while business rows are cleaned up.
    """

    monkeypatch.setattr(service, "write_audit_log", lambda *args, **kwargs: 0)
    monkeypatch.setattr(
        outbound_service, "write_audit_log", lambda *args, **kwargs: 0
    )


def _connect():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    return connection


def _insert_session(connection, *, note, state="OPEN", receipt=None):
    """Insert a committed B163 session; optionally one PALLET receipt."""

    with connection.cursor() as cursor:
        if state == "OPEN":
            cursor.execute(
                """
                INSERT INTO shipyard_prewarehouse_drawing_count_sessions
                    (warehouse_id, delivery_note_no, status, opened_by)
                VALUES (1, %s, 'OPEN', 'admin')
                RETURNING session_id
                """,
                (note,),
            )
        else:
            cursor.execute(
                """
                INSERT INTO shipyard_prewarehouse_drawing_count_sessions
                    (warehouse_id, delivery_note_no, status, opened_by,
                     closed_by, closed_at)
                VALUES (1, %s, 'CLOSED', 'admin', 'admin', clock_timestamp())
                RETURNING session_id
                """,
                (note,),
            )
        session_id = str(cursor.fetchone()[0])
        if receipt is None:
            return session_id, None, None
        actual, ship, pallet, spec = receipt
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_drawing_count_events
                (warehouse_id, session_id, entry_mode, reported_quantity,
                 ship_no, pallet_no, recorded_by, recorded_at)
            VALUES (1, %s, 'PALLET', %s, %s, %s, 'admin', clock_timestamp())
            RETURNING event_id
            """,
            (session_id, actual, ship, pallet),
        )
        event_id = str(cursor.fetchone()[0])
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_drawing_count_receipts
                (event_id, session_id, target_kind, ship_no, pallet_no,
                 material_spec, actual_quantity, actual_storage_location)
            VALUES (%s, %s, 'PALLET', %s, %s, %s, %s, 'LOC-B186-CONC')
            RETURNING receipt_id
            """,
            (event_id, session_id, ship, pallet, spec, actual),
        )
        receipt_id = str(cursor.fetchone()[0])
        return session_id, event_id, receipt_id


def _insert_exception(
    connection,
    *,
    session_id,
    note,
    exception_type,
    expected,
    actual,
    ship,
    pallet,
    spec,
):
    difference = actual - expected
    with connection.cursor() as cursor:
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_inbound_exception_cases
                (warehouse_id, session_id, delivery_note_no, generated_by,
                 generated_at)
            VALUES (1, %s, %s, 'admin', clock_timestamp())
            RETURNING case_id
            """,
            (session_id, note),
        )
        case_id = str(cursor.fetchone()[0])
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_inbound_exceptions
                (case_id, warehouse_id, delivery_note_no, type, status,
                 target_kind, ship_no, pallet_no, material_spec,
                 expected_quantity, actual_quantity, difference_quantity,
                 source_refs, receipt_refs, generated_at)
            VALUES
                (%s, 1, %s, %s, 'OPEN', 'PALLET', %s, %s, %s, %s, %s, %s,
                 '[]'::jsonb, '[]'::jsonb, clock_timestamp())
            RETURNING exception_id
            """,
            (
                case_id,
                note,
                exception_type,
                ship,
                pallet,
                spec,
                expected,
                actual,
                difference,
            ),
        )
        exception_id = str(cursor.fetchone()[0])
    return exception_id


def _insert_outbound_order(connection, *, ship, pallet, spec):
    with connection.cursor() as cursor:
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_outbound_orders
                (warehouse_id, status, created_by)
            VALUES (1, 'PENDING', 'admin')
            RETURNING order_id
            """,
        )
        order_id = str(cursor.fetchone()[0])
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_outbound_order_lines
                (order_id, warehouse_id, line_no, ship_no, pallet_no,
                 material_spec, requested_quantity, fulfilled_quantity, status)
            VALUES (%s, 1, 1, %s, NULL, %s, 5, 0, 'PENDING')
            RETURNING line_id
            """,
            (order_id, ship, spec),
        )
        line_id = str(cursor.fetchone()[0])
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_outbound_label_photos
                (warehouse_id, order_id, file_name, content_type, file_size,
                 file_sha256, file_bytes, uploaded_by)
            VALUES
                (1, %s, 'b186-concurrency.png', 'image/png', %s, %s, %s, 'admin')
            RETURNING photo_id
            """,
            (
                order_id,
                len(PNG_BYTES),
                hashlib.sha256(PNG_BYTES).hexdigest(),
                psycopg2.Binary(PNG_BYTES),
            ),
        )
        photo_id = str(cursor.fetchone()[0])
    return order_id, line_id, photo_id


def _cleanup(*, session_ids=(), order_ids=()):
    connection = _connect()
    try:
        with connection.cursor() as cursor:
            if session_ids:
                sid_array = list(session_ids)
                cursor.execute(
                    """
                    DELETE FROM shipyard_prewarehouse_inbound_returns
                     WHERE source_exception_id IN (
                         SELECT e.exception_id
                           FROM shipyard_prewarehouse_inbound_exceptions e
                           JOIN shipyard_prewarehouse_inbound_exception_cases c
                             ON c.case_id = e.case_id
                          WHERE c.session_id = ANY(%s::uuid[])
                     )
                    """,
                    (sid_array,),
                )
                cursor.execute(
                    """
                    DELETE FROM shipyard_prewarehouse_inbound_expected_transfers
                     WHERE source_exception_id IN (
                         SELECT e.exception_id
                           FROM shipyard_prewarehouse_inbound_exceptions e
                           JOIN shipyard_prewarehouse_inbound_exception_cases c
                             ON c.case_id = e.case_id
                          WHERE c.session_id = ANY(%s::uuid[])
                     )
                    """,
                    (sid_array,),
                )
                cursor.execute(
                    """
                    DELETE FROM shipyard_prewarehouse_inbound_manual_expectations
                     WHERE source_exception_id IN (
                         SELECT e.exception_id
                           FROM shipyard_prewarehouse_inbound_exceptions e
                           JOIN shipyard_prewarehouse_inbound_exception_cases c
                             ON c.case_id = e.case_id
                          WHERE c.session_id = ANY(%s::uuid[])
                     )
                    """,
                    (sid_array,),
                )
                cursor.execute(
                    """
                    DELETE FROM shipyard_prewarehouse_inbound_exceptions
                     WHERE case_id IN (
                         SELECT case_id
                           FROM shipyard_prewarehouse_inbound_exception_cases
                          WHERE session_id = ANY(%s::uuid[])
                     )
                    """,
                    (sid_array,),
                )
                cursor.execute(
                    """
                    DELETE FROM shipyard_prewarehouse_inbound_exception_cases
                     WHERE session_id = ANY(%s::uuid[])
                    """,
                    (sid_array,),
                )
                cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_unexpected_receipts WHERE session_id = ANY(%s::uuid[])",
                    (sid_array,),
                )
                cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_drawing_count_receipt_sources WHERE session_id = ANY(%s::uuid[])",
                    (sid_array,),
                )
                cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_drawing_count_receipts WHERE session_id = ANY(%s::uuid[])",
                    (sid_array,),
                )
                cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_drawing_count_events WHERE session_id = ANY(%s::uuid[])",
                    (sid_array,),
                )
                cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_drawing_count_sessions WHERE session_id = ANY(%s::uuid[])",
                    (sid_array,),
                )
            if order_ids:
                oid_array = list(order_ids)
                cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_outbound_allocations WHERE order_id = ANY(%s::uuid[])",
                    (oid_array,),
                )
                cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_outbound_label_photos WHERE order_id = ANY(%s::uuid[])",
                    (oid_array,),
                )
                cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_outbound_confirmations WHERE order_id = ANY(%s::uuid[])",
                    (oid_array,),
                )
                cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_outbound_order_lines WHERE order_id = ANY(%s::uuid[])",
                    (oid_array,),
                )
                cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_outbound_orders WHERE order_id = ANY(%s::uuid[])",
                    (oid_array,),
                )
    finally:
        connection.close()


def _new_key(label):
    return f"B186-ZZ-{label}-{uuid.uuid4()}"


def _worker_session():
    return sessionmaker(bind=database.engine, expire_on_commit=False)()


def test_concurrent_unexpected_receipt_allows_only_one_winner():
    connection = _connect()
    session_id = None
    try:
        token = uuid.uuid4().hex[:10]
        session_id, _, _ = _insert_session(
            connection, note=f"DN-B186-ZZ-UNEXP-{token}", state="OPEN"
        )
        barrier = threading.Barrier(2)
        results = []
        conflicts = []
        errors = []
        lock = threading.Lock()

        def worker():
            session = _worker_session()
            try:
                barrier.wait(timeout=10)
                try:
                    _, receipt = service.record_prewarehouse_unexpected_receipt(
                        session,
                        session_id=session_id,
                        payload=b186._unexpected(
                            target_kind="MANUAL",
                            ship_no=f"H-B186-ZZ-{token}",
                            item_name=f"并发计划外-{token}",
                            material_spec=None,
                            actual_quantity="2",
                            location="LOC-B186-ZZ",
                        ),
                        recorded_by="admin",
                    )
                    with lock:
                        results.append(receipt)
                except PreWarehouseInboundExceptionConflictError as exc:
                    with lock:
                        conflicts.append(exc)
                except Exception as exc:  # pragma: no cover - assertion reports it
                    with lock:
                        errors.append(exc)
            finally:
                session.close()

        threads = [threading.Thread(target=worker) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=25)
        assert all(not thread.is_alive() for thread in threads)
        assert errors == []
        assert len(results) == 1 and len(conflicts) == 1
        assert conflicts[0].details["reason"] == "UNEXPECTED_RECEIPT_ALREADY_EXISTS"
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT COUNT(*) FROM shipyard_prewarehouse_drawing_count_receipts WHERE session_id = %s",
                (session_id,),
            )
            assert cursor.fetchone()[0] == 1
            cursor.execute(
                "SELECT COUNT(*) FROM shipyard_prewarehouse_unexpected_receipts WHERE session_id = %s",
                (session_id,),
            )
            assert cursor.fetchone()[0] == 1
            cursor.execute(
                "SELECT entry_mode FROM shipyard_prewarehouse_drawing_count_events WHERE session_id = %s",
                (session_id,),
            )
            assert cursor.fetchall() == [("MANUAL",)]
        assert b186._count("shipyard_prewarehouse_drawing_count_receipt_sources") == 0
    finally:
        if session_id is not None:
            _cleanup(session_ids=[session_id])
        connection.close()


def test_concurrent_identical_resolution_replays_once():
    connection = _connect()
    session_id = None
    try:
        token = uuid.uuid4().hex[:10]
        note = f"DN-B186-ZZ-REPLAY-{token}"
        session_id, _, _ = _insert_session(connection, note=note, state="CLOSED")
        exception_id = _insert_exception(
            connection,
            session_id=session_id,
            note=note,
            exception_type="NOT_ARRIVED",
            expected=5,
            actual=0,
            ship=f"H-B186-ZZ-{token}",
            pallet=f"P-B186-ZZ-{token}",
            spec="规格甲",
        )
        key = _new_key("same-resolve")
        payload = {"client_request_id": key, "action": "CANCEL"}
        barrier = threading.Barrier(2)
        results = []
        errors = []
        lock = threading.Lock()

        def worker():
            session = _worker_session()
            try:
                barrier.wait(timeout=10)
                try:
                    detail, created = service.resolve_prewarehouse_inbound_exception(
                        session,
                        exception_id=exception_id,
                        payload=payload,
                        resolved_by="admin",
                    )
                    with lock:
                        results.append((detail, created))
                except Exception as exc:  # pragma: no cover - assertion reports it
                    with lock:
                        errors.append(exc)
            finally:
                session.close()

        threads = [threading.Thread(target=worker) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=25)
        assert all(not thread.is_alive() for thread in threads)
        assert errors == []
        assert len(results) == 2
        assert sorted(created for _, created in results) == [False, True]
        assert results[0][0] == results[1][0]
        assert results[0][0]["status"] == "PROCESSED"
        assert results[0][0]["resolution"] == "CANCEL"
        assert b186._count("shipyard_prewarehouse_inbound_returns") == 0
        assert b186._count("shipyard_prewarehouse_inbound_expected_transfers") == 0
    finally:
        if session_id is not None:
            _cleanup(session_ids=[session_id])
        connection.close()


def test_concurrent_different_resolution_keys_have_one_winner():
    connection = _connect()
    session_id = None
    try:
        token = uuid.uuid4().hex[:10]
        note = f"DN-B186-ZZ-DIFFKEY-{token}"
        session_id, _, _ = _insert_session(connection, note=note, state="CLOSED")
        exception_id = _insert_exception(
            connection,
            session_id=session_id,
            note=note,
            exception_type="NOT_ARRIVED",
            expected=5,
            actual=0,
            ship=f"H-B186-ZZ-{token}",
            pallet=f"P-B186-ZZ-{token}",
            spec="规格甲",
        )
        barrier = threading.Barrier(2)
        results = []
        conflicts = []
        errors = []
        lock = threading.Lock()

        def worker(index):
            session = _worker_session()
            try:
                barrier.wait(timeout=10)
                try:
                    detail, created = service.resolve_prewarehouse_inbound_exception(
                        session,
                        exception_id=exception_id,
                        payload={"client_request_id": _new_key(f"diff-{index}"), "action": "CANCEL"},
                        resolved_by="admin",
                    )
                    with lock:
                        results.append((detail, created))
                except PreWarehouseInboundExceptionConflictError as exc:
                    with lock:
                        conflicts.append(exc)
                except Exception as exc:  # pragma: no cover - assertion reports it
                    with lock:
                        errors.append(exc)
            finally:
                session.close()

        threads = [threading.Thread(target=worker, args=(index,)) for index in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=25)
        assert all(not thread.is_alive() for thread in threads)
        assert errors == []
        assert len(results) == 1 and results[0][1] is True
        assert len(conflicts) == 1
        assert conflicts[0].details["reason"] == "EXCEPTION_ALREADY_PROCESSED"
    finally:
        if session_id is not None:
            _cleanup(session_ids=[session_id])
        connection.close()


def test_concurrent_return_and_outbound_confirmation_never_both_succeed():
    connection = _connect()
    session_id = None
    order_id = None
    try:
        token = uuid.uuid4().hex[:10]
        note = f"DN-B186-ZZ-RACE-{token}"
        ship = f"H-B186-ZZ-{token}"
        pallet = f"P-B186-ZZ-{token}"
        spec = "规格甲"
        session_id, _event_id, _receipt_id = _insert_session(
            connection,
            note=note,
            state="CLOSED",
            receipt=("5", ship, pallet, spec),
        )
        exception_id = _insert_exception(
            connection,
            session_id=session_id,
            note=note,
            exception_type="OVER",
            expected=2,
            actual=5,
            ship=ship,
            pallet=pallet,
            spec=spec,
        )
        order_id, line_id, photo_id = _insert_outbound_order(
            connection, ship=ship, pallet=pallet, spec=spec
        )
        object_id = in_stock._object_id(
            warehouse_id=1,
            target_kind="PALLET",
            ship_no=ship,
            pallet_no=pallet,
            drawing_no=None,
            item_name=None,
            delivery_note_no=None,
        )
        barrier = threading.Barrier(2)
        return_results = []
        return_conflicts = []
        outbound_results = []
        outbound_conflicts = []
        errors = []
        lock = threading.Lock()

        def return_worker():
            session = _worker_session()
            try:
                barrier.wait(timeout=10)
                try:
                    detail, created = service.resolve_prewarehouse_inbound_exception(
                        session,
                        exception_id=exception_id,
                        payload={"client_request_id": _new_key("race-return"), "action": "RETURN"},
                        resolved_by="admin",
                    )
                    with lock:
                        return_results.append((detail, created))
                except PreWarehouseInboundExceptionConflictError as exc:
                    with lock:
                        return_conflicts.append(exc)
                except Exception as exc:  # pragma: no cover - assertion reports it
                    with lock:
                        errors.append(exc)
            finally:
                session.close()

        def outbound_worker():
            session = _worker_session()
            try:
                barrier.wait(timeout=10)
                try:
                    detail, created = outbound_service.confirm_prewarehouse_outbound_line(
                        session,
                        order_id=order_id,
                        line_id=line_id,
                        payload={
                            "client_request_id": _new_key("race-outbound"),
                            "label_photo_ids": [photo_id],
                            "mode": "SPEC",
                            "allocations": [
                                {
                                    "object_id": object_id,
                                    "material_spec": spec,
                                    "quantity": "4",
                                }
                            ],
                        },
                        created_by="admin",
                    )
                    with lock:
                        outbound_results.append((detail, created))
                except PreWarehouseOutboundConflictError as exc:
                    with lock:
                        outbound_conflicts.append(exc)
                except Exception as exc:  # pragma: no cover - assertion reports it
                    with lock:
                        errors.append(exc)
            finally:
                session.close()

        threads = [threading.Thread(target=return_worker), threading.Thread(target=outbound_worker)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=30)
        assert all(not thread.is_alive() for thread in threads)
        assert errors == []
        assert len(return_results) + len(outbound_results) == 1
        if return_results:
            assert outbound_results == []
            assert return_results[0][1] is True
            assert return_results[0][0]["status"] == "PROCESSED"
            assert len(outbound_conflicts) == 1
            assert outbound_conflicts[0].details["reason"] == "INSUFFICIENT_STOCK"
            expected_returned, expected_allocated = "3.0000", "0"
            expected_remaining = "2.0000"
            expected_status = "PROCESSED"
        else:
            assert return_results == []
            assert len(return_conflicts) == 1
            assert return_conflicts[0].details["reason"] == "RETURN_EXCEEDS_AVAILABLE"
            assert outbound_results[0][1] is True
            expected_returned, expected_allocated = "0", "4.0000"
            expected_remaining = "1.0000"
            expected_status = "OPEN"
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT status FROM shipyard_prewarehouse_inbound_exceptions WHERE exception_id = %s",
                (exception_id,),
            )
            assert cursor.fetchone()[0] == expected_status
            cursor.execute(
                "SELECT COALESCE(SUM(quantity), 0) FROM shipyard_prewarehouse_inbound_returns WHERE source_exception_id = %s",
                (exception_id,),
            )
            assert DecimalText(cursor.fetchone()[0]) == expected_returned
            cursor.execute(
                "SELECT COUNT(*), COALESCE(SUM(quantity), 0) FROM shipyard_prewarehouse_outbound_allocations WHERE order_id = %s",
                (order_id,),
            )
            alloc_count, allocated = cursor.fetchone()
            assert alloc_count == (1 if expected_allocated != "0" else 0)
            assert DecimalText(allocated) == expected_allocated
        check_session = _worker_session()
        try:
            objects = in_stock._load_objects(check_session, warehouse_id=1)
            obj = next(item for item in objects if item["object_id"] == object_id)
            assert obj["remaining_quantity_total"] == expected_remaining
            assert obj["actual_quantity_total"] == "5.0000"
        finally:
            check_session.close()
    finally:
        if session_id is not None:
            _cleanup(
                session_ids=[session_id],
                order_ids=[order_id] if order_id is not None else [],
            )
        connection.close()


def DecimalText(value):
    from decimal import Decimal

    if value is None:
        return "0"
    if Decimal(value) == 0:
        return "0"
    return format(Decimal(value), "f")
