import tempfile
import unittest
from pathlib import Path

from backend import analytics
from backend import database as db
from backend.config import settings
from backend.main import resolve_metrika_counter_id


class RetiredExperimentTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.original_database = settings.database_path
        self.original_analytics = settings.analytics_database_path
        object.__setattr__(settings, "database_path", Path(self.temp_dir.name) / "main.db")
        object.__setattr__(settings, "analytics_database_path", Path(self.temp_dir.name) / "analytics.db")
        db.init_db()
        analytics.init_db()

    def tearDown(self):
        db.set_current_chel_id("chel_test_default")
        object.__setattr__(settings, "database_path", self.original_database)
        object.__setattr__(settings, "analytics_database_path", self.original_analytics)
        self.temp_dir.cleanup()

    def test_all_users_stay_on_main_funnel_without_new_assignments(self):
        db.admin_update_experiment_settings({
            "enabled": True,
            "experiment_key": "legacy_marketer_test",
            "name": "Архивный тест",
            "marketer_percent": 100,
            "control_version": "main_v1",
            "marketer_version": "market_v1",
            "yandex_enabled": True,
            "yandex_goal_prefix": "legacy_test",
        })
        for index in range(5):
            chel_id = f"chel_main_only_{index}"
            db.ensure_user(chel_id, pending=True)
            db.set_current_chel_id(chel_id)
            assignment = db.current_experiment_assignment()
            self.assertFalse(assignment["enabled"])
            self.assertEqual(assignment["variant"], "off")
            self.assertEqual(assignment["marketer_percent"], 0)
            self.assertTrue(assignment["retired"])
        with db.connection() as conn:
            count = conn.execute("SELECT COUNT(*) FROM experiment_assignments").fetchone()[0]
        self.assertEqual(count, 0)

    def test_old_preview_links_are_ignored(self):
        for variant in ("control", "marketer"):
            assignment = db.experiment_preview_assignment(variant, "c")
            self.assertEqual(assignment["variant"], "off")
            self.assertFalse(assignment["enabled"])
            self.assertNotIn("preview", assignment)

    def test_historical_assignments_are_kept_as_archive(self):
        with db.connection() as conn:
            conn.execute(
                """INSERT INTO experiment_assignments
                   (experiment_key,chel_id,variant,version,assigned_at)
                   VALUES (?,?,?,?,?)""",
                ("legacy", "chel_legacy", "marketer", "market_v1", "2026-01-01T00:00:00+00:00"),
            )
            conn.commit()
        db.set_current_chel_id("chel_legacy")
        self.assertEqual(db.current_experiment_assignment()["variant"], "off")
        with db.connection() as conn:
            count = conn.execute(
                "SELECT COUNT(*) FROM experiment_assignments WHERE chel_id=?",
                ("chel_legacy",),
            ).fetchone()[0]
        self.assertEqual(count, 1)


class MetrikaCounterRoutingTests(unittest.TestCase):
    def test_every_legacy_variant_uses_main_counter(self):
        for variant in ("off", "control", "marketer", "unknown"):
            self.assertEqual(
                resolve_metrika_counter_id(variant, "111111", "222222"),
                "111111",
            )

    def test_missing_main_counter_returns_empty(self):
        self.assertEqual(resolve_metrika_counter_id("marketer", "", "222222"), "")


if __name__ == "__main__":
    unittest.main()
