"""M199 final read-only verification of D1/D2/D3 against the real API.

Usage: set M199_TEST_PASSWORD then run this script from the repo root.
The token is kept in memory only; output never contains credentials or headers.
"""
import json
import os
import sys

import requests

BASE = "http://127.0.0.1:5000/api"
OUT = os.path.join("docs", "evidence", "199")
D = {
    "D1": "118cdfac-d562-4267-9a90-33069c6fb280",
    "D2": "bcfd9e88-7cc7-446b-9951-b6910dcc19b8",
    "D3": "11a22601-a90f-448f-aea4-622ff8e1fb76",
}
SITE_FIELDS = [
    "work_order_status",
    "arrival_status",
    "confirmation_status",
    "confirmed_by",
    "completed_at",
]
EXPECT = {
    "D1": {
        "status": "PENDING",
        "attempt_no": 1,
        "version": 3,
        "assignments": ["R1/W1", "R2/W2", "R4/W4", "R5/W5", "R3/W3"],
        "history": ["CREATED", "ASSIGNMENTS_UPDATED", "SUBMITTED"],
    },
    "D3": {
        "status": "PENDING",
        "attempt_no": 2,
        "version": 6,
        "assignments": ["R1/W2", "R2/W3", "R3/W4", "R4/W5", "R5/W2"],
        "history": [
            "CREATED", "ASSIGNMENTS_UPDATED", "SUBMITTED", "REJECTED",
            "ASSIGNMENTS_UPDATED", "SUBMITTED",
        ],
    },
    "D2": {
        "status": "APPROVED",
        "attempt_no": 2,
        "version": 12,
        "assignments": ["R2/W2", "R3/W3", "R4/W4", "R5/W5", "R1/W1"],
        "history_count": 12,
        "history_last": "SITE_STATUS_UPDATED",
        "site": {
            "work_order_status": "IT-199-1725-WO-DONE",
            "arrival_status": "IT-199-1725-ARRIVED",
            "confirmation_status": "IT-199-1725-CONFIRMED",
            "confirmed_by": "IT-199-1725-Inspector",
            "completed_at": "2026-12-28T09:25:30+00:00",
        },
    },
}
SITE_OLD = {
    "work_order_status": "IT-198-D2-WO-OPEN",
    "arrival_status": "IT-198-D2-ONSITE-ARRIVED",
    "confirmation_status": "IT-198-D2-UNCONFIRMED",
    "confirmed_by": "IT-198-D2-Confirmer",
    "completed_at": None,
}


def short_name(name):
    # IT-198-1715-R1 -> R1 ; IT-198-1715-W2 -> W2
    return str(name or "").replace("IT-198-1715-", "")


def pair_names(items):
    return [f"{short_name(a.get('resource_name'))}/{short_name(a.get('worker_name'))}"
            for a in (items or [])]


def slim_applications(items):
    out = []
    for a in items or []:
        out.append({
            "attempt_no": a.get("attempt_no"),
            "status": a.get("status"),
            "submitted_by": a.get("submitted_by"),
            "submitted_at": a.get("submitted_at"),
            "decided_by": a.get("decided_by"),
            "decided_at": a.get("decided_at"),
            "decision_note": a.get("decision_note"),
            "rejection_reason": a.get("rejection_reason"),
            "assignments": pair_names(a.get("assignments")),
        })
    return out


def slim_history(items):
    out = []
    for h in items or []:
        changes = h.get("changes") or {}
        slim_changes = {}
        for key, value in changes.items():
            if key == "assignments" and isinstance(value, list):
                slim_changes[key] = pair_names(value)
            elif key in ("from", "to") and isinstance(value, list):
                slim_changes[key] = pair_names(value)
            else:
                slim_changes[key] = value
        out.append({
            "id": h.get("id"),
            "type": h.get("type"),
            "actor_name": h.get("actor_name"),
            "at": h.get("at"),
            "from_status": h.get("from_status"),
            "to_status": h.get("to_status"),
            "changes": slim_changes,
        })
    return out


