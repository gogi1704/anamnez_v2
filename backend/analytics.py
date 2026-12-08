"""First-party product analytics without medical content."""

from __future__ import annotations

import json
import copy
import re
import sqlite3
import threading
import time
import uuid
from collections import Counter, defaultdict
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from typing import Any

from .config import settings


_write_lock = threading.Lock()
_report_cache_lock = threading.Lock()
_report_cache: dict[tuple, tuple[float, dict]] = {}
_report_builds: set[tuple] = set()
_report_failures: dict[tuple, tuple[float, str]] = {}
# Analytics reports are expensive on the production database.  Keeping a
# completed report for one minute makes tab switches instantaneous while the
# visible data can still be refreshed shortly after new events arrive.
REPORT_CACHE_SECONDS = 60
TEST_COMPANY_INN = "123123"
REPORT_TIMEZONE = timezone(timedelta(hours=3))


def _invalidate_report_cache() -> None:
    """Discard aggregates after destructive analytics maintenance."""
    with _report_cache_lock:
        _report_cache.clear()
        _report_failures.clear()


def refresh_reports() -> None:
    """Force the next manually requested analytics reports to use fresh data."""
    _invalidate_report_cache()


class ReportBuilding(RuntimeError):
    """The requested report is being calculated outside the HTTP request."""


class ReportBuildFailed(RuntimeError):
    """The latest background calculation failed."""


def _statistics_excluded_chel_ids() -> set[str]:
    """Load user identities excluded from every product-analytics report."""
    excluded = {"chel_legacy", "chel_test_default"}
    main_conn = None
    try:
        main_conn = sqlite3.connect(settings.database_path, timeout=5)
        excluded.update(
            str(row[0]) for row in main_conn.execute(
                "SELECT chel_id FROM user_profile WHERE TRIM(company_inn) = ?",
                (TEST_COMPANY_INN,),
            ).fetchall()
        )
        excluded.update(
            str(row[0]) for row in main_conn.execute(
                "SELECT DISTINCT chel_id FROM ikp_access_users"
            ).fetchall()
        )
    except sqlite3.Error:
        # The primary database can still be bootstrapping when analytics starts.
        pass
    finally:
        if main_conn is not None:
            main_conn.close()
    return excluded


def _is_test_user(chel_id: str) -> bool:
    return str(chel_id or "") in _statistics_excluded_chel_ids()


def _experiment_cohort_chel_ids(variant: str) -> set[str]:
    """Load chel_ids assigned to a given variant of the active A/B experiment."""
    main_conn = None
    try:
        main_conn = sqlite3.connect(settings.database_path, timeout=5)
        experiment_key = main_conn.execute(
            "SELECT experiment_key FROM experiment_settings WHERE id = 1"
        ).fetchone()
        if not experiment_key:
            return set()
        return {
            str(row[0]) for row in main_conn.execute(
                "SELECT chel_id FROM experiment_assignments WHERE experiment_key=? AND variant=?",
                (experiment_key[0], variant),
            ).fetchall()
        }
    except sqlite3.Error:
        return set()
    finally:
        if main_conn is not None:
            main_conn.close()


def _marketer_variant_cohort_chel_ids(variant: str) -> set[str]:
    """Load the persisted B/C subgroup inside the active marketer cohort."""
    if variant not in {"b", "c"}:
        return set()
    main_conn = None
    try:
        main_conn = sqlite3.connect(settings.database_path, timeout=5)
        experiment_key = main_conn.execute(
            "SELECT experiment_key FROM experiment_settings WHERE id = 1"
        ).fetchone()
        if not experiment_key:
            return set()
        return {
            str(row[0]) for row in main_conn.execute(
                "SELECT chel_id FROM marketer_variant_assignments "
                "WHERE experiment_key=? AND variant=?",
                (experiment_key[0], variant),
            ).fetchall()
        }
    except sqlite3.Error:
        return set()
    finally:
        if main_conn is not None:
            main_conn.close()


def _marketer_variant_business_metrics(chel_ids: set[str]) -> dict:
    """Aggregate selected check-ups and successful online revenue for a cohort."""
    if not chel_ids:
        return {"selected_users": 0, "selected_amount": 0, "paid_users": 0, "online_revenue": 0}
    main_conn = None
    try:
        main_conn = sqlite3.connect(settings.database_path, timeout=5)
        placeholders = ",".join("?" for _ in chel_ids)
        prices = {
            str(row[0]): int(row[1] or 0)
            for row in main_conn.execute("SELECT id,price FROM examination_catalog")
        }
        selected_users = 0
        selected_amount = 0
        for row in main_conn.execute(
            f"SELECT selected_tests FROM onboarding_state WHERE chel_id IN ({placeholders})",
            tuple(chel_ids),
        ):
            try:
                selected = json.loads(row[0] or "[]")
            except (json.JSONDecodeError, TypeError):
                selected = []
            if selected:
                selected_users += 1
                selected_amount += sum(prices.get(str(item), 0) for item in set(selected))
        paid_row = main_conn.execute(
            f"""SELECT COUNT(DISTINCT chel_id),COALESCE(SUM(amount_kopecks),0)
            FROM payment_orders WHERE chel_id IN ({placeholders})
              AND order_type='examinations' AND paid=1 AND test=0""",
            tuple(chel_ids),
        ).fetchone()
        return {
            "selected_users": selected_users,
            "selected_amount": selected_amount,
            "paid_users": int(paid_row[0] or 0),
            "online_revenue": int(paid_row[1] or 0) / 100,
        }
    except sqlite3.Error:
        return {"selected_users": 0, "selected_amount": 0, "paid_users": 0, "online_revenue": 0}
    finally:
        if main_conn is not None:
            main_conn.close()

ALLOWED_EVENTS = {
    "landing_viewed", "experiment_assigned", "welcome_viewed", "welcome_continued", "auth_gate_viewed",
    "entry_route_viewed", "entry_route_selected", "psychology_entry_completed",
    "psychology_entry_questionnaire_viewed", "psychology_entry_questionnaire_completed",
    "masterclass_psychology_chat_opened",
    "chat_guide_started", "chat_guide_completed", "chat_guide_repeated",
    "masterclass_profile_completed", "psychology_session_requested",
    "psychology_session_manager_help_requested", "psychology_session_payment_created",
    "lab_specialist_analysis_requested", "weight_control_dialog_opened",
    "registration_method_selected", "anonymous_warning_viewed", "anonymous_warning_cancelled",
    "registration_completed", "registration_failed", "messenger_auth_started", "funnel_action",
    "onboarding_screen_viewed", "onboarding_screen_action",
    "masterclass_burnout_test_completed", "masterclass_burnout_practices_downloaded",
    "psychology_conversation_reset",
    "messenger_link_modal_viewed",
    "messenger_auth_completed", "messenger_auth_failed", "appearance_viewed",
    "appearance_completed", "questionnaire_started", "question_viewed",
    "question_answered", "question_skipped", "question_back", "question_validation_error",
    "questionnaire_completed", "not_medical_exam_selected", "not_medical_exam_returned",
    "not_medical_exam_services_offered", "examinations_offer_viewed",
    "exam_results_preview_viewed", "exam_results_preview_closed", "exam_results_preview_specialist_clicked",
    "examinations_opened", "examination_selected", "examination_deselected",
    "examinations_skip_clicked", "examinations_objection_viewed", "examinations_skip_recovered",
    "examinations_skipped", "examinations_selection_completed", "examination_selection_confirmed", "payment_viewed",
    "payment_method_selected", "payment_online_unavailable", "payment_completed",
    "payment_created", "payment_redirected", "payment_succeeded", "payment_canceled",
    "payment_pending", "payment_abandoned", "purchases_viewed", "payment_unavailable_viewed",
    "payment_continued", "payment_retried", "purchase_attempt_removed",
    "payment_return_viewed", "payment_success_viewed", "payment_result_viewed",
    "consultations_viewed", "consultation_payment_created",
    "consultation_payment_succeeded", "consultation_payment_completed",
    "onboarding_completed", "completion_viewed", "completion_skipped_viewed", "capabilities_viewed",
    "capabilities_closed", "install_offer_viewed", "install_clicked", "install_dismissed",
    "app_installed", "app_opened", "chat_opened", "conversation_created", "message_sent",
    "first_message_sent", "ai_response_completed", "ai_response_error", "council_started",
    "council_completed", "council_error", "human_requested", "human_channel_selected",
    "manager_joined", "human_request_closed", "tube_linked", "lab_results_requested", "lab_results_found",
    "lab_results_processing", "lab_results_not_found", "lab_results_error",
    "lab_consultation_offer_viewed", "lab_consultation_offer_clicked",
    "lab_consultation_offer_dismissed", "lab_consultation_offer_opted_out",
    "lab_interpretation_started", "lab_interpretation_completed",
    "lab_interpretation_error", "lab_interpretation_profile_requested",
    "lab_interpretation_profile_completed", "lab_results_notification_requested", "result_entry_started",
    "checkup_reoffer_candidate", "checkup_reoffer_sent",
    "checkup_reoffer_messenger_queued", "checkup_reoffer_messenger_delivered",
    "checkup_reoffer_clicked",
    "pre_exam_reminder_sent", "pre_exam_reminder_messenger_queued",
    "pre_exam_reminder_messenger_delivered", "pre_exam_reminder_clicked",
    "health_passport_offer_viewed", "health_passport_generation_requested",
    "health_passport_generation_started", "health_passport_generated",
    "health_passport_declined", "health_passport_checkups_opened",
    "api_error", "javascript_error", "performance_measured",
}
REGISTRATION_METHODS = {"anonymous", "max", "telegram", "result"}

ALLOWED_PROPERTIES = {
    "question_key", "step_number", "optional", "provider", "method", "result",
    "error_code", "status_code", "exam_id", "recommended", "selected_count",
    "total_price", "install_method", "channel", "agent", "route_action", "duration_ms",
    "response_ms", "screen", "previous_screen", "source", "campaign", "medium",
    "app_mode", "page_version", "connection_type", "conversation_count",
    "document_count", "cached", "reason", "font_size", "stage", "action",
    "selection_id", "exam_name", "context", "linked_count",
    "experiment_key", "experiment_variant", "funnel_version", "marketer_variant",
    "reoffer_id", "duration_bucket", "active_seconds", "examination_date", "provider_count",
    "audience_group",
    "question_count", "recommended_count",
    "route", "first_entry", "guide_type",
}

RETENTION_BRANCHES = {"medical_exam", "masterclass", "results", "other"}
RETENTION_BRANCH_LABELS = {
    "medical_exam": "Медосмотр",
    "masterclass": "Мастер-класс",
    "results": "Результаты анализов",
    "other": "Другой вопрос",
}
RETENTION_MEANINGFUL_EVENTS = {
    "welcome_continued", "registration_completed", "question_answered",
    "onboarding_screen_action",
    "questionnaire_completed", "examination_selected",
    "examinations_selection_completed", "payment_method_selected",
    "payment_succeeded", "consultation_payment_succeeded",
    "psychology_session_payment_created", "conversation_created",
    "message_sent", "human_requested", "psychology_session_requested",
    "psychology_session_manager_help_requested", "weight_control_dialog_opened",
    "tube_linked", "lab_results_requested", "lab_results_found",
    "lab_interpretation_started", "lab_interpretation_completed",
    "lab_specialist_analysis_requested",
    "health_passport_generated", "result_entry_started",
    "masterclass_profile_completed", "masterclass_psychology_chat_opened",
    "masterclass_burnout_test_completed", "masterclass_burnout_practices_downloaded",
    "psychology_conversation_reset",
}

FUNNEL_BREAKDOWNS = {
    "registration_completed": [
        ("max", "MAX", "registration_completed", "method", "max"),
        ("telegram", "Telegram", "registration_completed", "method", "telegram"),
        ("anonymous", "Анонимно", "registration_completed", "method", "anonymous"),
        ("registration_back", "Кнопка «Назад»", "anonymous_warning_cancelled", "", ""),
        ("anonymous_button", "Кнопка «Войти анонимно»", "anonymous_warning_viewed", "", ""),
    ],
    "appearance_completed": [
        ("standard", "Маленький", "appearance_completed", "font_size", "standard"),
        ("large", "Большой", "appearance_completed", "font_size", "large"),
        ("extra", "Очень большой", "appearance_completed", "font_size", "extra"),
    ],
    "examinations_offer_viewed": [
        ("edit_questionnaire", "Изменить анкету", "funnel_action", "action", "edit_questionnaire"),
        ("catalog_info", "Описание чек-апов", "funnel_action", "action", "catalog_info"),
        ("view_options", "Посмотреть варианты", "funnel_action", "action", "view_options"),
        ("skip", "Пропустить", "funnel_action", "action", "skip"),
        ("refuse", "↳ Всё равно отказаться", "funnel_action", "action", "refuse"),
        ("choose", "↳ Выбрать обследования", "funnel_action", "action", "choose_after_objection"),
    ],
    "examinations_opened": [
        ("back", "Кнопка «Назад»", "funnel_action", "action", "options_back"),
        ("pay_online", "Оплатить онлайн", "funnel_action", "action", "pay_online"),
        ("pay_at_exam", "Оплатить на медосмотре", "funnel_action", "action", "pay_at_exam"),
        ("nothing", "Ничего не выбирать", "funnel_action", "action", "nothing_selected"),
    ],
}

FUNNEL_STEPS = [
    ("registration_completed", "Регистрация завершена"),
    ("appearance_completed", "Размер текста выбран"),
    ("questionnaire_started", "Вход в анкету"),
    ("questionnaire_completed", "Выход из анкеты"),
    ("examinations_offer_viewed", "Предложение обследований показано"),
    ("examinations_opened", "Варианты обследований открыты"),
    ("examinations_selection_completed", "Выбор обследований завершён"),
    ("onboarding_completed", "Стартовый путь завершён"),
    ("capabilities_viewed", "Возможности показаны"),
    ("chat_opened", "Чат открыт"),
    ("first_message_sent", "Первое сообщение отправлено"),
    ("human_requested", "Запрошен человек"),
]

QUESTION_LABELS = {
    "company_inn": "ИНН предприятия", "preferred_name": "Имя", "age": "Возраст",
    "sex": "Пол", "height_cm": "Рост", "weight_kg": "Вес", "smoking": "Курение",
    "alcohol": "Алкоголь", "activity": "Активность", "blood_pressure": "Давление",
    "dark_in_eyes": "Потемнение в глазах", "blood_sugar": "Сахар крови",
    "driving_time": "Время за рулём",
    "joint_pain": "Суставы", "fatigue": "Усталость",
    "conditions": "Хронические заболевания", "medications": "Лекарства",
    "allergies": "Аллергии", "notes": "Жалобы",
}

METRIC2_QUESTIONS = [
    ("company_inn", "Сообщите ИНН вашего предприятия", "input"),
    ("preferred_name", "Как к вам обращаться?", "input"),
    ("age", "Сколько вам полных лет?", "input"),
    ("sex", "Укажите пол для медицинского контекста", "choices"),
    ("height_cm", "Какой у вас рост?", "input"),
    ("weight_kg", "Какой у вас вес?", "input"),
    ("smoking", "Вы курите?", "choices"),
    ("alcohol", "Как часто вы употребляете алкоголь?", "choices"),
    ("activity", "Какой у вас уровень активности?", "choices"),
    ("blood_pressure", "Как вы оцениваете своё давление?", "choices"),
    ("dark_in_eyes", "Темнеет ли в глазах при резком подъёме?", "choices"),
    ("blood_sugar", "Знаете ли вы уровень сахара в крови?", "choices"),
    ("driving_time", "Сколько в среднем времени в день вы проводите за рулём?", "choices"),
    ("joint_pain", "Бывают боли или отёчность суставов?", "choices"),
    ("fatigue", "Беспокоит длительная усталость?", "choices"),
    ("conditions", "Есть хронические заболевания?", "textarea"),
    ("medications", "Какие лекарства принимаете постоянно?", "textarea"),
    ("allergies", "Есть аллергии?", "textarea"),
    ("notes", "Есть ли у вас жалобы?", "textarea"),
]

DRIVING_TIME_ANSWERS = (
    ("none", "Не управляю автомобилем"),
    ("up_to_1h", "До 1 часа"),
    ("1_to_2h", "От 1 до 2 часов"),
    ("over_2h", "Более 2 часов"),
)
METRIC2_OPTIONAL_QUESTIONS = {
    "preferred_name", "conditions", "medications", "allergies", "notes",
}


def _metric2_spec(event: str, **properties) -> dict:
    return {"event": event, "properties": properties}


def _masterclass_cohort_chel_ids() -> set[str]:
    main_conn = None
    try:
        main_conn = sqlite3.connect(settings.database_path, timeout=5)
        return {
            str(row[0]) for row in main_conn.execute(
                "SELECT DISTINCT chel_id FROM masterclass_access_users"
            ).fetchall()
        }
    except sqlite3.Error:
        return set()
    finally:
        if main_conn is not None:
            main_conn.close()


