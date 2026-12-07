"""Durable review decisions, result acknowledgments and navigation."""

from __future__ import annotations

import json
import sqlite3
import threading
import uuid
from collections import OrderedDict
from contextlib import nullcontext
from typing import Any, Mapping, Optional

from .errors import GachaError, conflict, not_found
from .repository import RETENTION_AVAILABLE, REVIEW_OUTPUT_VIEWS, REVIEW_SCOPES
from .states import SourceStatus
from .util import canonical_json, fault_point, sha256_text, utc_now


MAX_HISTORY = 200
DECISIONS = {"SELECTED", "SKIPPED", "ACK_NEW", "DEFER", "RESTORE", "NEXT"}
SCOPE_COUNTS = {
    "all": "active_sources", "pending": "pending_sources", "selected": "selected_groups",
    "skipped": "skipped_groups", "new": "new_groups", "empty": "no_result_sources",
    "deferred": "deferred_groups",
}


def _stable_id(key: str) -> str:
    return str(uuid.uuid5(uuid.uuid5(uuid.NAMESPACE_URL, "gacha-master/ids"), key))


def _int_field(body: Mapping[str, Any], name: str, *, minimum: int = 0) -> int:
    value = body.get(name)
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
        raise GachaError("BAD_REQUEST", f"{name} 必须是不小于 {minimum} 的整数。")
    return value


def _scope(value: str) -> str:
    if not isinstance(value, str) or value not in REVIEW_SCOPES:
        raise GachaError("BAD_REQUEST", "筛选范围无效。")
    return value


def _result_view(value: str) -> str:
    if not isinstance(value, str) or value not in REVIEW_OUTPUT_VIEWS:
        raise GachaError("BAD_REQUEST", "结果查看范围无效。")
    return value


def _optional_id(value: Any) -> Optional[str]:
    if value is not None and (not isinstance(value, str) or not value):
        raise GachaError("BAD_REQUEST", "原图或结果 ID 无效。")
    return value


def _op_id(value: Any) -> Optional[str]:
    if value is not None and (not isinstance(value, str) or not value.strip() or len(value) > 200):
        raise GachaError("BAD_REQUEST", "筛选操作 ID 无效。")
    return value


def review_status(row: Mapping[str, Any]) -> dict[str, Any]:
    decision = row.get("review_decision")
    if decision:
        status = "reviewed"
    elif row.get("selected_count"):
        status = "selected_pending_review"
    elif row.get("viewed_count"):
        status = "viewed_no_selection"
    elif row.get("available_count"):
        status = "available_unreviewed"
    else:
        status = "unreviewed"
    return {
        "status": status,
        "decision": decision,
        "last_decision": row.get("last_decision"),
        "confirmed_at": row.get("review_confirmed_at"),
        "reason": row.get("review_reason"),
        "version": int(row.get("review_version") or 0),
        "deferred": bool(row.get("deferred")),
        "new_count": int(row.get("new_count") or 0),
    }


def _source_payload(row: Mapping[str, Any]) -> dict[str, Any]:
    from .service import source_dto

    summary = {
        "available": int(row["available_count"]),
        "selected": int(row["selected_count"]),
        "planned": int(row["planned_draws"]),
        "succeeded": int(row["succeeded_draws"]),
        "pending": int(row["pending_draws"]),
        "max_draw_no": int(row["max_draw_no"] or 0),
        "viewed": int(row["viewed_count"]),
    }
    dto = source_dto(dict(row), summary)
    dto.update(
        review=review_status(row),
        image_url=f"/sources/{row['id']}/image",
        thumbnail_url=f"/sources/{row['id']}/thumbnail?v={row['sha256'][:16]}",
        reviewable=summary["available"] > 0,
    )
    return dto


def _history(session):
    try:
        entries = json.loads(session["history_json"])
    except (TypeError, ValueError):
        return []
    if not isinstance(entries, list):
        return []
    return [entry for entry in entries[-MAX_HISTORY:]
            if isinstance(entry, dict) and isinstance(entry.get("source_id"), str)]


