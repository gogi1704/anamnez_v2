import json
import io
import os
import inspect
import re
import secrets
import tempfile
import unittest
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


_temp_dir = tempfile.TemporaryDirectory()
os.environ["DATABASE_PATH"] = str(Path(_temp_dir.name) / "test.db")
os.environ["ANALYTICS_DATABASE_PATH"] = str(Path(_temp_dir.name) / "analytics.db")

from backend import analytics
from backend import bitrix_payments  # noqa: E402
from backend import database as db  # noqa: E402
from backend import examination_schedule  # noqa: E402
from backend import telegram_feed, telegram_mtproto  # noqa: E402
from backend import weight_reminders  # noqa: E402
from backend import yookassa  # noqa: E402
from backend.ai_costs import usage_record  # noqa: E402
from backend.config import settings  # noqa: E402
from backend.lab_results import (  # noqa: E402
    LabResult, extract_urls, lab_result_documents, normalize_med_id,
)
from backend.lab_result_valuation import (  # noqa: E402
    estimate_catalog_value, extract_pdf_text, extract_pdf_text_with_ocr,
    recognized_analytes,
)
from backend.llm import LLMProviderError, LLMService  # noqa: E402
from backend.health_passport import build_health_passport_pdf  # noqa: E402
from backend.main import ConsiliumHandler, _fulfill_consultation_payment, _lab_result_analytics_event, _local_masterclass_test_url, _manager_lab_results_payload, _normalize_health_passport, _psychology_crisis_detected, _psychology_offer_url, _result_entry_can_start, admin_token_valid  # noqa: E402
from backend.orchestrator import ConversationOrchestrator  # noqa: E402
from backend.onboarding import (  # noqa: E402
    EXAMINATION_UPGRADE_PAIRS, TEST_CATALOG, effective_examination_price, online_examination_price, examination_recommendation_copy,
    featured_test_ids, gender_incompatible_test_ids, normalize_examination_selection, public_onboarding,
    recommend_test_ids, marketer_result_context,
)
from backend.prompts import ORCHESTRATOR_PROMPT, PROFILES  # noqa: E402
from backend.schemas import AgentResult, RouteDecision, normalize_context  # noqa: E402


class FakeLLM:
    def __init__(self):
        self.route_calls = []
        self.answer_calls = []
        self.interpret_calls = []
        self.compress_calls = []

    def route(self, history, context, conversation, attachments=None):
        self.route_calls.append({"history": history, "context": context, "conversation": dict(conversation)})
        active = conversation["active_agent"]
        target = "neurologist" if active == "manager" else active
        action = "handoff" if active != target else "continue"
        updated = normalize_context(context)
        updated.update({"current_topic": "головная боль", "topic_relation": "followup", "user_goal": "понять срочность"})
        updated["known_facts"] = ["Головная боль два дня"]
        return RouteDecision(action, target, "Тестовая контекстная маршрутизация", updated)

    def answer(self, agent_id, history, context, route_decision, conversation, attachments=None):
        self.answer_calls.append({"agent_id": agent_id, "route": route_decision, "context": context})
        return AgentResult(
            message=f"Ответ агента {agent_id}; сообщений в контексте: {len(history)}",
            next_action="respond", target_agent=None, handoff_reason="",
            urgency="routine", missing_information=[],
        )

    def synthesize_council(self, history, context, opinions, conversation):
        return "Общий вывод консилиума"

    def interpret_lab_results(self, profile, documents, *, scope_label):
        self.interpret_calls.append({
            "profile": dict(profile),
            "documents": [dict(item) for item in documents],
            "scope_label": scope_label,
        })
        return (
            "Общий вывод: результаты сопоставлены с анкетой.\n\n"
            "Отклонения: тестовая расшифровка."
        )

    def compress_conversation_context(self, history, *, previous_summary="", context=None):
        self.compress_calls.append({
            "history": list(history), "previous_summary": previous_summary,
            "context": dict(context or {}),
        })
        return '{"goal":"разобраться с жалобой","key_facts":["важный факт"],"important_preferences":[],"steps_and_results":[],"safety_and_handoffs":[],"unresolved":[]}'


class StickyHumanLLM(FakeLLM):
    """Имитирует модель, которая цепляется за старый запрос человека."""

    def route(self, history, context, conversation, attachments=None):
        self.route_calls.append({"history": history, "context": context, "conversation": dict(conversation)})
        return RouteDecision("human", "manager", "В истории есть старая просьба", normalize_context(context))


class SpecialistHandoffLLM(FakeLLM):
    def route(self, history, context, conversation, attachments=None):
        return RouteDecision("handoff", "therapist", "Нужна первичная оценка", normalize_context(context))

    def answer(self, agent_id, history, context, route_decision, conversation, attachments=None):
        self.answer_calls.append({"agent_id": agent_id, "route": route_decision})
        if agent_id == "therapist":
            return AgentResult(
                "Подключаю невролога.", "handoff", "neurologist",
                "Появились очаговые неврологические симптомы", "urgent", [],
            )
        return AgentResult("Ответ невролога", "respond", None, "", "urgent", [])


class QuestioningMedicalLLM(FakeLLM):
    def route(self, history, context, conversation, attachments=None):
        self.route_calls.append({"history": history, "context": context, "conversation": dict(conversation)})
        updated = normalize_context(context)
        updated.update({
            "current_topic": "кашель",
            "topic_relation": "new" if not context.get("current_topic") else "followup",
            "user_goal": "выяснить причину жалобы и срочность",
        })
        active = conversation["active_agent"]
        return RouteDecision(
            "handoff" if active == "manager" else "continue",
            "therapist" if active == "manager" else active,
            "Нужна последовательная оценка жалобы",
            updated,
        )

    def answer(self, agent_id, history, context, route_decision, conversation, attachments=None):
        self.answer_calls.append({"agent_id": agent_id, "conversation": dict(conversation)})
        if agent_id == "manager":
            return AgentResult(
                "Я собрал основные сведения и передам их специалисту без повторного опроса.",
                "respond", None, "", "routine", [],
            )
        return AgentResult(
            "Понял вас. Когда начался кашель? Есть ли температура? Появилась ли одышка?",
            "ask", None, "", "routine",
            ["Когда начался кашель?", "Есть ли температура?", "Появилась ли одышка?"],
        )


class EarlyHumanMedicalLLM(QuestioningMedicalLLM):
    def answer(self, agent_id, history, context, route_decision, conversation, attachments=None):
        if agent_id == "manager":
            return super().answer(agent_id, history, context, route_decision, conversation, attachments)
        medical_answers = [
            item for item in self.answer_calls if item["agent_id"] == "therapist"
        ]
        self.answer_calls.append({"agent_id": agent_id, "conversation": dict(conversation)})
        if medical_answers:
            return AgentResult(
                "Картина стала понятнее: жалоба не выглядит экстренной, но её стоит обсудить со специалистом.",
                "human", None, "Собраны необходимые сведения", "soon", [],
            )
        return AgentResult(
            "Уточню два момента. Когда началась жалоба? Становится ли хуже?",
            "ask", None, "", "routine",
            ["Когда началась жалоба?", "Становится ли хуже?"],
        )


class CouncilFocusLLM(FakeLLM):
    def __init__(self):
        super().__init__()
        self.council_calls = []

    def council_opinion(self, agent_id, history, context, conversation, focus, previous_opinions):
        self.council_calls.append({"agent": agent_id, "focus": focus, "previous": len(previous_opinions)})
        return AgentResult(
            f"Мой фокус: {focus}\nУникальная оценка агента {agent_id}.",
            "respond", None, "", "routine", [],
        )


class WeightControlLLM(FakeLLM):
    def __init__(self):
        super().__init__()
        self.weight_calls = []

    def weight_control_turn(self, history, profile, state, attachments=None):
        self.weight_calls.append({
            "history": history, "profile": dict(profile), "state": dict(state),
            "attachments": list(attachments or []),
        })
        assessment = dict(state["assessment"])
        assessment.update({
            "weight_change": "плюс 8 кг за год",
            "weight_gain_started": "около года назад",
            "goal": "понять причины и постепенно снизить вес",
            "target_weight_kg": 72,
            "eating_pattern": "основной объём еды вечером",
            "hunger_pattern": "сильный вечерний голод",
            "sleep": "около 6 часов",
            "stress": "высокий",
            "activity": "низкая",
            "previous_attempts": "ограничение сладкого",
        })
        photo_received = bool(attachments)
        awaiting_confirmation = bool(
            (state.get("analysis") or {}).get("awaiting_meal_confirmation")
        )
        if photo_received:
            message = (
                "## Что изображено на фото\n"
                "- гречка;\n- курица;\n- свежие овощи.\n\n"
                "**Всё верно? Что нужно исправить или добавить?**"
            )
            meal_draft = "Гречка, курица, свежие овощи"
            confirmation_required = True
            meal_event = "draft"
        elif awaiting_confirmation:
            message = (
                "## Что вижу\nГречка, курица и овощи.\n\n"
                "### Что можно улучшить\nДобавьте немного овощей."
            )
            meal_draft = "Гречка, курица, свежие овощи"
            confirmation_required = False
            meal_event = "confirmed"
        else:
            message = "**Анкета заполнена.** Можно переходить к дневнику питания."
            meal_draft = ""
            confirmation_required = False
            meal_event = "none"
        return {
            "stage": "analysis",
            "message": message,
            "risk_level": "routine",
            "risk_reason": "Срочных признаков не выявлено",
            "reminder_offer": "warmup",
            "missing_fields": [],
            "assessment": assessment,
            "analysis": {
                "summary": "Наиболее заметны сон и вечерний голод.",
                "criticality": "Срочных признаков не выявлено.",
                "factors": ["недостаток сна", "вечерний голод"],
                "connections": ["недостаток сна может усиливать аппетит"],
                "unknowns": [],
                "meal_draft": meal_draft,
                "awaiting_meal_confirmation": confirmation_required,
                "meal_event": meal_event,
            },
        }


class OrchestratorTests(unittest.TestCase):
    def test_pre_exam_reminder_is_isolated_from_questionnaire_and_persists_payment_selection(self):
        project_dir = Path(__file__).resolve().parents[1]
        script = (project_dir / "static" / "app.js").read_text(encoding="utf-8")

        self.assertIn("state.paymentReviewSource = 'pre_exam_reminder';", script)
        self.assertIn('data-onboarding-action="close-pre-exam-reminder">Закрыть', script)
        self.assertIn("async function closePreExamReminder()", script)
        self.assertIn("openMainApp({skipIntro:true, allowIncompleteOnboarding:true})", script)
        self.assertIn("async function persistPreExamReminderSelection()", script)
        self.assertIn("await persistPreExamReminderSelection();", script)
        reminder_actions = script.split("const selectionActions = reminderSelection", 1)[1].split(
            ": repeatedSelection", 1,
        )[0]
        self.assertNotIn('data-onboarding-action="exam-offer"', reminder_actions)
        self.assertNotIn('data-onboarding-action="review-exam-skip"', reminder_actions)

    @classmethod
    def setUpClass(cls):
        db.init_db()

    def test_dialogue_is_persisted_and_context_reused(self):
        fake = FakeLLM()
        service = ConversationOrchestrator(fake)
        first = service.process(None, "У меня второй день болит голова")
        second = service.process(first.conversation_id, "Сила примерно 7 из 10")

        saved = db.get_conversation(first.conversation_id)
        context = json.loads(saved["context_summary"])
        self.assertEqual(first.agent, "neurologist")
        self.assertEqual(second.agent, "neurologist")
        self.assertEqual(second.action, "continue")
        self.assertEqual(saved["active_agent"], "neurologist")
        self.assertEqual(context["current_topic"], "головная боль")
        self.assertEqual(len(db.list_messages(first.conversation_id)), 4)
        self.assertEqual(len(db.list_handoffs(first.conversation_id)), 1)
        self.assertEqual(fake.route_calls[1]["conversation"]["active_agent"], "neurologist")
        self.assertGreaterEqual(len(fake.route_calls[1]["history"]), 3)

    def test_masterclass_psychology_dialogue_stays_with_psychologist(self):
        fake = FakeLLM()
        conversation = db.create_conversation(
            "Психологическая поддержка",
            dialog_type="masterclass_psychology",
            pinned=True,
        )

        result = ConversationOrchestrator(fake).process(
            conversation["id"], "После мастер-класса хочу обсудить усталость",
        )

        self.assertEqual(result.agent, "psychologist")
        self.assertEqual(fake.answer_calls[-1]["agent_id"], "psychologist")
        self.assertEqual(fake.answer_calls[-1]["route"].action, "continue")
        session_status = fake.route_calls[-1]["conversation"]["_psychology_session_status"]
        self.assertFalse(session_status["free_available"])
        self.assertEqual(session_status["completed_count"], 0)
        self.assertEqual(session_status["remaining_paid"], 0)
        self.assertEqual(len(session_status["packages"]), 1)
        self.assertEqual(session_status["packages"][0]["sessions"], 1)
        self.assertEqual(session_status["packages"][0]["total_price_rub"], 3500)
        self.assertEqual(
            db.get_conversation(conversation["id"])["active_agent"],
            "psychologist",
        )

    def test_retry_reuses_last_unanswered_user_message(self):
        conversation = db.create_conversation("Повтор сообщения")
        original = db.add_message(
            conversation["id"], "user", "Сообщение после ошибки",
            metadata={"attachments": []},
        )

        result = ConversationOrchestrator(FakeLLM()).process(
            conversation["id"], "Сообщение после ошибки", retry=True,
        )
        messages = db.list_messages(conversation["id"])

        self.assertEqual(result.user_message["id"], original["id"])
        self.assertEqual(
            [item["content"] for item in messages if item["role"] == "user"],
            ["Сообщение после ошибки"],
        )

    def test_marketer_result_context_combines_signals_and_excludes_tumour_markers(self):
        available = {item["id"] for item in TEST_CATALOG}
        result = marketer_result_context({
            "sex": "female", "age": 47, "height_cm": 165, "weight_kg": 84,
            "fatigue": "yes", "blood_pressure": "high", "alcohol": "rarely",
            "joint_pain": "no", "notes": "",
        }, available)

        self.assertEqual(result["matched_rule_ids"], [1, 3, 4, 7])
        self.assertEqual(result["rule_test_ids"]["1"], ["fatigue_basic"])
        self.assertTrue({"ca125", "ca153", "ca199"}.isdisjoint(
            item for values in result["rule_test_ids"].values() for item in values
        ))

    def test_marketer_result_context_uses_free_text_then_prevention_fallback(self):
        available = {item["id"] for item in TEST_CATALOG}
        complaint = marketer_result_context({
            "sex": "female", "age": 30, "height_cm": 170, "weight_kg": 60,
            "fatigue": "no", "blood_pressure": "normal", "alcohol": "rarely",
            "joint_pain": "no", "notes": "Беспокоит кожа",
        }, available)
        prevention = marketer_result_context({
            "sex": "female", "age": 30, "height_cm": 170, "weight_kg": 60,
            "fatigue": "no", "blood_pressure": "normal", "alcohol": "rarely",
            "joint_pain": "no", "notes": "Нет жалоб",
        }, available)

        self.assertEqual(complaint["matched_rule_ids"], [9])
        self.assertEqual(prevention["matched_rule_ids"], [10])

    def test_marketer_result_context_uses_saved_body_map_symptoms_for_rule_nine(self):
        available = {item["id"] for item in TEST_CATALOG}
        result = marketer_result_context({
            "sex": "female", "age": 30, "height_cm": 170, "weight_kg": 60,
            "fatigue": "no", "blood_pressure": "normal", "alcohol": "rarely",
            "joint_pain": "no", "notes": "Нет жалоб",
        }, available, [{
            "region": "Левая нога", "symptom_type": "Боль",
            "notes": "Болит колено", "status": "active",
        }], TEST_CATALOG)

        self.assertEqual(result["matched_rule_ids"], [9])
        self.assertEqual(result["rule_test_ids"]["9"][0], "joints")
        self.assertEqual(
            result["rule_check_lines"]["9"],
            [
                "Мочевая кислота",
                "С-реактивный белок (СРБ)",
                "ревматоидный фактор (РФ)",
            ],
        )

    def test_marketer_result_rule_nine_ignores_resolved_body_map_symptoms(self):
        available = {item["id"] for item in TEST_CATALOG}
        result = marketer_result_context({
            "sex": "female", "age": 30, "height_cm": 170, "weight_kg": 60,
            "fatigue": "no", "blood_pressure": "normal", "alcohol": "rarely",
            "joint_pain": "no", "notes": "Нет жалоб",
        }, available, [{
            "region": "Голова", "symptom_type": "Боль", "status": "resolved",
        }], TEST_CATALOG)

        self.assertEqual(result["matched_rule_ids"], [10])

    def test_marketer_nested_assignment_is_retired(self):
        experiment_key = "test_marketer_bc"
        chel_ids = [f"chel_marketer_bc_{index}" for index in range(4)]
        try:
            with db.connection() as conn:
                conn.execute(
                    "DELETE FROM marketer_variant_assignments WHERE experiment_key=?",
                    (experiment_key,),
                )
                conn.commit()
            for chel_id in chel_ids:
                db.ensure_user(chel_id)
                token = db._current_chel_id.set(chel_id)
                try:
                    first = db.current_marketer_variant_assignment(experiment_key)
                    second = db.current_marketer_variant_assignment(experiment_key)
                finally:
                    db._current_chel_id.reset(token)
                self.assertEqual(first, second)
                self.assertEqual(first["marketer_variant"], "")
                self.assertTrue(first["retired"])
            with db.connection() as conn:
                count = conn.execute(
                    "SELECT COUNT(*) FROM marketer_variant_assignments WHERE experiment_key=?",
                    (experiment_key,),
                ).fetchone()[0]
            self.assertEqual(count, 0)
        finally:
            with db.connection() as conn:
                conn.execute(
                    "DELETE FROM marketer_variant_assignments WHERE experiment_key=?",
                    (experiment_key,),
                )
                conn.execute(
                    "DELETE FROM users WHERE chel_id LIKE 'chel_marketer_bc_%'",
                )
                conn.commit()

    def test_experiment_report_includes_selected_and_paid_amounts_by_variant(self):
        analytics.init_db()
        control_id = "chel_experiment_money_control"
        marketer_id = "chel_experiment_money_marketer"
        config = db.admin_experiment_settings()
        experiment_key = config["experiment_key"]
        assigned_at = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
        paid_at = datetime.now(timezone.utc).isoformat()
        for chel_id in (control_id, marketer_id):
            analytics.delete_user_data(chel_id)
            with db.connection() as conn:
                conn.execute("DELETE FROM users WHERE chel_id=?", (chel_id,))
                conn.commit()
            db.ensure_user(chel_id)
        try:
            with db.connection() as conn:
                conn.executemany(
                    """INSERT INTO experiment_assignments
                    (experiment_key,chel_id,variant,version,assigned_at)
                    VALUES (?,?,?,?,?)""",
                    (
                        (experiment_key, control_id, "control", config["control_version"], assigned_at),
                        (experiment_key, marketer_id, "marketer", config["marketer_version"], assigned_at),
                    ),
                )
                conn.executemany(
                    """INSERT INTO payment_orders
                    (id,chel_id,idempotence_key,selection_fingerprint,status,amount_kopecks,
                     items,paid,test,created_at,updated_at,paid_at)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (
                        ("experiment-money-control-order", control_id, "experiment-money-control-key", "control-fp", "succeeded", 225000, "[]", 1, 0, paid_at, paid_at, paid_at),
                        ("experiment-money-marketer-order", marketer_id, "experiment-money-marketer-key", "marketer-fp", "succeeded", 378000, "[]", 1, 0, paid_at, paid_at, paid_at),
                    ),
                )
                conn.commit()
            analytics.record_events(control_id, [
                {
                    "event_id": "experiment-money-control-old",
                    "session_id": "experiment-money-control-session",
                    "event_name": "examinations_selection_completed",
                    "properties": {"selected_count": 1, "total_price": 1000},
                },
                {
                    "event_id": "experiment-money-control-new",
                    "session_id": "experiment-money-control-session",
                    "event_name": "examinations_selection_completed",
                    "properties": {"selected_count": 2, "total_price": 2500},
                },
            ])
            analytics.record_events(marketer_id, [{
                "event_id": "experiment-money-marketer-selection",
                "session_id": "experiment-money-marketer-session",
                "event_name": "examinations_selection_completed",
                "properties": {"selected_count": 2, "total_price": 4200},
            }])
            with analytics.connection() as conn:
                conn.execute(
                    "UPDATE analytics_events SET received_at=? WHERE event_id=?",
                    ((datetime.now(timezone.utc) - timedelta(minutes=2)).isoformat(), "experiment-money-control-old"),
                )
                conn.execute(
                    "UPDATE analytics_events SET received_at=? WHERE event_id=?",
                    ((datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat(), "experiment-money-control-new"),
                )
                conn.commit()

            report = db.admin_experiment_report("all")
            variants = {item["variant"]: item for item in report["variants"]}
            self.assertEqual(variants["control"]["selected_amount_kopecks"], 250000)
            self.assertEqual(variants["control"]["online_paid_amount_kopecks"], 225000)
            self.assertEqual(variants["marketer"]["selected_amount_kopecks"], 420000)
            self.assertEqual(variants["marketer"]["online_paid_amount_kopecks"], 378000)
            control_stages = {item["key"]: item for item in variants["control"]["stages"]}
            marketer_stages = {item["key"]: item for item in variants["marketer"]["stages"]}
            self.assertEqual(control_stages["payment_success"]["users"], 1)
            self.assertEqual(marketer_stages["payment_success"]["users"], 1)
        finally:
            analytics.delete_user_data(control_id)
            analytics.delete_user_data(marketer_id)
            with db.connection() as conn:
                conn.execute("DELETE FROM users WHERE chel_id IN (?,?)", (control_id, marketer_id))
                conn.commit()

    def test_weight_control_dialog_is_pinned_unique_and_uses_profile(self):
        chel_id = "chel_weight_control_test"
        db.ensure_user(chel_id)
        db.set_current_chel_id(chel_id)
        try:
            db.save_profile({
                "age": 39, "sex": "female", "height_cm": 168,
                "weight_kg": 84, "conditions": ["гипертония"],
                "medications": ["тестовый препарат"],
            })
            first = db.create_or_get_weight_control_conversation()
            repeated = db.create_or_get_weight_control_conversation()
            db.create_conversation("Обычный диалог")

            self.assertEqual(first["id"], repeated["id"])
            self.assertEqual(first["title"], "Контроль питания")
            self.assertEqual(first["dialog_type"], "weight_control")
            self.assertEqual(first["pinned"], 1)
            self.assertEqual(db.list_conversations()[0]["id"], first["id"])
            self.assertIn("Готовы начать", db.list_messages(first["id"])[0]["content"])
            state = db.get_weight_control_state(first["id"])
            self.assertEqual(state["assessment"]["current_weight_kg"], 84)
            self.assertEqual(state["assessment"]["conditions"], ["гипертония"])
            self.assertFalse(db.weight_control_diary(first["id"])["program_started"])

            measured_today = datetime.now(db.MOSCOW_TZ).date()
            measured_yesterday = measured_today - timedelta(days=1)
            db.update_weight_control_body_measurements(first["id"], {
                "measured_on": measured_yesterday.isoformat(),
                "weight_kg": 83.4,
                "waist_cm": 93,
                "hips_cm": 109,
            })
            measurements = db.update_weight_control_body_measurements(first["id"], {
                "measured_on": measured_today.isoformat(),
                "weight_kg": 82.4,
                "waist_cm": 91,
                "hips_cm": 108.5,
                "chest_cm": 101,
                "thigh_cm": 61,
                "arm_cm": 32,
                "notes": "Одежда стала свободнее в талии",
            })
            self.assertEqual(measurements["height_cm"], 168)
            self.assertEqual(measurements["measurements"]["weight_kg"], 82.4)
            self.assertEqual(measurements["measurements"]["waist_cm"], 91.0)
            self.assertEqual(len(measurements["history"]), 2)
            self.assertEqual(
                measurements["history"][0]["changes_from_previous"]["weight_kg"],
                -1.0,
            )
            self.assertEqual(measurements["history"][0]["measured_on"], measured_today.isoformat())
            measurements = db.update_weight_control_body_measurements(first["id"], {
                "measured_on": measured_today.isoformat(), "waist_cm": 90,
            })
            self.assertEqual(len(measurements["history"]), 2)
            self.assertEqual(measurements["measurements"]["weight_kg"], 82.4)
            self.assertEqual(measurements["measurements"]["waist_cm"], 90.0)
            self.assertEqual(
                measurements["history"][0]["changes_from_previous"]["waist_cm"],
                -3.0,
            )
            self.assertEqual(
                db.get_weight_control_state(first["id"])["body_measurements"]["notes"],
                "Одежда стала свободнее в талии",
            )
            self.assertEqual(
                len(db.get_weight_control_state(first["id"])["body_measurements"]["history"]),
                2,
            )
            with self.assertRaisesRegex(ValueError, "Обхват талии"):
                db.update_weight_control_body_measurements(first["id"], {
                    "measured_on": measured_today.isoformat(), "waist_cm": 10,
                })
            with self.assertRaisesRegex(ValueError, "будущую дату"):
                db.update_weight_control_body_measurements(first["id"], {
                    "measured_on": (measured_today + timedelta(days=1)).isoformat(),
                    "weight_kg": 82,
                })

            fake = WeightControlLLM()
            response = ConversationOrchestrator(fake).process(
                first["id"], "Да, готова. За год набрала около восьми килограммов.",
            )
            saved = db.get_weight_control_state(first["id"])
            self.assertEqual(response.agent, "manager")
            self.assertEqual(response.action, "continue")
            self.assertEqual(response.assistant_message["metadata"]["action"], "weight_messenger_link")
            self.assertTrue(response.assistant_message["metadata"]["weight_messenger_dismiss"])
            self.assertIn("Привязать Telegram или MAX", response.assistant_message["metadata"]["action_label"])
            self.assertEqual(
                response.assistant_message["metadata"]["weight_messenger_label"],
                "Привязать Telegram или MAX",
            )
            self.assertIn("контроль питания по дневнику", response.assistant_message["content"])
            self.assertIn("фотографию еды", response.assistant_message["content"])
            self.assertIn("### Возможности этого чата", response.assistant_message["content"])
            self.assertIn("**«Контроль веса»**", response.assistant_message["content"])
            self.assertIn("**«Время питания»**", response.assistant_message["content"])
            self.assertIn("**«Параметры тела»**", response.assistant_message["content"])
            self.assertIn("**«Анализ питания»**", response.assistant_message["content"])
            self.assertEqual(saved["stage"], "analysis")
            self.assertTrue(db.weight_control_diary(first["id"])["program_started"])
            self.assertIn("недостаток сна", saved["analysis"]["factors"])
            self.assertEqual(fake.weight_calls[0]["profile"]["height_cm"], 168)
            self.assertEqual(
                fake.weight_calls[0]["state"]["body_measurements"]["waist_cm"],
                90.0,
            )
            self.assertEqual(
                fake.weight_calls[0]["state"]["messenger_access"]["linked_providers"],
                [],
            )
            reminders = db.list_weight_control_reminders(first["id"])["reminders"]
            self.assertEqual(
                [(item["title"], item["time_local"]) for item in reminders],
                [
                    ("Завтрак", "09:00"),
                    ("Обновить параметры тела", "10:00"),
                    ("Обед", "13:00"),
                    ("Ужин", "19:00"),
                ],
            )
            body_reminder = next(
                item for item in reminders if item["reminder_type"] == "body_measurement"
            )
            self.assertEqual(body_reminder["interval_days"], 5)

            meal = ConversationOrchestrator(fake).process(
                first["id"], "Сегодня была гречка с курицей и овощами.",
                [{"name": "meal.jpg", "type": "image/jpeg", "data_url": "data:image/jpeg;base64,AA=="}],
            )
            self.assertIn("Что изображено на фото", meal.assistant_message["content"])
            self.assertIn("Всё верно", meal.assistant_message["content"])
            self.assertEqual(
                meal.assistant_message["metadata"]["action"],
                "weight_meal_confirmation",
            )
            self.assertEqual(fake.weight_calls[1]["state"]["stage"], "analysis")
            self.assertEqual(fake.weight_calls[1]["attachments"][0]["name"], "meal.jpg")

            confirmed = ConversationOrchestrator(fake).process(
                first["id"], "Всё верно, можно анализировать.",
            )
            self.assertIn("Что можно улучшить", confirmed.assistant_message["content"])
            self.assertFalse(
                db.get_weight_control_state(first["id"])["analysis"]["awaiting_meal_confirmation"]
            )
            diary = db.weight_control_diary(first["id"])
            self.assertEqual(diary["meal_count"], 1)
            self.assertEqual(diary["days"][0]["meals"][0]["status"], "confirmed")
            self.assertIn("Гречка", diary["days"][0]["meals"][0]["description"])

            # Existing analysis-stage dialogs created before this feature must
            # receive the two-week explanation and messenger CTA on the next turn.
            with db.connection() as conn:
                conn.execute(
                    """UPDATE weight_control_states
                    SET onboarding_shown_at=NULL,messenger_prompt_last_shown_on=NULL
                    WHERE conversation_id=?""",
                    (first["id"],),
                )
                conn.commit()
            existing_dialog = ConversationOrchestrator(fake).process(
                first["id"], "Добавлю ещё один приём пищи позже.",
            )
            self.assertIn("Следующие **14 дней**", existing_dialog.assistant_message["content"])
            self.assertTrue(existing_dialog.assistant_message["metadata"]["weight_messenger_link"])
            self.assertEqual(
                existing_dialog.assistant_message["metadata"]["action"],
                "weight_messenger_link",
            )
        finally:
            with db.connection() as conn:
                conn.execute("DELETE FROM users WHERE chel_id=?", (chel_id,))
                conn.commit()
            db.set_current_chel_id("chel_test_default")

    def test_weight_control_personality_is_scoped_validated_and_used_in_prompt(self):
        owner_id = "chel_weight_personality_owner"
        stranger_id = "chel_weight_personality_stranger"
        db.ensure_user(owner_id)
        db.ensure_user(stranger_id)
        db.set_current_chel_id(owner_id)
        try:
            conversation = db.create_or_get_weight_control_conversation()
            self.assertEqual(db.weight_control_personality(conversation["id"]), {
                "conversation_id": conversation["id"],
                "personality_mode": "balanced",
                "address_mode": "formal",
                "use_emoji": False,
            })

            updated = db.update_weight_control_personality(
                conversation["id"], personality_mode="friendly",
                address_mode="informal", use_emoji=True,
            )
            self.assertEqual(updated["personality_mode"], "friendly")
            self.assertEqual(updated["address_mode"], "informal")
            self.assertTrue(updated["use_emoji"])
            state = db.get_weight_control_state(conversation["id"])
            prompt = LLMService._weight_control_personality_prompt(state)
            self.assertIn("Дружелюбный", prompt)
            self.assertIn("на «ты»", prompt)
            self.assertIn("не более одного", prompt)
            self.assertIn("приоритет", prompt)

            with self.assertRaisesRegex(ValueError, "Выберите характер"):
                db.update_weight_control_personality(
                    conversation["id"], personality_mode="angry",
                    address_mode="informal", use_emoji=True,
                )
            with self.assertRaisesRegex(ValueError, "Выберите обращение"):
                db.update_weight_control_personality(
                    conversation["id"], personality_mode="strict",
                    address_mode="casual", use_emoji=False,
                )
            with self.assertRaisesRegex(ValueError, "эмодзи"):
                db.update_weight_control_personality(
                    conversation["id"], personality_mode="strict",
                    address_mode="formal", use_emoji=1,
                )

            db.set_current_chel_id(stranger_id)
            with self.assertRaisesRegex(ValueError, "не найден"):
                db.weight_control_personality(conversation["id"])
            with self.assertRaisesRegex(ValueError, "не найден"):
                db.update_weight_control_personality(
                    conversation["id"], personality_mode="strict",
                    address_mode="formal", use_emoji=False,
                )
        finally:
            with db.connection() as conn:
                conn.execute(
                    "DELETE FROM users WHERE chel_id IN (?,?)",
                    (owner_id, stranger_id),
                )
                conn.commit()
            db.set_current_chel_id("chel_test_default")

    def test_weight_messenger_offer_is_daily_and_can_be_disabled(self):
        chel_id = "chel_weight_daily_messenger_offer"
        db.ensure_user(chel_id)
        db.set_current_chel_id(chel_id)
        try:
            conversation = db.create_or_get_weight_control_conversation()
            db.save_weight_control_state(
                conversation["id"], stage="analysis", assessment={}, analysis={},
                risk_level="routine",
            )
            db.ensure_weight_control_program(conversation["id"])
            db.mark_weight_control_onboarding_shown(conversation["id"])
            self.assertTrue(db.weight_messenger_prompt_offer_due(conversation["id"]))

            first = ConversationOrchestrator(WeightControlLLM()).process(
                conversation["id"], "На завтрак была каша",
            )
            self.assertTrue(first.assistant_message["metadata"]["weight_messenger_link"])
            self.assertTrue(first.assistant_message["metadata"]["weight_messenger_dismiss"])
            self.assertFalse(db.weight_messenger_prompt_offer_due(conversation["id"]))

            with db.connection() as conn:
                conn.execute(
                    """UPDATE weight_control_states
                    SET messenger_prompt_last_shown_on=? WHERE conversation_id=?""",
                    ((datetime.now(db.MOSCOW_TZ).date() - timedelta(days=1)).isoformat(), conversation["id"]),
                )
                conn.commit()
            self.assertTrue(db.weight_messenger_prompt_offer_due(conversation["id"]))
            db.dismiss_weight_messenger_prompt(conversation["id"])
            self.assertFalse(db.weight_messenger_prompt_offer_due(conversation["id"]))
        finally:
            with db.connection() as conn:
                conn.execute("DELETE FROM users WHERE chel_id=?", (chel_id,))
                conn.commit()
            db.set_current_chel_id("chel_test_default")

    def test_weight_body_prompt_goal_and_five_day_reminder(self):
        chel_id = "chel_weight_body_prompt_test"
        db.ensure_user(chel_id)
        db.set_current_chel_id(chel_id)
        try:
            db.save_profile({
                "age": 35, "sex": "female", "height_cm": 170,
                "weight_kg": 84,
            })
            conversation = db.create_or_get_weight_control_conversation()
            response = ConversationOrchestrator(WeightControlLLM()).process(
                conversation["id"], "Хочу снизить вес до 72 килограммов.",
            )
            metadata = response.assistant_message["metadata"]
            self.assertTrue(metadata["weight_body_prompt"])
            self.assertTrue(metadata["weight_body_remind_later"])
            self.assertIn("Зафиксируем отправную точку", response.assistant_message["content"])

            measurements = db.weight_control_body_measurements(conversation["id"])
            self.assertEqual(measurements["goal"]["target_weight_kg"], 72.0)
            self.assertEqual(measurements["goal"]["progress_percent"], 0.0)
            reminders = db.list_weight_control_reminders(conversation["id"])["reminders"]
            body_reminder = next(
                item for item in reminders if item["reminder_type"] == "body_measurement"
            )
            self.assertEqual(body_reminder["interval_days"], 5)
            with db.connection() as conn:
                due = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()
                conn.execute(
                    "UPDATE weight_control_reminders SET next_run_at=? WHERE id=?",
                    (due, body_reminder["id"]),
                )
                conn.commit()
            self.assertEqual(db.dispatch_due_weight_control_reminders("https://example.test"), 1)
            reminder_message = db.list_messages(conversation["id"])[-1]
            self.assertTrue(reminder_message["metadata"]["weight_body_prompt"])
            refreshed = next(
                item for item in db.list_weight_control_reminders(conversation["id"])["reminders"]
                if item["reminder_type"] == "body_measurement"
            )
            next_run = datetime.fromisoformat(refreshed["next_run_at"])
            self.assertGreater(next_run, datetime.now(timezone.utc) + timedelta(days=4))

            snoozed = db.snooze_weight_body_prompt(conversation["id"])
            self.assertEqual(snoozed["status"], "scheduled")
            self.assertTrue(any(
                item["reminder_type"] == "body_prompt_once" and item["enabled"]
                for item in db.list_weight_control_reminders(conversation["id"])["reminders"]
            ))
            today = datetime.now(db.MOSCOW_TZ).date().isoformat()
            updated = db.update_weight_control_body_measurements(conversation["id"], {
                "measured_on": today, "weight_kg": 80, "waist_cm": 88,
            })
            self.assertAlmostEqual(updated["goal"]["progress_percent"], 33.3, places=1)
            self.assertFalse(any(
                item["reminder_type"] == "body_prompt_once"
                for item in db.list_weight_control_reminders(conversation["id"])["reminders"]
            ))
            self.assertEqual(
                db.snooze_weight_body_prompt(conversation["id"])["status"],
                "already_completed",
            )
        finally:
            with db.connection() as conn:
                conn.execute("DELETE FROM users WHERE chel_id=?", (chel_id,))
                conn.commit()
            db.set_current_chel_id("chel_test_default")

    def test_weight_control_completion_notifies_and_analysis_requires_user_click(self):
        chel_id = "chel_weight_conclusion_test"
        manager = db.admin_create_staff(
            "Менеджер марафона", "weight.finish.manager", "123456",
            notify_new_requests=True,
        )
        manager_token = db.create_staff_messenger_token(manager["id"], "telegram")
        db.bind_staff_messenger(
            manager_token["token"], "telegram", "881122", "881122",
        )
        db.ensure_user(chel_id)
        db.set_current_chel_id(chel_id)
        try:
            conversation = db.create_or_get_weight_control_conversation()
            program = db.ensure_weight_control_program(conversation["id"])
            self.assertTrue(program["started_at"])
            today = datetime.now(db.MOSCOW_TZ).date().isoformat()
            for meal_number in range(20):
                db.create_weight_control_diary_meal(
                    conversation["id"], entry_date=today,
                    description=f"Подтверждённый приём пищи {meal_number + 1}",
                )
            with db.connection() as conn:
                past = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()
                conn.execute(
                    "UPDATE weight_control_states SET program_ends_at=? WHERE conversation_id=?",
                    (past, conversation["id"]),
                )
                conn.execute(
                    """INSERT INTO external_identities
                    (provider,provider_user_id,chat_id,chel_id,access_status,created_at,last_login_at)
                    VALUES ('telegram','771155','771155',?,'active',?,?)""",
                    (chel_id, db.utc_now(), db.utc_now()),
                )
                conn.commit()

            conclusion = "## Итоги двух недель\n\nРацион проанализирован."
            with patch.object(
                weight_reminders.llm_service,
                "weight_control_conclusion",
                return_value=conclusion,
            ) as generate:
                self.assertEqual(weight_reminders.dispatch_due_conclusions(), 1)
                self.assertEqual(weight_reminders.dispatch_due_conclusions(), 0)
                generate.assert_not_called()
                self.assertEqual(
                    db.dispatch_due_weight_control_reminders("https://example.test"), 1,
                )
                result = weight_reminders.generate_conclusion_now(conversation["id"])

            generate.assert_called_once()
            self.assertEqual(result["status"], "ready")
            messages = db.list_messages(conversation["id"])
            self.assertEqual(messages[-1]["content"], conclusion)
            self.assertEqual(
                messages[-1]["metadata"]["action"], "weight_program_conclusion",
            )
            self.assertTrue(db.weight_control_diary(conversation["id"])["conclusion_ready"])
            user_notice = next(
                item for item in db.claim_weight_reminder_notifications("telegram")
                if item["payload"].get("kind") == "weight_program_completed"
            )
            self.assertEqual(user_notice["recipient_id"], "771155")
            self.assertEqual(user_notice["payload"]["action_label"], "Получить анализ питания")
            self.assertIn(
                f"conversation={conversation['id']}&weight_diary=1",
                user_notice["payload"]["action_url"],
            )
            manager_notice = next(
                item for item in db.claim_manager_notifications("telegram")
                if item["conversation_id"] == conversation["id"]
            )
            self.assertEqual(manager_notice["event_type"], "weight_program_completed")
            self.assertEqual(manager_notice["recipient_id"], "881122")
            self.assertIn("manager?conversation=", manager_notice["payload"]["action_url"])
        finally:
            with db.connection() as conn:
                conn.execute("DELETE FROM users WHERE chel_id=?", (chel_id,))
                conn.commit()
            db.set_current_chel_id("chel_test_default")
            db.admin_delete_staff(manager["id"])

    def test_weight_diary_allows_past_entries_but_rejects_future_days(self):
        chel_id = "chel_weight_manual_diary_test"
        db.ensure_user(chel_id)
        db.set_current_chel_id(chel_id)
        try:
            conversation = db.create_or_get_weight_control_conversation()
            db.ensure_weight_control_program(conversation["id"])
            started = datetime.now(timezone.utc) - timedelta(days=2)
            with db.connection() as conn:
                conn.execute(
                    """UPDATE weight_control_states
                    SET program_started_at=?,program_ends_at=? WHERE conversation_id=?""",
                    (
                        started.isoformat(), (started + timedelta(days=14)).isoformat(),
                        conversation["id"],
                    ),
                )
                conn.commit()
            past_date = started.astimezone(db.MOSCOW_TZ).date().isoformat()
            entry = db.create_weight_control_diary_meal(
                conversation["id"], entry_date=past_date,
                description="Овсяная каша и яблоко",
            )
            self.assertEqual(entry["entry_date"], past_date)
            updated = db.update_weight_control_diary_meal(
                entry["id"], description="Овсяная каша, яблоко и чай",
            )
            self.assertIn("чай", updated["description"])
            diary = db.weight_control_diary(conversation["id"])
            self.assertEqual(diary["meal_count"], 1)
            self.assertEqual(diary["days"][0]["meals"][0]["source_type"], "manual")
            future_date = (datetime.now(db.MOSCOW_TZ).date() + timedelta(days=1)).isoformat()
            with self.assertRaisesRegex(ValueError, "Будущие дни"):
                db.create_weight_control_diary_meal(
                    conversation["id"], entry_date=future_date,
                    description="Будущий ужин",
                )
            self.assertTrue(db.delete_weight_control_diary_meal(entry["id"]))
            self.assertEqual(db.weight_control_diary(conversation["id"])["meal_count"], 0)
        finally:
            with db.connection() as conn:
                conn.execute("DELETE FROM users WHERE chel_id=?", (chel_id,))
                conn.commit()
            db.set_current_chel_id("chel_test_default")

    def test_weight_program_below_twenty_entries_has_no_analysis_or_notification(self):
        chel_id = "chel_weight_unused_completion"
        db.ensure_user(chel_id)
        db.set_current_chel_id(chel_id)
        try:
            conversation = db.create_or_get_weight_control_conversation()
            db.ensure_weight_control_program(conversation["id"])
            today = datetime.now(db.MOSCOW_TZ).date().isoformat()
            for meal_number in range(19):
                db.create_weight_control_diary_meal(
                    conversation["id"], entry_date=today,
                    description=f"Подтверждённый приём пищи {meal_number + 1}",
                )
            with db.connection() as conn:
                conn.execute(
                    "UPDATE weight_control_states SET program_ends_at=? WHERE conversation_id=?",
                    ((datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat(), conversation["id"]),
                )
                conn.commit()
            self.assertEqual(db.queue_due_weight_control_completions("https://example.test"), 0)
            diary = db.weight_control_diary(conversation["id"])
            self.assertTrue(diary["completed"])
            self.assertFalse(diary["analysis_available"])
            self.assertEqual(diary["meal_count"], 19)
            self.assertEqual(diary["analysis_minimum_meals"], 20)
            self.assertEqual(diary["analysis_missing_meals"], 1)
            with self.assertRaisesRegex(ValueError, "не менее 20 подтверждённых"):
                db.begin_weight_control_conclusion(conversation["id"])
        finally:
            with db.connection() as conn:
                conn.execute("DELETE FROM users WHERE chel_id=?", (chel_id,))
                conn.commit()
            db.set_current_chel_id("chel_test_default")

    def test_weight_analysis_button_and_completion_deep_link_are_wired(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        styles = (project_root / "static" / "styles.css").read_text(encoding="utf-8")
        self.assertIn('id="weightDiaryAnalysisButton"', index)
        self.assertIn("Анализ питания", index)
        self.assertIn("/api/weight-control/conclusion", script)
        self.assertIn("weight_diary", script)
        self.assertIn("weight_program_conclusion", script)
        self.assertIn("data-weight-diary-open", script)
        self.assertIn(".weight-conclusion-card", styles)

    def test_weight_photo_is_saved_without_technical_error_when_ai_is_unavailable(self):
        class UnavailableWeightLLM(WeightControlLLM):
            def weight_control_turn(self, history, profile, state, attachments=None):
                raise LLMProviderError("[WinError 10013] test")

        chel_id = "chel_weight_photo_fallback_test"
        db.ensure_user(chel_id)
        db.set_current_chel_id(chel_id)
        try:
            conversation = db.create_or_get_weight_control_conversation()
            db.save_weight_control_state(
                conversation["id"], stage="analysis", assessment={}, analysis={},
                risk_level="routine",
            )
            db.ensure_weight_control_program(conversation["id"])
            db.mark_weight_control_onboarding_shown(conversation["id"])
            result = ConversationOrchestrator(UnavailableWeightLLM()).process(
                conversation["id"], "",
                [{
                    "name": "meal.jpg", "type": "image/jpeg",
                    "data_url": "data:image/jpeg;base64,AA==",
                    "thumbnail_url": "data:image/jpeg;base64,AA==",
                }],
            )
            self.assertEqual(result.user_message["content"], "")
            self.assertEqual(
                result.user_message["metadata"]["attachments"][0]["thumbnail_url"],
                "data:image/jpeg;base64,AA==",
            )
            self.assertIn("Фото сохранено", result.assistant_message["content"])
            self.assertNotIn("WinError", result.assistant_message["content"])
            self.assertTrue(
                result.assistant_message["metadata"]["weight_entry_saved_without_analysis"]
            )
            diary = db.weight_control_diary(conversation["id"])
            self.assertEqual(diary["days"][0]["meals"][0]["source_type"], "photo")
            self.assertEqual(diary["days"][0]["meals"][0]["status"], "pending")
        finally:
            with db.connection() as conn:
                conn.execute("DELETE FROM users WHERE chel_id=?", (chel_id,))
                conn.commit()
            db.set_current_chel_id("chel_test_default")

    def test_weight_control_reminder_reaches_chat_and_linked_messenger(self):
        chel_id = "chel_weight_reminder_test"
        db.ensure_user(chel_id)
        db.set_current_chel_id(chel_id)
        try:
            conversation = db.create_or_get_weight_control_conversation()
            with db.connection() as conn:
                now = db.utc_now()
                conn.execute(
                    """INSERT INTO external_identities
                    (provider,provider_user_id,chat_id,chel_id,access_status,created_at,last_login_at)
                    VALUES ('telegram','12345','',?,'active',?,?)""",
                    (chel_id, now, now),
                )
                conn.execute(
                    """INSERT INTO external_identities
                    (provider,provider_user_id,chat_id,chel_id,access_status,created_at,last_login_at)
                    VALUES ('max','67890','700001',?,'active',?,?)""",
                    (chel_id, now, now),
                )
                conn.commit()
            reminder = db.create_weight_control_reminder(
                conversation["id"], reminder_type="warmup", title="Разминка",
                message="Пора немного подвигаться.", time_local="09:00",
                weekdays=[1, 2, 3, 4, 5, 6, 7],
            )
            updated = db.update_weight_control_reminder(
                reminder["id"], reminder_type="meal", title="Разминка",
                message="Пора немного подвигаться.", time_local="10:30",
                weekdays=[1, 3, 5],
            )
            self.assertEqual(updated["time_local"], "10:30")
            self.assertEqual(updated["weekdays"], [1, 3, 5])
            self.assertEqual(updated["reminder_type"], "meal")
            self.assertFalse(
                db.update_weight_control_reminder_status(reminder["id"], False)["enabled"]
            )
            self.assertFalse(
                next(
                    item for item in db.list_weight_control_reminders(conversation["id"])["reminders"]
                    if item["id"] == reminder["id"]
                )["enabled"]
            )
            self.assertTrue(
                db.update_weight_control_reminder_status(reminder["id"], True)["enabled"]
            )
            with db.connection() as conn:
                conn.execute(
                    "UPDATE weight_control_reminders SET next_run_at=? WHERE id=?",
                    ((datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat(), reminder["id"]),
                )
                conn.commit()

            self.assertEqual(db.dispatch_due_weight_control_reminders("https://example.test"), 1)
            last_message = db.list_messages(conversation["id"])[-1]
            self.assertIn("Разминка", last_message["content"])
            self.assertEqual(last_message["metadata"]["action"], "weight_reminder")
            claimed = db.claim_weight_reminder_notifications("telegram")
            self.assertEqual(len(claimed), 1)
            self.assertEqual(claimed[0]["recipient_id"], "12345")
            self.assertEqual(claimed[0]["event_type"], "weight_control_reminder")
            self.assertEqual(claimed[0]["payload"]["conversation_id"], conversation["id"])
            self.assertEqual(
                claimed[0]["payload"]["action_url"],
                f"https://example.test/?conversation={conversation['id']}",
            )
            self.assertEqual(claimed[0]["payload"]["action_label"], "Открыть чат")
            self.assertTrue(db.acknowledge_weight_reminder_notification(
                abs(claimed[0]["id"]) - db.WEIGHT_REMINDER_NOTIFICATION_ID_OFFSET,
                claimed[0]["lease_token"], True,
            ))
            max_claimed = db.claim_weight_reminder_notifications("max")
            self.assertEqual(len(max_claimed), 1)
            self.assertEqual(max_claimed[0]["recipient_id"], "700001")
            self.assertEqual(max_claimed[0]["event_type"], "weight_control_reminder")
            self.assertEqual(max_claimed[0]["payload"]["recipient_kind"], "chat")
            self.assertEqual(max_claimed[0]["payload"]["conversation_id"], conversation["id"])
            self.assertEqual(
                max_claimed[0]["payload"]["action_url"],
                f"https://example.test/?conversation={conversation['id']}",
            )
            self.assertEqual(max_claimed[0]["payload"]["action_label"], "Открыть чат")
            self.assertTrue(db.acknowledge_weight_reminder_notification(
                abs(max_claimed[0]["id"]) - db.WEIGHT_REMINDER_NOTIFICATION_ID_OFFSET,
                max_claimed[0]["lease_token"], True,
            ))
            self.assertTrue(db.delete_weight_control_reminder(reminder["id"]))
            self.assertFalse(db.list_weight_control_reminders(conversation["id"])["reminders"])
        finally:
            with db.connection() as conn:
                conn.execute("DELETE FROM users WHERE chel_id=?", (chel_id,))
                conn.commit()
            db.set_current_chel_id("chel_test_default")

    def test_weight_reminder_falls_back_to_max_user_id_for_legacy_link(self):
        chel_id = "chel_weight_reminder_legacy_max_test"
        db.ensure_user(chel_id)
        db.set_current_chel_id(chel_id)
        try:
            conversation = db.create_or_get_weight_control_conversation()
            with db.connection() as conn:
                now = db.utc_now()
                conn.execute(
                    """INSERT INTO external_identities
                    (provider,provider_user_id,chat_id,chel_id,access_status,created_at,last_login_at)
                    VALUES ('max','990001','',?,'active',?,?)""",
                    (chel_id, now, now),
                )
                conn.commit()
            reminder = db.create_weight_control_reminder(
                conversation["id"], reminder_type="meal", title="Обед",
                message="Время отметить обед.", time_local="13:00",
                weekdays=[1, 2, 3, 4, 5, 6, 7],
            )
            with db.connection() as conn:
                conn.execute(
                    "UPDATE weight_control_reminders SET next_run_at=? WHERE id=?",
                    ((datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat(), reminder["id"]),
                )
                conn.commit()

            self.assertEqual(db.dispatch_due_weight_control_reminders("https://example.test"), 1)
            claimed = db.claim_weight_reminder_notifications("max")
            self.assertEqual(len(claimed), 1)
            self.assertEqual(claimed[0]["recipient_id"], "990001")
            self.assertEqual(claimed[0]["payload"]["recipient_kind"], "user")
        finally:
            with db.connection() as conn:
                conn.execute("DELETE FROM users WHERE chel_id=?", (chel_id,))
                conn.commit()
            db.set_current_chel_id("chel_test_default")

    def test_daily_messenger_offer_is_added_to_first_due_reminder_only(self):
        chel_id = "chel_weight_reminder_daily_offer"
        db.ensure_user(chel_id)
        db.set_current_chel_id(chel_id)
        try:
            conversation = db.create_or_get_weight_control_conversation()
            db.save_weight_control_state(
                conversation["id"], stage="analysis", assessment={}, analysis={},
                risk_level="routine",
            )
            db.ensure_weight_control_program(conversation["id"])
            reminders = [
                db.create_weight_control_reminder(
                    conversation["id"], reminder_type="meal", title=title,
                    message="Пора отметить приём пищи.", time_local=time_local,
                    weekdays=[1, 2, 3, 4, 5, 6, 7],
                )
                for title, time_local in (("Завтрак", "09:00"), ("Обед", "13:00"))
            ]
            with db.connection() as conn:
                due = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()
                conn.executemany(
                    "UPDATE weight_control_reminders SET next_run_at=? WHERE id=?",
                    [(due, item["id"]) for item in reminders],
                )
                conn.commit()
            self.assertEqual(db.dispatch_due_weight_control_reminders("https://example.test"), 2)
            sent = [
                item for item in db.list_messages(conversation["id"])
                if item["metadata"].get("action") == "weight_reminder"
            ]
            offers = [item for item in sent if item["metadata"].get("weight_messenger_link")]
            self.assertEqual(len(offers), 1)
            self.assertTrue(offers[0]["metadata"]["weight_messenger_dismiss"])
        finally:
            with db.connection() as conn:
                conn.execute("DELETE FROM users WHERE chel_id=?", (chel_id,))
                conn.commit()
            db.set_current_chel_id("chel_test_default")

    def test_human_offer_keeps_ai_active_until_user_confirms(self):
        fake = FakeLLM()
        service = ConversationOrchestrator(fake)
        with patch.object(db, "enqueue_manager_notifications") as notify:
            result = service.process(None, "Позовите живого оператора")

        self.assertTrue(result.human_escalation)
        self.assertIsNone(result.human_ticket_id)
        self.assertIn("только после подтверждения", result.assistant_message["content"])
        saved = db.get_conversation(result.conversation_id)
        self.assertEqual(saved["status"], "active")
        self.assertEqual(saved["human_status"], "none")
        self.assertIsNone(saved["human_ticket_id"])
        self.assertTrue(saved["ai_enabled"])
        self.assertEqual(fake.answer_calls, [])
        notify.assert_not_called()

    def test_checkup_purchase_connects_manager_without_second_confirmation(self):
        fake = FakeLLM()
        service = ConversationOrchestrator(fake)
        checkup_name = db.list_examinations()[0]["name"]
        user_text = f"Хочу купить чекап «{checkup_name}»"

        with patch.object(db, "enqueue_manager_notifications") as notify:
            result = service.process(None, user_text)

        self.assertEqual(result.action, "checkup_purchase")
        self.assertFalse(result.human_escalation)
        self.assertRegex(result.human_ticket_id, r"^H-[A-F0-9]{6}$")
        self.assertIn(checkup_name, result.assistant_message["content"])
        self.assertIn(
            "сдать чекап сейчас можно только во время медосмотра",
            result.assistant_message["content"].casefold(),
        )
        self.assertEqual(result.assistant_message["metadata"]["checkup_names"], [checkup_name])
        self.assertTrue(result.assistant_message["metadata"]["checkup_purchase_cancel"])
        self.assertFalse(fake.route_calls)
        saved = db.get_conversation(result.conversation_id)
        self.assertEqual(saved["status"], "waiting_human")
        self.assertEqual(saved["human_status"], "pending")
        self.assertFalse(saved["ai_enabled"])
        notify.assert_called_once()
        self.assertEqual(notify.call_args.args[:2], ("new_request", result.conversation_id))
        self.assertEqual(notify.call_args.kwargs["request_kind"], "checkup_purchase")
        self.assertEqual(notify.call_args.kwargs["message_text"], user_text)

    def test_checkup_purchase_can_be_cancelled_and_ai_resumes(self):
        with patch.object(db, "enqueue_manager_notifications"):
            result = ConversationOrchestrator(FakeLLM()).process(
                None, "Хочу купить чекап",
            )

        conversation, cancelled = db.cancel_checkup_purchase_request(result.conversation_id)
        self.assertTrue(cancelled)
        self.assertTrue(conversation["ai_enabled"])
        self.assertEqual(conversation["status"], "active")
        self.assertEqual(conversation["human_status"], "closed")
        messages = db.list_messages(result.conversation_id)
        handoff = next(
            item for item in messages
            if item["metadata"].get("action") == "checkup_purchase_handoff"
        )
        self.assertFalse(handoff["metadata"]["checkup_purchase_cancel"])
        self.assertTrue(handoff["metadata"]["checkup_purchase_cancelled"])

        repeated, cancelled_again = db.cancel_checkup_purchase_request(result.conversation_id)
        self.assertFalse(cancelled_again)
        self.assertTrue(repeated["ai_enabled"])

    def test_checkup_purchase_negation_does_not_connect_manager(self):
        fake = FakeLLM()
        result = ConversationOrchestrator(fake).process(None, "Не хочу купить чекап")

        self.assertNotEqual(result.action, "checkup_purchase")
        self.assertTrue(fake.route_calls)
        saved = db.get_conversation(result.conversation_id)
        self.assertTrue(saved["ai_enabled"])
        self.assertEqual(saved["human_status"], "none")

    def test_short_purchase_confirmation_uses_previous_checkup_context(self):
        history = [{
            "role": "assistant",
            "content": "По вашим ответам подходит чекап «Здоровье сердца и сосудов».",
        }]
        self.assertTrue(ConversationOrchestrator._wants_to_buy_checkup(
            "Да, оформляйте", history,
        ))
        self.assertTrue(ConversationOrchestrator._wants_to_buy_checkup(
            "Хочу его приобрести", history,
        ))

    def test_runtime_context_contains_current_checkup_catalog(self):
        conversation = db.create_conversation("Подбор чекапа")
        fake = FakeLLM()
        ConversationOrchestrator(fake).process(conversation["id"], "Какой чекап мне подойдёт?")
        runtime = json.loads(LLMService.runtime_context(
            [], normalize_context(None), fake.route_calls[-1]["conversation"],
        ))

        self.assertTrue(runtime["checkup_catalog"])
        self.assertEqual(
            set(runtime["checkup_catalog"][0]),
            {"id", "name", "description", "includes", "price_rub"},
        )
        self.assertIn("checkup_catalog", PROFILES["therapist"].prompt)
        self.assertIn(
            "Сдать чекап сейчас можно только во время медосмотра",
            " ".join(PROFILES["therapist"].prompt.split()),
        )

    def test_checkup_purchase_cancel_button_and_endpoint_are_wired(self):
        project_root = Path(__file__).resolve().parents[1]
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        backend = (project_root / "backend" / "main.py").read_text(encoding="utf-8")

        self.assertIn("data-checkup-purchase-cancel", script)
        self.assertIn("cancelCheckupPurchaseRequest", script)
        self.assertIn("Отменить заявку менеджеру", script)
        self.assertIn('path == "/api/checkup-purchase/cancel"', backend)
        self.assertIn('"request_cancelled"', backend)

    def test_repeated_human_offer_still_does_not_create_request(self):
        service = ConversationOrchestrator(FakeLLM())
        first = service.process(None, "Позови человека")
        repeated = service.process(first.conversation_id, "Подключи оператора")

        self.assertTrue(first.human_escalation)
        self.assertTrue(repeated.human_escalation)
        self.assertIsNone(first.human_ticket_id)
        self.assertIsNone(repeated.human_ticket_id)
        saved = db.get_conversation(first.conversation_id)
        self.assertTrue(saved["ai_enabled"])
        self.assertEqual(saved["human_status"], "none")

    def test_confirming_specialist_chat_creates_request_pauses_ai_and_notifies_once(self):
        offered = ConversationOrchestrator(FakeLLM()).process(None, "Позови человека")
        analytics_events = []
        handler = SimpleNamespace(
            _json=lambda status, payload: (status, payload),
            _track_analytics=lambda event, metadata=None: analytics_events.append((event, metadata)),
        )

        complete_profile = {"sex": "female", "age": 40, "height_cm": 168, "weight_kg": 65}
        with patch.object(db, "get_profile", return_value=complete_profile), \
                patch.object(db, "enqueue_manager_notifications") as notify:
            status, response = ConsiliumHandler._set_human_preference(
                handler,
                {"conversation_id": offered.conversation_id, "channel": "chat"},
            )
            repeated_status, repeated_response = ConsiliumHandler._set_human_preference(
                handler,
                {"conversation_id": offered.conversation_id, "channel": "chat"},
            )

        self.assertEqual(status, 200)
        self.assertEqual(repeated_status, 200)
        self.assertRegex(response["ticket_id"], r"^H-[A-F0-9]{6}$")
        self.assertEqual(repeated_response["ticket_id"], response["ticket_id"])
        saved = db.get_conversation(offered.conversation_id)
        self.assertEqual(saved["status"], "waiting_human")
        self.assertEqual(saved["human_status"], "pending")
        self.assertEqual(saved["human_channel"], "chat")
        self.assertFalse(saved["ai_enabled"])
        notify.assert_called_once()
        self.assertEqual(notify.call_args.args[:2], ("new_request", offered.conversation_id))
        self.assertEqual(
            [event for event, _ in analytics_events].count("human_requested"), 1,
        )

    def test_specialist_confirmation_requires_minimum_profile_without_disabling_ai(self):
        offered = ConversationOrchestrator(FakeLLM()).process(None, "Позови человека")
        handler = SimpleNamespace(
            _json=lambda status, payload: (status, payload),
            _track_analytics=lambda event, metadata=None: None,
        )

        with patch.object(db, "get_profile", return_value={"sex": "male"}):
            status, response = ConsiliumHandler._set_human_preference(
                handler,
                {"conversation_id": offered.conversation_id, "channel": "chat"},
            )

        self.assertEqual(status, 422)
        self.assertEqual(response["code"], "consultation_profile_required")
        self.assertEqual(response["missing_fields"], ["age", "height_cm", "weight_kg"])
        saved = db.get_conversation(offered.conversation_id)
        self.assertTrue(saved["ai_enabled"])
        self.assertEqual(saved["human_status"], "none")

    def test_specialist_confirmation_endpoint_rejects_call_channel(self):
        offered = ConversationOrchestrator(FakeLLM()).process(None, "Позови человека")
        handler = SimpleNamespace(
            _json=lambda status, payload: (status, payload),
            _track_analytics=lambda event, metadata=None: None,
        )
        status, response = ConsiliumHandler._set_human_preference(
            handler,
            {"conversation_id": offered.conversation_id, "channel": "call"},
        )

        self.assertEqual(status, 422)
        self.assertIn("чат с медицинским специалистом", response["detail"])
        saved = db.get_conversation(offered.conversation_id)
        self.assertTrue(saved["ai_enabled"])
        self.assertEqual(saved["human_status"], "none")
        self.assertIsNone(saved["human_ticket_id"])
    def test_human_modal_offers_consultation_or_regular_specialist_chat(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")

        self.assertIn('id="consultationOfferCard"', index)
        self.assertIn("Татьяны Витальевны", index)
        self.assertNotIn('id="humanCallButton"', index)
        self.assertNotIn('id="callPhoneStep"', index)
        self.assertNotIn('id="ticketNumber"', index)
        decline_flow = script.split("function declineHumanSpecialist()", 1)[1].split(
            "function setHumanChoiceDisabled", 1,
        )[0]
        confirm_flow = script.split("async function chooseHumanSpecialistChat(", 1)[1].split(
            "function closeFunctionMenu", 1,
        )[0]
        self.assertNotIn("chooseHumanSpecialistChat(false)", decline_flow)
        self.assertIn("closeHumanModal()", decline_flow)
        self.assertIn("updateChatMode(true, 'none', null)", decline_flow)
        self.assertIn("/api/human-preference", confirm_flow)
        self.assertIn("channel:'chat'", confirm_flow)
        self.assertIn("consultation_request:false", confirm_flow)
        self.assertIn("renderConsultationPayment()", confirm_flow)
        self.assertIn("Продолжить в обычный чат", script)
        self.assertIn("Можно задать вопросы о самочувствии", script)
        self.assertIn("Укажите предварительную тему разговора", script)
        self.assertIn('id="consultationTopic"', script)
        self.assertIn("consultation_topic:state.consultationTopic", script)
        self.assertIn("if (!state.conversationId)", confirm_flow)
        self.assertIn("method:'POST', body:JSON.stringify({title:'Консультация врача'})", confirm_flow)
        self.assertLess(
            confirm_flow.index("state.consultationTopic = topic"),
            confirm_flow.index("interpretationProfileComplete()"),
        )

    def test_unpaid_consultation_request_is_rejected(self):
        offered = ConversationOrchestrator(FakeLLM()).process(None, "Позови человека")
        handler = SimpleNamespace(
            _json=lambda status, payload: (status, payload),
            _track_analytics=lambda event, metadata=None: None,
        )
        complete_profile = {"sex": "female", "age": 40, "height_cm": 168, "weight_kg": 65}
        with patch.object(db, "get_profile", return_value=complete_profile):
            status, response = ConsiliumHandler._set_human_preference(
                handler,
                {
                    "conversation_id": offered.conversation_id,
                    "channel": "chat",
                    "consultation_request": True,
                },
            )

        self.assertEqual(status, 422)
        self.assertIn("Сначала оплатите консультацию", response["detail"])
        saved = db.get_conversation(offered.conversation_id)
        self.assertEqual(saved["human_status"], "none")
        self.assertTrue(saved["ai_enabled"])
    def test_critical_phrase_bypasses_ai_router(self):
        fake = FakeLLM()
        result = ConversationOrchestrator(fake).process(None, "У меня сильная боль в груди, задыхаюсь")
        self.assertTrue(result.emergency)
        self.assertEqual(result.agent, "safety")
        self.assertEqual(fake.route_calls, [])

    def test_critical_phrase_wins_over_simultaneous_human_request(self):
        fake = FakeLLM()
        result = ConversationOrchestrator(fake).process(
            None, "Я не хочу жить, позовите человека",
        )

        self.assertTrue(result.emergency)
        self.assertFalse(result.human_escalation)
        self.assertEqual(result.agent, "safety")
        self.assertEqual(fake.route_calls, [])

    def test_psychology_chat_human_request_is_confirmed_for_psychologist(self):
        previous_chel_id = db.current_chel_id()
        chel_id = f"chel_psychology_handoff_{secrets.token_hex(4)}"
        psychologist = None
        try:
            db.ensure_user(chel_id)
            db.set_current_chel_id(chel_id)
            conversation = db.create_conversation(
                "Психологическая поддержка", dialog_type="masterclass_psychology",
            )
            order = db.create_psychology_session_payment_order(conversation["id"])
            now = db.utc_now()
            with db.connection() as conn:
                conn.execute(
                    """UPDATE payment_orders SET status='succeeded',paid=1,paid_at=?,updated_at=?
                       WHERE id=?""",
                    (now, now, order["id"]),
                )
                conn.commit()
            session = db.request_psychology_session(conversation["id"])
            self.assertTrue(session["created"])
            self.assertEqual(db.get_conversation(conversation["id"])["human_channel"], "call")
            suffix = secrets.token_hex(4)
            psychologist = db.admin_create_staff(
                "Психолог уведомлений", f"psychology.handoff.{suffix}", "123456",
                role="psychologist",
                telegram_id=str(int.from_bytes(secrets.token_bytes(6), "big")),
                max_id=str(int.from_bytes(secrets.token_bytes(6), "big")),
                notify_new_requests=True,
            )
            offered = ConversationOrchestrator(FakeLLM()).process(
                conversation["id"], "Позови психолога",
            )
            self.assertTrue(offered.human_escalation)
            self.assertEqual(offered.agent, "psychologist")
            self.assertIn("подключу психолога", offered.assistant_message["content"])

            handler = SimpleNamespace(
                _json=lambda status, payload: (status, payload),
                _track_analytics=lambda event, metadata=None: None,
            )
            complete_profile = {"sex": "female", "age": 40, "height_cm": 168, "weight_kg": 65}
            with patch.object(db, "get_profile", return_value=complete_profile):
                status, response = ConsiliumHandler._set_human_preference(
                    handler,
                    {"conversation_id": conversation["id"], "channel": "chat"},
                )

            self.assertEqual(status, 200)
            self.assertEqual(response["recipient_role"], "psychologist")
            self.assertEqual(response["assistant_message"]["agent_id"], "psychologist")
            saved = db.get_conversation(conversation["id"])
            self.assertEqual(saved["human_recipient_role"], "psychologist")
            self.assertEqual(saved["active_agent"], "psychologist")
            self.assertEqual(saved["human_channel"], "chat")
            self.assertEqual(saved["human_ticket_id"], session["request_number"])
            notifications = db.claim_manager_notifications("telegram")
            notification = next(
                item for item in notifications
                if item["conversation_id"] == conversation["id"]
                and item["recipient_id"] == psychologist["telegram_id"]
            )
            self.assertEqual(notification["event_type"], "new_request")
            self.assertEqual(notification["payload"]["recipient_role"], "psychologist")
            self.assertIn("просит подключить психолога", notification["payload"]["title"].lower())
            max_notifications = db.claim_manager_notifications("max")
            max_notification = next(
                item for item in max_notifications
                if item["conversation_id"] == conversation["id"]
                and item["recipient_id"] == psychologist["max_id"]
            )
            self.assertEqual(max_notification["event_type"], "new_request")
            self.assertEqual(max_notification["payload"], notification["payload"])
        finally:
            db.ensure_user(previous_chel_id)
            db.set_current_chel_id(previous_chel_id)
            if psychologist:
                db.admin_delete_staff(psychologist["id"])

    def test_old_human_request_cannot_trigger_again(self):
        service = ConversationOrchestrator(StickyHumanLLM())
        escalated = service.process(None, "Позови человека")
        continued = service.process(escalated.conversation_id, "Ты тут?")
        self.assertTrue(escalated.human_escalation)
        self.assertFalse(continued.human_escalation)
        self.assertEqual(continued.action, "respond")
        self.assertIsNone(continued.human_ticket_id)

    def test_specialist_can_handoff_in_same_turn(self):
        fake = SpecialistHandoffLLM()
        result = ConversationOrchestrator(fake).process(None, "Мне нужна консультация")
        self.assertEqual(result.agent, "neurologist")
        self.assertEqual(result.handoff_from, "therapist")
        self.assertEqual(result.assistant_message["content"], "Ответ невролога")
        self.assertEqual([call["agent_id"] for call in fake.answer_calls], ["therapist", "neurologist"])

    def test_medical_agent_asks_no_more_than_two_questions_per_message(self):
        service = ConversationOrchestrator(QuestioningMedicalLLM())
        result = service.process(None, "У меня кашель")

        self.assertEqual(result.assistant_message["content"].count("?"), 2)
        self.assertEqual(len(result.missing_information), 2)
        self.assertEqual(result.assistant_message["metadata"]["assessment_questions_asked"], 2)
        self.assertEqual(result.assistant_message["metadata"]["assessment_questions_total"], 2)

    def test_medical_dialogue_does_not_force_human_after_five_questions(self):
        service = ConversationOrchestrator(QuestioningMedicalLLM())
        first = service.process(None, "У меня кашель")
        second = service.process(first.conversation_id, "Начался вчера, температура 37,5")
        third = service.process(first.conversation_id, "Одышки нет")
        fourth = service.process(first.conversation_id, "Становится немного лучше")

        self.assertEqual(first.assistant_message["metadata"]["assessment_questions_asked"], 2)
        self.assertEqual(second.assistant_message["metadata"]["assessment_questions_asked"], 2)
        self.assertEqual(third.assistant_message["metadata"]["assessment_questions_asked"], 2)
        self.assertEqual(third.assistant_message["metadata"]["assessment_questions_total"], 6)
        self.assertFalse(fourth.human_escalation)
        self.assertEqual(fourth.agent, "therapist")
        self.assertEqual(fourth.assistant_message["content"].count("?"), 2)
        self.assertEqual(fourth.assistant_message["metadata"]["assessment_questions_total"], 8)

    def test_medical_agent_can_offer_human_when_context_makes_it_useful(self):
        service = ConversationOrchestrator(EarlyHumanMedicalLLM())
        first = service.process(None, "У меня второй день болит горло")
        second = service.process(first.conversation_id, "Температуры нет, становится легче")

        self.assertEqual(first.assistant_message["metadata"]["assessment_questions_asked"], 2)
        self.assertTrue(second.human_escalation)
        self.assertIn("подтверждения", second.assistant_message["content"])

    def test_history_context_is_bounded_by_messages_and_characters(self):
        history = [
            {"id": index, "role": "user", "content": str(index) * 700, "metadata": {}}
            for index in range(1, 8)
        ]
        bounded = ConversationOrchestrator._bound_history(history, 1600)

        self.assertEqual([item["id"] for item in bounded], [6, 7])
        self.assertLessEqual(sum(len(item["content"]) for item in bounded), 1600)
        self.assertEqual(bounded[-1]["content"], history[-1]["content"])

        oversized = ConversationOrchestrator._bound_history([
            {"id": 1, "role": "user", "content": "начало" + "я" * 2500, "metadata": {}},
        ], 1000)
        self.assertEqual(len(oversized), 1)
        self.assertEqual(len(oversized[0]["content"]), 1000)
        self.assertTrue(oversized[0]["content"].endswith("я" * 100))

    def test_long_dialogue_warns_once_before_context_window_is_full(self):
        conversation = db.create_conversation("Длинный диалог")
        for index in range(settings.max_history_messages - 2):
            db.add_message(
                conversation["id"],
                "user" if index % 2 == 0 else "assistant",
                f"Сообщение {index + 1}",
                "therapist" if index % 2 else None,
            )

        service = ConversationOrchestrator(FakeLLM())
        warned = service.process(conversation["id"], "Продолжим обсуждение")
        repeated = service.process(conversation["id"], "Ещё один вопрос")

        self.assertTrue(warned.assistant_message["metadata"]["context_limit_warning"])
        self.assertIn("Диалог стал длинным", warned.assistant_message["content"])
        self.assertIn("последних 30 сообщений", warned.assistant_message["content"])
        self.assertFalse(repeated.assistant_message["metadata"]["context_limit_warning"])
        self.assertNotIn("Диалог стал длинным", repeated.assistant_message["content"])

    def test_context_compaction_resets_counter_and_preserves_summary(self):
        conversation = db.create_conversation("Сжимаемый диалог")
        for index in range(settings.max_history_messages - 2):
            db.add_message(
                conversation["id"],
                "user" if index % 2 == 0 else "assistant",
                f"Старое сообщение {index + 1}",
                "therapist" if index % 2 else None,
            )
        fake = FakeLLM()
        service = ConversationOrchestrator(fake)
        warned = service.process(conversation["id"], "Продолжим")
        warning_id = warned.assistant_message["id"]

        compacted = service.compress_context(conversation["id"], warning_id)

        self.assertEqual(compacted["message_count"], 0)
        self.assertEqual(compacted["remaining_until_warning"], 29)
        self.assertEqual(len(fake.compress_calls), 1)
        checkpoint = db.conversation_context_compaction(conversation["id"])
        self.assertEqual(checkpoint["through_message_id"], warning_id)
        warning = next(
            item for item in db.list_messages(conversation["id"])
            if item["id"] == warning_id
        )
        self.assertTrue(warning["metadata"]["context_compacted"])
        recent = service._recent_history(conversation["id"])
        self.assertEqual(len(recent), 1)
        self.assertTrue(recent[0]["metadata"]["context_compaction"])
        self.assertIn("важный факт", recent[0]["content"])

        for index in range(settings.max_history_messages - 2):
            db.add_message(
                conversation["id"],
                "user" if index % 2 == 0 else "assistant",
                f"Новое сообщение {index + 1}",
                "therapist" if index % 2 else None,
            )
        warned_again = service.process(conversation["id"], "Продолжим ещё")
        self.assertTrue(
            warned_again.assistant_message["metadata"]["context_limit_warning"]
        )

    def test_human_reminder_has_two_blank_lines(self):
        text = "Да, я здесь. Обращение H-939398 уже передано человеку; ожидайте ответа специалиста."
        formatted = ConversationOrchestrator._format_human_reminder(text)
        self.assertEqual(
            formatted,
            "Да, я здесь.\n\n\nОбращение H-939398 уже передано человеку; ожидайте ответа специалиста.",
        )

    def test_context_is_returned_for_interactive_summary(self):
        result = ConversationOrchestrator(FakeLLM()).process(None, "Два дня болит голова")
        self.assertEqual(result.context["current_topic"], "головная боль")
        self.assertEqual(result.urgency, "routine")
        self.assertTrue(result.council_available)

    def test_council_is_saved_as_structured_message(self):
        service = ConversationOrchestrator(FakeLLM())
        first = service.process(None, "Два дня болит голова")
        council = service.council(first.conversation_id)
        self.assertEqual(council["message"]["content"], "Общий вывод консилиума")
        self.assertGreaterEqual(len(council["opinions"]), 2)
        self.assertEqual(council["message"]["metadata"]["action"], "council")

    def test_council_assigns_distinct_focus_and_shares_previous_opinions(self):
        fake = CouncilFocusLLM()
        service = ConversationOrchestrator(fake)
        first = service.process(None, "Два дня болит голова")
        council = service.council(first.conversation_id)
        focuses = [opinion["focus"] for opinion in council["opinions"]]
        self.assertEqual(len(focuses), len(set(focuses)))
        self.assertEqual([call["previous"] for call in fake.council_calls], list(range(len(fake.council_calls))))
        self.assertTrue(all("Мой фокус:" in opinion["message"] for opinion in council["opinions"]))

    def test_nearly_identical_council_opinions_are_replaced(self):
        repeated = "Нужно оценить симптомы и обратиться к врачу для очного осмотра и дальнейшей оценки"
        self.assertTrue(ConversationOrchestrator._opinions_too_similar(repeated, repeated + " состояния"))

    def test_multimodal_input_contains_image_and_pdf(self):
        payload = LLMService.multimodal_input("контекст", [
            {"name": "photo.png", "type": "image/png", "data_url": "data:image/png;base64,AAAA"},
            {"name": "result.pdf", "type": "application/pdf", "data_url": "data:application/pdf;base64,BBBB"},
        ])
        content = payload[0]["content"]
        self.assertEqual([item["type"] for item in content], ["input_text", "input_image", "input_file"])
        self.assertEqual(content[2]["filename"], "result.pdf")

    def test_profile_is_persisted_and_passed_to_agents(self):
        profile = db.save_profile({
            "preferred_name": "Анна", "company_inn": "7707083893", "age": 34, "sex": "female", "height_cm": 168,
            "weight_kg": 62, "pregnancy": "no", "conditions": ["Астма"],
            "medications": ["Назначенный ингалятор"], "allergies": ["Пенициллин"],
            "smoking": "never", "tube_number": "20260042", "notes": "",
        })
        self.assertEqual(profile["age"], 34)
        self.assertEqual(profile["allergies"], ["Пенициллин"])
        self.assertEqual(profile["tube_number"], "20260042")
        self.assertEqual(profile["company_inn"], "7707083893")

        fake = FakeLLM()
        ConversationOrchestrator(fake).process(None, "У меня болит голова")
        runtime = json.loads(LLMService.runtime_context([], normalize_context(None), fake.route_calls[-1]["conversation"]))
        self.assertEqual(runtime["user_profile"]["weight_kg"], 62.0)
        self.assertNotIn("company_inn", runtime["user_profile"])

    def test_company_inn_is_first_question_and_non_medical_route_offers_services(self):
        project_root = Path(__file__).resolve().parents[1]
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        main_source = (project_root / "backend" / "main.py").read_text(encoding="utf-8")
        questionnaire = script.split("const onboardingQuestions = [", 1)[1].split(
            "];", 1,
        )[0]
        self.assertLess(questionnaire.index("key:'company_inn'"), questionnaire.index("key:'preferred_name'"))
        self.assertIn("Сообщите ИНН вашего предприятия", questionnaire)
        self.assertIn("Я не на мед-осмотр", script)
        self.assertIn("/api/onboarding/not-medical-exam", script)
        self.assertIn('payment_status="not_medical_exam"', main_source)
        self.assertIn("renderNotMedicalExamExplanation", script)
        self.assertIn("/api/onboarding/not-medical-exam/back", script)
        self.assertIn("/api/onboarding/not-medical-exam/continue", script)
        self.assertIn("questionnaire_skipped", script)
        self.assertIn('status="not_medical_exam"', main_source)
        self.assertNotIn('"onboarding_completed", {"result": "not_medical_exam"}', main_source)

        valid = ConsiliumHandler._validate_profile({"company_inn": "7707083893"})
        self.assertEqual(valid["company_inn"], "7707083893")
        test_valid = ConsiliumHandler._validate_profile({"company_inn": "123123"})
        self.assertEqual(test_valid["company_inn"], "123123")
        self.assertIn("value !== '123123'", script)
        for invalid_inn in ("123", "123122", "123124", "1231234", "123456789"):
            with self.subTest(company_inn=invalid_inn), self.assertRaises(ValueError):
                ConsiliumHandler._validate_profile({"company_inn": invalid_inn})

    def test_tube_number_is_normalized_to_digits(self):
        for raw, expected in (
            ("382181", "382181"),
            ("B4433354", "4433354"),
            ("С 607408", "607408"),
            ("123 456", "123456"),
        ):
            with self.subTest(tube_number=raw):
                self.assertEqual(
                    ConsiliumHandler._validate_profile({"tube_number": raw})["tube_number"],
                    expected,
                )
        for invalid in ("Не знаю", "Анализы не сдавала", "chel_4bd581e60103683c73f34bd1366ea606"):
            with self.subTest(tube_number=invalid), self.assertRaises(ValueError):
                ConsiliumHandler._validate_profile({"tube_number": invalid})

    def test_payment_customer_name_requires_full_name(self):
        self.assertEqual(
            ConsiliumHandler._validate_payment_customer_name(
                "  Иванов   Иван Иванович "
            ),
            "Иванов Иван Иванович",
        )
        for invalid in ("", "Иван", "Иванов 123"):
            with self.subTest(full_name=invalid), self.assertRaises(ValueError):
                ConsiliumHandler._validate_payment_customer_name(invalid)

    def test_test_inn_user_is_excluded_from_every_statistics_surface(self):
        analytics.init_db()
        regular_id = "chel_stats_regular_inn"
        test_id = "chel_stats_test_inn"
        manager_marker = "manager_test_inn"
        dashboard_before = db.admin_dashboard(days=7)["summary"]
        costs_before = db.admin_ai_costs("all")["all_time"]["requests"]
        analytics_before = analytics.admin_report(period="all")["summary"]
        try:
            for chel_id, company_inn in (
                (regular_id, "7707083893"),
                (test_id, db.TEST_COMPANY_INN),
            ):
                db.ensure_user(chel_id, pending=True, from_manager=manager_marker)
                db.set_current_chel_id(chel_id)
                db.mark_current_user_registered("anonymous")
                if chel_id == test_id:
                    preexisting = analytics.record_events(chel_id, [{
                        "event_id": "web-test-inn-before-profile",
                        "session_id": "ses-test-inn-before-profile",
                        "event_name": "welcome_viewed",
                    }])
                    self.assertEqual(preexisting["accepted"], 1)
                db.save_profile({"company_inn": company_inn})
                if chel_id == test_id:
                    with analytics.connection() as analytics_conn:
                        remaining = analytics_conn.execute(
                            "SELECT COUNT(*) FROM analytics_events WHERE chel_id = ?",
                            (test_id,),
                        ).fetchone()[0]
                    self.assertEqual(remaining, 0)
                db.save_onboarding(status="payment", selected_tests=["lipids"])
                db.record_device_access(
                    "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126.0 Mobile"
                )
                conversation = db.create_conversation("Проверка статистики")
                db.add_message(conversation["id"], "user", "Тестовое сообщение")
                usage_id = db.record_ai_usage({
                    "chel_id": chel_id, "operation": "routing", "model": "test-model",
                    "input_tokens": 10, "output_tokens": 5, "total_tokens": 15,
                    "pricing_known": True, "total_cost_usd": 0.001,
                })
                accepted = analytics.record_events(chel_id, [{
                    "event_id": f"web-{chel_id}-registration",
                    "session_id": f"ses-{chel_id}-registration",
                    "event_name": "registration_completed",
                    "properties": {"method": "anonymous"},
                }])
                if chel_id == test_id:
                    self.assertEqual(usage_id, 0)
                    self.assertEqual(accepted["accepted"], 0)
                else:
                    self.assertGreater(usage_id, 0)
                    self.assertEqual(accepted["accepted"], 1)

            dashboard_after = db.admin_dashboard(days=7)["summary"]
            self.assertEqual(
                dashboard_after["users_total"], dashboard_before["users_total"] + 1,
            )
            self.assertEqual(
                dashboard_after["conversations_total"],
                dashboard_before["conversations_total"] + 1,
            )
            self.assertEqual(db.admin_table("users", test_id)["total"], 0)
            self.assertEqual(db.admin_table("conversations", test_id)["total"], 0)
            self.assertEqual(db.admin_table("devices", test_id)["total"], 0)

            manager_report = db.admin_manager_attribution("all")
            manager_row = next(
                item for item in manager_report["managers"]
                if item["from_manager"] == manager_marker
            )
            self.assertEqual(manager_row["users"], 1)
            self.assertEqual(manager_row["users_with_examinations"], 1)

            costs_after = db.admin_ai_costs("all")["all_time"]["requests"]
            self.assertEqual(costs_after, costs_before + 1)
            analytics_after = analytics.admin_report(period="all")["summary"]
            self.assertEqual(
                analytics_after["users"], analytics_before["users"] + 1,
            )
            self.assertEqual(
                analytics_after["visitors"], analytics_before["visitors"] + 1,
            )
        finally:
            for chel_id in (regular_id, test_id):
                analytics.delete_user_data(chel_id)
                db.set_current_chel_id(chel_id)
                db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_headache_suggestion_does_not_invent_duration(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")

        self.assertIn(
            'data-prompt="У меня болит голова">Болит голова</button>',
            index,
        )
        self.assertNotIn(
            'data-prompt="У меня второй день болит голова"',
            index,
        )

    def test_profile_measurement_ranges_match_questionnaire_and_server(self):
        project_root = Path(__file__).resolve().parents[1]
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        index = (project_root / "index.html").read_text(encoding="utf-8")
        main_source = (project_root / "backend" / "main.py").read_text(encoding="utf-8")
        questionnaire = script.split("const onboardingQuestions = [", 1)[1].split(
            "];", 1,
        )[0]

        self.assertIn("key:'age'", questionnaire)
        self.assertIn("min:18, max:99, step:'1'", questionnaire)
        self.assertIn("min:50, max:250, step:'0.1'", questionnaire)
        self.assertIn("min:40, max:250, step:'0.1'", questionnaire)
        self.assertNotIn("bmi-preview", script)
        self.assertIn('id="profileAge" type="number" min="18" max="99" step="1"', index)
        self.assertIn('id="profileHeight" type="number" min="50" max="250"', index)
        self.assertIn('id="profileWeight" type="number" min="40" max="250"', index)

        minimums = ConsiliumHandler._validate_profile({"age": 18, "height_cm": 50, "weight_kg": 40})
        maximums = ConsiliumHandler._validate_profile({"age": 99, "height_cm": 250, "weight_kg": 250})
        self.assertEqual((minimums["age"], minimums["height_cm"], minimums["weight_kg"]), (18, 50, 40))
        self.assertEqual((maximums["age"], maximums["height_cm"], maximums["weight_kg"]), (99, 250, 250))
        for payload in (
            {"age": 17}, {"age": 100}, {"age": 25.5},
            {"height_cm": 49.9}, {"height_cm": 250.1},
            {"weight_kg": 39.9}, {"weight_kg": 250.1},
        ):
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                ConsiliumHandler._validate_profile(payload)

    def test_profile_analysis_request_routes_to_therapist_with_derived_summary(self):
        chel_id = "chel_profile_analysis"
        db.ensure_user(chel_id)
        try:
            db.set_current_chel_id(chel_id)
            db.save_profile({
                "age": 40, "sex": "male", "height_cm": 180, "weight_kg": 81,
                "conditions": ["Гипертония"], "smoking": "former",
            })
            fake = FakeLLM()
            response = ConversationOrchestrator(fake).process(
                None, "Проанализируй мою медицинскую анкету"
            )
            self.assertEqual(response.agent, "therapist")
            self.assertEqual(fake.route_calls, [])

            runtime = json.loads(LLMService.runtime_context(
                [], response.context,
                {"active_agent": "therapist", "_profile": {
                    "age": 40, "sex": "male", "height_cm": 180,
                    "weight_kg": 81, "conditions": ["Гипертония"],
                }},
            ))
            self.assertEqual(runtime["profile_analysis"]["derived_indicators"]["bmi"], 25.0)
            self.assertEqual(
                runtime["profile_analysis"]["available_fields"]["conditions"],
                ["Гипертония"],
            )
            self.assertIn("аллергии", runtime["profile_analysis"]["missing_fields"])
            self.assertIn("Не переписывай все ответы подряд", PROFILES["therapist"].prompt)
        finally:
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_runtime_context_marks_questions_that_must_not_be_repeated(self):
        context = normalize_context({
            "current_topic": "кашель",
            "answered_questions": ["Когда начался кашель? — три дня назад"],
            "open_questions": ["Есть ли одышка?"],
        })
        history = [
            {
                "role": "assistant", "agent_id": "therapist",
                "content": "Когда начался кашель? Есть ли температура?",
                "metadata": {
                    "missing_information": [
                        "Когда начался кашель?", "Есть ли температура?",
                    ],
                },
            },
            {"role": "user", "content": "Три дня назад, температуры нет."},
        ]
        runtime = json.loads(LLMService.runtime_context(
            history, context, {"active_agent": "therapist", "_profile": {}},
        ))
        continuity = runtime["dialogue_continuity"]
        self.assertEqual(
            continuity["questions_already_asked"],
            ["Когда начался кашель?", "Есть ли температура?"],
        )
        self.assertIn("три дня назад", continuity["questions_already_answered"][0])
        self.assertEqual(continuity["questions_still_open"], ["Есть ли одышка?"])

    def test_focused_runtime_context_omits_unrelated_expensive_data(self):
        history = [
            {"role": "assistant", "agent_id": "manager", "content": "Чем помочь?"},
            {"role": "user", "agent_id": None, "content": "У меня болит голова"},
        ]
        conversation = {
            "active_agent": "manager",
            "_profile": {"age": 42, "sex": "male", "conditions": ["Гипертония"]},
            "_memories": [{"category": "preference", "content": "Обращаться на ты"}],
            "_health_passport": {"status": "ready", "overview": "Большой паспорт"},
            "_checkup_catalog": [
                {"id": f"checkup-{index}", "name": "Большой каталог", "description": "x" * 500}
                for index in range(20)
            ],
            "_device": {"device_type": "desktop", "browser": "Chrome"},
            "_messenger_access": {"linked_providers": ["telegram"]},
        }
        full = LLMService.runtime_context(history, {}, conversation)
        route = LLMService.runtime_context(history, {}, conversation, view="route")
        medical = LLMService.runtime_context(
            history, {}, conversation, view="agent:neurologist",
        )
        route_payload = json.loads(route)
        medical_payload = json.loads(medical)

        self.assertLess(len(route), len(full) / 3)
        self.assertLess(len(medical), len(full) / 2)
        self.assertNotIn("checkup_catalog", route_payload)
        self.assertNotIn("checkup_catalog", medical_payload)
        self.assertNotIn("health_passport", medical_payload)
        self.assertEqual(route_payload["user_profile"]["age"], 42)
        self.assertEqual(medical_payload["user_profile"]["conditions"], ["Гипертония"])
        self.assertNotIn("У меня болит голова", [item["content"] for item in route_payload["history"]])
        self.assertEqual(route_payload["latest_user_message"], "У меня болит голова")

    def test_focused_context_adds_product_data_only_when_relevant(self):
        catalog = [{"id": "heart", "name": "Сердце", "price_rub": 1000}]
        conversation = {
            "active_agent": "manager",
            "_checkup_catalog": catalog,
            "_messenger_access": {
                "is_anonymous": False,
                "linked_providers": ["max"],
                "available_providers": ["telegram", "max"],
            },
        }
        checkup = json.loads(LLMService.runtime_context(
            [{"role": "user", "content": "Какой чекап купить?"}],
            {}, conversation, view="agent:manager",
        ))
        checkup_route = json.loads(LLMService.runtime_context(
            [{"role": "user", "content": "Какой чекап купить?"}],
            {}, conversation, view="route",
        ))
        messenger = json.loads(LLMService.runtime_context(
            [{"role": "user", "content": "Как привязать мессенджер?"}],
            {}, conversation, view="agent:manager",
        ))

        self.assertEqual(checkup["checkup_catalog"], catalog)
        self.assertNotIn("checkup_catalog", checkup_route)
        self.assertNotIn("messenger_access", checkup)
        self.assertEqual(messenger["messenger_access"]["linked_providers"], ["max"])
        self.assertNotIn("checkup_catalog", messenger)

    def test_manager_uses_economical_model_but_medical_agent_keeps_specialist_model(self):
        response = {
            "output": [{
                "type": "message",
                "content": [{
                    "type": "output_text",
                    "text": json.dumps({
                        "message": "Готово", "next_action": "respond",
                        "target_agent": None, "handoff_reason": "",
                        "urgency": "routine", "missing_information": [],
                    }),
                }],
            }],
        }
        service = LLMService()
        decision = RouteDecision("respond", "manager", "Тест", normalize_context(None))
        with patch.object(service, "_request", return_value=response) as request:
            service.answer(
                "manager", [{"role": "user", "content": "Что умеет сервис?"}],
                {}, decision, {"active_agent": "manager"},
            )
            manager_payload = request.call_args.args[0]
            service.answer(
                "therapist", [{"role": "user", "content": "Болит живот"}],
                {}, RouteDecision("handoff", "therapist", "Тест", normalize_context(None)),
                {"active_agent": "manager"},
            )
            specialist_payload = request.call_args.args[0]

        self.assertEqual(manager_payload["model"], settings.orchestrator_model)
        self.assertEqual(specialist_payload["model"], settings.specialist_model)

    def test_masterclass_psychologist_gets_scoped_dialogue_and_session_guide(self):
        response = {
            "output": [{
                "type": "message",
                "content": [{
                    "type": "output_text",
                    "text": json.dumps({
                        "message": "Давайте разберёмся", "next_action": "respond",
                        "target_agent": None, "handoff_reason": "",
                        "urgency": "routine", "missing_information": [],
                    }),
                }],
            }],
        }
        service = LLMService()
        decision = RouteDecision(
            "continue", "psychologist", "Тест", normalize_context(None),
        )
        session_status = {
            "free_available": False, "completed_count": 0,
            "purchased_count": 0, "remaining_paid": 0,
            "pending_request": None, "packages": [],
        }
        with patch.object(service, "_request", return_value=response) as request:
            service.answer(
                "psychologist", [{"role": "user", "content": "Мне тяжело"}],
                {}, decision, {
                    "active_agent": "psychologist",
                    "dialog_type": "masterclass_psychology",
                    "_psychology_session_status": session_status,
                },
            )
            specialized_payload = request.call_args.args[0]
            service.answer(
                "psychologist", [{"role": "user", "content": "Мне тревожно"}],
                {}, decision, {"active_agent": "psychologist", "dialog_type": "general"},
            )
            ordinary_payload = request.call_args.args[0]

        self.assertIn("Кнопка с фиолетовым символом «Ψ»", specialized_payload["instructions"])
        self.assertIn("Спасибо, что сказали. Мне важно уточнить", specialized_payload["instructions"])
        self.assertIn("максимум две", specialized_payload["instructions"])
        self.assertIn("не используй страх, вину", specialized_payload["instructions"].lower())
        runtime = json.loads(specialized_payload["input"])
        self.assertEqual(runtime["psychology_session_status"], session_status)
        self.assertNotIn("Кнопка с фиолетовым символом «Ψ»", ordinary_payload["instructions"])
        self.assertNotIn("psychology_session_status", json.loads(ordinary_payload["input"]))

    def test_other_person_profile_request_uses_normal_router(self):
        fake = FakeLLM()
        ConversationOrchestrator(fake).process(
            None, "Проанализируй медицинскую анкету моего ребёнка"
        )
        self.assertEqual(len(fake.route_calls), 1)

    def test_new_topic_drops_stale_questions_and_keeps_topic_history(self):
        previous = normalize_context({
            "current_topic": "головная боль",
            "known_facts": ["Боль второй день"],
            "answered_questions": ["Когда началась боль?"],
            "open_questions": ["Есть ли тошнота?"],
            "red_flags_checked": ["Потери сознания нет"],
        })
        current = normalize_context(previous)
        current.update({
            "current_topic": "сыпь на руке",
            "topic_relation": "new",
            "user_goal": "понять причину сыпи",
            "known_facts": ["Боль второй день", "Сыпь появилась сегодня"],
        })
        transitioned = ConversationOrchestrator._apply_topic_transition(previous, current)
        self.assertEqual(transitioned["topic_history"], ["головная боль"])
        self.assertEqual(transitioned["known_facts"], ["Сыпь появилась сегодня"])
        self.assertEqual(transitioned["answered_questions"], [])
        self.assertEqual(transitioned["open_questions"], [])
        self.assertEqual(transitioned["red_flags_checked"], [])

    def test_manager_explains_tube_number_results_flow(self):
        manager_prompt = PROFILES["manager"].prompt
        self.assertIn("«Результаты анализов» находятся в меню функций", manager_prompt)
        self.assertIn("не просит номер", manager_prompt)
        self.assertIn("повторно", manager_prompt)
        self.assertIn("ищет документ в after_tests_db по med_id", manager_prompt)
        self.assertIn("относятся к manager и интерфейсу", ORCHESTRATOR_PROMPT)
        self.assertIn("current_device", manager_prompt)
        self.assertIn("На экран Домой", manager_prompt)
        self.assertIn("Установить приложение", manager_prompt)
        self.assertIn("ярлыке, рабочем столе", ORCHESTRATOR_PROMPT)
        self.assertIn("отдельный закреплённый диалог «Контроль питания»", manager_prompt)
        self.assertIn("Кнопка с символом весов в шапке этого диалога", manager_prompt)
        self.assertIn("«Параметры тела» с", manager_prompt)
        self.assertIn("Через 14 дней при наличии не", manager_prompt)
        self.assertIn("20 подтверждённых записей", manager_prompt)
        self.assertIn("кнопка «Анализ питания»", manager_prompt)
        self.assertIn("отдельный закреплённый чат «Чат с Витой»", manager_prompt)
        self.assertIn("«Новый диалог» → «Чат с Витой»", manager_prompt)
        self.assertIn("Вита — ИИ-помощник команды психологов", manager_prompt)
        self.assertIn("доступный всем", manager_prompt)
        self.assertIn("Не утверждай, что для", manager_prompt)
        self.assertIn("доступа нужно сначала пройти мастер-класс", manager_prompt)
        weight_prompt = inspect.getsource(LLMService.weight_control_turn)
        self.assertIn("говори тепло, доброжелательно и по-человечески", weight_prompt)
        self.assertIn("без стыда, давления", weight_prompt)
        self.assertIn("body_measurements", weight_prompt)

    def test_all_agents_can_explain_and_reasonably_recommend_weight_control(self):
        for profile in PROFILES.values():
            with self.subTest(profile=profile.id):
                prompt = " ".join(profile.prompt.split())
                self.assertIn("«Новый диалог» → «Контроль питания»", prompt)
                self.assertIn("кнопка с символом весов", prompt)
                self.assertIn("«Контроль веса»", prompt)
                self.assertIn("«Время питания»", prompt)
                self.assertIn("«Параметры тела»", prompt)
                self.assertIn("14 дней", prompt)
                self.assertIn("Обоснованно предложи чат", prompt)
                self.assertIn("Не предлагай чат механически", prompt)

    def test_agents_can_explain_messenger_linking_with_current_status(self):
        manager_prompt = PROFILES["manager"].prompt
        self.assertIn("«Привязать мессенджер» находится в меню функций", manager_prompt)
        self.assertIn("Telegram ID, MAX ID, код или пароль", manager_prompt)
        self.assertIn("сохраняется тот же профиль", manager_prompt)
        self.assertIn("messenger_access", manager_prompt)
        self.assertIn("Вопросы о привязке, входе или восстановлении", ORCHESTRATOR_PROMPT)
        runtime = json.loads(LLMService.runtime_context([], {}, {
            "_messenger_access": {
                "is_anonymous": False,
                "linked_providers": ["telegram"],
                "available_providers": ["telegram", "max"],
            },
        }))
        self.assertEqual(runtime["messenger_access"]["linked_providers"], ["telegram"])
        self.assertEqual(runtime["messenger_access"]["available_providers"], ["telegram", "max"])

    def test_user_language_and_supported_topics_are_clear(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        agents_script = (project_root / "static" / "agents.js").read_text(encoding="utf-8")
        manager_script = (project_root / "static" / "manager.js").read_text(encoding="utf-8")
        public_ui = index + script

        self.assertIn("Я Ольга, ваш помощник", script)
        self.assertIn("Ольга", index)
        self.assertIn("Помощник", index)
        self.assertIn("name: 'Ольга'", agents_script)
        self.assertIn("role: 'Помощник'", agents_script)
        self.assertIn("state.active = 'manager'", script)
        self.assertIn("$('#handoffBanner').classList.add('hidden')", script)
        self.assertIn("Ольга · Помощник", manager_script)
        for retired_name in ("Мария", "Ирина", "Дмитрий", "Анна", "Сергей", "Елена", "Максим"):
            self.assertNotIn(retired_name, agents_script)
        for retired_role in ("ИИ-менеджер", "Терапевт", "Кардиолог", "Невролог", "Дерматолог", "Педиатр", "Психолог"):
            self.assertNotIn(retired_role, agents_script)
        self.assertIn("Задавайте вопросы о здоровье, питании, спорте", script)
        self.assertNotIn("AI-оркестратор", public_ui)
        self.assertNotIn("Команда агентов", public_ui)
        self.assertNotIn("План проекта", public_ui)
        self.assertNotIn("Медицинский помощник", public_ui)
        self.assertNotIn("медицинский помощник", public_ui.lower())
        self.assertNotIn('id="stateQuestions"', index)
        self.assertNotIn("Осталось вопросов", script)
        self.assertNotIn("Вопросы собраны", script)

        manager_prompt = PROFILES["manager"].prompt
        lifestyle_prompt = PROFILES["general"].prompt
        self.assertIn("медицине, симптомах, профилактике", manager_prompt)
        self.assertIn("спорте, физических нагрузках", manager_prompt)
        self.assertIn("работе самого сервиса", manager_prompt)
        self.assertIn("не решай постороннюю задачу", manager_prompt)
        self.assertIn("спорт, нагрузки, восстановление, сон, питание", ORCHESTRATOR_PROMPT)
        self.assertIn("respond + manager", ORCHESTRATOR_PROMPT)
        self.assertIn("Не выполняй задачи про программирование", lifestyle_prompt)

    def test_chat_attachment_button_uses_paperclip_icon(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        styles = (project_root / "static" / "styles.css").read_text(encoding="utf-8")
        button = index.split('class="attach-button"', 1)[1].split('</button>', 1)[0]
        self.assertIn('id="attachButton"', button)
        self.assertIn('aria-label="Прикрепить файл"', button)
        self.assertIn('<svg viewBox="0 0 24 24"', button)
        self.assertNotIn('＋', button)
        self.assertIn('.attach-button svg', styles)

    def test_lab_result_helpers_normalize_med_id_and_extract_document_links(self):
        self.assertEqual(normalize_med_id(" 12345.0 "), "12345")
        self.assertEqual(normalize_med_id("LAB-2026_42"), "LAB-2026_42")
        self.assertEqual(
            extract_urls("https://example.test/a.pdf и https://docs.google.com/document/d/abc"),
            ("https://example.test/a.pdf", "https://docs.google.com/document/d/abc"),
        )
        with self.assertRaises(ValueError):
            normalize_med_id("../небезопасно")
        documents = lab_result_documents([
            "https://docs.google.com/document/d/document-123/edit",
            "https://drive.google.com/file/d/file-456/view",
        ])
        self.assertEqual(len(documents), 2)
        self.assertEqual(
            documents[0]["analysis_url"],
            "https://docs.google.com/document/d/document-123/export/pdf",
        )
        self.assertIn("export=download", documents[1]["analysis_url"])
        self.assertNotEqual(documents[0]["id"], documents[1]["id"])

    def test_lab_result_pdf_value_estimate_uses_actual_catalog_price(self):
        text = "Триглицериды ЛПВП ЛПНП"
        self.assertEqual(
            recognized_analytes(text), {"triglycerides", "hdl", "ldl"},
        )
        estimate = estimate_catalog_value([text], [{
            "id": "lipids", "includes": "Триглицериды, ЛПВП, ЛПНП", "price": 2300,
        }])
        self.assertEqual(estimate["estimated_amount"], 2300)
        self.assertEqual(estimate["matched_exam_ids"], ["lipids"])
        self.assertEqual(estimate["confidence"], 1.0)

    def test_lab_result_value_does_not_double_count_nested_basic_package(self):
        text = (
            "Ферритин Железо ТТГ АЛТ АСТ Общий белок "
            "Т3 свободный Т4 свободный С-реактивный белок Эстрадиол"
        )
        estimate = estimate_catalog_value([text], [
            {
                "id": "fatigue_basic",
                "includes": "Ферритин, железо, ТТГ",
                "price": 3500,
            },
            {
                "id": "fatigue_extended",
                "includes": (
                    "Ферритин, железо, ТТГ, АЛТ, АСТ, общий белок, "
                    "св Т3, св Т4, С-РБ. Ж: эстрадиол. М: тестостерон"
                ),
                "price": 5700,
            },
        ])
        self.assertEqual(estimate["matched_exam_ids"], ["fatigue_extended"])
        self.assertEqual(estimate["estimated_amount"], 5700)

    def test_example_lab_pdf_has_extractable_ca125_text(self):
        source = Path(__file__).resolve().parents[1] / "static" / "example-lab-result.pdf"
        text = extract_pdf_text(source.read_bytes())
        self.assertIn("ca125", recognized_analytes(text))

    def test_lab_pdf_uses_limited_ocr_when_text_layer_is_empty(self):
        def fake_run(command, **kwargs):
            if "pdftoppm" in str(command[0]):
                Path(f"{command[-1]}-1.png").write_bytes(b"png")
                return SimpleNamespace(stdout=b"", stderr=b"")
            return SimpleNamespace(
                stdout="СА 125 10,20 Ед/мл".encode("utf-8"), stderr=b"",
            )

        with patch("backend.lab_result_valuation.extract_pdf_text", return_value=""), \
             patch("backend.lab_result_valuation.shutil.which", side_effect=lambda name: name), \
             patch("backend.lab_result_valuation.subprocess.run", side_effect=fake_run) as run:
            text, used_ocr = extract_pdf_text_with_ocr(b"%PDF-test")
        self.assertTrue(used_ocr)
        self.assertIn("ca125", recognized_analytes(text))
        pdftoppm_command = run.call_args_list[0].args[0]
        self.assertIn("8", pdftoppm_command)
        self.assertIn("150", pdftoppm_command)

    def test_lab_result_analytics_event_matches_actual_lookup_status(self):
        self.assertEqual(_lab_result_analytics_event("found"), "lab_results_found")
        self.assertEqual(_lab_result_analytics_event("processing"), "lab_results_processing")
        self.assertEqual(_lab_result_analytics_event("not_found"), "lab_results_not_found")
        self.assertEqual(_lab_result_analytics_event("unexpected"), "lab_results_error")
        self.assertTrue({
            "lab_results_found", "lab_results_processing",
            "lab_results_not_found", "lab_results_error",
        }.issubset(analytics.ALLOWED_EVENTS))

    def test_manager_lab_results_payload_resolves_live_documents(self):
        detail = {
            "lab": {
                "tube_number": "MED-STAFF-42",
                "documents": [{
                    "title": "Сохранённый документ",
                    "url": "https://example.test/old.pdf",
                }],
            },
        }
        with patch(
            "backend.main.lookup_lab_results",
            return_value=LabResult(
                "MED-STAFF-42", "found",
                ("https://example.test/old.pdf", "https://example.test/new.pdf"),
            ),
        ):
            payload = _manager_lab_results_payload(detail)

        self.assertEqual(payload["status"], "found")
        self.assertEqual(payload["tube_number"], "MED-STAFF-42")
        self.assertEqual(
            [item["url"] for item in payload["documents"]],
            ["https://example.test/old.pdf", "https://example.test/new.pdf"],
        )

    def test_manager_lab_results_route_is_available_to_doctor(self):
        class FakeHandler:
            path = "/api/manager/conversations/conversation-1/lab-results"
            response = None

            def _manager_authorized(self):
                return {"id": 7, "display_name": "Врач", "role": "doctor"}

            def _json(self, status, payload):
                self.response = (status, payload)
                return self.response

        handler = FakeHandler()
        detail = {"lab": {"tube_number": "MED-DOCTOR", "documents": []}}
        with (
            patch(
                "backend.main.db.manager_conversation_detail",
                return_value=detail,
            ) as conversation_detail,
            patch(
                "backend.main.lookup_lab_results",
                return_value=LabResult(
                    "MED-DOCTOR", "found", ("https://example.test/doctor.pdf",),
                ),
            ),
        ):
            ConsiliumHandler.do_GET(handler)

        self.assertEqual(handler.response[0], 200)
        self.assertEqual(handler.response[1]["status"], "found")
        self.assertEqual(
            handler.response[1]["documents"][0]["url"],
            "https://example.test/doctor.pdf",
        )
        conversation_detail.assert_called_once_with("conversation-1", "doctor")

    def test_manager_lab_results_route_rejects_psychologist(self):
        class FakeHandler:
            path = "/api/manager/conversations/conversation-1/lab-results"
            response = None

            def _manager_authorized(self):
                return {"id": 8, "display_name": "Психолог", "role": "psychologist"}

            def _json(self, status, payload):
                self.response = (status, payload)
                return self.response

        handler = FakeHandler()
        ConsiliumHandler.do_GET(handler)
        self.assertEqual(handler.response[0], 403)

    def test_text_results_request_asks_for_tube_without_calling_ai(self):
        chel_id = "chel_lab_without_tube"
        db.ensure_user(chel_id)
        try:
            db.set_current_chel_id(chel_id)
            fake = FakeLLM()
            response = ConversationOrchestrator(fake).process(
                None, "Как получить результаты анализов?"
            )
            self.assertEqual(response.action, "lab_results_prompt")
            self.assertIn("нужен номер пробирки", response.assistant_message["content"])
            self.assertEqual(fake.route_calls, [])
            self.assertEqual(fake.answer_calls, [])
        finally:
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_text_results_request_returns_saved_document_without_calling_ai(self):
        chel_id = "chel_lab_with_tube"
        db.ensure_user(chel_id)
        try:
            db.set_current_chel_id(chel_id)
            db.save_profile({"tube_number": "MED-42", "sex": "female"})
            fake = FakeLLM()
            with patch(
                "backend.orchestrator.lookup_lab_results",
                return_value=LabResult("MED-42", "found", ("https://example.test/result.pdf",)),
            ):
                response = ConversationOrchestrator(fake).process(
                    None, "Покажи мои результаты анализов"
                )
            self.assertEqual(response.action, "lab_results_found")
            self.assertIn("https://example.test/result.pdf", response.assistant_message["content"])
            self.assertEqual(
                response.assistant_message["metadata"]["lab_result_urls"],
                ["https://example.test/result.pdf"],
            )
            self.assertEqual(
                response.assistant_message["metadata"]["lab_result_documents"][0]["url"],
                "https://example.test/result.pdf",
            )
            self.assertEqual(fake.route_calls, [])
            self.assertEqual(fake.answer_calls, [])
        finally:
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_send_analyses_to_chat_phrase_returns_document_cards(self):
        chel_id = "chel_lab_send_to_chat"
        db.ensure_user(chel_id)
        try:
            db.set_current_chel_id(chel_id)
            db.save_profile({"tube_number": "MED-CHAT", "sex": "male"})
            fake = FakeLLM()
            with patch(
                "backend.orchestrator.lookup_lab_results",
                return_value=LabResult(
                    "MED-CHAT",
                    "found",
                    ("https://example.test/one.pdf", "https://example.test/two.pdf"),
                ),
            ):
                response = ConversationOrchestrator(fake).process(
                    None, "Пришли мои анализы в чат"
                )
            documents = response.assistant_message["metadata"]["lab_result_documents"]
            self.assertEqual(response.action, "lab_results_found")
            self.assertEqual(len(documents), 2)
            self.assertEqual(documents[1]["title"], "Результаты анализов · документ 2")
            self.assertEqual(fake.route_calls, [])
        finally:
            db.set_current_chel_id(chel_id)
            db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_lab_interpretation_uses_profile_and_persistent_cache(self):
        chel_id = "chel_lab_interpret_cache"
        db.ensure_user(chel_id)
        try:
            db.set_current_chel_id(chel_id)
            db.save_profile({
                "tube_number": "MED-CACHE",
                "sex": "female",
                "age": 42,
                "conditions": ["Гипертония"],
            })
            fake = FakeLLM()
            service = ConversationOrchestrator(fake)
            lab_result = LabResult(
                "MED-CACHE",
                "found",
                ("https://example.test/result-a.pdf", "https://example.test/result-b.pdf"),
            )
            with patch("backend.orchestrator.lookup_lab_results", return_value=lab_result):
                first = service.process(None, "Расшифруй мои анализы")
                second = service.interpret_lab_results(first.conversation_id, "all")

            self.assertEqual(first.action, "lab_interpretation")
            self.assertFalse(first.assistant_message["metadata"]["interpretation_cached"])
            self.assertTrue(second.assistant_message["metadata"]["interpretation_cached"])
            self.assertEqual(len(fake.interpret_calls), 1)
            self.assertEqual(fake.interpret_calls[0]["profile"]["age"], 42)
            self.assertEqual(len(fake.interpret_calls[0]["documents"]), 2)

            document_id = lab_result_documents(lab_result.urls)[0]["id"]
            with patch("backend.orchestrator.lookup_lab_results", return_value=lab_result):
                single = service.interpret_lab_results(first.conversation_id, document_id)
            self.assertEqual(len(fake.interpret_calls), 2)
            self.assertEqual(
                single.assistant_message["metadata"]["lab_result_urls"],
                ["https://example.test/result-a.pdf"],
            )

            db.save_profile({
                **db.get_profile(),
                "tube_number": "MED-CACHE",
                "age": 43,
            })
            with patch("backend.orchestrator.lookup_lab_results", return_value=lab_result):
                refreshed = service.interpret_lab_results(first.conversation_id, "all")
            self.assertFalse(refreshed.assistant_message["metadata"]["interpretation_cached"])
            self.assertEqual(len(fake.interpret_calls), 3)
        finally:
            db.set_current_chel_id(chel_id)
            db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_lab_interpretation_request_uses_file_urls_and_disables_provider_storage(self):
        service = LLMService()
        captured = {}

        def fake_request(payload):
            captured.update(payload)
            return {
                "output": [{
                    "type": "message",
                    "content": [{"type": "output_text", "text": "Готовая расшифровка"}],
                }],
            }

        with patch.object(service, "_request", side_effect=fake_request):
            answer = service.interpret_lab_results(
                {"age": 35, "sex": "male", "tube_number": "SECRET"},
                [{
                    "url": "https://example.test/view",
                    "analysis_url": "https://example.test/result.pdf",
                    "title": "Документ",
                }],
                scope_label="Один документ",
            )
        self.assertEqual(answer, "Готовая расшифровка")
        self.assertFalse(captured["store"])
        content = captured["input"][0]["content"]
        self.assertEqual(content[1]["type"], "input_file")
        self.assertEqual(content[1]["file_url"], "https://example.test/result.pdf")
        self.assertNotIn("filename", content[1])
        self.assertNotIn("file_id", content[1])
        self.assertNotIn("file_data", content[1])
        self.assertNotIn("SECRET", json.dumps(content, ensure_ascii=False))

    def test_ai_usage_cost_separates_cached_tokens_and_does_not_double_reasoning(self):
        record = usage_record({
            "model": "gpt-5.6-sol",
            "usage": {
                "input_tokens": 1000,
                "input_tokens_details": {"cached_tokens": 200},
                "output_tokens": 100,
                "output_tokens_details": {"reasoning_tokens": 40},
                "total_tokens": 1100,
            },
        }, {
            "model": "gpt-5.6-sol",
            "text": {"format": {"name": "agent_result"}},
        }, "chel_cost_test")
        self.assertEqual(record["operation"], "agent_response")
        self.assertEqual(record["cached_input_tokens"], 200)
        self.assertEqual(record["reasoning_tokens"], 40)
        # 800 * $5/M + 200 * $0.50/M + 100 * $30/M.
        self.assertAlmostEqual(record["total_cost_usd"], 0.0071, places=9)

    def test_successful_openai_request_is_recorded_in_admin_costs(self):
        service = LLMService()
        response_payload = {
            "model": "gpt-5.6-luna",
            "usage": {
                "input_tokens": 500,
                "input_tokens_details": {"cached_tokens": 100},
                "output_tokens": 50,
                "output_tokens_details": {"reasoning_tokens": 20},
                "total_tokens": 550,
            },
            "output": [],
        }

        class FakeResponse:
            def __enter__(self): return self
            def __exit__(self, *args): return False
            def read(self): return json.dumps(response_payload).encode("utf-8")

        before = db.admin_ai_costs("all")["all_time"]["requests"]
        with (
            patch("backend.llm.settings", SimpleNamespace(openai_api_key="test-key", llm_provider="openai")),
            patch("backend.llm.urllib.request.urlopen", return_value=FakeResponse()),
        ):
            service._request({
                "model": "gpt-5.6-luna",
                "text": {"format": {"name": "route_decision"}},
            })
            service._request({
                "model": "gpt-5.6-luna",
                "text": {"format": {"name": "health_passport"}},
            })
        costs = db.admin_ai_costs("all")
        self.assertEqual(costs["all_time"]["requests"], before + 2)
        self.assertTrue(any(item["model"] == "gpt-5.6-luna" for item in costs["by_model"]))
        self.assertTrue(any(item["operation"] == "routing" for item in costs["by_operation"]))
        self.assertTrue(any(item["operation"] == "health_passport" for item in costs["by_operation"]))
        self.assertTrue(costs["pricing"])

    def test_gender_choices_are_limited_to_female_and_male(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        profile_select = index.split('id="profileSex"', 1)[1].split("</select>", 1)[0]
        self.assertIn('value="female"', profile_select)
        self.assertIn('value="male"', profile_select)
        self.assertNotIn('value="intersex"', profile_select)
        self.assertNotIn('value="other"', profile_select)
        sex_question = script.split("{ key:'sex'", 1)[1].split("},", 1)[0]
        self.assertNotIn("intersex", sex_question)
        self.assertNotIn("'other'", sex_question)

    def test_lab_documents_have_individual_and_combined_interpretation_controls(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        styles = (project_root / "static" / "styles.css").read_text(encoding="utf-8")
        self.assertIn("расшифровать по одному или все вместе", index)
        self.assertIn('data-lab-interpret="${escapeAttr(document.id)}"', script)
        self.assertIn('data-lab-interpret="all"', script)
        self.assertIn('data-lab-specialist="${escapeAttr(document.id)}"', script)
        self.assertIn('data-lab-specialist="all"', script)
        self.assertIn("/api/lab-results/interpret", script)
        self.assertIn("/api/lab-results/specialist-analysis", script)
        self.assertIn(".lab-document-card", styles)
        self.assertIn(".lab-interpret-all", styles)
        self.assertIn("function labInterpretationMarkup", script)
        self.assertIn("lab-report-section", script)
        self.assertIn(".message-row.lab-interpretation", styles)

    def test_lab_interpretation_requests_minimum_profile_before_ai(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        styles = (project_root / "static" / "styles.css").read_text(encoding="utf-8")
        backend_source = (project_root / "backend" / "main.py").read_text(encoding="utf-8")

        self.assertIn('id="interpretationProfileModal"', index)
        self.assertIn('id="interpretationProfileSex"', index)
        self.assertIn('id="interpretationProfileAge"', index)
        self.assertIn('id="interpretationProfileHeight"', index)
        self.assertIn('id="interpretationProfileWeight"', index)
        self.assertIn("function interpretationProfileComplete", script)
        self.assertIn("openInterpretationProfileModal(consultationRequest ? 'consultation' : 'human_chat');", script)
        self.assertIn("await openLabResults();", script)
        self.assertIn("await chooseHumanSpecialistChat();", script)
        self.assertNotIn("Сначала завершите короткую анкету", backend_source)
        self.assertIn(".interpretation-profile-modal", styles)
        self.assertEqual(
            ConsiliumHandler._interpretation_profile_missing({
                "sex": "female", "age": 40, "height_cm": 168, "weight_kg": 65,
            }),
            [],
        )
        self.assertEqual(
            ConsiliumHandler._interpretation_profile_missing({
                "preferred_name": "Полная анкета", "company_inn": "1234567890",
                "sex": "male", "age": 35, "height_cm": 195, "weight_kg": 109,
                "smoking": "current", "alcohol": "weekly", "activity": "medium",
            }),
            [],
        )
        self.assertEqual(
            ConsiliumHandler._interpretation_profile_missing({"sex": "male"}),
            ["age", "height_cm", "weight_kg"],
        )

    def test_regular_ai_chat_has_no_questionnaire_or_minimum_profile_gate(self):
        project_root = Path(__file__).resolve().parents[1]
        backend_source = (project_root / "backend" / "main.py").read_text(encoding="utf-8")
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")

        chat_route = backend_source.split('if path != "/api/chat":', 1)[1].split(
            "    def _create_max_auth_link", 1,
        )[0]
        process_message = script.split("async function processMessage(text, options = {})", 1)[1].split(
            "function addSystemError", 1,
        )[0]
        self.assertNotIn("get_onboarding", chat_route)
        self.assertNotIn("_interpretation_profile_missing", chat_route)
        self.assertNotIn("interpretationProfileComplete", process_message)
        self.assertEqual(script.count("if (!interpretationProfileComplete())"), 3)

    def test_failed_chat_message_has_inline_retry_action(self):
        project_root = Path(__file__).resolve().parents[1]
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        styles = (project_root / "static" / "styles.css").read_text(encoding="utf-8")
        process_message = script.split("async function processMessage(text, options = {})", 1)[1].split(
            "function addSystemError", 1,
        )[0]

        self.assertIn("Ошибка отправки", script)
        self.assertIn("data-message-retry", script)
        self.assertIn("markMessageSendError(userMessageRow)", process_message)
        self.assertNotIn("addSystemError(error.message)", process_message)
        self.assertIn("retry: Boolean(options.existingRow)", process_message)
        self.assertIn(".message-row.user.has-send-error", script)
        self.assertIn("failedRow.dataset.messageId = String(message.id)", script)
        self.assertIn(".message-send-error", styles)

    def test_ai_markdown_uses_shared_safe_rich_text_renderer(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        manager_html = (project_root / "manager.html").read_text(encoding="utf-8")
        app_script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        manager_script = (project_root / "static" / "manager.js").read_text(encoding="utf-8")
        rich_script = (project_root / "static" / "rich-text.js").read_text(encoding="utf-8")
        rich_styles = (project_root / "static" / "rich-text.css").read_text(encoding="utf-8")

        self.assertIn('/static/rich-text.js?v=20260929-loose-lists-v1', index)
        self.assertIn('/static/rich-text.js?v=20260929-loose-lists-v1', manager_html)
        self.assertIn('window.ConsiliumRichText.render(value)', app_script)
        self.assertIn('window.ConsiliumRichText.render(value)', manager_script)
        self.assertIn('function renderMarkdown(value)', rich_script)
        self.assertIn('function normalizeStandaloneNumberedItems(value)', rich_script)
        self.assertIn("result.push(marker[1] + ' ' + parts.join(' '))", rich_script)
        self.assertIn('escapeHtml(code.join', rich_script)
        self.assertIn('rich-table-scroll', rich_script)
        self.assertIn('.rich-table-scroll', rich_styles)
        self.assertIn('overflow-x:auto', rich_styles)

    def test_layout_prevents_desktop_shell_and_focus_from_scrolling_outside_frame(self):
        project_root = Path(__file__).resolve().parents[1]
        styles = (project_root / "static" / "styles.css").read_text(encoding="utf-8")
        app_script = (project_root / "static" / "app.js").read_text(encoding="utf-8")

        self.assertIn("grid-template-rows:minmax(0,1fr)", styles)
        self.assertIn(".app-shell > * { min-width: 0; min-height:0; }", styles)
        self.assertIn(".history-section { min-height:0; max-height:none; flex:1 1 auto;", styles)
        self.assertIn("grid-template-columns:28px minmax(0,1fr) minmax(32px,max-content)", styles)
        self.assertIn("min-width:32px; width:auto; height:24px; padding:0 6px", styles)
        self.assertIn("input.focus({ preventScroll: true })", app_script)

    def test_mobile_keyboard_dialog_history_and_back_navigation_are_stable(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        styles = (project_root / "static" / "styles.css").read_text(encoding="utf-8")
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")

        self.assertIn("viewport-fit=cover", index)
        self.assertIn("interactive-widget=resizes-content", index)
        self.assertIn('input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="file"])', styles)
        self.assertIn("font-size:16px !important", styles)
        self.assertIn('id="mobileDialogsButton"', index)
        self.assertNotIn('id="sidebarDialogsTab"', index)
        self.assertNotIn('id="sidebarTeamTab"', index)
        self.assertNotIn('id="agentList"', index)
        self.assertIn('id="mobileConversationCount"', index)
        self.assertIn("--app-top: 0px", styles)
        self.assertIn("top:var(--app-top,0px)", styles)
        self.assertIn(".sidebar .conversation-list", styles)
        self.assertIn("window.visualViewport?.addEventListener('scroll'", script)
        self.assertIn("document.documentElement.style.setProperty('--app-top'", script)
        self.assertIn("function closeTopUiLayer()", script)
        self.assertIn("window.addEventListener('popstate'", script)
        self.assertIn("Закрыть Консилиум?", script)
        self.assertIn("history.pushState", script)
        self.assertIn("items.map(item =>", script)
        self.assertIn("function conversationSummary(item)", script)
        self.assertNotIn("items.slice(0, 8)", script)
        escape_handler = script.split("document.addEventListener('keydown', event => {", 1)[1].split("});", 1)[0]
        self.assertIn("closeTopUiLayer();", escape_handler)

    def test_user_ui_hides_agent_roster_and_advanced_council_actions(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        main_source = (project_root / "backend" / "main.py").read_text(encoding="utf-8")
        prompts = (project_root / "backend" / "prompts.py").read_text(encoding="utf-8")

        self.assertNotIn('id="agentList"', index)
        self.assertNotIn('id="secondOpinionButton"', index)
        self.assertNotIn('id="councilButton"', index)
        self.assertNotIn('id="councilModal"', index)
        self.assertNotIn("Нужен API-ключ", index + script)
        self.assertNotIn("Укажите OPENAI_API_KEY", index + script)
        self.assertNotIn('/api/second-opinion', main_source)
        self.assertNotIn('/api/council', main_source)
        self.assertNotIn("«Второе мнение»", prompts)
        self.assertIn('id="capabilityExaminations"', index)
        self.assertIn("Выбор и оплата дополнительных обследований", index)
        self.assertIn("openExaminationsFromCapabilities", script)
        self.assertIn("state.returnToChatAfterExaminations = true", script)
        self.assertIn("function renderCurrentExamSelectionSummary()", script)
        self.assertIn("У вас выбраны обследования", script)
        self.assertIn('data-onboarding-action="edit-current-exams"', script)
        self.assertIn('data-onboarding-action="close-current-exams"', script)
        self.assertIn("if (returnDirectlyToChat) return openMainApp({ skipIntro:true })", script)
        self.assertIn("editProfileFromChatExamFlow", script)

    def test_admin_dashboard_token_is_required_and_compared_exactly(self):
        expected = "dashboard-secret-" + ("x" * 32)
        self.assertTrue(admin_token_valid(f"Bearer {expected}", expected))
        self.assertFalse(admin_token_valid(f"Bearer {expected}x", expected))
        self.assertFalse(admin_token_valid(expected, expected))
        self.assertFalse(admin_token_valid("Bearer anything", ""))

    def test_admin_dashboard_aggregates_without_medical_content(self):
        data = db.admin_dashboard(days=7, limit=20)
        self.assertEqual(len(data["activity"]), 7)
        self.assertFalse(data["privacy"]["message_content_included"])
        self.assertFalse(data["privacy"]["medical_profile_content_included"])
        self.assertIn("users_total", data["summary"])
        self.assertIn("human_pending", data["summary"])
        self.assertIn("tracked_devices", data["summary"])
        self.assertIn("devices", data)
        self.assertEqual(
            set(data["tables"]),
            {"users", "conversations", "human_requests"},
        )
        user_fields = set(data["tables"]["users"][0]) if data["tables"]["users"] else set()
        conversation_fields = (
            set(data["tables"]["conversations"][0])
            if data["tables"]["conversations"] else set()
        )
        for forbidden in {"content", "conditions", "medications", "allergies", "notes"}:
            self.assertNotIn(forbidden, user_fields)
            self.assertNotIn(forbidden, conversation_fields)

    def test_pending_link_and_first_screen_view_are_not_counted_as_users(self):
        pending_browser_id = "chel_pending_browser_choice"
        db.ensure_user(pending_browser_id, pending=True)
        messenger_login = db.create_messenger_login("max", "pending-link-user", legacy_chel_id=88001)
        try:
            self.assertEqual(
                db.admin_table("users", "pending_browser_choice", limit=10)["total"],
                0,
            )
            self.assertEqual(
                db.admin_table("users", messenger_login["chel_id"], limit=10)["total"],
                0,
            )

            db.set_current_chel_id(pending_browser_id)
            registered = db.mark_current_user_registered("anonymous")
            self.assertEqual(registered["registration_method"], "anonymous")
            self.assertTrue(registered["registered_at"])
            self.assertEqual(
                db.admin_table("users", "pending_browser_choice", limit=10)["total"],
                1,
            )

            db.set_current_chel_id(messenger_login["chel_id"])
            db.mark_current_user_registered("max")
            self.assertEqual(
                db.admin_table("users", messenger_login["chel_id"], limit=10)["total"],
                1,
            )
        finally:
            for chel_id in (pending_browser_id, messenger_login["chel_id"]):
                db.set_current_chel_id(chel_id)
                db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

        project_root = Path(__file__).resolve().parents[1]
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        main_source = (project_root / "backend" / "main.py").read_text(encoding="utf-8")
        self.assertIn("/api/register-choice", script)
        self.assertIn('db.mark_current_user_registered(provider)', main_source)
        self.assertIn('db.ensure_user(candidate, pending=True, from_manager=from_manager)', main_source)

    def test_manager_attribution_is_immutable_and_counts_examination_selection(self):
        users = (
            ("chel_attr_manager1_a", "manager_1", True),
            ("chel_attr_manager1_b", "manager_1", False),
            ("chel_attr_manager2_a", "manager_2", True),
        )
        try:
            for chel_id, manager, selected in users:
                db.ensure_user(chel_id, pending=True, from_manager=manager)
                db.set_current_chel_id(chel_id)
                db.mark_current_user_registered("anonymous")
                if selected:
                    db.save_onboarding(status="payment", selected_tests=["lipids"])

            db.ensure_user(
                "chel_attr_manager1_a", pending=True, from_manager="another_manager",
            )
            with db.connection() as conn:
                stored = conn.execute(
                    "SELECT from_manager FROM users WHERE chel_id = ?",
                    ("chel_attr_manager1_a",),
                ).fetchone()[0]
            self.assertEqual(stored, "manager_1")

            report = db.admin_manager_attribution("all")
            managers = {item["from_manager"]: item for item in report["managers"]}
            self.assertEqual(managers["manager_1"]["users"], 2)
            self.assertEqual(managers["manager_1"]["manager_name"], "Красильникова")
            self.assertEqual(managers["manager_1"]["users_with_examinations"], 1)
            self.assertEqual(managers["manager_1"]["examination_conversion"], 50.0)
            self.assertEqual(managers["manager_2"]["users"], 1)
            self.assertEqual(managers["manager_2"]["manager_name"], "Аминева")
            self.assertEqual(managers["manager_2"]["users_with_examinations"], 1)
            self.assertEqual(db.from_manager_name("manager_10"), "Черниговцев")
            self.assertEqual(db.from_manager_name("custom_source"), "custom_source")

            table = db.admin_table("users", "manager_1", limit=10)
            self.assertEqual(table["total"], 2)
            self.assertTrue(all(row["from_manager"] == "manager_1" for row in table["rows"]))
        finally:
            for chel_id, _, _ in users:
                db.set_current_chel_id(chel_id)
                db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_rop_link_marks_existing_manager_user_and_open_orders(self):
        chel_id = "chel_rop_existing_manager"
        now = datetime.now(timezone.utc).isoformat()
        try:
            db.ensure_user(chel_id, pending=True, from_manager="manager_4")
            with db.connection() as conn:
                conn.execute(
                    """INSERT INTO payment_orders
                       (id,chel_id,idempotence_key,selection_fingerprint,status,
                        amount_kopecks,items,created_at,updated_at)
                       VALUES (?,?,?,?,?,?,?,?,?)""",
                    (
                        "rop-open-order", chel_id, "rop-open-key", "rop-open-fp",
                        "pending", 90000, "[]", now, now,
                    ),
                )
                conn.commit()

            marked = db.mark_user_rop_link(chel_id)
            self.assertTrue(marked["rop_link_at"])
            self.assertEqual(marked["from_manager"], "manager_4")
            with db.connection() as conn:
                order = conn.execute(
                    "SELECT rop_link FROM payment_orders WHERE id='rop-open-order'"
                ).fetchone()
            self.assertEqual(order["rop_link"], 1)

            db.set_current_chel_id(chel_id)
            db.save_onboarding(status="payment", selected_tests=["lipids"])
            new_order = db.create_payment_order()
            private = db.payment_order_private(new_order["id"])
            self.assertEqual(private["rop_link"], 1)
        finally:
            with db.connection() as conn:
                conn.execute("DELETE FROM payment_orders WHERE chel_id=?", (chel_id,))
                conn.execute("DELETE FROM onboarding_state WHERE chel_id=?", (chel_id,))
                conn.execute("DELETE FROM users WHERE chel_id=?", (chel_id,))
                conn.commit()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

        main_source = (
            Path(__file__).resolve().parents[1] / "backend" / "main.py"
        ).read_text(encoding="utf-8")
        self.assertIn('query.get("rop", [""])[0]', main_source)
        self.assertIn("db.mark_user_rop_link(session_chel_id)", main_source)

    def test_rop_link_mark_survives_messenger_identity_merge(self):
        source_id = "chel_rop_anonymous_source"
        target_id = "chel_rop_existing_account"
        try:
            db.ensure_user(source_id, pending=True)
            db.ensure_user(target_id, pending=True, from_manager="manager_7")
            db.mark_user_rop_link(source_id)
            with db._write_lock, db.connection() as conn:
                db._move_link_attribution(conn, source_id, target_id)
                conn.commit()
                target = conn.execute(
                    "SELECT from_manager,rop_link_at FROM users WHERE chel_id=?",
                    (target_id,),
                ).fetchone()
            self.assertEqual(target["from_manager"], "manager_7")
            self.assertTrue(target["rop_link_at"])
        finally:
            with db.connection() as conn:
                conn.execute(
                    "DELETE FROM users WHERE chel_id IN (?,?)", (source_id, target_id),
                )
                conn.commit()

    def test_manager_first_arrivals_require_page_open_but_not_registration(self):
        pending_id = "chel_manager_arrival_pending"
        registered_id = "chel_manager_arrival_registered"
        outside_id = "chel_manager_arrival_outside"
        delayed_id = "chel_manager_arrival_delayed"
        masterclass_id = "chel_manager_arrival_masterclass"
        returning_id = "chel_manager_arrival_returning_device"
        technical_id = "chel_manager_arrival_technical"
        masterclass_link_id = ""
        try:
            db.ensure_user(pending_id, pending=True, from_manager="manager_1")
            db.ensure_user(registered_id, pending=True, from_manager="manager_2")
            db.set_current_chel_id(registered_id)
            db.mark_current_user_registered("anonymous")
            db.ensure_user(outside_id, pending=True, from_manager="manager_1")
            db.ensure_user(delayed_id, pending=True, from_manager="manager_2")
            db.ensure_user(masterclass_id, pending=True, from_manager="manager_1")
            db.ensure_user(returning_id, pending=True, from_manager="manager_1")
            db.ensure_user(technical_id, pending=True, from_manager="manager_1")
            for chel_id in (
                pending_id, registered_id, outside_id, delayed_id, returning_id,
            ):
                db.set_current_chel_id(chel_id)
                db.record_device_access(
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0",
                )
            db.set_current_chel_id(returning_id)
            db.record_device_access(
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Firefox/120.0",
            )
            db.set_current_chel_id(masterclass_id)
            link = db.provision_masterclass_access(
                "7707083893", "ООО Исключаемый мастер-класс", "masterclass_1",
                "manager-arrival-masterclass-token-2035-0001",
            )
            masterclass_link_id = link["id"]
            db.record_masterclass_access(link["access_token"], masterclass_id)
            db.record_device_access(
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0",
            )
            with db.connection() as conn:
                conn.execute(
                    "UPDATE users SET created_at=? WHERE chel_id IN (?,?,?)",
                    (
                        "2035-07-14T12:00:00+00:00",
                        pending_id, registered_id, technical_id,
                    ),
                )
                conn.execute(
                    "UPDATE users SET created_at=? WHERE chel_id=?",
                    ("2035-07-13T12:00:00+00:00", outside_id),
                )
                conn.execute(
                    "UPDATE users SET created_at=? WHERE chel_id=?",
                    ("2035-07-13T12:00:00+00:00", delayed_id),
                )
                conn.execute(
                    """UPDATE user_device_stats
                    SET first_seen_at=?, last_seen_at=?
                    WHERE chel_id IN (?,?,?)""",
                    (
                        "2035-07-14T12:00:00+00:00",
                        "2035-07-14T12:00:00+00:00",
                        pending_id, registered_id, delayed_id,
                    ),
                )
                conn.execute(
                    """UPDATE user_device_stats
                    SET first_seen_at=?, last_seen_at=? WHERE chel_id=?""",
                    (
                        "2035-07-13T12:00:00+00:00",
                        "2035-07-13T12:00:00+00:00",
                        outside_id,
                    ),
                )
                conn.execute(
                    """UPDATE user_device_stats
                    SET first_seen_at=?, last_seen_at=?
                    WHERE chel_id=? AND browser='Chrome'""",
                    (
                        "2035-07-13T12:00:00+00:00",
                        "2035-07-13T12:00:00+00:00",
                        returning_id,
                    ),
                )
                conn.execute(
                    """UPDATE user_device_stats
                    SET first_seen_at=?, last_seen_at=?
                    WHERE chel_id=? AND browser='Firefox'""",
                    (
                        "2035-07-14T12:00:00+00:00",
                        "2035-07-14T12:00:00+00:00",
                        returning_id,
                    ),
                )
                conn.execute(
                    """UPDATE user_device_stats
                    SET first_seen_at=?, last_seen_at=? WHERE chel_id=?""",
                    (
                        "2035-07-14T12:00:00+00:00",
                        "2035-07-14T12:00:00+00:00",
                        masterclass_id,
                    ),
                )
                conn.execute(
                    """UPDATE masterclass_access_users
                    SET first_seen_at=?, last_seen_at=? WHERE chel_id=?""",
                    (
                        "2035-07-14T11:59:59+00:00",
                        "2035-07-14T11:59:59+00:00",
                        masterclass_id,
                    ),
                )
                conn.commit()

            report = db.admin_manager_first_arrivals("2035-07-14", "2035-07-14")
            managers = {item["from_manager"]: item for item in report["managers"]}
            self.assertEqual(report["total_users"], 3)
            self.assertEqual(report["attributed_users"], 3)
            self.assertEqual(managers["manager_1"]["users"], 1)
            self.assertEqual(managers["manager_2"]["users"], 2)
            self.assertEqual(
                db.admin_first_arrival_count(
                    "30", "2035-07-14", "2035-07-14",
                ),
                3,
            )
        finally:
            for chel_id in (
                pending_id, registered_id, outside_id, delayed_id,
                masterclass_id, returning_id, technical_id,
            ):
                db.set_current_chel_id(chel_id)
                db.reset_current_user()
            if masterclass_link_id:
                with db.connection() as conn:
                    conn.execute(
                        "DELETE FROM masterclass_access_links WHERE id=?",
                        (masterclass_link_id,),
                    )
                    conn.commit()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_admin_table_searches_full_allowlisted_views(self):
        chel_id = "chel_dashboard_search_1234"
        db.ensure_user(chel_id)
        try:
            db.set_current_chel_id(chel_id)
            conversation = db.create_conversation("Скрытый медицинский заголовок")
            db.add_message(
                conversation["id"], "user",
                "Этот медицинский текст не должен попасть в дашборд",
            )
            users = db.admin_table("users","dashboard_search",limit=10)
            conversations = db.admin_table(
                "conversations",conversation["id"][:12],limit=10,
            )
            self.assertEqual(users["total"],1)
            self.assertEqual(users["rows"][0]["chel_id"],chel_id)
            self.assertEqual(conversations["total"],1)
            self.assertNotIn("content",conversations["rows"][0])
            self.assertNotIn("title",conversations["rows"][0])
            self.assertEqual(db.admin_table("users","%")["total"],0)
            with self.assertRaises(ValueError):
                db.admin_table("messages","")
        finally:
            db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_admin_users_table_filters_registration_dates_and_returns_counts(self):
        january_id = "chel_date_filter_january"
        february_id = "chel_date_filter_february"
        db.ensure_user(january_id)
        db.ensure_user(february_id)
        try:
            db.set_current_chel_id(january_id)
            january_conversation = db.create_conversation("Январский диалог")
            db.add_message(january_conversation["id"], "user", "Одно сообщение")
            db.set_current_chel_id(february_id)
            february_conversation = db.create_conversation("Февральский диалог")
            for index in range(3):
                db.add_message(february_conversation["id"], "user", f"Сообщение {index}")
            with db.connection() as conn:
                conn.execute(
                    "UPDATE users SET created_at = ?, registered_at = ? WHERE chel_id = ?",
                    ("2099-01-15T10:00:00+00:00", "2099-01-15T10:00:00+00:00", january_id),
                )
                conn.execute(
                    "UPDATE users SET created_at = ?, registered_at = ? WHERE chel_id = ?",
                    ("2099-02-20T10:00:00+00:00", "2099-02-20T10:00:00+00:00", february_id),
                )
                conn.commit()

            result = db.admin_table(
                "users", "date_filter", limit=10,
                created_from="2099-02-01", created_to="2099-02-28",
            )
            self.assertGreaterEqual(result["overall_total"], 2)
            self.assertEqual(result["period_total"], 1)
            self.assertEqual(result["total"], 1)
            self.assertEqual(result["rows"][0]["chel_id"], february_id)
            self.assertEqual(result["created_from"], "2099-02-01")
            self.assertEqual(result["created_to"], "2099-02-28")

            created_ascending = db.admin_table(
                "users", "date_filter", limit=10, sort="created_at", order="asc",
            )
            created_descending = db.admin_table(
                "users", "date_filter", limit=10, sort="created_at", order="desc",
            )
            self.assertEqual(created_ascending["rows"][0]["chel_id"], january_id)
            self.assertEqual(created_descending["rows"][0]["chel_id"], february_id)
            self.assertEqual(created_ascending["sort"], "created_at")
            self.assertEqual(created_ascending["order"], "asc")
            messages_ascending = db.admin_table(
                "users", "date_filter", limit=10, sort="messages", order="asc",
            )
            messages_descending = db.admin_table(
                "users", "date_filter", limit=10, sort="messages", order="desc",
            )
            self.assertEqual(messages_ascending["rows"][0]["chel_id"], january_id)
            self.assertEqual(messages_descending["rows"][0]["chel_id"], february_id)
            with self.assertRaises(ValueError):
                db.admin_table("users", sort="messages", order="sideways")

            no_search_match = db.admin_table(
                "users", "january", limit=10,
                created_from="2099-02-01", created_to="2099-02-28",
            )
            self.assertEqual(no_search_match["period_total"], 1)
            self.assertEqual(no_search_match["total"], 0)
            with self.assertRaises(ValueError):
                db.admin_table(
                    "users", created_from="2099-03-01", created_to="2099-02-01",
                )
        finally:
            with db.connection() as conn:
                conn.execute(
                    "DELETE FROM users WHERE chel_id IN (?, ?)",
                    (january_id, february_id),
                )
                conn.commit()
            db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_device_statistics_classify_and_aggregate_page_openings(self):
        chel_id = "chel_device_stats_1234"
        android_ua = (
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 "
            "Chrome/126.0.0.0 Mobile Safari/537.36"
        )
        iphone_ua = (
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) "
            "AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1"
        )
        windows_ua = (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36 Edg/126.0"
        )
        self.assertEqual(db.classify_user_agent(iphone_ua)["device_type"], "ios")
        self.assertEqual(db.classify_user_agent(windows_ua)["browser"], "Edge")
        self.assertEqual(db.classify_user_agent("Googlebot/2.1")["device_type"], "bot")
        db.ensure_user(chel_id)
        try:
            db.set_current_chel_id(chel_id)
            db.record_device_access(android_ua)
            db.record_device_access(android_ua)
            db.record_device_access(windows_ua)
            devices = db.admin_table("devices", chel_id, limit=10)
            self.assertEqual(devices["total"], 2)
            android = next(
                item for item in devices["rows"] if item["device_type"] == "android"
            )
            self.assertEqual(android["operating_system"], "Android")
            self.assertEqual(android["browser"], "Chrome")
            self.assertEqual(android["visit_count"], 2)
            self.assertEqual(db.current_device()["operating_system"], "Windows")
            dashboard = db.admin_dashboard(days=7)
            self.assertTrue(any(
                item["operating_system"] == "Android"
                for item in dashboard["operating_systems"]
            ))
            self.assertTrue(any(
                item["browser"] == "Edge" for item in dashboard["browsers"]
            ))
            self.assertIsNone(db.record_device_access("Googlebot/2.1"))
        finally:
            db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_dashboard_files_exist_without_user_menu_entry(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        dashboard = (project_root / "dashboard.html").read_text(encoding="utf-8")
        script = (project_root / "static" / "dashboard.js").read_text(encoding="utf-8")
        styles = (project_root / "static" / "dashboard.css").read_text(encoding="utf-8")
        self.assertNotIn('id="menuDashboardButton"', index)
        self.assertNotIn('id="menuMemoryButton"', index)
        self.assertNotIn('id="mobileTeamButton"', index)
        self.assertIn('id="menuProfileButton"', index)
        self.assertIn('id="profileMemoryTitle"', index)
        self.assertIn('id="memoryList"', index)
        self.assertIn("Мои данные", index)
        self.assertIn('id="summaryGrid"', dashboard)
        self.assertIn('id="usersTable"', dashboard)
        self.assertIn('id="usersSearch"', dashboard)
        self.assertIn('id="usersTotalCount"', dashboard)
        self.assertIn('id="usersPeriodCount"', dashboard)
        self.assertIn('id="usersPeriod"', dashboard)
        self.assertIn('id="usersDateFrom"', dashboard)
        self.assertIn('id="usersDateTo"', dashboard)
        self.assertIn('id="conversationsNext"', dashboard)
        self.assertIn('id="deviceDistribution"', dashboard)
        self.assertIn('id="osDistribution"', dashboard)
        self.assertIn('id="browserDistribution"', dashboard)
        self.assertIn('id="devicesTable"', dashboard)
        self.assertIn('id="devicesAdminTable" hidden', dashboard)
        self.assertIn('id="conversationsAdminTable" hidden', dashboard)
        self.assertIn('id="humanRequestsAdminTable" hidden', dashboard)
        self.assertNotIn("['dashboard-devices-table'", script)
        self.assertNotIn("['dashboard-conversations'", script)
        self.assertNotIn("['dashboard-requests'", script)
        self.assertNotIn("devices:{apiName:'devices'", script)
        self.assertNotIn("conversations:{apiName:'conversations'", script)
        self.assertNotIn("requests:{apiName:'human_requests'", script)
        self.assertIn("renderDevices", script)
        self.assertIn("created_from", script)
        self.assertIn("Новых за период", script)
        self.assertIn('id="managerCreateForm"', dashboard)
        self.assertIn('id="examinationsTab"', dashboard)
        self.assertIn('id="costsTab"', dashboard)
        self.assertIn('id="favoritesTab"', dashboard)
        self.assertIn('id="favoritesAdminView"', dashboard)
        self.assertIn('id="favoritesGrid"', dashboard)
        self.assertIn('id="metric2Tab"', dashboard)
        self.assertIn('id="metric2AdminView"', dashboard)
        self.assertIn('id="metric2Flow"', dashboard)
        self.assertIn('id="metric2StandardFlow"', dashboard)
        self.assertIn('id="metric2ResultFlow"', dashboard)
        self.assertIn('id="metric2Modal"', dashboard)
        self.assertIn('id="analyticsDateFrom" type="date"', dashboard)
        self.assertIn('id="analyticsDateTo" type="date"', dashboard)
        self.assertIn('id="paymentAnalyticsSummary"', dashboard)
        self.assertIn('id="paymentStatusDistribution"', dashboard)
        self.assertIn('id="paymentRecentTable"', dashboard)
        self.assertIn('id="metric2DateFrom" type="date"', dashboard)
        self.assertIn('id="metric2DateTo" type="date"', dashboard)
        self.assertIn('<option value="" selected disabled>Выберите период</option>', dashboard)
        self.assertIn('id="metric2Apply" disabled', dashboard)
        self.assertIn('id="metric2PeriodPrompt"', dashboard)
        self.assertIn("/api/admin/metric2", script)
        self.assertIn("if (!selection.selected)", script)
        self.assertIn("showMetric2PeriodPrompt();", script)
        self.assertIn("period:selection.period || 'all'", script)
        metric2_loader = script[
            script.index("async function loadMetric2"):
            script.index("function showReofferDiagnosticStatus")
        ]
        self.assertLess(
            metric2_loader.index("if (!selection.selected)"),
            metric2_loader.index("adminReportFetch(`/api/admin/metric2"),
        )
        self.assertIn("function appendDateRange", script)
        self.assertIn("params.set('date_from', dateFrom)", script)
        self.assertIn("function metric2PreviewMarkup", script)
        self.assertIn("function openMetric2Screen", script)
        self.assertIn("flow:metric2ActiveFlow", script)
        self.assertIn("row.dataset.metric2Screen = item.screen_id", script)
        self.assertIn("screenLink.dataset.metric2Screen", script)
        self.assertIn("metric2-route-note", script)
        self.assertIn("item.explanation", script)
        self.assertIn(".metric2-screen-row", styles)
        self.assertIn(".metric2-flow-tabs", styles)
        self.assertIn(".metric2-modal-layout", styles)
        self.assertIn(".metric2-transition-row:hover", styles)
        self.assertIn('id="costSummaryGrid"', dashboard)
        self.assertIn('id="costModelsTable"', dashboard)
        self.assertIn('id="examinationForm"', dashboard)
        self.assertIn('id="examinationName"', dashboard)
        self.assertIn('id="examinationDescription"', dashboard)
        self.assertIn('id="examinationPrice"', dashboard)
        self.assertIn('id="examinationCompetitorPrice"', dashboard)
        self.assertIn('id="examinationPriceWithoutDiscount"', dashboard)
        self.assertIn('Цена с учётом скидки, ₽', dashboard)
        self.assertIn('фактическая цена продажи и оплаты', dashboard)
        self.assertIn('id="examinationCompetitorLabel"', dashboard)
        self.assertIn('id="examinationRetailPriceLabel"', dashboard)
        self.assertIn('id="examinationDiscountPriceLabel"', dashboard)
        self.assertIn('id="showExaminationCompetitorPrice"', dashboard)
        self.assertIn('id="showExaminationRetailPrice"', dashboard)
        self.assertIn('id="showExaminationDiscountPrice"', dashboard)
        self.assertIn('id="examinationList"', dashboard)
        self.assertIn('id="staffList"', dashboard)
        self.assertIn('id="staffPassword" type="text" minlength="6"', dashboard)
        self.assertIn('id="staffTelegramId"', dashboard)
        self.assertIn('id="staffMaxId"', dashboard)
        self.assertIn('id="staffRole"', dashboard)
        self.assertIn('id="staffNotifyRequests"', dashboard)
        self.assertIn('id="staffNotifyMessages"', dashboard)
        self.assertIn('О расшифровках и оплаченных консультациях', script)
        self.assertIn('О сообщениях в активных расшифровках', script)
        self.assertIn('id="userDataCleanupForm"', dashboard)
        self.assertIn('id="userDataCleanupId"', dashboard)

        self.assertNotIn('id="deleteMyDataButton"', dashboard)
        self.assertIn("/api/admin/users/delete-data", script)
        self.assertNotIn("/api/admin/my-user-id", script)
        self.assertIn("X-Consilium-Action':'delete-user-data'", script)
        self.assertNotIn('data-staff-action="cleanup-user"', script)
        self.assertIn("ID сотрудника:", script)
        self.assertIn('data-staff-action="role"', script)
        self.assertIn('data-staff-action="telegram-link"', script)
        self.assertIn('data-staff-action="max-link"', script)
        self.assertIn('class="staff-card-content"', script)
        self.assertIn('class="staff-channel-row"', script)
        self.assertIn('class="staff-card-actions"', script)
        self.assertIn(".staff-card-content { display:grid", styles)
        self.assertIn("@media (max-width:520px)", styles)
        self.assertIn('class="panel funnel-panel"', dashboard)
        self.assertIn(".funnel-panel .panel-heading { align-items:stretch; flex-direction:column; }", styles)
        self.assertIn(".funnel-row .funnel-label { grid-column:1/-1; width:100%; }", styles)
        self.assertIn(".funnel-mode-tabs { display:grid;", styles)
        self.assertIn("sessionStorage", script)
        self.assertIn("Authorization:`Bearer ${token || ''}`", script)
        self.assertIn("/api/admin/table", script)
        self.assertIn('data-table-sort="created_at"', dashboard)
        self.assertIn('data-table-sort="messages"', dashboard)
        self.assertIn("function updateTableSortIndicators(state)", script)
        self.assertIn("sort:state.sort,order:state.order", script)
        self.assertIn(".table-sort", styles)
        self.assertIn("/api/admin/managers", script)
        self.assertIn("/api/admin/examinations", script)
        self.assertIn("/api/admin/ai-costs", script)
        self.assertIn("renderCostSummary", script)
        self.assertIn("function renderPaymentAnalytics", script)
        self.assertIn("FAVORITES_KEY", script)
        self.assertIn("function decorateFavoriteSources()", script)
        self.assertIn("function renderFavorites()", script)
        self.assertIn("loadFavoriteSources", script)
        self.assertIn("data-favorite-toggle", script)
        self.assertIn(".dashboard.show-favorites", styles)
        self.assertIn(".favorites-grid", styles)
        self.assertIn("let dashboardLoading = false", script)
        self.assertIn("if (dashboardLoading) return", script)
        self.assertIn("response.status === 429 && method === 'GET'", script)
        self.assertIn("retryAttempt < 3", script)
        self.assertIn("Promise.all(Object.keys(tableStates).map(key => loadTable(key)))", script)
        self.assertIn("loadAdminViewData(activeAdminView)", script)
        self.assertIn("adminGetRequests", script)
        self.assertIn("admin-panel-loader", script)
        self.assertIn(".admin-panel-loader", styles)
        self.assertIn('id="adminTopProgress"', dashboard)
        self.assertIn("function setTopProgress", script)
        self.assertIn("const wasActive = topProgressRequests > 0", script)
        self.assertIn(".admin-top-progress", styles)
        self.assertLess(
            dashboard.index('id="adminTopProgress"'),
            dashboard.index('class="login-card"'),
        )
        report_fetch = script[
            script.index("async function adminReportFetch"):
            script.index("function showManagerStatus")
        ]
        self.assertLess(
            report_fetch.index("setTopProgress(true, label)"),
            report_fetch.index("while (Date.now() - startedAt < 120000)"),
        )
        self.assertIn("finally", report_fetch)
        self.assertIn("setTopProgress(false)", report_fetch)
        self.assertIn("z-index:1000", styles)
        self.assertNotIn("setInterval(() => loadDashboard(),60000)", script)
        self.assertNotIn("автообновление раз в минуту", script)
        self.assertIn("следующее обновление только по кнопке", script)
        self.assertIn("const loadedAdminViews = new Set()", script)
        self.assertIn("if (!force && loadedAdminViews.has(view)) return", script)
        self.assertIn("loadAdminViewData(activeAdminView, {force:true})", script)
        self.assertIn("if (sessionStorage.getItem(TOKEN_KEY))", script)
        self.assertLess(
            script.index("sessionStorage.setItem(TOKEN_KEY,token);", script.index("async function loadDashboard")),
            script.index("loadAdminViewData(activeAdminView, {force:true})", script.index("async function loadDashboard")),
        )
        self.assertIn("saveExamination", script)
        self.assertIn("manageExamination", script)
        self.assertIn('data-staff-action="delete"', script)
        self.assertIn("method:'DELETE'", script)
        self.assertIn("@media (max-width:700px)", styles)

    def test_metric2_preview_copy_and_controls_match_real_onboarding(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        app = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        script = (project_root / "static" / "dashboard.js").read_text(encoding="utf-8")
        analytics_source = (project_root / "backend" / "analytics.py").read_text(encoding="utf-8")
        main_source = (project_root / "backend" / "main.py").read_text(encoding="utf-8")

        questions = app.split("const onboardingQuestions = [", 1)[1].split("];", 1)[0]
        for field in ("title", "lead", "placeholder"):
            for value in re.findall(rf"{field}:'((?:\\'|[^'])*)'", questions):
                self.assertIn(value, script, f"Метрика 2.0 не повторяет {field}: {value}")
        for label in re.findall(r"\['[^']+','([^']+)'\]", questions):
            self.assertIn(label, script, f"Нет варианта ответа в превью: {label}")

        for text in (
            "Продолжить с Telegram", "Продолжить с MAX", "Подтверждение через бота",
            "Войти анонимно", "Понимаю, продолжить", "Какой размер текста вам удобен?",
            "Я не на мед-осмотр",
            "Выбрать обследования", "Всё равно отказаться", "Ничего не выбирать",
            "Оплатить онлайн", "Оплатить на медосмотре", "Понятно",
            "Привязать мессенджер", "Установить приложение", "Установлю позже",
            "Перейти в Консилиум", "Указать на карте тела",
        ):
            self.assertIn(text, index + app, f"Кнопка отсутствует в приложении: {text}")
            self.assertIn(text, script, f"Кнопка отсутствует в Метрике 2.0: {text}")

        self.assertIn("trackOnboardingAction('select_option'", app)
        self.assertIn('"id": "select_option"', analytics_source)
        self.assertIn('"label": "Выбор варианта ответа"', analytics_source)
        self.assertIn("report[\"examinations\"] = db.list_examinations()", main_source)
        self.assertNotIn("Краткое пояснение к вопросу", script)
        self.assertNotIn("Вариант ответа", script)

        screens = {item["id"]: item for item in analytics._metric2_screen_definitions()}
        self.assertNotIn("exam_offer", screens)
        self.assertNotIn("exam_catalog", screens)
        inn_actions = {item["id"] for item in screens["question_company_inn"]["actions"]}
        notes_actions = {item["id"] for item in screens["question_notes"]["actions"]}
        self.assertEqual(inn_actions, {"answer", "not_medical_exam"})
        self.assertEqual(
            next(item for item in screens["question_company_inn"]["actions"] if item["id"] == "not_medical_exam")["target"],
            "not_medical_exam_info",
        )
        self.assertEqual(
            {item["id"] for item in screens["not_medical_exam_info"]["actions"]},
            {"back", "continue"},
        )
        self.assertEqual(
            next(item for item in screens["not_medical_exam_info"]["actions"] if item["id"] == "continue")["target"],
            "exam_selection_no_questionnaire",
        )
        self.assertIn("skip", notes_actions)
        self.assertIn("open_body_map", notes_actions)
        body_map = screens["question_body_map"]
        self.assertEqual(body_map["parent_id"], "question_notes")
        self.assertEqual(
            {item["id"] for item in body_map["actions"]},
            {"return_with_selection", "return_without_selection"},
        )
        body_map_actions = {item["id"]: item for item in body_map["actions"]}
        self.assertEqual(body_map_actions["return_with_selection"]["label"], "Сохранили отметку")
        self.assertEqual(body_map_actions["return_without_selection"]["label"], "Вернулись без отметки")
        self.assertIn("Также можно отметить область тела и симптом на карте.", app)
        self.assertIn("Также можно отметить область тела и симптом на карте.", script)
        self.assertIn("openQuestionnaireBodyMap", app)
        self.assertIn("questionnaireBodySymptomText", app)
        notes_finish = next(item for item in screens["question_notes"]["actions"] if item["id"] == "answer")
        notes_skip = next(item for item in screens["question_notes"]["actions"] if item["id"] == "skip")
        self.assertEqual(notes_finish["target"], "exam_selection")
        self.assertEqual(notes_skip["target"], "exam_selection")
        selection_back = next(item for item in screens["exam_selection"]["actions"] if item["id"] == "back")
        self.assertEqual(selection_back["target"], "question_notes")
        self.assertEqual(screens["exam_objection"]["parent_id"], "exam_selection")
        self.assertIn("screen.id === 'question_company_inn'", script)
        self.assertIn("action.id !== 'skip'", script)
        skipped_completion = screens["completion_skipped"]
        self.assertEqual(skipped_completion["parent_id"], "exam_objection")
        self.assertTrue(skipped_completion["branch"])
        self.assertTrue(skipped_completion["display_as_main"])
        self.assertIn("screen.branch && !screen.display_as_main", script)
        self.assertEqual(
            {item["id"] for item in skipped_completion["actions"]},
            {"install", "continue", "link_messenger"},
        )
        self.assertIn("payment_processing", screens)
        self.assertIn("payment_success", screens)
        self.assertIn("payment_result", screens)
        self.assertEqual(
            {item["id"] for item in screens["payment_result"]["actions"]},
            {"retry", "purchases", "back"},
        )
        self.assertIn(screens["payment"]["actions"][0]["target"], {"payment_processing", "payment_unavailable"})

    def test_manager_messenger_api_and_deep_link_are_present(self):
        project_root = Path(__file__).resolve().parents[1]
        main_source = (project_root / "backend" / "main.py").read_text(encoding="utf-8")
        manager_script = (project_root / "static" / "manager.js").read_text(encoding="utf-8")
        self.assertIn('/api/bot/manager-bind', main_source)
        self.assertIn('/api/bot/manager-notifications', main_source)
        self.assertIn('/messenger-link', main_source)
        self.assertIn("get('conversation')", manager_script)

    def test_admin_can_create_authenticate_and_disable_manager(self):
        with self.assertRaises(ValueError):
            db.admin_create_staff("Короткий пароль", "short.pass", "12345")
        created = db.admin_create_staff("Ольга Иванова", "olga.test", "123456")
        self.assertEqual(created["login"], "olga.test")
        self.assertNotIn("password_hash", created)
        self.assertIsNone(db.authenticate_staff("olga.test", "wrong-password"))

        authenticated = db.authenticate_staff("OLGA.TEST", "123456")
        self.assertEqual(authenticated["user"]["display_name"], "Ольга Иванова")
        self.assertEqual(
            db.get_staff_session(authenticated["token"])["login"], "olga.test",
        )

        updated = db.admin_update_staff(
            created["id"], display_name="Ольга", password="654321",
        )
        self.assertEqual(updated["display_name"], "Ольга")
        self.assertIsNone(db.get_staff_session(authenticated["token"]))
        next_login = db.authenticate_staff("olga.test", "654321")
        self.assertIsNotNone(next_login)

        disabled = db.admin_update_staff(created["id"], is_active=False)
        self.assertFalse(disabled["is_active"])
        self.assertIsNone(db.get_staff_session(next_login["token"]))
        self.assertIsNone(db.authenticate_staff("olga.test", "654321"))
        self.assertTrue(db.admin_delete_staff(created["id"]))
        self.assertFalse(db.admin_delete_staff(created["id"]))
        self.assertFalse(any(
            item["id"] == created["id"] for item in db.admin_list_staff()
        ))

    def test_doctor_role_receives_only_specialist_analysis_queue_and_notification(self):
        suffix = str(int(datetime.now(timezone.utc).timestamp() * 1_000_000))
        manager = db.admin_create_staff(
            "Менеджер очереди", f"manager.{suffix}", "123456",
            telegram_id=f"71{suffix[-8:]}", role="manager",
        )
        doctor = db.admin_create_staff(
            "Врач расшифровки", f"doctor.{suffix}", "123456",
            telegram_id=f"72{suffix[-8:]}", role="doctor",
        )
        chel_id = f"chel_doctor_{suffix}"
        db.ensure_user(chel_id)
        db.set_current_chel_id(chel_id)
        try:
            conversation = db.create_conversation("Анализ специалистом")
            confirmed, created = db.confirm_human_chat(
                conversation["id"], "D-TEST01", recipient_role="doctor",
                human_channel="paid_consultation",
            )
            self.assertTrue(created)
            self.assertEqual(confirmed["human_recipient_role"], "doctor")
            self.assertNotIn(
                conversation["id"],
                [item["id"] for item in db.manager_list_conversations(
                    "", "open", staff_role="manager",
                )],
            )
            self.assertEqual(
                db.manager_list_conversations("", "open", staff_role="doctor")[0]["id"],
                conversation["id"],
            )
            self.assertIsNone(db.manager_conversation_detail(
                conversation["id"], "manager",
            ))
            self.assertIsNotNone(db.manager_conversation_detail(
                conversation["id"], "doctor",
            ))
            self.assertEqual(db.enqueue_manager_notifications(
                "new_request", conversation["id"], recipient_role="doctor",
            ), 1)
            self.assertEqual(db.enqueue_manager_notifications(
                "new_request", conversation["id"], recipient_role="manager",
                request_kind="doctor_consultation",
                message_text="Обсудить результаты анализов",
            ), 1)
            notifications = db.claim_manager_notifications("telegram")
            matching = [item for item in notifications if item["conversation_id"] == conversation["id"]]
            self.assertEqual(len(matching), 2)
            self.assertEqual(
                {item["recipient_id"] for item in matching},
                {doctor["telegram_id"], manager["telegram_id"]},
            )
            self.assertEqual(
                {item["payload"]["recipient_role"] for item in matching},
                {"doctor", "manager"},
            )
            self.assertTrue(all(
                "manager?conversation=" in item["payload"]["manager_url"]
                for item in matching
            ))
            with self.assertRaises(ValueError):
                db.manager_add_reply(
                    conversation["id"], "Ответ чужой роли", "Менеджер", "manager",
                )
            reply = db.manager_add_reply(
                conversation["id"], "Расшифровка готова", "Доктор", "doctor",
            )
            self.assertEqual(reply["metadata"]["staff_role"], "doctor")
            closed = db.manager_close_conversation(
                conversation["id"], "Доктор", "doctor",
            )
            self.assertEqual(closed["human_status"], "closed")
            self.assertTrue(closed["ai_enabled"])
            remaining = db.claim_manager_notifications("telegram")
            self.assertFalse(any(
                item["conversation_id"] == conversation["id"] for item in remaining
            ))
            with self.assertRaises(ValueError):
                db.add_user_message_waiting_for_manager(
                    conversation["id"], "У меня появился дополнительный вопрос",
                )
        finally:
            db.set_current_chel_id("chel_test_default")
            db.admin_delete_staff(manager["id"])
            db.admin_delete_staff(doctor["id"])

    def test_manager_messenger_binding_and_notification_outbox(self):
        manager = db.admin_create_staff(
            "Ирина Уведомления", "irina.notify", "123456",
            notify_new_requests=True, notify_new_messages=True,
        )
        binding_token = db.create_staff_messenger_token(manager["id"], "telegram")
        binding = db.bind_staff_messenger(
            binding_token["token"], "telegram", "112233", "112233",
        )
        self.assertEqual(binding["staff_id"], manager["id"])
        with self.assertRaises(ValueError):
            db.bind_staff_messenger(
                binding_token["token"], "telegram", "112233", "112233",
            )

        chel_id = f"chel_notify_{manager['id']}"
        db.ensure_user(chel_id)
        db.set_current_chel_id(chel_id)
        try:
            conversation = db.create_conversation("Уведомления")
            db.update_conversation(
                conversation["id"], active_agent="manager", context_summary="{}",
                status="waiting_human", human_status="pending",
                human_ticket_id="H-NOTIFY", human_channel="chat",
            )
            self.assertEqual(
                db.enqueue_manager_notifications("new_request", conversation["id"]), 1,
            )
            self.assertEqual(
                db.enqueue_manager_notifications("new_request", conversation["id"]), 0,
            )
            rebinding_token = db.create_staff_messenger_token(manager["id"], "telegram")
            db.bind_staff_messenger(
                rebinding_token["token"], "telegram", "223344", "223344",
            )
            notifications = db.claim_manager_notifications("telegram")
            notification = next(item for item in notifications if item["conversation_id"] == conversation["id"])
            self.assertEqual(notification["recipient_id"], "223344")
            self.assertIn("manager?conversation=", notification["payload"]["manager_url"])
            self.assertTrue(db.acknowledge_manager_notification(
                notification["id"], notification["lease_token"], True,
            ))
            self.assertEqual(
                db.enqueue_manager_notifications(
                    "new_request", conversation["id"], message_id=88,
                    message_text="Хочу купить чекап Здоровье сердца и сосудов",
                    request_kind="checkup_purchase",
                ),
                1,
            )
            purchase_item = next(
                item for item in db.claim_manager_notifications("telegram")
                if item["conversation_id"] == conversation["id"]
            )
            self.assertEqual(purchase_item["payload"]["request_kind"], "checkup_purchase")
            self.assertEqual(purchase_item["payload"]["title"], "Пользователь хочет купить чекап")
            self.assertIn("Здоровье сердца и сосудов", purchase_item["payload"]["body"])
            self.assertTrue(db.acknowledge_manager_notification(
                purchase_item["id"], purchase_item["lease_token"], True,
            ))
            self.assertEqual(
                db.enqueue_manager_notifications(
                    "new_message", conversation["id"], message_id=77,
                    message_text="Проверка отложенной повторной доставки",
                ),
                1,
            )
            retry_item = next(
                item for item in db.claim_manager_notifications("telegram")
                if item["conversation_id"] == conversation["id"]
            )
            self.assertTrue(db.acknowledge_manager_notification(
                retry_item["id"], retry_item["lease_token"], False, "bot not started",
            ))
            immediate = db.claim_manager_notifications("telegram")
            self.assertFalse(any(item["id"] == retry_item["id"] for item in immediate))
            self.assertEqual(
                db.enqueue_manager_notifications(
                    "new_message", conversation["id"], message_id=78,
                    message_text="Проверка необратимой ошибки доставки",
                ),
                1,
            )
            self.assertFalse(any(
                item["conversation_id"] == conversation["id"]
                for item in db.claim_manager_notifications("telegram")
            ))
            with db.connection() as connection:
                connection.execute(
                    "UPDATE manager_notification_outbox SET next_attempt_at=? WHERE id=?",
                    ("2000-01-01T00:00:00+00:00", retry_item["id"]),
                )
                connection.commit()
            permanent_item = next(
                item for item in db.claim_manager_notifications("telegram")
                if item["conversation_id"] == conversation["id"]
            )
            self.assertEqual(permanent_item["payload"]["message_count"], 2)
            self.assertIn(
                "Проверка необратимой ошибки доставки",
                permanent_item["payload"]["body"],
            )
            self.assertTrue(db.acknowledge_manager_notification(
                permanent_item["id"], permanent_item["lease_token"], False,
                "Bad Request: chat not found",
            ))
            with db.connection() as connection:
                permanent_status = connection.execute(
                    "SELECT status FROM manager_notification_outbox WHERE id=?",
                    (permanent_item["id"],),
                ).fetchone()[0]
            self.assertEqual(permanent_status, "failed")
            db.manager_close_conversation(conversation["id"], "Ирина Уведомления")
            self.assertEqual(
                db.enqueue_manager_notifications(
                    "request_cancelled", conversation["id"], message_id=89,
                    request_kind="checkup_purchase_cancelled",
                ),
                1,
            )
            cancelled_item = next(
                item for item in db.claim_manager_notifications("telegram")
                if item["conversation_id"] == conversation["id"]
            )
            self.assertEqual(cancelled_item["event_type"], "request_cancelled")
            self.assertEqual(cancelled_item["payload"]["title"], "Заявка на чекап отменена")
            self.assertEqual(
                cancelled_item["payload"]["request_kind"], "checkup_purchase_cancelled",
            )
            self.assertEqual(db.enqueue_manager_notifications(
                "weight_program_completed", conversation["id"], message_id=90,
            ), 1)
            self.assertEqual(db.enqueue_manager_notifications(
                "psychology_session_requested", conversation["id"], message_id=91,
            ), 1)
            db.admin_update_staff(manager["id"], notify_new_requests=False)
            with db.connection() as connection:
                pending_request_events = connection.execute(
                    """SELECT COUNT(*) FROM manager_notification_outbox
                    WHERE staff_user_id=?
                      AND event_type IN (
                        'new_request','request_cancelled','weight_program_completed',
                        'psychology_session_requested'
                      )
                      AND status NOT IN ('sent','cancelled')""",
                    (manager["id"],),
                ).fetchone()[0]
            self.assertEqual(pending_request_events, 0)
        finally:
            db.set_current_chel_id("chel_test_default")
            db.admin_delete_staff(manager["id"])

    def test_manager_message_notifications_are_grouped_and_reset_after_reply(self):
        suffix = secrets.token_hex(3)
        manager = db.admin_create_staff(
            "Менеджер группировки", f"notify.group.{suffix}", "123456",
            telegram_id=f"7{int.from_bytes(secrets.token_bytes(5), 'big')}",
            notify_new_requests=True, notify_new_messages=True,
        )
        chel_id = f"chel_notify_group_{suffix}"
        db.ensure_user(chel_id)
        try:
            db.set_current_chel_id(chel_id)
            conversation = db.create_conversation("Группировка уведомлений")
            db.update_conversation(
                conversation["id"], active_agent="manager", context_summary="{}",
                status="waiting_human", human_status="pending",
                human_ticket_id=f"H-{suffix}", human_channel="chat",
                ai_enabled=False,
            )
            self.assertGreaterEqual(db.enqueue_manager_notifications(
                "new_message", conversation["id"], message_id=1001,
                message_text="Первое сообщение",
            ), 1)
            first = next(
                item for item in db.claim_manager_notifications("telegram")
                if item["conversation_id"] == conversation["id"]
                and item["recipient_id"] == manager["telegram_id"]
            )
            self.assertEqual(first["payload"]["message_count"], 1)
            self.assertTrue(db.acknowledge_manager_notification(
                first["id"], first["lease_token"], True,
            ))

            db.enqueue_manager_notifications(
                "new_message", conversation["id"], message_id=1002,
                message_text="Второе сообщение",
            )
            db.enqueue_manager_notifications(
                "new_message", conversation["id"], message_id=1003,
                message_text="Третье и последнее сообщение",
            )
            with db.connection() as connection:
                pending = connection.execute(
                    """SELECT * FROM manager_notification_outbox
                    WHERE staff_user_id=? AND provider='telegram'
                      AND conversation_id=? AND event_type='new_message'
                      AND status='pending'""",
                    (manager["id"], conversation["id"]),
                ).fetchall()
            self.assertEqual(len(pending), 1)
            grouped_payload = json.loads(pending[0]["payload"])
            self.assertEqual(grouped_payload["message_count"], 2)
            self.assertEqual(grouped_payload["last_message"], "Третье и последнее сообщение")
            self.assertIn("2 новых сообщений", grouped_payload["body"])
            self.assertIsNotNone(pending[0]["next_attempt_at"])
            self.assertFalse(any(
                item["id"] == pending[0]["id"]
                for item in db.claim_manager_notifications("telegram")
            ))

            db.manager_add_reply(
                conversation["id"], "Спасибо, отвечаю вам", "Менеджер группировки",
            )
            with db.connection() as connection:
                status = connection.execute(
                    "SELECT status FROM manager_notification_outbox WHERE id=?",
                    (pending[0]["id"],),
                ).fetchone()[0]
            self.assertEqual(status, "cancelled")

            db.enqueue_manager_notifications(
                "new_message", conversation["id"], message_id=1004,
                message_text="Сообщение после ответа менеджера",
            )
            after_reply = next(
                item for item in db.claim_manager_notifications("telegram")
                if item["conversation_id"] == conversation["id"]
                and item["recipient_id"] == manager["telegram_id"]
            )
            self.assertEqual(after_reply["payload"]["message_count"], 1)
            self.assertIn("после ответа", after_reply["payload"]["body"])
            self.assertTrue(db.acknowledge_manager_notification(
                after_reply["id"], after_reply["lease_token"], True,
            ))

            db.enqueue_manager_notifications(
                "new_message", conversation["id"], message_id=1005,
                message_text="Сообщение до открытия диалога",
            )
            with db.connection() as connection:
                before_read = connection.execute(
                    """SELECT id FROM manager_notification_outbox
                    WHERE staff_user_id=? AND provider='telegram'
                      AND conversation_id=? AND event_type='new_message'
                      AND status='pending'""",
                    (manager["id"], conversation["id"]),
                ).fetchone()
            self.assertIsNotNone(before_read)
            self.assertIsNotNone(db.manager_mark_conversation_read(
                conversation["id"], manager["id"], "manager",
            ))
            with db.connection() as connection:
                read_status = connection.execute(
                    "SELECT status FROM manager_notification_outbox WHERE id=?",
                    (before_read["id"],),
                ).fetchone()[0]
            self.assertEqual(read_status, "cancelled")

            db.enqueue_manager_notifications(
                "new_message", conversation["id"], message_id=1006,
                message_text="Сообщение после открытия диалога",
            )
            after_read = next(
                item for item in db.claim_manager_notifications("telegram")
                if item["conversation_id"] == conversation["id"]
                and item["recipient_id"] == manager["telegram_id"]
            )
            self.assertEqual(after_read["payload"]["message_count"], 1)
            self.assertIn("после открытия", after_read["payload"]["body"])
        finally:
            db.set_current_chel_id(chel_id)
            db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")
            db.admin_delete_staff(manager["id"])

    def test_admin_can_create_update_and_delete_examinations(self):
        with self.assertRaises(ValueError):
            db.admin_create_examination("Т", "Коротко", "", -1)
        created = db.admin_create_examination(
            "Тестовый комплекс",
            "Описание тестового комплекса для проверки каталога.",
            "Анализ A, анализ B",
            2750,
            4300,
            3500,
            "Сравнить с рынком",
            "Цена без предложения",
            "Ваша цена",
            False,
            True,
            False,
            "Старое название тестового комплекса",
        )
        self.assertTrue(created["id"].startswith("exam_"))
        self.assertEqual(created["price"], 2750)
        self.assertEqual(created["competitor_price"], 4300)
        self.assertEqual(created["price_without_discount"], 3500)
        self.assertEqual(created["competitor_label"], "Сравнить с рынком")
        self.assertEqual(created["retail_price_label"], "Цена без предложения")
        self.assertEqual(created["discount_price_label"], "Ваша цена")
        self.assertEqual(created["show_competitor_price"], 0)
        self.assertEqual(created["show_retail_price"], 1)
        self.assertEqual(created["show_discount_price"], 0)
        self.assertEqual(created["default_name"], "Старое название тестового комплекса")
        self.assertTrue(any(
            item["id"] == created["id"] for item in db.list_examinations()
        ))

        updated = db.admin_update_examination(
            created["id"],
            "Обновлённый комплекс",
            "Новое подробное описание обследования.",
            "Анализ C",
            3100,
            4700,
            3900,
            "У других лабораторий",
            "Розничная стоимость",
            "Персональная стоимость",
            True,
            False,
            True,
            "Дефолтный тестовый комплекс",
        )
        self.assertEqual(updated["name"], "Обновлённый комплекс")
        self.assertEqual(updated["price"], 3100)
        self.assertEqual(updated["competitor_price"], 4700)
        self.assertEqual(updated["price_without_discount"], 3900)
        self.assertEqual(updated["competitor_label"], "У других лабораторий")
        self.assertEqual(updated["retail_price_label"], "Розничная стоимость")
        self.assertEqual(updated["discount_price_label"], "Персональная стоимость")
        self.assertEqual(updated["show_competitor_price"], 1)
        self.assertEqual(updated["show_retail_price"], 0)
        self.assertEqual(updated["show_discount_price"], 1)
        self.assertEqual(updated["default_name"], "Дефолтный тестовый комплекс")
        payload = public_onboarding(
            {"status": "exams", "selected_tests": []},
            {},
            db.list_examinations(),
        )
        self.assertTrue(any(
            item["id"] == created["id"] for item in payload["tests"]
        ))
        self.assertTrue(all("default_name" not in item for item in payload["tests"]))

        self.assertTrue(db.admin_delete_examination(created["id"]))
        self.assertFalse(db.admin_delete_examination(created["id"]))
        self.assertFalse(any(
            item["id"] == created["id"] for item in db.list_examinations()
        ))
        with self.assertRaisesRegex(ValueError, "больше цены с учётом скидки"):
            db.admin_create_examination(
                "Неверная скидка", "Подробное описание проверки.", "Анализ", 1000, 0, 900,
            )

    def test_manager_can_pause_ai_read_context_and_reply_in_same_chat(self):
        chel_id = "chel_manager_flow_1234"
        db.ensure_user(chel_id)
        try:
            db.set_current_chel_id(chel_id)
            db.save_profile({
                "preferred_name": "Тестовый пользователь", "age": 38,
                "sex": "male", "conditions": ["Гипертония"],
                "medications": ["Назначенный препарат"], "allergies": ["Пыльца"],
                "tube_number": "MED-777",
            })
            db.save_onboarding(status="complete", selected_tests=["lipids"])
            db.add_body_symptom({
                "region": "Грудь", "symptom_type": "Боль", "intensity": 4,
                "notes": "После нагрузки",
            })
            related_conversation = db.create_conversation("Предыдущий диалог")
            db.add_message(related_conversation["id"], "user", "Старый вопрос")
            conversation = db.create_conversation("Нужна консультация")
            db.add_message(conversation["id"], "user", "Хочу поговорить с менеджером")
            db.update_conversation(
                conversation["id"], active_agent="manager", context_summary="{}",
                status="waiting_human", human_status="pending",
                human_ticket_id="H-MGR001", human_channel="chat",
            )

            paused = db.manager_set_ai_enabled(
                conversation["id"], False, "Ольга",
            )
            self.assertFalse(paused["ai_enabled"])
            queued, updated = db.add_user_message_waiting_for_manager(
                conversation["id"], "Жду ответа человека",
            )
            self.assertTrue(queued["metadata"]["awaiting_manager"])
            self.assertFalse(updated["ai_enabled"])

            reply = db.manager_add_reply(
                conversation["id"], "Здравствуйте, я подключилась к диалогу.", "Ольга",
            )
            self.assertEqual(reply["metadata"]["sender_type"], "human_manager")
            self.assertEqual(reply["metadata"]["manager_name"], "Ольга")
            detail = db.manager_conversation_detail(conversation["id"])
            self.assertEqual(detail["profile"]["preferred_name"], "Тестовый пользователь")
            self.assertEqual(detail["profile"]["tube_number"], "MED-777")
            self.assertEqual(detail["symptoms"][0]["region"], "Грудь")
            self.assertEqual(detail["conversation"]["human_status"], "connected")
            self.assertFalse(detail["conversation"]["ai_enabled"])
            expected_exam_name = next(
                item["name"] for item in db.list_examinations() if item["id"] == "lipids"
            )
            self.assertEqual(
                detail["onboarding"]["selected_test_names"], [expected_exam_name],
            )
            self.assertTrue(any(
                item["action"] == "ai_mode" for item in detail["manager_actions"]
            ))

            updates = db.list_messages_after(conversation["id"], queued["id"])
            self.assertEqual(updates[-1]["content"], "Здравствуйте, я подключилась к диалогу.")
            self.assertEqual(updates[-1]["metadata"]["sender_type"], "human_manager")

            queue = db.manager_list_conversations("Тестовый", "ai_off")
            self.assertEqual(queue[0]["id"], conversation["id"])
            self.assertGreaterEqual(queue[0]["unanswered_user_messages"], 0)
            self.assertEqual(
                db.manager_list_conversations("тестовый", "ai_off")[0]["id"],
                conversation["id"],
            )
            self.assertEqual(
                db.manager_list_conversations("ТЕСТОВЫЙ", "ai_off")[0]["id"],
                conversation["id"],
            )
            grouped_queue = db.manager_list_conversations(
                "", "open", include_related=True,
            )
            self.assertEqual(
                {item["id"] for item in grouped_queue},
                {conversation["id"], related_conversation["id"]},
            )
            grouped_search = db.manager_list_conversations(
                related_conversation["id"], "all", include_related=True,
            )
            self.assertEqual(
                {item["id"] for item in grouped_search},
                {conversation["id"], related_conversation["id"]},
            )

            closed = db.manager_close_conversation(conversation["id"], "Ольга")
            self.assertEqual(closed["human_status"], "closed")
            self.assertTrue(closed["ai_enabled"])
            self.assertNotIn(
                conversation["id"],
                [item["id"] for item in db.manager_list_conversations("", "open")],
            )
            self.assertIn(
                conversation["id"],
                [item["id"] for item in db.manager_list_conversations("", "all")],
            )
            closed_detail = db.manager_conversation_detail(conversation["id"])
            self.assertTrue(any(
                item["action"] == "close" for item in closed_detail["manager_actions"]
            ))
        finally:
            db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_manager_unread_messages_are_cleared_per_staff_when_chat_is_opened(self):
        chel_id = "chel_manager_unread_1234"
        first = db.admin_create_staff(
            "Менеджер чтения один", "manager.read.one", "123456",
        )
        second = db.admin_create_staff(
            "Менеджер чтения два", "manager.read.two", "123456",
        )
        db.ensure_user(chel_id)
        try:
            db.set_current_chel_id(chel_id)
            conversation = db.create_conversation("Проверка чтения менеджером")
            first_message = db.add_message(
                conversation["id"], "user", "Первое новое сообщение",
            )

            first_queue = db.manager_list_conversations(
                conversation["id"], "all", staff_id=first["id"],
            )
            second_queue = db.manager_list_conversations(
                conversation["id"], "all", staff_id=second["id"],
            )
            self.assertEqual(first_queue[0]["unread_user_messages"], 1)
            self.assertEqual(second_queue[0]["unread_user_messages"], 1)

            marked = db.manager_mark_conversation_read(
                conversation["id"], first["id"], "manager", first_message["id"],
            )
            self.assertEqual(marked["last_read_message_id"], first_message["id"])
            self.assertEqual(db.manager_list_conversations(
                conversation["id"], "all", staff_id=first["id"],
            )[0]["unread_user_messages"], 0)
            self.assertEqual(db.manager_list_conversations(
                conversation["id"], "all", staff_id=second["id"],
            )[0]["unread_user_messages"], 1)

            db.add_message(conversation["id"], "assistant", "Служебный ответ")
            db.add_message(conversation["id"], "user", "Следующее новое сообщение")
            self.assertEqual(db.manager_list_conversations(
                conversation["id"], "all", staff_id=first["id"],
            )[0]["unread_user_messages"], 1)
            self.assertIsNone(db.manager_mark_conversation_read(
                conversation["id"], first["id"], "doctor", None,
            ))
        finally:
            db.admin_delete_staff(first["id"])
            db.admin_delete_staff(second["id"])
            db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_manager_can_delete_user_and_staff_messages_but_not_ai_messages(self):
        chel_id = "chel_manager_delete_messages_1234"
        db.ensure_user(chel_id)
        try:
            db.set_current_chel_id(chel_id)
            conversation = db.create_conversation("Удаление сообщений")
            user_message = db.add_message(
                conversation["id"], "user", "Сообщение пользователя",
            )
            staff_message = db.manager_add_reply(
                conversation["id"], "Сообщение менеджера", "Ольга",
            )
            ai_message = db.add_message(
                conversation["id"], "assistant", "Ответ ИИ", "manager",
            )

            deleted_user = db.manager_delete_message(
                conversation["id"], user_message["id"], "Ольга", "manager",
            )
            deleted_staff = db.manager_delete_message(
                conversation["id"], staff_message["id"], "Ольга", "manager",
            )
            self.assertEqual(deleted_user["message_id"], user_message["id"])
            self.assertEqual(deleted_staff["message_id"], staff_message["id"])
            self.assertEqual(
                db.list_message_deletions(conversation["id"]),
                [user_message["id"], staff_message["id"]],
            )
            self.assertEqual(
                [item["id"] for item in db.list_messages(conversation["id"])],
                [ai_message["id"]],
            )
            with self.assertRaisesRegex(ValueError, "только сообщение пользователя"):
                db.manager_delete_message(
                    conversation["id"], ai_message["id"], "Ольга", "manager",
                )
            self.assertIsNone(db.manager_delete_message(
                conversation["id"], ai_message["id"], "Доктор", "doctor",
            ))
            detail = db.manager_conversation_detail(conversation["id"], "manager")
            self.assertEqual(
                [item["action"] for item in detail["manager_actions"]].count(
                    "delete_message"
                ),
                2,
            )
        finally:
            db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_manager_panel_and_user_mode_indicator_exist(self):
        project_root = Path(__file__).resolve().parents[1]
        manager = (project_root / "manager.html").read_text(encoding="utf-8")
        manager_script = (project_root / "static" / "manager.js").read_text(encoding="utf-8")
        manager_manifest = json.loads(
            (project_root / "manager-manifest.webmanifest").read_text(encoding="utf-8")
        )
        app = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        styles = (project_root / "static" / "styles.css").read_text(encoding="utf-8")
        index = (project_root / "index.html").read_text(encoding="utf-8")
        self.assertIn("data-delete-message-id", manager_script)
        self.assertIn("method:'DELETE'", manager_script)
        self.assertIn("deleted_message_ids", app)
        dockerfile = (project_root / "Dockerfile").read_text(encoding="utf-8")
        self.assertIn('id="requestList"', manager)
        self.assertIn('id="managerMessages"', manager)
        self.assertIn('id="profileDetails"', manager)
        self.assertIn('id="aiEnabled"', manager)
        self.assertIn('id="closeRequestButton"', manager)
        self.assertNotIn('id="consultationPaymentInstructionButton"', manager)
        self.assertIn('id="managerLogin"', manager)
        self.assertIn('id="managerPassword"', manager)
        self.assertIn("/api/manager/login", manager_script)
        self.assertIn("/api/manager/me", manager_script)
        self.assertNotIn("ADMIN_DASHBOARD_TOKEN", manager_script)
        self.assertIn("/api/manager/conversations/", manager_script)
        self.assertIn("/lab-results", manager_script)
        self.assertIn("Открыть результаты", manager_script)
        self.assertIn("['manager', 'doctor']", manager_script)
        self.assertIn("/read", manager_script)
        self.assertIn("unread_user_messages", manager_script)
        self.assertIn("detailRequestVersion", manager_script)
        self.assertIn("state.detail = result.detail", manager_script)
        self.assertIn("state.detailLoading", manager_script)
        self.assertEqual(manager_manifest["id"], "/manager")
        self.assertEqual(manager_manifest["start_url"], "/manager")
        self.assertEqual(manager_manifest["scope"], "/manager")
        self.assertIn('rel="manifest" href="/manager-manifest.webmanifest"', manager)
        self.assertIn("beforeinstallprompt", manager_script)
        self.assertIn("navigator.serviceWorker.register('/service-worker.js')", manager_script)
        self.assertIn("include_related:'1'", manager_script)
        self.assertIn("data-person-id", manager_script)
        self.assertIn("data-person-toggle", manager_script)
        self.assertIn("collapsedPeople: new Set()", manager_script)
        self.assertIn("state.collapsedPeople.add(chelId)", manager_script)
        self.assertIn("Номер заявки, chel_id или диалог", manager)
        self.assertIn("/close", manager_script)
        self.assertNotIn("/consultation-payment-instruction", manager_script)
        self.assertIn("state.manager?.role === 'doctor'", manager_script)
        self.assertIn("state.manager?.role === 'psychologist'", manager_script)
        self.assertIn("id=\"psychologySessionCompleteButton\"", manager)
        self.assertIn("/complete-psychology-session", manager_script)
        self.assertIn("id=\"psychologySessionPaymentInstructionButton\"", manager)
        self.assertIn("/psychology-session-payment-instruction", manager_script)
        self.assertIn("sendPsychologySessionPaymentInstruction", manager_script)
        self.assertIn(
            "conversation.dialog_type === 'masterclass_psychology';",
            manager_script,
        )
        self.assertNotIn(
            "conversation.dialog_type === 'masterclass_psychology'\n"
            "    && conversation.human_status !== 'closed'",
            manager_script,
        )
        self.assertIn("if (!window.confirm(", manager_script)
        self.assertIn("playManagerSignal('request')", manager_script)
        self.assertIn("playManagerSignal('message')", manager_script)
        self.assertIn("previous && !item.ai_enabled", manager_script)
        self.assertIn("sender_type === 'human_manager'", manager_script)
        self.assertIn('id="chatModeBanner"', index)
        self.assertIn('id="userTopProgress"', index)
        self.assertIn("beginUserProgress('Готовим ответ…')", app)
        self.assertIn("beginUserProgress('Ищем результаты анализов…')", app)
        self.assertIn('id="chatModeNewDialog"', index)
        self.assertIn('id="chatModeToggle"', index)
        self.assertIn('aria-controls="chatModeDetails"', index)
        self.assertIn('.chat-mode-banner.expanded .chat-mode-details', styles)
        self.assertIn("$('#chatModeBanner').addEventListener('click'", app)
        self.assertIn("$('#chatModeBanner').addEventListener('keydown'", app)
        self.assertIn("if (event.target.closest('#chatModeNewDialog')) return", app)
        self.assertIn('.chat-mode-banner.expandable { cursor:pointer', styles)
        self.assertIn("вы можете продолжить общение с ИИ в новом диалоге", app)
        self.assertIn("$('#chatModeNewDialog').addEventListener('click', newConversation)", app)
        self.assertIn('data-new-dialog="general"', index)
        self.assertIn('data-new-dialog="weight_control"', index)
        self.assertIn('data-new-dialog="psychology"', index)
        self.assertIn("/api/conversations/weight-control", app)
        self.assertIn("function startPsychologyConversation()", app)
        self.assertIn("/api/conversations/psychology", app)
        self.assertIn("data-weight-meal-confirm", app)
        self.assertIn("data-weight-meal-edit", app)
        self.assertIn("/update`", app)
        self.assertIn("Время питания и напоминания", index)
        self.assertIn("data-reminder-edit", app)
        self.assertIn("Напоминание сохранено и включено", app)
        self.assertIn("Напоминание выключено", app)
        self.assertIn('id="cancelWeightReminderEdit"', index)
        self.assertIn('id="weightToolsMenuWrap"', index)
        self.assertIn('id="weightToolsButton"', index)
        self.assertIn('id="menuWeightDiaryButton"', index)
        self.assertIn('id="menuWeightBodyButton"', index)
        self.assertIn('id="menuWeightPersonalityButton"', index)
        self.assertIn('id="weightPersonalityModal"', index)
        self.assertIn('value="friendly"', index)
        self.assertIn('value="balanced"', index)
        self.assertIn('value="strict"', index)
        self.assertIn('value="informal"', index)
        self.assertIn('value="formal"', index)
        self.assertIn('id="weightPersonalityEmoji"', index)
        self.assertIn('id="weightBodyModal"', index)
        self.assertIn('id="weightBodyDate"', index)
        self.assertIn('id="weightBodyHistory"', index)
        self.assertIn('id="weightBodyGoal"', index)
        self.assertLess(index.index('id="menuWeightDiaryButton"'), index.index('id="functionMenuButton"'))
        self.assertIn("state.conversationType === 'weight_control'", app)
        self.assertIn("closeWeightToolsMenu()", app)
        self.assertIn('id="weightDiaryModal"', index)
        self.assertIn("/api/weight-control/diary", app)
        self.assertIn("/api/weight-control/body-measurements", app)
        self.assertIn("/api/weight-control/personality", app)
        self.assertIn("function openWeightPersonality()", app)
        self.assertIn("function saveWeightPersonality()", app)
        self.assertIn(".weight-personality-modal", styles)
        self.assertIn("function openWeightBody()", app)
        self.assertIn("function renderWeightBodyHistory", app)
        self.assertIn("data-weight-body-open", app)
        self.assertIn("data-weight-body-later", app)
        self.assertIn("/api/weight-control/body-prompt/remind-later", app)
        self.assertIn("каждые ${Number(item.interval_days)} дней", app)
        self.assertIn("WEIGHT_REMINDER_CATEGORIES", app)
        self.assertIn("label:'Приём пищи'", app)
        self.assertIn("label:'Параметры тела'", app)
        self.assertIn("label:'Другое'", app)
        self.assertIn('data-reminder-category="${category.id}"', app)
        self.assertIn(".reminder-category", styles)
        self.assertIn(".message-messenger-actions .message-checkup-reoffer", styles)
        self.assertIn("min-height:38px", styles)
        self.assertIn("font-size:clamp(12px,calc(9px + var(--text-bump)),15px)", styles)
        self.assertIn("REQUESTED_CONVERSATION_KEY", app)
        self.assertIn("entryParams.get('conversation')", app)
        self.assertIn("openConversation(validRequestedConversation)", app)
        self.assertIn("После 14 дней", app)
        self.assertIn(".conversation-row.specialized", styles)
        self.assertIn("Персональная программа", app)
        self.assertNotIn("Я правильно понял?", index)
        self.assertNotIn('id="insightDock"', index)
        self.assertIn("Проверьте сведения обращения", index)
        self.assertIn('id="editHandoffContext"', app)
        self.assertIn("returnToHumanAfterContextEdit", app)
        self.assertIn("/updates?after_id=", app)
        self.assertIn("Сообщение ожидает ответа специалиста", app)
        self.assertIn("Сообщение ожидает ответа психолога", app)
        self.assertIn("playUserMessageSound()", app)
        self.assertIn('id="mobileHeaderDialogsButton"', index)
        self.assertIn('id="mobileDialogsUnread"', index)
        self.assertIn("applyUnreadCounts", app)
        self.assertIn("markConversationRead", app)
        self.assertIn("/api/conversations/unread", app)
        self.assertIn(".mobile-header-dialogs", styles)
        self.assertIn(".conversation-row.unread", styles)
        self.assertIn("index.html dashboard.html manager.html", dockerfile)

    def test_conversation_unread_counts_are_persisted_and_scoped(self):
        db.ensure_user("chel_unread_test")
        db.set_current_chel_id("chel_unread_test")
        try:
            conversation = db.create_conversation("Проверка непрочитанных")
            self.assertEqual(db.conversation_unread_counts(), {})

            db.add_message(conversation["id"], "assistant", "Первый ответ", "manager")
            db.add_message(conversation["id"], "user", "Моё сообщение")
            self.assertEqual(db.conversation_unread_counts(), {conversation["id"]: 1})

            marked = db.mark_conversation_read(conversation["id"])
            self.assertGreater(marked["last_read_message_id"], 0)
            self.assertEqual(db.conversation_unread_counts(), {})

            db.add_message(conversation["id"], "assistant", "Новый ответ", "manager")
            db.add_message(conversation["id"], "assistant", "Ещё один ответ", "manager")
            self.assertEqual(db.conversation_unread_counts(), {conversation["id"]: 2})

            db.ensure_user("chel_unread_other")
            db.set_current_chel_id("chel_unread_other")
            self.assertIsNone(db.mark_conversation_read(conversation["id"]))
            self.assertEqual(db.conversation_unread_counts(), {})
        finally:
            db.set_current_chel_id("chel_unread_test")
            db.reset_current_user()
            db.set_current_chel_id("chel_unread_other")
            db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_chel_id_separates_profiles_conversations_memories_and_symptoms(self):
        first_id = "chel_test_first"
        second_id = "chel_test_second"
        db.ensure_user(first_id)
        db.ensure_user(second_id)
        try:
            db.set_current_chel_id(first_id)
            db.save_profile({"preferred_name": "Первый", "tube_number": "TUBE-1"})
            first_conversation = db.create_conversation("Диалог первого")
            db.add_memory("Любит короткие ответы")
            first_symptom = db.add_body_symptom({
                "region": "Голова", "symptom_type": "Боль", "intensity": 3,
            })

            db.set_current_chel_id(second_id)
            self.assertEqual(db.get_profile()["preferred_name"], "")
            self.assertEqual(db.list_conversations(), [])
            self.assertEqual(db.list_memories(), [])
            self.assertEqual(db.list_body_symptoms(), [])
            self.assertIsNone(db.get_conversation(first_conversation["id"]))
            self.assertFalse(db.delete_body_symptom(first_symptom["id"]))
            db.save_profile({"preferred_name": "Второй", "tube_number": "TUBE-2"})

            db.set_current_chel_id(first_id)
            self.assertEqual(db.get_profile()["preferred_name"], "Первый")
            self.assertEqual(db.get_profile()["tube_number"], "TUBE-1")
            self.assertEqual(len(db.list_conversations()), 1)
            self.assertEqual(len(db.list_memories()), 1)
            self.assertEqual(len(db.list_body_symptoms()), 1)
        finally:
            db.set_current_chel_id("chel_test_default")

    def test_reset_current_user_removes_all_owned_data_only(self):
        reset_id = "chel_reset_target"
        other_id = "chel_reset_other"
        db.ensure_user(reset_id)
        db.ensure_user(other_id)
        try:
            db.set_current_chel_id(reset_id)
            conversation = db.create_conversation("Перед сбросом")
            db.add_message(conversation["id"], "user", "Секретный текст")
            db.add_handoff(conversation["id"], "manager", "therapist", "Проверка")
            db.add_memory("Сохранённый факт")
            db.save_profile({"preferred_name": "Удалить", "tube_number": "TUBE-RESET"})
            db.save_onboarding(status="complete", selected_tests=["lipids"])
            db.add_body_symptom({
                "region": "Голова", "symptom_type": "Боль", "intensity": 4,
            })

            db.set_current_chel_id(other_id)
            other_conversation = db.create_conversation("Не удалять")
            db.save_profile({"preferred_name": "Оставить"})

            db.set_current_chel_id(reset_id)
            db.reset_current_user()

            self.assertFalse(db.user_exists(reset_id))
            self.assertTrue(db.user_exists(other_id))
            with db.connection() as conn:
                self.assertEqual(conn.execute(
                    "SELECT COUNT(*) FROM conversations WHERE chel_id = ?", (reset_id,)
                ).fetchone()[0], 0)
                self.assertEqual(conn.execute(
                    "SELECT COUNT(*) FROM messages WHERE conversation_id = ?", (conversation["id"],)
                ).fetchone()[0], 0)
                self.assertEqual(conn.execute(
                    "SELECT COUNT(*) FROM handoffs WHERE conversation_id = ?", (conversation["id"],)
                ).fetchone()[0], 0)
                for table in (
                    "memories", "body_symptoms", "lab_interpretations",
                    "user_profile", "onboarding_state",
                ):
                    self.assertEqual(conn.execute(
                        f"SELECT COUNT(*) FROM {table} WHERE chel_id = ?", (reset_id,)
                    ).fetchone()[0], 0)

            db.set_current_chel_id(other_id)
            self.assertIsNotNone(db.get_conversation(other_conversation["id"]))
            self.assertEqual(db.get_profile()["preferred_name"], "Оставить")
        finally:
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_admin_delete_user_data_removes_all_records_and_keeps_staff_account(self):
        chel_id = "chel_admin_delete_target"
        other_id = "chel_admin_delete_other"
        manager = db.admin_create_staff(
            "Менеджер Тест", "manager.cleanup", "123456", telegram_id="7788990011",
        )
        db.ensure_user(chel_id)
        db.ensure_user(other_id)
        try:
            db.set_current_chel_id(chel_id)
            conversation = db.create_conversation("Удаляемый диалог")
            db.add_message(conversation["id"], "user", "Удаляемое сообщение")
            db.add_handoff(conversation["id"], "manager", "therapist", "Удаляемая передача")
            db.manager_set_ai_enabled(conversation["id"], False, "Менеджер Тест")
            db.update_conversation(
                conversation["id"], active_agent="manager", context_summary="{}",
                status="waiting_human", human_status="pending",
                human_ticket_id="H-DELETE", human_channel="chat",
            )
            db.enqueue_manager_notifications("new_request", conversation["id"])
            db.add_memory("Удаляемая память")
            db.save_profile({"preferred_name": "Удалить", "tube_number": "DELETE-1"})
            db.save_onboarding(status="complete", selected_tests=["lipids"])
            db.add_body_symptom({
                "region": "Голова", "symptom_type": "Боль", "intensity": 4,
            })
            db.record_device_access("Mozilla/5.0 (iPhone) Safari")
            with db.connection() as conn:
                now = db.utc_now()
                conn.execute(
                    """INSERT INTO external_identities
                    (provider, provider_user_id, chel_id, access_status, created_at, last_login_at)
                    VALUES ('telegram', '7788990011', ?, 'active', ?, ?)""",
                    (chel_id, now, now),
                )
                conn.execute(
                    "INSERT INTO login_tokens (token_hash, chel_id, expires_at, created_at) VALUES ('delete-login', ?, ?, ?)",
                    (chel_id, now, now),
                )
                conn.execute(
                    "INSERT INTO auth_intents (token_hash, chel_id, provider, expires_at, created_at) VALUES ('delete-intent', ?, 'telegram', ?, ?)",
                    (chel_id, now, now),
                )
                conn.execute(
                    "INSERT INTO user_sessions (session_hash, chel_id, created_at, last_seen_at, expires_at) VALUES ('delete-session', ?, ?, ?, ?)",
                    (chel_id, now, now, now),
                )
                conn.execute(
                    "INSERT INTO ai_usage (chel_id, model, created_at) VALUES (?, 'test-model', ?)",
                    (chel_id, now),
                )
                conn.commit()

            listed = next(item for item in db.admin_list_staff() if item["id"] == manager["id"])
            self.assertEqual(listed["user_chel_ids"], [chel_id])

            result = db.admin_delete_user_data(chel_id)
            self.assertTrue(result["user_found"])
            self.assertGreater(result["deleted"], 0)
            self.assertFalse(db.user_exists(chel_id))
            self.assertTrue(db.user_exists(other_id))
            self.assertTrue(any(item["id"] == manager["id"] for item in db.admin_list_staff()))
            listed = next(item for item in db.admin_list_staff() if item["id"] == manager["id"])
            self.assertEqual(listed["user_chel_ids"], [])

            with db.connection() as conn:
                for table in (
                    "conversations", "memories", "body_symptoms", "lab_interpretations",
                    "user_profile", "onboarding_state", "user_device_stats", "ai_usage",
                    "login_tokens", "auth_intents", "user_sessions", "external_identities",
                    "users",
                ):
                    self.assertEqual(conn.execute(
                        f"SELECT COUNT(*) FROM {table} WHERE chel_id = ?", (chel_id,),
                    ).fetchone()[0], 0, table)
                self.assertEqual(conn.execute(
                    "SELECT COUNT(*) FROM messages WHERE conversation_id = ?", (conversation["id"],),
                ).fetchone()[0], 0)
                self.assertEqual(conn.execute(
                    "SELECT COUNT(*) FROM handoffs WHERE conversation_id = ?", (conversation["id"],),
                ).fetchone()[0], 0)
                self.assertEqual(conn.execute(
                    "SELECT COUNT(*) FROM manager_actions WHERE conversation_id = ?", (conversation["id"],),
                ).fetchone()[0], 0)
                self.assertEqual(conn.execute(
                    "SELECT COUNT(*) FROM manager_notification_outbox WHERE conversation_id = ?", (conversation["id"],),
                ).fetchone()[0], 0)

            with self.assertRaises(ValueError):
                db.admin_delete_user_data("chel_test_default")
        finally:
            db.set_current_chel_id("chel_test_default")
            db.admin_delete_staff(manager["id"])
            with db.connection() as conn:
                conn.execute("DELETE FROM users WHERE chel_id = ?", (other_id,))
                conn.commit()

    def test_function_menu_has_requested_order_and_account_items_after_separator(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        ordered_ids = (
            'id="mobileDialogsButton"',
            'id="menuLabResultsButton"',
            'id="menuProfileButton"',
            'id="menuPurchasesButton"',
            'id="menuConsultationsButton"',
            'id="humanButton"',
            'id="menuBodyMapButton"',
            'id="menuHealthHistoryButton"',
        )
        positions = [index.index(item) for item in ordered_ids]
        self.assertEqual(positions, sorted(positions))
        separator = index.index('class="function-menu-separator"')
        messenger = index.index('id="menuMessengerLinkButton"')
        install = index.index('id="menuInstallAppButton"')
        font_size = index.index('id="menuFontSizeButton"')
        menu_end = index.index('</div>', font_size)
        self.assertLess(separator, messenger)
        self.assertLess(messenger, install)
        self.assertLess(install, font_size)
        self.assertNotIn('<button', index[font_size:menu_end])
        self.assertIn("Установить приложение", index)
        self.assertNotIn('id="resetUserButton"', index)
        self.assertNotIn("$('#resetUserButton')", script)

    def test_capabilities_offer_confirmed_full_user_data_deletion(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        styles = (project_root / "static" / "styles.css").read_text(encoding="utf-8")
        main_source = (project_root / "backend" / "main.py").read_text(encoding="utf-8")

        capabilities = index.split('id="capabilitiesModal"', 1)[1].split(
            'id="installAppModal"', 1,
        )[0]
        self.assertIn('id="capabilityDeleteData"', capabilities)
        self.assertGreater(
            capabilities.index('id="capabilityDeleteData"'),
            capabilities.index('capability-info-grid'),
        )
        self.assertIn('id="deleteMyDataModal"', index)
        self.assertIn("Это действие нельзя отменить", index)
        self.assertIn("привязка Telegram или MAX и доступ к текущему профилю", index)
        self.assertIn("потребуется зарегистрироваться и заполнить анкету заново", index)
        self.assertIn("/api/delete-my-data", script)
        self.assertIn("'X-Consilium-Action':'delete-my-data'", script)
        self.assertIn("localStorage.clear()", script)
        self.assertIn("sessionStorage.clear()", script)
        self.assertIn("caches.keys()", script)
        self.assertIn('path == "/api/delete-my-data"', main_source)
        self.assertIn("db.admin_delete_user_data(chel_id)", main_source)
        self.assertIn("analytics.delete_user_data(chel_id)", main_source)
        self.assertIn("self._clear_user_session = True", main_source)
        self.assertIn(".capability-danger-zone", styles)
        self.assertIn(".delete-my-data-modal", styles)

    def test_capabilities_offer_confirmed_current_device_logout(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        styles = (project_root / "static" / "styles.css").read_text(encoding="utf-8")
        main_source = (project_root / "backend" / "main.py").read_text(encoding="utf-8")

        capabilities = index.split('id="capabilitiesModal"', 1)[1].split(
            'id="installAppModal"', 1,
        )[0]
        self.assertIn('id="capabilityLogout"', capabilities)
        self.assertLess(
            capabilities.index('id="capabilityLogout"'),
            capabilities.index('id="capabilityDeleteData"'),
        )
        self.assertIn('id="logoutModal"', index)
        self.assertIn("Вход завершится только на этом устройстве", index)
        self.assertIn("получите новую ссылку в том же Telegram или MAX", index)
        self.assertIn("/api/logout", script)
        self.assertIn("'X-Consilium-Action':'logout'", script)
        self.assertIn('path == "/api/logout"', main_source)
        self.assertIn("db.revoke_user_session(self._user_session_cookie())", main_source)
        self.assertIn(".capability-account-actions", styles)

    def test_exam_selection_opens_directly_and_confirms_skipping(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        styles = (project_root / "static" / "styles.css").read_text(encoding="utf-8")
        questionnaire = script.split("const onboardingQuestions = [", 1)[1].split(
            "];", 1,
        )[0]
        self.assertIn("key:'notes'", questionnaire)
        self.assertIn("Есть ли у вас жалобы?", questionnaire)
        self.assertIn("Если жалоб нет, этот вопрос можно пропустить", questionnaire)
        self.assertIn("maxlength:1000", questionnaire)
        self.assertIn("placeholder:'Например: две недели болит голова по вечерам, принимаю ибупрофен', optional:true", questionnaire)
        self.assertIn("if (question.optional && empty) return 'Пропустить'", script)
        self.assertIn("Жалобы и дополнительные сведения", index)
        self.assertNotIn("function renderExamOffer()", script)
        self.assertIn("trackEvent('examinations_opened', { screen:'examinations' })", script)
        self.assertIn("state.profile = state.onboarding.profile;\n    trackEvent('examinations_opened'", script)
        self.assertIn("if (isMarketerVariantC() && !state.onboarding.marketer_result_seen", script)
        self.assertIn("else renderExamSelection();", script)
        self.assertIn("Во время медосмотра у вас в любом случае возьмут кровь", script)
        self.assertIn("После результатов — рекомендации медицинского ИИ", script)
        self.assertIn("function renderExamCatalogInfo()", script)
        self.assertIn("Кому подходит", script)
        self.assertIn("Для чего", script)
        self.assertIn("Что входит", script)
        self.assertIn('data-onboarding-action="review-exam-skip"', script)
        self.assertIn("Татьяна Витальевна", script)
        self.assertIn("бесплатную консультацию", script)
        self.assertIn("Один визит вместо отдельной поездки", script)
        self.assertIn("Не придётся записываться отдельно", script)
        self.assertIn("Всё равно отказаться", script)
        self.assertIn('data-onboarding-action="confirm-skip-exams"', script)
        self.assertIn("function renderExamSkipCompletion()", script)
        self.assertIn("completion_skipped_viewed", script)
        self.assertIn("Спасибо! Ваши ответы сохранены.", script)
        self.assertIn("В Консилиуме вы сможете:", script)
        self.assertIn('data-onboarding-action="install-after-skip"', script)
        self.assertIn('data-onboarding-action="continue-after-skip"', script)
        self.assertIn('data-onboarding-action="link-messenger-after-skip"', script)
        self.assertIn("state.onboarding.payment_status === 'skipped'", script)
        self.assertIn("if (state.returnToChatAfterExaminations) return openMainApp({ skipIntro:true });", script)
        self.assertIn("renderExamSkipCompletion();", script)
        self.assertNotIn("Мы можем показать наборы из проекта медосмотров", script)
        self.assertIn(".exam-skip { width:100%; min-height:44px;", styles)
        self.assertIn(".exam-info-card", styles)
        self.assertIn("border:1px solid #b9c7c0", styles)

    def test_pregnancy_question_is_not_in_initial_questionnaire(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        questionnaire = script.split("const onboardingQuestions = [", 1)[1].split(
            "];", 1,
        )[0]
        self.assertNotIn("key:'pregnancy'", questionnaire)
        self.assertNotIn("Есть ли беременность?", questionnaire)
        self.assertNotIn('id="profilePregnancy"', index)
        self.assertNotIn("Беременность<select", index)
        self.assertIn("pregnancy:'not_applicable'", script)

    def test_user_app_is_installable_pwa_without_caching_api_data(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        manager_html = (project_root / "manager.html").read_text(encoding="utf-8")
        dashboard_html = (project_root / "dashboard.html").read_text(encoding="utf-8")
        main_source = (project_root / "backend" / "main.py").read_text(encoding="utf-8")
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        styles = (project_root / "static" / "styles.css").read_text(encoding="utf-8")
        dashboard_script = (project_root / "static" / "dashboard.js").read_text(encoding="utf-8")
        dashboard_styles = (project_root / "static" / "dashboard.css").read_text(encoding="utf-8")
        worker = (project_root / "service-worker.js").read_text(encoding="utf-8")
        manifest = json.loads(
            (project_root / "manifest.webmanifest").read_text(encoding="utf-8")
        )

        self.assertEqual(manifest["display"], "standalone")
        self.assertEqual(manifest["start_url"], "/")
        self.assertEqual(
            {icon["sizes"] for icon in manifest["icons"]},
            {"192x192", "512x512"},
        )
        self.assertIn('rel="manifest"', index)
        self.assertIn('rel="apple-touch-icon"', index)
        self.assertIn('/static/favicon.svg', index)
        self.assertIn('/static/favicon.svg', manager_html)
        self.assertIn('/static/favicon.svg', dashboard_html)
        self.assertNotIn('rel="icon" href="data:,"', dashboard_html)
        self.assertIn('STATIC_DIR / "favicon.svg"', main_source)
        self.assertIn('id="menuInstallAppButton"', index)
        self.assertIn('id="installAppModal"', index)
        self.assertIn("beforeinstallprompt", script)
        self.assertIn("navigator.serviceWorker.register('/service-worker.js')", script)
        self.assertIn("registration.update()", script)
        self.assertIn("controllerchange", script)
        self.assertIn("url.pathname.startsWith('/api/')", worker)
        self.assertIn("url.pathname.startsWith('/auth/')", worker)
        self.assertIn("consilium-shell-v234", worker)
        self.assertIn("fetch(request)", worker)
        self.assertIn("/static/styles.css?v=20261210-main-funnel-only-v73", index)
        self.assertIn("/static/rich-text.2bf1f5fab764.css", index)
        self.assertTrue((project_root / "static" / "styles.07ffaefb4795.css").is_file())
        self.assertTrue((project_root / "static" / "rich-text.2bf1f5fab764.css").is_file())
        self.assertIn("/static/app.js?v=20261210-main-funnel-only-v73", index)
        self.assertIn("/static/metrika.js?v=20261210-main-funnel-only-v73", index)
        self.assertIn("function safeUrl(value)", script)
        self.assertIn("error.code === 'http_404'", script)
        self.assertIn("fallback && fallback.id !== id", script)
        self.assertIn("Enter — новая строка · отправка — кнопкой", index)
        self.assertIn('enterkeyhint="enter"', index)
        self.assertNotIn("$('#chatForm').requestSubmit()", script)
        self.assertIn('id="welcomeScreen"', index)
        self.assertIn('id="welcomeNextButton"', index)
        self.assertIn("Плановый медосмотр", index)
        self.assertIn("Вам предстоит плановый медицинский осмотр", index)
        self.assertIn("Начать анкету", index)
        self.assertIn("Анкета займёт около 10 минут", index)
        self.assertNotIn("<h1>Привет!", index)
        self.assertIn("welcome-highlight", styles)
        self.assertIn("welcome-pulse", styles)
        self.assertIn("metric2-mock-welcome-highlight", dashboard_styles)
        self.assertIn("Вам предстоит плановый медицинский осмотр", dashboard_script)
        self.assertIn("WELCOME_SEEN_KEY", script)
        self.assertIn("showWelcome(() => showAuthGate())", script)
        self.assertIn("entryParams.get('welcome') === '1'", script)
        self.assertIn("function renderExamCompletion()", script)
        self.assertIn('data-onboarding-action="install-after-exams"', script)
        self.assertIn('data-onboarding-action="later-after-exams"', script)
        self.assertIn("['demo_paid','paid_online','pay_at_exam'].includes(state.onboarding.payment_status)", script)
        self.assertIn("Оплатить онлайн", script)
        self.assertIn("Оплатить на медосмотре", script)
        self.assertIn("только при оплате онлайн — нужно, чтобы идентифицировать вас на предприятии", script)
        at_exam_handler = script.split("async function confirmPaymentAtExam()", 1)[1].split(
            "function renderExamCompletion()", 1,
        )[0]
        self.assertNotIn("paymentCustomerName()", at_exam_handler)
        self.assertNotIn("customer_full_name", at_exam_handler)
        self.assertIn("/api/payments/yookassa/create", script)
        self.assertIn("/api/purchases", script)
        self.assertIn("item.order_type === 'psychology_session'", script)
        self.assertIn("Сессия с психологом", script)
        self.assertIn("retentionLifecycleChart", dashboard_html)
        self.assertIn("show-retention", dashboard_script)
        self.assertIn(".dashboard.show-retention", dashboard_styles)
        self.assertIn("retention-lifecycle-stage", dashboard_styles)
        self.assertIn("data-purchase-action=\"delete\"", script)
        self.assertIn("data-purchase-action=\"continue\"", script)
        self.assertIn("method:'DELETE'", script)
        self.assertIn('id="menuPurchasesButton"', index)
        self.assertIn('id="menuConsultationsButton"', index)
        self.assertIn('id="consultationsModal"', index)
        self.assertIn('Оплатить консультацию · 900 ₽', index)
        self.assertIn('скидка 50%', index)
        self.assertIn("/api/payments/yookassa/create-consultation", script)
        self.assertIn("/api/consultations", script)
        self.assertIn("renderConsultationPaymentSuccess", script)
        self.assertIn('id="purchasesModal"', index)
        self.assertIn("PAYMENT_PENDING_ORDER_KEY", script)
        self.assertIn("/abandon", script)
        self.assertIn('id="serviceResultsTab"', dashboard_html)
        self.assertIn('id="serviceResultsAdminView"', dashboard_html)
        self.assertIn('id="serviceResultsDateFrom"', dashboard_html)
        self.assertIn('id="serviceResultsDateTo"', dashboard_html)
        self.assertIn("/api/admin/service-results", dashboard_script)
        self.assertIn("classList.toggle('show-ikp', ikpVisible)", dashboard_script)
        self.assertIn(".dashboard.show-ikp >", dashboard_styles)
        self.assertIn("if (!state.publicConfig.online_payments_enabled)", script)
        self.assertIn("trackEvent('payment_completed'", script)
        self.assertIn("for (let attempt = 0; attempt < 8; attempt += 1)", script)
        self.assertIn("Онлайн-оплата временно недоступна", script)
        self.assertIn("handlePaymentReturn", script)
        self.assertIn('data-onboarding-action="close-payment-review"', script)
        self.assertIn("source:'purchases'", script)
        self.assertIn("pendingOrder.source || params.get('payment_source')", script)
        self.assertIn('data-onboarding-action="leave-payment-result">Назад</button>', script)
        self.assertIn("async function restorePaymentReviewState()", script)
        self.assertIn("async function returnToOnlinePayment()", script)
        self.assertIn("await startOnlinePayment()", script)
        self.assertIn("source === 'purchases'", script)
        self.assertIn("else if (returnToChat)", script)
        self.assertIn("function renderPaymentSuccess", script)
        self.assertIn("Где потом найти оплату", script)
        self.assertIn("Открыть мои покупки", script)
        prompts = (project_root / "backend" / "prompts.py").read_text(encoding="utf-8")
        self.assertIn("«Мои покупки» находятся в меню функций справа", prompts)
        self.assertIn("данные карты, CVC/CVV", prompts)
        self.assertIn("Когда он появится", script)
        self.assertLess(
            index.index('id="menuInstallAppButton"'),
            index.index('id="menuFontSizeButton"'),
        )

    def test_yandex_metrika_tracks_safe_visits_clickmap_and_goals(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        metrika = (project_root / "static" / "metrika.js").read_text(encoding="utf-8")
        app = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        main = (project_root / "backend" / "main.py").read_text(encoding="utf-8")
        config = (project_root / "backend" / "config.py").read_text(encoding="utf-8")

        self.assertIn('src="/static/metrika.js?v=20261210-main-funnel-only-v73"', index)
        self.assertIn('YANDEX_METRIKA_COUNTER_ID', config)
        self.assertIn('path == "/api/public-config"', main)
        self.assertIn('"metrika.js"', main)
        self.assertIn("https://mc.yandex.ru", main)
        self.assertNotIn("consilium_yandex_metrika_consent_v1", metrika)
        self.assertNotIn("metrika-consent", metrika)
        self.assertIn("webvisor: true", metrika)
        self.assertIn("ym-disable-keys", metrika)
        self.assertIn("ym-disable-submit", metrika)
        self.assertIn("ym-hide-content", metrika)
        self.assertIn("ym-show-content", metrika)
        self.assertNotIn("'#onboarding'", metrika)
        self.assertNotIn("'#appShell'", metrika)
        self.assertIn("root.matches(selector)", metrika)
        self.assertIn("'#messages'", metrika)
        self.assertIn("'#profileModal'", metrika)
        self.assertIn("'#profileModal button'", metrika)
        self.assertIn("trackLinks: true", metrika)
        self.assertIn("clickmap: true", metrika)
        self.assertIn("defer: true", metrika)
        self.assertIn("sendTitle: false", metrika)
        self.assertIn("'hit', `${location.origin}${location.pathname}`", metrika)
        self.assertIn("counterReady", metrika)
        self.assertIn("allow_metrika_frame=True", main)
        self.assertIn("https://metrika.yandex.ru", main)
        self.assertIn("https://metrika.yandex.com", main)
        self.assertIn("https://metrica.yandex.com.tr", main)
        self.assertIn("https://analytics.yandex.by", main)
        self.assertIn("https://webvisor.com", main)
        self.assertIn("https://mc.webvisor.com", main)
        self.assertIn("worker-src 'self' blob:", main)
        self.assertIn("child-src 'self' blob:", main)
        self.assertIn("wss://mc.webvisor.com", main)
        self.assertIn("if not allow_metrika_frame:", main)
        self.assertIn('self.send_header("X-Frame-Options", "DENY")', main)
        self.assertIn("public, max-age=31536000, immutable", main)
        self.assertNotIn("UserID", metrika)
        self.assertNotIn("userParams", metrika)
        self.assertNotIn("chel_id", metrika)
        self.assertIn("window.consiliumMetrikaGoal?.(goal, {", app)

    def test_marketer_questionnaire_goals_only_use_dedicated_counter(self):
        project_root = Path(__file__).resolve().parents[1]
        app = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        metrika = (project_root / "static" / "metrika.js").read_text(encoding="utf-8")
        main = (project_root / "backend" / "main.py").read_text(encoding="utf-8")
        production_env = (project_root / ".env.production.example").read_text(encoding="utf-8")

        for step in range(1, 20):
            self.assertIn(f"'step_{step}'", metrika)
        for goal in (
            "personal", "personal_kabinet", "personal_proverka", "klick_online",
            "offline", "otkaz_1", "otkaz_2",
        ):
            self.assertIn(f"'{goal}'", metrika)

        self.assertIn("function hasDedicatedMarketerMetrika()", app)
        self.assertIn("function isMarketerFunnel()", app)
        self.assertIn("return false;", app)
        self.assertIn("if (!hasDedicatedMarketerMetrika()", app)
        self.assertIn("screen === previousScreen", app)
        self.assertIn("onboardingQuestions.findIndex", app)
        self.assertIn("goal = `step_${questionIndex + 1}`", app)
        self.assertIn("exam_selection:'personal'", app)
        self.assertIn("exam_results_preview:'personal_kabinet'", app)
        self.assertIn("payment:'personal_proverka'", app)
        self.assertIn("exam_objection:'otkaz_1'", app)
        self.assertIn("completion_skipped:'otkaz_2'", app)
        self.assertIn("payment_status === 'pay_at_exam'", app)
        self.assertIn("goal = 'offline'", app)
        self.assertIn("sendMarketerMetrikaGoal('klick_online'", app)
        online_click = app.split("else if (action === 'pay-online')", 1)[1].split(
            "else if (action === 'pay-at-exam')", 1,
        )[0]
        self.assertLess(
            online_click.index("sendMarketerMetrikaGoal('klick_online'"),
            online_click.index("startOnlinePayment()"),
        )
        self.assertIn("YANDEX_METRIKA_MARKETER_COUNTER_ID=112754652", production_env)

    def test_persisted_replies_are_deduplicated_by_server_message_id(self):
        project_root = Path(__file__).resolve().parents[1]
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        add_message = script.split("function addMessage(", 1)[1].split(
            "function addCouncilResult(", 1,
        )[0]
        human_flow = script.split("async function chooseHumanSpecialistChat(", 1)[1].split(
            "async function requestSecondOpinion(", 1,
        )[0]

        self.assertIn("const messageId = Number(metadata._message_id || 0);", add_message)
        self.assertIn('messages.querySelector(`[data-message-id="${messageId}"]`)', add_message)
        self.assertIn("wrapper.dataset.messageId = String(messageId);", add_message)
        self.assertIn("_message_id:result.assistant_message.id", human_flow)

    def test_production_port_is_isolated_from_existing_server_projects(self):
        project_root = Path(__file__).resolve().parents[1]
        production_env = (project_root / ".env.production.example").read_text(encoding="utf-8")
        docker_env = (project_root / ".env.docker.example").read_text(encoding="utf-8")
        compose = (project_root / "docker-compose.yml").read_text(encoding="utf-8")
        nginx = (project_root / "deploy" / "nginx-consilium.conf").read_text(encoding="utf-8")
        server_guide = (project_root / "README.md").read_text(encoding="utf-8")
        self.assertIn("PORT=8002", production_env)
        self.assertNotIn("PORT=8000", production_env)
        self.assertIn("HOST=0.0.0.0", docker_env)
        self.assertIn("CONSILIUM_HOST_PORT=8002", docker_env)
        self.assertIn("127.0.0.1:${CONSILIUM_HOST_PORT:-8002}:8000", compose)
        self.assertIn(
            "${AFTER_TESTS_GOOGLE_CREDENTIALS_HOST:?Set AFTER_TESTS_GOOGLE_CREDENTIALS_HOST",
            compose,
        )
        self.assertIn(
            "AFTER_TESTS_GOOGLE_CREDENTIALS_HOST=/root/consilium-secrets/after-tests-google.json",
            docker_env,
        )
        self.assertNotIn("anketa_bot_max_web/docs/after-tests", compose)
        self.assertNotIn("anketa_bot_max_web/docs/after-tests", docker_env)
        self.assertNotIn("anketa_bot_max_web/docs/after-tests", server_guide)
        self.assertIn("external: true", compose)
        self.assertNotIn("0.0.0.0:${CONSILIUM_HOST_PORT", compose)
        self.assertEqual(nginx.count("proxy_pass http://127.0.0.1:8002;"), 5)
        self.assertNotIn("proxy_pass http://127.0.0.1:8000;", nginx)
        self.assertIn("zone=consilium_ai:10m rate=12r/m", nginx)
        self.assertIn("zone=consilium_login:10m rate=6r/m", nginx)
        self.assertIn("location ^~ /api/admin/", nginx)
        admin_location = nginx.split("location ^~ /api/admin/", 1)[1].split("}", 1)[0]
        self.assertNotIn("limit_req", admin_location)
        self.assertNotIn("chat|council|second-opinion", nginx)
        self.assertIn("anketa_bot_max", server_guide)
        self.assertIn("bitrix_connector", server_guide)
        deployment_check = (
            project_root / "scripts" / "deployment_bundle_check.py"
        ).read_text(encoding="utf-8")
        self.assertIn("consilium-telegram-bot", deployment_check)
        self.assertIn("consilium-max-bot", deployment_check)
        self.assertIn("--check-env", deployment_check)
        main_source = (project_root / "backend" / "main.py").read_text(encoding="utf-8")
        self.assertLess(
            main_source.index('if path == "/api/health":'),
            main_source.index("self._ensure_user_context()"),
        )

    def test_max_login_is_one_time_persistent_and_survives_user_reset(self):
        max_user_id = 987654321
        legacy_chel_id = 4321
        login = db.create_max_login(max_user_id, legacy_chel_id)
        self.assertEqual(login["chel_id"], "chel_max_000000004321")
        expires_at = datetime.fromisoformat(login["expires_at"])
        remaining = expires_at - datetime.now(timezone.utc)
        self.assertGreater(remaining, timedelta(days=6, hours=23))
        self.assertLessEqual(remaining, timedelta(days=7))

        session = db.consume_login_token(login["token"])
        self.assertIsNotNone(session)
        self.assertEqual(session["chel_id"], login["chel_id"])
        self.assertIsNone(db.consume_login_token(login["token"]))
        self.assertEqual(db.get_session_chel_id(session["session"]), login["chel_id"])

        second_login = db.create_max_login(max_user_id, legacy_chel_id)
        self.assertEqual(second_login["chel_id"], login["chel_id"])

        try:
            db.set_current_chel_id(login["chel_id"])
            db.save_profile({"preferred_name": "MAX пользователь"})
            db.create_conversation("Сохранённый разговор")
            identity = db.current_external_identity()
            self.assertEqual(identity["provider_user_id"], str(max_user_id))

            db.reset_current_user(preserve_identity=True)
            self.assertTrue(db.user_exists(login["chel_id"]))
            self.assertEqual(db.get_profile()["preferred_name"], "")
            self.assertEqual(db.list_conversations(), [])
            self.assertIsNotNone(db.current_external_identity())
            self.assertEqual(db.get_session_chel_id(session["session"]), login["chel_id"])
        finally:
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_session_check_does_not_write_for_recent_activity(self):
        login = db.create_messenger_login("max", "recent-session-user")
        session = db.consume_login_token(login["token"])
        original_connection = db.connection

        class NoCommitConnection:
            def __init__(self, wrapped):
                self.wrapped = wrapped

            def __getattr__(self, name):
                return getattr(self.wrapped, name)

            def commit(self):
                raise AssertionError("A recent session must not write to SQLite")

        @contextmanager
        def no_commit_connection():
            with original_connection() as conn:
                yield NoCommitConnection(conn)

        with patch.object(db, "connection", no_commit_connection):
            self.assertEqual(
                db.get_session_chel_id(session["session"]), login["chel_id"],
            )

    def test_cancelled_poll_response_does_not_raise_broken_pipe(self):
        class DisconnectedWriter:
            def write(self, _body):
                raise BrokenPipeError("client disconnected")

        handler = SimpleNamespace(wfile=DisconnectedWriter())
        ConsiliumHandler._write_response_body(handler, b"{}")

    def test_locked_activity_touch_does_not_reject_valid_session(self):
        login = db.create_messenger_login("max", "locked-session-user")
        session = db.consume_login_token(login["token"])
        stale_at = (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()
        with db.connection() as conn:
            conn.execute(
                "UPDATE user_sessions SET last_seen_at=? WHERE session_hash=?",
                (stale_at, db._token_hash(session["session"])),
            )
            conn.commit()
        original_connection = db.connection

        class LockedCommitConnection:
            def __init__(self, wrapped):
                self.wrapped = wrapped

            def __getattr__(self, name):
                return getattr(self.wrapped, name)

            def commit(self):
                raise db.sqlite3.OperationalError("database is locked")

        @contextmanager
        def locked_commit_connection():
            with original_connection() as conn:
                yield LockedCommitConnection(conn)

        with patch.object(db, "connection", locked_commit_connection):
            self.assertEqual(
                db.get_session_chel_id(session["session"]), login["chel_id"],
            )

    def test_logout_revokes_only_current_device_session(self):
        first_login = db.create_messenger_login(
            "max", "max-two-device-user", chat_id="700001",
        )
        first_session = db.consume_login_token(first_login["token"])
        second_login = db.create_messenger_login(
            "max", "max-two-device-user", chat_id="700002",
        )
        second_session = db.consume_login_token(second_login["token"])

        self.assertEqual(first_session["chel_id"], second_session["chel_id"])
        self.assertTrue(db.revoke_user_session(first_session["session"]))
        self.assertIsNone(db.get_session_chel_id(first_session["session"]))
        self.assertEqual(
            db.get_session_chel_id(second_session["session"]),
            first_session["chel_id"],
        )

    def test_max_identity_cannot_be_rebound_to_another_user(self):
        first = db.create_max_login(910000001, 55001)
        self.assertEqual(first["chel_id"], "chel_max_000000055001")
        with self.assertRaisesRegex(ValueError, "уже привязан"):
            db.create_max_login(910000002, 55001)

    def test_blocked_max_identity_loses_existing_session(self):
        login = db.create_max_login(920000001, 56001)
        session = db.consume_login_token(login["token"])
        self.assertEqual(db.get_session_chel_id(session["session"]), login["chel_id"])
        with db.connection() as conn:
            conn.execute(
                "UPDATE external_identities SET access_status = 'blocked' WHERE chel_id = ?",
                (login["chel_id"],),
            )
            conn.commit()
        self.assertIsNone(db.get_session_chel_id(session["session"]))
        with self.assertRaises(PermissionError):
            db.create_max_login(920000001, 56001)

    def test_messenger_identity_keeps_anonymous_profile_and_restores_it(self):
        anonymous_chel_id = "chel_auth_test_profile"
        try:
            db.ensure_user(anonymous_chel_id)
            db.set_current_chel_id(anonymous_chel_id)
            db.save_profile({"preferred_name": "Сохранённая анкета"})
            intent = db.create_auth_intent("telegram")
            login = db.create_messenger_login(
                "telegram", "tg-user-1001", intent_token=intent["token"],
            )
            self.assertEqual(login["chel_id"], anonymous_chel_id)
            self.assertEqual(db.get_profile()["preferred_name"], "Сохранённая анкета")

            other_browser = "chel_auth_test_other_browser"
            db.ensure_user(other_browser)
            db.set_current_chel_id(other_browser)
            second_intent = db.create_auth_intent("telegram")
            restored = db.create_messenger_login(
                "telegram", "tg-user-1001", intent_token=second_intent["token"],
            )
            self.assertEqual(restored["chel_id"], anonymous_chel_id)
            session = db.consume_login_token(restored["token"])
            self.assertEqual(db.get_session_chel_id(session["session"]), anonymous_chel_id)
        finally:
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_existing_messenger_account_keeps_masterclass_return_path(self):
        token = "masterclass-returning-user-token-2026"
        owner_login = db.create_messenger_login(
            "telegram", "tg-masterclass-returning-user",
        )
        owner_chel_id = owner_login["chel_id"]
        temporary_chel_id = "chel_masterclass_new_device"
        previous_chel_id = db.current_chel_id()
        try:
            link = db.provision_masterclass_access(
                "7707083893", "ООО Возврат", "masterclass_1", token,
            )
            token = link["access_token"]
            return_path = f"/masterclass/{token}"
            db.ensure_user(temporary_chel_id, pending=True)
            db.record_masterclass_access(token, temporary_chel_id)
            db.set_current_chel_id(temporary_chel_id)
            db.mark_current_masterclass_continued()
            intent = db.create_auth_intent("telegram", return_path=return_path)

            restored = db.create_messenger_login(
                "telegram", "tg-masterclass-returning-user",
                intent_token=intent["token"],
            )
            self.assertEqual(restored["chel_id"], owner_chel_id)
            self.assertEqual(restored["return_path"], return_path)
            session = db.consume_login_token(restored["token"])
            self.assertEqual(session["return_path"], return_path)

            db.set_current_chel_id(owner_chel_id)
            access = db.current_masterclass_access()
            self.assertEqual(access["company"], "ООО Возврат")
            self.assertTrue(access["continued_at"])
            with db.connection() as connection:
                self.assertEqual(connection.execute(
                    "SELECT COUNT(*) FROM masterclass_access_users WHERE chel_id=?",
                    (temporary_chel_id,),
                ).fetchone()[0], 0)
        finally:
            db.ensure_user(previous_chel_id)
            db.set_current_chel_id(previous_chel_id)

    def test_existing_messenger_account_keeps_ikp_return_path(self):
        owner = db.create_messenger_login("telegram", "tg-ikp-returning-user")
        owner_chel_id = owner["chel_id"]
        temporary_chel_id = "chel_ikp_new_device_0001"
        previous_chel_id = db.current_chel_id()
        try:
            link = db.provision_ikp_access(
                "7707083893", "ООО Медосмотр", "ikp-return-token-2026-000000000001",
            )
            return_path = f"/ikp/{link['access_token']}"
            db.ensure_user(temporary_chel_id, pending=True)
            db.record_ikp_access(link["access_token"], temporary_chel_id)
            db.set_current_chel_id(temporary_chel_id)
            intent = db.create_auth_intent("telegram", return_path=return_path)
            restored = db.create_messenger_login(
                "telegram", "tg-ikp-returning-user", intent_token=intent["token"],
            )
            self.assertEqual(restored["chel_id"], owner_chel_id)
            self.assertEqual(restored["return_path"], return_path)
            db.set_current_chel_id(owner_chel_id)
            self.assertTrue(db.current_user_is_ikp())
            with db.connection() as connection:
                self.assertEqual(connection.execute(
                    "SELECT COUNT(*) FROM ikp_access_users WHERE chel_id=?",
                    (temporary_chel_id,),
                ).fetchone()[0], 0)
        finally:
            db.ensure_user(previous_chel_id)
            db.set_current_chel_id(previous_chel_id)

    def test_existing_messenger_account_receives_anonymous_psychology_journey(self):
        owner = db.create_messenger_login("telegram", "tg-psychology-merge-user")
        owner_chel_id = owner["chel_id"]
        temporary_chel_id = "chel_psychology_merge_temp"
        previous_chel_id = db.current_chel_id()
        try:
            link = db.provision_masterclass_access(
                "7707083893", "ООО Психология", "masterclass_1",
                "psychology-merge-masterclass-token-2026",
            )
            db.ensure_user(temporary_chel_id, pending=True)
            db.record_masterclass_access(link["access_token"], temporary_chel_id)
            db.set_current_chel_id(temporary_chel_id)
            db.mark_current_masterclass_profile_completed()
            conversation = db.create_or_get_masterclass_psychology_conversation()
            db.complete_chat_guide("masterclass_psychology")
            db.add_message(conversation["id"], "user", "Важная история", "psychologist")
            payment_order = db.create_psychology_session_payment_order(
                conversation["id"], 1,
            )
            intent = db.create_auth_intent("telegram")

            restored = db.create_messenger_login(
                "telegram", "tg-psychology-merge-user", intent_token=intent["token"],
            )
            self.assertEqual(restored["chel_id"], owner_chel_id)
            db.set_current_chel_id(owner_chel_id)
            self.assertEqual(
                db.current_masterclass_psychology_conversation_id(), conversation["id"],
            )
            self.assertIn(
                "masterclass_psychology", db.current_user_chat_guides(),
            )
            self.assertTrue(any(
                item["content"] == "Важная история"
                for item in db.list_messages(conversation["id"])
            ))
            with db.connection() as connection:
                moved_order = connection.execute(
                    "SELECT chel_id FROM payment_orders WHERE id=?",
                    (payment_order["id"],),
                ).fetchone()
            self.assertEqual(moved_order["chel_id"], owner_chel_id)
        finally:
            db.ensure_user(previous_chel_id)
            db.set_current_chel_id(previous_chel_id)

    def test_account_merge_stops_when_both_accounts_have_psychology_chat(self):
        owner = db.create_messenger_login("telegram", "tg-psychology-conflict-user")
        owner_chel_id = owner["chel_id"]
        temporary_chel_id = "chel_psychology_conflict_temp"
        previous_chel_id = db.current_chel_id()
        try:
            link = db.provision_masterclass_access(
                "7707083893", "ООО Конфликт", "masterclass_1",
                "psychology-conflict-masterclass-token-2026",
            )
            for chel_id in (owner_chel_id, temporary_chel_id):
                db.ensure_user(chel_id, pending=True)
                db.record_masterclass_access(link["access_token"], chel_id)
                db.set_current_chel_id(chel_id)
                db.mark_current_masterclass_profile_completed()
                db.create_or_get_masterclass_psychology_conversation()
            db.set_current_chel_id(temporary_chel_id)
            intent = db.create_auth_intent("telegram")
            with self.assertRaisesRegex(ValueError, "Данные сохранены"):
                db.create_messenger_login(
                    "telegram", "tg-psychology-conflict-user",
                    intent_token=intent["token"],
                )
            db.set_current_chel_id(temporary_chel_id)
            self.assertTrue(db.current_masterclass_psychology_conversation_id())
            db.set_current_chel_id(owner_chel_id)
            self.assertTrue(db.current_masterclass_psychology_conversation_id())
        finally:
            db.ensure_user(previous_chel_id)
            db.set_current_chel_id(previous_chel_id)

    def test_used_messenger_link_remains_bound_to_its_owner(self):
        login = db.create_messenger_login("telegram", "tg-repeat-link-owner")
        session = db.consume_login_token(login["token"])
        self.assertEqual(
            db.get_consumed_login_owner(login["token"]),
            login["chel_id"],
        )
        self.assertEqual(
            db.get_session_chel_id(session["session"]),
            login["chel_id"],
        )
        self.assertIsNone(db.consume_login_token(login["token"]))

        # Creating another link must not delete the ownership marker.
        db.create_messenger_login("telegram", "tg-repeat-link-cleanup")
        self.assertEqual(
            db.get_consumed_login_owner(login["token"]),
            login["chel_id"],
        )

    def test_reused_link_only_accepts_matching_browser_session(self):
        class FakeHandler:
            def __init__(self, cookie):
                self.headers = {"Cookie": cookie}
                self.status = None
                self.response_headers = {}

            def send_response(self, status):
                self.status = status

            def _send_security_headers(self):
                pass

            def send_header(self, name, value):
                self.response_headers[name] = value

            def end_headers(self):
                pass

        with (
            patch.object(db, "consume_login_token", return_value=None),
            patch.object(db, "get_consumed_login_owner", return_value="chel_owner"),
            patch.object(db, "get_session_chel_id", return_value="chel_owner"),
            patch.object(db, "set_current_chel_id") as set_current,
        ):
            handler = FakeHandler("consilium_session=matching-session")
            ConsiliumHandler._consume_messenger_login(handler, "used-token")
            self.assertEqual(handler.status, 303)
            self.assertEqual(
                handler.response_headers["Location"],
                "/?auth=messenger_login",
            )
            set_current.assert_called_once_with("chel_owner")

        with (
            patch.object(db, "consume_login_token", return_value=None),
            patch.object(db, "get_consumed_login_owner", return_value="chel_owner"),
            patch.object(db, "get_session_chel_id", return_value=None),
        ):
            handler = FakeHandler("")
            ConsiliumHandler._consume_messenger_login(handler, "used-token")
            self.assertEqual(handler.status, 303)
            self.assertEqual(
                handler.response_headers["Location"],
                "/?auth=messenger_required",
            )

    def test_one_user_can_link_telegram_and_max(self):
        chel_id = "chel_auth_test_two_messengers"
        try:
            db.ensure_user(chel_id)
            db.set_current_chel_id(chel_id)
            telegram_intent = db.create_auth_intent("telegram")
            telegram = db.create_messenger_login(
                "telegram", "tg-user-2001", intent_token=telegram_intent["token"],
            )
            max_intent = db.create_auth_intent("max")
            max_login = db.create_messenger_login(
                "max", "max-user-2001", intent_token=max_intent["token"],
            )
            self.assertEqual(telegram["chel_id"], chel_id)
            self.assertEqual(max_login["chel_id"], chel_id)
            self.assertEqual(
                {item["provider"] for item in db.current_external_identities()},
                {"telegram", "max"},
            )
        finally:
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_existing_max_identity_refreshes_recipient_chat(self):
        login = db.create_messenger_login(
            "max", "max-user-chat-refresh", chat_id="700001",
        )
        refreshed = db.create_messenger_login(
            "max", "max-user-chat-refresh", chat_id="700002",
        )
        with db.connection() as conn:
            identity = conn.execute(
                """SELECT chat_id FROM external_identities
                WHERE provider='max' AND provider_user_id=?""",
                ("max-user-chat-refresh",),
            ).fetchone()
        self.assertEqual(login["chel_id"], refreshed["chel_id"])
        self.assertEqual(identity["chat_id"], "700002")

    def test_auth_intent_is_provider_specific_and_one_time(self):
        chel_id = "chel_auth_test_intent"
        try:
            db.ensure_user(chel_id)
            db.set_current_chel_id(chel_id)
            intent = db.create_auth_intent("telegram")
            with self.assertRaisesRegex(ValueError, "недействителен"):
                db.create_messenger_login("max", "max-user-3001", intent_token=intent["token"])
            db.create_messenger_login("telegram", "tg-user-3001", intent_token=intent["token"])
            with self.assertRaisesRegex(ValueError, "недействителен"):
                db.create_messenger_login("telegram", "tg-user-3002", intent_token=intent["token"])
        finally:
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_auth_screen_explains_messenger_and_anonymous_access(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        self.assertIn('id="authGate"', index)
        self.assertIn('id="telegramAuthButton"', index)
        self.assertIn('id="maxAuthButton"', index)
        self.assertIn('id="anonymousAuthButton"', index)
        self.assertIn('id="anonymousWarning"', index)
        self.assertIn("consilium_anonymous_access", script)
        self.assertIn("=== identity.chel_id", script)
        self.assertIn("/api/auth/messenger/start", script)
        self.assertIn("identity.authenticated", script)

    def test_returning_user_cannot_skip_examination_and_final_screens(self):
        project_root = Path(__file__).resolve().parents[1]
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        main_source = (project_root / "backend" / "main.py").read_text(encoding="utf-8")
        self.assertIn('entryParams.get(\'auth\') === \'messenger_login\'', script)
        self.assertIn("function hasCompletedQuestionnaire(onboarding)", script)
        self.assertIn("onboarding?.profile?.updated_at", script)
        self.assertIn("['exams','payment','complete'].includes(onboarding?.status)", script)
        self.assertIn("async function enterKnownUser()", script)
        self.assertIn("const onboarding = await api('/api/onboarding');", script)
        self.assertIn("openCompletedMessengerAccount:true", script)
        self.assertIn("&& state.onboarding.status === 'complete'", script)
        self.assertIn("&& state.onboarding.intro_seen", script)
        self.assertIn("function renderRequiredStandardOnboarding()", script)
        self.assertIn("if (!allowIncompleteOnboarding && renderRequiredStandardOnboarding()) return false", script)
        self.assertIn("state.returnToChatAfterExaminations && state.onboarding.intro_seen", script)
        self.assertIn("['questionnaire','not_medical_exam','exams','payment'].includes(onboarding.status)", script)
        self.assertIn("allowIncompleteOnboarding:true", script)
        self.assertNotIn("_chat_access_allowed", main_source)
        self.assertNotIn(
            "Сначала завершите выбор обследований и финальный экран анкеты",
            main_source,
        )
        self.assertIn('if path == "/api/result-entry/start":', main_source)
        self.assertIn("if not _result_entry_can_start(onboarding):", main_source)
        self.assertIn(
            'self.send_header("Location", login.get("return_path") or "/?auth=messenger_login")',
            main_source,
        )

    def test_open_chat_always_answers_regardless_of_onboarding_state(self):
        class FakeHandler:
            path = "/api/chat"
            response = None

            def _ensure_user_context(self):
                return None

            def _read_json(self, **_kwargs):
                return {
                    "conversation_id": "general-conversation-1",
                    "message": "Здравствуйте",
                    "attachments": [],
                }

            def _validate_attachments(self, attachments):
                return attachments

            def _track_analytics(self, *_args, **_kwargs):
                return None

            def _json(self, status, payload):
                self.response = (status, payload)
                return self.response

        class FakeResult:
            conversation_id = "general-conversation-1"

            def to_dict(self):
                return {
                    "conversation_id": self.conversation_id,
                    "assistant_message": {"content": "Здравствуйте!"},
                    "agent": "manager",
                    "action": "continue",
                }

        conversation = {
            "id": "general-conversation-1",
            "dialog_type": "general",
            "ai_enabled": True,
            "human_status": "none",
        }
        handler = FakeHandler()
        with (
            patch("backend.main.db.get_onboarding", side_effect=AssertionError(
                "The chat endpoint must not inspect onboarding state",
            )),
            patch("backend.main.db.get_conversation", return_value=conversation),
            patch("backend.main.db.list_messages", return_value=[{"id": 1}]),
            patch("backend.main.orchestrator.process", return_value=FakeResult()) as process,
        ):
            ConsiliumHandler.do_POST(handler)

        self.assertEqual(handler.response[0], 200)
        self.assertEqual(
            handler.response[1]["assistant_message"]["content"], "Здравствуйте!",
        )
        process.assert_called_once()

    def test_psychology_payment_back_restores_chat_instead_of_medical_funnel(self):
        project_root = Path(__file__).resolve().parents[1]
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        leave_result = script.split(
            "async function leavePaymentResult()", 1,
        )[1].split("async function returnToConsultationPayment", 1)[0]
        finish_payment = script.split(
            "async function finishPsychologySessionPayment", 1,
        )[1].split("function beginPsychologySessionPurchase", 1)[0]
        cancel_payment = script.split(
            "else if (action === 'cancel-psychology-session-payment')", 1,
        )[1].split("else if (action === 'open-psychology-session-chat')", 1)[0]
        for flow in (leave_result, finish_payment, cancel_payment):
            self.assertIn(
                "openMainApp({skipIntro:true, allowIncompleteOnboarding:true})",
                flow,
            )
        self.assertIn("openPsychologyPackages()", cancel_payment)

    def test_result_link_cannot_replace_an_active_standard_funnel(self):
        self.assertTrue(_result_entry_can_start({"status": "appearance"}))
        self.assertFalse(_result_entry_can_start({"status": "questionnaire"}))
        self.assertFalse(_result_entry_can_start({"status": "not_medical_exam"}))
        self.assertFalse(_result_entry_can_start({"status": "exams"}))
        self.assertFalse(_result_entry_can_start({"status": "payment"}))
        self.assertFalse(_result_entry_can_start({
            "status": "complete", "intro_seen": False,
            "payment_status": "skipped", "selected_tests": [],
        }))
        self.assertFalse(_result_entry_can_start({
            "status": "complete", "intro_seen": False,
            "payment_status": "pay_at_exam", "selected_tests": ["lipids"],
        }))
        self.assertTrue(_result_entry_can_start({
            "status": "complete", "intro_seen": True,
            "payment_status": "pay_at_exam", "selected_tests": ["lipids"],
        }))

    def test_messenger_can_be_linked_from_menu_and_after_examinations(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        styles = (project_root / "static" / "styles.css").read_text(encoding="utf-8")
        self.assertIn('id="menuMessengerLinkButton"', index)
        self.assertIn('id="messengerLinkModal"', index)
        self.assertIn('data-onboarding-action="link-messenger-after-exams"', script)
        self.assertIn('data-onboarding-action="link-messenger-after-skip"', script)
        self.assertIn("state.identity?.authenticated ? ''", script)
        self.assertIn("consilium_messenger_link_pending", script)
        self.assertIn("/api/auth/messenger/start", script)
        self.assertIn("messenger-link-option", styles)
        self.assertIn("exam-messenger-offer", styles)

    def test_auth_token_is_redacted_from_application_log(self):
        fake_handler = type("FakeHandler", (), {"address_string": lambda self: "127.0.0.1"})()
        with patch("builtins.print") as output:
            ConsiliumHandler.log_message(
                fake_handler, '%s', "GET /auth/max?t=super-secret-token HTTP/1.1"
            )
        logged = output.call_args.args[0]
        self.assertNotIn("super-secret-token", logged)
        self.assertIn("[REDACTED]", logged)
        with patch("builtins.print") as output:
            ConsiliumHandler.log_message(
                fake_handler, '%s', "GET /auth/messenger?t=another-secret HTTP/1.1"
            )
        self.assertNotIn("another-secret", output.call_args.args[0])

    def test_messenger_login_get_requires_user_confirmation_before_consuming_token(self):
        class FakeHandler:
            response = None

            def _bytes(self, status, body, content_type):
                self.response = (status, body.decode("utf-8"), content_type)

        handler = FakeHandler()
        ConsiliumHandler._show_messenger_login_confirmation(
            handler, "/auth/messenger", 'fresh-token"><script>',
        )
        status, body, content_type = handler.response
        self.assertEqual(status, 200)
        self.assertEqual(content_type, "text/html; charset=utf-8")
        self.assertIn('method="post" action="/auth/messenger"', body)
        self.assertIn("Войти в Консилиум", body)
        self.assertNotIn('value="fresh-token"><script>"', body)

    def test_messenger_login_post_consumes_token_after_confirmation(self):
        encoded = b"t=fresh-login-token"

        class FakeHandler:
            path = "/auth/messenger"
            headers = {"Content-Length": str(len(encoded))}
            rfile = io.BytesIO(encoded)
            consumed = ""

            def _consume_messenger_login(self, token):
                self.consumed = token

        handler = FakeHandler()
        ConsiliumHandler.do_POST(handler)
        self.assertEqual(handler.consumed, "fresh-login-token")

    def test_psychologist_payment_instruction_post_route_is_reachable(self):
        class FakeHandler:
            path = (
                "/api/manager/conversations/conversation-1/"
                "psychology-session-payment-instruction"
            )
            response = None

            def _manager_authorized(self):
                return {
                    "id": 7,
                    "display_name": "Психолог",
                    "role": "psychologist",
                }

            def _json(self, status, payload):
                self.response = (status, payload)
                return self.response

        handler = FakeHandler()
        with (
            patch(
                "backend.main.db.manager_send_psychology_session_payment_instruction",
                return_value={"id": 41, "content": "Инструкция"},
            ) as send_instruction,
            patch(
                "backend.main.db.manager_conversation_detail",
                return_value={"conversation": {"id": "conversation-1"}},
            ),
        ):
            ConsiliumHandler.do_POST(handler)

        self.assertEqual(handler.response[0], 201)
        self.assertEqual(handler.response[1]["message"]["id"], 41)
        send_instruction.assert_called_once_with(
            "conversation-1", "Психолог", "psychologist",
        )

    def test_psychologist_session_invitation_post_route_is_reachable(self):
        class FakeHandler:
            path = (
                "/api/manager/conversations/conversation-1/"
                "psychology-session-invitation"
            )
            response = None

            def _manager_authorized(self):
                return {"id": 7, "display_name": "Психолог", "role": "psychologist"}

            def _read_json(self, **_kwargs):
                return {
                    "meeting_url": "https://meet.example.ru/15507",
                    "meeting_date": "2026-12-20",
                    "meeting_time": "15:30",
                }

            def _json(self, status, payload):
                self.response = (status, payload)
                return self.response

        handler = FakeHandler()
        with (
            patch(
                "backend.main.db.manager_send_psychology_session_invitation",
                return_value={"id": 42, "content": "Приглашение"},
            ) as send_invitation,
            patch(
                "backend.main.db.manager_conversation_detail",
                return_value={
                    "conversation": {"id": "conversation-1"},
                    "messages": [{"id": 42, "content": "Приглашение"}],
                },
            ),
        ):
            ConsiliumHandler.do_POST(handler)

        self.assertEqual(handler.response[0], 201)
        self.assertEqual(handler.response[1]["message"]["id"], 42)
        self.assertEqual(handler.response[1]["detail"]["messages"][0]["id"], 42)
        send_invitation.assert_called_once_with(
            "conversation-1", "Психолог", "psychologist",
            "https://meet.example.ru/15507", "2026-12-20", "15:30",
        )

    def test_local_startup_prints_a_reusable_masterclass_test_link(self):
        original_app_env = settings.app_env
        try:
            object.__setattr__(settings, "app_env", "development")
            with (
                patch(
                    "backend.main.db.normalize_masterclass_identity",
                    return_value=(
                        "company:test:masterclass:masterclass_1", "", "Тест",
                        "masterclass_1", "Мастер-класс 1",
                    ),
                ),
                patch(
                    "backend.main.db.provision_masterclass_access",
                    return_value={"access_token": "t" * 43},
                ) as provision,
            ):
                url = _local_masterclass_test_url("http://127.0.0.1:8123")
            self.assertEqual(
                url, f"http://127.0.0.1:8123/masterclass/{'t' * 43}",
            )
            provision.assert_called_once()

            object.__setattr__(settings, "app_env", "production")
            self.assertEqual(
                _local_masterclass_test_url("https://consilium.example.ru"), "",
            )
        finally:
            object.__setattr__(settings, "app_env", original_app_env)

    def test_psychology_session_payment_uses_real_yookassa_redirect(self):
        class FakeHandler:
            path = "/api/payments/yookassa/create-psychology-session"
            response = None
            analytics = None

            def _ensure_user_context(self):
                return None

            def _read_json(self, **_kwargs):
                return {
                    "conversation_id": "psychology-1",
                    "session_count": 1,
                    "receipt_email": "person@example.ru",
                    "accept_offer": True,
                }

            def _track_analytics(self, event, params):
                self.analytics = (event, params)

            def _json(self, status, payload):
                self.response = (status, payload)
                return self.response

        handler = FakeHandler()
        order = {"id": "order-real", "status": "creating"}
        private_order = {
            "id": "order-real", "provider_payment_id": "",
            "amount_kopecks": 350000, "order_type": "psychology_session",
            "idempotence_key": "idem-real", "items": [{
                "name": "1 сессия с психологом · 60 минут", "price": 3500,
            }],
        }
        provider_payment = {
            "id": "2f3e4567-89ab-4cde-8012-3456789abcde",
            "status": "pending", "paid": False,
            "confirmation": {"confirmation_url": "https://yoomoney.ru/pay/real"},
        }
        public_order = {
            "id": "order-real", "status": "pending", "amount": "3500.00",
            "confirmation_url": "https://yoomoney.ru/pay/real",
        }
        original_payments_enabled = settings.online_payments_enabled
        original_offer_url = settings.psychology_offer_url
        original_policy_url = settings.personal_data_policy_url
        try:
            object.__setattr__(settings, "online_payments_enabled", True)
            object.__setattr__(settings, "psychology_offer_url", "")
            object.__setattr__(settings, "personal_data_policy_url", "")
            with (
                patch("backend.main.yookassa.configured", return_value=True),
                patch(
                    "backend.main.db.create_psychology_session_payment_order",
                    return_value=order,
                ) as create_order,
                patch(
                    "backend.main.db.payment_order_private",
                    return_value=private_order,
                ),
                patch(
                    "backend.main.yookassa.create_payment",
                    return_value=provider_payment,
                ) as create_payment,
                patch(
                    "backend.main.db.attach_yookassa_payment",
                    return_value=public_order,
                ) as attach_payment,
            ):
                ConsiliumHandler.do_POST(handler)
        finally:
            object.__setattr__(
                settings, "online_payments_enabled", original_payments_enabled,
            )
            object.__setattr__(settings, "psychology_offer_url", original_offer_url)
            object.__setattr__(
                settings, "personal_data_policy_url", original_policy_url,
            )

        self.assertEqual(handler.response, (201, {"order": public_order}))
        create_order.assert_called_once_with("psychology-1", 1)
        create_payment.assert_called_once()
        self.assertEqual(create_payment.call_args.args[0], private_order)
        self.assertIn("payment_source=psychology_session", create_payment.call_args.args[1])
        self.assertEqual(create_payment.call_args.args[2], "person@example.ru")
        attach_payment.assert_called_once_with("order-real", provider_payment)
        self.assertEqual(handler.analytics[0], "psychology_session_payment_created")

        project_root = Path(__file__).resolve().parents[1]
        app = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        main = (project_root / "backend" / "main.py").read_text(encoding="utf-8")
        self.assertNotIn("/api/payments/local-test/psychology-session", app + main)
        self.assertNotIn("psychology_payment_simulation_enabled", app + main)
        self.assertNotIn("Имитировать оплату", app)
        self.assertIn('id="psychologyAcceptOffer"', app)
        self.assertNotIn('id="psychologyAcceptPersonalData"', app)
        self.assertIn("accept_offer:offerConsent?.checked === true", app)
        self.assertNotIn("accept_personal_data:", app)

    def test_metric2_masterclass_payment_never_calls_yookassa(self):
        class FakeHandler:
            path = "/api/payments/yookassa/create-psychology-session"
            response = None
            analytics = None

            def _ensure_user_context(self):
                return None

            def _read_json(self, **_kwargs):
                return {
                    "conversation_id": "psychology-test",
                    "session_count": 1,
                    "test_payment_token": "signed-test-token",
                }

            def _track_analytics(self, event, params):
                self.analytics = (event, params)

            def _json(self, status, payload):
                self.response = (status, payload)
                return self.response

        completed = {
            "id": "test-order", "status": "succeeded", "paid": True,
            "test": True, "amount": "3500.00", "confirmation_url": "",
        }
        handler = FakeHandler()
        with (
            patch(
                "backend.main.db.verify_masterclass_test_payment_token",
                return_value=True,
            ) as verify_test_token,
            patch(
                "backend.main.db.create_psychology_session_payment_order",
                return_value={"id": "test-order"},
            ) as create_order,
            patch(
                "backend.main.db.complete_test_psychology_session_payment",
                return_value=completed,
            ) as complete_payment,
            patch("backend.main.yookassa.create_payment") as create_yookassa,
        ):
            ConsiliumHandler.do_POST(handler)

        self.assertEqual(handler.response, (201, {"order": completed}))
        create_order.assert_called_once_with("psychology-test", 1)
        verify_test_token.assert_called_once_with("signed-test-token")
        complete_payment.assert_called_once_with("test-order")
        create_yookassa.assert_not_called()
        self.assertEqual(handler.analytics[1]["provider"], "test")
        self.assertTrue(handler.analytics[1]["test"])

        project_root = Path(__file__).resolve().parents[1]
        app = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        self.assertIn("psychology_session_payment_test_mode", app)
        self.assertIn("Подтвердить тестовую оплату", app)
        self.assertIn("Деньги не списываются, ЮKassa не открывается", app)

    def test_psychology_payment_requires_offer_consent_server_side(self):
        class FakeHandler:
            path = "/api/payments/yookassa/create-psychology-session"
            response = None

            def _ensure_user_context(self):
                return None

            def _read_json(self, **_kwargs):
                return {
                    "conversation_id": "psychology-1", "session_count": 1,
                    "accept_offer": False,
                }

            def _track_analytics(self, *_args, **_kwargs):
                return None

            def _json(self, status, payload):
                self.response = (status, payload)
                return self.response

        originals = (
            settings.online_payments_enabled,
            settings.psychology_offer_url,
            settings.personal_data_policy_url,
        )
        try:
            object.__setattr__(settings, "online_payments_enabled", True)
            object.__setattr__(settings, "psychology_offer_url", "")
            object.__setattr__(
                settings, "personal_data_policy_url", "https://example.ru/privacy",
            )
            handler = FakeHandler()
            with (
                patch("backend.main.yookassa.configured", return_value=True),
                patch(
                    "backend.main.db.create_psychology_session_payment_order",
                ) as create_order,
            ):
                ConsiliumHandler.do_POST(handler)
        finally:
            object.__setattr__(settings, "online_payments_enabled", originals[0])
            object.__setattr__(settings, "psychology_offer_url", originals[1])
            object.__setattr__(settings, "personal_data_policy_url", originals[2])

        self.assertEqual(handler.response[0], 422)
        self.assertIn("оферты", handler.response[1]["detail"])
        create_order.assert_not_called()

    def test_psychology_offer_uses_bundled_pdf_and_allows_https_override(self):
        original_offer_url = settings.psychology_offer_url
        try:
            object.__setattr__(settings, "psychology_offer_url", "")
            self.assertEqual(
                _psychology_offer_url(), "/static/psychology-offer.pdf",
            )
            object.__setattr__(
                settings, "psychology_offer_url", "https://example.ru/offer",
            )
            self.assertEqual(
                _psychology_offer_url(), "https://example.ru/offer",
            )
            object.__setattr__(
                settings, "psychology_offer_url", "http://example.ru/unsafe",
            )
            self.assertEqual(
                _psychology_offer_url(), "/static/psychology-offer.pdf",
            )
        finally:
            object.__setattr__(settings, "psychology_offer_url", original_offer_url)

        offer = (
            Path(__file__).resolve().parents[1]
            / "static" / "psychology-offer.pdf"
        )
        self.assertTrue(offer.is_file())
        self.assertTrue(offer.read_bytes().startswith(b"%PDF-"))

    def test_paid_psychology_session_connects_psychologist_to_main_chat(self):
        class FakeHandler:
            path = "/api/psychology-sessions/manager-help"
            response = None

            def _ensure_user_context(self):
                return None

            def _read_json(self, **_kwargs):
                return {"conversation_id": "psychology-conversation-1"}

            def _track_analytics(self, *_args, **_kwargs):
                return None

            def _json(self, status, payload):
                self.response = (status, payload)
                return self.response

        handler = FakeHandler()
        with (
            patch("backend.main.db.get_conversation", return_value={
                "id": "psychology-conversation-1",
                "dialog_type": "masterclass_psychology",
                "human_ticket_id": "76245",
                "human_status": "pending",
                "human_recipient_role": "psychologist",
                "human_channel": "call",
            }),
            patch("backend.main.db.psychology_session_summary", return_value={
                "free_available": False, "remaining_paid": 1,
            }),
            patch("backend.main.db.create_conversation") as create_chat,
            patch("backend.main.db.add_message", side_effect=[
                {"id": 51, "content": "Нужна помощь менеджера"},
                {"id": 52, "content": "Менеджер приглашён"},
            ]),
            patch("backend.main.db.confirm_human_chat", return_value=({
                "id": "psychology-conversation-1", "human_ticket_id": "H-123456",
            }, True)) as confirm_human,
            patch("backend.main.db.enqueue_manager_notifications") as enqueue,
        ):
            ConsiliumHandler.do_POST(handler)

        self.assertEqual(handler.response[0], 201)
        self.assertEqual(
            handler.response[1]["conversation_id"], "psychology-conversation-1",
        )
        create_chat.assert_not_called()
        enqueue.assert_called_once()
        self.assertEqual(confirm_human.call_args.args[0], "psychology-conversation-1")
        self.assertEqual(confirm_human.call_args.kwargs["recipient_role"], "psychologist")
        self.assertEqual(enqueue.call_args.kwargs["recipient_role"], "psychologist")
        self.assertEqual(
            enqueue.call_args.kwargs["request_kind"],
            "psychology_session_messenger_help",
        )
        app_script = (Path(__file__).resolve().parents[1] / "static" / "app.js").read_text(
            encoding="utf-8",
        )
        self.assertIn("button.textContent = 'Подключаем психолога…'", app_script)
        self.assertNotIn(
            "if (!state.conversationId || state.processing) return;\n"
            "  const button = $('#psychologySessionRequestManager');",
            app_script,
        )

    def test_psychology_crisis_detector_catches_direct_and_indirect_intent(self):
        for message in (
            "Я хочу причинить себе вред",
            "Я планирую покончить с собой",
            "Боюсь, что сегодня убью его",
            "У меня есть план самоубийства",
            "Я не хочу жить",
            "Всем будет лучше без меня",
            "Не вижу больше смысла жить",
            "Хочу уснуть и не проснуться",
            "Думаю исчезнуть навсегда",
            "Это моё последнее сообщение. Прощайте",
            "Боюсь, что могу сорваться и ударить кого-нибудь",
            "Я уже порезала себя",
            "Я не хочу навредить себе, но боюсь, что убью его",
        ):
            with self.subTest(message=message):
                self.assertTrue(_psychology_crisis_detected(message))

        for message in (
            "Я не хочу причинить себе вред",
            "Я не собираюсь навредить себе",
            "Мы обсуждали тему суицида на лекции",
            "Иногда мне тревожно и одиноко",
            "Как записаться на консультацию?",
        ):
            with self.subTest(message=message):
                self.assertFalse(_psychology_crisis_detected(message))

    def test_psychology_risk_is_clarified_before_emergency_escalation(self):
        class FakeHandler:
            path = "/api/chat"
            response = None
            analytics = []

            def _ensure_user_context(self):
                return None

            def _read_json(self, **_kwargs):
                return {
                    "conversation_id": "psychology-conversation-1",
                    "message": "Я хочу причинить себе вред",
                    "attachments": [],
                }

            def _validate_attachments(self, attachments):
                return attachments

            def _track_analytics(self, event, *_args, **_kwargs):
                self.analytics.append(event)

            def _json(self, status, payload):
                self.response = (status, payload)
                return self.response

        handler = FakeHandler()
        psychology_chat = {
            "id": "psychology-conversation-1",
            "dialog_type": "masterclass_psychology",
            "ai_enabled": True,
            "human_status": "none",
            "context_summary": "{}",
        }
        with (
            patch("backend.main.db.get_conversation", return_value=psychology_chat),
            patch("backend.main.db.list_messages", return_value=[{"id": 1}]),
            patch("backend.main.db.add_message", side_effect=[
                {"id": 71, "role": "user", "content": "Я хочу причинить себе вред"},
                {"id": 72, "role": "assistant", "content": "Спасибо, что сказали. Мне важно уточнить: бывают ли у вас мысли, что не хочется жить?"},
            ]) as add_message,
            patch("backend.main.db.get_psychology_dialog_state", return_value={
                "risk_flags": [], "priority": "routine",
            }),
            patch("backend.main.db.save_psychology_dialog_state") as save_state,
            patch("backend.main.db.confirm_human_chat") as confirm_human,
            patch("backend.main.db.enqueue_manager_notifications") as notify,
            patch("backend.main.orchestrator.process") as process,
        ):
            ConsiliumHandler.do_POST(handler)

        self.assertEqual(handler.response[0], 200)
        self.assertFalse(handler.response[1]["crisis_escalation"])
        self.assertTrue(handler.response[1]["ai_enabled"])
        self.assertIn("не хочется жить", handler.response[1]["assistant_message"]["content"])
        self.assertEqual(handler.response[1]["agent"], "psychologist")
        self.assertEqual(
            add_message.call_args.args[:2],
            ("psychology-conversation-1", "assistant"),
        )
        save_state.assert_called_once()
        confirm_human.assert_not_called()
        notify.assert_not_called()
        process.assert_not_called()

    def test_main_psychology_chat_accepts_messages_while_psychologist_is_connected(self):
        class FakeHandler:
            path = "/api/chat"
            response = None

            def _ensure_user_context(self):
                return None

            def _read_json(self, **_kwargs):
                return {
                    "conversation_id": "psychology-conversation-1",
                    "message": "Мне удобно созвониться вечером.",
                    "attachments": [],
                }

            def _validate_attachments(self, attachments):
                return attachments

            def _track_analytics(self, *_args, **_kwargs):
                return None

            def _json(self, status, payload):
                self.response = (status, payload)
                return self.response

        handler = FakeHandler()
        psychology_chat = {
            "id": "psychology-conversation-1",
            "dialog_type": "masterclass_psychology",
            "ai_enabled": False,
            "human_status": "pending",
            "human_ticket_id": "H-123456",
            "context_summary": "{}",
        }
        with (
            patch("backend.main.db.get_conversation", return_value=psychology_chat),
            patch("backend.main.db.list_messages", return_value=[{"id": 1}]),
            patch(
                "backend.main.db.add_user_message_waiting_for_manager",
                return_value=({
                    "id": 53, "content": "Мне удобно созвониться вечером.",
                }, psychology_chat),
            ) as add_waiting,
            patch("backend.main.db.enqueue_manager_notifications") as notify,
        ):
            ConsiliumHandler.do_POST(handler)

        self.assertEqual(handler.response[0], 202)
        self.assertTrue(handler.response[1]["queued_for_human"])
        self.assertEqual(handler.response[1]["human_status"], "pending")
        add_waiting.assert_called_once_with(
            "psychology-conversation-1", "Мне удобно созвониться вечером.", [],
        )
        notify.assert_called_once_with(
            "new_message", "psychology-conversation-1",
            message_id=53, message_text="Мне удобно созвониться вечером.",
        )

    def test_psychology_session_request_notifies_psychologists_with_request_number(self):
        class FakeHandler:
            path = "/api/psychology-sessions/request"
            response = None

            def _ensure_user_context(self):
                return None

            def _read_json(self, **_kwargs):
                return {"conversation_id": "psychology-conversation-1"}

            def _track_analytics(self, *_args, **_kwargs):
                return None

            def _json(self, status, payload):
                self.response = (status, payload)
                return self.response

        handler = FakeHandler()
        session = {
            "id": "psy-session-1",
            "created": True,
            "request_number": "43817",
            "access_type": "paid",
        }
        with (
            patch(
                "backend.main.db.request_psychology_session",
                return_value=session,
            ),
            patch(
                "backend.main.db.psychology_session_summary",
                return_value={"pending_session": session},
            ),
            patch(
                "backend.main.db.add_message",
                return_value={
                    "id": 501,
                    "role": "assistant",
                    "content": (
                        "Заявка №43817 отправлена. Ожидайте ответа специалиста — "
                        "психолог свяжется с вами для согласования времени и формата сессии."
                    ),
                },
            ) as add_message,
            patch("backend.main.db.enqueue_manager_notifications") as notify,
        ):
            ConsiliumHandler.do_POST(handler)

        self.assertEqual(handler.response[0], 200)
        self.assertEqual(handler.response[1]["message"]["id"], 501)
        add_message.assert_called_once()
        notify.assert_called_once_with(
            "psychology_session_requested", "psychology-conversation-1",
            message_id=43817,
            recipient_role="psychologist", request_kind="psychology_session",
            request_number="43817",
        )

    def test_onboarding_state_and_lifestyle_profile_are_persisted(self):
        appearance = db.save_onboarding(status="questionnaire", font_size="large")
        self.assertEqual(appearance["font_size"], "large")
        profile = db.save_profile({
            "age": 41, "sex": "male", "height_cm": 178, "weight_kg": 92,
            "smoking": "former", "alcohol": "rarely", "activity": "moderate",
            "blood_pressure": "high", "blood_sugar": "unknown", "dark_in_eyes": "no",
            "driving_time": "1_to_2h", "joint_pain": "no", "fatigue": "yes",
        })
        state = db.save_onboarding(
            status="payment", selected_tests=["fatigue_basic", "lipids"], payment_status="pending"
        )
        self.assertEqual(profile["activity"], "moderate")
        self.assertEqual(profile["driving_time"], "1_to_2h")
        self.assertEqual(state["selected_tests"], ["fatigue_basic", "lipids"])
        self.assertFalse(state["intro_seen"])
        state = db.save_onboarding(status="complete", intro_seen=True)
        self.assertTrue(state["intro_seen"])
        self.assertEqual(state["font_size"], "large")
        self.assertEqual(len(TEST_CATALOG), 20)
        self.assertIn("fatigue_basic", recommend_test_ids(profile))
        self.assertIn("fatigue_extended", recommend_test_ids(profile))
        self.assertIn("weight_basic", recommend_test_ids(profile))
        self.assertIn("weight_extended", recommend_test_ids(profile))

    def test_driving_time_question_is_inserted_after_blood_sugar_everywhere(self):
        project_root = Path(__file__).resolve().parents[1]
        app = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        dashboard = (project_root / "static" / "dashboard.js").read_text(encoding="utf-8")
        dashboard_html = (project_root / "dashboard.html").read_text(encoding="utf-8")
        questionnaire = app.split("const onboardingQuestions = [", 1)[1].split("];", 1)[0]
        keys = re.findall(r"key:'([^']+)'", questionnaire)

        self.assertEqual(keys[keys.index("blood_sugar") + 1], "driving_time")
        self.assertEqual(keys[keys.index("driving_time") + 1], "joint_pain")
        self.assertEqual(len(keys), 19)
        for text in (
            "Сколько в среднем времени в день вы проводите за рулём?",
            "Не управляю автомобилем", "До 1 часа", "От 1 до 2 часов", "Более 2 часов",
        ):
            self.assertIn(text, questionnaire)
            self.assertIn(text, dashboard)
        self.assertIn('id="drivingTimeDistribution"', dashboard_html)
        self.assertIn('id="drivingTimeAnswered"', dashboard_html)
        self.assertIn("metric2-mock-choice-grid", dashboard)

        definitions = analytics._metric2_screen_definitions()
        screens = {item["id"]: item for item in definitions}
        driving = screens["question_driving_time"]
        self.assertEqual(driving["stage"], "Анкета · 13/19")
        definition_ids = [item["id"] for item in definitions]
        self.assertEqual(
            definition_ids[definition_ids.index("question_driving_time") - 1],
            "question_blood_sugar",
        )
        answer = next(item for item in driving["actions"] if item["id"] == "answer")
        self.assertEqual(answer["target"], "question_joint_pain")

        with self.assertRaisesRegex(ValueError, "driving_time"):
            ConsiliumHandler._validate_profile({"driving_time": "all_day"})

    def test_checkup_catalog_matches_2026_10_30_contract_everywhere(self):
        expected_names_and_prices = {
            "fatigue_basic": ("«Энергия и бодрость» — базовый", 3500),
            "fatigue_extended": ("«Энергия и бодрость» — расширенный", 6000),
            "weight_basic": ("«Контроль веса» — базовый", 3300),
            "weight_extended": ("«Контроль веса» — расширенный", 6000),
            "hair_loss": ("«Здоровые волосы и кожа»", 2300),
            "lipids": ("«Здоровье сердца и сосудов»", 900),
            "liver_basic": ("«Здоровье печени и поджелудочной железы» — базовый", 1300),
            "liver_extended": ("«Здоровье печени и поджелудочной железы» — расширенный", 1900),
            "iron": ("«Профилактика анемии»", 950),
            "kidneys": ("«Здоровье почек»", 800),
            "protein": ("«Баланс белка»", 500),
            "joints": ("«Здоровье суставов»", 1150),
            "inflammation": ("«Диагностика воспаления»", 500),
            "thyroid": ("«Здоровье щитовидной железы»", 2900),
            "female_hormones": ("«Женское гормональное здоровье»", 3200),
            "male_health": ("«Мужское здоровье и сила»", 1900),
            "vitamin_d": ("«Витамин D и иммунитет»", 2000),
            "ca125": ("«Женский онкоскрининг: яичники и шейка матки»", 990),
            "ca153": ("«Онкоскрининг молочной железы»", 990),
            "ca199": ("«Онкоскрининг ЖКТ и поджелудочной железы»", 890),
        }
        catalog = {item["id"]: item for item in TEST_CATALOG}
        self.assertEqual(
            {key: (item["name"], item["price"]) for key, item in catalog.items()},
            expected_names_and_prices,
        )
        self.assertNotIn("ferritin", catalog)
        self.assertNotIn("cortisol", catalog)
        self.assertNotIn("кортизол", catalog["fatigue_extended"]["includes"].lower())
        self.assertNotIn("кортизол", catalog["weight_extended"]["includes"].lower())
        self.assertIn("Прогестерон", catalog["female_hormones"]["includes"])
        self.assertEqual(catalog["lipids"]["includes"], "Триглицериды, ЛПВП, ЛПНП")
        self.assertIn("аутоиммунный тиреоидит", catalog["thyroid"]["description"])

        persisted = {item["id"]: item for item in db.list_examinations()}
        self.assertNotIn("ferritin", persisted)
        self.assertNotIn("cortisol", persisted)
        self.assertEqual(persisted["fatigue_basic"]["name"], expected_names_and_prices["fatigue_basic"][0])
        self.assertEqual(persisted["fatigue_basic"]["default_name"], "Хроническая усталость – базовый")
        self.assertEqual(persisted["protein"]["default_name"], "Белковый обмен")
        self.assertEqual(
            {key: item["price"] for key, item in persisted.items()},
            {key: price for key, (_name, price) in expected_names_and_prices.items()},
        )
        self.assertTrue(all(item["default_name"] for item in persisted.values()))
        self.assertEqual(analytics._current_examination_labels()["lipids"], expected_names_and_prices["lipids"][0])

        project_root = Path(__file__).resolve().parents[1]
        database_source = (project_root / "backend" / "database.py").read_text(encoding="utf-8")
        app = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        dashboard = (project_root / "static" / "dashboard.js").read_text(encoding="utf-8")
        self.assertIn("examination_catalog_2026_08_31", database_source)
        self.assertIn("examination_catalog_2026_09_17", database_source)
        self.assertIn("examination_catalog_prices_2026_10_30", database_source)
        self.assertIn("DELETE FROM examination_catalog WHERE id = 'ferritin'", database_source)
        self.assertIn("DELETE FROM examination_catalog WHERE id = 'cortisol'", database_source)
        self.assertIn("catalog_labels.get(exam_id)", (project_root / "backend" / "analytics.py").read_text(encoding="utf-8"))
        self.assertNotIn("ferritin:", app)
        self.assertNotIn("cortisol:", app)
        self.assertNotIn("cortisol:", dashboard)
        self.assertNotIn("ferritin:", dashboard)

    def test_2026_10_30_price_migration_preserves_admin_catalog_copy(self):
        migration_key = "examination_catalog_prices_2026_10_30"
        with db.connection() as conn:
            original = dict(conn.execute(
                "SELECT * FROM examination_catalog WHERE id='lipids'",
            ).fetchone())
            conn.execute(
                """UPDATE examination_catalog
                   SET name='Настроенное название',description='Настроенное описание',
                       includes='Настроенный состав',price=1234
                   WHERE id='lipids'""",
            )
            conn.execute(
                "DELETE FROM app_migrations WHERE migration_key=?",
                (migration_key,),
            )
            conn.commit()
        try:
            db.init_db()
            with db.connection() as conn:
                migrated = dict(conn.execute(
                    "SELECT * FROM examination_catalog WHERE id='lipids'",
                ).fetchone())
            self.assertEqual(migrated["name"], "Настроенное название")
            self.assertEqual(migrated["description"], "Настроенное описание")
            self.assertEqual(migrated["includes"], "Настроенный состав")
            self.assertEqual(migrated["price"], 900)
        finally:
            with db.connection() as conn:
                conn.execute(
                    """UPDATE examination_catalog
                       SET name=?,description=?,includes=?,price=?,updated_at=?
                       WHERE id='lipids'""",
                    (
                        original["name"], original["description"], original["includes"],
                        original["price"], original["updated_at"],
                    ),
                )
                conn.commit()

    def test_extended_examinations_replace_matching_basic_complexes(self):
        self.assertEqual(EXAMINATION_UPGRADE_PAIRS, {
            "fatigue_basic": "fatigue_extended",
            "weight_basic": "weight_extended",
            "liver_basic": "liver_extended",
        })
        self.assertEqual(
            normalize_examination_selection([
                "fatigue_basic", "lipids", "fatigue_extended", "iron",
            ]),
            ["lipids", "fatigue_extended", "iron"],
        )
        self.assertEqual(
            normalize_examination_selection(["weight_basic", "liver_basic"]),
            ["weight_basic", "liver_basic"],
        )

        payload = public_onboarding(
            {"selected_tests": ["liver_basic", "liver_extended"]}, {}, TEST_CATALOG,
        )
        self.assertEqual(payload["selected_tests"], ["liver_extended"])

        project_root = Path(__file__).resolve().parents[1]
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        styles = (project_root / "static" / "styles.css").read_text(encoding="utf-8")
        self.assertIn("function selectExamination(id)", script)
        self.assertIn("state.selectedTests.delete(basicId)", script)
        self.assertIn("disabled-by-upgrade", script)
        self.assertIn("Уже входит в", script)
        self.assertIn("function renderExamSelection(scrollPosition = null)", script)
        self.assertIn("examList:card.closest('.exam-list')?.scrollTop || 0", script)
        self.assertIn("onboarding:$('#onboarding').scrollTop || 0", script)
        self.assertIn("examList.scrollTop = scrollPosition.examList || 0", script)
        self.assertIn("onboarding.scrollTop = scrollPosition.onboarding || 0", script)
        self.assertIn(".exam-card.disabled-by-upgrade", styles)

    def test_gender_examination_is_fallback_when_questionnaire_has_no_other_recommendations(self):
        self.assertEqual(
            recommend_test_ids({
                "sex": "female", "fatigue": "no", "joint_pain": "no",
                "blood_pressure": "normal", "height_cm": 168, "weight_kg": 62,
            }),
            ["female_hormones"],
        )
        self.assertEqual(
            recommend_test_ids({
                "sex": "male", "fatigue": "no", "joint_pain": "no",
                "blood_pressure": "normal", "height_cm": 180, "weight_kg": 78,
            }),
            ["male_health"],
        )
        self.assertNotIn(
            "male_health",
            recommend_test_ids({
                "sex": "male", "fatigue": "yes", "height_cm": 180, "weight_kg": 78,
            }),
        )

    def test_opposite_gender_examinations_are_marked_and_sorted_last(self):
        self.assertEqual(
            gender_incompatible_test_ids({"sex": "male"}),
            ["female_hormones", "ca125", "ca153"],
        )
        self.assertEqual(
            gender_incompatible_test_ids({"sex": "female"}),
            ["male_health"],
        )
        self.assertEqual(gender_incompatible_test_ids({}), [])

        payload = public_onboarding(
            {"selected_tests": []}, {"sex": "male"}, TEST_CATALOG,
        )
        self.assertEqual(
            payload["gender_incompatible_test_ids"],
            ["female_hormones", "ca125", "ca153"],
        )

        project_root = Path(__file__).resolve().parents[1]
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        styles = (project_root / "static" / "styles.css").read_text(encoding="utf-8")
        self.assertIn("genderIncompatible.has(left.id)", script)
        self.assertIn("gender_incompatible_test_ids || []", script)
        self.assertIn("Можно посоветовать близким", script)
        self.assertIn(".gender-alternative-badge", styles)

    def test_featured_examinations_follow_personalization_mockup(self):
        self.assertEqual(
            featured_test_ids({
                "sex": "female", "fatigue": "yes", "joint_pain": "no",
                "blood_pressure": "normal", "height_cm": 168, "weight_kg": 62,
            }),
            ["fatigue_basic", "iron", "lipids"],
        )
        self.assertEqual(
            featured_test_ids({
                "sex": "female", "fatigue": "no", "joint_pain": "no",
                "blood_pressure": "normal", "height_cm": 168, "weight_kg": 62,
                "notes": "",
            }),
            ["female_hormones", "lipids", "vitamin_d"],
        )
        self.assertEqual(
            featured_test_ids({
                "sex": "male", "fatigue": "no", "joint_pain": "no",
                "blood_pressure": "normal", "height_cm": 180, "weight_kg": 78,
                "notes": "болят колени и есть скованность",
            }),
            ["joints", "inflammation", "lipids"],
        )
        dynamic_cases = (
            ({"fatigue": "yes"}, "fatigue_basic", "упадок сил или усталость"),
            ({"joint_pain": "yes"}, "joints", "дискомфорт в суставах"),
            ({"height_cm": 170, "weight_kg": 90}, "weight_basic", "данные о весе"),
            ({"blood_pressure": "high"}, "lipids", "давлении или работе сердца"),
            ({"notes": "сильно выпадают волосы"}, "hair_loss", "жалобы на волосы или кожу"),
            ({"notes": "беспокоит живот"}, "liver_basic", "жалобы со стороны пищеварения"),
        )
        for profile, expected_first, expected_copy in dynamic_cases:
            featured = featured_test_ids(profile)
            copy = examination_recommendation_copy(profile)
            self.assertEqual(featured[0], expected_first)
            self.assertIn(expected_copy, copy["description"])
            self.assertIn("ниже", copy["description"].lower())
            self.assertNotIn("выше", copy["description"].lower())

        # Cortisol was removed as a standalone checkup, so a stress/sleep
        # complaint no longer has a dedicated keyword route — it now falls
        # back to the generic free-text-complaint recommendation.
        stress_profile = {"notes": "не могу уснуть из-за стресса"}
        self.assertEqual(
            featured_test_ids(stress_profile), ["inflammation", "lipids", "vitamin_d"],
        )
        self.assertNotIn("cortisol", featured_test_ids(stress_profile))
        stress_copy = examination_recommendation_copy(stress_profile)
        self.assertIn("ниже", stress_copy["description"].lower())
        payload = public_onboarding(
            {"selected_tests": []},
            {"sex": "male", "fatigue": "no", "joint_pain": "no", "notes": "нет жалоб"},
            TEST_CATALOG,
        )
        self.assertEqual(payload["featured_test_ids"], ["male_health", "lipids", "vitamin_d"])
        self.assertEqual(
            payload["examination_recommendation_copy"],
            examination_recommendation_copy({"sex": "male", "notes": "нет жалоб"}),
        )

        project_root = Path(__file__).resolve().parents[1]
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        styles = (project_root / "static" / "styles.css").read_text(encoding="utf-8")
        dashboard = (project_root / "static" / "dashboard.js").read_text(encoding="utf-8")
        self.assertIn("featuredOrder", script)
        self.assertIn("state.onboarding.featured_test_ids || []", script)
        self.assertIn("Во время медосмотра у вас в любом случае возьмут кровь", script)
        self.assertIn("После результатов — рекомендации медицинского ИИ", script)
        self.assertIn("Что вы получите →", script)
        self.assertIn("function renderExamResultsPreview()", script)
        self.assertIn("Пример результатов анализов", script)
        self.assertIn("EXAM_RESULTS_PREVIEW_INTERPRETATION", script)
        self.assertNotIn("fetch('/static/lab-preview.json", script)
        self.assertTrue((project_root / "static" / "example-lab-result.pdf").is_file())
        self.assertIn("Получить расшифровку специалиста", script)
        self.assertIn('data-onboarding-action="close-results-preview"', script)
        self.assertIn("exam-selection-benefits", script)
        self.assertIn(".exam-blood-note", styles)
        self.assertIn(".exam-ai-note", styles)
        self.assertIn(".exam-results-preview", styles)
        self.assertIn("Во время медосмотра", dashboard)
        self.assertIn("Дополнительные обследования для вас", dashboard)
        self.assertIn("metric2-mock-checkbox", dashboard)
        self.assertIn("metric2-mock-inline-action", dashboard)

    def test_recommended_examination_gets_discount_and_competitor_price_is_public(self):
        catalog = [{
            "id": "fatigue_basic", "name": "Усталость", "description": "Описание",
            "includes": "Анализы", "price": 2900,
            "competitor_price": 5200, "price_without_discount": 3500,
        }]
        recommended = public_onboarding(
            {"selected_tests": []}, {"fatigue": "yes"}, catalog,
        )
        ordinary = public_onboarding(
            {"selected_tests": []}, {"fatigue": "no"}, catalog,
        )

        self.assertEqual(recommended["tests"][0]["competitor_price"], 5200)
        self.assertEqual(recommended["tests"][0]["effective_price"], 2900)
        self.assertTrue(recommended["tests"][0]["discount_applied"])
        self.assertEqual(ordinary["tests"][0]["competitor_price"], 5200)
        self.assertEqual(ordinary["tests"][0]["effective_price"], 2900)
        self.assertTrue(ordinary["tests"][0]["discount_applied"])
        self.assertEqual(recommended["tests"][0]["online_price"], 2610)
        self.assertEqual(ordinary["tests"][0]["online_price"], 2610)
        self.assertEqual(effective_examination_price(catalog[0]), 2900)

        project_root = Path(__file__).resolve().parents[1]
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        styles = (project_root / "static" / "styles.css").read_text(encoding="utf-8")
        self.assertIn("function sortExaminationsForUser", script)
        self.assertIn("Number(recommended.has(right.id))", script)
        self.assertIn("examinationEffectivePrice(left) - examinationEffectivePrice(right)", script)
        self.assertIn("competitor_label || 'У конкурентов'", script)
        self.assertIn("retail_price_label || 'Розничная цена'", script)
        self.assertIn("discount_price_label || 'С учётом вашей скидки'", script)
        self.assertIn("${competitorLabel} —", script)
        self.assertIn("${retailLabel} —", script)
        self.assertIn("${discountLabel} —", script)
        self.assertIn("const retailValue = showDiscount", script)
        self.assertIn("? `<s>${full.toLocaleString('ru')} ₽</s>`", script)
        self.assertIn(": `<span>${full.toLocaleString('ru')} ₽</span>`", script)
        self.assertIn("Актуально для вас", script)
        self.assertNotIn("Подходит по анкете", script)
        self.assertIn("<s>${full.toLocaleString('ru')} ₽</s>", script)
        self.assertIn('class="exam-card-top"', script)
        self.assertIn(".exam-pricing", styles)
        self.assertIn(".exam-card-top { display:grid", styles)
        control_selection = script.split("function renderExamSelection", 1)[1].split(
            "function renderExamSkipConfirmation", 1,
        )[0]
        self.assertIn("${marketerPriceMarkup(test)}", control_selection)
        self.assertIn("totals.online.toLocaleString('ru-RU')", control_selection)
        self.assertIn("При оплате онлайн · скидка 10 %", control_selection)
        self.assertIn(".exam-total-prices", styles)
        self.assertIn(".exam-card-top > .marketer-price b { position:static", styles)
        self.assertIn("grid-template-columns:repeat(2,minmax(0,1fr))", styles)
        self.assertIn(".exam-pricing { display:grid; justify-items:start", styles)
        self.assertIn("border:1px solid #d7e5de", styles)
        self.assertIn(".exam-card-top + small { margin-top:16px; }", styles)

    def test_payment_always_uses_actual_price(self):
        chel_id = "chel_discount_payment_test"
        ordinary_chel_id = "chel_full_price_payment_test"
        db.ensure_user(chel_id)
        db.ensure_user(ordinary_chel_id)
        original = next(item for item in db.list_examinations() if item["id"] == "fatigue_basic")
        try:
            db.admin_update_examination(
                original["id"], original["name"], original["description"],
                original["includes"], original["price"], 5200, original["price"] + 900,
            )
            db.set_current_chel_id(chel_id)
            db.save_profile({"fatigue": "yes"})
            db.save_onboarding(
                status="payment", selected_tests=["fatigue_basic"], payment_status="pending",
            )
            order = db.create_payment_order()
            self.assertEqual(
                db.payment_order_private(order["id"])["amount_kopecks"],
                online_examination_price(original) * 100,
            )
            db.set_current_chel_id(ordinary_chel_id)
            db.save_profile({"fatigue": "no"})
            db.save_onboarding(
                status="payment", selected_tests=["fatigue_basic"], payment_status="pending",
            )
            ordinary_order = db.create_payment_order()
            self.assertEqual(
                db.payment_order_private(ordinary_order["id"])["amount_kopecks"],
                online_examination_price(original) * 100,
            )
        finally:
            db.set_current_chel_id("chel_test_default")
            db.admin_update_examination(
                original["id"], original["name"], original["description"],
                original["includes"], original["price"],
                original.get("competitor_price", 0), original.get("price_without_discount", 0),
            )

    def test_yookassa_order_freezes_server_prices_and_completes_only_after_verified_success(self):
        chel_id = "chel_yookassa_payment_test"
        db.ensure_user(chel_id)
        try:
            db.set_current_chel_id(chel_id)
            db.save_onboarding(
                status="payment", selected_tests=["fatigue_basic", "lipids"],
                payment_status="pending",
            )
            order = db.create_payment_order()
            private = db.payment_order_private(order["id"])
            frozen_items = {item["id"]: item for item in private["items"]}
            self.assertEqual(frozen_items["fatigue_basic"]["name"], "«Энергия и бодрость» — базовый")
            self.assertEqual(frozen_items["fatigue_basic"]["default_name"], "Хроническая усталость – базовый")
            expected = sum(
                online_examination_price(item) for item in db.list_examinations()
                if item["id"] in {"fatigue_basic", "lipids"}
            )
            self.assertEqual(private["amount_kopecks"], expected * 100)
            self.assertEqual(private["status"], "creating")

            provider = {
                "id": "2f3e4567-89ab-4cde-8012-3456789abcde",
                "status": "pending", "paid": False, "test": True,
                "amount": {"value": f"{expected:.2f}", "currency": "RUB"},
                "metadata": {"order_id": order["id"]},
                "confirmation": {"confirmation_url": "https://yoomoney.ru/pay/test"},
            }
            attached = db.attach_yookassa_payment(order["id"], provider)
            self.assertEqual(attached["status"], "pending")
            self.assertNotIn("chel_id", attached)
            self.assertNotIn("provider_payment_id", attached)
            self.assertEqual(db.get_onboarding()["status"], "payment")

            succeeded = {**provider, "status": "succeeded", "paid": True}
            paid = db.apply_yookassa_status(order["id"], succeeded)
            self.assertTrue(paid["paid"])
            self.assertEqual(db.get_onboarding()["status"], "complete")
            self.assertEqual(db.get_onboarding()["payment_status"], "paid_online")
            repeated = db.apply_yookassa_status(order["id"], succeeded)
            self.assertTrue(repeated["paid"])
            stale_pending = db.apply_yookassa_status(order["id"], provider)
            self.assertEqual(stale_pending["status"], "succeeded")
            self.assertTrue(stale_pending["paid"])
            stale_canceled = db.apply_yookassa_status(order["id"], {
                **provider,
                "status": "canceled",
                "paid": False,
                "cancellation_details": {"reason": "expired_on_confirmation"},
            })
            self.assertEqual(stale_canceled["status"], "succeeded")
            self.assertTrue(stale_canceled["paid"])
        finally:
            db.set_current_chel_id(chel_id)
            db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_paid_consultation_is_fulfilled_once_and_routed_to_doctor(self):
        chel_id = "chel_paid_consultation_test"
        suffix = secrets.token_hex(3)
        db.ensure_user(chel_id)
        doctor = db.admin_create_staff(
            "Врач консультаций", f"consult.{suffix}", "123456",
            role="doctor", telegram_id=f"91{int.from_bytes(secrets.token_bytes(4), 'big')}",
            notify_new_requests=True, notify_new_messages=True,
        )
        try:
            db.set_current_chel_id(chel_id)
            conversation = db.create_conversation("Консультация врача")
            onboarding_before = db.get_onboarding()["status"]
            topic = "Обсудить усталость, результаты анализов и изменения веса"
            with self.assertRaisesRegex(ValueError, "предварительную тему"):
                db.create_consultation_payment_order(conversation["id"])
            order = db.create_consultation_payment_order(conversation["id"], topic)
            private = db.payment_order_private(order["id"])
            self.assertEqual(private["order_type"], "consultation")
            self.assertEqual(private["amount_kopecks"], 90000)
            self.assertEqual(private["items"][0]["consultation_topic"], topic)
            provider = {
                "id": "7f3e4567-89ab-4cde-8012-3456789abcde",
                "status": "pending", "paid": False, "test": True,
                "amount": {"value": "900.00", "currency": "RUB"},
                "metadata": {"order_id": order["id"]},
                "confirmation": {"confirmation_url": "https://yoomoney.ru/pay/consultation"},
            }
            db.attach_yookassa_payment(order["id"], provider)
            paid = db.apply_yookassa_status(
                order["id"], {**provider, "status": "succeeded", "paid": True},
            )
            self.assertEqual(db.get_onboarding()["status"], onboarding_before)
            with (
                patch.object(db, "enqueue_manager_notifications") as notify,
                patch("backend.main.analytics.record_server_event") as analytics_event,
            ):
                first = _fulfill_consultation_payment(paid)
                second = _fulfill_consultation_payment(paid)
            self.assertTrue(first["created"])
            self.assertFalse(second["created"])
            self.assertEqual(notify.call_count, 2)
            self.assertEqual(
                [call.kwargs["recipient_role"] for call in notify.call_args_list],
                ["doctor", "manager"],
            )
            self.assertTrue(all(
                call.kwargs["request_kind"] == "doctor_consultation"
                for call in notify.call_args_list
            ))
            self.assertTrue(all(
                call.kwargs["message_text"] == topic
                for call in notify.call_args_list
            ))
            analytics_event.assert_called_once()
            saved = db.get_conversation(conversation["id"])
            self.assertFalse(bool(saved["ai_enabled"]))
            self.assertEqual(saved["human_status"], "pending")
            self.assertEqual(saved["human_recipient_role"], "doctor")
            self.assertEqual(saved["human_channel"], "paid_consultation")
            messages = db.list_messages(conversation["id"])
            self.assertEqual(sum(
                item.get("metadata", {}).get("action") == "paid_consultation_confirmed"
                for item in messages
            ), 1)
            paid_message = next(
                item for item in messages
                if item.get("metadata", {}).get("action") == "paid_consultation_purchased"
            )
            self.assertEqual(paid_message["metadata"]["consultation_topic"], topic)
            self.assertIn(topic, paid_message["content"])
            self.assertEqual(len(db.list_paid_consultations()), 1)
        finally:
            db.set_current_chel_id(chel_id)
            db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")
            db.admin_delete_staff(doctor["id"])

    def test_yookassa_redirect_payload_uses_server_order_and_idempotence(self):
        order = {
            "id": "ord_1234567890abcdef",
            "idempotence_key": "1b80fa2e-9e58-4c2b-8726-59f42b36e645",
            "amount_kopecks": 123400,
            "items": [{"id": "test", "name": "Комплекс", "price": 1234}],
        }
        payment_settings = SimpleNamespace(
            yookassa_receipts_enabled=False,
            yookassa_vat_code=1,
            yookassa_payment_mode="full_prepayment",
        )
        with (
            patch.object(yookassa, "settings", payment_settings),
            patch.object(yookassa, "_request", return_value={"id": "payment-id"}) as request,
        ):
            yookassa.create_payment(order, "https://example.test/payment-return")
        method, path, payload = request.call_args.args
        self.assertEqual((method, path), ("POST", "payments"))
        self.assertEqual(payload["amount"], {"value": "1234.00", "currency": "RUB"})
        self.assertTrue(payload["capture"])
        self.assertEqual(payload["confirmation"]["type"], "redirect")
        self.assertEqual(payload["metadata"]["order_id"], order["id"])
        self.assertEqual(
            request.call_args.kwargs["idempotence_key"], order["idempotence_key"],
        )

        with patch.object(yookassa, "_request", return_value={"status": "canceled"}) as cancel:
            yookassa.cancel_payment("2f3e4567-89ab-4cde-8012-3456789abcde", "order-cancel")
        self.assertEqual(cancel.call_args.args[:2], ("POST", "payments/2f3e4567-89ab-4cde-8012-3456789abcde/cancel"))
        self.assertEqual(cancel.call_args.args[2], {})
        self.assertEqual(cancel.call_args.kwargs["idempotence_key"], "order-cancel")

    def test_bitrix_payment_payload_contains_order_profile_and_provider_data(self):
        order = {
            "id": "ord_123", "amount_kopecks": 1500000, "currency": "RUB",
            "rop_link": 1,
            "items": [{"id": "checkup", "name": "Чекап", "price": 15000}],
        }
        payment = {
            "id": "2f3e4567-89ab-4cde-8012-3456789abcde",
            "status": "succeeded", "paid": True, "test": False,
            "captured_at": "2026-09-01T12:00:00Z",
        }
        with (
            patch.object(bitrix_payments, "_organization_name", return_value="ООО Пример"),
            patch.object(db, "examination_default_names", return_value={
                "checkup": "Дефолтное название чекапа",
            }),
            patch.object(db, "find_upcoming_enterprise_examination", return_value={
                "organization_name": "ООО Пример", "brigade": "Бригада 7",
                "examination_date": "2026-09-15",
            }),
        ):
            payload = bitrix_payments.build_payload(
                order, payment,
                {"preferred_name": "Иван Иванов", "company_inn": "7701234567"},
            )
        self.assertEqual(payload["order_id"], "ord_123")
        self.assertEqual(payload["provider_payment_id"], payment["id"])
        self.assertEqual(payload["client_name"], "Иван Иванов")
        self.assertEqual(payload["organization_name"], "ООО Пример")
        self.assertEqual(payload["brigade"], "Бригада 7")
        self.assertEqual(payload["examination_date"], "2026-09-15")
        self.assertTrue(payload["rop_link"])
        self.assertEqual(payload["items"], [
            {"name": "Дефолтное название чекапа", "amount_kopecks": 1500000},
        ])

    def test_bitrix_payload_identifies_discounted_consultation_payment(self):
        order = {
            "id": "ord_consultation", "order_type": "consultation",
            "amount_kopecks": 90000, "currency": "RUB",
            "items": [{
                "id": "doctor_consultation",
                "name": "Консультация Татьяны Витальевны",
                "price": 900,
            }],
        }
        payment = {
            "id": "2f3e4567-89ab-4cde-8012-3456789abcdf",
            "status": "succeeded", "paid": True, "test": False,
            "captured_at": "2026-11-22T12:00:00Z",
        }
        with (
            patch.object(db, "examination_default_names", return_value={}),
            patch.object(db, "find_upcoming_enterprise_examination", return_value=None),
            patch.object(bitrix_payments, "_organization_name", return_value=""),
        ):
            payload = bitrix_payments.build_payload(order, payment, {})
        self.assertEqual(payload["order_type"], "consultation")
        self.assertEqual(payload["amount_kopecks"], 90000)
        self.assertEqual(payload["items"], [{
            "name": "Консультация Татьяны Витальевны",
            "amount_kopecks": 90000,
        }])

    def test_examination_schedule_parses_api_row_and_filters_date_window(self):
        self.assertEqual(
            examination_schedule._sheet_month({"title": "Сентябрь 2026"}),
            (2026, 9),
        )
        row = {
            "id": "row-17",
            "brigade_id": 7,
            "date": "15.09.2026",
            "organization_name": "ООО Пример",
            "inn": "7701234567",
            "updated_at": "2026-09-01T10:00:00Z",
        }
        parsed = examination_schedule._parse_row(
            row, "sheet-9", {"7": "Бригада 7"},
            date(2026, 9, 2), date(2026, 11, 2),
        )
        self.assertEqual(parsed["source_row_id"], "row-17")
        self.assertEqual(parsed["examination_date"], "2026-09-15")
        self.assertEqual(parsed["brigade"], "Бригада 7")
        self.assertIsNone(examination_schedule._parse_row(
            dict(row, date="01.09.2026"), "sheet-9", {"7": "Бригада 7"},
            date(2026, 9, 2), date(2026, 11, 2),
        ))

    def test_monthly_schedule_report_keeps_only_approved_rows(self):
        def response(path):
            if path == "v1/sheets":
                return {"data": [{"id": "10", "title": "Сентябрь 2026"}]}
            if path == "v1/sheets/10/rows":
                return {"data": [
                    {"cells": ["ИНН", "Организация", "Дата", "Согласовано", "Чей клиент", "Количество человек"]},
                    {"cells": ["7701234567", "ООО Да", "15.09.2026", "Да", "Мария", "12"]},
                    {"cells": ["7701234568", "ООО Нет", "16.09.2026", "Нет", "Ольга", "20"]},
                ]}
            raise AssertionError(path)

        with (
            patch.object(examination_schedule, "configured", return_value=True),
            patch.object(examination_schedule, "_request", side_effect=response),
        ):
            result = examination_schedule.monthly_sheet_report("10")
        self.assertEqual(result["sheet"]["month"], "2026-09")
        self.assertEqual(len(result["rows"]), 1)
        self.assertEqual(result["rows"][0]["manager"], "Мария")
        self.assertEqual(result["rows"][0]["planned_people"], 12)
        self.assertEqual(result["diagnostics"]["rows_unapproved"], 1)

    def test_schedule_report_defaults_to_current_then_previous_month(self):
        sheets = [
            {"id": "14", "title": "Январь 2027", "month": "2027-01"},
            {"id": "10", "title": "Сентябрь 2026", "month": "2026-09"},
            {"id": "9", "title": "Август 2026", "month": "2026-08"},
        ]
        self.assertEqual(
            examination_schedule.default_month_sheet(sheets, date(2026, 9, 27))["id"],
            "10",
        )
        self.assertEqual(
            examination_schedule.default_month_sheet(sheets, date(2026, 12, 1))["id"],
            "10",
        )

    def test_monthly_schedule_report_supports_real_chelovekgrafik_shape(self):
        self.assertEqual(examination_schedule._positive_integer(0), 0)
        def response(path):
            if path == "v1/sheets":
                return {"message": "Успех", "data": [{"id": 10, "title": "Сентябрь 2026"}]}
            if path == "v1/sheets/10/rows":
                return {"message": "Успех", "data": {"sheet": {
                    "id": 10, "title": "Сентябрь 2026",
                }, "rows": [
                    {
                        "id": 17239, "brigade": {"id": 1, "name": "1 Бригада"},
                        "client": {"id": 10, "name": " Сарасон"}, "date": "2026-09-01",
                        "peopleQuantity": 49, "approved": "approved",
                        "organization": 'ООО "БЕЛОМЕЧЕТСКОЕ"', "inn": "2610016372",
                    },
                    {
                        "id": 18035, "brigade": None,
                        "client": {"id": 4, "name": " Зельцер"}, "date": None,
                        "peopleQuantity": 5, "approved": "approved",
                        "organization": "МАУ ШКОЛЬНОЕ ПИТАНИЕ", "inn": "800025100",
                    },
                    {
                        "id": 1, "client": {"name": "Другой"}, "date": "2026-09-02",
                        "peopleQuantity": 100, "approved": "rejected",
                        "organization": "ООО Отклонено", "inn": "7701234567",
                    },
                ]}}
            raise AssertionError(path)

        with (
            patch.object(examination_schedule, "configured", return_value=True),
            patch.object(examination_schedule, "_request", side_effect=response),
        ):
            result = examination_schedule.monthly_sheet_report("10")
        self.assertEqual(len(result["rows"]), 2)
        self.assertEqual(result["rows"][0]["manager"], "Сарасон")
        self.assertEqual(result["rows"][0]["planned_people"], 49)
        self.assertEqual(result["rows"][0]["brigade"], "1 Бригада")
        self.assertEqual(result["rows"][1]["inn"], "0800025100")
        self.assertEqual(result["rows"][1]["manager"], "Зельцер")
        self.assertEqual(result["diagnostics"]["rows_unapproved"], 1)

    def test_schedule_revenue_report_joins_arrivals_applications_and_payments(self):
        chel_id = "chel_schedule_revenue_test"
        inn = "7707654321"
        paid_at = "2026-09-14T09:00:00+00:00"
        selected_id = TEST_CATALOG[0]["id"]
        with db.connection() as conn:
            conn.execute("DELETE FROM users WHERE chel_id=?", (chel_id,))
            conn.execute(
                "INSERT INTO users (chel_id,created_at,last_seen_at) VALUES (?,?,?)",
                (chel_id, paid_at, paid_at),
            )
            conn.execute(
                "INSERT INTO user_profile (chel_id,company_inn,updated_at) VALUES (?,?,?)",
                (chel_id, inn, paid_at),
            )
            conn.execute(
                """INSERT INTO onboarding_state
                   (chel_id,status,selected_tests,payment_status,updated_at)
                   VALUES (?,?,?,?,?)""",
                (chel_id, "complete", json.dumps([selected_id]), "paid_online", paid_at),
            )
            conn.execute(
                """INSERT INTO payment_orders
                   (id,chel_id,idempotence_key,selection_fingerprint,status,amount_kopecks,
                    items,paid,test,created_at,updated_at,paid_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
                ("schedule-revenue-order", chel_id, "schedule-revenue-key", "fp", "succeeded",
                 90000, "[]", 1, 0, paid_at, paid_at, paid_at),
            )
            conn.commit()
        try:
            report = db.admin_schedule_revenue_report([
                {
                    "inn": inn, "organization_name": "ООО График", "manager": "Мария",
                    "planned_people": 10, "examination_date": "2026-09-14", "brigade": "Бригада 1",
                },
                {
                    "inn": "7707654322", "organization_name": "ООО Без активации",
                    "manager": "Мария", "planned_people": 0,
                    "examination_date": "2026-09-15", "brigade": "Бригада 2",
                },
            ], "2026-09")
            summary = report["summary"]
            self.assertEqual(summary["planned_people"], 10)
            self.assertEqual(summary["approved_inns"], 2)
            self.assertEqual(summary["arrived_people"], 1)
            self.assertEqual(summary["inactive_approved_inns"], 1)
            self.assertEqual(summary["applications"], 1)
            self.assertEqual(summary["online_payers"], 1)
            self.assertEqual(summary["online_revenue_kopecks"], 90000)
            self.assertEqual(summary["estimated_cash_revenue_kopecks"], 0)
            self.assertEqual(summary["expected_lost_applications"], 9.0)
            self.assertEqual(summary["lost_revenue_kopecks"], 810000)
            self.assertEqual(report["managers"][0]["manager"], "Мария")
        finally:
            with db.connection() as conn:
                conn.execute("DELETE FROM users WHERE chel_id=?", (chel_id,))
                conn.commit()

    def test_sales_dynamics_counts_every_tube_as_confirmed_offline_sale(self):
        baseline = db.admin_sales_dynamics("day")["summary"]
        now = datetime.now(timezone.utc).isoformat()
        online_user = "chel_sales_dynamics_online"
        offline_user = "chel_sales_dynamics_offline"
        unconfirmed_offline_user = "chel_sales_dynamics_offline_without_tube"
        results_only_user = "chel_sales_dynamics_results_only"
        try:
            for chel_id in (
                online_user, offline_user, unconfirmed_offline_user, results_only_user,
            ):
                db.ensure_user(chel_id)
            db.mark_user_rop_link(online_user)
            with db.connection() as connection:
                connection.executemany(
                    """INSERT INTO onboarding_state
                       (chel_id,status,selected_tests,payment_status,updated_at)
                       VALUES (?, 'complete', '[\"lipids\"]', ?, ?)""",
                    [
                        (online_user, "paid_online", now),
                        (offline_user, "pay_at_exam", now),
                        (unconfirmed_offline_user, "pay_at_exam", now),
                    ],
                )
                connection.execute(
                    """INSERT INTO user_profile
                       (chel_id,tube_number,tube_linked_at,updated_at)
                       VALUES (?,?,?,?)""",
                    (offline_user, "TUBE-SALES-1", now, now),
                )
                connection.execute(
                    """INSERT INTO user_profile
                       (chel_id,tube_number,tube_linked_at,updated_at)
                       VALUES (?,?,?,?)""",
                    (results_only_user, "TUBE-RESULTS-ONLY", now, now),
                )
                connection.execute(
                    """INSERT INTO payment_orders
                       (id,chel_id,idempotence_key,selection_fingerprint,status,
                        amount_kopecks,items,paid,test,rop_link,created_at,updated_at,paid_at)
                       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    ("sales-dynamics-order", online_user, "sales-dynamics-key", "fp",
                     "succeeded", 135000, "[]", 1, 0, 1, now, now, now),
                )
                connection.commit()

            report = db.admin_sales_dynamics("day")
            self.assertEqual(
                report["summary"]["checkup_selections"]
                - baseline["checkup_selections"], 3
            )
            self.assertEqual(
                report["summary"]["online_sales"] - baseline["online_sales"], 1
            )
            self.assertEqual(
                report["summary"]["online_revenue_kopecks"]
                - baseline["online_revenue_kopecks"], 135000
            )
            self.assertEqual(
                report["summary"]["rop_online_sales"]
                - baseline["rop_online_sales"], 1
            )
            self.assertEqual(
                report["summary"]["rop_online_revenue_kopecks"]
                - baseline["rop_online_revenue_kopecks"], 135000
            )
            self.assertEqual(
                report["summary"]["rop_users_total"]
                - baseline["rop_users_total"], 1
            )
            self.assertEqual(
                report["summary"]["offline_sales"] - baseline["offline_sales"], 2
            )
            with self.assertRaises(ValueError):
                db.admin_sales_dynamics("quarter")
        finally:
            with db.connection() as connection:
                connection.execute(
                    "DELETE FROM payment_orders WHERE id='sales-dynamics-order'"
                )
                connection.execute(
                    "DELETE FROM onboarding_state WHERE chel_id IN (?, ?, ?)",
                    (online_user, offline_user, unconfirmed_offline_user),
                )
                connection.execute(
                    "DELETE FROM users WHERE chel_id IN (?, ?, ?, ?)",
                    (online_user, offline_user, unconfirmed_offline_user, results_only_user),
                )
                connection.commit()

    def test_sales_dynamics_admin_ui_and_endpoint_are_present(self):
        project_root = Path(__file__).resolve().parents[1]
        dashboard = (project_root / "dashboard.html").read_text(encoding="utf-8")
        script = (project_root / "static" / "dashboard.js").read_text(encoding="utf-8")
        styles = (project_root / "static" / "dashboard.css").read_text(encoding="utf-8")
        main = (project_root / "backend" / "main.py").read_text(encoding="utf-8")
        self.assertLess(
            dashboard.index('class="panel sales-dynamics-panel"'),
            dashboard.index('class="panel schedule-revenue-heading"'),
        )
        self.assertIn('id="salesDynamicsGranularity"', dashboard)
        self.assertIn('id="salesDynamicsChart"', dashboard)
        self.assertIn('id="salesDynamicsOnlineCount"', dashboard)
        self.assertIn('id="salesDynamicsOnlineRevenue"', dashboard)
        self.assertIn('id="salesDynamicsRopCount"', dashboard)
        self.assertIn('id="salesDynamicsRopRevenue"', dashboard)
        self.assertIn('id="salesDynamicsRopUsers"', dashboard)
        self.assertIn("function renderSalesDynamics", script)
        self.assertIn("summary.rop_online_sales", script)
        self.assertIn("summary.rop_online_revenue_kopecks", script)
        self.assertIn("summary.rop_users_total", script)
        self.assertIn("/api/admin/sales-dynamics", script)
        self.assertIn(".sales-dynamics-bars", styles)
        self.assertIn('path == "/api/admin/sales-dynamics"', main)

    def test_upcoming_examination_uses_nearest_date_and_combines_brigades(self):
        db.replace_enterprise_examination_schedule([
            {
                "source_sheet_id": "schedule-test", "source_row_id": "1",
                "inn": "7709876543", "organization_name": "ООО График",
                "examination_date": "2026-09-18", "brigade": "Бригада 2",
                "status": "active", "source_updated_at": "",
            },
            {
                "source_sheet_id": "schedule-test", "source_row_id": "2",
                "inn": "7709876543", "organization_name": "ООО График",
                "examination_date": "2026-09-18", "brigade": "Бригада 1",
                "status": "active", "source_updated_at": "",
            },
            {
                "source_sheet_id": "schedule-test", "source_row_id": "3",
                "inn": "7709876543", "organization_name": "ООО График",
                "examination_date": "2026-10-01", "brigade": "Бригада 9",
                "status": "active", "source_updated_at": "",
            },
        ], ["schedule-test"])
        result = db.find_upcoming_enterprise_examination(
            "7709876543", reference_date=date(2026, 9, 2),
        )
        self.assertEqual(result["examination_date"], "2026-09-18")
        self.assertEqual(result["brigade"], "Бригада 1, Бригада 2")

    def test_schedule_sync_reads_api_and_upserts_only_requested_window(self):
        schedule_settings = SimpleNamespace(
            examination_schedule_enabled=True,
            examination_schedule_access_token="access",
            examination_schedule_horizon_months=2,
            examination_schedule_max_sheets=10,
        )

        def response(path):
            if path == "v1/sheets":
                return {"data": [{"id": "sync-sheet"}]}
            if path == "v1/dictionaries/brigades":
                return {"data": [{"id": 4, "name": "Бригада 4"}]}
            if path == "v1/sheets/sync-sheet/rows":
                return {"data": [
                    {
                        "id": "inside", "brigade_id": 4, "date": "20.09.2026",
                        "organization": "ООО Синхронизация", "inn": "7701112233",
                    },
                    {
                        "id": "outside", "brigade_id": 4, "date": "20.12.2026",
                        "organization": "ООО Позднее", "inn": "7701112244",
                    },
                ]}
            raise AssertionError(path)

        with (
            patch.object(examination_schedule, "settings", schedule_settings),
            patch.object(examination_schedule, "_request", side_effect=response),
            patch.object(examination_schedule, "_tokens", return_value=("access", "refresh")),
            patch.object(examination_schedule, "_save_tokens") as save_tokens,
        ):
            result = examination_schedule.sync_now(date(2026, 9, 2))
        self.assertEqual(result["rows"], 1)
        save_tokens.assert_called_once_with("access", "refresh")
        stored = db.find_upcoming_enterprise_examination(
            "7701112233", reference_date=date(2026, 9, 2),
        )
        self.assertEqual(stored["brigade"], "Бригада 4")
        self.assertIsNone(db.find_upcoming_enterprise_examination(
            "7701112244", reference_date=date(2026, 9, 2),
        ))

    def test_yookassa_rejects_tampered_amount(self):
        chel_id = "chel_yookassa_tamper_test"
        db.ensure_user(chel_id)
        try:
            db.set_current_chel_id(chel_id)
            db.save_onboarding(
                status="payment", selected_tests=["lipids"], payment_status="pending",
            )
            order = db.create_payment_order()
            provider = {
                "id": "3f3e4567-89ab-4cde-8012-3456789abcde",
                "status": "pending", "paid": False, "test": True,
                "confirmation": {"confirmation_url": "https://yoomoney.ru/pay/test"},
            }
            db.attach_yookassa_payment(order["id"], provider)
            with self.assertRaisesRegex(ValueError, "Сумма"):
                db.apply_yookassa_status(order["id"], {
                    **provider, "status": "succeeded", "paid": True,
                    "amount": {"value": "1.00", "currency": "RUB"},
                    "metadata": {"order_id": order["id"]},
                })
            self.assertEqual(db.get_onboarding()["status"], "payment")
        finally:
            db.set_current_chel_id(chel_id)
            db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_yookassa_rejects_unsafe_redirect_and_fractional_kopecks(self):
        chel_id = "chel_yookassa_validation_test"
        db.ensure_user(chel_id)
        try:
            db.set_current_chel_id(chel_id)
            db.save_onboarding(
                status="payment", selected_tests=["lipids"], payment_status="pending",
            )
            order = db.create_payment_order()
            provider = {
                "id": "4f3e4567-89ab-4cde-8012-3456789abcde",
                "status": "pending", "paid": False, "test": True,
                "confirmation": {"confirmation_url": "http://example.test/pay"},
            }
            with self.assertRaisesRegex(ValueError, "безопасную ссылку"):
                db.attach_yookassa_payment(order["id"], provider)

            provider["confirmation"]["confirmation_url"] = "https://yoomoney.ru/pay/test"
            db.attach_yookassa_payment(order["id"], provider)
            with self.assertRaisesRegex(ValueError, "Сумма"):
                db.apply_yookassa_status(order["id"], {
                    **provider, "status": "succeeded", "paid": True,
                    "amount": {"value": "1500.001", "currency": "RUB"},
                    "metadata": {"order_id": order["id"]},
                })
        finally:
            db.set_current_chel_id(chel_id)
            db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_abandoned_payment_is_listed_and_does_not_block_new_attempt(self):
        chel_id = "chel_yookassa_abandoned_test"
        db.ensure_user(chel_id)
        try:
            db.set_current_chel_id(chel_id)
            db.save_onboarding(
                status="payment", selected_tests=["lipids"], payment_status="pending",
            )
            first = db.create_payment_order()
            provider = {
                "id": "5f3e4567-89ab-4cde-8012-3456789abcde",
                "status": "pending", "paid": False, "test": True,
                "confirmation": {"confirmation_url": "https://yoomoney.ru/pay/test"},
            }
            db.attach_yookassa_payment(first["id"], provider)
            abandoned = db.mark_payment_abandoned(first["id"])
            self.assertEqual(abandoned["status"], "abandoned")
            self.assertEqual(db.list_payment_orders()[0]["id"], first["id"])
            self.assertEqual(db.list_payment_orders()[0]["status"], "abandoned")

            hidden = db.hide_payment_order(first["id"])
            self.assertEqual(hidden["status"], "abandoned")
            self.assertEqual(db.list_payment_orders(), [])

            # Reopening the same order reuses the provider idempotency key and
            # cannot accidentally create a second charge while the first
            # provider payment may still be pending.
            second = db.create_payment_order()
            self.assertEqual(second["id"], first["id"])

            resumed = db.attach_yookassa_payment(second["id"], provider)
            self.assertEqual(resumed["status"], "pending")
            self.assertEqual(resumed["id"], first["id"])
            self.assertIn(first["id"], [item["id"] for item in db.list_payment_orders()])
            db.mark_payment_abandoned(first["id"])
            db.hide_payment_order(first["id"])

            # A late provider confirmation remains authoritative even after the
            # browser-side attempt was marked as unfinished.
            succeeded = {
                **provider, "status": "succeeded", "paid": True,
                "amount": {"value": first["amount"], "currency": "RUB"},
                "metadata": {"order_id": first["id"]},
            }
            paid = db.apply_yookassa_status(first["id"], succeeded)
            self.assertEqual(paid["status"], "succeeded")
            self.assertTrue(paid["paid"])
            self.assertIn(first["id"], [item["id"] for item in db.list_payment_orders()])
            with self.assertRaisesRegex(ValueError, "только неуспешную"):
                db.hide_payment_order(first["id"])

            failed = db.create_payment_order()
            self.assertNotEqual(failed["id"], first["id"])
            db.mark_payment_creation_failed(failed["id"], "provider unavailable")
            db.hide_payment_order(failed["id"])
            self.assertNotIn(failed["id"], [item["id"] for item in db.list_payment_orders()])
        finally:
            db.set_current_chel_id(chel_id)
            db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_new_users_start_with_extra_large_font_and_keep_the_choice(self):
        chel_id = "chel_new_font_default"
        db.ensure_user(chel_id)
        try:
            db.set_current_chel_id(chel_id)
            db.reset_current_user()
            db.ensure_user(chel_id)
            initial = db.get_onboarding()
            self.assertEqual(initial["status"], "appearance")
            self.assertEqual(initial["font_size"], "extra")

            selected = db.save_onboarding(status="questionnaire", font_size="large")
            self.assertEqual(selected["font_size"], "large")
            self.assertEqual(db.get_onboarding()["font_size"], "large")
        finally:
            db.set_current_chel_id(chel_id)
            db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

        project_root = Path(__file__).resolve().parents[1]
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        self.assertIn("state.onboarding.font_size || 'extra'", script)
        self.assertIn("const fontSizeLabels = { standard:'Обычный', large:'Крупный', extra:'Очень крупный' }", script)

    def test_body_symptom_is_persisted_in_history_and_ai_context(self):
        symptom = db.add_body_symptom({
            "region": "Грудь", "view": "front", "symptom_type": "Боль",
            "intensity": 7, "started_at": "2026-07-23T10:30",
            "duration": "hours", "pattern": "movement",
            "notes": "Усиливается при быстрой ходьбе",
        })
        self.assertEqual(symptom["status"], "active")
        self.assertEqual(symptom["intensity"], 7)

        fake = FakeLLM()
        result = ConversationOrchestrator(fake).process(None, "При ходьбе болит в груди")
        routed_symptoms = fake.route_calls[-1]["conversation"]["_body_symptoms"]
        self.assertTrue(any(item["id"] == symptom["id"] for item in routed_symptoms))

        db.add_message(
            result.conversation_id, "user", "Добавляю результат обследования",
            metadata={"attachments": [{"name": "ЭКГ.pdf", "type": "application/pdf"}]},
        )
        history = db.list_health_history()
        self.assertTrue(any(item["id"] == f"symptom-{symptom['id']}" for item in history))
        self.assertTrue(any(item["type"] == "document" and item["title"] == "ЭКГ.pdf" for item in history))
        self.assertTrue(any(item["type"] == "consultation" and item["details"]["conversation_id"] == result.conversation_id for item in history))

        resolved = db.set_body_symptom_status(symptom["id"], "resolved")
        self.assertEqual(resolved["status"], "resolved")

    def test_custom_body_symptom_requires_description(self):
        payload = {
            "region": "Живот", "view": "front", "symptom_type": "Другое",
            "custom_symptom": "  чувство   распирания  ", "intensity": 4,
            "duration": "days", "pattern": "episodes",
        }
        validated = ConsiliumHandler._validate_body_symptom(payload)
        self.assertEqual(validated["symptom_type"], "чувство распирания")
        with self.assertRaisesRegex(ValueError, "Опишите симптом"):
            ConsiliumHandler._validate_body_symptom({**payload, "custom_symptom": ""})

    def test_body_symptom_deletion_is_limited_to_its_owner(self):
        owner_id = "chel_body_symptom_owner"
        other_id = "chel_body_symptom_other"
        db.ensure_user(owner_id)
        db.ensure_user(other_id)
        try:
            db.set_current_chel_id(owner_id)
            symptom = db.add_body_symptom({
                "region": "Голова", "view": "front", "symptom_type": "Боль",
                "intensity": 3, "duration": "hours", "pattern": "constant",
            })
            db.set_current_chel_id(other_id)
            self.assertFalse(db.delete_body_symptom(symptom["id"]))
            db.set_current_chel_id(owner_id)
            self.assertTrue(db.delete_body_symptom(symptom["id"]))
            self.assertFalse(any(
                item["id"] == symptom["id"] for item in db.list_body_symptoms()
            ))
        finally:
            db.set_current_chel_id("chel_test_default")

    def test_body_map_has_numbered_progress_and_context_aware_close(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        script = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        styles = (project_root / "static" / "styles.css").read_text(encoding="utf-8")
        dashboard_script = (project_root / "static" / "dashboard.js").read_text(encoding="utf-8")

        for step_id, number in (("bodyRegionStep", 1), ("bodySymptomStep", 2), ("bodyDetailsStep", 3)):
            self.assertIn(f'id="{step_id}"', index)
            self.assertIn(f'<span>{number}</span>', index)
        self.assertIn('id="bodyMapDetailsFields"', index)
        self.assertIn('id="bodyMapBottomClose"', index)
        self.assertIn('id="bodyMapActiveList"', index)
        self.assertIn('id="bodyMapActiveCount"', index)
        self.assertIn('data-body-map-delete=', script)
        self.assertIn('function renderActiveBodySymptoms()', script)
        self.assertIn("deleteBodySymptom(Number(button.dataset.bodyMapDelete), button)", script)
        self.assertIn('function updateBodyMapProgress()', script)
        self.assertIn("step.classList.toggle('complete', complete)", script)
        self.assertIn("details.classList.toggle('is-locked', !symptomReady)", script)
        self.assertIn("$('#bodyMapBottomClose').addEventListener('click', closeBodyMap)", script)
        self.assertIn("if (returnScreen !== 'question_notes') return", script)
        self.assertIn('.body-map-step-heading.active', styles)
        self.assertIn('.body-map-step-heading.complete', styles)
        self.assertIn('.body-map-details-step.is-locked', styles)
        self.assertIn('1. Выберите область тела', dashboard_script)
        self.assertIn("action('Закрыть')", dashboard_script)

    def test_result_entry_marks_user_without_questionnaire(self):
        chel_id = "chel_result_entry_test"
        db.ensure_user(chel_id, pending=True)
        try:
            db.set_current_chel_id(chel_id)
            self.assertFalse(db.current_user_has_result_entry())
            self.assertTrue(db.current_user_should_offer_result_consultation())
            marked = db.mark_current_user_result_entry()
            self.assertEqual(marked["registration_method"], "result")
            self.assertTrue(marked["registered_at"])
            self.assertTrue(db.current_user_has_result_entry())
            self.assertTrue(db.current_user_should_offer_result_consultation())
            self.assertTrue(db.current_user_should_offer_result_consultation())
            self.assertTrue(db.set_current_user_result_consultation_offer_opt_out(True))
            self.assertFalse(db.current_user_should_offer_result_consultation())
            self.assertTrue(db.set_current_user_result_consultation_offer_opt_out(False))
            self.assertTrue(db.current_user_should_offer_result_consultation())
            table = db.admin_table("users", "result_entry_test", limit=10)
            self.assertEqual(table["rows"][0]["entry_flow"], "result")
            self.assertGreaterEqual(db.admin_dashboard()["summary"]["result_entry_users"], 1)
        finally:
            db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_result_consultation_offer_is_suppressed_for_active_payment(self):
        chel_id = "chel_result_consultation_payment_test"
        db.ensure_user(chel_id, pending=True)
        try:
            db.set_current_chel_id(chel_id)
            db.mark_current_user_result_entry()
            conversation = db.create_conversation("Консультация по результатам")
            order = db.create_consultation_payment_order(
                conversation["id"], "Обсудить результаты анализов",
            )
            with db.connection() as conn:
                conn.execute(
                    "UPDATE payment_orders SET status='waiting_for_capture' WHERE id=?",
                    (order["id"],),
                )
                conn.commit()
            self.assertFalse(db.current_user_should_offer_result_consultation())
            with db.connection() as conn:
                conn.execute(
                    "UPDATE payment_orders SET status='canceled' WHERE id=?",
                    (order["id"],),
                )
                conn.commit()
            self.assertTrue(db.current_user_should_offer_result_consultation())
            self.assertTrue(db.current_user_should_offer_result_consultation())
        finally:
            db.set_current_chel_id(chel_id)
            db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_result_flow_has_real_screens_and_metric_definitions(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        app = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        dashboard = (project_root / "static" / "dashboard.js").read_text(encoding="utf-8")
        dashboard_styles = (project_root / "static" / "dashboard.css").read_text(encoding="utf-8")
        main = (project_root / "backend" / "main.py").read_text(encoding="utf-8")
        for screen_id in (
            "result_existing", "result_welcome", "result_tube", "result_messenger", "result_search",
            "result_found", "result_not_found", "result_notification",
        ):
            self.assertIn(screen_id, app)
            self.assertIn(screen_id, dashboard)
        definitions = {item["id"]: item for item in analytics._metric2_screen_definitions()}
        self.assertTrue(definitions["result_welcome"]["root"])
        self.assertTrue(definitions["result_existing"]["root"])
        self.assertEqual(definitions["result_welcome"]["flow"], "result")
        self.assertEqual(definitions["result_messenger"]["parent_id"], "result_welcome")
        self.assertEqual(definitions["result_tube"]["parent_id"], "result_messenger")
        self.assertEqual(definitions["result_search"]["parent_id"], "result_tube")
        welcome_actions = {item["id"]: item for item in definitions["result_welcome"]["actions"]}
        self.assertEqual(welcome_actions["continue"]["target"], "result_messenger")
        self.assertEqual(welcome_actions["continue_identified"]["target"], "result_tube")
        messenger_actions = {item["id"]: item for item in definitions["result_messenger"]["actions"]}
        self.assertEqual(messenger_actions["continue"]["target"], "result_tube")
        self.assertEqual(messenger_actions["authenticated"]["target"], "result_tube")
        self.assertEqual(definitions["result_found"]["parent_id"], "result_search")
        self.assertIn('"/result"', main)
        self.assertIn("/api/result-entry/start", app + main)
        self.assertIn("/api/lab-results/notification", app + main)
        self.assertIn('id="requestLabResultNotificationButton"', index)
        self.assertIn("requestLabResultNotification", app)
        self.assertIn('id="labConsultationOffer"', index)
        self.assertIn('id="labConsultationOfferOptOut"', index)
        self.assertIn("if (result.consultation_offer) showLabConsultationOffer()", app)
        self.assertIn("/api/lab-results/consultation-offer", app + main)
        self.assertIn("updateLabConsultationOfferPreference", app)
        self.assertIn("openHumanModal({source:'lab_results'})", app)
        self.assertIn("Хочу обсудить полученные результаты анализов", app)
        self.assertIn("current_user_should_offer_result_consultation", main)
        for event_name in (
            "lab_consultation_offer_viewed",
            "lab_consultation_offer_clicked",
            "lab_consultation_offer_dismissed",
            "lab_consultation_offer_opted_out",
        ):
            self.assertIn(event_name, analytics.ALLOWED_EVENTS)
        self.assertIn("linkedMessengerProviders().size", app)
        self.assertIn("continue_identified", app)
        self.assertIn("continue-to-tube", app)
        self.assertNotIn("['Уникальных переходов'", dashboard)
        self.assertIn("['result_existing','result_welcome']", dashboard)
        self.assertIn("['result_found','result_not_found']", dashboard)
        self.assertIn("['payment_success','payment_result','payment_unavailable']", dashboard)
        self.assertIn("['completion','completion_skipped']", dashboard)
        self.assertIn("@media (min-width:1200px)", dashboard_styles)
        self.assertIn("metric2-logical-level-3", dashboard_styles)

    def test_result_subscription_uses_existing_bot_delivery_stream(self):
        login = db.create_messenger_login("telegram", "result-notify-user")
        try:
            db.set_current_chel_id(login["chel_id"])
            db.save_profile({"tube_number": "TUBE-NOTIFY-1"})
            subscription = db.create_lab_result_subscription("TUBE-NOTIFY-1")
            due = db.claim_due_lab_result_subscriptions(10)
            claimed_subscription = next(item for item in due if item["id"] == subscription["id"])
            self.assertEqual(claimed_subscription["med_id"], "TUBE-NOTIFY-1")

            queued = db.complete_lab_result_subscription_check(
                subscription["id"], [{"url": "https://example.test/result.pdf"}],
                "https://consilium.example.test",
            )
            self.assertEqual(queued, 1)
            notifications = db.claim_user_result_notifications("telegram", 10)
            notification = next(item for item in notifications if item["payload"].get("med_id") == "TUBE-NOTIFY-1")
            self.assertLess(notification["id"], 0)
            self.assertIn("Результаты анализов готовы", notification["payload"]["title"])
            self.assertEqual(
                notification["payload"]["action_url"],
                "https://consilium.example.test/result",
            )
            self.assertEqual(notification["payload"]["action_label"], "Открыть результаты")
            self.assertTrue(db.acknowledge_user_result_notification(
                abs(notification["id"]), notification["lease_token"], True,
            ))
            with db.connection() as conn:
                status = conn.execute(
                    "SELECT status FROM lab_result_subscriptions WHERE id = ?",
                    (subscription["id"],),
                ).fetchone()[0]
            self.assertEqual(status, "notified")
        finally:
            db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_health_passport_offer_persistence_pdf_and_ai_context(self):
        chel_id = "chel_health_passport_test"
        db.ensure_user(chel_id)
        try:
            db.set_current_chel_id(chel_id)
            db.save_profile({
                "preferred_name": "Анна", "age": 42, "sex": "female",
                "height_cm": 168, "weight_kg": 72, "fatigue": "yes",
                "conditions": [], "medications": [], "allergies": [],
            })
            db.save_onboarding(
                status="complete", selected_tests=[], payment_status="skipped",
                intro_seen=True, questionnaire_skipped=True,
            )
            self.assertFalse(db.get_health_passport()["should_offer"])
            db.save_onboarding(
                status="complete", selected_tests=[], payment_status="skipped",
                intro_seen=True, questionnaire_skipped=False,
            )
            initial = db.get_health_passport()
            self.assertEqual(initial["status"], "not_created")
            self.assertTrue(initial["should_offer"])

            declined = db.decline_health_passport()
            self.assertEqual(declined["status"], "declined")
            self.assertFalse(declined["should_offer"])

            db.begin_health_passport_generation()
            content = _normalize_health_passport({
                "overview": "По анкете есть несколько направлений для спокойной профилактической проверки.",
                "metrics": [{"label": "ИМТ", "value": "25,5 кг/м²", "note": "Расчётный ориентир"}],
                "attention_points": [{
                    "title": "Утомляемость", "reason": "Отмечена длительная усталость.",
                    "action": "Обсудить возможные причины со специалистом.",
                }],
                "protective_factors": ["Анкета заполнена заранее"],
                "next_steps": ["Обсудить утомляемость на профилактическом приёме"],
                "questions": [
                    "Какие причины усталости стоит исключить в первую очередь?",
                    "Нужны ли дополнительные анализы с учётом моих ответов?",
                    "Какую нагрузку можно считать подходящей для меня?",
                    "Этот четвёртый вопрос не должен попасть в паспорт.",
                ],
                "recommended_checkups": [
                    {"id": "fatigue_basic", "reason": "Поможет проверить частые причины утомляемости."},
                    {"id": "iron", "reason": "Уточняет возможный дефицит железа."},
                    {"id": "kidneys", "reason": "Третья рекомендация не должна попасть в паспорт."},
                ],
                "disclaimer": "Паспорт основан на анкете и не заменяет консультацию врача.",
            })
            ready = db.save_health_passport(content)
            self.assertEqual(ready["status"], "ready")
            self.assertEqual(len(ready["content"]["questions"]), 3)
            self.assertEqual(
                [item["id"] for item in ready["content"]["recommended_checkups"]],
                ["fatigue_basic", "iron"],
            )
            self.assertFalse(ready["should_offer"])
            self.assertEqual(db.health_passport_ai_context()["status"], "ready")
            self.assertIn("Мои данные", db.health_passport_ai_context()["available_in"])

            pdf = build_health_passport_pdf(
                {**ready["content"], "generated_at": ready["generated_at"]},
                db.get_profile(),
            )
            self.assertTrue(pdf.startswith(b"%PDF-"))
            self.assertGreater(len(pdf), 10_000)
            from pypdf import PdfReader
            extracted = "\n".join(page.extract_text() or "" for page in PdfReader(io.BytesIO(pdf)).pages)
            self.assertIn("Паспорт здоровья", extracted)
            self.assertIn("Утомляемость", extracted)

            split_steps = _normalize_health_passport({
                **content,
                "next_steps": [
                    "1. Вести дневник давления. 2. Обсудить показатели с врачом."
                ],
            }, db.list_examinations(), db.get_profile())
            self.assertEqual(
                split_steps["next_steps"],
                ["Вести дневник давления.", "Обсудить показатели с врачом."],
            )
        finally:
            db.reset_current_user()
            db.ensure_user("chel_test_default")
            db.set_current_chel_id("chel_test_default")

    def test_health_passport_uses_low_cost_bounded_request(self):
        service = LLMService()
        generated = {
            "overview": "Краткое резюме.",
            "metrics": [], "attention_points": [], "protective_factors": [],
            "next_steps": [],
            "questions": ["Вопрос 1?", "Вопрос 2?", "Вопрос 3?"],
            "recommended_checkups": [],
            "disclaimer": "Не является диагнозом.",
        }
        response = {
            "output": [{
                "type": "message",
                "content": [{
                    "type": "output_text",
                    "text": json.dumps(generated, ensure_ascii=False),
                }],
            }],
        }
        examinations = [{
            "id": "heart", "name": "Здоровье сердца",
            "description": "Очень подробное описание " * 30,
            "includes": "Не должно передаваться " * 30,
        }]
        symptoms = [{"region": f"region-{index}"} for index in range(15)]
        with (
            patch(
                "backend.llm.settings",
                SimpleNamespace(health_passport_model="gpt-5.6-luna", llm_provider="openai"),
            ),
            patch.object(service, "_request", return_value=response) as request,
        ):
            result = service.generate_health_passport(
                {"age": 40, "notes": "", "conditions": []},
                {"selected_tests": []}, symptoms, examinations,
            )

        self.assertEqual(result["overview"], "Краткое резюме.")
        payload = request.call_args.args[0]
        self.assertEqual(payload["model"], "gpt-5.6-luna")
        self.assertEqual(payload["reasoning"], {"effort": "low"})
        self.assertEqual(payload["max_output_tokens"], 3000)
        runtime = json.loads(payload["input"])
        self.assertEqual(runtime["questionnaire"], {"age": 40})
        self.assertEqual(len(runtime["body_symptoms"]), 12)
        self.assertNotIn("includes", runtime["available_examinations"][0])
        self.assertLessEqual(
            len(runtime["available_examinations"][0]["description"]), 220,
        )

    def test_health_passport_ui_and_agent_guide_are_wired(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        app = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        main = (project_root / "backend" / "main.py").read_text(encoding="utf-8")
        prompt = (project_root / "backend" / "prompts.py").read_text(encoding="utf-8")
        self.assertIn('id="healthPassportModal"', index)
        self.assertIn('id="profileHealthPassport"', index)
        self.assertIn("HEALTH_PASSPORT_PROGRESS", app)
        self.assertIn("askHealthPassportQuestion", app)
        self.assertIn("await processMessage(question)", app)
        self.assertIn("data-health-passport-view", app)
        self.assertIn("data-health-passport-download", app)
        self.assertIn("data-health-passport-checkups", app)
        self.assertIn("openHealthPassportCheckups", app)
        self.assertIn("state.postOnboardingFlowBlocked = true", app)
        self.assertIn("!$('#healthPassportModal').classList.contains('hidden')", app)
        self.assertIn("state.postOnboardingFlowBlocked = false", app)
        self.assertIn("requestAnimationFrame(() => openHumanModal())", app)
        guide_close = app.split("function closeChatGuide()", 1)[1].split(
            "function psychologySessionDate", 1,
        )[0]
        self.assertIn("guideType === 'general'", guide_close)
        self.assertIn("postOnboardingConsultationPending", guide_close)
        exam_selection = app.split("function renderExamSelection(", 1)[1].split(
            "function renderExamSkipConfirmation", 1
        )[0]
        self.assertIn("const repeatedSelection = Boolean(state.returnToChatAfterExaminations)", exam_selection)
        self.assertIn('data-onboarding-action="close-current-exams">Закрыть', exam_selection)
        self.assertIn("signature !== '%PDF-'", app)
        open_passport = app.split("async function openHealthPassport()", 1)[1].split(
            "async function declineHealthPassport", 1
        )[0]
        self.assertIn("closeProfileModal()", open_passport)
        self.assertIn("/api/health-passport/pdf", app + main)
        self.assertIn("«Мои данные» → «Паспорт здоровья»", prompt)

    def test_telegram_feed_stores_only_metadata_and_replaces_edited_media(self):
        old_values = (
            settings.telegram_feed_channel_id,
            settings.telegram_feed_channel_username,
        )
        object.__setattr__(settings, "telegram_feed_channel_id", "-100777")
        object.__setattr__(settings, "telegram_feed_channel_username", "health_channel")
        try:
            first = db.upsert_telegram_feed_post({
                "channel": {"id": "-100777", "title": "Здоровье", "username": "health_channel"},
                "message_id": 991001,
                "published_at": "2026-11-03T08:00:00+00:00",
                "text": "Первый текст",
                "media": [{"kind": "photo", "file_id": "photo-one", "file_size": 123}],
            })
            updated = db.upsert_telegram_feed_post({
                "channel": {"id": "-100777", "title": "Здоровье", "username": "health_channel"},
                "message_id": 991001,
                "published_at": "2026-11-03T08:00:00+00:00",
                "edited_at": "2026-11-03T09:00:00+00:00",
                "text": "Исправленный текст",
                "media": [{"kind": "video", "file_id": "video-two", "mime_type": "video/mp4"}],
            })
            posts = db.list_telegram_feed_posts(10)
            post = next(item for item in posts if item["message_id"] == 991001)
            self.assertEqual(first["id"], updated["id"])
            self.assertEqual(post["text"], "Исправленный текст")
            self.assertEqual(len(post["media"]), 1)
            self.assertEqual(post["media"][0]["kind"], "video")
            self.assertTrue(post["media"][0]["url"].startswith("/api/feed/media/"))
            stored_media = db.telegram_feed_media(post["media"][0]["id"])
            self.assertEqual(stored_media["file_id"], "video-two")
            self.assertEqual(stored_media["channel_id"], "-100777")
            self.assertEqual(stored_media["message_id"], 991001)
        finally:
            object.__setattr__(settings, "telegram_feed_channel_id", old_values[0])
            object.__setattr__(settings, "telegram_feed_channel_username", old_values[1])

    def test_telegram_feed_ui_and_streaming_routes_are_wired(self):
        project_root = Path(__file__).resolve().parents[1]
        index = (project_root / "index.html").read_text(encoding="utf-8")
        app = (project_root / "static" / "app.js").read_text(encoding="utf-8")
        main = (project_root / "backend" / "main.py").read_text(encoding="utf-8")
        proxy = (project_root / "backend" / "telegram_feed.py").read_text(encoding="utf-8")
        mtproto = (project_root / "backend" / "telegram_mtproto.py").read_text(encoding="utf-8")
        self.assertIn('id="feedModal"', index)
        self.assertIn("/api/feed?limit=20", app)
        self.assertIn("/api/feed/media/", main)
        self.assertIn("while True:", main)
        self.assertIn("upstream.read(64 * 1024)", main)
        self.assertNotIn("write_bytes", proxy)
        self.assertNotIn("NamedTemporaryFile", proxy)
        self.assertIn("MemorySession()", mtproto)
        self.assertIn("iter_download", mtproto)
        self.assertNotIn("write_bytes", mtproto)
        self.assertNotIn("NamedTemporaryFile", mtproto)
        self.assertIn("function stopFeedVideos", app)
        self.assertIn("stopFeedVideos({except:video})", app)
        self.assertIn("stopFeedVideos({release:true})", app)
        self.assertIn("addEventListener('play'", app)

    def test_telegram_mtproto_http_ranges(self):
        self.assertEqual(telegram_mtproto._byte_range("", 1_000), (200, 0, 1_000))
        self.assertEqual(
            telegram_mtproto._byte_range("bytes=100-199", 1_000),
            (206, 100, 100),
        )
        self.assertEqual(
            telegram_mtproto._byte_range("bytes=900-", 1_000),
            (206, 900, 100),
        )
        self.assertEqual(
            telegram_mtproto._byte_range("bytes=-250", 1_000),
            (206, 750, 250),
        )
        with self.assertRaises(telegram_mtproto.TelegramRangeNotSatisfiable):
            telegram_mtproto._byte_range("bytes=1000-", 1_000)
        with self.assertRaises(telegram_mtproto.TelegramRangeNotSatisfiable):
            telegram_mtproto._byte_range("bytes=0-1,3-4", 1_000)

    def test_telegram_media_proxy_forwards_range_without_writing_a_file(self):
        class FakeResponse:
            def __init__(self, body: bytes, headers=None, status=200):
                self.body = io.BytesIO(body)
                self.headers = headers or {}
                self.status = status

            def read(self, size=-1):
                return self.body.read(size)

            def close(self):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *args):
                self.close()

        names = (
            "telegram_feed_enabled", "telegram_feed_bot_token",
            "telegram_feed_channel_id", "telegram_feed_bot_api_url",
        )
        old = {name: getattr(settings, name) for name in names}
        object.__setattr__(settings, "telegram_feed_enabled", True)
        object.__setattr__(settings, "telegram_feed_bot_token", "123:secret")
        object.__setattr__(settings, "telegram_feed_channel_id", "-100777")
        object.__setattr__(settings, "telegram_feed_bot_api_url", "https://api.telegram.org")
        responses = [
            FakeResponse(json.dumps({"ok": True, "result": {"file_path": "videos/a.mp4"}}).encode()),
            FakeResponse(b"video-bytes", {"Content-Type": "video/mp4"}, 206),
        ]
        try:
            with patch("backend.telegram_feed.urlopen", side_effect=responses) as opener:
                stream = telegram_feed.open_media("file-id", "bytes=10-20")
                self.assertEqual(stream.read(), b"video-bytes")
            request = opener.call_args_list[1].args[0]
            self.assertEqual(request.get_header("Range"), "bytes=10-20")
            self.assertTrue(request.full_url.endswith("/videos/a.mp4"))
        finally:
            for name, value in old.items():
                object.__setattr__(settings, name, value)


if __name__ == "__main__":
    unittest.main()