def _metric2_screen_definitions() -> list[dict]:
    online_payment_enabled = bool(
        settings.online_payments_enabled
        and settings.yookassa_shop_id.isdigit()
        and settings.yookassa_secret_key
    )
    screens = [
        {
            "id": "welcome", "title": "Приветствие", "stage": "Начало",
            "kind": "welcome", "description": "Первый экран нового пользователя.",
            "root": True,
            "legacy_reach": [_metric2_spec("welcome_viewed")],
            "actions": [{"id": "continue", "label": "Далее", "target": "registration", "legacy": [_metric2_spec("welcome_continued")]}],
        },
        {
            "id": "registration", "title": "Выбор способа входа", "stage": "Регистрация",
            "kind": "registration", "description": "Telegram, MAX или анонимный вход.",
            "legacy_reach": [_metric2_spec("auth_gate_viewed")],
            "actions": [
                {"id": "telegram", "label": "Продолжить с Telegram", "target": "appearance", "legacy": [_metric2_spec("registration_method_selected", provider="telegram")]},
                {"id": "max", "label": "Продолжить с MAX", "target": "appearance", "legacy": [_metric2_spec("registration_method_selected", provider="max")]},
                {"id": "anonymous", "label": "Войти анонимно", "target": "anonymous_warning", "legacy": [_metric2_spec("anonymous_warning_viewed")]},
            ],
        },
        {
            "id": "anonymous_warning", "title": "Предупреждение об анонимном входе", "stage": "Регистрация",
            "kind": "warning", "description": "Ответвление после выбора анонимного входа.",
            "parent_id": "registration", "branch": True,
            "legacy_reach": [_metric2_spec("anonymous_warning_viewed")],
            "actions": [
                {"id": "anonymous_confirm", "label": "Понимаю, продолжить", "target": "appearance", "legacy": [_metric2_spec("registration_completed", method="anonymous")]},
                {"id": "anonymous_cancel", "label": "Назад", "target": "registration", "legacy": [_metric2_spec("anonymous_warning_cancelled")]},
                {"id": "anonymous_close", "label": "Закрыть (×)", "target": "registration", "legacy": []},
            ],
        },
        {
            "id": "appearance", "title": "Выбор размера текста", "stage": "Настройка",
            "kind": "appearance", "description": "Размер интерфейса перед анкетой.",
            "legacy_reach": [_metric2_spec("appearance_viewed")],
            "actions": [
                {"id": "size_standard", "label": "Обычный", "exclusive_group": "font_size", "legacy": [_metric2_spec("appearance_completed", font_size="standard")]},
                {"id": "size_large", "label": "Крупный", "exclusive_group": "font_size", "legacy": [_metric2_spec("appearance_completed", font_size="large")]},
                {"id": "size_extra", "label": "Очень крупный", "exclusive_group": "font_size", "legacy": [_metric2_spec("appearance_completed", font_size="extra")]},
                {"id": "continue", "label": "Продолжить", "target": "question_company_inn", "legacy": []},
            ],
        },
    ]
    for index, (key, title, kind) in enumerate(METRIC2_QUESTIONS):
        next_target = (
            f"question_{METRIC2_QUESTIONS[index + 1][0]}"
            if index + 1 < len(METRIC2_QUESTIONS) else "exam_selection"
        )
        previous_target = (
            f"question_{METRIC2_QUESTIONS[index - 1][0]}" if index else "appearance"
        )
        actions = [{
            "id": "answer",
            "label": "Завершить анкету" if index == len(METRIC2_QUESTIONS) - 1 else "Продолжить",
            "target": next_target,
            "legacy": [_metric2_spec("question_answered", question_key=key)],
        }]
        if key in METRIC2_OPTIONAL_QUESTIONS:
            actions.append({
                "id": "skip", "label": "Пропустить", "target": next_target,
                "legacy": [_metric2_spec("question_skipped", question_key=key)],
            })
        if key == "notes":
            actions.append({
                "id": "open_body_map", "label": "Указать на карте тела",
                "target": "question_body_map", "interaction": True, "legacy": [],
            })
        if kind == "choices":
            # Track only the interaction, never the selected medical value.
            actions.insert(0, {
                "id": "select_option", "label": "Выбор варианта ответа",
                "legacy": [],
            })
        if index:
            actions.append({"id": "back", "label": "Назад", "target": previous_target, "legacy": []})
        if key == "company_inn":
            actions.append({
                "id": "not_medical_exam", "label": "Я не на мед-осмотр",
                "target": "not_medical_exam_info",
                "legacy": [_metric2_spec("not_medical_exam_selected")],
            })
        screens.append({
            "id": f"question_{key}", "title": title, "stage": f"Анкета · {index + 1}/{len(METRIC2_QUESTIONS)}",
            "kind": f"question_{kind}", "question_key": key,
            "description": "Вопрос анкеты. Значения ответов в аналитику не передаются.",
            "legacy_reach": [_metric2_spec("question_viewed", question_key=key)],
            "actions": actions,
        })
        if key == "company_inn":
            screens.append({
                "id": "not_medical_exam_info",
                "title": "Продолжение без анкеты",
                "stage": "Анкета · ответвление",
                "kind": "not_medical_exam_info",
                "description": "Объяснение важности анкеты и предложение уточнить ИНН перед продолжением.",
                "parent_id": "question_company_inn",
                "branch": True,
                "preserve_observed_edges": True,
                "legacy_reach": [_metric2_spec("not_medical_exam_selected")],
                "actions": [
                    {
                        "id": "back", "label": "Вернуться",
                        "target": "question_company_inn",
                        "legacy": [_metric2_spec("not_medical_exam_returned")],
                    },
                    {
                        "id": "continue", "label": "Продолжить",
                        "target": "exam_selection_no_questionnaire",
                        "legacy": [_metric2_spec("not_medical_exam_services_offered")],
                    },
                ],
            })
    screens.append({
        "id": "question_body_map", "title": "Карта тела", "stage": "Анкета · ответвление",
        "kind": "questionnaire_body_map", "description": "Уточнение жалобы на интерактивной карте тела.",
        "parent_id": "question_notes", "branch": True,
        "preserve_observed_edges": True, "legacy_reach": [],
        "actions": [
            {"id": "return_with_selection", "label": "Сохранили отметку", "target": "question_notes", "legacy": []},
            {"id": "return_without_selection", "label": "Вернулись без отметки", "target": "question_notes", "legacy": []},
        ],
    })
    screens.extend([
        {
            "id": "result_existing", "title": "Возврат за результатами", "stage": "Результаты · возврат",
            "kind": "result_existing", "description": "Пользователь с заполненной анкетой сразу попал в чат и окно ввода номера пробирки.",
            "root": True, "flow": "result",
            "legacy_reach": [], "actions": [],
        },
        {
            "id": "exam_selection", "title": "Выбор наборов обследований", "stage": "Обследования",
            "kind": "exam_selection", "description": "Карточки обследований и итоговая сумма.",
            "legacy_reach": [_metric2_spec("examinations_opened")],
            "actions": [
                {
                    "id": "select_exam",
                    "label": "Выбрали хотя бы один набор",
                    "legacy": [_metric2_spec("examination_selected")],
                    # A successful Continue action is authoritative proof that
                    # at least one examination was selected.  This also keeps
                    # the metric correct for a previously saved selection and
                    # for historical clients that did not emit select_exam.
                    "implied_by_final_actions": ["continue"],
                },
                {
                    "id": "open_results_preview", "label": "Что вы получите",
                    "target": "exam_results_preview", "interaction": True,
                    "legacy": [_metric2_spec("exam_results_preview_viewed")],
                },
                {
                    "id": "continue", "label": "Далее", "target": "payment",
                    "legacy": [_metric2_spec(
                        "examinations_selection_completed", min_selected_count=1,
                    )],
                },
                {"id": "back", "label": "Назад", "target": "question_notes", "legacy": [_metric2_spec("funnel_action", action="options_back")]},
                {"id": "nothing", "label": "Ничего не выбирать", "target": "exam_objection", "legacy": [_metric2_spec("funnel_action", action="nothing_selected")]},
            ],
        },
        {
            "id": "exam_results_preview",
            "title": "Что вы получите после результатов",
            "stage": "Обследования · ответвление",
            "kind": "exam_results_preview",
            "description": "Пример оригинального PDF, ИИ-расшифровки и бесплатной расшифровки специалистом.",
            "parent_id": "exam_selection",
            "branch": True,
            "preserve_observed_edges": True,
            "legacy_reach": [_metric2_spec("exam_results_preview_viewed")],
            "actions": [
                {
                    "id": "specialist", "label": "Расшифровка специалистом",
                    "interaction": True,
                    "legacy": [_metric2_spec("exam_results_preview_specialist_clicked")],
                },
                {
                    "id": "back", "label": "Вернуться к обследованиям",
                    "target": "exam_selection",
                    "legacy": [_metric2_spec("exam_results_preview_closed")],
                },
            ],
        },
        {
            "id": "exam_selection_no_questionnaire",
            "title": "Выбор услуг без анкеты",
            "stage": "Обследования · без анкеты",
            "kind": "exam_selection_no_questionnaire",
            "description": "Общий список дополнительных обследований без персональных рекомендаций.",
            "parent_id": "not_medical_exam_info",
            "branch": True,
            "preserve_observed_edges": True,
            "legacy_reach": [],
            "actions": [
                {
                    "id": "select_exam", "label": "Выбрали хотя бы один набор",
                    "legacy": [], "implied_by_final_actions": ["continue"],
                },
                {
                    "id": "continue", "label": "Далее", "target": "payment",
                    "legacy": [],
                },
                {
                    "id": "back", "label": "Назад", "target": "not_medical_exam_info",
                    "legacy": [_metric2_spec("funnel_action", action="options_back_non_medical")],
                },
                {
                    "id": "nothing", "label": "Ничего не выбирать",
                    "target": "exam_objection", "legacy": [],
                },
            ],
        },
        {
            "id": "exam_objection", "title": "Отработка возражения", "stage": "Обследования · ответвление",
            "kind": "exam_objection", "description": "Показывается после попытки отказаться.",
            "parent_id": "exam_selection", "branch": True,
            "legacy_reach": [_metric2_spec("examinations_objection_viewed")],
            "actions": [
                {"id": "choose", "label": "Выбрать обследования", "target": "exam_selection", "legacy": [_metric2_spec("funnel_action", action="choose_after_objection")]},
                {"id": "choose_no_questionnaire", "label": "Выбрать без анкеты", "target": "exam_selection_no_questionnaire", "legacy": []},
                {"id": "refuse", "label": "Всё равно отказаться", "target": "completion_skipped", "legacy": [_metric2_spec("funnel_action", action="refuse")]},
            ],
        },
        {
            "id": "payment", "title": "Выбор способа оплаты", "stage": "Оплата",
            "kind": "payment", "description": "Состав заказа, сумма и способ оплаты.",
            "legacy_reach": [_metric2_spec("payment_viewed")],
            "actions": [
                {"id": "pay_online", "label": "Оплатить онлайн", "target": "payment_processing" if online_payment_enabled else "payment_unavailable", "legacy": [_metric2_spec("funnel_action", action="pay_online")]},
                {"id": "pay_at_exam", "label": "Оплатить на медосмотре", "target": "completion", "legacy": [_metric2_spec("funnel_action", action="pay_at_exam")]},
                {"id": "back", "label": "Вернуться к обследованиям", "target": "exam_selection", "legacy": []},
            ],
        },
        {
            "id": "payment_processing", "title": "Проверка онлайн-оплаты", "stage": "Оплата · обработка",
            "kind": "payment_processing", "description": "Экран после возвращения со страницы ЮKassa, пока сервис проверяет окончательный статус.",
            "parent_id": "payment", "branch": True,
            "legacy_reach": [_metric2_spec("payment_return_viewed")],
            "actions": [
                {
                    "id": "confirmed", "label": "Оплата подтверждена",
                    "target": "payment_success",
                    "legacy": [_metric2_spec("payment_completed", result="succeeded")],
                },
                {
                    "id": "not_completed", "label": "Оплата не завершена",
                    "target": "payment_result",
                    "legacy": [
                        _metric2_spec("payment_result_viewed"),
                        _metric2_spec("payment_completed", result="canceled"),
                    ],
                },
            ],
        },
        {
            "id": "payment_success", "title": "Онлайн-оплата подтверждена", "stage": "Оплата · успешно",
            "kind": "payment_success", "description": "Подтверждение оплаты и инструкция, где найти покупку.",
            "parent_id": "payment_processing", "branch": True, "display_as_main": True,
            "legacy_reach": [_metric2_spec("payment_success_viewed")],
            "actions": [
                {"id": "open_purchases", "label": "Открыть мои покупки", "target_label": "История покупок", "terminal_outcome": True, "legacy": []},
                {"id": "continue", "label": "Перейти в чат", "target_label": "Переход в сервис", "terminal_outcome": True, "legacy": []},
            ],
        },
        {
            "id": "payment_result", "title": "Оплата не завершена", "stage": "Оплата · результат",
            "kind": "payment_result", "description": "Показывается, если платёж отменён, не завершён или ещё обрабатывается.",
            "parent_id": "payment_processing", "branch": True,
            "legacy_reach": [_metric2_spec("payment_result_viewed")],
            "actions": [
                {"id": "retry", "label": "Вернуться к оплате", "target": "payment", "legacy": []},
                {"id": "purchases", "label": "Мои покупки", "target_label": "История покупок", "terminal_outcome": True, "legacy": []},
                {"id": "back", "label": "Назад", "target": "exam_selection", "legacy": []},
            ],
        },
        {
            "id": "payment_unavailable", "title": "Онлайн-оплата временно недоступна", "stage": "Оплата · ответвление",
            "kind": "payment_unavailable", "description": "Временная заглушка онлайн-оплаты.",
            "parent_id": "payment", "branch": True,
            "legacy_reach": [_metric2_spec("payment_unavailable_viewed")],
            "actions": [{"id": "close", "label": "Понятно", "target": "payment", "legacy": []}],
        },
        {
            "id": "completion", "title": "Обследования выбраны", "stage": "Завершение",
            "kind": "completion", "description": "Финальный экран перед переходом в сервис.",
            "legacy_reach": [_metric2_spec("completion_viewed")],
            "actions": [
                {"id": "install", "label": "Установить приложение", "target_label": "Установка приложения", "legacy": [_metric2_spec("install_clicked", screen="exam_completion")]},
                {"id": "later", "label": "Установлю позже", "target_label": "Переход в сервис", "terminal_outcome": True, "legacy": [_metric2_spec("install_dismissed", screen="exam_completion")]},
                {"id": "link_messenger", "label": "Привязать мессенджер", "target_label": "Привязка мессенджера", "legacy": [_metric2_spec("messenger_link_modal_viewed", source="exam_completion")]},
            ],
        },
        {
            "id": "completion_skipped", "title": "Анкета завершена без обследований", "stage": "Завершение",
            "kind": "completion_skipped", "description": "Финальный экран после подтверждённого отказа от дополнительных обследований.",
            "parent_id": "exam_objection", "branch": True, "display_as_main": True,
            "legacy_reach": [_metric2_spec("completion_skipped_viewed")],
            "actions": [
                {"id": "install", "label": "Установить приложение", "target_label": "Установка приложения", "legacy": [_metric2_spec("install_clicked", screen="exam_skip_completion")]},
                {"id": "continue", "label": "Перейти в Консилиум", "target_label": "Переход в сервис", "terminal_outcome": True, "legacy": [_metric2_spec("install_dismissed", screen="exam_skip_completion")]},
                {"id": "link_messenger", "label": "Привязать мессенджер", "target_label": "Привязка мессенджера", "legacy": [_metric2_spec("messenger_link_modal_viewed", source="exam_skip_completion")]},
            ],
        },
        {
            "id": "health_passport_offer",
            "title": "Предложение паспорта здоровья",
            "stage": "Чат · финальный экран",
            "kind": "health_passport_offer",
            "description": "Первое окно в чате после завершённой анкеты и выбора обследований. Предлагает бесплатно сформировать паспорт здоровья.",
            "parent_id": "completion",
            "legacy_reach": [_metric2_spec("health_passport_offer_viewed")],
            "actions": [
                {
                    "id": "accept", "label": "Да, получить",
                    "target": "health_passport_ready",
                    "legacy": [],
                },
                {
                    "id": "decline", "label": "Не интересно",
                    "target_label": "Переход в чат", "terminal_outcome": True,
                    "legacy": [_metric2_spec("health_passport_declined")],
                },
            ],
        },
        {
            "id": "health_passport_ready",
            "title": "Паспорт здоровья сформирован",
            "stage": "Чат · паспорт здоровья",
            "kind": "health_passport_ready",
            "description": "Готовый документ, основные вопросы специалисту и персональные рекомендации по чекапам.",
            "parent_id": "health_passport_offer",
            "legacy_reach": [],
            "actions": [
                {"id": "view_pdf", "label": "Просмотреть", "interaction": True, "legacy": []},
                {"id": "download_pdf", "label": "Скачать PDF", "interaction": True, "legacy": []},
                {
                    "id": "ask_question", "label": "Задать вопрос специалисту",
                    "target_label": "Вопрос отправлен в чат", "terminal_outcome": True, "legacy": [],
                },
                {
                    "id": "choose_checkups", "label": "Выбрать чекапы",
                    "target": "health_passport_checkups", "legacy": [],
                },
                {
                    "id": "close", "label": "Закрыть",
                    "target_label": "Переход в чат", "terminal_outcome": True, "legacy": [],
                },
            ],
        },
        {
            "id": "health_passport_checkups",
            "title": "Выбор чекапов из паспорта",
            "stage": "Чат · рекомендованные чекапы",
            "kind": "health_passport_checkups",
            "description": "Повторный выбор чекапов с уже отмеченными рекомендациями из паспорта здоровья.",
            "parent_id": "health_passport_ready",
            "legacy_reach": [],
            "actions": [
                {"id": "select_exam", "label": "Выбрать ещё чекап", "interaction": True, "legacy": []},
                {
                    "id": "continue", "label": "Далее",
                    "target_label": "Переход к оформлению", "terminal_outcome": True, "legacy": [],
                },
                {
                    "id": "close", "label": "Закрыть",
                    "target_label": "Возврат в чат", "terminal_outcome": True, "legacy": [],
                },
            ],
        },
    ])
    screens.append({
        "id": "masterclass_landing",
        "title": "Посадочная страница мастер-класса",
        "stage": "Мастер-класс · вход",
        "kind": "masterclass_landing",
        "description": (
            "Отдельный вход по QR-коду предприятия с названием мастер-класса. "
            "После кнопки пользователь переходит к входу в Консилиум."
        ),
        "root": True,
        "flow": "masterclass",
        "legacy_reach": [],
        "actions": [
            {"id": "telegram", "label": "Войти через Telegram", "target": "masterclass_questionnaire", "legacy": []},
            {"id": "max", "label": "Войти через MAX", "target": "masterclass_questionnaire", "legacy": []},
            {"id": "anonymous", "label": "Войти анонимно", "target": "masterclass_questionnaire", "legacy": []},
            {"id": "continue-account", "label": "Продолжить с текущим профилем", "target": "masterclass_questionnaire", "legacy": []},
        ],
    })
    screens.append({
        "id": "masterclass_returning",
        "title": "Повторный вход в мастер-класс",
        "stage": "Мастер-класс · повторный вход",
        "kind": "masterclass_returning",
        "description": (
            "Пользователь уже открыл психологический чат ранее и при повторном "
            "переходе по ссылке сразу возвращается в него без повторной анкеты."
        ),
        "root": True,
        "flow": "masterclass",
        "legacy_reach": [],
        "actions": [{
            "id": "open_chat", "label": "Сразу открыть чат",
            "target": "psychology_chat", "legacy": [],
        }],
    })
    screens.extend([
        {
            "id": "masterclass_questionnaire",
            "title": "Мини-анкета мастер-класса",
            "stage": "Мастер-класс · профиль",
            "kind": "masterclass_questionnaire",
            "description": "Имя, пол, возраст, рост, вес, курение и алкоголь.",
            "parent_id": "masterclass_landing", "flow": "masterclass",
            "legacy_reach": [],
            "actions": [{"id": "complete", "label": "Перейти к материалу", "target": "masterclass_burnout", "legacy": []}],
        },
        {
            "id": "masterclass_burnout",
            "title": "Материал мастер-класса: самопроверка и практики",
            "stage": "Мастер-класс · материал",
            "kind": "masterclass_burnout",
            "description": (
                "Реальный материал мастер-класса: самопроверка из 10 вопросов, "
                "персональные пояснения, пять практик, скачивание PDF и переход "
                "в отдельный психологический чат."
            ),
            "parent_id": "masterclass_questionnaire", "flow": "masterclass",
            "legacy_reach": [],
            "actions": [
                {
                    "id": "self_check_none",
                    "label": "Не отвечали на самопроверку",
                    "interaction": True,
                    "derived": "reached_without_action",
                    "derived_base_action": "material_tracking_ready",
                    "derived_action": "self_check_started",
                    "legacy": [],
                },
                {
                    "id": "self_check_started",
                    "label": "Ответили хотя бы на один вопрос",
                    "interaction": True,
                    "legacy": [_metric2_spec("masterclass_burnout_test_completed")],
                },
                {
                    "id": "self_check_completed",
                    "label": "Ответили на все 10 вопросов",
                    "interaction": True,
                    "legacy": [_metric2_spec("masterclass_burnout_test_completed")],
                },
                {
                    "id": "download_guide",
                    "label": "Скачали гайд с 5 практиками",
                    "interaction": True,
                    "legacy": [_metric2_spec("masterclass_burnout_practices_downloaded")],
                },
                {
                    "id": "open_psychology_chat", "label": "Получить ответ специалиста",
                    "target": "masterclass_chat_confirmation", "legacy": [],
                },
            ],
        },
        {
            "id": "masterclass_chat_confirmation",
            "title": "Подтверждение перехода в чат",
            "stage": "Мастер-класс · переход в чат",
            "kind": "masterclass_chat_confirmation",
            "description": "Подтверждение создания отдельного психологического диалога после материала мастер-класса.",
            "parent_id": "masterclass_burnout", "flow": "masterclass",
            "legacy_reach": [],
            "actions": [
                {"id": "continue", "label": "Перейти в чат", "target": "psychology_chat", "legacy": []},
                {"id": "cancel", "label": "Остаться на материале", "target": "masterclass_burnout", "legacy": []},
            ],
        },
        {
            "id": "psychology_chat",
            "title": "Психологический чат с Витой",
            "stage": "Психологическая поддержка · чат",
            "kind": "psychology_chat",
            "description": "Отдельный чат психологической поддержки, доступный только после мастер-класса.",
            "parent_id": "masterclass_chat_confirmation", "flow": "masterclass",
            "legacy_reach": [],
            "actions": [{"id": "open_sessions", "label": "Сессии с психологом", "target": "psychology_sessions", "legacy": []}],
        },
        {
            "id": "psychology_chat_guide",
            "title": "Обучение работе с психологическим чатом",
            "stage": "Психологическая поддержка · обучение",
            "kind": "psychology_chat_guide",
            "description": "Первый запуск: подсказки по сообщениям, вложениям, функциям и меню сессий.",
            "parent_id": "psychology_chat", "flow": "masterclass",
            "legacy_reach": [],
            "actions": [
                {"id": "complete", "label": "Закрыть обучение", "target": "psychology_chat", "legacy": []},
                {"id": "repeat", "label": "Повторить", "interaction": True, "legacy": []},
            ],
        },
        {
            "id": "psychology_sessions",
            "title": "Сессии с психологом",
            "stage": "Психологическая поддержка · сессии",
            "kind": "psychology_sessions",
            "description": "Проведённые и предоплаченные сессии, новая заявка и переход к покупке.",
            "parent_id": "psychology_chat", "flow": "masterclass",
            "legacy_reach": [],
            "actions": [
                {"id": "request", "label": "Новая сессия", "target": "psychology_session_request", "legacy": []},
                {"id": "buy", "label": "Купить", "target": "psychology_session_packages", "legacy": []},
                {"id": "close", "label": "Закрыть", "target": "psychology_chat", "legacy": []},
            ],
        },
        {
            "id": "psychology_session_request",
            "title": "Заявка на сессию",
            "stage": "Психологическая поддержка · заявка",
            "kind": "psychology_session_request",
            "description": "Подтверждение заявки на предоплаченную 60-минутную сессию с психологом в согласованном формате.",
            "parent_id": "psychology_sessions", "flow": "masterclass",
            "legacy_reach": [],
            "actions": [
                {"id": "submit", "label": "Оставить заявку", "target": "psychology_sessions", "legacy": []},
                {"id": "buy", "label": "Купить сессию", "target": "psychology_session_packages", "legacy": []},
                {"id": "close", "label": "Отмена", "target": "psychology_sessions", "legacy": []},
            ],
        },
        {
            "id": "psychology_session_packages",
            "title": "Покупка сессии",
            "stage": "Психологическая поддержка · покупка",
            "kind": "psychology_session_packages",
            "description": "Подтверждение покупки одной 60-минутной сессии за 3 500 ₽.",
            "parent_id": "psychology_sessions", "flow": "masterclass",
            "legacy_reach": [],
            "actions": [
                {"id": "select", "label": "Выбрать сессию", "interaction": True, "legacy": []},
                {"id": "continue", "label": "Продолжить к оплате", "target": "psychology_session_payment", "legacy": []},
                {"id": "close", "label": "Закрыть", "target": "psychology_chat", "legacy": []},
            ],
        },
        {
            "id": "psychology_session_payment",
            "title": "Оплата сессии",
            "stage": "Психологическая поддержка · оплата",
            "kind": "psychology_session_payment",
            "description": "Одна 60-минутная сессия, итоговая сумма и электронная почта для чека.",
            "parent_id": "psychology_session_packages", "flow": "masterclass",
            "legacy_reach": [],
            "actions": [
                {"id": "pay", "label": "Оплатить", "target": "psychology_session_payment_success", "legacy": []},
                {"id": "back", "label": "Назад к сессии", "target": "psychology_session_packages", "legacy": []},
            ],
        },
        {
            "id": "psychology_session_payment_success",
            "title": "Сессия оплачена",
            "stage": "Психологическая поддержка · оплата завершена",
            "kind": "psychology_session_payment_success",
            "description": "Подтверждение пополнения баланса и дальнейший переход к заявке или в чат.",
            "parent_id": "psychology_session_payment", "flow": "masterclass",
            "legacy_reach": [],
            "actions": [
                {"id": "open_sessions", "label": "Оставить заявку", "target": "psychology_sessions", "legacy": []},
                {"id": "return_chat", "label": "Вернуться в чат", "target": "psychology_chat", "legacy": []},
            ],
        },
    ])
    screens.extend([
        {
            "id": "result_welcome", "title": "Получение результатов", "stage": "Результаты · начало",
            "kind": "result_welcome", "description": "Посадочный экран специальной ссылки для получения результатов.",
            "root": True, "flow": "result",
            "legacy_reach": [],
            "actions": [
                {"id": "continue", "label": "Далее — предложить вход", "target": "result_messenger", "legacy": []},
                {"id": "continue_identified", "label": "Далее — уже вошёл", "target": "result_tube", "legacy": []},
            ],
        },
        {
            "id": "result_messenger", "title": "Вход через мессенджер", "stage": "Результаты · вход",
            "kind": "result_messenger", "description": "Новому пользователю предлагается войти через Telegram или MAX до поиска пробирки.",
            "parent_id": "result_welcome", "flow": "result",
            "legacy_reach": [],
            "actions": [
                {"id": "link_messenger", "label": "Войти через мессенджер", "interaction": True, "legacy": []},
                {"id": "authenticated", "label": "Вход завершён", "target": "result_tube", "legacy": []},
                {"id": "continue", "label": "Продолжить без входа", "target": "result_tube", "legacy": []},
            ],
        },
        {
            "id": "result_tube", "title": "Номер пробирки", "stage": "Результаты · пробирка",
            "kind": "result_tube", "description": "Ввод индивидуального номера пробирки после предложения войти.",
            "parent_id": "result_messenger", "flow": "result",
            "legacy_reach": [],
            "actions": [{"id": "continue", "label": "Продолжить", "target": "result_search", "legacy": []}],
        },
        {
            "id": "result_search", "title": "Поиск результатов", "stage": "Результаты · поиск",
            "kind": "result_search", "description": "Поиск документов по номеру пробирки.",
            "parent_id": "result_tube", "flow": "result",
            "legacy_reach": [],
            "actions": [
                {"id": "found", "label": "Результаты найдены", "target": "result_found", "legacy": []},
                {"id": "not_found", "label": "Результаты пока не найдены", "target": "result_not_found", "legacy": []},
            ],
        },
        {
            "id": "result_found", "title": "Результаты готовы", "stage": "Результаты · готовы",
            "kind": "result_found", "description": "Документы найдены и доступны пользователю.",
            "parent_id": "result_search", "flow": "result",
            "legacy_reach": [],
            "actions": [{"id": "open_chat", "label": "Перейти в чат и получить консультацию", "target_label": "Чат", "terminal_outcome": True, "legacy": []}],
        },
        {
            "id": "result_not_found", "title": "Результаты ещё не готовы", "stage": "Результаты · ожидание",
            "kind": "result_not_found", "description": "Предложение получить уведомление после появления документов.",
            "parent_id": "result_search", "flow": "result",
            "legacy_reach": [],
            "actions": [
                {"id": "notify", "label": "Уведомить о готовности", "target": "result_notification", "legacy": []},
                {"id": "retry", "label": "Проверить ещё раз", "target": "result_search", "legacy": []},
                {"id": "open_chat", "label": "Перейти в чат", "target_label": "Чат", "terminal_outcome": True, "legacy": []},
            ],
        },
        {
            "id": "result_notification", "title": "Уведомление подключено", "stage": "Результаты · ожидание",
            "kind": "result_notification", "description": "Запрос на уведомление сохранён для привязанного мессенджера.",
            "parent_id": "result_not_found", "flow": "result",
            "legacy_reach": [],
            "actions": [{"id": "open_chat", "label": "Перейти в чат", "target_label": "Чат", "terminal_outcome": True, "legacy": []}],
        },
    ])
    standard_by_id = {
        item["id"]: item for item in screens if not item.get("flow")
    }
    reoffer_screens = [
        {
            "id": "pre_exam_paid_message", "title": "Заказ уже оплачен",
            "stage": "Напоминание · за день до медосмотра", "kind": "reoffer_message",
            "description": "Подтверждение состава и оплаты заказа с просьбой показать сообщение медицинской бригаде.",
            "root": True, "flow": "reoffer",
            "legacy_reach": [_metric2_spec("pre_exam_reminder_sent", audience_group="paid_online")],
            "actions": [],
        },
        {
            "id": "pre_exam_selected_message", "title": "Чекапы выбраны",
            "stage": "Напоминание · за день до медосмотра", "kind": "reoffer_message",
            "description": "Сохранённый выбор, полная стоимость и онлайн-цена со скидкой.",
            "root": True, "flow": "reoffer",
            "legacy_reach": [_metric2_spec("pre_exam_reminder_sent", audience_group="selected")],
            "actions": [{
                "id": "pay_online", "label": "Оплатить онлайн со скидкой",
                "target": "payment",
                "legacy": [_metric2_spec("pre_exam_reminder_clicked", audience_group="selected")],
            }],
        },
        {
            "id": "pre_exam_unselected_message", "title": "Чекапы не выбраны",
            "stage": "Напоминание · за день до медосмотра", "kind": "reoffer_message",
            "description": "Предложение выбрать обследования и до двух рекомендаций по анкете.",
            "root": True, "flow": "reoffer",
            "legacy_reach": [_metric2_spec("pre_exam_reminder_sent", audience_group="unselected")],
            "actions": [{
                "id": "choose_checkups", "label": "Выбрать чек-апы",
                "target": "exam_selection",
                "legacy": [_metric2_spec("pre_exam_reminder_clicked", audience_group="unselected")],
            }],
        },
    ]
    for screen_id in (
        "exam_selection", "exam_results_preview", "exam_objection", "payment",
        "payment_processing", "payment_success", "payment_result", "payment_unavailable",
        "completion", "completion_skipped",
    ):
        if screen_id not in standard_by_id:
            continue
        item = json.loads(json.dumps(standard_by_id[screen_id], ensure_ascii=False))
        item["flow"] = "reoffer"
        item.pop("root", None)
        if screen_id == "exam_selection":
            item["parent_id"] = "pre_exam_unselected_message"
            item["description"] = "Экран выбора, открытый из напоминания перед медосмотром."
        elif screen_id == "payment":
            item["parent_id"] = "pre_exam_selected_message"
        reoffer_screens.append(item)
    screens.extend(reoffer_screens)
    return screens


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