def _session_dto(session: Optional[Mapping[str, Any]]) -> Optional[dict[str, Any]]:
    if session is None:
        return None
    row = session
    current = None
    if row["current_source_id"]:
        current = {
            "source_id": row["current_source_id"], "source_order": row["current_source_order"],
            "output_id": row["current_output_id"], "result_offset": row["result_offset"],
            "result_view": row["result_view"],
        }
    confirmed = None
    if row["confirmed_source_id"]:
        confirmed = {"source_id": row["confirmed_source_id"], "source_order": row["confirmed_source_order"]}
        for name in ("decision", "result_revision", "selection_version", "plan_version", "at"):
            confirmed["confirmed_at" if name == "at" else name] = row[f"confirmed_{name}"]
    return {
        "id": row["id"], "job_id": row["job_id"], "scope": row["scope"], "version": row["version"],
        "break_type": row["break_type"], "current": current, "confirmed": confirmed,
        "history": _history(row), "finished": bool(row["finished_at"]),
        "round": {name: row[f"round_{name}"] for name in ("selected", "skipped", "other")},
        "created_at": row["created_at"], "updated_at": row["updated_at"],
    }


class ReviewManager:
    def __init__(self, service: Any) -> None:
        self.service = service
        self.db = service.db
        self.repo = service.repo
        self._summary_lock = threading.Lock()
        self._summaries = OrderedDict()

    def _summary(self, job, conn, change=None):
        if change is None:
            return self.repo.review_summary(job["id"], plan_version=job["plan_version"], conn=conn)
        key = (job["id"], *change)
        with self._summary_lock:
            cached = self._summaries.get(key)
            if cached is not None:
                self._summaries.move_to_end(key)
                return cached
        summary = self.repo.review_summary(job["id"], plan_version=job["plan_version"], conn=conn)
        with self._summary_lock:
            self._summaries[key] = summary
            if len(self._summaries) > 16:
                self._summaries.popitem(last=False)
        return summary

    def _next(self, conn, job_id, scope, after=0):
        return self.repo.review_next_group(job_id, scope=scope, after_order=after, conn=conn)

    def _get_current(self, conn, job_id, session):
        if session["break_type"] == "IN_GROUP" or session["current_source_id"] != session["confirmed_source_id"]:
            return self.repo.review_group_in_scope(session["current_source_id"], job_id, "all", conn)
        return None

    def _session_payload(self, conn, job, session, *, lookahead=True, committed=False):
        job_id = job["id"]
        change = self.repo.review_change(job_id, conn)
        summary = self._summary(job, conn, change if committed else None)
        scope = session["scope"] if session else "pending"
        after = 0
        target = current = None
        if session:
            current = self._get_current(conn, job_id, session)
            after = session["current_source_order"] or session["confirmed_source_order"] or 0
        nxt = self._next(conn, job_id, scope, after) if not current or lookahead else None
        if current:
            mode, reason = (
                ("IN_GROUP", "current_group") if session["break_type"] == "IN_GROUP"
                else ("NEXT_PENDING", "after_confirmed")
            )
            target = current
        elif nxt:
            reason = "after_confirmed" if session and session["break_type"] == "AFTER_CONFIRMED" else "current_group_removed"
            mode, target = ("NEXT_PENDING" if session else "NONE"), nxt
            if not session:
                reason = "no_session"
        else:
            mode, reason = ("FINISHED", "no_pending_after") if session else ("NONE", "no_session")
        queued = bool(session and not target and summary[SCOPE_COUNTS[scope]])
        upcoming = None
        if lookahead and target:
            upcoming = nxt if current else self._next(conn, job_id, scope, target["source_order"])
        return {
            "session": _session_dto(session), "summary": summary, "plan_version": job["plan_version"], "job_id": job_id,
            "storage_epoch": change[0], "data_version": change[1],
            "resume": {
                "mode": mode, "reason": reason, "source": _source_payload(target) if target else None,
                "requeue_available": queued, "next_after_order": target["source_order"] if target else None,
            },
            "lookahead": _source_payload(upcoming) if upcoming else None,
        }

    def get_session(self, job_id: str, *, known_session=None, known_data=None, known_epoch=None) -> dict[str, Any]:
        with self.db.read_snapshot() as conn:
            job = self.service._job_or_404(job_id, conn=conn)
            session = self.repo.get_review_session(job_id, conn=conn)
            epoch, version = self.repo.review_change(job_id, conn)
            if session and str(session["version"]) == known_session and str(version) == known_data and epoch == known_epoch:
                return {"unchanged": True, "data_version": version, "storage_epoch": epoch}
            return self._session_payload(conn, job, session, committed=True)

    def list_sources(self, job_id: str, *, scope="pending", after_order=None, before_order=None, limit=40):
        _scope(scope)
        page_size = max(1, min(int(limit), 200))
        with self.db.read_snapshot() as conn:
            job = self.service._job_or_404(job_id, conn=conn)
            rows, next_after, prev_before = self.repo.review_source_page(
                job_id, scope=scope, after_order=after_order, before_order=before_order, limit=page_size, conn=conn,
            )
            change = self.repo.review_change(job_id, conn)
            summary = self._summary(job, conn, change)
            return {
                "items": [_source_payload(row) for row in rows], "scope": scope, "page_size": page_size,
                "next_after_order": next_after, "prev_before_order": prev_before, "summary": summary,
                "filtered_sources": summary[SCOPE_COUNTS[scope]], "total_sources": summary["total_sources"],
                "active_sources": summary["active_sources"],
                "removed_sources": summary["total_sources"] - summary["active_sources"],
                "plan_version": job["plan_version"], "event_seq": self.repo.last_event_seq(conn=conn),
            }

    def source_state(self, source_id: str, *, view=None, offset=0, output_id=None, limit=50, compact=False,
                     conn=None):
        with (self.db.read_snapshot() if conn is None else nullcontext(conn)) as conn:
            row = self.repo.review_group(source_id, conn=conn)
            if row is None:
                raise not_found("原图不存在。", source_id=source_id)
            job = self.service._job_or_404(row["job_id"], conn=conn)
            payload = _source_payload(row)
            state = {
                "source": payload, "review": payload["review"], "available": row["available_count"],
                "selected": row["selected_count"], "pending_draws": row["pending_draws"],
                "reviewable": payload["reviewable"], "job_id": job["id"],
                "versions": {
                    "result_revision": row["result_revision"], "selection_version": row["selection_version"],
                    "plan_version": job["plan_version"], "review_version": row["review_version"],
                },
            }
            if view is None:
                if not compact:
                    count, ids = self.repo.review_selected_outputs(source_id, conn=conn)
                    state.update(selected_output_ids=ids, selected_truncated=count > len(ids))
                return state
            _result_view(view)
            limit = max(1, min(int(limit), 200))
            offset = max(0, int(offset))
            if output_id:
                resolved = self._output_offset(conn, source_id, output_id, view, allow_purged=True)
                if resolved is not None:
                    offset = resolved
            total = {"all": row["available_count"], "new": row["new_count"], "selected": row["selected_count"]}[view]
            offset = min(offset, max(0, total - 1))
            state["page"] = self.service.list_outputs(
                source_id, review_view=view, limit=limit, offset=offset // limit * limit, conn=conn,
            )
            state["result_offset"] = offset
            return state

    def open_session(self, job_id: str, *, scope="pending", start_source_id=None, start_output_id=None,
                     restart=False, expected_version=None, supersedes_position=None, expected_source_id=None,
                     storage_epoch=None):
        _scope(scope)
        _optional_id(start_source_id)
        _optional_id(start_output_id)
        if not restart:
            with self.db.read_snapshot() as conn:
                old = self.repo.get_review_session(job_id, conn=conn)
                if old:
                    job = self.service._job_or_404(job_id, conn=conn)
                    return self._session_payload(conn, job, old, committed=True)
        with self.service.write_lock, self.db.tx() as conn:
            self._assert_storage_epoch(conn, storage_epoch)
            job = self.service._job_or_404(job_id, conn=conn)
            old = self.repo.get_review_session(job_id, conn=conn)
            if old and not restart:
                return self._session_payload(conn, job, old)
            if old:
                self._assert_transition_version(
                    old, _int_field({"expected_version": expected_version}, "expected_version", minimum=1),
                    _op_id(supersedes_position), _optional_id(expected_source_id),
                )
            start = self._next(conn, job_id, scope)
            if start_source_id:
                start = self.repo.review_group_in_scope(start_source_id, job_id, scope, conn)
                if not start:
                    raise conflict("这张原图已离开当前筛选范围，请刷新列表。", source_id=start_source_id)
            start_id = start["id"] if start else None
            order = start["source_order"] if start else None
            view = "all" if start_output_id else None
            offset = 0
            if start_output_id:
                computed = self._output_offset(conn, start_id, start_output_id, "all")
                if computed is None:
                    raise conflict("当前结果已不可用，请刷新列表。", output_id=start_output_id)
                offset = computed
            now = utc_now()
            session_id = _stable_id(f"review-session/{job_id}")
            conn.execute(
                """
                INSERT INTO review_sessions(id, job_id, scope, break_type, current_source_id,
                    current_source_order, current_output_id, result_offset, result_view,
                    finished_at, created_at, updated_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(job_id) DO UPDATE SET scope=excluded.scope, version=review_sessions.version+1,
                    break_type=excluded.break_type, current_source_id=excluded.current_source_id,
                    current_source_order=excluded.current_source_order, current_output_id=excluded.current_output_id,
                    result_offset=excluded.result_offset, result_view=excluded.result_view, history_json='[]',
                    confirmed_source_id=NULL, confirmed_source_order=NULL, confirmed_decision=NULL,
                    confirmed_result_revision=NULL, confirmed_selection_version=NULL, confirmed_plan_version=NULL,
                    confirmed_at=NULL, round_selected=0, round_skipped=0, round_other=0,
                    finished_at=excluded.finished_at, updated_at=excluded.updated_at
                """,
                (session_id, job_id, scope, "IN_GROUP" if start else "AFTER_CONFIRMED",
                 start_id, order, start_output_id, offset, view, None if start else now, now, now),
            )
            self.repo._event(conn, job_id=job_id, entity_type="REVIEW", entity_id=session_id,
                             action="REVIEW_SESSION_STARTED", actor="user", payload={"scope": scope, "source_order": order})
            return self._session_payload(conn, job, self.repo.get_review_session(job_id, conn=conn))

    def _output_offset(self, conn: sqlite3.Connection, source_id, output_id, view, *, allow_purged=False):
        retention = RETENTION_AVAILABLE
        if allow_purged:
            retention = "NOT EXISTS (SELECT 1 FROM output_retention ret WHERE ret.output_id=o.id AND ret.state='CLEANING')"
        row = conn.execute(
            f"""
            SELECT d.draw_no, o.out_no
              FROM outputs o JOIN attempts a ON a.id=o.attempt_id JOIN draws d ON d.id=a.draw_id
             WHERE o.id=? AND d.source_id=? AND d.status='SUCCEEDED'
               AND d.accepted_attempt_id=a.id AND a.status='SUCCEEDED' AND o.health='VERIFIED' AND {retention}
               AND {REVIEW_OUTPUT_VIEWS[view]}
            """,
            (output_id, source_id),
        ).fetchone()
        if not row:
            return None
        return self.repo.count_outputs_before(
            source_id, draw_no=row["draw_no"], out_no=row["out_no"], review_view=view, conn=conn,
        )

    @staticmethod
    def _assert_session_version(session, expected_version):
        if session["version"] != expected_version:
            raise conflict("筛选会话已在其他页面更新，请读取最新进度。", current_session=_session_dto(session),
                           current_version=session["version"], expected_version=expected_version)

    def _assert_storage_epoch(self, conn, expected):
        if expected is not None and self.repo.review_change("", conn)[0] != expected:
            raise conflict("数据库已恢复，请读取最新筛选进度。")

    @classmethod
    def _assert_transition_version(cls, session, expected, supersedes, source_id):
        if (supersedes and source_id and session["current_source_id"] == source_id
                and session["version"] == expected + 1
                and session["position_op_version"] == session["version"]
                and session["position_op_id"] == supersedes):
            return
        cls._assert_session_version(session, expected)

    def _get_session(self, conn, session_id):
        session = self.repo.get_review_session_by_id(session_id, conn=conn)
        if not session:
            raise not_found("筛选会话不存在。", session_id=session_id)
        return session

    @staticmethod
    def _with_history(session, source_id, source_order):
        items = _history(session)
        if source_id and (not items or items[-1].get("source_id") != source_id):
            items.append({"source_id": source_id, "source_order": source_order})
        return json.dumps(items[-MAX_HISTORY:], ensure_ascii=False)

    def save_position(self, session_id: str, body: Mapping[str, Any]) -> dict[str, Any]:
        expected = _int_field(body, "expected_version", minimum=1)
        scope = body.get("scope")
        if scope is not None:
            _scope(scope)
        view = body.get("result_view")
        if view is not None:
            _result_view(view)
        offset = _int_field(body, "result_offset") if "result_offset" in body else 0
        op_id = _op_id(body.get("position_op_id"))
        request_hash = sha256_text(canonical_json(dict(body))) if op_id else None
        with self.service.write_lock, self.db.tx() as conn:
            self._assert_storage_epoch(conn, body.get("storage_epoch"))
            session = self._get_session(conn, session_id)
            if op_id and session["position_op_id"] == op_id and session["position_op_version"] == session["version"]:
                if session["position_op_hash"] != request_hash:
                    raise GachaError("IDEMPOTENCY_CONFLICT", "同一位置操作 ID 对应不同的浏览位置。")
                return {"session": _session_dto(session), "idempotent": True}
            self._assert_session_version(session, expected)
            job = self.service._job_or_404(session["job_id"], conn=conn)
            source_id = _optional_id(body.get("current_source_id")) or session["current_source_id"]
            target_scope = (
                scope if scope and (source_id != session["current_source_id"] or scope != session["scope"]) else "all"
            )
            if target_scope == "all":
                row = self.repo.get_source(source_id, conn=conn)
                if row and (row["job_id"] != job["id"] or row["status"] == SourceStatus.REMOVED_BY_USER):
                    row = None
            else:
                row = self.repo.review_group_in_scope(source_id, job["id"], target_scope, conn)
            if not row:
                raise conflict("目标原图已离开当前筛选范围或已移除，请读取最新进度。", source_id=source_id)
            output_id = _optional_id(body.get("current_output_id"))
            if output_id:
                computed = self._output_offset(conn, source_id, output_id, view or "all", allow_purged=True)
                if computed is None:
                    raise conflict("该结果已离开当前查看范围，请读取本组结果。", output_id=output_id)
                offset = computed
            history = session["history_json"]
            if source_id != session["current_source_id"]:
                history = self._with_history(session, session["current_source_id"], session["current_source_order"])
            if source_id != session["current_source_id"] or (scope is not None and scope != session["scope"]):
                op_id = request_hash = None
            conn.execute(
                """
                UPDATE review_sessions SET version=version+1, scope=COALESCE(?,scope), break_type='IN_GROUP',
                       current_source_id=?, current_source_order=?, current_output_id=?, result_offset=?,
                       result_view=?, history_json=?, finished_at=NULL, updated_at=?,
                       position_op_id=?, position_op_hash=?, position_op_version=?
                 WHERE id=? AND version=?
                """,
                (scope, source_id, row["source_order"], output_id, offset, view, history, utc_now(),
                 op_id, request_hash, expected + 1 if op_id else None, session_id, expected),
            )
            updated = self._get_session(conn, session_id)
            if body.get("lightweight") is True:
                return {"session": _session_dto(updated)}
            return {"idempotent": False, **self._session_payload(conn, job, updated)}

    def _record(self, conn, job, row, action, reason, now):
        source_id = row["id"]
        review_id = None
        if action in {"SELECTED", "SKIPPED"}:
            if action == "SKIPPED" and reason is None and row["last_decision"] == "SKIPPED":
                reason = row["review_reason"]
            result, selection, plan = row["result_revision"], row["selection_version"], job["plan_version"]
            review_id = _stable_id(f"review/{source_id}/{result}/{selection}/{plan}")
            conn.execute(
                """
                INSERT INTO source_reviews(id, source_id, result_revision, selection_version, plan_version,
                                           decision, reason, confirmed_at)
                VALUES (?,?,?,?,?,?,?,?)
                ON CONFLICT(source_id,result_revision,selection_version,plan_version)
                    DO UPDATE SET decision=excluded.decision, reason=excluded.reason, confirmed_at=excluded.confirmed_at
                """,
                (review_id, source_id, result, selection, plan, action, reason, now),
            )
            review_id = conn.execute(
                "SELECT id FROM source_reviews WHERE source_id=? AND result_revision=? AND selection_version=? AND plan_version=?",
                (source_id, result, selection, plan),
            ).fetchone()[0]
        if action != "NEXT":
            seen = row["result_revision"] if action in {"SELECTED", "ACK_NEW"} else None
            deferred = {"DEFER": 1, "RESTORE": 0}.get(action)
            conn.execute(
                """
                INSERT INTO source_review_state(source_id, review_id, seen_revision, deferred, version)
                VALUES (?,?,?,COALESCE(?,0),1)
                ON CONFLICT(source_id) DO UPDATE SET review_id=COALESCE(excluded.review_id,source_review_state.review_id),
                    seen_revision=COALESCE(excluded.seen_revision,source_review_state.seen_revision),
                    deferred=COALESCE(?,source_review_state.deferred), version=source_review_state.version+1
                """,
                (source_id, review_id, seen, deferred, deferred),
            )

    def confirm_source(self, source_id, decision, reason=None):
        # The existing per-source API uses the same state and locks as the workspace.
        if decision not in {"SELECTED", "SKIPPED"}:
            raise GachaError("BAD_REQUEST", "审核决定无效。")
        with self.service.write_lock, self.db.tx() as conn:
            row = self.repo.review_group(source_id, conn=conn)
            if not row:
                raise not_found("原图不存在。", source_id=source_id)
            job = self.service._job_or_404(row["job_id"], conn=conn)
            self.repo.assert_maintenance_free(job_id=job["id"], conn=conn)
            if row["status"] == SourceStatus.REMOVED_BY_USER or (decision == "SELECTED" and not row["selected_count"]):
                raise GachaError("STATE_CONFLICT", "本组无法确认保留，请检查可用结果和入选项。")
            self._record(conn, job, row, decision, reason, utc_now())
            # Older workspace clients do not send a source review version.
            conn.execute("UPDATE review_sessions SET version=version+1 WHERE job_id=?", (job["id"],))
            return {"source_id": source_id, "decision": decision, "result_revision": row["result_revision"],
                    "selection_version": row["selection_version"], "plan_version": job["plan_version"]}

    @staticmethod
    def _validate_decision(row, action):
        if action in {"SELECTED", "SKIPPED", "ACK_NEW"} and not row["available_count"]:
            raise GachaError("STATE_CONFLICT", "本组没有可用结果。")
        if row["deferred"] and action not in {"RESTORE", "NEXT"}:
            raise GachaError("STATE_CONFLICT", "请先恢复本组，再处理结果。")
        if action == "RESTORE" and not row["deferred"]:
            raise conflict("本组已恢复，请读取最新状态。")
        if action == "SELECTED" and not row["selected_count"]:
            raise GachaError("STATE_CONFLICT", "至少勾选一张可用结果，再确认本组。")
        if action == "ACK_NEW" and (
            not row["new_count"] or (
                row["review_decision"] is None and (row["selected_count"] or row["last_decision"] == "SELECTED")
            )
        ):
            raise GachaError("STATE_CONFLICT", "请检查新增结果和入选项，重新确认本组。")

    def decide_from_body(self, session_id: str, body: Mapping[str, Any], action_id: str) -> dict[str, Any]:
        source_id = body.get("source_id")
        action = body.get("decision")
        if not isinstance(source_id, str) or not source_id or not isinstance(action, str) or action not in DECISIONS:
            raise GachaError("BAD_REQUEST", "缺少原图或筛选决定无效。")
        if not isinstance(action_id, str) or not action_id.strip() or len(action_id) > 200:
            raise GachaError("BAD_REQUEST", "需要有效的动作 ID（Idempotency-Key）。")
        action_id = action_id.strip()
        expected = _int_field(body, "expected_session_version", minimum=1)
        versions = {
            f"expected_{key}": _int_field(body, f"expected_{key}")
            for key in ("result_revision", "selection_version", "plan_version")
        }
        if "expected_review_version" in body:
            versions["expected_review_version"] = _int_field(body, "expected_review_version")
        reason = body.get("reason")
        if reason is not None and (not isinstance(reason, str) or len(reason) > 500):
            raise GachaError("BAD_REQUEST", "原因最多 500 个字符。")
        supersedes = _op_id(body.get("supersedes_position_op_id"))
        hash_body = dict(versions, source_id=source_id, decision=action, expected_session_version=expected, reason=reason)
        if supersedes:
            hash_body["supersedes_position_op_id"] = supersedes
        request_hash = sha256_text(canonical_json(hash_body))
        with self.service.write_lock, self.db.tx() as conn:
            self._assert_storage_epoch(conn, body.get("storage_epoch"))
            session = self._get_session(conn, session_id)
            receipt = self.repo.get_review_action(session_id, action_id, conn=conn)
            if receipt:
                if receipt["request_hash"] != request_hash:
                    raise GachaError("IDEMPOTENCY_CONFLICT", "同一动作 ID 对应不同的筛选决定。")
                return {**json.loads(receipt["response_json"]), "idempotent": True}
            if session["version"] != expected:
                same = conn.execute(
                    "SELECT response_json FROM review_session_actions WHERE session_id=? AND request_hash=? LIMIT 1",
                    (session_id, request_hash),
                ).fetchone()
                if same:
                    payload = {**json.loads(same[0]), "idempotent": True}
                    self._store_receipt(conn, session, action_id, source_id, action, request_hash, payload)
                    return payload
            self._assert_transition_version(session, expected, supersedes, source_id)
            job = self.service._job_or_404(session["job_id"], conn=conn)
            self.repo.assert_maintenance_free(job_id=job["id"], conn=conn)
            row = self.repo.review_group_in_scope(source_id, job["id"], "all", conn)
            if not row or row["status"] != SourceStatus.ACTIVE:
                raise conflict("原图已不可用，请读取最新进度。", source_id=source_id)
            if action in {"SELECTED", "SKIPPED", "ACK_NEW"} and not row["available_count"]:
                self._validate_decision(row, action)
            if session["current_source_id"] == source_id and (
                session["break_type"] == "IN_GROUP" or source_id != session["confirmed_source_id"]
            ):
                target = row
            else:
                target = self._get_current(conn, job["id"], session) or self._next(
                    conn, job["id"], session["scope"],
                    session["current_source_order"] or session["confirmed_source_order"] or 0,
                )
            if not target or target["id"] != source_id:
                raise conflict("筛选会话当前指向另一组，请读取最新进度。", current_session=_session_dto(session))
            for key, label in (("result_revision", "结果"), ("selection_version", "候选勾选"), ("review_version", "筛选决定")):
                requested = versions.get(f"expected_{key}")
                if requested is not None and row[key] != requested:
                    raise conflict(f"本组{label}已变化，请读取最新状态后重新决定。", **{f"current_{key}": row[key]})
            self._validate_decision(row, action)
            now = utc_now()
            self._record(conn, job, row, action, reason, now)
            fault_point("R01")
            nxt = self._next(conn, job["id"], session["scope"], row["source_order"])
            state = self.repo.review_group(source_id, conn=conn)
            effective = state["review_decision"]
            conn.execute(
                """
                UPDATE review_sessions SET version=version+1, break_type='AFTER_CONFIRMED',
                    current_source_id=?, current_source_order=?, current_output_id=NULL, result_offset=0, result_view=NULL,
                    confirmed_source_id=?, confirmed_source_order=?, confirmed_decision=?, confirmed_result_revision=?,
                    confirmed_selection_version=?, confirmed_plan_version=?, confirmed_at=?, history_json=?,
                    round_selected=round_selected+?, round_skipped=round_skipped+?, round_other=round_other+?,
                    finished_at=?, updated_at=?
                WHERE id=? AND version=?
                """,
                ((nxt or row)["id"], (nxt or row)["source_order"], source_id, row["source_order"], effective,
                 row["result_revision"], row["selection_version"], job["plan_version"], now,
                 self._with_history(session, source_id, row["source_order"]),
                 action == "SELECTED", action == "SKIPPED", action in {"ACK_NEW", "DEFER", "RESTORE"},
                 None if nxt else now, now, session_id, session["version"]),
            )
            count, ids = self.repo.review_selected_outputs(source_id, conn=conn)
            updated = self._get_session(conn, session_id)
            if body.get("lightweight") is True:
                epoch, revision = self.repo.review_change(job["id"], conn)
                payload = {
                    "storage_epoch": epoch,
                    "data_version": revision,
                    "session": _session_dto(updated),
                    "job_id": job["id"],
                    "plan_version": job["plan_version"],
                    "resume": {
                        "mode": "NEXT_PENDING" if nxt else "FINISHED",
                        "reason": "after_confirmed" if nxt else "no_pending_after",
                        "source": _source_payload(nxt) if nxt else None,
                        "requeue_available": bool(not nxt and self._next(conn, job["id"], session["scope"])),
                        "next_after_order": nxt["source_order"] if nxt else None,
                    },
                }
            else:
                payload = self._session_payload(conn, job, updated)
            payload.update(
                review={"source_id": source_id, "decision": effective, "action": action, "confirmed_at": now,
                        "result_revision": row["result_revision"], "selection_version": row["selection_version"],
                        "plan_version": job["plan_version"], "selected_count": count, "selected_output_ids": ids},
                next={"mode": payload["resume"]["mode"], "source": payload["resume"]["source"]}, idempotent=False,
                decided_source=_source_payload(state),
            )
            self._store_receipt(conn, session, action_id, source_id, action, request_hash, payload)
            self.repo._event(
                conn, job_id=job["id"], entity_type="REVIEW", entity_id=session_id, related_id=source_id,
                action="REVIEW_GROUP_CONFIRMED" if action in {"SELECTED", "SKIPPED"} else "REVIEW_GROUP_ACTION",
                from_state=session["break_type"], to_state="AFTER_CONFIRMED", actor="user",
                payload={**payload["review"], "source_order": row["source_order"], "reason": reason},
            )
        fault_point("R02")
        return payload

    @staticmethod
    def _store_receipt(conn, session, action_id, source_id, action, request_hash, payload):
        session_id = session["id"]
        conn.execute(
            """
            INSERT INTO review_session_actions(id, session_id, job_id, action_id, kind, source_id, decision,
                                               request_hash, response_json, created_at)
            VALUES (?,?,?,?,'DECISION',?,?,?,?,?)
            """,
            (_stable_id(f"review-action/{session_id}/{action_id}"), session_id, session["job_id"], action_id,
             source_id, action, request_hash, canonical_json(payload), utc_now()),
        )

    def back(self, session_id: str, body: Mapping[str, Any]) -> dict[str, Any]:
        expected = _int_field(body, "expected_version", minimum=1)
        with self.service.write_lock, self.db.tx() as conn:
            self._assert_storage_epoch(conn, body.get("storage_epoch"))
            session = self._get_session(conn, session_id)
            self._assert_transition_version(
                session, expected, _op_id(body.get("supersedes_position_op_id")),
                _optional_id(body.get("expected_source_id")),
            )
            job = self.service._job_or_404(session["job_id"], conn=conn)
            history = _history(session)
            while history:
                item = history.pop()
                target = self.repo.review_group_in_scope(item.get("source_id"), job["id"], "all", conn)
                if target:
                    break
            else:
                raise GachaError("STATE_CONFLICT", "没有可返回的上一组。")
            conn.execute(
                """
                UPDATE review_sessions SET version=version+1, break_type='IN_GROUP', current_source_id=?,
                       current_source_order=?, current_output_id=NULL, result_offset=0, result_view=NULL,
                       history_json=?, finished_at=NULL, updated_at=?
                 WHERE id=? AND version=?
                """,
                (target["id"], target["source_order"], canonical_json(history), utc_now(), session_id, session["version"]),
            )
            return {"idempotent": False, **self._session_payload(conn, job, self._get_session(conn, session_id))}