def main():
    password = os.environ.get("M199_TEST_PASSWORD")
    if not password:
        print("M199_TEST_PASSWORD missing", file=sys.stderr)
        return 2
    s = requests.Session()
    login = s.post(BASE + "/auth/login", json={
        "username": "demo_shipyard_outbound", "password": password,
    }, timeout=20)
    login.raise_for_status()
    token = login.json().get("token")
    headers = {"Authorization": "Bearer " + token}
    results = {}
    checks = []
    details = {}
    for label, need_id in D.items():
        resp = s.get(BASE + "/shipyard/prewarehouse/daily-needs/" + need_id,
                     headers=headers, timeout=20)
        assert resp.status_code == 200, (label, "detail", resp.status_code)
        raw = resp.json()
        detail = {
            "id": raw.get("id"),
            "warehouse_id": raw.get("warehouse_id"),
            "version": raw.get("version"),
            "application_status": raw.get("application_status"),
            "attempt_no": raw.get("attempt_no"),
            "submitted_by": raw.get("submitted_by"),
            "submitted_at": raw.get("submitted_at"),
            "decided_by": raw.get("decided_by"),
            "decided_at": raw.get("decided_at"),
            "decision_note": raw.get("decision_note"),
            "rejection_reason": raw.get("rejection_reason"),
            "assignments": pair_names(raw.get("assignments")),
            "applications": slim_applications(raw.get("applications")),
        }
        for field in SITE_FIELDS:
            detail[field] = raw.get(field)
        hist_resp = s.get(BASE + "/shipyard/prewarehouse/daily-needs/" + need_id + "/history",
                          headers=headers, timeout=20)
        assert hist_resp.status_code == 200, (label, "history", hist_resp.status_code)
        hist_raw = hist_resp.json()
        history = slim_history(hist_raw.get("items"))
        detail["history_types"] = [h["type"] for h in history]
        details[label] = {
            "detail": detail,
            "history": history,
            "history_total": hist_raw.get("total"),
        }
        e = EXPECT[label]
        for key in ("status", "attempt_no", "version"):
            actual = raw.get("application_status") if key == "status" else raw.get(key)
            ok = actual == e[key]
            checks.append((label, key, actual, e[key], ok))
        actual_pairs = pair_names(raw.get("assignments"))
        checks.append((label, "assignments", actual_pairs, e["assignments"],
                       actual_pairs == e["assignments"]))
        if "history" in e:
            actual_types = [h["type"] for h in history]
            checks.append((label, "history_types", actual_types, e["history"],
                           actual_types == e["history"]))
        if label == "D2":
            checks.append((label, "history_count", len(history), e["history_count"],
                           len(history) == e["history_count"]))
            checks.append((label, "history_last", history[-1]["type"], e["history_last"],
                           history[-1]["type"] == e["history_last"]))
            for field, expected in e["site"].items():
                checks.append((label, field, raw.get(field), expected,
                               raw.get(field) == expected))
            changes = history[-1]["changes"]
            for field in SITE_FIELDS:
                old = changes.get(field, {}).get("from")
                new = changes.get(field, {}).get("to")
                checks.append((label, "hist_old_" + field, old, SITE_OLD[field],
                               old == SITE_OLD[field]))
                checks.append((label, "hist_new_" + field, new, e["site"][field],
                               new == e["site"][field]))
            checks.append((label, "last_from_status", history[-1]["from_status"],
                           "APPROVED", history[-1]["from_status"] == "APPROVED"))
            checks.append((label, "last_to_status", history[-1]["to_status"],
                           "APPROVED", history[-1]["to_status"] == "APPROVED"))
            apps = raw.get("applications") or []
            checks.append((label, "application_count", len(apps), 2, len(apps) == 2))
            old_app = apps[0] if apps else {}
            new_app = apps[-1] if apps else {}
            checks.append((label, "old_application_rejected",
                           old_app.get("status"), "REJECTED",
                           old_app.get("status") == "REJECTED"))
            checks.append((label, "old_rejection_note",
                           old_app.get("rejection_reason"),
                           "IT-198-1715 D2 needs rework",
                           old_app.get("rejection_reason") == "IT-198-1715 D2 needs rework"))
            checks.append((label, "new_application_approved",
                           new_app.get("status"), "APPROVED",
                           new_app.get("status") == "APPROVED"))
            checks.append((label, "decision_note_kept", raw.get("decision_note"),
                           "IT-198-1715 D2 approved after rework",
                           raw.get("decision_note") == "IT-198-1715 D2 approved after rework"))
        if label == "D3":
            apps = raw.get("applications") or []
            checks.append((label, "application_count", len(apps), 2, len(apps) == 2))
            old_app = apps[0] if apps else {}
            new_app = apps[-1] if apps else {}
            checks.append((label, "old_application_rejected",
                           old_app.get("status"), "REJECTED",
                           old_app.get("status") == "REJECTED"))
            checks.append((label, "old_rejection_note",
                           old_app.get("rejection_reason"),
                           "IT-198-1715 for M199 resubmit",
                           old_app.get("rejection_reason") == "IT-198-1715 for M199 resubmit"))
            checks.append((label, "old_snapshot_kept",
                           pair_names(old_app.get("assignments")),
                           ["R1/W2", "R2/W3", "R3/W4", "R4/W5", "R5/W1"],
                           pair_names(old_app.get("assignments")) ==
                           ["R1/W2", "R2/W3", "R3/W4", "R4/W5", "R5/W1"]))
            checks.append((label, "new_application_pending",
                           new_app.get("status"), "PENDING",
                           new_app.get("status") == "PENDING"))
            checks.append((label, "new_snapshot_kept",
                           pair_names(new_app.get("assignments")),
                           e["assignments"],
                           pair_names(new_app.get("assignments")) == e["assignments"]))
            checks.append((label, "old_rejected_history_kept",
                           "REJECTED" in [h["type"] for h in history], True,
                           "REJECTED" in [h["type"] for h in history]))
            rejected = [h for h in history if h["type"] == "REJECTED"]
            checks.append((label, "old_reject_reason_in_history",
                           rejected[0]["changes"].get("reason") if rejected else None,
                           "IT-198-1715 for M199 resubmit",
                           bool(rejected) and rejected[0]["changes"].get("reason") ==
                           "IT-198-1715 for M199 resubmit"))
        if label == "D1":
            apps = raw.get("applications") or []
            checks.append((label, "application_count", len(apps), 1, len(apps) == 1))
            new_app = apps[-1] if apps else {}
            checks.append((label, "new_application_pending",
                           new_app.get("status"), "PENDING",
                           new_app.get("status") == "PENDING"))
            checks.append((label, "new_snapshot_kept",
                           pair_names(new_app.get("assignments")), e["assignments"],
                           pair_names(new_app.get("assignments")) == e["assignments"]))

    # D4 is the auxiliary permission probe; confirm it was untouched by M199.
    d4 = s.get(BASE + "/shipyard/prewarehouse/daily-needs/"
               + "3abae965-663c-419d-a6b5-076d0f1d5901",
               headers=headers, timeout=20)
    if d4.status_code == 200:
        r4 = d4.json()
        checks.append(("D4", "untouched", (r4.get("application_status"), r4.get("version")),
                       ("REJECTED", 4),
                       (r4.get("application_status"), r4.get("version")) == ("REJECTED", 4)))

    lines = []
    lines.append("M199 最终只读复核（真实 API http://127.0.0.1:5000）")
    lines.append("生成方式：python docs/evidence/199/199-verify-final.py（登录令牌仅内存，未写入）")
    lines.append("")
    for label in ("D1", "D2", "D3"):
        d = details[label]["detail"]
        lines.append(f"{label} id={d['id']} status={d['application_status']} "
                     f"attempt_no={d['attempt_no']} version={d['version']} "
                     f"assignments={','.join(d['assignments'])} "
                     f"history_total={details[label]['history_total']}")
        lines.append("  history: " + ",".join(d["history_types"]))
        lines.append("  applications: " + json.dumps(d["applications"], ensure_ascii=False))
        if label in ("D2",):
            lines.append("  site: " + json.dumps({k: d.get(k) for k in SITE_FIELDS},
                                                 ensure_ascii=False))
            lines.append("  decision_note=" + json.dumps(d.get("decision_note"), ensure_ascii=False)
                         + " rejection_reason="
                         + json.dumps(d.get("rejection_reason"), ensure_ascii=False))
        if label == "D2":
            lines.append("  last_history_changes: "
                         + json.dumps(details[label]["history"][-1]["changes"], ensure_ascii=False))
    lines.append("")
    failed = [c for c in checks if not c[4]]
    lines.append(f"CHECKS: {len(checks) - len(failed)} PASS / {len(failed)} FAIL")
    for label, key, actual, expected, ok in checks:
        if not ok:
            lines.append(f"FAIL {label} {key}: actual={actual!r} expected={expected!r}")
    lines.append("")
    summary = "\n".join(lines) + "\n"
    with open(os.path.join(OUT, "199-final-state.txt"), "w", encoding="utf-8") as f:
        f.write(summary)
    with open(os.path.join(OUT, "199-final-details.json"), "w", encoding="utf-8") as f:
        json.dump(details, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print(summary)
    return 0 if not failed else 1


if __name__ == "__main__":
    raise SystemExit(main())
