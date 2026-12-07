import os
from pathlib import Path
import shutil
import sqlite3
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from types import SimpleNamespace

from comfyui_gacha_master.backend.backups import BackupManager
from comfyui_gacha_master.backend.db import Database
from comfyui_gacha_master.backend.errors import GachaError
from comfyui_gacha_master.backend.repository import Repository
from comfyui_gacha_master.backend import schema as schema_module
from comfyui_gacha_master.backend.schema import (
    SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, current_schema_version, schema_checksum,
)
from comfyui_gacha_master.backend.util import sha256_file, utc_now


def make_v1(path: str) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    conn = sqlite3.connect(path)
    try:
        conn.executescript(SCHEMA_V1)
        conn.execute(
            "INSERT INTO schema_migrations(version, applied_at, checksum) VALUES (1, '2026-01-01T00:00:00Z', ?)",
            (schema_checksum(1),),
        )
        conn.execute(
            """
            INSERT INTO jobs(
                id, display_id, display_name, status, run_intent, protection_mode,
                workflow_ui_path, workflow_api_path, workflow_ui_sha256, workflow_api_sha256,
                bindings_json, warnings_json, plan_version, row_version, recovery_version,
                data_root, results_root, job_dir, result_dir, created_at, updated_at
            ) VALUES ('job-1','JOB-1','legacy','COMPLETED','STOPPED','snapshot',
                '/w/ui.json','/w/api.json','h1','h2','{}','[]',1,3,0,
                '/data','/results','/data/jobs/job-1','/results/JOB-1',
                '2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')
            """
        )
        conn.execute(
            """
            INSERT INTO sources(
                id, job_id, source_order, original_name, size, sha256, width, height,
                image_format, status, result_revision, selection_version, created_at
            ) VALUES ('src-1','job-1',1,'a.png',10,'sha',4,4,'PNG','ACTIVE',3,2,'2026-01-01T00:00:00Z')
            """
        )
        conn.commit()
    finally:
        conn.close()


class SchemaMigrationTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="gacha-schema-")
        self.addCleanup(lambda: shutil.rmtree(self.root, ignore_errors=True))
        self.db_path = os.path.join(self.root, "db", "gacha.sqlite3")

    def test_v1_database_is_upgraded_additively_without_touching_rows(self):
        make_v1(self.db_path)
        db = Database(self.db_path)
        db.open()
        try:
            self.assertEqual(db.schema_version, 6)
            self.assertIn("creation_progress", db.query_one(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='creation_progress'"
            )[0])
            self.assertIn("review_sessions", db.query_one(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='review_sessions'"
            )[0])
            self.assertIn("review_session_actions", db.query_one(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='review_session_actions'"
            )[0])
            job = db.query_one("SELECT * FROM jobs WHERE id='job-1'")
            self.assertEqual(job["status"], "COMPLETED")
            self.assertEqual(int(job["row_version"]), 3)
            source = db.query_one("SELECT * FROM sources WHERE id='src-1'")
            self.assertEqual(int(source["result_revision"]), 3)
            self.assertEqual(int(source["selection_version"]), 2)
            rows = db.query_all("SELECT version, checksum FROM schema_migrations ORDER BY version")
            self.assertEqual([int(row["version"]) for row in rows], [1, 2, 3, 4, 5, 6])
            self.assertEqual(rows[0]["checksum"], schema_checksum(1))
            self.assertEqual(rows[1]["checksum"], schema_checksum(2))
            self.assertEqual(rows[2]["checksum"], schema_checksum(3))
            self.assertEqual(rows[3]["checksum"], schema_checksum(4))
            self.assertEqual(rows[4]["checksum"], schema_checksum(5))
            self.assertEqual(rows[5]["checksum"], schema_checksum(6))
            self.assertEqual(current_schema_version(db._conn), 6)
        finally:
            db.close()

    def test_tampered_old_migration_checksum_refuses_to_start(self):
        make_v1(self.db_path)
        conn = sqlite3.connect(self.db_path)
        conn.execute("UPDATE schema_migrations SET checksum='deadbeef' WHERE version=1")
        conn.commit()
        conn.close()
        db = Database(self.db_path)
        with self.assertRaises(GachaError) as ctx:
            db.open()
        self.assertEqual(ctx.exception.code, "DB_READ_ONLY")

    def test_older_verified_backup_is_restored_then_migrated(self):
        old_backup = os.path.join(self.root, "old-backup.sqlite3")
        make_v1(old_backup)
        db = Database(self.db_path)
        db.open()
        try:
            repo = Repository(db)
            paths = SimpleNamespace(
                data_root=self.root,
                results_root=os.path.join(self.root, "results"),
                backups_root=os.path.join(self.root, "backups"),
                db_path=self.db_path,
            )
            manager = BackupManager(
                db=db,
                paths=paths,
                settings=SimpleNamespace(),
                repository=repo,
            )
            checksum, size = sha256_file(old_backup)
            with db.tx() as conn:
                conn.execute(
                    "INSERT INTO backups(id, path, db_version, schema_version, checksum, status, size, created_at) "
                    "VALUES ('old-backup', ?, 1, 1, ?, 'VERIFIED', ?, ?)",
                    (old_backup, checksum, size, utc_now()),
                )
            result = manager.restore("old-backup")
            self.assertEqual(result["schema_version"], 1)
            self.assertEqual(db.schema_version, 6)
            self.assertIsNotNone(db.query_one("SELECT id FROM jobs WHERE id='job-1'"))
            self.assertIsNotNone(
                db.query_one("SELECT name FROM sqlite_master WHERE name='creation_progress'")
            )
            self.assertIsNotNone(
                db.query_one("SELECT name FROM sqlite_master WHERE name='review_sessions'")
            )
        finally:
            db.close()

    def test_failed_v3_migration_rolls_back_without_half_tables(self):
        os.makedirs(os.path.dirname(self.db_path), exist_ok=True)
        conn = sqlite3.connect(self.db_path)
        try:
            conn.executescript(SCHEMA_V1)
            conn.execute(
                "INSERT INTO schema_migrations(version, applied_at, checksum) "
                "VALUES (1, '2026-01-01T00:00:00Z', ?)",
                (schema_checksum(1),),
            )
            conn.executescript(SCHEMA_V2)
            conn.execute(
                "INSERT INTO schema_migrations(version, applied_at, checksum) "
                "VALUES (2, '2026-01-01T00:00:00Z', ?)",
                (schema_checksum(2),),
            )
            conn.commit()
        finally:
            conn.close()
        original = schema_module.SCHEMA_SCRIPTS[3]
        schema_module.SCHEMA_SCRIPTS[3] = "CREATE TABLE review_sessions (broken"
        try:
            db = Database(self.db_path)
            with self.assertRaises(GachaError):
                db.open()
        finally:
            schema_module.SCHEMA_SCRIPTS[3] = original
        raw = sqlite3.connect(self.db_path)
        try:
            versions = [
                int(row[0])
                for row in raw.execute(
                    "SELECT version FROM schema_migrations ORDER BY version"
                )
            ]
            tables = {
                row[0]
                for row in raw.execute("SELECT name FROM sqlite_master WHERE type='table'")
            }
        finally:
            raw.close()
        self.assertEqual(versions, [1, 2])
        self.assertNotIn("review_sessions", tables)
        self.assertNotIn("review_session_actions", tables)
        # The untouched v2 database still migrates cleanly afterwards.
        db = Database(self.db_path)
        db.open()
        try:
            self.assertEqual(db.schema_version, 6)
        finally:
            db.close()

    def test_latest_schema_can_be_created_in_an_empty_database(self):
        db = Database(self.db_path)
        db.open()
        try:
            self.assertEqual(db.schema_version, 6)
            tables = {
                row[0]
                for row in db.query_all("SELECT name FROM sqlite_master WHERE type='table'")
            }
            self.assertTrue({
                "jobs", "sources", "draws", "outputs", "creation_progress",
                "review_sessions", "review_session_actions",
                "source_review_state",
                "output_retention", "cleanup_runs", "cleanup_items",
                "job_storage_state", "maintenance_state",
            } <= tables)
        finally:
            db.close()

    def test_v4_review_migration_uses_acceptance_order_and_preserves_bookmarks(self):
        make_v1(self.db_path)
        stamp = "2026-01-04T00:00:00Z"
        conn = sqlite3.connect(self.db_path)
        try:
            for version, script in ((2, SCHEMA_V2), (3, SCHEMA_V3), (4, SCHEMA_V4)):
                conn.executescript(script)
                conn.execute("INSERT INTO schema_migrations VALUES (?,?,?)", (version, stamp, schema_checksum(version)))
            conn.execute("UPDATE jobs SET plan_version=3 WHERE id='job-1'")
            for order in (2, 3):
                conn.execute(
                    "INSERT INTO sources(id, job_id, source_order, original_name, size, sha256, width, height, "
                    "image_format,status,result_revision,selection_version,created_at) "
                    "VALUES (?,'job-1',?,'legacy.png',10,'sha',4,4,'PNG','ACTIVE',1,1,?)",
                    (f"src-{order}", order, stamp),
                )
            for index, source, draw_no, kind in (
                (1, 1, 1, "INITIAL"), (2, 1, 3, "APPEND"), (3, 1, 2, "INITIAL"),
                (4, 2, 1, "INITIAL"), (5, 3, 1, "INITIAL"),
            ):
                block, draw, attempt, output = (f"{prefix}-{index}" for prefix in ("block", "draw", "attempt", "out"))
                conn.execute(
                    "INSERT INTO blocks(id,job_id,source_id,kind,priority,enqueue_seq,created_at) "
                    "VALUES (?,'job-1',?,?,1,?,?)", (block, f"src-{source}", kind, index, stamp),
                )
                conn.execute(
                    "INSERT INTO draws(id,job_id,source_id,block_id,draw_no,status,accepted_attempt_id,succeeded_at,created_at,updated_at) "
                    "VALUES (?,'job-1',?,?,?,'SUCCEEDED',?,?,?,?)", (draw, f"src-{source}", block, draw_no, attempt, stamp, stamp, stamp),
                )
                conn.execute(
                    "INSERT INTO attempts(id,draw_id,attempt_no,expected_prompt_id,boot_id,status,execution_hash,source_hash,attempt_dir,created_at,updated_at) "
                    "VALUES (?,?,1,?,'boot','SUCCEEDED','h','sha','/isolated',?,?)", (attempt, draw, attempt, stamp, stamp),
                )
                conn.execute(
                    "INSERT INTO outputs(id,attempt_id,out_no,rel_path,sha256,size,width,height,health,created_at) "
                    "VALUES (?,?,1,?,'sha',10,4,4,'VERIFIED',?)", (output, attempt, f"{output}.png", stamp),
                )
                conn.execute("INSERT INTO selections(output_id,selected,updated_at,version) VALUES (?,?,?,1)",
                             (output, index in (1, 5), stamp))
                conn.execute(
                    "INSERT INTO events(job_id,entity_type,entity_id,action,related_id,created_at) "
                    "VALUES ('job-1','DRAW',?,'DRAW_SUCCEEDED',?,?)", (draw, attempt, stamp),
                )
            conn.execute(
                "INSERT INTO source_reviews VALUES ('old-selected','src-1',2,2,2,'SELECTED',NULL,?)", (stamp,),
            )
            conn.execute(
                "INSERT INTO source_reviews VALUES ('old-skipped','src-2',1,0,1,'SKIPPED','later',?)", (stamp,),
            )
            conn.execute(
                "INSERT INTO review_sessions(id,job_id,scope,version,current_source_id,current_source_order,"
                "current_output_id,result_offset,created_at,updated_at) "
                "VALUES ('session','job-1','all',7,'src-1',1,'out-2',2,?,?)", (stamp, stamp),
            )
            conn.execute(
                "INSERT INTO review_session_actions VALUES "
                "('receipt','session','job-1','action','DECISION','src-2','SKIPPED','previous-hash','{}',?)", (stamp,),
            )
            conn.commit()
        finally:
            conn.close()
        db = Database(self.db_path)
        db.open()
        try:
            repo = Repository(db)
            self.assertEqual(repo.review_group("src-1")["review_decision"], "SELECTED")
            self.assertEqual(repo.review_group("src-2")["review_decision"], "SKIPPED")
            self.assertIsNone(repo.review_group("src-3")["review_decision"])
            self.assertEqual(repo.review_group("src-3")["selected_count"], 1)
            self.assertEqual([row["id"] for row in repo.list_outputs_for_source("src-1", review_view="new")], ["out-3"])
            session = repo.get_review_session("job-1")
            self.assertEqual((session["version"], session["scope"], session["current_output_id"]), (7, "all", "out-2"))
            self.assertEqual(repo.get_review_action("session", "action")["id"], "receipt")
            self.assertEqual(db.query_one("PRAGMA integrity_check")[0], "ok")
            self.assertEqual(db.query_all("PRAGMA foreign_key_check"), [])
            backups = list(Path(self.db_path).parent.glob("pre-schema-*.sqlite3"))
            self.assertEqual(len(backups), 1)
            with sqlite3.connect(backups[0]) as previous:
                self.assertEqual(current_schema_version(previous), 4)
        finally:
            db.close()


if __name__ == "__main__":
    unittest.main()