@contextmanager
def connection():
    settings.analytics_database_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(settings.analytics_database_path, timeout=5)
    conn.row_factory = sqlite3.Row
    excluded_from_statistics = _statistics_excluded_chel_ids()
    conn.create_function(
        "IS_STATS_USER", 1,
        lambda value: 0 if str(value or "") in excluded_from_statistics else 1,
        deterministic=True,
    )
    conn.execute("PRAGMA busy_timeout = 5000")
    try:
        yield conn
    finally:
        conn.close()


def init_db() -> None:
    if not settings.analytics_enabled:
        return
    with _write_lock, connection() as conn:
        conn.execute("PRAGMA journal_mode = WAL")
        conn.execute("PRAGMA synchronous = NORMAL")
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS analytics_sessions (
                session_id TEXT PRIMARY KEY,
                chel_id TEXT NOT NULL,
                started_at TEXT NOT NULL,
                last_seen_at TEXT NOT NULL,
                entry_source TEXT NOT NULL DEFAULT '',
                campaign TEXT NOT NULL DEFAULT '',
                registration_method TEXT NOT NULL DEFAULT '',
                device_type TEXT NOT NULL DEFAULT 'other',
                operating_system TEXT NOT NULL DEFAULT 'Другое',
                browser TEXT NOT NULL DEFAULT 'Другое',
                app_mode TEXT NOT NULL DEFAULT 'browser',
                event_count INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS analytics_events (
                event_id TEXT PRIMARY KEY,
                chel_id TEXT NOT NULL,
                session_id TEXT NOT NULL,
                event_name TEXT NOT NULL,
                screen TEXT NOT NULL DEFAULT '',
                step_key TEXT NOT NULL DEFAULT '',
                source TEXT NOT NULL DEFAULT '',
                campaign TEXT NOT NULL DEFAULT '',
                registration_method TEXT NOT NULL DEFAULT '',
                device_type TEXT NOT NULL DEFAULT 'other',
                operating_system TEXT NOT NULL DEFAULT 'Другое',
                browser TEXT NOT NULL DEFAULT 'Другое',
                app_mode TEXT NOT NULL DEFAULT 'browser',
                duration_ms INTEGER,
                properties TEXT NOT NULL DEFAULT '{}',
                client_at TEXT,
                received_at TEXT NOT NULL,
                is_server INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_analytics_events_time ON analytics_events(received_at, event_name);
            CREATE INDEX IF NOT EXISTS idx_analytics_events_name_time_user ON analytics_events(event_name, received_at, chel_id);
            CREATE INDEX IF NOT EXISTS idx_analytics_events_user ON analytics_events(chel_id, received_at);
            CREATE INDEX IF NOT EXISTS idx_analytics_events_session ON analytics_events(session_id, received_at);
            CREATE INDEX IF NOT EXISTS idx_analytics_events_step ON analytics_events(event_name, step_key, received_at);
            CREATE INDEX IF NOT EXISTS idx_analytics_sessions_time ON analytics_sessions(started_at, last_seen_at);
            CREATE TABLE IF NOT EXISTS analytics_user_lifecycle (
                chel_id TEXT PRIMARY KEY,
                branch TEXT NOT NULL DEFAULT '',
                first_seen_at TEXT NOT NULL,
                first_seen_day TEXT NOT NULL,
                last_seen_at TEXT NOT NULL,
                first_activity_at TEXT,
                last_activity_at TEXT,
                last_activity_day TEXT NOT NULL DEFAULT '',
                active_days INTEGER NOT NULL DEFAULT 0,
                last_returned_at TEXT,
                last_returned_day TEXT NOT NULL DEFAULT ''
            );
            CREATE INDEX IF NOT EXISTS idx_analytics_lifecycle_branch_first
                ON analytics_user_lifecycle(branch, first_seen_day);
            CREATE INDEX IF NOT EXISTS idx_analytics_lifecycle_branch_activity
                ON analytics_user_lifecycle(branch, last_activity_day);
            CREATE INDEX IF NOT EXISTS idx_analytics_lifecycle_returned
                ON analytics_user_lifecycle(branch, last_returned_day);
            CREATE TABLE IF NOT EXISTS analytics_user_activity_days (
                chel_id TEXT NOT NULL,
                activity_date TEXT NOT NULL,
                branch TEXT NOT NULL DEFAULT '',
                first_activity_at TEXT NOT NULL,
                PRIMARY KEY (chel_id, activity_date)
            );
            CREATE INDEX IF NOT EXISTS idx_analytics_activity_branch_day
                ON analytics_user_activity_days(branch, activity_date, chel_id);
            """
        )
        conn.commit()


def _retention_branch(event: dict) -> str:
    properties = json.loads(event.get("properties") or "{}")
    route = str(properties.get("route") or "").strip().lower()
    route_map = {
        "medical_exam": "medical_exam", "masterclass": "masterclass",
        "results": "results", "other": "other",
    }
    if route in route_map:
        return route_map[route]
    context = str(properties.get("context") or "").strip().lower()
    screen = str(event.get("screen") or properties.get("screen") or "").strip().lower()
    event_name = str(event.get("event_name") or "")
    if context == "masterclass" or screen.startswith("masterclass_"):
        return "masterclass"
    if context == "result" or event_name.startswith("lab_") or event_name == "result_entry_started":
        return "results"
    if context == "onboarding" or event_name in {
        "questionnaire_started", "question_answered", "questionnaire_completed",
        "examinations_opened", "examination_selected", "examinations_selection_completed",
    }:
        return "medical_exam"
    return ""


def _retention_day(timestamp: str) -> str:
    try:
        value = datetime.fromisoformat(str(timestamp).replace("Z", "+00:00"))
    except ValueError:
        value = datetime.now(timezone.utc)
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(REPORT_TIMEZONE).date().isoformat()


def _update_retention_index(conn: sqlite3.Connection, events: list[dict]) -> None:
    """Update the small lifecycle index without scanning the events table."""
    for event in events:
        chel_id = str(event["chel_id"])
        timestamp = str(event["received_at"])
        branch = _retention_branch(event)
        conn.execute(
            """INSERT INTO analytics_user_lifecycle
               (chel_id,branch,first_seen_at,first_seen_day,last_seen_at)
               VALUES (?,?,?,?,?)
               ON CONFLICT(chel_id) DO UPDATE SET
                 last_seen_at=excluded.last_seen_at,
                 branch=CASE
                   WHEN analytics_user_lifecycle.branch='' AND excluded.branch<>''
                   THEN excluded.branch ELSE analytics_user_lifecycle.branch END""",
            (chel_id, branch, timestamp, _retention_day(timestamp), timestamp),
        )
        if branch:
            conn.execute(
                "UPDATE analytics_user_activity_days SET branch=? WHERE chel_id=? AND branch=''",
                (branch, chel_id),
            )
        if event["event_name"] not in RETENTION_MEANINGFUL_EVENTS:
            continue
        lifecycle = conn.execute(
            "SELECT branch,last_activity_day FROM analytics_user_lifecycle WHERE chel_id=?",
            (chel_id,),
        ).fetchone()
        activity_day = _retention_day(timestamp)
        effective_branch = str(lifecycle["branch"] or branch)
        inserted = conn.execute(
            """INSERT OR IGNORE INTO analytics_user_activity_days
               (chel_id,activity_date,branch,first_activity_at) VALUES (?,?,?,?)""",
            (chel_id, activity_day, effective_branch, timestamp),
        ).rowcount
        if not inserted:
            continue
        previous_day = str(lifecycle["last_activity_day"] or "")
        returned = False
        if previous_day:
            returned = (
                datetime.strptime(activity_day, "%Y-%m-%d").date()
                - datetime.strptime(previous_day, "%Y-%m-%d").date()
            ).days >= 8
        conn.execute(
            """UPDATE analytics_user_lifecycle SET
                 first_activity_at=COALESCE(first_activity_at,?),
                 last_activity_at=?, last_activity_day=?, active_days=active_days+1,
                 last_returned_at=CASE WHEN ? THEN ? ELSE last_returned_at END,
                 last_returned_day=CASE WHEN ? THEN ? ELSE last_returned_day END
               WHERE chel_id=?""",
            (
                timestamp, timestamp, activity_day,
                int(returned), timestamp, int(returned), activity_day, chel_id,
            ),
        )


def _safe_scalar(value: Any) -> str | int | float | bool | None:
    if isinstance(value, bool) or value is None:
        return value
    if isinstance(value, (int, float)):
        return value if abs(value) <= 100_000_000 else None
    if isinstance(value, str):
        return " ".join(value.split())[:120]
    return None


def sanitize_properties(value: Any) -> dict:
    if not isinstance(value, dict):
        return {}
    result = {}
    for key, item in value.items():
        if key not in ALLOWED_PROPERTIES:
            continue
        scalar = _safe_scalar(item)
        if scalar is not None:
            result[key] = scalar
    return result


def _device(user_agent: str) -> dict:
    value = " ".join(str(user_agent or "").split()).lower()
    if "android" in value:
        device_type, operating_system = "android", "Android"
    elif any(marker in value for marker in ("iphone", "ipad", "ipod")) or (
        "macintosh" in value and "mobile/" in value
    ):
        device_type, operating_system = "ios", "iOS"
    elif "windows" in value:
        device_type, operating_system = "desktop", "Windows"
    elif "macintosh" in value or "mac os x" in value:
        device_type, operating_system = "desktop", "macOS"
    elif "linux" in value or "x11" in value:
        device_type, operating_system = "desktop", "Linux"
    else:
        device_type, operating_system = "other", "Другое"
    if "samsungbrowser/" in value:
        browser = "Samsung Internet"
    elif any(marker in value for marker in ("edg/", "edga/", "edgios/")):
        browser = "Edge"
    elif "opr/" in value or "opera" in value:
        browser = "Opera"
    elif "crios/" in value or "chrome/" in value:
        browser = "Chrome"
    elif "fxios/" in value or "firefox/" in value:
        browser = "Firefox"
    elif "safari/" in value:
        browser = "Safari"
    else:
        browser = "Другое"
    return {"device_type": device_type, "operating_system": operating_system, "browser": browser}


def record_events(chel_id: str, events: list[dict], *, user_agent: str = "", is_server: bool = False) -> dict:
    if not settings.analytics_enabled or not isinstance(events, list):
        return {"accepted": 0, "duplicates": 0}
    if _is_test_user(chel_id):
        return {"accepted": 0, "duplicates": 0}
    now = _now()
    device = _device(user_agent)
    prepared = []
    for raw in events[:50]:
        if not isinstance(raw, dict):
            continue
        event_name = str(raw.get("event_name", "")).strip()
        if event_name not in ALLOWED_EVENTS:
            continue
        properties = sanitize_properties(raw.get("properties"))
        event_id = str(raw.get("event_id") or uuid.uuid4())[:80]
        if not re.fullmatch(r"[A-Za-z0-9_.:-]{8,80}", event_id):
            event_id = str(uuid.uuid4())
        session_id = str(raw.get("session_id") or f"server-{chel_id}")[:80]
        if not re.fullmatch(r"[A-Za-z0-9_.:-]{8,80}", session_id):
            session_id = str(uuid.uuid4())
        source = str(properties.get("source", raw.get("source", "")))[:80]
        campaign = str(properties.get("campaign", raw.get("campaign", "")))[:100]
        method = str(properties.get("method", properties.get("provider", "")))[:30]
        registration_method = method if event_name == "registration_completed" and method in REGISTRATION_METHODS else ""
        app_mode = str(properties.get("app_mode", raw.get("app_mode", "browser")))[:20]
        duration = properties.get("duration_ms")
        duration_ms = max(0, min(int(duration), 86_400_000)) if isinstance(duration, (int, float)) else None
        prepared.append({
            "event_id": event_id, "chel_id": str(chel_id)[:80], "session_id": session_id,
            "event_name": event_name, "screen": str(properties.get("screen", raw.get("screen", "")))[:80],
            "step_key": str(properties.get("question_key", raw.get("step_key", "")))[:80],
            "source": source, "campaign": campaign, "registration_method": registration_method,
            "device_type": device["device_type"], "operating_system": device["operating_system"],
            "browser": device["browser"], "app_mode": app_mode, "duration_ms": duration_ms,
            "properties": json.dumps(properties, ensure_ascii=False),
            "client_at": str(raw.get("client_at", ""))[:40] or None,
            "received_at": now, "is_server": int(bool(is_server)),
        })
    if not prepared:
        return {"accepted": 0, "duplicates": 0}
    accepted = 0
    accepted_events = []
    with _write_lock, connection() as conn:
        for event in prepared:
            cursor = conn.execute(
                """INSERT OR IGNORE INTO analytics_events
                (event_id, chel_id, session_id, event_name, screen, step_key, source, campaign,
                 registration_method, device_type, operating_system, browser, app_mode,
                 duration_ms, properties, client_at, received_at, is_server)
                VALUES (:event_id, :chel_id, :session_id, :event_name, :screen, :step_key,
                 :source, :campaign, :registration_method, :device_type, :operating_system,
                 :browser, :app_mode, :duration_ms, :properties, :client_at, :received_at, :is_server)""",
                event,
            )
            if cursor.rowcount:
                accepted += 1
                accepted_events.append(event)
                conn.execute(
                    """INSERT INTO analytics_sessions
                    (session_id, chel_id, started_at, last_seen_at, entry_source, campaign,
                     registration_method, device_type, operating_system, browser, app_mode, event_count)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
                    ON CONFLICT(session_id) DO UPDATE SET
                      last_seen_at=excluded.last_seen_at,
                      entry_source=COALESCE(NULLIF(analytics_sessions.entry_source,''), excluded.entry_source),
                      campaign=COALESCE(NULLIF(analytics_sessions.campaign,''), excluded.campaign),
                      registration_method=COALESCE(NULLIF(excluded.registration_method,''), analytics_sessions.registration_method),
                      app_mode=excluded.app_mode, event_count=analytics_sessions.event_count+1""",
                    (event["session_id"], event["chel_id"], now, now, event["source"],
                     event["campaign"], event["registration_method"], event["device_type"],
                     event["operating_system"], event["browser"], event["app_mode"]),
                )
        _update_retention_index(conn, accepted_events)
        conn.commit()
    # Do not invalidate every aggregate on every live user event. Under normal
    # traffic that made the report cache effectively useless and repeatedly
    # launched the most expensive Metric 2.0 calculation. The short cache TTL
    # bounds report staleness; destructive maintenance operations still clear it.
    return {"accepted": accepted, "duplicates": len(prepared) - accepted}


def record_server_event(
    chel_id: str, event_name: str, properties: dict | None = None, *,
    user_agent: str = "", session_id: str = "",
) -> None:
    try:
        record_events(chel_id, [{
            "event_id": f"srv-{uuid.uuid4()}", "session_id": session_id or f"server-{chel_id}",
            "event_name": event_name, "properties": properties or {}, "client_at": _now(),
        }], user_agent=user_agent, is_server=True)
    except Exception:
        # Analytics must never break a medical workflow.
        return


def _period_start(period: str) -> str | None:
    if period == "all":
        return None
    days = 1 if period == "today" else max(1, min(int(period or "30"), 3650))
    now = datetime.now(timezone.utc)
    start = now.replace(hour=0, minute=0, second=0, microsecond=0) if period == "today" else now - timedelta(days=days)
    return start.isoformat()


def _retention_period(period: str) -> tuple[str | None, str]:
    today = datetime.now(REPORT_TIMEZONE).date()
    if period == "all":
        return None, today.isoformat()
    if period == "today":
        days = 1
    else:
        days = max(1, min(int(period or "30"), 3650))
    return (today - timedelta(days=days - 1)).isoformat(), today.isoformat()


def retention_report(period: str = "30", branch: str = "") -> dict:
    """Return lifecycle metrics from compact per-user/per-day indexes only."""
    branch = str(branch or "").strip().lower()
    if branch and branch not in RETENTION_BRANCHES:
        raise ValueError("Неизвестная ветка жизненного цикла")
    start_day, end_day = _retention_period(period)
    lifecycle_branch = " AND l.branch=?" if branch else ""
    activity_branch = " AND a.branch=?" if branch else ""
    lifecycle_params = [branch] if branch else []
    activity_params = [branch] if branch else []
    cohort_period = ""
    cohort_params: list[str] = []
    if start_day:
        cohort_period += " AND l.first_seen_day>=?"
        cohort_params.append(start_day)
    cohort_period += " AND l.first_seen_day<=?"
    cohort_params.append(end_day)
    activity_period = ""
    activity_period_params: list[str] = []
    if start_day:
        activity_period += " AND a.activity_date>=?"
        activity_period_params.append(start_day)
    activity_period += " AND a.activity_date<=?"
    activity_period_params.append(end_day)

    with connection() as conn:
        new_users = int(conn.execute(
            "SELECT COUNT(*) FROM analytics_user_lifecycle l WHERE 1=1"
            + lifecycle_branch + cohort_period,
            [*lifecycle_params, *cohort_params],
        ).fetchone()[0] or 0)
        cohort_activated = int(conn.execute(
            """SELECT COUNT(*) FROM analytics_user_lifecycle l
               WHERE l.first_activity_at IS NOT NULL"""
            + lifecycle_branch + cohort_period,
            [*lifecycle_params, *cohort_params],
        ).fetchone()[0] or 0)
        cohort_repeat = int(conn.execute(
            """SELECT COUNT(*) FROM analytics_user_lifecycle l
               WHERE l.active_days>=2"""
            + lifecycle_branch + cohort_period,
            [*lifecycle_params, *cohort_params],
        ).fetchone()[0] or 0)
        cohort_returned = int(conn.execute(
            """SELECT COUNT(*) FROM analytics_user_lifecycle l
               WHERE l.last_returned_at IS NOT NULL"""
            + lifecycle_branch + cohort_period,
            [*lifecycle_params, *cohort_params],
        ).fetchone()[0] or 0)
        active_users = int(conn.execute(
            "SELECT COUNT(DISTINCT a.chel_id) FROM analytics_user_activity_days a WHERE 1=1"
            + activity_branch + activity_period,
            [*activity_params, *activity_period_params],
        ).fetchone()[0] or 0)
        repeat_users = int(conn.execute(
            """SELECT COUNT(DISTINCT a.chel_id)
               FROM analytics_user_activity_days a
               JOIN analytics_user_lifecycle l ON l.chel_id=a.chel_id
               WHERE l.active_days>=2"""
            + activity_branch + activity_period,
            [*activity_params, *activity_period_params],
        ).fetchone()[0] or 0)
        returned_period = ""
        returned_params: list[str] = []
        if start_day:
            returned_period += " AND l.last_returned_day>=?"
            returned_params.append(start_day)
        returned_period += " AND l.last_returned_day<=?"
        returned_params.append(end_day)
        returned_users = int(conn.execute(
            "SELECT COUNT(*) FROM analytics_user_lifecycle l WHERE l.last_returned_at IS NOT NULL"
            + lifecycle_branch + returned_period,
            [*lifecycle_params, *returned_params],
        ).fetchone()[0] or 0)

        def inactive(days: int) -> int:
            cutoff = (
                datetime.strptime(end_day, "%Y-%m-%d").date() - timedelta(days=days)
            ).isoformat()
            return int(conn.execute(
                """SELECT COUNT(*) FROM analytics_user_lifecycle l
                   WHERE COALESCE(NULLIF(l.last_activity_day,''),l.first_seen_day)<=?"""
                + lifecycle_branch,
                [cutoff, *lifecycle_params],
            ).fetchone()[0] or 0)

        def retained(day_offset: int) -> dict:
            mature_until = (
                datetime.strptime(end_day, "%Y-%m-%d").date()
                - timedelta(days=day_offset)
            ).isoformat()
            maturity = " AND l.first_seen_day<=?"
            params = [*lifecycle_params, *cohort_params, mature_until]
            denominator = int(conn.execute(
                "SELECT COUNT(*) FROM analytics_user_lifecycle l WHERE 1=1"
                + lifecycle_branch + cohort_period + maturity,
                params,
            ).fetchone()[0] or 0)
            numerator = int(conn.execute(
                """SELECT COUNT(*) FROM analytics_user_lifecycle l
                   WHERE EXISTS (
                     SELECT 1 FROM analytics_user_activity_days a
                     WHERE a.chel_id=l.chel_id
                       AND a.activity_date=date(l.first_seen_day,?)
                   )"""
                + lifecycle_branch + cohort_period + maturity,
                [f"+{day_offset} day", *params],
            ).fetchone()[0] or 0)
            return {
                "users": numerator, "eligible_users": denominator,
                "percent": round(numerator / denominator * 100, 1) if denominator else 0.0,
            }

        unknown_users = int(conn.execute(
            "SELECT COUNT(*) FROM analytics_user_lifecycle WHERE branch=''"
        ).fetchone()[0] or 0)
        inactive_7 = inactive(7)
        inactive_30 = inactive(30)
        d1 = retained(1)
        d7 = retained(7)
        d30 = retained(30)

    return {
        "generated_at": _now(), "period": period, "branch": branch,
        "branch_label": RETENTION_BRANCH_LABELS.get(branch, "Все ветки"),
        "branches": [
            {"key": key, "label": label}
            for key, label in RETENTION_BRANCH_LABELS.items()
        ],
        "summary": {
            "new_users": new_users, "active_users": active_users,
            "repeat_users": repeat_users, "returned_users": returned_users,
            "inactive_7": inactive_7, "inactive_30": inactive_30,
        },
        "lifecycle": {
            "new_users": new_users,
            "activated_users": cohort_activated,
            "repeat_users": cohort_repeat,
            "returned_users": cohort_returned,
        },
        "retention": {"d1": d1, "d7": d7, "d30": d30},
        "diagnostics": {"unclassified_users": unknown_users},
    }


def _filters(
    period: str, device: str, method: str, source: str,
    date_from: str = "", date_to: str = "",
) -> tuple[str, list]:
    clauses, params = ["IS_STATS_USER(e.chel_id) = 1"], []
    date_from = str(date_from or "").strip()
    date_to = str(date_to or "").strip()
    try:
        from_date = datetime.strptime(date_from, "%Y-%m-%d").replace(tzinfo=REPORT_TIMEZONE) if date_from else None
        to_date = datetime.strptime(date_to, "%Y-%m-%d").replace(tzinfo=REPORT_TIMEZONE) if date_to else None
    except ValueError as exc:
        raise ValueError("Дата должна быть указана в формате ГГГГ-ММ-ДД") from exc
    if from_date and to_date and from_date > to_date:
        raise ValueError("Дата начала периода не может быть позже даты окончания")
    if from_date or to_date:
        if from_date:
            clauses.append("e.received_at >= ?")
            params.append(from_date.astimezone(timezone.utc).isoformat())
        if to_date:
            clauses.append("e.received_at < ?")
            params.append((to_date + timedelta(days=1)).astimezone(timezone.utc).isoformat())
    else:
        start = _period_start(period)
        if start:
            clauses.append("e.received_at >= ?")
            params.append(start)
    if device:
        clauses.append("e.device_type = ?")
        params.append(device)
    if method:
        clauses.append(
            "EXISTS (SELECT 1 FROM analytics_events registration_event "
            "WHERE registration_event.chel_id=e.chel_id "
            "AND registration_event.event_name='registration_completed' "
            "AND COALESCE(NULLIF(json_extract(registration_event.properties,'$.method'),''),"
            "registration_event.registration_method)=?)"
        )
        params.append(method)
    if source:
        clauses.append("(e.source = ? OR s.entry_source = ?)")
        params.extend([source, source])
    return (" WHERE " + " AND ".join(clauses)) if clauses else "", params


def _payment_date_bounds(period: str, date_from: str = "", date_to: str = "") -> tuple[str | None, str | None]:
    """Return UTC bounds matching the admin analytics period."""
    date_from = str(date_from or "").strip()
    date_to = str(date_to or "").strip()
    try:
        from_date = datetime.strptime(date_from, "%Y-%m-%d").replace(tzinfo=REPORT_TIMEZONE) if date_from else None
        to_date = datetime.strptime(date_to, "%Y-%m-%d").replace(tzinfo=REPORT_TIMEZONE) if date_to else None
    except ValueError as exc:
        raise ValueError("Дата должна быть указана в формате ГГГГ-ММ-ДД") from exc
    if from_date and to_date and from_date > to_date:
        raise ValueError("Дата начала периода не может быть позже даты окончания")
    if from_date or to_date:
        start = from_date.astimezone(timezone.utc).isoformat() if from_date else None
        end = (to_date + timedelta(days=1)).astimezone(timezone.utc).isoformat() if to_date else None
        return start, end
    return _period_start(period), None


def _current_examination_labels() -> dict[str, str]:
    """Use current catalog names in analytics, including historical events."""
    conn = None
    try:
        conn = sqlite3.connect(settings.database_path, timeout=5)
        return {
            str(row[0]): str(row[1])
            for row in conn.execute("SELECT id, name FROM examination_catalog").fetchall()
        }
    except sqlite3.Error:
        return {}
    finally:
        if conn is not None:
            conn.close()


def _payment_statistics(
    period: str, date_from: str = "", date_to: str = "", *,
    eligible_users: set[str] | None = None, at_exam_users: int = 0,
) -> dict:
    """Aggregate payment orders without removing hidden audit records."""
    start, end = _payment_date_bounds(period, date_from, date_to)
    clauses = ["po.chel_id NOT IN ('chel_legacy','chel_test_default')", "TRIM(COALESCE(up.company_inn,'')) <> ?"]
    params: list[Any] = [TEST_COMPANY_INN]
    if start:
        clauses.append("po.created_at >= ?")
        params.append(start)
    if end:
        clauses.append("po.created_at < ?")
        params.append(end)
    catalog_labels = _current_examination_labels()
    report = {
        "summary": {
            "attempts": 0, "users": 0, "succeeded": 0, "successful_users": 0,
            "conversion": 0.0, "revenue_kopecks": 0, "pending": 0,
            "unsuccessful": 0, "at_exam_users": int(at_exam_users), "test_attempts": 0,
            "consultation_attempts": 0, "consultations_succeeded": 0,
            "consultation_revenue_kopecks": 0,
        },
        "statuses": [], "types": [], "daily": [], "items": [], "recent": [],
    }
    main_conn = None
    try:
        main_conn = sqlite3.connect(settings.database_path, timeout=5)
        main_conn.row_factory = sqlite3.Row
        payment_columns = {
            str(row[1]) for row in main_conn.execute("PRAGMA table_info(payment_orders)").fetchall()
        }
        order_type_sql = "po.order_type" if "order_type" in payment_columns else "'examinations' AS order_type"
        rows = [dict(row) for row in main_conn.execute(
            """SELECT po.id,po.chel_id,po.status,po.amount_kopecks,po.items,po.paid,
               """ + order_type_sql + """,
               po.test,po.created_at,po.updated_at,po.paid_at,po.canceled_at
               FROM payment_orders po LEFT JOIN user_profile up ON up.chel_id=po.chel_id
               WHERE """ + " AND ".join(clauses) + " ORDER BY po.created_at DESC",
            params,
        ).fetchall()]
    except sqlite3.Error:
        return report
    finally:
        if main_conn is not None:
            main_conn.close()
    if eligible_users is not None:
        rows = [row for row in rows if str(row.get("chel_id", "")) in eligible_users]
    users = {str(row["chel_id"]) for row in rows}
    succeeded = [row for row in rows if row["status"] == "succeeded" and bool(row["paid"])]
    production_succeeded = [row for row in succeeded if not bool(row["test"])]
    consultation_rows = [row for row in rows if row.get("order_type") == "consultation"]
    consultation_succeeded = [
        row for row in consultation_rows
        if row["status"] == "succeeded" and bool(row["paid"])
    ]
    successful_users = {str(row["chel_id"]) for row in succeeded}
    pending_statuses = {"creating", "pending", "waiting_for_capture"}
    unsuccessful_statuses = {"canceled", "abandoned", "failed"}
    report["summary"].update({
        "attempts": len(rows), "users": len(users), "succeeded": len(succeeded),
        "successful_users": len(successful_users),
        "conversion": round(len(successful_users) / len(users) * 100, 1) if users else 0.0,
        "revenue_kopecks": sum(int(row["amount_kopecks"] or 0) for row in production_succeeded),
        "pending": sum(row["status"] in pending_statuses for row in rows),
        "unsuccessful": sum(row["status"] in unsuccessful_statuses for row in rows),
        "test_attempts": sum(bool(row["test"]) for row in rows),
        "consultation_attempts": len(consultation_rows),
        "consultations_succeeded": len(consultation_succeeded),
        "consultation_revenue_kopecks": sum(
            int(row["amount_kopecks"] or 0)
            for row in consultation_succeeded if not bool(row["test"])
        ),
    })
    status_labels = {
        "succeeded": "Оплачено", "pending": "Ожидает оплаты",
        "waiting_for_capture": "Подтверждается", "creating": "Создаётся",
        "canceled": "Отменено", "abandoned": "Не завершено", "failed": "Ошибка",
    }
    status_counts: dict[str, int] = defaultdict(int)
    daily: dict[str, dict] = {}
    item_counts: dict[str, dict] = {}
    for row in rows:
        status_counts[str(row["status"])] += 1
        day = str(row["created_at"] or "")[:10]
        aggregate = daily.setdefault(day, {"date": day, "attempts": 0, "succeeded": 0, "revenue_kopecks": 0})
        aggregate["attempts"] += 1
        if row in succeeded:
            aggregate["succeeded"] += 1
            if not bool(row["test"]):
                aggregate["revenue_kopecks"] += int(row["amount_kopecks"] or 0)
            try:
                products = json.loads(row["items"] or "[]")
            except (json.JSONDecodeError, TypeError):
                products = []
            for product in products if isinstance(products, list) else []:
                item_id = str(product.get("id", "")).strip()
                if not item_id:
                    continue
                historical_label = str(product.get("name", "")).strip()
                item = item_counts.setdefault(item_id, {
                    "id": item_id,
                    "label": catalog_labels.get(item_id)
                    or ("Архивный чекап (снят с продажи)" if item_id == "ferritin" else historical_label or item_id),
                    "purchases": 0, "revenue_kopecks": 0,
                })
                item["purchases"] += 1
                if not bool(row["test"]):
                    item["revenue_kopecks"] += int(product.get("price", 0) or 0) * 100
    report["statuses"] = [
        {"status": key, "label": status_labels.get(key, key), "orders": value,
         "percent": round(value / len(rows) * 100, 1) if rows else 0.0}
        for key, value in sorted(status_counts.items(), key=lambda item: (-item[1], item[0]))
    ]
    type_labels = {"examinations": "Дополнительные обследования", "consultation": "Консультации врача"}
    type_counts = Counter(str(row.get("order_type") or "examinations") for row in rows)
    report["types"] = [
        {"type": key, "label": type_labels.get(key, key), "orders": value,
         "percent": round(value / len(rows) * 100, 1) if rows else 0.0}
        for key, value in sorted(type_counts.items(), key=lambda item: (-item[1], item[0]))
    ]
    report["daily"] = [daily[key] for key in sorted(daily)]
    report["items"] = sorted(item_counts.values(), key=lambda item: (-item["purchases"], item["label"]))
    report["recent"] = [{
        "id": row["id"], "chel_id": row["chel_id"], "status": row["status"],
        "amount_kopecks": row["amount_kopecks"], "test": bool(row["test"]),
        "order_type": str(row.get("order_type") or "examinations"),
        "created_at": row["created_at"], "paid_at": row["paid_at"],
    } for row in rows[:25]]
    return report


def _driving_time_statistics(eligible_users: set[str]) -> dict:
    """Return current saved answers for users in the selected analytics cohort."""
    counts = Counter()
    main_conn = None
    try:
        main_conn = sqlite3.connect(settings.database_path, timeout=5)
        columns = {
            str(row[1])
            for row in main_conn.execute("PRAGMA table_info(user_profile)").fetchall()
        }
        if "driving_time" not in columns:
            raise sqlite3.OperationalError("user_profile.driving_time is not available")
        rows = main_conn.execute(
            "SELECT chel_id, driving_time FROM user_profile "
            "WHERE TRIM(COALESCE(driving_time,'')) <> '' "
            "AND chel_id NOT IN ('chel_legacy','chel_test_default') "
            "AND TRIM(COALESCE(company_inn,'')) <> ?",
            (TEST_COMPANY_INN,),
        ).fetchall()
        allowed = dict(DRIVING_TIME_ANSWERS)
        for chel_id, value in rows:
            normalized = str(value or "").strip()
            if str(chel_id) in eligible_users and normalized in allowed:
                counts[normalized] += 1
    except sqlite3.Error:
        pass
    finally:
        if main_conn is not None:
            main_conn.close()
    answered_users = sum(counts.values())
    return {
        "answered_users": answered_users,
        "answers": [
            {
                "value": value,
                "label": label,
                "users": counts[value],
                "percent": round(counts[value] / answered_users * 100, 1)
                if answered_users else 0.0,
            }
            for value, label in DRIVING_TIME_ANSWERS
        ],
    }


def _service_result_statistics(eligible_users: set[str]) -> dict:
    """Split the selected cohort by request and a tube linked to the account."""
    with connection() as analytics_conn:
        application_users = {
            str(row[0]) for row in analytics_conn.execute(
                "SELECT DISTINCT chel_id FROM analytics_events "
                "WHERE IS_STATS_USER(chel_id) = 1 "
                "AND event_name='examinations_selection_completed' "
                "AND CAST(COALESCE(json_extract(properties,'$.selected_count'),0) AS INTEGER) > 0"
            ).fetchall()
        }
        selection_rows = analytics_conn.execute(
            """SELECT rowid, chel_id, event_name, properties
            FROM analytics_events
            WHERE IS_STATS_USER(chel_id) = 1
              AND event_name IN ('examinations_selection_completed','examination_selection_confirmed')
            ORDER BY received_at, rowid"""
        ).fetchall()
    latest_selections: dict[str, dict] = {}
    parsed_selection_rows = []
    for row in selection_rows:
        try:
            properties = json.loads(row["properties"] or "{}")
        except (json.JSONDecodeError, TypeError):
            properties = {}
        item = {
            "chel_id": str(row["chel_id"] or ""),
            "event_name": str(row["event_name"] or ""),
            "properties": properties if isinstance(properties, dict) else {},
        }
        parsed_selection_rows.append(item)
        if item["event_name"] == "examinations_selection_completed":
            try:
                selected_count = int(item["properties"].get("selected_count") or 0)
            except (TypeError, ValueError):
                selected_count = 0
            if selected_count > 0:
                latest_selections[item["chel_id"]] = item
    selected_ids_by_user: dict[str, set[str]] = {
        chel_id: set() for chel_id in latest_selections
    }
    for item in parsed_selection_rows:
        if item["event_name"] != "examination_selection_confirmed":
            continue
        latest = latest_selections.get(item["chel_id"])
        if not latest:
            continue
        selection_id = str(latest["properties"].get("selection_id") or "")
        if not selection_id or str(item["properties"].get("selection_id") or "") != selection_id:
            continue
        exam_id = str(item["properties"].get("exam_id") or "").strip()
        if exam_id:
            selected_ids_by_user[item["chel_id"]].add(exam_id)
    tube_users: set[str] = set()
    catalog_prices: dict[str, int] = {}
    catalog_labels: dict[str, str] = {}
    result_estimates: dict[str, dict] = {}
    main_conn = None
    try:
        main_conn = sqlite3.connect(settings.database_path, timeout=5)
        profile_columns = {
            str(row[1])
            for row in main_conn.execute("PRAGMA table_info(user_profile)").fetchall()
        }
        if "tube_number" in profile_columns:
            tube_users = {
                str(row[0]) for row in main_conn.execute(
                    "SELECT chel_id FROM user_profile "
                    "WHERE TRIM(COALESCE(tube_number,'')) <> '' "
                    "AND chel_id NOT IN ('chel_legacy','chel_test_default') "
                    "AND TRIM(COALESCE(company_inn,'')) <> ?",
                    (TEST_COMPANY_INN,),
                ).fetchall()
            }
        existing_tables = {
            str(row[0]) for row in main_conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall()
        }
        if "examination_catalog" in existing_tables:
            for row in main_conn.execute(
                "SELECT id, name, price FROM examination_catalog"
            ).fetchall():
                exam_id = str(row[0])
                catalog_labels[exam_id] = str(row[1] or exam_id)
                catalog_prices[exam_id] = max(0, int(row[2] or 0))
        if "lab_result_value_estimates" in existing_tables:
            for row in main_conn.execute(
                "SELECT chel_id,status,estimated_amount,confidence,"
                "matched_exam_ids,ocr_document_count "
                "FROM lab_result_value_estimates"
            ).fetchall():
                try:
                    matched_exam_ids = json.loads(row[4] or "[]")
                except (json.JSONDecodeError, TypeError):
                    matched_exam_ids = []
                if not isinstance(matched_exam_ids, list):
                    matched_exam_ids = []
                result_estimates[str(row[0])] = {
                    "status": str(row[1] or ""),
                    "amount": max(0, int(row[2] or 0)),
                    "confidence": max(0.0, min(float(row[3] or 0), 1.0)),
                    "matched_exam_ids": matched_exam_ids,
                    "ocr_document_count": max(0, int(row[5] or 0)),
                }
    except sqlite3.Error:
        tube_users = set()
    finally:
        if main_conn is not None:
            main_conn.close()

    applications = application_users & eligible_users
    results = tube_users & eligible_users

    def amount_summary(users: set[str], *, from_results: bool) -> dict:
        if from_results:
            matched_by_user = {
                chel_id: {
                    str(exam_id) for exam_id in result_estimates.get(chel_id, {}).get("matched_exam_ids", [])
                    if str(exam_id) in catalog_prices
                }
                for chel_id in users
                if result_estimates.get(chel_id, {}).get("status") in {"ready", "partial"}
            }
            matched_by_user = {
                chel_id: exam_ids for chel_id, exam_ids in matched_by_user.items() if exam_ids
            }
            amounts = {
                chel_id: sum(catalog_prices[exam_id] for exam_id in exam_ids)
                for chel_id, exam_ids in matched_by_user.items()
            }
            confidences = [
                float(result_estimates[chel_id].get("confidence") or 0)
                for chel_id in amounts
            ]
            ocr_users = sum(
                int(result_estimates[chel_id].get("ocr_document_count") or 0) > 0
                for chel_id in amounts
            )
            exam_ids_by_user = matched_by_user
            summary = {
                "estimated_amount": sum(amounts.values()),
                "amount_kind": "estimated",
                "priced_users": len(amounts),
                "unpriced_users": len(users) - len(amounts),
                "average_confidence": round(sum(confidences) / len(confidences) * 100, 1)
                if confidences else 0.0,
                "ocr_users": ocr_users,
            }
        else:
            exam_ids_by_user = {
                chel_id: {
                    exam_id for exam_id in selected_ids_by_user.get(chel_id, set())
                    if exam_id in catalog_prices
                }
                for chel_id in users
            }
            exam_ids_by_user = {
                chel_id: exam_ids for chel_id, exam_ids in exam_ids_by_user.items() if exam_ids
            }
            amounts = {
                chel_id: sum(catalog_prices[exam_id] for exam_id in exam_ids)
                for chel_id, exam_ids in exam_ids_by_user.items()
            }
            summary = {
                "estimated_amount": sum(amounts.values()),
                "amount_kind": "current_price",
                "priced_users": len(amounts),
                "unpriced_users": len(users) - len(amounts),
                "average_confidence": 100.0 if amounts else 0.0,
                "ocr_users": 0,
            }
        exam_counts = Counter(
            exam_id for exam_ids in exam_ids_by_user.values() for exam_id in exam_ids
        )
        summary["breakdown"] = [
            {
                "exam_id": exam_id,
                "label": catalog_labels.get(exam_id, exam_id),
                "users": count,
                "price": catalog_prices.get(exam_id, 0),
                "amount": catalog_prices.get(exam_id, 0) * count,
            }
            for exam_id, count in sorted(
                exam_counts.items(),
                key=lambda item: (-item[1], catalog_labels.get(item[0], item[0])),
            )
        ]
        return summary

    application_and_results = applications & results
    results_without_application = results - applications
    application_without_results = applications - results
    groups = [
        {
            "key": "application_and_results",
            "label": "Оставили заявку и получили результаты",
            "users": len(application_and_results),
            "description": "Выбрали дополнительные услуги и привязали номер пробирки к аккаунту.",
            **amount_summary(application_and_results, from_results=True),
        },
        {
            "key": "results_without_application",
            "label": "Получили результаты без заявки",
            "users": len(results_without_application),
            "description": "Не выбирали дополнительные услуги, но привязали номер пробирки к аккаунту.",
            **amount_summary(results_without_application, from_results=True),
        },
        {
            "key": "application_without_results",
            "label": "Оставили заявку, но не получили результаты",
            "users": len(application_without_results),
            "description": "Выбрали дополнительные услуги, но ещё не привязали номер пробирки к аккаунту.",
            **amount_summary(application_without_results, from_results=False),
        },
    ]
    relevant_users = applications | results
    for group in groups:
        group["percent"] = round(group["users"] / len(relevant_users) * 100, 1) if relevant_users else 0.0
    return {
        "users": len(relevant_users),
        "applications": len(applications),
        "results": len(results),
        "groups": groups,
    }


def _tube_users_updated_in_period(
    period: str, date_from: str = "", date_to: str = "",
) -> set[str]:
    """Include linked tubes even when the user has not searched for documents."""
    date_from = str(date_from or "").strip()
    date_to = str(date_to or "").strip()
    try:
        from_date = datetime.strptime(date_from, "%Y-%m-%d").replace(tzinfo=REPORT_TIMEZONE) if date_from else None
        to_date = datetime.strptime(date_to, "%Y-%m-%d").replace(tzinfo=REPORT_TIMEZONE) if date_to else None
    except ValueError as exc:
        raise ValueError("Дата должна быть указана в формате ГГГГ-ММ-ДД") from exc
    if from_date and to_date and from_date > to_date:
        raise ValueError("Дата начала периода не может быть позже даты окончания")

    clauses = [
        "TRIM(COALESCE(tube_number,'')) <> ''",
        "chel_id NOT IN ('chel_legacy','chel_test_default')",
        "TRIM(COALESCE(company_inn,'')) <> ?",
    ]
    params: list = [TEST_COMPANY_INN]
    main_conn = None
    try:
        main_conn = sqlite3.connect(settings.database_path, timeout=5)
        columns = {
            str(row[1]) for row in main_conn.execute(
                "PRAGMA table_info(user_profile)"
            ).fetchall()
        }
        if "tube_number" not in columns:
            return set()
        linked_at_column = "tube_linked_at" if "tube_linked_at" in columns else "updated_at"
        if from_date or to_date:
            if linked_at_column not in columns:
                return set()
            if from_date:
                clauses.append(f"{linked_at_column} >= ?")
                params.append(from_date.astimezone(timezone.utc).isoformat())
            if to_date:
                clauses.append(f"{linked_at_column} < ?")
                params.append((to_date + timedelta(days=1)).astimezone(timezone.utc).isoformat())
        elif period != "all":
            if linked_at_column not in columns:
                return set()
            clauses.append(f"{linked_at_column} >= ?")
            params.append(_period_start(period))
        return {
            str(row[0]) for row in main_conn.execute(
                "SELECT chel_id FROM user_profile WHERE " + " AND ".join(clauses),
                params,
            ).fetchall()
        }
    except sqlite3.Error:
        return set()
    finally:
        if main_conn is not None:
            main_conn.close()


def _cache_report_result(cache_key: tuple, result: dict) -> dict:
    now = time.monotonic()
    with _report_cache_lock:
        if len(_report_cache) >= 64:
            expired = [key for key, value in _report_cache.items() if value[0] <= now]
            for key in expired:
                _report_cache.pop(key, None)
            if len(_report_cache) >= 64:
                oldest = min(_report_cache, key=lambda key: _report_cache[key][0])
                _report_cache.pop(oldest, None)
        _report_cache[cache_key] = (
            now + REPORT_CACHE_SECONDS, copy.deepcopy(result),
        )
        _report_failures.pop(cache_key, None)
    return result


def _build_report_in_background(cache_key: tuple, builder) -> None:
    started_at = time.monotonic()
    report_name = str(cache_key[0] or "analytics")
    report_variant = (
        f" flow={cache_key[-1]}" if report_name == "metric2" else ""
    )
    try:
        _cache_report_result(cache_key, builder())
        print(
            f"[analytics] {report_name}{report_variant} built in "
            f"{time.monotonic() - started_at:.2f}s",
            flush=True,
        )
    except Exception as exc:  # reported to the polling admin request
        print(
            f"[analytics] {report_name}{report_variant} failed after "
            f"{time.monotonic() - started_at:.2f}s: "
            f"{exc.__class__.__name__}: {str(exc)[:500]}",
            flush=True,
        )
        with _report_cache_lock:
            _report_failures[cache_key] = (
                time.monotonic() + 30,
                f"{exc.__class__.__name__}: {str(exc)[:500]}",
            )
    finally:
        with _report_cache_lock:
            _report_builds.discard(cache_key)


def _cached_report(
    cache_name: str, arguments: tuple, builder, *, background: bool = False,
) -> dict:
    """Cache expensive read-only aggregates for a few seconds.

    A manual refresh and tab switches can otherwise launch the same full
    SQLite aggregation several times in quick succession.
    A deep copy prevents API handlers from mutating the cached payload.
    """
    cache_key = (cache_name, str(settings.analytics_database_path), *arguments)
    now = time.monotonic()
    with _report_cache_lock:
        cached = _report_cache.get(cache_key)
        if cached and cached[0] > now:
            return copy.deepcopy(cached[1])
        failure = _report_failures.get(cache_key)
        if failure and failure[0] > now:
            _report_failures.pop(cache_key, None)
            raise ReportBuildFailed(failure[1])
        if failure:
            _report_failures.pop(cache_key, None)
        if background:
            if cache_key not in _report_builds:
                _report_builds.add(cache_key)
                threading.Thread(
                    target=_build_report_in_background,
                    args=(cache_key, builder),
                    name=f"analytics-{cache_name}", daemon=True,
                ).start()
            raise ReportBuilding("Отчёт рассчитывается")

    # Do not keep the global cache mutex while SQLite and Python build the
    # report. Analytics and Metric 2.0 are independent reports; serialising
    # their cache misses made the second HTTP request wait for the entire
    # first calculation and could push it beyond the reverse-proxy timeout.
    result = builder()

    now = time.monotonic()
    with _report_cache_lock:
        # Another request may have populated the same key while this report
        # was being built. Prefer the already published value in that case.
        cached = _report_cache.get(cache_key)
        if cached and cached[0] > now:
            return copy.deepcopy(cached[1])
    return _cache_report_result(cache_key, result)


def _analytics_filter_options_uncached() -> dict:
    """Build dashboard filters from sessions instead of scanning every event.

    ``analytics_events`` is by far the largest table in production.  The old
    queries read it once for devices and again for registration methods for
    every report/flow.  A session already stores the final values needed by
    these filters, so one pass over the much smaller sessions table is enough.
    """
    devices: set[str] = set()
    methods: set[str] = set()
    sources: set[str] = set()
    with connection() as conn:
        for row in conn.execute(
            """SELECT device_type,registration_method,entry_source
               FROM analytics_sessions
               WHERE IS_STATS_USER(chel_id) = 1"""
        ):
            device = str(row["device_type"] or "").strip()
            method = str(row["registration_method"] or "").strip()
            source = str(row["entry_source"] or "").strip()
            if device:
                devices.add(device)
            if method in REGISTRATION_METHODS:
                methods.add(method)
            if source:
                sources.add(source)
    return {
        "devices": sorted(devices),
        "methods": sorted(methods),
        "sources": sorted(sources)[:100],
    }


def _analytics_filter_options() -> dict:
    return _cached_report(
        "analytics_filter_options", (), _analytics_filter_options_uncached,
    )


def _admin_report_uncached(
    period: str = "30", device: str = "", method: str = "", source: str = "",
    recent_page: int = 1, recent_limit: int = 25,
    date_from: str = "", date_to: str = "",
) -> dict:
    recent_page = max(1, int(recent_page))
    recent_limit = max(10, min(int(recent_limit), 100))
    where, params = _filters(period, device, method, source, date_from, date_to)
    join = " FROM analytics_events e LEFT JOIN analytics_sessions s ON s.session_id=e.session_id "
    filter_options = _analytics_filter_options()
    with connection() as conn:
        totals = conn.execute(
            "SELECT COUNT(DISTINCT e.chel_id) total_users, "
            "COUNT(DISTINCT e.session_id) total_sessions, COUNT(*) total_events, "
            "COUNT(DISTINCT CASE WHEN e.event_name='registration_completed' "
            "THEN e.chel_id END) registered_users" + join + where,
            params,
        ).fetchone()
        total_users = int(totals["total_users"] or 0)
        total_sessions = int(totals["total_sessions"] or 0)
        total_events = int(totals["total_events"] or 0)
        registered_users = int(totals["registered_users"] or 0)

        funnel_event_names = [event_name for event_name, _ in FUNNEL_STEPS]
        funnel_placeholders = ",".join("?" for _ in funnel_event_names)
        funnel_extra = (" AND " if where else " WHERE ") + (
            f"e.event_name IN ({funnel_placeholders})"
        )
        funnel_counts = {
            str(row["event_name"]): int(row["users"] or 0)
            for row in conn.execute(
                "SELECT e.event_name, COUNT(DISTINCT e.chel_id) users" +
                join + where + funnel_extra + " GROUP BY e.event_name",
                [*params, *funnel_event_names],
            ).fetchall()
        }

        def breakdown(event_name: str) -> list[dict]:
            items = []
            for key, label, detail_event, property_name, property_value in FUNNEL_BREAKDOWNS.get(event_name, []):
                detail_where = where + (" AND " if where else " WHERE ") + "e.event_name = ?"
                detail_params = [*params, detail_event]
                if property_name:
                    if property_name == "method":
                        detail_where += " AND COALESCE(NULLIF(json_extract(e.properties,'$.method'),''),e.registration_method) = ?"
                    else:
                        detail_where += f" AND json_extract(e.properties,'$.{property_name}') = ?"
                    detail_params.append(property_value)
                row = conn.execute(
                    "SELECT COUNT(DISTINCT e.chel_id) users, COUNT(*) events" + join + detail_where,
                    detail_params,
                ).fetchone()
                items.append({"key": key, "label": label, "users": int(row[0] or 0), "events": int(row[1] or 0)})
            return items

        funnel, previous, first = [], None, None
        for event_name, label in FUNNEL_STEPS:
            count = funnel_counts.get(event_name, 0)
            if first is None:
                first = count
            funnel.append({
                "event_name": event_name, "label": label, "users": count,
                "from_previous": round(count / previous * 100, 1) if previous else (100.0 if count else 0.0),
                "from_start": round(count / first * 100, 1) if first else 0.0,
                "dropoff": max(0, (previous or count) - count),
                "details": breakdown(event_name),
            })
            previous = count

        def grouped(column: str, event_name: str = "") -> list[dict]:
            extra, grouped_params = "", list(params)
            if event_name:
                extra = (" AND " if where else " WHERE ") + "e.event_name = ?"
                grouped_params.append(event_name)
            rows = conn.execute(
                f"SELECT COALESCE(NULLIF({column},''),'Не указано') label, "
                f"COUNT(DISTINCT e.chel_id) users, COUNT(*) events{join}{where}{extra} "
                "GROUP BY label ORDER BY users DESC LIMIT 30", grouped_params,
            ).fetchall()
            return [dict(row) for row in rows]

        question_extra = (" AND " if where else " WHERE ") + "e.event_name IN ('question_viewed','question_answered','question_skipped','question_back','question_validation_error')"
        question_rows = conn.execute(
            """SELECT e.step_key,
             COUNT(DISTINCT CASE WHEN e.event_name='question_viewed' THEN e.chel_id END) viewed,
             COUNT(DISTINCT CASE WHEN e.event_name='question_answered' THEN e.chel_id END) answered,
             COUNT(DISTINCT CASE WHEN e.event_name='question_skipped' THEN e.chel_id END) skipped,
             COUNT(CASE WHEN e.event_name='question_back' THEN 1 END) back_count,
             COUNT(CASE WHEN e.event_name='question_validation_error' THEN 1 END) validation_errors,
             CAST(AVG(CASE WHEN e.event_name IN ('question_answered','question_skipped') THEN e.duration_ms END) AS INTEGER) avg_duration_ms
             """ + join + where + question_extra + " GROUP BY e.step_key", params,
        ).fetchall()
        questions = []
        for row in question_rows:
            item = dict(row)
            item["label"] = QUESTION_LABELS.get(item["step_key"], item["step_key"] or "Неизвестный вопрос")
            item["conversion"] = round(item["answered"] / item["viewed"] * 100, 1) if item["viewed"] else 0.0
            questions.append(item)
        questions.sort(key=lambda item: list(QUESTION_LABELS).index(item["step_key"]) if item["step_key"] in QUESTION_LABELS else 999)

        daily = [dict(row) for row in conn.execute(
            "SELECT SUBSTR(e.received_at,1,10) date, COUNT(DISTINCT e.chel_id) users, "
            "COUNT(DISTINCT e.session_id) sessions, COUNT(*) events" + join + where +
            " GROUP BY date ORDER BY date", params,
        ).fetchall()]
        error_extra = (" AND " if where else " WHERE ") + "(e.event_name LIKE '%_error' OR e.event_name='api_error')"
        errors = [dict(row) for row in conn.execute(
            "SELECT e.event_name label, COUNT(*) events, COUNT(DISTINCT e.chel_id) users" +
            join + where + error_extra + " GROUP BY e.event_name ORDER BY events DESC", params,
        ).fetchall()]
        recent_total = total_events
        recent_pages = max(1, (recent_total + recent_limit - 1) // recent_limit)
        recent_page = min(recent_page, recent_pages)
        recent_offset = (recent_page - 1) * recent_limit
        recent = []
        for row in conn.execute(
            "SELECT e.received_at, e.event_name, e.chel_id, e.session_id, e.screen, e.step_key, "
            "e.device_type, e.browser, e.properties, e.is_server" + join + where +
            " ORDER BY e.received_at DESC LIMIT ? OFFSET ?", [*params, recent_limit, recent_offset],
        ).fetchall():
            item = dict(row)
            try:
                item["properties"] = json.loads(item["properties"] or "{}")
            except json.JSONDecodeError:
                item["properties"] = {}
            recent.append(item)
        registrations = grouped("COALESCE(NULLIF(json_extract(e.properties,'$.method'),''),e.registration_method)", "registration_completed")
        devices = grouped("e.device_type")
        operating_systems = grouped("e.operating_system")
        browsers = grouped("e.browser")
        sources = grouped("COALESCE(NULLIF(e.source,''),s.entry_source)")
        eligible_users = {
            str(row[0]) for row in conn.execute(
                "SELECT DISTINCT e.chel_id" + join + where, params,
            ).fetchall()
        }
        driving_time = _driving_time_statistics(eligible_users)
        payment_eligible_users = None
        if device or method or source:
            payment_eligible_users = {
                str(row[0]) for row in conn.execute(
                    "SELECT DISTINCT e.chel_id" + join + where, params,
                ).fetchall()
            }
        at_exam_extra = (" AND " if where else " WHERE ") + (
            "e.event_name='payment_method_selected' "
            "AND json_extract(e.properties,'$.method')='at_exam'"
        )
        at_exam_users = int(conn.execute(
            "SELECT COUNT(DISTINCT e.chel_id)" + join + where + at_exam_extra, params,
        ).fetchone()[0] or 0)
        payments = _payment_statistics(
            period, date_from, date_to,
            eligible_users=payment_eligible_users, at_exam_users=at_exam_users,
        )
        selection_extra = (" AND " if where else " WHERE ") + (
            "e.event_name IN ('examinations_selection_completed','examination_selection_confirmed')"
        )
        selection_rows = conn.execute(
            "SELECT e.rowid event_order, e.event_id, e.chel_id, e.event_name, e.received_at, e.properties" +
            join + where + selection_extra + " ORDER BY e.received_at, e.rowid",
            params,
        ).fetchall()
        parsed_selection_rows = []
        latest_selections = {}
        for row in selection_rows:
            item = dict(row)
            try:
                item["properties"] = json.loads(item["properties"] or "{}")
            except json.JSONDecodeError:
                item["properties"] = {}
            parsed_selection_rows.append(item)
            if item["event_name"] != "examinations_selection_completed":
                continue
            selection_id = str(item["properties"].get("selection_id", "")).strip()
            if not selection_id:
                continue
            latest_selections[item["chel_id"]] = item

        selected_by_user = {chel_id: {} for chel_id in latest_selections}
        for item in parsed_selection_rows:
            if item["event_name"] != "examination_selection_confirmed":
                continue
            latest = latest_selections.get(item["chel_id"])
            if not latest:
                continue
            properties = item["properties"]
            if properties.get("selection_id") != latest["properties"].get("selection_id"):
                continue
            exam_id = str(properties.get("exam_id", "")).strip()
            if not exam_id:
                continue
            selected_by_user[item["chel_id"]][exam_id] = (
                str(properties.get("exam_name", "")).strip() or exam_id
            )

        completed_selection_users = len(latest_selections)
        users_with_selection = sum(bool(items) for items in selected_by_user.values())
        catalog_labels = _current_examination_labels()
        examination_counts = {}
        for items in selected_by_user.values():
            for exam_id, exam_name in items.items():
                aggregate = examination_counts.setdefault(
                    exam_id, {
                        "exam_id": exam_id,
                        "label": catalog_labels.get(exam_id)
                        or ("Архивный чекап (снят с продажи)" if exam_id == "ferritin" else exam_name),
                        "users": 0,
                    },
                )
                aggregate["users"] += 1
        examinations = []
        for item in examination_counts.values():
            item["percent_of_selectors"] = round(
                item["users"] / users_with_selection * 100, 1,
            ) if users_with_selection else 0.0
            item["percent_of_completed"] = round(
                item["users"] / completed_selection_users * 100, 1,
            ) if completed_selection_users else 0.0
            examinations.append(item)
        examinations.sort(key=lambda item: (-item["users"], item["label"].lower()))
        examination_summary = {
            "completed_users": completed_selection_users,
            "users_with_selection": users_with_selection,
            "selected_items": sum(item["users"] for item in examinations),
        }
    return {
        "generated_at": _now(), "period": period, "date_from": date_from, "date_to": date_to,
        "summary": {"users": registered_users, "visitors": total_users, "sessions": total_sessions, "events": total_events},
        "funnel": funnel, "daily": daily, "questions": questions,
        "driving_time": driving_time,
        "registrations": registrations, "devices": devices,
        "operating_systems": operating_systems, "browsers": browsers,
        "sources": sources, "examinations": examinations,
        "examination_summary": examination_summary,
        "payments": payments,
        "errors": errors, "recent": recent,
        "recent_pagination": {
            "page": recent_page, "limit": recent_limit, "total": recent_total,
            "pages": recent_pages,
        },
        "filter_options": filter_options,
        "privacy": "В аналитических событиях не сохраняются медицинские ответы, сообщения, телефоны и номера пробирок.",
    }


def admin_report(
    period: str = "30", device: str = "", method: str = "", source: str = "",
    recent_page: int = 1, recent_limit: int = 25,
    date_from: str = "", date_to: str = "", *, background: bool = False,
) -> dict:
    arguments = (
        str(period), str(device), str(method), str(source), int(recent_page),
        int(recent_limit), str(date_from), str(date_to),
    )
    return _cached_report(
        "admin", arguments,
        lambda: _admin_report_uncached(
            period, device, method, source, recent_page, recent_limit,
            date_from, date_to,
        ), background=background,
    )


def _service_result_report_uncached(
    period: str = "30", date_from: str = "", date_to: str = "",
    date_basis: str = "any",
) -> dict:
    """Return the request/result groups for their own date-filtered panel."""
    date_basis = str(date_basis or "any").strip().lower()
    if date_basis not in {"any", "application", "result"}:
        raise ValueError("Неизвестный вариант фильтра даты")
    where, params = _filters(period, "", "", "", date_from, date_to)
    join = " FROM analytics_events e LEFT JOIN analytics_sessions s ON s.session_id=e.session_id "
    application_condition = (
        "(e.event_name='examinations_selection_completed' AND "
        "CAST(COALESCE(json_extract(e.properties,'$.selected_count'),0) AS INTEGER) > 0)"
    )
    result_condition = "e.event_name IN ('tube_linked','lab_results_found')"
    tube_link_condition = "e.event_name='tube_linked'"
    date_conditions = {
        "any": f"({result_condition} OR {application_condition})",
        "application": application_condition,
        "result": tube_link_condition,
    }
    qualifying = (" AND " if where else " WHERE ") + date_conditions[date_basis]
    with connection() as conn:
        eligible_users = {
            str(row[0]) for row in conn.execute(
                "SELECT DISTINCT e.chel_id" + join + where + qualifying, params,
            ).fetchall()
        }
    if date_basis in {"any", "result"}:
        eligible_users.update(
            _tube_users_updated_in_period(period, date_from, date_to)
        )
    report = _service_result_statistics(eligible_users)
    report.update({
        "generated_at": _now(), "period": period,
        "date_from": date_from, "date_to": date_to, "date_basis": date_basis,
    })
    return report


def service_result_report(
    period: str = "30", date_from: str = "", date_to: str = "",
    date_basis: str = "any", *,
    background: bool = False,
) -> dict:
    arguments = (str(period), str(date_from), str(date_to), str(date_basis))
    return _cached_report(
        "service_results", arguments,
        lambda: _service_result_report_uncached(
            period, date_from, date_to, date_basis,
        ),
        background=background,
    )


def _metric2_report_uncached(
    period: str = "30", device: str = "", method: str = "", source: str = "",
    date_from: str = "", date_to: str = "", flow: str = "standard",
) -> dict:
    """Return unique-user onboarding paths without storing questionnaire answers.

    Screen reach counts every user once, while the final route is derived from
    the latest decision on each screen and falls back to a loop-erased path.
    For example, ``A -> B -> C -> B -> D`` becomes ``A -> B -> D``.  This keeps
    the fact that C was visited, but prevents a return to B from creating the
    false incomplete edge ``C -> D``.
    """
    flow = str(flow or "standard").strip().lower()
    if flow not in {"standard", "result", "experiment", "marketer_b", "marketer_c", "reoffer", "masterclass"}:
        raise ValueError("Неизвестная ветка Метрики 2.0")
    screen_flow = flow if flow in {"result", "reoffer", "masterclass"} else "standard"
    expected_context = (
        "result" if flow == "result"
        else "reoffer" if flow == "reoffer"
        else "masterclass" if flow == "masterclass"
        else "onboarding"
    )
    where, params = _filters(period, device, method, source, date_from, date_to)
    masterclass_ids = sorted(_masterclass_cohort_chel_ids())
    if flow in {"experiment", "marketer_b", "marketer_c"}:
        cohort_ids = sorted(
            _marketer_variant_cohort_chel_ids(flow[-1])
            if flow in {"marketer_b", "marketer_c"}
            else _experiment_cohort_chel_ids("marketer")
        )
        if cohort_ids:
            where += " AND e.chel_id IN (" + ",".join("?" for _ in cohort_ids) + ")"
            params.extend(cohort_ids)
        else:
            where += " AND 0"
        if masterclass_ids:
            where += " AND e.chel_id NOT IN (" + ",".join("?" for _ in masterclass_ids) + ")"
            params.extend(masterclass_ids)
    elif flow == "standard":
        cohort_ids = sorted(_experiment_cohort_chel_ids("marketer"))
        if cohort_ids:
            where += " AND e.chel_id NOT IN (" + ",".join("?" for _ in cohort_ids) + ")"
            params.extend(cohort_ids)
        if masterclass_ids:
            where += " AND e.chel_id NOT IN (" + ",".join("?" for _ in masterclass_ids) + ")"
            params.extend(masterclass_ids)
    elif flow == "masterclass":
        if masterclass_ids:
            where += " AND e.chel_id IN (" + ",".join("?" for _ in masterclass_ids) + ")"
            params.extend(masterclass_ids)
        else:
            where += " AND 0"
    join = " FROM analytics_events e LEFT JOIN analytics_sessions s ON s.session_id=e.session_id "
    definitions = [
        definition for definition in _metric2_screen_definitions()
        if (
            definition.get("flow") or "standard"
        ) == screen_flow
    ]
    if flow in {"experiment", "marketer_b", "marketer_c"}:
        definitions = json.loads(json.dumps(definitions, ensure_ascii=False))
        for definition in definitions:
            if definition["id"] == "exam_selection":
                definition.update({
                    "kind": "exam_selection_marketer",
                    "title": "Выбор анализов маркетолога",
                    "description": "Основной рекомендованный чек-ап выбран и раскрыт, ещё два показаны сразу, остальные открываются по кнопке.",
                })
                definition["actions"] = [
                    {"id": "toggle_package", "label": "Добавили или убрали чек-ап", "interaction": True, "legacy": []},
                    {"id": "show_all", "label": "Открыли все чек-апы", "interaction": True, "legacy": []},
                    {"id": "hide_all", "label": "Скрыли остальные чек-апы", "interaction": True, "legacy": []},
                    {"id": "open_results_preview", "label": "Что вы получите", "target": "exam_results_preview", "interaction": True, "legacy": [_metric2_spec("exam_results_preview_viewed")]},
                    {"id": "back", "label": "Назад", "target": "question_notes", "legacy": []},
                    {"id": "continue", "label": "Добавить к медосмотру", "target": "payment", "legacy": [_metric2_spec("examinations_selection_completed", min_selected_count=1)]},
                    {"id": "decline", "label": "Продолжить без обследований", "target": "exam_objection", "legacy": []},
                ]
            elif definition["id"] == "exam_objection":
                definition.update({
                    "kind": "exam_objection_marketer",
                    "title": "Удержание после отказа",
                    "description": "Повторно объясняет ценность расшифровки и скидки перед окончательным отказом.",
                })
        if flow == "marketer_c":
            for definition in definitions:
                if definition["id"] == "question_notes":
                    for action in definition.get("actions", []):
                        if action.get("id") in {"answer", "skip"}:
                            action["target"] = "questionnaire_processing"
                elif definition["id"] == "exam_selection":
                    definition.update({
                        "kind": "exam_selection_marketer_c",
                        "title": "Анализы к медосмотру",
                        "description": "Персональный выбор после экрана результатов анкеты. Карточки управляются отдельными чекбоксами.",
                    })
                    for action in definition.get("actions", []):
                        if action.get("id") == "back":
                            action["target"] = "questionnaire_results"
            processing_screen = {
                "id": "questionnaire_processing",
                "title": "Подготовка рекомендаций",
                "stage": "Анкета · обработка",
                "kind": "questionnaire_processing_c",
                "description": "Четыре шага сопоставления ответов с методикой и составом медосмотра.",
                "actions": [
                    {"id": "automatic", "label": "Рекомендации сформированы", "target": "questionnaire_results", "legacy": []},
                ],
            }
            result_screen = {
                "id": "questionnaire_results",
                "title": "Рекомендации по ответам",
                "stage": "Анкета · рекомендации",
                "kind": "questionnaire_results_c",
                "description": "Сопоставление стандартного медосмотра с дополнительными показателями по одному или двум приоритетным сигналам.",
                "actions": [
                    {"id": "continue", "label": "Добавить к медосмотру", "target": "exam_selection", "legacy": []},
                    {"id": "decline", "label": "Завершить без дополнительных анализов", "target": "exam_objection", "legacy": []},
                ],
            }
            exam_index = next(
                index for index, definition in enumerate(definitions)
                if definition["id"] == "exam_selection"
            )
            definitions[exam_index:exam_index] = [processing_screen, result_screen]
    relevant_events = {"onboarding_screen_viewed", "onboarding_screen_action"}
    for definition in definitions:
        relevant_events.update(
            spec["event"] for spec in definition.get("legacy_reach", [])
        )
        for action in definition.get("actions", []):
            relevant_events.update(spec["event"] for spec in action.get("legacy", []))
    if flow == "reoffer":
        relevant_events.add("checkup_reoffer_candidate")
    if flow == "masterclass":
        relevant_events.add("psychology_conversation_reset")
    relevant_events = sorted(relevant_events)
    event_filter = " AND e.event_name IN (" + ",".join("?" for _ in relevant_events) + ")"
    filter_options = _analytics_filter_options()
    with connection() as conn:
        rows = conn.execute(
            "SELECT e.rowid event_order, e.event_name, e.chel_id, e.session_id, "
            "e.properties, e.client_at, e.received_at" + join + where + event_filter +
            " ORDER BY e.chel_id, COALESCE(NULLIF(e.client_at,''),e.received_at), "
            "e.received_at, e.rowid",
            [*params, *relevant_events],
        ).fetchall()
        parsed_rows = []
        for row in rows:
            try:
                properties = json.loads(row["properties"] or "{}")
            except (json.JSONDecodeError, TypeError):
                properties = {}
            parsed_rows.append({
                "event": str(row["event_name"] or ""),
                "chel_id": str(row["chel_id"] or ""),
                "session_id": str(row["session_id"] or ""),
                "properties": properties if isinstance(properties, dict) else {},
                "client_at": str(row["client_at"] or ""),
                "received_at": str(row["received_at"] or ""),
                "event_order": int(row["event_order"] or 0),
            })

        def matches(row: dict, spec: dict) -> bool:
            if row["event"] != spec.get("event"):
                return False
            for key, value in spec.get("properties", {}).items():
                if key == "min_selected_count":
                    try:
                        if int(row["properties"].get("selected_count", 0)) < int(value):
                            return False
                    except (TypeError, ValueError):
                        return False
                    continue
                if str(row["properties"].get(key, "")) != str(value):
                    return False
            return True

        rows_by_event: dict[str, list[dict]] = defaultdict(list)
        for row in parsed_rows:
            rows_by_event[row["event"]].append(row)

        def users_for(specs: list[dict]) -> set[str]:
            users: set[str] = set()
            for spec in specs:
                for row in rows_by_event.get(str(spec.get("event") or ""), []):
                    if row["chel_id"] and matches(row, spec):
                        users.add(row["chel_id"])
            return users

        definition_by_id = {definition["id"]: definition for definition in definitions}
        legacy_reach_by_event: dict[str, list[tuple[str, dict]]] = defaultdict(list)
        for definition in definitions:
            for spec in definition.get("legacy_reach", []):
                legacy_reach_by_event[str(spec.get("event") or "")].append(
                    (definition["id"], spec)
                )
        generic_paths: dict[str, list[tuple[tuple, str, str]]] = defaultdict(list)
        legacy_paths: dict[str, list[tuple[tuple, str]]] = defaultdict(list)
        for row in parsed_rows:
            chel_id = row["chel_id"]
            if not chel_id:
                continue
            order_key = (
                row["client_at"] or row["received_at"],
                row["received_at"], row["event_order"],
            )
            properties = row["properties"]
            if (
                row["event"] == "onboarding_screen_viewed"
                and properties.get("context") == expected_context
                and properties.get("screen") in definition_by_id
            ):
                previous_screen = str(properties.get("previous_screen") or "")
                if previous_screen not in definition_by_id:
                    previous_screen = ""
                generic_paths[chel_id].append(
                    (order_key, properties["screen"], previous_screen)
                )
                continue
            for screen_id, spec in legacy_reach_by_event.get(row["event"], []):
                if matches(row, spec):
                    legacy_paths[chel_id].append((order_key, screen_id))

        # Modern tracking is authoritative for a user. Legacy reach events are
        # used only for older users who have no generic screen-view events.
        reached_screens_by_user: dict[str, set[str]] = defaultdict(set)
        canonical_paths: dict[str, list[str]] = {}
        for chel_id in set(generic_paths) | set(legacy_paths):
            modern_path = generic_paths.get(chel_id, [])
            raw_path = modern_path or [
                (order_key, screen_id, "")
                for order_key, screen_id in legacy_paths.get(chel_id, [])
            ]
            path: list[str] = []
            seen_reach: set[str] = set()
            for _, screen_id, previous_screen in sorted(raw_path, key=lambda item: item[0]):
                # ``previous_screen`` is written atomically with the target
                # screen view.  It repairs the route when a visible return
                # screen was not separately emitted (for example closing a
                # modal that reveals the registration screen underneath).
                if (
                    previous_screen
                    and previous_screen != screen_id
                    and previous_screen in seen_reach
                    and (not path or path[-1] != previous_screen)
                ):
                    if previous_screen in path:
                        path = path[:path.index(previous_screen) + 1]
                    else:
                        path.append(previous_screen)
                seen_reach.add(screen_id)
                if path and path[-1] == screen_id:
                    continue
                if screen_id in path:
                    path = path[:path.index(screen_id) + 1]
                else:
                    path.append(screen_id)
            root_screen = next(
                (screen_id for screen_id in path if definition_by_id[screen_id].get("root")),
                "",
            )
            if not root_screen:
                continue
            canonical_paths[chel_id] = path[path.index(root_screen):]
            reached_screens_by_user[chel_id] = seen_reach

        start_cohort = set(canonical_paths)
        screen_users: dict[str, set[str]] = {
            definition["id"]: {
                chel_id for chel_id in canonical_paths
                if definition["id"] in reached_screens_by_user.get(chel_id, set())
            }
            for definition in definitions
        }
        observed_edge_users: dict[tuple[str, str], set[str]] = defaultdict(set)
        for chel_id, path in canonical_paths.items():
            for source_id, target_id in zip(path, path[1:]):
                observed_edge_users[(source_id, target_id)].add(chel_id)
        # Loop erasure intentionally removes ordinary returns.  Explicit
        # questionnaire branches can opt in to retaining their observed
        # entry and return edges so their two-way result remains inspectable.
        for chel_id, items in generic_paths.items():
            ordered_screens = [item[1] for item in sorted(items, key=lambda item: item[0])]
            for source_id, target_id in zip(ordered_screens, ordered_screens[1:]):
                source = definition_by_id.get(source_id, {})
                target = definition_by_id.get(target_id, {})
                if source.get("preserve_observed_edges") or target.get("preserve_observed_edges"):
                    observed_edge_users[(source_id, target_id)].add(chel_id)

        # A screen view describes what happened at some point in the journey,
        # while an action describes the user's decision. Build route edges from
        # the latest decision made after the latest visit to that screen. This
        # prevents an earlier trip to an objection screen from replacing a later
        # successful Continue decision in the final route.
        latest_screen_entry: dict[tuple[str, str], tuple] = {}
        for chel_id, items in generic_paths.items():
            for order_key, screen_id, _ in items:
                key = (screen_id, chel_id)
                if key not in latest_screen_entry or order_key >= latest_screen_entry[key]:
                    latest_screen_entry[key] = order_key
        for chel_id, items in legacy_paths.items():
            if generic_paths.get(chel_id):
                continue
            for order_key, screen_id in items:
                key = (screen_id, chel_id)
                if key not in latest_screen_entry or order_key >= latest_screen_entry[key]:
                    latest_screen_entry[key] = order_key

        final_group_action: dict[tuple[str, str, str], tuple[tuple, str]] = {}
        for definition in definitions:
            screen_id = definition["id"]
            for action in definition.get("actions", []):
                if (action.get("target") or action.get("terminal_outcome")) and not action.get("interaction"):
                    group_id = "final_transition"
                elif action.get("exclusive_group"):
                    group_id = f"choice:{action['exclusive_group']}"
                else:
                    continue
                generic = _metric2_spec(
                    "onboarding_screen_action", screen=screen_id,
                    action=action["id"], context=definition.get("flow", "onboarding"),
                )
                for spec in [generic, *action.get("legacy", [])]:
                    for row in rows_by_event.get(str(spec.get("event") or ""), []):
                        chel_id = row["chel_id"]
                        if not chel_id or chel_id not in canonical_paths or not matches(row, spec):
                            continue
                        screen_users[screen_id].add(chel_id)
                        order_key = (
                            row["client_at"] or row["received_at"],
                            row["received_at"], row["event_order"],
                        )
                        key = (screen_id, group_id, chel_id)
                        current = final_group_action.get(key)
                        if current is None or order_key >= current[0]:
                            final_group_action[key] = (order_key, action["id"])

        # A successful YooKassa webhook is the authoritative payment outcome.
        # The customer is not required to return from the provider to our
        # return_url, so a browser-only ``payment_success_viewed`` counter loses
        # valid payments. Enrich the route from paid examination orders and only
        # attach the outcome to users whose final choice was online payment.
        exam_payment_outcomes: dict[str, tuple[str, str]] = {}
        if flow in ("standard", "experiment", "reoffer"):
            main_conn = None
            try:
                payment_start, payment_end = _payment_date_bounds(
                    period, date_from, date_to,
                )
                main_conn = sqlite3.connect(settings.database_path, timeout=5)
                payment_columns = {
                    str(row[1])
                    for row in main_conn.execute(
                        "PRAGMA table_info(payment_orders)"
                    ).fetchall()
                }
                clauses = ["status IN ('succeeded','canceled','abandoned','failed')"]
                payment_params: list[Any] = []
                if "order_type" in payment_columns:
                    clauses.append("order_type='examinations'")
                if payment_start:
                    clauses.append("COALESCE(paid_at,updated_at)>=?")
                    payment_params.append(payment_start)
                if payment_end:
                    clauses.append("COALESCE(paid_at,updated_at)<?")
                    payment_params.append(payment_end)
                payment_rows = main_conn.execute(
                    "SELECT chel_id,status,paid,COALESCE(paid_at,canceled_at,updated_at) event_at "
                    "FROM payment_orders WHERE " + " AND ".join(clauses) +
                    " ORDER BY chel_id,event_at DESC",
                    payment_params,
                ).fetchall()
                for chel_id, status, paid, event_at in payment_rows:
                    user_id = str(chel_id or "")
                    outcome = "confirmed" if status == "succeeded" and bool(paid) else "not_completed"
                    current = exam_payment_outcomes.get(user_id)
                    # A verified successful charge is final even if an older or
                    # unrelated failed attempt also exists for the same user.
                    if current is None or (outcome == "confirmed" and current[0] != "confirmed"):
                        exam_payment_outcomes[user_id] = (outcome, str(event_at or ""))
            except sqlite3.Error:
                exam_payment_outcomes = {}
            finally:
                if main_conn is not None:
                    main_conn.close()

        online_payment_users = {
            chel_id
            for (screen_id, group_id, chel_id), (_, action_id)
            in final_group_action.items()
            if screen_id == "payment" and group_id == "final_transition"
            and action_id == "pay_online"
        }
        # Do not let a later consultation payment be mistaken for an
        # examination payment merely because it uses the same generic event.
        for key in list(final_group_action):
            screen_id, group_id, chel_id = key
            if (
                screen_id == "payment_processing"
                and group_id == "final_transition"
                and chel_id not in online_payment_users
            ):
                final_group_action.pop(key, None)
        for chel_id, (outcome, event_at) in exam_payment_outcomes.items():
            if chel_id not in canonical_paths or chel_id not in online_payment_users:
                continue
            order_key = (event_at, event_at, 0)
            key = ("payment_processing", "final_transition", chel_id)
            current = final_group_action.get(key)
            if current is None or order_key >= current[0]:
                final_group_action[key] = (order_key, outcome)

        # Returning to a screen without making another decision invalidates the
        # action from its previous visit: the user is currently stopped there.
        for key, (order_key, _) in list(final_group_action.items()):
            screen_id, _, chel_id = key
            if latest_screen_entry.get((screen_id, chel_id), order_key) > order_key:
                final_group_action.pop(key, None)

        edge_users: dict[tuple[str, str], set[str]] = defaultdict(set)
        decision_sources: set[tuple[str, str]] = set()
        for definition in definitions:
            screen_id = definition["id"]
            actions_by_id = {action["id"]: action for action in definition.get("actions", [])}
            for (candidate_screen, group_id, chel_id), (_, action_id) in final_group_action.items():
                if candidate_screen != screen_id or group_id != "final_transition":
                    continue
                decision_sources.add((screen_id, chel_id))
                target_id = actions_by_id.get(action_id, {}).get("target", "")
                if target_id in definition_by_id:
                    edge_users[(screen_id, target_id)].add(chel_id)
                    screen_users[target_id].add(chel_id)

        # Older clients may have screen views but no action events. Keep their
        # loop-erased observed edge only when no authoritative decision exists.
        for (source_id, target_id), users in observed_edge_users.items():
            source = definition_by_id.get(source_id, {})
            target = definition_by_id.get(target_id, {})
            preserve = source.get("preserve_observed_edges") or target.get("preserve_observed_edges")
            for chel_id in users:
                if preserve or (source_id, chel_id) not in decision_sources:
                    edge_users[(source_id, target_id)].add(chel_id)

        transition_explanations = {
            ("welcome", "registration"): "Новый пользователь продолжил и выбрал способ входа.",
            ("welcome", "appearance"): "Авторизация через Telegram или MAX завершилась до открытия экрана регистрации — например, пользователь перешёл по ссылке непосредственно из бота. Поэтому после приветствия выбор способа входа не показывался.",
            ("registration", "anonymous_warning"): "Пользователь выбрал анонимный вход.",
            ("registration", "appearance"): "Пользователь завершил вход через Telegram или MAX.",
            ("anonymous_warning", "appearance"): "Пользователь подтвердил анонимный вход.",
        }

        def transition_explanation(source_id: str, target_id: str) -> str:
            known = transition_explanations.get((source_id, target_id))
            if known:
                return known
            labels = [
                action["label"]
                for action in definition_by_id[source_id].get("actions", [])
                if action.get("target") == target_id
            ]
            if labels:
                return "Переход после действия: " + " / ".join(labels) + "."
            return (
                "Это не прямой переход: между экранами отсутствуют события. "
                "Пользователь мог пройти промежуточные шаги в старой версии, "
                "либо они были исключены как повторные просмотры и возвраты."
            )

        def is_direct_transition(source_id: str, target_id: str) -> bool:
            if (source_id, target_id) in transition_explanations:
                return True
            return any(
                action.get("target") == target_id
                for action in definition_by_id[source_id].get("actions", [])
            )

        root_ids = [definition["id"] for definition in definitions if definition.get("root")]
        start_cohort = set().union(*(screen_users.get(screen_id, set()) for screen_id in root_ids))
        start_users = len(start_cohort)
        result_screens, previous_main_id = [], ""
        for definition in definitions:
            screen_id = definition["id"]
            reached = screen_users[screen_id]
            parent_id = "" if definition.get("root") else (definition.get("parent_id") or previous_main_id)
            parent_users = screen_users.get(parent_id, set()) if parent_id else set()
            parent_count = len(parent_users)
            actions = []
            for action in definition.get("actions", []):
                generic = _metric2_spec(
                    "onboarding_screen_action", screen=screen_id,
                    action=action["id"], context=definition.get("flow", "onboarding"),
                )
                target_id = action.get("target", "")
                if (target_id or action.get("terminal_outcome")) and not action.get("interaction"):
                    action_group = "final_transition"
                elif action.get("exclusive_group"):
                    action_group = f"choice:{action['exclusive_group']}"
                else:
                    action_group = ""
                if action.get("derived") == "reached_without_action":
                    base_action = str(action.get("derived_base_action") or "")
                    reference_action = str(action.get("derived_action") or "")
                    reference_definition = next(
                        (
                            candidate for candidate in definition.get("actions", [])
                            if candidate.get("id") == reference_action
                        ),
                        {},
                    )
                    reference_generic = _metric2_spec(
                        "onboarding_screen_action", screen=screen_id,
                        action=reference_action,
                        context=definition.get("flow", "onboarding"),
                    )
                    base_users = reached
                    if base_action:
                        base_users = reached & users_for([_metric2_spec(
                            "onboarding_screen_action", screen=screen_id,
                            action=base_action,
                            context=definition.get("flow", "onboarding"),
                        )])
                    action_users = base_users - users_for([
                        reference_generic,
                        *reference_definition.get("legacy", []),
                    ])
                elif action_group:
                    action_users = {
                        chel_id
                        for (candidate_screen, group_id, chel_id), (_, action_id)
                        in final_group_action.items()
                        if candidate_screen == screen_id
                        and group_id == action_group and action_id == action["id"]
                    }
                else:
                    action_users = users_for([generic, *action.get("legacy", [])]) & reached
                implied_final_actions = set(action.get("implied_by_final_actions", []))
                if implied_final_actions:
                    action_users |= {
                        chel_id
                        for (candidate_screen, group_id, chel_id), (_, action_id)
                        in final_group_action.items()
                        if candidate_screen == screen_id and group_id == "final_transition"
                        and action_id in implied_final_actions
                    }
                actions.append({
                    "id": action["id"], "label": action["label"],
                    "users": len(action_users),
                    "percent_of_screen": round(len(action_users) / len(reached) * 100, 1) if reached else 0.0,
                    "percent_of_start": round(len(action_users) / start_users * 100, 1) if start_users else 0.0,
                    "target": target_id,
                    "target_label": action.get("target_label", ""),
                    "counting_mode": (
                        "final_transition" if action_group == "final_transition"
                        else "final_choice" if action_group else "interaction"
                    ),
                })
            incoming = []
            outgoing = []
            outgoing_user_ids: set[str] = set()
            incomplete_transition_user_ids: set[str] = set()
            for (source_id, target_id), transition_users in edge_users.items():
                direct_transition = is_direct_transition(source_id, target_id)
                if not direct_transition and (source_id == screen_id or target_id == screen_id):
                    incomplete_transition_user_ids.update(transition_users)
                if target_id == screen_id:
                    source_count = len(screen_users.get(source_id, set()))
                    incoming.append({
                        "screen_id": source_id,
                        "title": definition_by_id[source_id]["title"],
                        "direct": direct_transition,
                        "explanation": transition_explanation(source_id, target_id),
                        "users": len(transition_users),
                        "percent_of_screen": round(len(transition_users) / len(reached) * 100, 1) if reached else 0.0,
                        "percent_of_source": round(len(transition_users) / source_count * 100, 1) if source_count else 0.0,
                        "percent_of_start": round(len(transition_users) / start_users * 100, 1) if start_users else 0.0,
                    })
                if source_id == screen_id:
                    target_count = len(screen_users.get(target_id, set()))
                    outgoing_user_ids.update(transition_users)
                    outgoing.append({
                        "screen_id": target_id,
                        "title": definition_by_id[target_id]["title"],
                        "direct": direct_transition,
                        "explanation": transition_explanation(source_id, target_id),
                        "users": len(transition_users),
                        "percent_of_screen": round(len(transition_users) / len(reached) * 100, 1) if reached else 0.0,
                        "percent_of_target": round(len(transition_users) / target_count * 100, 1) if target_count else 0.0,
                        "percent_of_start": round(len(transition_users) / start_users * 100, 1) if start_users else 0.0,
                    })
            incoming.sort(key=lambda item: (-item["users"], item["title"]))
            outgoing.sort(key=lambda item: (-item["users"], item["title"]))
            # Main steps may be connected through a visible branch (for example
            # registration -> anonymous warning -> appearance). Membership in
            # both cohorts therefore remains the correct main-step comparison.
            arrived_from_parent = reached & parent_users
            not_transitioned_user_ids = parent_users - arrived_from_parent
            alternate_path_user_ids = set().union(*(
                transition_users
                for (source_id, target_id), transition_users in edge_users.items()
                if source_id == parent_id and target_id != screen_id
            )) if parent_id else set()
            alternate_path_user_ids &= not_transitioned_user_ids
            actual_dropoff_user_ids = not_transitioned_user_ids - alternate_path_user_ids
            dropoff_users = len(not_transitioned_user_ids)
            stopped_users = max(0, len(reached) - len(outgoing_user_ids))
            item = {
                key: value for key, value in definition.items()
                if key not in {"legacy_reach", "actions"}
            }
            item.update({
                "users": len(reached),
                "percent_of_start": round(len(reached) / start_users * 100, 1) if start_users else 0.0,
                "comparison_id": parent_id,
                "comparison_users": parent_count,
                "percent_of_parent": round(len(arrived_from_parent) / parent_count * 100, 1) if parent_count else (100.0 if definition.get("root") and reached else 0.0),
                "dropoff_users": dropoff_users,
                "dropoff_percent_of_parent": round(dropoff_users / parent_count * 100, 1) if parent_count else 0.0,
                "dropoff_percent_of_start": round(dropoff_users / start_users * 100, 1) if start_users else 0.0,
                "alternate_path_users": len(alternate_path_user_ids),
                "alternate_path_percent_of_parent": round(len(alternate_path_user_ids) / parent_count * 100, 1) if parent_count else 0.0,
                "actual_dropoff_users": len(actual_dropoff_user_ids),
                "actual_dropoff_percent_of_parent": round(len(actual_dropoff_user_ids) / parent_count * 100, 1) if parent_count else 0.0,
                "data_quality": "incomplete" if incomplete_transition_user_ids else "complete",
                "incomplete_transition_users": len(incomplete_transition_user_ids),
                "outgoing_users": len(outgoing_user_ids),
                "outgoing_percent_of_screen": round(len(outgoing_user_ids) / len(reached) * 100, 1) if reached else 0.0,
                "outgoing_percent_of_start": round(len(outgoing_user_ids) / start_users * 100, 1) if start_users else 0.0,
                "stopped_users": stopped_users,
                "stopped_percent_of_screen": round(stopped_users / len(reached) * 100, 1) if reached else 0.0,
                "stopped_percent_of_start": round(stopped_users / start_users * 100, 1) if start_users else 0.0,
                "terminal": screen_id in {
                    "completion", "completion_skipped", "health_passport_offer",
                    "health_passport_ready", "health_passport_checkups",
                    "result_existing", "result_found", "result_notification",
                },
                "incoming_transitions": incoming,
                "outgoing_transitions": outgoing,
                "actions": actions,
            })
            result_screens.append(item)
            if not definition.get("branch"):
                previous_main_id = screen_id

        reoffer_summary = {}
        if flow == "reoffer":
            group_labels = {
                "paid_online": "Оплатили онлайн",
                "selected": "Выбрали чекапы",
                "unselected": "Ничего не выбирали",
            }
            reoffer_summary = {
                "audience_groups": [
                    {
                        "id": group, "label": label,
                        "sent_users": len(users_for([_metric2_spec(
                            "pre_exam_reminder_sent", audience_group=group,
                        )])),
                        "delivered_users": len(users_for([_metric2_spec(
                            "pre_exam_reminder_messenger_delivered", audience_group=group,
                        )])),
                        "clicked_users": len(users_for([_metric2_spec(
                            "pre_exam_reminder_clicked", audience_group=group,
                        )])),
                    }
                    for group, label in group_labels.items()
                ],
                "sent_users": len(users_for([_metric2_spec("pre_exam_reminder_sent")])),
                "delivered_users": len(users_for([_metric2_spec(
                    "pre_exam_reminder_messenger_delivered",
                )])),
                "clicked_users": len(users_for([_metric2_spec("pre_exam_reminder_clicked")])),
            }
    completed_user_ids = set().union(*(
        screen_users.get(item["id"], set())
        for item in result_screens if item.get("terminal")
    ))
    if flow == "masterclass":
        completed_user_ids |= screen_users.get("psychology_chat", set())
        completed_user_ids |= {
            chel_id
            for (screen_id, group_id, chel_id), (_, action_id)
            in final_group_action.items()
            if screen_id == "masterclass_burnout"
            and group_id == "final_transition" and action_id == "open_psychology_chat"
        }
    psychology_reset_rows = (
        [row for row in parsed_rows if row["event"] == "psychology_conversation_reset"]
        if flow == "masterclass" else []
    )
    psychology_resets = {
        "total_clicks": len(psychology_reset_rows),
        "unique_users": len({
            row["chel_id"] for row in psychology_reset_rows if row["chel_id"]
        }),
    }
    marketer_business = (
        _marketer_variant_business_metrics(set(start_cohort))
        if flow in {"marketer_b", "marketer_c"} else None
    )
    return {
        "generated_at": _now(), "period": period, "date_from": date_from, "date_to": date_to,
        "flow": flow,
        "flow_label": (
            "Получение результатов" if flow == "result"
            else "Ветка marketer B" if flow == "marketer_b"
            else "Ветка marketer C" if flow == "marketer_c"
            else "Новое предложение marketer" if flow == "experiment"
            else "Напоминание перед медосмотром" if flow == "reoffer"
            else "Мастер-классы" if flow == "masterclass"
            else "Обычный путь"
        ),
        "summary": {
            "start_users": start_users,
            "screens": len(result_screens),
            "reached_completion": len(completed_user_ids),
            "unique_transitions": sum(len(users) for users in edge_users.values()),
            "reoffer": reoffer_summary,
            "marketer_business": marketer_business,
            "psychology_dialog_resets": psychology_resets,
        },
        "screens": result_screens,
        "filter_options": filter_options,
        "privacy": "Каждый пользователь учитывается один раз, а маршрут строится по его последнему решению. Промежуточные клики и возвраты не заменяют финальный путь; ответы анкеты и медицинские данные не передаются.",
    }


def metric2_report(
    period: str = "30", device: str = "", method: str = "", source: str = "",
    date_from: str = "", date_to: str = "", flow: str = "standard",
    *, background: bool = False,
) -> dict:
    arguments = (
        str(period), str(device), str(method), str(source),
        str(date_from), str(date_to), str(flow),
    )
    return _cached_report(
        "metric2", arguments,
        lambda: _metric2_report_uncached(
            period, device, method, source, date_from, date_to, flow,
        ), background=background,
    )


def cleanup_old_events() -> int:
    if not settings.analytics_enabled or settings.analytics_retention_days <= 0:
        return 0
    cutoff = (datetime.now(timezone.utc) - timedelta(days=settings.analytics_retention_days)).isoformat()
    with _write_lock, connection() as conn:
        cursor = conn.execute("DELETE FROM analytics_events WHERE received_at < ?", (cutoff,))
        conn.execute(
            "DELETE FROM analytics_sessions WHERE last_seen_at < ? AND session_id NOT IN "
            "(SELECT DISTINCT session_id FROM analytics_events)", (cutoff,),
        )
        conn.commit()
        removed = max(0, int(cursor.rowcount or 0))
    if removed:
        _invalidate_report_cache()
    return removed


def delete_user_data(chel_id: str) -> dict:
    """Remove all product-analytics events and sessions for a user."""
    chel_id = str(chel_id or "").strip()
    if not settings.analytics_database_path.exists():
        return {"events": 0, "sessions": 0}
    with _write_lock, connection() as conn:
        existing_tables = {
            row[0] for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
            ).fetchall()
        }
        events = 0
        sessions = 0
        if "analytics_events" in existing_tables:
            events = max(0, int(conn.execute(
                "DELETE FROM analytics_events WHERE chel_id = ?", (chel_id,),
            ).rowcount or 0))
        if "analytics_sessions" in existing_tables:
            sessions = max(0, int(conn.execute(
                "DELETE FROM analytics_sessions WHERE chel_id = ?", (chel_id,),
            ).rowcount or 0))
        conn.commit()
    if events or sessions:
        _invalidate_report_cache()
    return {"events": events, "sessions": sessions}
