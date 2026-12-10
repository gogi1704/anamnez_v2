import base64
import hashlib
import json
import hmac
import mimetypes
import re
import secrets
import socket
import threading
import time
import traceback
import webbrowser
from html import escape
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlparse

from . import analytics, checkup_reoffers, company_suggestions, data_retention, database as db, examination_schedule, funnel_monitor, manager_daily_report, notification_health, splitter_tracking, telegram_feed, telegram_mtproto, weight_reminders
from . import chat_attachments
from .config import BASE_DIR, settings
from .health_passport import build_health_passport_pdf
from .masterclass_materials import build_masterclass_practices_pdf
from .llm import LLMNotConfigured, LLMProviderError
from .lab_results import LabResultsUnavailable, lookup_lab_results
from .lab_result_valuation import schedule_estimate as schedule_lab_result_value_estimate
from . import bitrix_payments, yookassa
from .orchestrator import orchestrator
from .onboarding import gender_incompatible_test_ids, normalize_examination_selection, public_onboarding
from .prompts import public_agents


STATIC_DIR = BASE_DIR / "static"
ALLOWED_STATIC = {
    "app.js", "agents.js", "styles.css", "styles.07ffaefb4795.css", "metrika.js",
    "rich-text.js", "rich-text.css", "rich-text.2bf1f5fab764.css", "dashboard.js", "dashboard.css",
    "manager.js", "manager.css", "icon-192.png", "icon-512.png",
    "icon-maskable-512.png", "apple-touch-icon.png", "favicon.svg",
    "example-lab-result.pdf", "psychology-offer.pdf",
    "feed-preview-stretch.svg", "feed-preview-breathing.svg",
}
SERVER_ERROR_LOG = settings.log_path
MANAGER_SESSION_COOKIE = "consilium_manager_session"
PSYCHOLOGY_CRISIS_RISK = re.compile(
    r"(?:\b(?:хочу|собираюсь|планирую|решил[аи]?|намерен[а]?|думаю)\b.{0,80}"
    r"\b(?:покончить\s+с\s+собой|совершить\s+суицид|убить\s+себя|"
    r"причинить\s+(?:себе|кому[- ]?то|другим)\s+вред|навредить\s+(?:себе|кому[- ]?то|другим)|"
    r"убить\s+(?:его|е[её]|их|тебя|кого[- ]?то))\b|"
    r"\b(?:я\s+)?(?:покончу\s+с\s+собой|убью\s+себя|повешусь|застрелюсь|"
    r"отравлюсь|выпрыгну|порежу\s+себя|убью\s+(?:его|е[её]|их|тебя))\b|"
    r"\b(?:есть|составил[аи]?|продумал[аи]?)\b.{0,35}\bплан\w*\b.{0,35}"
    r"\b(?:суицид\w*|самоубийств\w*|убийств\w*)\b|"
    r"\b(?:не\s+хочу\s+жить|лучше\s+бы\s+меня\s+не\s+было|"
    r"всем\s+будет\s+лучше\s+без\s+меня|"
    r"не\s+вижу\s+(?:больше\s+)?смысла\s+(?:жить|дальше|продолжать)|"
    r"жизнь\s+(?:больше\s+)?не\s+имеет\s+смысла|"
    r"(?:хочу|лучше\s+бы)\s+(?:уснуть|заснуть)\s+и\s+не\s+проснуться|"
    r"(?:хочу|мечтаю|думаю|решил[аи]?|намерен[а]?)\b.{0,60}"
    r"(?:исчезнуть\s+навсегда|уйти\s+из\s+жизни|не\s+проснуться|"
    r"сделать\s+с\s+собой\s+что[- ]?нибудь)|"
    r"(?:прощайте|прощаюсь\s+навсегда|это\s+мо[её]\s+последнее\s+сообщение)|"
    r"(?:боюсь|чувствую|кажется),?\s+что\s+(?:могу\s+)?(?:сорваться|не\s+сдержаться)"
    r".{0,55}(?:ударить|убить|напасть|навредить|причинить\s+вред)|"
    r"(?:хочу|собираюсь|планирую|решил[аи]?|намерен[а]?)\b.{0,60}"
    r"(?:зарезать|застрелить|избить|напасть\s+на|расправиться\s+с)|"
    r"(?:я\s+)?(?:уже\s+)?(?:порезал[а]?\s+себя|"
    r"(?:принял[а]?|выпил[а]?)\s+(?:слишком\s+)?много\s+таблеток))\b)",
    re.IGNORECASE,
)
PSYCHOLOGY_CRISIS_NEGATION = re.compile(
    r"\bне\s+(?:хочу|собираюсь|планирую|намерен[а]?|буду)\s+"
    r"(?:причин\w*\s+(?:себе|другим)\s+вред|навредить\s+(?:себе|другим)|"
    r"уби(?:ть|вать)\s+(?:себя|других))\b",
    re.IGNORECASE,
)


def _psychology_crisis_detected(message: str) -> bool:
    normalized = " ".join(str(message or "").split())
    if not normalized:
        return False
    clauses = re.split(
        r"(?:[.!?;\n]+|\b(?:но|однако|зато)\b)", normalized,
        flags=re.IGNORECASE,
    )
    for clause in clauses:
        if not PSYCHOLOGY_CRISIS_RISK.search(clause):
            continue
        without_negated_intent = PSYCHOLOGY_CRISIS_NEGATION.sub("", clause)
        if PSYCHOLOGY_CRISIS_RISK.search(without_negated_intent):
            return True
    return False


PSYCHOLOGY_IMMEDIATE_DANGER = re.compile(
    r"(?:\b(?:есть|составил[аи]?|продумал[аи]?|у\s+меня\s+есть)\b.{0,45}\bплан\w*\b.{0,80}"
    r"(?:покончить\s+с\s+собой|суицид\w*|самоубийств\w*|навредить\s+(?:себе|другим)|"
    r"причинить\s+(?:себе|другим)\s+вред|убить\s+(?:себя|его|е[её]|их|тебя))|"
    r"\b(?:уже\s+)?(?:порезал[а]?\s+себя|(?:принял[а]?|выпил[а]?)\s+(?:слишком\s+)?много\s+таблеток)\b|"
    r"\b(?:сейчас|сегодня|этой\s+ночью)\b.{0,65}\b(?:убью\s+себя|покончу\s+с\s+собой|"
    r"повешусь|выпрыгну|застрелюсь|отравлюсь)\b|"
    r"\b(?:хочу|собираюсь|планирую|решил[аи]?|намерен[а]?)\b.{0,60}"
    r"(?:зарезать|застрелить|избить|напасть\s+на|расправиться\s+с|убить\s+(?:его|е[её]|их|тебя)))",
    re.IGNORECASE,
)
PSYCHOLOGY_CONFIRMATION_YES = re.compile(
    r"^(?:да|бывают|есть|иногда|часто|постоянно|скорее\s+да|думаю\s+об\s+этом)\b",
    re.IGNORECASE,
)


def _psychology_immediate_crisis_detected(message: str) -> bool:
    normalized = " ".join(str(message or "").split())
    return bool(normalized and PSYCHOLOGY_IMMEDIATE_DANGER.search(normalized))


def _psychology_pending_crisis_confirmation(
    conversation_id: str, message: str,
) -> bool:
    if not PSYCHOLOGY_CONFIRMATION_YES.search(" ".join(str(message or "").split())):
        return False
    try:
        state = db.get_psychology_dialog_state(conversation_id)
    except ValueError:
        return False
    return any(
        str(item.get("type") or "") in {
            "suicide_or_self_harm", "suicide", "self_harm",
        }
        and not str(item.get("client_answer") or "").strip()
        for item in state.get("risk_flags") or []
        if isinstance(item, dict)
    )


def _normalize_health_passport(
    value: dict, examinations: list[dict] | None = None, profile: dict | None = None,
) -> dict:
    """Bound model output before it is persisted or rendered."""
    if not isinstance(value, dict):
        raise ValueError("ИИ вернул некорректный паспорт")

    def text(item, limit: int) -> str:
        return " ".join(str(item or "").split())[:limit]

    metrics = []
    for item in value.get("metrics") or []:
        if not isinstance(item, dict):
            continue
        label, metric_value = text(item.get("label"), 80), text(item.get("value"), 180)
        if label and metric_value:
            metrics.append({"label": label, "value": metric_value, "note": text(item.get("note"), 220)})
    points = []
    for item in value.get("attention_points") or []:
        if not isinstance(item, dict):
            continue
        title = text(item.get("title"), 120)
        if title:
            points.append({
                "title": title, "reason": text(item.get("reason"), 420),
                "action": text(item.get("action"), 320),
            })
    available_checkups = {
        str(item.get("id") or ""): item
        for item in (examinations or db.list_examinations())
        if str(item.get("id") or "")
    }
    incompatible = set(gender_incompatible_test_ids(profile or {}))
    recommended_checkups = []
    seen_checkups = set()
    for item in value.get("recommended_checkups") or []:
        if not isinstance(item, dict):
            continue
        checkup_id = text(item.get("id"), 80)
        if (
            not checkup_id or checkup_id in seen_checkups
            or checkup_id not in available_checkups or checkup_id in incompatible
        ):
            continue
        seen_checkups.add(checkup_id)
        recommended_checkups.append({
            "id": checkup_id,
            "reason": text(item.get("reason"), 260),
        })
        if len(recommended_checkups) == 2:
            break
    next_steps = []
    for item in value.get("next_steps") or []:
        # Some models occasionally put two numbered actions into one array item.
        # Split those markers so the PDF cannot render consecutive steps inline.
        for part in re.split(r"\s+(?=\d{1,2}[.)]\s+)", text(item, 1_000)):
            normalized = re.sub(r"^\d{1,2}[.)]\s+", "", part).strip()
            if normalized:
                next_steps.append(text(normalized, 320))
            if len(next_steps) == 6:
                break
        if len(next_steps) == 6:
            break
    result = {
        "overview": text(value.get("overview"), 1_000),
        "metrics": metrics[:8],
        "attention_points": points[:5],
        "protective_factors": [text(item, 260) for item in (value.get("protective_factors") or []) if text(item, 260)][:5],
        "next_steps": next_steps,
        "questions": [text(item, 320) for item in (value.get("questions") or []) if text(item, 320)][:3],
        "recommended_checkups": recommended_checkups,
        "disclaimer": text(value.get("disclaimer"), 360),
    }
    if not result["overview"] or len(result["questions"]) < 3:
        raise ValueError("ИИ вернул неполный паспорт. Попробуйте ещё раз")
    return result


def _fulfill_consultation_payment(order: dict | None) -> dict | None:
    if not order or order.get("order_type") != "consultation":
        return None
    fulfillment = db.fulfill_paid_consultation(order["id"])
    if fulfillment and fulfillment.get("created"):
        for recipient_role in ("doctor", "manager"):
            db.enqueue_manager_notifications(
                "new_request", fulfillment["conversation_id"],
                message_id=int(fulfillment.get("message_id") or 0),
                message_text=str(fulfillment.get("consultation_topic") or ""),
                recipient_role=recipient_role,
                request_kind="doctor_consultation",
            )
        analytics.record_server_event(
            db.payment_order_private(order["id"], require_owner=False)["chel_id"],
            "consultation_payment_completed",
            {"provider": "yookassa", "result": "succeeded"},
        )
    return fulfillment


def _notify_psychology_payment(order: dict | None) -> int:
    """Queue one deduplicated payment notification for linked psychologists."""
    if not order or order.get("order_type") != "psychology_session":
        return 0
    if order.get("status") != "succeeded" or not order.get("paid"):
        return 0
    if order.get("test"):
        return 0
    private_order = db.payment_order_private(order["id"], require_owner=False)
    if not private_order:
        return 0
    conversation_id = str(private_order.get("target_conversation_id") or "").strip()
    if not conversation_id:
        return 0
    dedupe_id = int(hashlib.sha256(order["id"].encode("utf-8")).hexdigest()[:12], 16)
    return db.enqueue_manager_notifications(
        "psychology_payment_succeeded", conversation_id,
        message_id=dedupe_id, recipient_role="psychologist",
        amount_kopecks=int(private_order.get("amount_kopecks") or 0),
    )


def _public_https_url(value: str) -> str:
    """Return only an absolute HTTPS URL suitable for a public legal link."""
    candidate = str(value or "").strip()
    parsed = urlparse(candidate)
    return candidate if parsed.scheme == "https" and bool(parsed.netloc) else ""


def _psychology_offer_url() -> str:
    """Use an external legal page when configured, otherwise the bundled PDF."""
    return (
        _public_https_url(settings.psychology_offer_url)
        or "/static/psychology-offer.pdf"
    )


def _lab_result_analytics_event(status: str) -> str:
    return {
        "found": "lab_results_found",
        "processing": "lab_results_processing",
        "not_found": "lab_results_not_found",
    }.get(str(status or ""), "lab_results_error")


def _manager_lab_results_payload(detail: dict) -> dict:
    """Resolve live check-up documents for an authorized staff user card."""
    lab = detail.get("lab") if isinstance(detail.get("lab"), dict) else {}
    tube_number = str(lab.get("tube_number") or "").strip()
    existing_documents = list(lab.get("documents") or [])
    payload = {
        "tube_number": tube_number,
        "status": "tube_required" if not tube_number else "not_found",
        "documents": existing_documents,
    }
    if not tube_number:
        return payload
    try:
        result = lookup_lab_results(tube_number).to_dict()
    except ValueError as exc:
        payload.update({"status": "invalid_tube", "detail": str(exc)})
        return payload
    except LabResultsUnavailable:
        payload.update({
            "status": "unavailable",
            "detail": "Сервис результатов временно недоступен",
        })
        return payload

    documents: list[dict] = []
    seen_urls: set[str] = set()
    for document in [*existing_documents, *(result.get("documents") or [])]:
        if not isinstance(document, dict):
            continue
        url = str(document.get("url") or "").strip()
        if not url or url in seen_urls:
            continue
        seen_urls.add(url)
        documents.append(document)
    payload.update({
        "status": str(result.get("status") or "not_found"),
        "documents": documents,
    })
    return payload


def _result_entry_can_start(onboarding: dict) -> bool:
    """Do not let /result replace an already active standard questionnaire."""
    status = str(onboarding.get("status") or "appearance")
    if status in {"questionnaire", "not_medical_exam", "exams", "payment"}:
        return False
    if status != "complete" or onboarding.get("intro_seen"):
        return True
    return not (
        onboarding.get("payment_status") == "skipped"
        or bool(onboarding.get("selected_tests"))
    )


def admin_token_valid(authorization: str, expected: str | None = None) -> bool:
    expected = settings.admin_dashboard_token if expected is None else expected
    authorization = str(authorization or "")
    if not authorization.startswith("Bearer "):
        return False
    supplied = authorization.removeprefix("Bearer ").strip()
    return bool(expected and supplied and hmac.compare_digest(supplied, expected))


def ai_configured() -> bool:
    if settings.llm_provider == "yandex":
        return bool(settings.yandex_folder_id and settings.yandex_api_key)
    return bool(settings.openai_api_key)


def bot_token_valid(authorization: str) -> bool:
    return admin_token_valid(authorization, settings.bot_integration_secret)


def ikp_token_valid(authorization: str) -> bool:
    return admin_token_valid(authorization, settings.ikp_integration_secret)


def resolve_metrika_counter_id(variant: str, main_counter: str, marketer_counter: str) -> str:
    """Route the control and marketer funnels to different counters.

    The existing/control funnel always keeps the main counter.  Only the
    marketer funnel uses its dedicated counter.  A missing marketer counter
    disables Yandex tracking for that variant instead of contaminating the
    control counter with marketer sessions.
    """
    main_counter = str(main_counter or "")
    marketer_counter = str(marketer_counter or "")
    if variant == "marketer":
        return marketer_counter if marketer_counter.isdigit() else ""
    return main_counter


def _ikp_access_token(source_key: str) -> str:
    token_digest = hmac.new(
        settings.ikp_integration_secret.encode("utf-8"),
        f"consilium-ikp:{source_key}".encode("utf-8"), hashlib.sha256,
    ).digest()
    return base64.urlsafe_b64encode(token_digest).decode("ascii").rstrip("=")


def _masterclass_access_token(source_key: str) -> str:
    token_digest = hmac.new(
        settings.ikp_integration_secret.encode("utf-8"),
        f"consilium-masterclass:{source_key}".encode("utf-8"), hashlib.sha256,
    ).digest()
    return base64.urlsafe_b64encode(token_digest).decode("ascii").rstrip("=")


def _local_masterclass_test_url(browser_url: str) -> str:
    """Create/reuse the deterministic local master-class link shown on startup."""
    if settings.app_env == "production":
        return ""
    test_company = "Локальный тест мастер-класса"
    source_key, inn, company, code, _ = db.normalize_masterclass_identity(
        "", test_company, "masterclass_1",
    )
    link = db.provision_masterclass_access(
        inn, company, code, _masterclass_access_token(source_key), is_test=True,
    )
    return f"{browser_url.rstrip('/')}/masterclass/{link['access_token']}"


def _record_startup_event(message: str) -> None:
    line = f"[{db.utc_now()}] {message}\n"
    try:
        with SERVER_ERROR_LOG.open("a", encoding="utf-8") as log:
            log.write(line)
    except OSError:
        pass
    print(message, flush=True)


def _refresh_due_lab_result_notifications() -> None:
    """Turn due subscriptions into the existing bot delivery stream."""
    for subscription in db.claim_due_lab_result_subscriptions(3):
        try:
            result = lookup_lab_results(subscription["med_id"]).to_dict()
            documents = result.get("documents") if result.get("status") == "found" else []
            if documents:
                schedule_lab_result_value_estimate(
                    str(subscription.get("chel_id") or ""),
                    str(subscription.get("med_id") or ""),
                    list(documents),
                )
                db.complete_lab_result_subscription_check(
                    subscription["id"], documents, settings.public_base_url,
                )
        except (ValueError, LabResultsUnavailable):
            # The reservation already delays the next attempt, so an unavailable
            # Google Sheet cannot create a tight retry loop in messenger bots.
            continue


def _record_server_error(prefix: str) -> None:
    details = f"\n[{db.utc_now()}] {prefix}\n{traceback.format_exc()}\n"
    try:
        with SERVER_ERROR_LOG.open("a", encoding="utf-8") as log:
            log.write(details)
    except OSError:
        pass
    print(details, flush=True)


class ConsiliumHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    # HTTPServer enables SO_REUSEADDR by default. On Windows that can allow
    # several local development servers to listen on the same port, so the
    # browser is served by an arbitrary project. Make the Consilium port
    # exclusive and fail loudly when another application already owns it.
    allow_reuse_address = False

    def server_bind(self) -> None:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(
                socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1,
            )
        super().server_bind()

    def handle_error(self, request, client_address) -> None:
        _record_server_error(f"Ошибка запроса от {client_address[0]}:{client_address[1]}")


class ConsiliumHandler(BaseHTTPRequestHandler):
    server_version = "Consilium/1.0"

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        if path in {"/auth/max", "/auth/messenger"}:
            return self._show_messenger_login_confirmation(
                path, parse_qs(parsed.query).get("t", [""])[0],
            )
        if path == "/api/health":
            return self._json(200, {"status": "ok"})
        if path == "/broadcast/open":
            token = parse_qs(parsed.query).get("t", [""])[0]
            target = db.record_broadcast_click(token)
            if not target:
                return self._json(404, {"detail": "Ссылка рассылки недействительна"})
            if not str(target).startswith(("http://", "https://")):
                target = settings.public_base_url or "/"
            self.send_response(303)
            self._send_security_headers()
            self.send_header("Location", str(target))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            return
        if path == "/api/feed":
            self._ensure_user_context()
            query = parse_qs(parsed.query)
            try:
                limit = max(1, min(50, int(query.get("limit", ["20"])[0])))
                before_id = max(0, int(query.get("before_id", ["0"])[0]))
            except (TypeError, ValueError):
                return self._json(422, {"detail": "Некорректные параметры ленты"})
            return self._json(200, {
                "enabled": telegram_feed.configured(),
                "posts": db.list_telegram_feed_posts(limit, before_id),
            })
        if path.startswith("/api/feed/media/"):
            self._ensure_user_context()
            try:
                media_id = int(path.removeprefix("/api/feed/media/").strip("/"))
            except (TypeError, ValueError):
                return self._json(404, {"detail": "Медиафайл не найден"})
            media = db.telegram_feed_media(media_id)
            if not media:
                return self._json(404, {"detail": "Медиафайл не найден"})
            range_header = self.headers.get("Range", "")
            if int(media.get("file_size") or 0) > 20 * 1024 * 1024:
                return self._serve_mtproto_media(media, range_header)
            try:
                upstream = telegram_feed.open_media(
                    str(media.get("file_id") or ""), range_header,
                )
                return self._stream_telegram_media(upstream, media)
            except telegram_feed.TelegramFeedUnavailable as exc:
                if telegram_mtproto.configured() and "слишком большое" in str(exc):
                    return self._serve_mtproto_media(media, range_header)
                return self._json(503, {"detail": str(exc)})
        if path.startswith("/api/chat-attachments/"):
            token = path.removeprefix("/api/chat-attachments/").strip("/")
            query = parse_qs(parsed.query)
            thumbnail = query.get("thumbnail", [""])[0] == "1"
            stored = chat_attachments.load(token, thumbnail=thumbnail)
            if not stored:
                return self._json(404, {"detail": "Вложение не найдено"})
            record, body = stored
            manager = db.get_staff_session(self._manager_cookie())
            if not manager:
                self._ensure_user_context()
                if record.get("owner_chel_id") != db.current_chel_id():
                    return self._json(404, {"detail": "Вложение не найдено"})
            download = query.get("download", [""])[0] == "1"
            disposition = "attachment" if download else "inline"
            safe_ascii = re.sub(r"[^A-Za-z0-9._-]+", "_", str(record.get("name") or "file"))
            encoded_name = quote(str(record.get("name") or "file"), safe="")
            return self._bytes(
                200, body, str(record.get("type") or "application/octet-stream"),
                disposition=(
                    f"{disposition}; filename=\"{safe_ascii or 'file'}\"; "
                    f"filename*=UTF-8''{encoded_name}"
                ),
            )
        if path == "/api/public-config":
            self._ensure_user_context()
            public_query = parse_qs(parsed.query)
            preview_variant = public_query.get("preview_funnel", [""])[0]
            preview_marketer_variant = public_query.get("preview_marketer_variant", [""])[0]
            experiment = (
                db.experiment_preview_assignment(preview_variant, preview_marketer_variant)
                if preview_variant in ("marketer", "control")
                else db.current_experiment_assignment()
            )
            counter_id = "" if db.current_user_is_ikp() else resolve_metrika_counter_id(
                experiment.get("variant", ""),
                settings.yandex_metrika_counter_id,
                settings.yandex_metrika_marketer_counter_id,
            )
            dedicated_marketer_counter = bool(
                experiment.get("variant") == "marketer"
                and settings.yandex_metrika_marketer_counter_id.isdigit()
                and counter_id == settings.yandex_metrika_marketer_counter_id
            )
            psychology_offer_url = _psychology_offer_url()
            personal_data_policy_url = _public_https_url(
                settings.personal_data_policy_url
            )
            psychology_test_payment = False
            return self._json(200, {
                "yandex_metrika_counter_id": counter_id if counter_id.isdigit() else "",
                "yandex_metrika_marketer_counter_active": dedicated_marketer_counter,
                "experiment": experiment,
                "is_test": bool(db.is_test_user() or experiment.get("preview")),
                "marketer_examination_texts": db.admin_marketer_examination_texts(),
                "online_payments_enabled": bool(
                    settings.online_payments_enabled and yookassa.configured()
                ),
                "psychology_session_payments_enabled": bool(
                    psychology_test_payment
                    or (settings.online_payments_enabled and yookassa.configured())
                ),
                "psychology_session_payment_test_mode": psychology_test_payment,
                "psychology_offer_url": psychology_offer_url,
                "personal_data_policy_url": personal_data_policy_url,
                "payment_receipt_email_required": bool(settings.yookassa_receipts_enabled),
                "company_suggestions_enabled": company_suggestions.configured(),
                "telegram_feed_enabled": telegram_feed.configured(),
            })
        if path == "/api/bot/manager-notifications":
            if not bot_token_valid(self.headers.get("Authorization", "")):
                return self._json(401, {"detail": "Неверные данные интеграции"})
            query = parse_qs(parsed.query)
            try:
                provider = query.get("provider", [""])[0]
                limit = max(1, min(50, int(query.get("limit", ["20"])[0])))
                _refresh_due_lab_result_notifications()
                user_notifications = db.claim_system_notifications(
                    provider, min(5, limit),
                )
                remaining = limit - len(user_notifications)
                if remaining > 0:
                    user_notifications += db.claim_weight_reminder_notifications(
                        provider, min(5, remaining),
                    )
                remaining = limit - len(user_notifications)
                if remaining > 0:
                    user_notifications += db.claim_user_notifications(
                        provider, min(5, remaining),
                    )
                remaining = limit - len(user_notifications)
                if remaining > 0:
                    user_notifications += db.claim_user_result_notifications(
                        provider, min(5, remaining),
                    )
                remaining = limit - len(user_notifications)
                if remaining > 0:
                    user_notifications += db.claim_broadcast_notifications(
                        provider, min(5, remaining),
                    )
                manager_notifications = db.claim_manager_notifications(
                    provider, max(1, limit - len(user_notifications)),
                ) if len(user_notifications) < limit else []
                return self._json(200, {
                    "notifications": user_notifications + manager_notifications,
                })
            except (ValueError, TypeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/favicon.ico":
            return self._send_file(STATIC_DIR / "favicon.svg", "image/svg+xml; charset=utf-8")
        if path.startswith("/ikp/"):
            access_token = path.removeprefix("/ikp/").strip("/")
            self._ensure_user_context()
            try:
                db.record_ikp_access(access_token, db.current_chel_id())
            except ValueError as exc:
                return self._json(404, {"detail": str(exc)})
            db.record_device_access(self.headers.get("User-Agent", ""))
            return self._send_file(BASE_DIR / "index.html", "text/html; charset=utf-8")
        if path.startswith("/masterclass/"):
            access_token = path.removeprefix("/masterclass/").strip("/")
            self._ensure_user_context()
            try:
                db.record_masterclass_access(access_token, db.current_chel_id())
            except ValueError as exc:
                return self._json(404, {"detail": str(exc)})
            db.record_device_access(self.headers.get("User-Agent", ""))
            return self._send_file(
                BASE_DIR / "index.html", "text/html; charset=utf-8",
                allow_metrika_frame=True,
            )
        if path == "/api/ready":
            database_ready = False
            try:
                with db.connection() as conn:
                    database_ready = conn.execute("SELECT 1").fetchone()[0] == 1
            except Exception:
                database_ready = False
            messenger_auth_ready = bool(settings.bot_integration_secret) and (
                settings.app_env != "production" or settings.public_base_url.startswith("https://")
            )
            ready = database_ready and ai_configured() and messenger_auth_ready
            return self._json(200 if ready else 503, {
                "status": "ready" if ready else "not_ready",
                "database": "ok" if database_ready else "error",
                "ai_configured": ai_configured(),
                "messenger_auth_configured": messenger_auth_ready,
                "max_auth_configured": messenger_auth_ready,
            })
        if path in {"/dashboard", "/admin"}:
            return self._send_file(BASE_DIR / "dashboard.html", "text/html; charset=utf-8")
        if path == "/manager":
            return self._send_file(BASE_DIR / "manager.html", "text/html; charset=utf-8")
        if path == "/manifest.webmanifest":
            return self._send_file(
                BASE_DIR / "manifest.webmanifest",
                "application/manifest+json; charset=utf-8",
            )
        if path == "/manager-manifest.webmanifest":
            return self._send_file(
                BASE_DIR / "manager-manifest.webmanifest",
                "application/manifest+json; charset=utf-8",
            )
        if path == "/service-worker.js":
            return self._send_file(
                BASE_DIR / "service-worker.js",
                "application/javascript; charset=utf-8",
            )
        if path.startswith("/static/"):
            name = path.removeprefix("/static/")
            if name not in ALLOWED_STATIC:
                return self._json(404, {"detail": "Файл не найден"})
            mime = mimetypes.guess_type(name)[0] or "application/octet-stream"
            content_type = (
                f"{mime}; charset=utf-8"
                if mime.startswith("text/") or mime in {
                    "application/javascript", "application/json", "image/svg+xml",
                }
                else mime
            )
            immutable = bool(re.search(r"\.[0-9a-f]{12}\.(?:css|js)$", name))
            return self._send_file(
                STATIC_DIR / name,
                content_type,
                cache_control=(
                    "public, max-age=31536000, immutable" if immutable else "no-store"
                ),
            )
        if path in {
            "/api/admin/dashboard", "/api/admin/table", "/api/admin/ai-costs",
            "/api/admin/analytics", "/api/admin/retention", "/api/admin/metric2",
            "/api/admin/service-results",
            "/api/admin/experiments",
            "/api/admin/content-texts",
            "/api/admin/assistant-personality",
            "/api/admin/ikp",
            "/api/admin/funnel-monitor", "/api/admin/funnel-monitor/preview",
            "/api/admin/checkup-reoffers",
            "/api/admin/broadcasts",
            "/api/admin/schedule-revenue",
            "/api/admin/sales-dynamics",
        }:
            if not self._admin_authorized():
                return
            if path == "/api/admin/funnel-monitor":
                return self._json(200, {
                    "settings": db.admin_funnel_monitor_settings(),
                    "integration_configured": funnel_monitor.configured(),
                })
            if path == "/api/admin/funnel-monitor/preview":
                try:
                    return self._json(200, funnel_monitor.build_report())
                except (ValueError, TypeError) as exc:
                    return self._json(422, {"detail": str(exc)})
            if path == "/api/admin/checkup-reoffers":
                diagnostics = db.admin_checkup_reoffer_diagnostics()
                diagnostics["schedule_configured"] = examination_schedule.configured()
                diagnostics["public_url_configured"] = bool(settings.public_base_url)
                diagnostics["settings"] = db.admin_checkup_reoffer_settings()
                diagnostics["checks"] = {
                    "enabled": diagnostics["settings"]["enabled"],
                    "chelovekgrafik_configured": diagnostics["schedule_configured"],
                    "schedule_has_rows": diagnostics["schedule"]["rows"] > 0,
                    "schedule_is_fresh": diagnostics["schedule"]["fresh"],
                    "public_url_configured": diagnostics["public_url_configured"],
                    "outbox_without_failures": diagnostics["outbox"].get("exhausted", 0) == 0,
                }
                return self._json(200, diagnostics)
            if path == "/api/admin/broadcasts":
                return self._json(200, db.admin_broadcast_report())
            if path == "/api/admin/schedule-revenue":
                query = parse_qs(parsed.query)
                try:
                    sheets = examination_schedule.available_month_sheets()
                    requested_sheet = query.get("sheet_id", [""])[0]
                    if not requested_sheet and sheets:
                        default_sheet = examination_schedule.default_month_sheet(sheets)
                        requested_sheet = default_sheet["id"] if default_sheet else ""
                    if not requested_sheet:
                        return self._json(200, {"sheets": [], "report": None})
                    source = examination_schedule.monthly_sheet_report(requested_sheet, sheets)
                    report = db.admin_schedule_revenue_report(
                        source["rows"], source["sheet"]["month"],
                    )
                    report["sheet"] = source["sheet"]
                    report["diagnostics"] = source["diagnostics"]
                    return self._json(200, {"sheets": sheets, "report": report})
                except examination_schedule.ExaminationScheduleUnavailable as exc:
                    return self._json(503, {"detail": str(exc)})
                except (ValueError, TypeError) as exc:
                    return self._json(422, {"detail": str(exc)})
            if path == "/api/admin/sales-dynamics":
                query = parse_qs(parsed.query)
                try:
                    return self._json(200, db.admin_sales_dynamics(
                        query.get("granularity", ["day"])[0],
                    ))
                except ValueError as exc:
                    return self._json(422, {"detail": str(exc)})
            if path == "/api/admin/dashboard":
                return self._json(200, db.admin_dashboard())
            if path == "/api/admin/ikp":
                return self._json(200, db.admin_ikp_report())
            query = parse_qs(parsed.query)
            if path == "/api/admin/service-results":
                try:
                    if query.get("refresh", [""])[0] == "1":
                        analytics.refresh_reports()
                    return self._json(200, analytics.service_result_report(
                        query.get("period", ["30"])[0],
                        query.get("date_from", [""])[0],
                        query.get("date_to", [""])[0],
                        query.get("date_basis", ["any"])[0],
                        background=True,
                    ))
                except analytics.ReportBuilding:
                    return self._json(202, {"status": "building", "retry_after_ms": 1500})
                except analytics.ReportBuildFailed as exc:
                    return self._json(503, {"detail": f"Не удалось рассчитать отчёт: {exc}"})
                except (ValueError, TypeError) as exc:
                    return self._json(422, {"detail": str(exc)})
            if path == "/api/admin/experiments":
                query = parse_qs(parsed.query)
                try:
                    report = db.admin_experiment_report(query.get("period", ["30"])[0])
                    report["yandex_marketer_counter_configured"] = bool(
                        settings.yandex_metrika_marketer_counter_id.isdigit()
                    )
                    return self._json(200, report)
                except (ValueError, TypeError) as exc:
                    return self._json(422, {"detail": str(exc)})
            if path == "/api/admin/content-texts":
                return self._json(200, {
                    "examinations": db.list_examinations(),
                    "sections": [{
                        "id": "marketer_examinations",
                        "title": "Экран дополнительных обследований",
                        "values": db.admin_marketer_examination_texts(),
                    }],
                })
            if path == "/api/admin/assistant-personality":
                return self._json(200, {
                    "settings": db.admin_assistant_personality_settings(),
                    "profiles": db.admin_assistant_personality_profiles(),
                    "presets": db.ASSISTANT_PERSONALITY_PRESETS,
                    "test_branch_models": db.TEST_BRANCH_MODEL_OPTIONS,
                    "provider_options": db.CHAT_PROVIDER_OPTIONS,
                    "openai_models": db.OPENAI_CHAT_MODEL_OPTIONS,
                })
            if path == "/api/admin/metric2":
                try:
                    if query.get("refresh", [""])[0] == "1":
                        analytics.refresh_reports()
                    report = analytics.metric2_report(
                        query.get("period", ["30"])[0],
                        query.get("device", [""])[0],
                        query.get("method", [""])[0],
                        query.get("source", [""])[0],
                        query.get("date_from", [""])[0],
                        query.get("date_to", [""])[0],
                        query.get("flow", ["standard"])[0],
                        background=True,
                    )
                    report["examinations"] = db.list_examinations()
                    report["marketer_examination_texts"] = db.admin_marketer_examination_texts()
                    if report.get("flow") == "masterclass":
                        masterclasses = db.admin_masterclass_report()
                        test_company = "Тестовая ветка Метрики 2.0"
                        source_key, inn, company, code, _ = db.normalize_masterclass_identity(
                            "", test_company, "masterclass_1",
                        )
                        test_link = db.provision_masterclass_access(
                            inn, company, code, _masterclass_access_token(source_key),
                            is_test=True,
                        )
                        masterclasses["test_url"] = (
                            f"{settings.public_base_url}/masterclass/{test_link['access_token']}"
                        )
                        masterclasses["test_path"] = (
                            f"/masterclass/{test_link['access_token']}"
                        )
                        report["masterclasses"] = masterclasses
                    return self._json(200, report)
                except analytics.ReportBuilding:
                    return self._json(202, {"status": "building", "retry_after_ms": 1500})
                except analytics.ReportBuildFailed as exc:
                    return self._json(503, {"detail": f"Не удалось рассчитать отчёт: {exc}"})
                except (ValueError, TypeError) as exc:
                    return self._json(422, {"detail": str(exc)})
            if path == "/api/admin/analytics":
                try:
                    if query.get("refresh", [""])[0] == "1":
                        analytics.refresh_reports()
                    period = query.get("period", ["30"])[0]
                    report = analytics.admin_report(
                        period,
                        query.get("device", [""])[0],
                        query.get("method", [""])[0],
                        query.get("source", [""])[0],
                        int(query.get("recent_page", ["1"])[0]),
                        int(query.get("recent_limit", ["25"])[0]),
                        query.get("date_from", [""])[0],
                        query.get("date_to", [""])[0],
                        background=True,
                    )
                    report["manager_attribution"] = db.admin_manager_attribution(
                        period,
                        query.get("date_from", [""])[0],
                        query.get("date_to", [""])[0],
                    )
                    report["summary"]["new_users"] = db.admin_first_arrival_count(
                        period,
                        query.get("date_from", [""])[0],
                        query.get("date_to", [""])[0],
                    )
                    return self._json(200, report)
                except analytics.ReportBuilding:
                    return self._json(202, {"status": "building", "retry_after_ms": 1500})
                except analytics.ReportBuildFailed as exc:
                    return self._json(503, {"detail": f"Не удалось рассчитать отчёт: {exc}"})
                except (ValueError, TypeError) as exc:
                    return self._json(422, {"detail": str(exc)})
            if path == "/api/admin/retention":
                try:
                    return self._json(200, analytics.retention_report(
                        query.get("period", ["30"])[0],
                        query.get("branch", [""])[0],
                    ))
                except (ValueError, TypeError) as exc:
                    return self._json(422, {"detail": str(exc)})
            if path == "/api/admin/ai-costs":
                try:
                    return self._json(200, db.admin_ai_costs(
                        query.get("period", ["30"])[0],
                        int(query.get("limit", ["100"])[0]),
                    ))
                except (ValueError, TypeError) as exc:
                    return self._json(422, {"detail": str(exc)})
            try:
                return self._json(200, db.admin_table(
                    query.get("name", [""])[0],
                    query.get("query", [""])[0],
                    int(query.get("limit", ["25"])[0]),
                    int(query.get("offset", ["0"])[0]),
                    query.get("created_from", [""])[0],
                    query.get("created_to", [""])[0],
                    query.get("sort", [""])[0],
                    query.get("order", ["desc"])[0],
                ))
            except (ValueError, TypeError):
                return self._json(422, {"detail": "Некорректные параметры таблицы"})
        if path == "/api/admin/managers":
            if not self._admin_authorized():
                return
            return self._json(200, db.admin_list_staff())
        if path == "/api/admin/examinations":
            if not self._admin_authorized():
                return
            return self._json(200, db.list_examinations())
        if path.startswith("/api/manager/"):
            manager = self._manager_authorized()
            if not manager:
                return
            if path == "/api/manager/me":
                return self._json(200, manager)
            if path == "/api/manager/conversations":
                query = parse_qs(parsed.query)
                try:
                    return self._json(200, db.manager_list_conversations(
                        query.get("query", [""])[0],
                        query.get("queue", ["open"])[0],
                        int(query.get("limit", ["100"])[0]),
                        query.get("include_related", ["0"])[0] == "1",
                        manager.get("role", "manager"),
                        manager["id"],
                    ))
                except (ValueError, TypeError) as exc:
                    return self._json(422, {"detail": str(exc)})
            suffix = path.removeprefix("/api/manager/conversations/").strip("/")
            if suffix.endswith("/lab-results"):
                conversation_id = suffix.removesuffix("/lab-results").strip("/")
                if manager.get("role", "manager") not in {"manager", "doctor"}:
                    return self._json(403, {
                        "detail": "Результаты доступны только менеджеру или врачу",
                    })
                detail = db.manager_conversation_detail(
                    conversation_id, manager.get("role", "manager"),
                )
                if not detail:
                    return self._json(404, {"detail": "Диалог не найден"})
                return self._json(200, _manager_lab_results_payload(detail))
            conversation_id = suffix
            if conversation_id and "/" not in conversation_id:
                detail = db.manager_conversation_detail(
                    conversation_id, manager.get("role", "manager"),
                )
                if not detail:
                    return self._json(404, {"detail": "Диалог не найден"})
                return self._json(200, detail)
            return self._json(404, {"detail": "Маршрут панели менеджера не найден"})
        if path in {"/", "/result", "/result/"}:
            splitter_tracking.notify_async(
                splitter_tracking.tracking_from_query(parse_qs(parsed.query)),
                splitter_tracking.SERVER_STAGE,
            )
        self._ensure_user_context()
        if path in {"/", "/result", "/result/"}:
            branch_token = parse_qs(parsed.query).get("branch", [""])[0]
            if branch_token:
                db.apply_ai_branch_link(branch_token)
                # Never leave the secret branch token in the address bar, browser
                # history, referrer or Yandex Metrika page URL.
                self.send_response(303)
                self._send_security_headers()
                self.send_header("Location", path)
                self.send_header("Cache-Control", "no-store")
                self._send_identity_cookie()
                self.end_headers()
                return
            db.record_device_access(self.headers.get("User-Agent", ""))
            return self._send_file(
                BASE_DIR / "index.html",
                "text/html; charset=utf-8",
                allow_metrika_frame=True,
            )
        if path == "/api/agents":
            return self._json(200, public_agents())
        if path == "/api/me":
            identities = db.current_external_identities()
            onboarding = db.get_onboarding()
            masterclass_entry = db.current_masterclass_access()
            return self._json(200, {
                "chel_id": db.current_chel_id(),
                "authenticated": bool(identities),
                "provider": identities[0]["provider"] if identities else None,
                "providers": [identity["provider"] for identity in identities],
                "result_entry": db.current_user_has_result_entry(),
                "ikp_access": db.current_user_is_ikp(),
                "psychology_conversation_id": (
                    db.current_masterclass_psychology_conversation_id()
                ),
                "entry_route": str(onboarding.get("entry_route") or ""),
                "entry_route_choice_required": db.entry_route_choice_required(),
                "chat_guides": db.current_user_chat_guides(),
                "masterclass_path": (
                    f"/masterclass/{masterclass_entry['access_token']}"
                    if masterclass_entry and masterclass_entry.get("access_token") else ""
                ),
                "messengers": {
                    "telegram": {"configured": bool(settings.telegram_bot_auth_url)},
                    "max": {"configured": bool(settings.max_bot_auth_url)},
                },
            })
        if path == "/api/memories":
            return self._json(200, db.list_memories())
        if path == "/api/health-passport":
            return self._json(200, db.get_health_passport())
        if path == "/api/masterclass-entry":
            entry = db.current_masterclass_access()
            if not entry:
                return self._json(404, {"detail": "Ссылка мастер-класса не найдена"})
            return self._json(200, {
                **entry,
                "test_payment_token": db.masterclass_test_payment_token(entry),
            })
        if path == "/api/masterclass-practices/pdf":
            entry = db.current_masterclass_access()
            if not entry:
                return self._json(404, {"detail": "Ссылка мастер-класса не найдена"})
            try:
                pdf = build_masterclass_practices_pdf(entry.get("company", ""))
                return self._bytes(
                    200, pdf, "application/pdf",
                    disposition="attachment; filename=masterclass-practices.pdf; filename*=UTF-8''5-%D0%BF%D1%80%D0%B0%D0%BA%D1%82%D0%B8%D0%BA-%D0%B4%D0%BB%D1%8F-%D0%B2%D0%BE%D1%81%D1%81%D1%82%D0%B0%D0%BD%D0%BE%D0%B2%D0%BB%D0%B5%D0%BD%D0%B8%D1%8F.pdf",
                )
            except Exception:
                _record_server_error("Ошибка формирования PDF практик мастер-класса")
                return self._json(500, {"detail": "Не удалось сформировать PDF. Попробуйте ещё раз"})
        if path == "/api/health-passport/pdf":
            passport = db.get_health_passport()
            if passport.get("status") != "ready":
                return self._json(404, {"detail": "Паспорт здоровья ещё не создан"})
            try:
                pdf = build_health_passport_pdf(
                    {**passport.get("content", {}), "generated_at": passport.get("generated_at")},
                    db.get_profile(),
                )
                return self._bytes(
                    200, pdf, "application/pdf",
                    disposition="attachment; filename=health-passport.pdf; filename*=UTF-8''%D0%9F%D0%B0%D1%81%D0%BF%D0%BE%D1%80%D1%82-%D0%B7%D0%B4%D0%BE%D1%80%D0%BE%D0%B2%D1%8C%D1%8F.pdf",
                )
            except Exception:
                _record_server_error("Ошибка формирования PDF паспорта здоровья")
                return self._json(500, {"detail": "Не удалось сформировать PDF. Попробуйте ещё раз"})
        if path == "/api/profile":
            return self._json(200, db.get_profile())
        if path == "/api/body-symptoms":
            return self._json(200, db.list_body_symptoms())
        if path == "/api/health-history":
            return self._json(200, db.list_health_history())
        if path == "/api/onboarding":
            return self._json(200, public_onboarding(
                db.get_onboarding(), db.get_profile(), db.list_examinations(),
                db.list_body_symptoms(status="active", limit=20),
            ))
        if path == "/api/purchases":
            return self._json(200, {"purchases": db.list_payment_orders()})
        if path == "/api/consultations":
            return self._json(200, {"consultations": db.list_paid_consultations()})
        if path == "/api/psychology-sessions":
            try:
                conversation_id = parse_qs(parsed.query).get("conversation_id", [""])[0]
                return self._json(200, db.psychology_session_summary(conversation_id))
            except ValueError as exc:
                return self._json(422, {"detail": str(exc)})
        if path.startswith("/api/payments/"):
            order_id = path.removeprefix("/api/payments/").strip("/")
            order = db.payment_order_private(order_id)
            if not order:
                return self._json(404, {"detail": "Заказ не найден"})
            try:
                if order.get("provider_payment_id") and order.get("status") not in {"succeeded", "canceled"}:
                    verified = yookassa.get_payment(order["provider_payment_id"])
                    order = db.apply_yookassa_status(order_id, verified)
                    if order.get("status") == "succeeded" and order.get("paid"):
                        _fulfill_consultation_payment(order)
                        _notify_psychology_payment(order)
                else:
                    order = db.public_payment_order(order_id)
                _notify_psychology_payment(order)
                return self._json(200, {"order": order})
            except (ValueError, yookassa.YooKassaUnavailable) as exc:
                return self._json(502, {"detail": str(exc)})
        if path.startswith("/api/handoff-preview/"):
            conversation_id = path.removeprefix("/api/handoff-preview/")
            item = db.get_conversation(conversation_id)
            if not item or item.get("dialog_type") == "psychology_support":
                return self._json(404, {"detail": "Диалог не найден"})
            try:
                context = json.loads(item.get("context_summary") or "{}")
            except json.JSONDecodeError:
                context = {}
            return self._json(200, {
                "ticket_id": item.get("human_ticket_id"),
                "goal": context.get("user_goal", ""),
                "topic": context.get("current_topic", ""),
                "facts": context.get("known_facts", []),
                "open_questions": context.get("open_questions", []),
                "active_agent": item.get("active_agent"),
            })
        if path == "/api/conversations":
            return self._json(200, db.list_conversations())
        if path == "/api/conversations/unread":
            return self._json(200, {"unread_counts": db.conversation_unread_counts()})
        if path == "/api/weight-control/reminders":
            query = parse_qs(parsed.query)
            try:
                return self._json(200, db.list_weight_control_reminders(
                    query.get("conversation_id", [""])[0],
                ))
            except ValueError as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/weight-control/diary":
            query = parse_qs(parsed.query)
            try:
                conversation_id = query.get("conversation_id", [""])[0]
                state = db.get_weight_control_state(conversation_id)
                if not state:
                    raise ValueError("Дневник питания не найден")
                if state.get("stage") in {"analysis", "readiness"}:
                    db.ensure_weight_control_program(conversation_id)
                return self._json(200, db.weight_control_diary(conversation_id))
            except ValueError as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/weight-control/body-measurements":
            query = parse_qs(parsed.query)
            try:
                return self._json(200, db.weight_control_body_measurements(
                    query.get("conversation_id", [""])[0],
                ))
            except ValueError as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/weight-control/personality":
            query = parse_qs(parsed.query)
            try:
                return self._json(200, db.weight_control_personality(
                    query.get("conversation_id", [""])[0],
                ))
            except ValueError as exc:
                return self._json(422, {"detail": str(exc)})
        if path.startswith("/api/conversations/") and path.endswith("/updates"):
            conversation_id = path.removeprefix("/api/conversations/").removesuffix("/updates").strip("/")
            item = db.get_conversation(conversation_id)
            if not item or item.get("dialog_type") == "psychology_support":
                return self._json(404, {"detail": "Диалог не найден"})
            query = parse_qs(parsed.query)
            try:
                after_id = int(query.get("after_id", ["0"])[0])
            except (ValueError, TypeError):
                return self._json(422, {"detail": "Некорректный идентификатор сообщения"})
            return self._json(200, {
                "conversation_id": conversation_id,
                "ai_enabled": bool(item.get("ai_enabled", 1)),
                "human_status": item.get("human_status", "none"),
                "human_ticket_id": item.get("human_ticket_id"),
                "human_channel": item.get("human_channel"),
                "messages": db.list_messages_after(conversation_id, after_id),
                "deleted_message_ids": db.list_message_deletions(conversation_id),
                "unread_counts": db.conversation_unread_counts(),
            })
        if path.startswith("/api/conversations/"):
            conversation_id = path.removeprefix("/api/conversations/")
            item = db.get_conversation(conversation_id)
            if not item or item.get("dialog_type") == "psychology_support":
                return self._json(404, {"detail": "Диалог не найден"})
            return self._json(200, {**item, "messages": db.list_messages(conversation_id), "handoffs": db.list_handoffs(conversation_id)})
        return self._json(404, {"detail": "Маршрут не найден"})

    def do_POST(self) -> None:
        path = urlparse(self.path).path
        if path == "/api/bot/feed-posts":
            if not bot_token_valid(self.headers.get("Authorization", "")):
                return self._json(401, {"detail": "Неверные данные интеграции"})
            if not settings.telegram_feed_enabled:
                return self._json(409, {"detail": "Лента Telegram отключена"})
            try:
                result = db.upsert_telegram_feed_post(self._read_json(max_bytes=64_000))
                return self._json(200, result)
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path in {"/auth/max", "/auth/messenger"}:
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except (TypeError, ValueError):
                length = 0
            if length <= 0 or length > 4_000:
                return self._json(400, {"detail": "Некорректное подтверждение входа"})
            try:
                payload = parse_qs(self.rfile.read(length).decode("utf-8"))
            except (UnicodeDecodeError, ValueError):
                return self._json(400, {"detail": "Некорректное подтверждение входа"})
            return self._consume_messenger_login(payload.get("t", [""])[0])
        if path == "/api/integrations/ikp/access":
            if not ikp_token_valid(self.headers.get("Authorization", "")):
                return self._json(401, {"detail": "Неверные данные интеграции ИКП"})
            try:
                payload = self._read_json(max_bytes=4_000)
                source_key, inn, company = db.normalize_ikp_identity(
                    payload.get("inn", ""), payload.get("company", ""),
                )
                access_token = _ikp_access_token(source_key)
                link = db.provision_ikp_access(inn, company, access_token)
                return self._json(200, {
                    "id": link["id"], "inn": link["inn"], "company": link["company"],
                    "url": f"{settings.public_base_url}/ikp/{link['access_token']}",
                })
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/integrations/ikp/masterclass":
            if not ikp_token_valid(self.headers.get("Authorization", "")):
                return self._json(401, {"detail": "Неверные данные интеграции ИКП"})
            try:
                payload = self._read_json(max_bytes=4_000)
                source_key, inn, company, code, name = db.normalize_masterclass_identity(
                    payload.get("inn", ""), payload.get("company", ""),
                    payload.get("masterclass_code", ""),
                )
                access_token = _masterclass_access_token(source_key)
                link = db.provision_masterclass_access(
                    inn, company, code, access_token,
                )
                return self._json(200, {
                    "id": link["id"], "inn": link["inn"],
                    "company": link["company"],
                    "masterclass_code": code, "masterclass_name": name,
                    "url": f"{settings.public_base_url}/masterclass/{link['access_token']}",
                })
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/admin/funnel-monitor/settings":
            if not self._admin_authorized():
                return
            try:
                payload = self._read_json(max_bytes=32_000)
                return self._json(200, {
                    "settings": db.admin_update_funnel_monitor_settings(payload),
                    "integration_configured": funnel_monitor.configured(),
                })
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/admin/content-texts/marketer-examinations":
            if not self._admin_authorized():
                return
            try:
                payload = self._read_json(max_bytes=64_000)
                return self._json(200, {
                    "values": db.admin_update_marketer_examination_texts(payload),
                })
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/admin/funnel-monitor/test":
            if not self._admin_authorized():
                return
            try:
                payload = self._read_json(max_bytes=4_000)
                analysis = str(payload.get("analysis") or "all")
                result = funnel_monitor.send_report(test=True, analysis=analysis)
                return self._json(202, {
                    "status": result["connector"].get("status", "queued"),
                    "report_id": result["payload"]["report_id"],
                    "analysis": result["payload"]["analysis"],
                    "analysis_label": result["payload"]["analysis_label"],
                })
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
            except funnel_monitor.FunnelMonitorUnavailable as exc:
                return self._json(503, {"detail": str(exc)})
        if path == "/api/admin/checkup-reoffers/settings":
            if not self._admin_authorized():
                return
            try:
                payload = self._read_json(max_bytes=4_000)
                if not isinstance(payload.get("enabled"), bool):
                    raise ValueError("Параметр enabled должен быть логическим")
                return self._json(200, {
                    "settings": db.admin_update_checkup_reoffer_settings(payload["enabled"]),
                })
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/admin/checkup-reoffers/check-schedule":
            if not self._admin_authorized():
                return
            try:
                result = examination_schedule.sync_now()
                diagnostics = db.admin_checkup_reoffer_diagnostics()
                return self._json(200, {"sync": result, "diagnostics": diagnostics})
            except examination_schedule.ExaminationScheduleUnavailable as exc:
                return self._json(503, {"detail": str(exc)})
            except Exception:
                return self._json(503, {
                    "detail": "Сервис chelovekgrafik вернул неожиданный ответ",
                })
        if path == "/api/admin/checkup-reoffers/test-send":
            if not self._admin_authorized():
                return
            try:
                payload = self._read_json(max_bytes=4_000)
                result = db.queue_test_checkup_reoffer(
                    payload.get("identifier", ""), settings.public_base_url,
                    payload.get("audience_group", ""),
                )
                return self._json(202, result)
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path in {"/api/admin/broadcasts", "/api/admin/broadcasts/test"}:
            if not self._admin_authorized():
                return
            try:
                payload = self._read_json(max_bytes=32_000)
                test_chel_id = (
                    str(payload.get("chel_id") or "").strip()
                    if path.endswith("/test") else ""
                )
                if path.endswith("/test") and not test_chel_id:
                    raise ValueError("Укажите chel_id для тестовой отправки")
                if not path.endswith("/test") and str(
                    payload.get("confirmation") or ""
                ).strip().upper() != "ОТПРАВИТЬ":
                    raise ValueError(
                        "Подтвердите массовую рассылку словом ОТПРАВИТЬ"
                    )
                result = db.create_broadcast_campaign(
                    payload, test_chel_id=test_chel_id,
                )
                return self._json(202, result)
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/splitter/event":
            try:
                payload = self._read_json(max_bytes=4_000)
                tracking = splitter_tracking.tracking_from_payload(payload)
                event = str(payload.get("event", ""))
                if not tracking or event not in splitter_tracking.CLIENT_STAGES:
                    raise ValueError("Некорректное событие доставки")
                result = splitter_tracking.notify(tracking, event)
                if result == "failed":
                    return self._json(503, {"status": "retry"})
                return self._json(202, {"status": result})
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/payments/yookassa/webhook":
            try:
                payload = self._read_json(max_bytes=128_000)
                event = str(payload.get("event", ""))
                notification = payload.get("object")
                if event not in {"payment.succeeded", "payment.canceled", "payment.waiting_for_capture"}:
                    return self._json(200, {"status": "ignored"})
                if not isinstance(notification, dict):
                    raise ValueError("Некорректное уведомление ЮKassa")
                provider_id = str(notification.get("id", ""))
                order = db.payment_order_by_provider_id(provider_id)
                if not order:
                    return self._json(200, {"status": "unknown_payment"})
                # The webhook body is never trusted on its own: re-read the payment
                # from YooKassa with server credentials before changing local state.
                verified = yookassa.get_payment(provider_id)
                updated = db.apply_yookassa_status(order["id"], verified)
                order_type = str(
                    updated.get("order_type")
                    or order.get("order_type") or "examinations"
                )
                if updated["status"] == "succeeded" and updated.get("paid"):
                    _fulfill_consultation_payment(updated)
                    _notify_psychology_payment(updated)
                    analytics.record_server_event(
                        order["chel_id"], "payment_completed",
                        {
                            "provider": "yookassa", "result": "succeeded",
                            "order_type": order_type,
                        },
                    )
                    bitrix_payments.notify_verified_payment(
                        order, verified, db.payment_customer_profile(order["chel_id"]),
                    )
                elif updated["status"] == "canceled":
                    analytics.record_server_event(
                        order["chel_id"], "payment_completed",
                        {
                            "provider": "yookassa", "result": "canceled",
                            "order_type": order_type,
                        },
                    )
                return self._json(200, {"status": updated["status"]})
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(400, {"detail": str(exc)})
            except yookassa.YooKassaUnavailable as exc:
                return self._json(503, {"detail": str(exc)})
            except bitrix_payments.BitrixConnectorUnavailable as exc:
                # YooKassa will retry the webhook. The connector deduplicates by
                # local order ID if an earlier attempt was already accepted.
                return self._json(503, {"detail": str(exc)})
        if path == "/api/bot/manager-bind":
            if not bot_token_valid(self.headers.get("Authorization", "")):
                return self._json(401, {"detail": "Неверные данные интеграции"})
            try:
                payload = self._read_json()
                binding = db.bind_staff_messenger(
                    str(payload.get("token", "")), str(payload.get("provider", "")),
                    payload.get("provider_user_id", ""), payload.get("chat_id", ""),
                )
                return self._json(200, {
                    **binding, "manager_url": f"{settings.public_base_url}/manager",
                })
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/bot/broadcast-vote":
            if not bot_token_valid(self.headers.get("Authorization", "")):
                return self._json(401, {"detail": "Неверные данные интеграции"})
            try:
                payload = self._read_json(max_bytes=4_000)
                return self._json(200, db.record_broadcast_vote(
                    str(payload.get("provider") or ""),
                    str(payload.get("provider_user_id") or ""),
                    str(payload.get("callback_data") or ""),
                ))
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path.startswith("/api/bot/manager-notifications/") and path.endswith("/ack"):
            if not bot_token_valid(self.headers.get("Authorization", "")):
                return self._json(401, {"detail": "Неверные данные интеграции"})
            try:
                notification_id = int(
                    path.removeprefix("/api/bot/manager-notifications/").removesuffix("/ack").strip("/")
                )
                payload = self._read_json()
                if not isinstance(payload.get("success"), bool):
                    raise ValueError("success должен быть true или false")
                if notification_id <= -db.BROADCAST_NOTIFICATION_ID_OFFSET:
                    broadcast_id = abs(notification_id) - db.BROADCAST_NOTIFICATION_ID_OFFSET
                    acknowledged = db.acknowledge_broadcast_notification(
                        broadcast_id, str(payload.get("lease_token", "")),
                        payload["success"], str(payload.get("error", "")),
                    )
                elif notification_id <= -db.SYSTEM_NOTIFICATION_ID_OFFSET:
                    system_id = abs(notification_id) - db.SYSTEM_NOTIFICATION_ID_OFFSET
                    acknowledged = db.acknowledge_system_notification(
                        system_id, str(payload.get("lease_token", "")),
                        payload["success"], str(payload.get("error", "")),
                    )
                elif notification_id <= -db.WEIGHT_REMINDER_NOTIFICATION_ID_OFFSET:
                    reminder_id = abs(notification_id) - db.WEIGHT_REMINDER_NOTIFICATION_ID_OFFSET
                    acknowledged = db.acknowledge_weight_reminder_notification(
                        reminder_id, str(payload.get("lease_token", "")),
                        payload["success"], str(payload.get("error", "")),
                    )
                elif notification_id <= -db.USER_NOTIFICATION_ID_OFFSET:
                    generic_id = abs(notification_id) - db.USER_NOTIFICATION_ID_OFFSET
                    notification = db.user_notification_details(generic_id)
                    acknowledged = db.acknowledge_user_notification(
                        generic_id,
                        str(payload.get("lease_token", "")), payload["success"],
                        str(payload.get("error", "")),
                    )
                    if (acknowledged and payload["success"] and notification
                            and not notification.get("is_test")):
                        audience_group = str(
                            notification.get("audience_group") or db.PRE_EXAM_GROUP_UNSELECTED
                        )
                        screen = {
                            db.PRE_EXAM_GROUP_PAID: "pre_exam_paid_message",
                            db.PRE_EXAM_GROUP_SELECTED: "pre_exam_selected_message",
                            db.PRE_EXAM_GROUP_UNSELECTED: "pre_exam_unselected_message",
                        }.get(audience_group, "pre_exam_unselected_message")
                        analytics.record_server_event(
                            notification["chel_id"], "pre_exam_reminder_messenger_delivered",
                            {
                                "screen": screen, "context": "reoffer",
                                "source": "pre_exam_reminder",
                                "provider": notification.get("provider", ""),
                                "reoffer_id": notification.get("reoffer_id", 0),
                                "audience_group": audience_group,
                            },
                            session_id=f"reoffer-{notification.get('reoffer_id', 0)}",
                        )
                elif notification_id < 0:
                    acknowledged = db.acknowledge_user_result_notification(
                        abs(notification_id), str(payload.get("lease_token", "")),
                        payload["success"], str(payload.get("error", "")),
                    )
                else:
                    acknowledged = db.acknowledge_manager_notification(
                        notification_id, str(payload.get("lease_token", "")),
                        payload["success"], str(payload.get("error", "")),
                    )
                if not acknowledged:
                    return self._json(409, {"detail": "Уведомление уже обработано или аренда истекла"})
                return self._json(200, {"status": "acknowledged"})
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/manager/login":
            try:
                payload = self._read_json()
                authenticated = db.authenticate_staff(
                    str(payload.get("login", "")), str(payload.get("password", "")),
                )
                if not authenticated:
                    return self._json(401, {"detail": "Неверный логин или пароль"})
                self._manager_session_to_set = authenticated["token"]
                return self._json(200, authenticated["user"])
            except (ValueError, json.JSONDecodeError, UnicodeDecodeError):
                return self._json(401, {"detail": "Неверный логин или пароль"})
        if path == "/api/manager/logout":
            if self.headers.get("X-Consilium-Manager") != "1":
                return self._json(403, {"detail": "Запрос менеджера не подтверждён"})
            token = self._manager_cookie()
            db.revoke_staff_session(token)
            self._clear_manager_session = True
            return self._json(200, {"status": "logged_out"})
        if path == "/api/logout":
            if self.headers.get("X-Consilium-Action") != "logout":
                return self._json(403, {"detail": "Подтвердите выход из аккаунта"})
            db.revoke_user_session(self._user_session_cookie())
            new_chel_id = f"chel_{secrets.token_hex(16)}"
            db.ensure_user(new_chel_id, pending=True)
            db.set_current_chel_id(new_chel_id)
            self._identity_cookie_required = True
            self._clear_user_session = True
            return self._json(200, {
                "status": "logged_out",
                "chel_id": new_chel_id,
            })
        if path == "/api/admin/managers":
            if not self._admin_authorized():
                return
            try:
                payload = self._read_json()
                for key in (
                    "notify_new_requests", "notify_new_messages",
                    "notify_successful_payments",
                ):
                    if key in payload and not isinstance(payload[key], bool):
                        raise ValueError(f"{key} должен быть true или false")
                return self._json(201, db.admin_create_staff(
                    str(payload.get("display_name", "")),
                    str(payload.get("login", "")),
                    str(payload.get("password", "")),
                    telegram_id=payload.get("telegram_id", ""),
                    max_id=payload.get("max_id", ""),
                    role=payload.get("role", "manager"),
                    notify_new_requests=payload.get("notify_new_requests", True),
                    notify_new_messages=payload.get("notify_new_messages", True),
                    notify_successful_payments=payload.get("notify_successful_payments", True),
                ))
            except (ValueError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/admin/users/delete-data":
            if not self._admin_authorized():
                return
            if self.headers.get("X-Consilium-Action") != "delete-user-data":
                return self._json(403, {"detail": "Подтвердите полное удаление данных пользователя"})
            try:
                payload = self._read_json()
                chel_id = str(payload.get("chel_id", "")).strip()
                if str(payload.get("confirmation", "")).strip() != chel_id:
                    raise ValueError("Для подтверждения повторите chel_id без изменений")
                main_result = db.admin_delete_user_data(chel_id)
                analytics_result = analytics.delete_user_data(chel_id)
                deleted = main_result["deleted"] + sum(analytics_result.values())
                if not deleted:
                    return self._json(404, {"detail": "Пользователь с таким chel_id не найден"})
                return self._json(200, {
                    **main_result,
                    "analytics": analytics_result,
                    "deleted": deleted,
                    "status": "deleted",
                })
            except (ValueError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/admin/examinations":
            if not self._admin_authorized():
                return
            try:
                payload = self._read_json()
                return self._json(201, db.admin_create_examination(
                    payload.get("name", ""),
                    payload.get("description", ""),
                    payload.get("includes", ""),
                    payload.get("price"),
                    payload.get("competitor_price"),
                    payload.get("price_without_discount"),
                    payload.get("competitor_label"),
                    payload.get("retail_price_label"),
                    payload.get("discount_price_label"),
                    payload.get("show_competitor_price"),
                    payload.get("show_retail_price"),
                    payload.get("show_discount_price"),
                    payload.get("default_name"),
                ))
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path.startswith("/api/admin/examinations/"):
            if not self._admin_authorized():
                return
            try:
                examination_id = path.removeprefix("/api/admin/examinations/").strip("/")
                payload = self._read_json()
                item = db.admin_update_examination(
                    examination_id,
                    payload.get("name", ""),
                    payload.get("description", ""),
                    payload.get("includes", ""),
                    payload.get("price"),
                    payload.get("competitor_price"),
                    payload.get("price_without_discount"),
                    payload.get("competitor_label"),
                    payload.get("retail_price_label"),
                    payload.get("discount_price_label"),
                    payload.get("show_competitor_price"),
                    payload.get("show_retail_price"),
                    payload.get("show_discount_price"),
                    payload.get("default_name"),
                )
                if not item:
                    return self._json(404, {"detail": "Обследование не найдено"})
                return self._json(200, item)
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path.startswith("/api/admin/managers/") and path.endswith("/messenger-link"):
            if not self._admin_authorized():
                return
            try:
                staff_id = int(
                    path.removeprefix("/api/admin/managers/").removesuffix("/messenger-link").strip("/")
                )
                payload = self._read_json()
                binding = db.create_staff_messenger_token(staff_id, payload.get("provider", ""))
                template = (
                    settings.telegram_bot_auth_url
                    if binding["provider"] == "telegram" else settings.max_bot_auth_url
                )
                if not template or "{token}" not in template:
                    raise ValueError(f"Ссылка бота {binding['provider'].upper()} не настроена")
                return self._json(201, {
                    **binding,
                    "bot_url": template.replace("{token}", quote(binding["token"])),
                })
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path.startswith("/api/admin/managers/"):
            if not self._admin_authorized():
                return
            try:
                staff_id = int(path.removeprefix("/api/admin/managers/").strip("/"))
                payload = self._read_json()
                if "is_active" in payload and not isinstance(payload["is_active"], bool):
                    raise ValueError("is_active должен быть true или false")
                for key in (
                    "notify_new_requests", "notify_new_messages",
                    "notify_successful_payments",
                ):
                    if key in payload and not isinstance(payload[key], bool):
                        raise ValueError(f"{key} должен быть true или false")
                item = db.admin_update_staff(
                    staff_id,
                    display_name=payload.get("display_name"),
                    password=payload.get("password"),
                    is_active=payload.get("is_active"),
                    role=payload.get("role"),
                    telegram_id=payload.get("telegram_id"),
                    max_id=payload.get("max_id"),
                    notify_new_requests=payload.get("notify_new_requests"),
                    notify_new_messages=payload.get("notify_new_messages"),
                    notify_successful_payments=payload.get("notify_successful_payments"),
                )
                if not item:
                    return self._json(404, {"detail": "Менеджер не найден"})
                return self._json(200, item)
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/auth/max/link":
            return self._create_max_auth_link()
        if path == "/api/auth/messenger/link":
            return self._create_messenger_auth_link()
        if path.startswith("/api/manager/conversations/"):
            manager = self._manager_authorized()
            if not manager:
                return
            suffix = path.removeprefix("/api/manager/conversations/")
            if suffix.endswith("/read"):
                conversation_id = suffix.removesuffix("/read").strip("/")
                try:
                    payload = self._read_json()
                    result = db.manager_mark_conversation_read(
                        conversation_id, manager["id"], manager.get("role", "manager"),
                        payload.get("last_message_id"),
                    )
                    if not result:
                        return self._json(404, {"detail": "Диалог не найден"})
                    return self._json(200, result)
                except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                    return self._json(422, {"detail": str(exc)})
            if suffix.endswith("/complete-psychology-session"):
                conversation_id = suffix.removesuffix(
                    "/complete-psychology-session"
                ).strip("/")
                try:
                    session = db.manager_complete_psychology_session(
                        conversation_id,
                        manager["display_name"],
                        manager.get("role", "manager"),
                    )
                    if not session:
                        return self._json(404, {"detail": "Диалог психолога не найден"})
                    detail = db.manager_conversation_detail(
                        conversation_id, manager.get("role", "manager"),
                    )
                    return self._json(200, {
                        "session": session,
                        "detail": detail,
                    })
                except (ValueError, TypeError) as exc:
                    return self._json(422, {"detail": str(exc)})
            if suffix.endswith("/psychology-session-payment-instruction"):
                conversation_id = suffix.removesuffix(
                    "/psychology-session-payment-instruction"
                ).strip("/")
                try:
                    message = db.manager_send_psychology_session_payment_instruction(
                        conversation_id,
                        manager["display_name"],
                        manager.get("role", "manager"),
                    )
                    detail = db.manager_conversation_detail(
                        conversation_id, manager.get("role", "manager"),
                    )
                    return self._json(201, {
                        "message": message,
                        "conversation": detail["conversation"],
                        "detail": detail,
                    })
                except (ValueError, TypeError) as exc:
                    return self._json(422, {"detail": str(exc)})
            if suffix.endswith("/psychology-session-invitation"):
                conversation_id = suffix.removesuffix(
                    "/psychology-session-invitation"
                ).strip("/")
                try:
                    payload = self._read_json(max_bytes=8_000)
                    message = db.manager_send_psychology_session_invitation(
                        conversation_id,
                        manager["display_name"],
                        manager.get("role", "manager"),
                        payload.get("meeting_url", ""),
                        payload.get("meeting_date", ""),
                        payload.get("meeting_time", ""),
                    )
                    detail = db.manager_conversation_detail(
                        conversation_id, manager.get("role", "manager"),
                    )
                    return self._json(201, {
                        "message": message,
                        "conversation": detail["conversation"],
                        "detail": detail,
                    })
                except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                    return self._json(422, {"detail": str(exc)})
            if suffix.endswith("/close"):
                conversation_id = suffix.removesuffix("/close").strip("/")
                conversation = db.manager_close_conversation(
                    conversation_id, manager["display_name"], manager.get("role", "manager"),
                )
                if not conversation:
                    return self._json(404, {"detail": "Диалог не найден"})
                return self._json(200, {"conversation": conversation})
            if suffix.endswith("/reply"):
                conversation_id = suffix.removesuffix("/reply").strip("/")
                try:
                    payload = self._read_json()
                    message = db.manager_add_reply(
                        conversation_id,
                        str(payload.get("message", "")),
                        manager["display_name"],
                        manager.get("role", "manager"),
                    )
                    return self._json(201, {
                        "message": message,
                        "conversation": db.manager_conversation_detail(
                            conversation_id, manager.get("role", "manager"),
                        )["conversation"],
                    })
                except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                    return self._json(422, {"detail": str(exc)})
            if suffix.endswith("/ai-mode"):
                conversation_id = suffix.removesuffix("/ai-mode").strip("/")
                try:
                    payload = self._read_json()
                    if not isinstance(payload.get("enabled"), bool):
                        raise ValueError("Передайте enabled=true или enabled=false")
                    conversation = db.manager_set_ai_enabled(
                        conversation_id,
                        payload["enabled"],
                        manager["display_name"],
                        manager.get("role", "manager"),
                    )
                    if not conversation:
                        return self._json(404, {"detail": "Диалог не найден"})
                    return self._json(200, {"conversation": conversation})
                except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                    return self._json(422, {"detail": str(exc)})
            return self._json(404, {"detail": "Маршрут панели менеджера не найден"})
        self._ensure_user_context()
        if path == "/api/company-suggestions":
            try:
                payload = self._read_json(max_bytes=1_000)
                query = str(payload.get("query", "")).strip()
                if not query.isdigit() or not 4 <= len(query) <= 12:
                    raise ValueError("Введите от 4 до 12 цифр ИНН")
                return self._json(200, {
                    "suggestions": company_suggestions.suggest_companies(
                        query, client_key=self.client_address[0],
                    ),
                })
            except company_suggestions.CompanySuggestionsRateLimited as exc:
                return self._json(429, {"detail": str(exc)})
            except company_suggestions.CompanySuggestionsUnavailable as exc:
                return self._json(503, {"detail": str(exc)})
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/payments/yookassa/create":
            order = None
            try:
                payload = self._read_json()
                if not settings.online_payments_enabled:
                    raise yookassa.YooKassaUnavailable(
                        "Онлайн-оплата временно недоступна"
                    )
                if not yookassa.configured():
                    raise yookassa.YooKassaUnavailable("Онлайн-оплата пока не настроена")
                customer_full_name = self._validate_payment_customer_name(
                    payload.get("customer_full_name")
                )
                state = db.get_onboarding()
                if state["status"] != "payment" or not state["selected_tests"]:
                    raise ValueError("Сначала выберите дополнительные обследования")
                db.update_preferred_name(customer_full_name)
                order = db.create_payment_order()
                private_order = db.payment_order_private(order["id"])
                if private_order.get("provider_payment_id"):
                    # A user may return to the payment screen after the provider
                    # link has expired or the payment has already completed. Read
                    # the current status before reusing any saved redirect URL.
                    verified = yookassa.get_payment(private_order["provider_payment_id"])
                    refreshed = db.apply_yookassa_status(order["id"], verified)
                    if refreshed["status"] != "canceled":
                        _notify_psychology_payment(refreshed)
                        return self._json(200, {"order": refreshed})
                    order = db.create_payment_order()
                    private_order = db.payment_order_private(order["id"])
                return_to_chat = payload.get("return_to_chat") is True
                payment_source = str(payload.get("payment_source", "onboarding")).strip()
                if payment_source not in {"onboarding", "purchases"}:
                    payment_source = "onboarding"
                return_url = (
                    f"{settings.public_base_url}/?payment_return={quote(order['id'])}"
                    f"{'&return_to_chat=1' if return_to_chat else ''}"
                    f"&payment_source={quote(payment_source)}"
                )
                payment = yookassa.create_payment(
                    private_order, return_url, str(payload.get("receipt_email", "")),
                )
                result = db.attach_yookassa_payment(order["id"], payment)
                if result["status"] in {"succeeded", "canceled", "waiting_for_capture"}:
                    result = db.apply_yookassa_status(order["id"], payment)
                _notify_psychology_payment(result)
                self._track_analytics("payment_created", {
                    "provider": "yookassa", "amount_kopecks": private_order["amount_kopecks"],
                    "selected_count": len(private_order["items"]),
                })
                return self._json(201, {"order": result})
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                if order:
                    db.mark_payment_creation_failed(order["id"], str(exc))
                return self._json(422, {"detail": str(exc)})
            except yookassa.YooKassaUnavailable as exc:
                # Keep the same idempotence key after an uncertain network/API
                # result. A retry cannot accidentally create a second charge.
                return self._json(503, {"detail": str(exc)})
        if path == "/api/payments/yookassa/create-consultation":
            order = None
            try:
                payload = self._read_json()
                if not settings.online_payments_enabled:
                    raise yookassa.YooKassaUnavailable("Онлайн-оплата временно недоступна")
                if not yookassa.configured():
                    raise yookassa.YooKassaUnavailable("Онлайн-оплата пока не настроена")
                conversation_id = str(payload.get("conversation_id") or "").strip()
                conversation = db.get_conversation(conversation_id) if conversation_id else None
                if not conversation:
                    raise ValueError("Диалог консультации не найден")
                consultation_topic = str(payload.get("consultation_topic") or "").strip()
                order = db.create_consultation_payment_order(
                    conversation["id"], consultation_topic,
                )
                private_order = db.payment_order_private(order["id"])
                if private_order.get("provider_payment_id"):
                    verified = yookassa.get_payment(private_order["provider_payment_id"])
                    refreshed = db.apply_yookassa_status(order["id"], verified)
                    if refreshed["status"] != "canceled":
                        if refreshed["status"] == "succeeded" and refreshed.get("paid"):
                            _fulfill_consultation_payment(refreshed)
                        return self._json(200, {"order": refreshed})
                    order = db.create_consultation_payment_order(
                        conversation["id"], consultation_topic,
                    )
                    private_order = db.payment_order_private(order["id"])
                return_url = (
                    f"{settings.public_base_url}/?payment_return={quote(order['id'])}"
                    "&return_to_chat=1&payment_source=consultation"
                )
                payment = yookassa.create_payment(
                    private_order, return_url, str(payload.get("receipt_email", "")),
                )
                result = db.attach_yookassa_payment(order["id"], payment)
                if result["status"] in {"succeeded", "canceled", "waiting_for_capture"}:
                    result = db.apply_yookassa_status(order["id"], payment)
                if result["status"] == "succeeded" and result.get("paid"):
                    _fulfill_consultation_payment(result)
                self._track_analytics("consultation_payment_created", {
                    "provider": "yookassa", "amount_kopecks": 90000,
                })
                return self._json(201, {"order": result})
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                if order:
                    db.mark_payment_creation_failed(order["id"], str(exc))
                return self._json(422, {"detail": str(exc)})
            except yookassa.YooKassaUnavailable as exc:
                return self._json(503, {"detail": str(exc)})
        if path == "/api/payments/yookassa/create-psychology-session":
            order = None
            try:
                payload = self._read_json()
                test_payment = db.verify_masterclass_test_payment_token(
                    str(payload.get("test_payment_token") or "")
                )
                conversation_id = str(payload.get("conversation_id") or "").strip()
                session_count = payload.get("session_count", 1)
                if test_payment:
                    order = db.create_psychology_session_payment_order(
                        conversation_id, session_count,
                    )
                    result = db.complete_test_psychology_session_payment(order["id"])
                    self._track_analytics("psychology_session_payment_created", {
                        "provider": "test", "test": True,
                        "amount_kopecks": round(float(result.get("amount", "0")) * 100),
                        "session_count": int(session_count),
                    })
                    return self._json(201, {"order": result})
                if not settings.online_payments_enabled:
                    raise yookassa.YooKassaUnavailable("Онлайн-оплата временно недоступна")
                if not yookassa.configured():
                    raise yookassa.YooKassaUnavailable("Онлайн-оплата пока не настроена")
                offer_configured = bool(_psychology_offer_url())
                if offer_configured and payload.get("accept_offer") is not True:
                    raise ValueError("Подтвердите согласие с условиями оферты")
                order = db.create_psychology_session_payment_order(
                    conversation_id, session_count,
                )
                private_order = db.payment_order_private(order["id"])
                if private_order.get("provider_payment_id"):
                    verified = yookassa.get_payment(private_order["provider_payment_id"])
                    refreshed = db.apply_yookassa_status(order["id"], verified)
                    if refreshed["status"] != "canceled":
                        return self._json(200, {"order": refreshed})
                    order = db.create_psychology_session_payment_order(
                        conversation_id, session_count,
                    )
                    private_order = db.payment_order_private(order["id"])
                return_url = (
                    f"{settings.public_base_url}/?payment_return={quote(order['id'])}"
                    "&return_to_chat=1&payment_source=psychology_session"
                )
                payment = yookassa.create_payment(
                    private_order, return_url, str(payload.get("receipt_email", "")),
                )
                result = db.attach_yookassa_payment(order["id"], payment)
                if result["status"] in {"succeeded", "canceled", "waiting_for_capture"}:
                    result = db.apply_yookassa_status(order["id"], payment)
                self._track_analytics("psychology_session_payment_created", {
                    "provider": "yookassa",
                    "amount_kopecks": round(float(result.get("amount", "0")) * 100),
                    "session_count": int(session_count),
                })
                return self._json(201, {"order": result})
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                if order:
                    db.mark_payment_creation_failed(order["id"], str(exc))
                return self._json(422, {"detail": str(exc)})
            except yookassa.YooKassaUnavailable as exc:
                return self._json(503, {"detail": str(exc)})
        if path == "/api/psychology-sessions/manager-help":
            try:
                payload = self._read_json(max_bytes=4_000)
                source_id = str(payload.get("conversation_id") or "").strip()
                source = db.get_conversation(source_id)
                if not source or source.get("dialog_type") != "masterclass_psychology":
                    return self._json(404, {"detail": "Психологический диалог не найден"})
                summary = db.psychology_session_summary(source_id)
                if int(summary.get("remaining_paid") or 0) < 1:
                    raise ValueError("Помощь менеджера доступна при заявке на оплаченную сессию")
                if (
                    source.get("human_ticket_id")
                    and source.get("human_status") in {"pending", "connected"}
                    and source.get("human_recipient_role") == "psychologist"
                    and source.get("human_channel") == "chat"
                ):
                    return self._json(200, {
                        "conversation_id": source_id,
                        "ticket_id": source["human_ticket_id"],
                        "already_requested": True,
                    })
                request_message = db.add_message(
                    source_id, "user",
                    "Мне нужна помощь специалиста: хочу обсудить проведение платной "
                    "сессии без привязки Telegram или MAX.",
                    "psychologist",
                    {
                        "action": "psychology_session_manager_help_request",
                    },
                )
                confirmed, _ = db.confirm_human_chat(
                    source_id, f"H-{secrets.token_hex(3).upper()}",
                    recipient_role="psychologist",
                )
                if not confirmed:
                    raise ValueError("Не удалось подключить психолога к диалогу")
                assistant_message = db.add_message(
                    source_id, "assistant",
                    "Психолог приглашён в основной чат. Напишите, как с вами лучше "
                    "связаться и какие вопросы по сессии вы хотите обсудить. "
                    "ИИ временно приостановлен — здесь ответит человек.",
                    "psychologist",
                    {
                        "action": "psychology_session_manager_help_created",
                        "human_ticket_id": confirmed["human_ticket_id"],
                    },
                )
                db.enqueue_manager_notifications(
                    "new_request", source_id,
                    message_id=request_message["id"], recipient_role="psychologist",
                    request_kind="psychology_session_messenger_help",
                    message_text=request_message["content"],
                )
                self._track_analytics("psychology_session_manager_help_requested")
                return self._json(201, {
                    "conversation_id": source_id,
                    "ticket_id": confirmed["human_ticket_id"],
                    "assistant_message": assistant_message,
                    "already_requested": False,
                })
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/psychology-sessions/request":
            try:
                payload = self._read_json(max_bytes=4_000)
                session = db.request_psychology_session(
                    str(payload.get("conversation_id") or "").strip(),
                )
                conversation_id = str(payload.get("conversation_id") or "").strip()
                confirmation_message = None
                if session.get("created"):
                    confirmation_message = db.add_message(
                        conversation_id, "assistant",
                        (
                            f"Заявка №{session.get('request_number', '—')} отправлена. "
                            "Ожидайте ответа специалиста — психолог свяжется с вами "
                            "для согласования времени и формата сессии."
                        ),
                        "manager",
                        {
                            "action": "psychology_session_request_confirmation",
                            "specialized_dialog": True,
                            "request_number": session.get("request_number", ""),
                        },
                    )
                    db.enqueue_manager_notifications(
                        "psychology_session_requested", conversation_id,
                        message_id=int(session.get("request_number") or 0),
                        recipient_role="psychologist", request_kind="psychology_session",
                        request_number=session.get("request_number", ""),
                    )
                    self._track_analytics("psychology_session_requested", {
                        "conversation_id": conversation_id,
                        "access_type": session.get("access_type", ""),
                    })
                return self._json(200, {
                    "session": session,
                    "message": confirmation_message,
                    "summary": db.psychology_session_summary(conversation_id),
                })
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path.startswith("/api/payments/") and path.endswith("/abandon"):
            order_id = path.removeprefix("/api/payments/").removesuffix("/abandon").strip("/")
            try:
                order = db.payment_order_private(order_id)
                if not order:
                    return self._json(404, {"detail": "Заказ не найден"})
                if order.get("provider_payment_id"):
                    verified = yookassa.get_payment(order["provider_payment_id"])
                    refreshed = db.apply_yookassa_status(order_id, verified)
                    if refreshed["status"] == "waiting_for_capture":
                        canceled = yookassa.cancel_payment(
                            order["provider_payment_id"], f"{order_id}-cancel",
                        )
                        refreshed = db.apply_yookassa_status(order_id, canceled)
                    elif refreshed["status"] == "pending":
                        refreshed = db.mark_payment_abandoned(order_id)
                else:
                    refreshed = db.mark_payment_abandoned(order_id)
                if refreshed["status"] == "abandoned":
                    self._track_analytics("payment_abandoned", {"provider": "yookassa"})
                return self._json(200, {"order": refreshed})
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
            except yookassa.YooKassaUnavailable as exc:
                return self._json(503, {"detail": str(exc)})
        if path == "/api/analytics/events":
            try:
                payload = self._read_json(max_bytes=64_000)
                result = analytics.record_events(
                    db.current_chel_id(), payload.get("events", []),
                    user_agent=self.headers.get("User-Agent", ""),
                )
                return self._json(202, result)
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError):
                return self._json(202, {"accepted": 0, "duplicates": 0})
        if path == "/api/checkup-reoffer/dwell":
            try:
                payload = self._read_json(max_bytes=4_000)
                result = db.save_checkup_reoffer_dwell(
                    payload.get("journey_id", ""), payload.get("active_seconds", 0),
                )
                if result.get("status") == "ok":
                    self._track_analytics("checkup_reoffer_candidate", {
                        "screen": "exam_selection", "context": "onboarding",
                        "source": "checkup_reoffer_timer",
                        "active_seconds": result.get("active_seconds", 0),
                        "duration_bucket": result.get("duration_bucket", "under_30"),
                    })
                return self._json(200, result)
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/checkup-reoffer/open":
            try:
                payload = self._read_json(max_bytes=4_000)
                result = db.open_checkup_reoffer(payload.get("token", ""))
                if db.current_chel_id() != result.get("chel_id"):
                    login = db.create_linked_user_session(result.get("chel_id", ""))
                    db.set_current_chel_id(login["chel_id"])
                    self._user_session_to_set = login["session"]
                    self._identity_cookie_required = False
                if result.get("first_click") and not result.get("is_test"):
                    audience_group = str(
                        result.get("audience_group") or db.PRE_EXAM_GROUP_UNSELECTED
                    )
                    screen = {
                        db.PRE_EXAM_GROUP_SELECTED: "pre_exam_selected_message",
                        db.PRE_EXAM_GROUP_UNSELECTED: "pre_exam_unselected_message",
                    }.get(audience_group, "pre_exam_unselected_message")
                    action = (
                        "pay_online" if audience_group == db.PRE_EXAM_GROUP_SELECTED
                        else "choose_checkups"
                    )
                    properties = {
                        "screen": screen, "action": action,
                        "context": "reoffer", "source": "pre_exam_reminder",
                        "reoffer_id": result.get("id", 0),
                        "audience_group": audience_group,
                    }
                    self._track_analytics("pre_exam_reminder_clicked", properties)
                    self._track_analytics("onboarding_screen_action", properties)
                return self._json(200, {
                    "status": "ok", "reoffer_id": result.get("id", 0),
                    "token": result.get("access_token", ""),
                    "test": bool(result.get("is_test")),
                    "audience_group": str(result.get("audience_group") or "unselected"),
                    "onboarding": public_onboarding(
                        db.get_onboarding(), db.get_profile(), db.list_examinations(),
                        db.list_body_symptoms(status="active", limit=20),
                    ),
                })
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/register-choice":
            try:
                payload = self._read_json()
                method = str(payload.get("method", "")).strip().lower()
                if method != "anonymous":
                    raise ValueError("На этом экране доступен только анонимный вход")
                user = db.mark_current_user_registered(method)
                self._track_analytics("registration_completed", {"method": method})
                return self._json(200, {
                    "status": "registered",
                    "chel_id": user["chel_id"],
                    "registration_method": user["registration_method"],
                    "registered_at": user["registered_at"],
                })
            except (ValueError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/auth/messenger/start":
            return self._start_messenger_auth()
        if path == "/api/chat-guides/complete":
            try:
                payload = self._read_json(max_bytes=1_000)
                completed = db.complete_chat_guide(payload.get("guide_type", ""))
                return self._json(200, completed)
            except (ValueError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/conversations/weight-control":
            conversation = db.create_or_get_weight_control_conversation()
            self._track_analytics("weight_control_dialog_opened", {
                "conversation_id": conversation["id"],
            })
            return self._json(200, conversation)
        if path == "/api/conversations/psychology":
            conversation = db.create_or_get_masterclass_psychology_conversation()
            return self._json(200, conversation)
        if path == "/api/weight-control/personality":
            try:
                payload = self._read_json(max_bytes=2_000)
                use_emoji = payload.get("use_emoji")
                if not isinstance(use_emoji, bool):
                    raise ValueError("Некорректная настройка эмодзи")
                return self._json(200, db.update_weight_control_personality(
                    str(payload.get("conversation_id", "")),
                    personality_mode=str(payload.get("personality_mode", "")),
                    address_mode=str(payload.get("address_mode", "")),
                    use_emoji=use_emoji,
                ))
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/weight-control/reminders":
            try:
                payload = self._read_json(max_bytes=8_000)
                reminder = db.create_weight_control_reminder(
                    str(payload.get("conversation_id", "")),
                    reminder_type=str(payload.get("reminder_type", "custom")),
                    title=str(payload.get("title", "")),
                    message=str(payload.get("message", "")),
                    time_local=str(payload.get("time_local", "")),
                    weekdays=payload.get("weekdays") if isinstance(payload.get("weekdays"), list) else [],
                    interval_days=int(payload.get("interval_days") or 0),
                )
                return self._json(201, reminder)
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/weight-control/diary/entries":
            try:
                payload = self._read_json(max_bytes=12_000)
                entry = db.create_weight_control_diary_meal(
                    str(payload.get("conversation_id", "")),
                    entry_date=str(payload.get("entry_date", "")),
                    description=str(payload.get("description", "")),
                )
                return self._json(201, entry)
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/weight-control/conclusion":
            try:
                payload = self._read_json(max_bytes=2_000)
                result = weight_reminders.generate_conclusion_now(
                    str(payload.get("conversation_id", "")),
                )
                return self._json(202 if result.get("status") == "generating" else 200, result)
            except ValueError as exc:
                return self._json(422, {"detail": str(exc)})
            except (LLMNotConfigured, LLMProviderError) as exc:
                return self._json(502, {"detail": str(exc)})
            except Exception as exc:
                _record_server_error(f"weight-control-conclusion: {exc}")
                return self._json(500, {"detail": "Не удалось подготовить анализ питания"})
        if path == "/api/weight-control/body-measurements":
            try:
                payload = self._read_json(max_bytes=5_000)
                if not isinstance(payload, dict):
                    raise ValueError("Параметры тела должны быть объектом")
                conversation_id = str(payload.pop("conversation_id", ""))
                return self._json(200, db.update_weight_control_body_measurements(
                    conversation_id, payload,
                ))
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/weight-control/body-prompt/remind-later":
            try:
                payload = self._read_json(max_bytes=2_000)
                return self._json(200, db.snooze_weight_body_prompt(
                    str(payload.get("conversation_id", "")),
                ))
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/weight-control/messenger-prompt/dismiss":
            try:
                payload = self._read_json(max_bytes=2_000)
                return self._json(200, db.dismiss_weight_messenger_prompt(
                    str(payload.get("conversation_id", "")),
                ))
            except (ValueError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path.startswith("/api/weight-control/diary/entries/") and path.endswith("/update"):
            try:
                meal_id = int(path.removeprefix("/api/weight-control/diary/entries/").removesuffix("/update").strip("/"))
                payload = self._read_json(max_bytes=10_000)
                return self._json(200, db.update_weight_control_diary_meal(
                    meal_id, description=str(payload.get("description", "")),
                ))
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path.startswith("/api/weight-control/diary/entries/") and path.endswith("/delete"):
            try:
                meal_id = int(path.removeprefix("/api/weight-control/diary/entries/").removesuffix("/delete").strip("/"))
                db.delete_weight_control_diary_meal(meal_id)
                return self._json(200, {"status": "deleted"})
            except (ValueError, TypeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path.startswith("/api/weight-control/reminders/") and path.endswith("/update"):
            try:
                reminder_id = int(path.removeprefix("/api/weight-control/reminders/").removesuffix("/update").strip("/"))
                payload = self._read_json(max_bytes=8_000)
                reminder = db.update_weight_control_reminder(
                    reminder_id,
                    reminder_type=str(payload.get("reminder_type", "") or ""),
                    title=str(payload.get("title", "")),
                    message=str(payload.get("message", "")),
                    time_local=str(payload.get("time_local", "")),
                    weekdays=payload.get("weekdays") if isinstance(payload.get("weekdays"), list) else [],
                    interval_days=(
                        int(payload.get("interval_days"))
                        if payload.get("interval_days") not in {None, ""} else None
                    ),
                )
                return self._json(200, reminder)
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path.startswith("/api/weight-control/reminders/") and path.endswith("/status"):
            try:
                reminder_id = int(path.removeprefix("/api/weight-control/reminders/").removesuffix("/status").strip("/"))
                payload = self._read_json(max_bytes=2_000)
                if not isinstance(payload.get("enabled"), bool):
                    raise ValueError("enabled должен быть true или false")
                return self._json(200, db.update_weight_control_reminder_status(
                    reminder_id, payload["enabled"],
                ))
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path.startswith("/api/weight-control/reminders/") and path.endswith("/delete"):
            try:
                reminder_id = int(path.removeprefix("/api/weight-control/reminders/").removesuffix("/delete").strip("/"))
                if not db.delete_weight_control_reminder(reminder_id):
                    return self._json(404, {"detail": "Напоминание не найдено"})
                return self._json(200, {"status": "deleted"})
            except (ValueError, TypeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/conversations":
            conversation = db.create_conversation()
            self._track_analytics("conversation_created")
            return self._json(201, conversation)
        if path == "/api/reset-user":
            if self.headers.get("X-Consilium-Action") != "reset-user":
                return self._json(403, {"detail": "Подтвердите полный сброс данных"})
            linked_identity = db.current_external_identity()
            db.reset_current_user(preserve_identity=bool(linked_identity))
            if linked_identity:
                return self._json(200, {
                    "status": "reset",
                    "chel_id": db.current_chel_id(),
                    "identity_preserved": True,
                })
            new_chel_id = f"chel_{secrets.token_hex(16)}"
            db.ensure_user(new_chel_id, pending=True)
            db.set_current_chel_id(new_chel_id)
            self._identity_cookie_required = True
            return self._json(200, {
                "status": "reset", "chel_id": new_chel_id, "identity_preserved": False,
            })
        if path == "/api/delete-my-data":
            if self.headers.get("X-Consilium-Action") != "delete-my-data":
                return self._json(403, {"detail": "Подтвердите полное удаление данных"})
            try:
                payload = self._read_json()
                if str(payload.get("confirmation", "")).strip() != "delete-my-data":
                    raise ValueError("Подтверждение удаления не получено")
                chel_id = db.current_chel_id()
                main_result = db.admin_delete_user_data(chel_id)
                analytics_result = analytics.delete_user_data(chel_id)
                new_chel_id = f"chel_{secrets.token_hex(16)}"
                db.ensure_user(new_chel_id, pending=True)
                db.set_current_chel_id(new_chel_id)
                self._identity_cookie_required = True
                self._clear_user_session = True
                return self._json(200, {
                    "status": "deleted",
                    "chel_id": new_chel_id,
                    "identity_preserved": False,
                    "deleted": main_result["deleted"] + sum(analytics_result.values()),
                })
            except ValueError as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/result-entry/start":
            try:
                onboarding = db.get_onboarding()
                if not _result_entry_can_start(onboarding):
                    return self._json(409, {
                        "detail": "Сначала завершите текущую анкету и её финальный экран",
                    })
                first_result_entry = not db.current_user_has_result_entry()
                user = db.mark_current_user_result_entry()
                self._track_analytics("result_entry_started", {
                    "first_entry": first_result_entry,
                })
                if first_result_entry and user["registration_method"] == "result":
                    self._track_analytics("registration_completed", {"method": "result"})
                return self._json(200, {
                    "status": "registered",
                    "chel_id": user["chel_id"],
                    "registration_method": user["registration_method"],
                    "result_entry_at": user["result_entry_at"],
                })
            except ValueError as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/entry-route":
            try:
                payload = self._read_json(max_bytes=2_000)
                route = str(payload.get("route", "")).strip().lower()
                route_path = ""
                entry = None
                onboarding = db.set_entry_route(route)
                if route == "masterclass":
                    source_key, inn, company, code, _ = db.normalize_masterclass_identity(
                        "", "Самостоятельный вход в мастер-класс", "masterclass_1",
                    )
                    link = db.provision_masterclass_access(
                        inn, company, code, _masterclass_access_token(source_key),
                    )
                    db.record_masterclass_access(link["access_token"], db.current_chel_id())
                    route_path = f"/masterclass/{link['access_token']}"
                    entry = db.current_masterclass_access()
                if route in {"other", "psychology"} and not db.current_external_identities():
                    db.mark_current_user_registered("anonymous")
                self._track_analytics("entry_route_selected", {"route": route})
                return self._json(200, {
                    "status": "selected", "route": route, "route_path": route_path,
                    "chel_id": db.current_chel_id(), "onboarding": onboarding,
                    "masterclass_entry": entry,
                })
            except (ValueError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/psychology-entry":
            try:
                payload = self._read_json(max_bytes=8_000)
                existing = db.get_profile()
                try:
                    age = int(str(payload.get("age") or "").strip())
                except (TypeError, ValueError) as exc:
                    raise ValueError("Укажите возраст целым числом") from exc
                if not 5 <= age <= 99:
                    raise ValueError("Возраст должен быть от 5 до 99 лет")
                profile = self._validate_profile({**existing, **payload, "age": None})
                profile["age"] = age
                if not profile.get("preferred_name"):
                    raise ValueError("Укажите имя")
                if profile.get("sex") not in {"female", "male"}:
                    raise ValueError("Укажите пол")
                problem = " ".join(str(payload.get("problem") or "").split())[:500]
                saved = db.save_profile(profile)
                conversation = db.create_or_get_masterclass_psychology_conversation()
                conversation = db.record_psychology_entry_intake(
                    conversation["id"], problem,
                )
                self._track_analytics("psychology_entry_completed", {
                    "conversation_id": conversation["id"],
                    "screen": "psychology_entry",
                })
                return self._json(200, {
                    "status": "completed",
                    "profile": saved,
                    "conversation": conversation,
                })
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/masterclass-entry/start":
            try:
                entry = db.mark_current_masterclass_continued()
                return self._json(200, {"status": "continued", **entry})
            except ValueError as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/masterclass-entry/profile":
            try:
                entry = db.current_masterclass_access()
                if not entry:
                    raise ValueError("Ссылка мастер-класса не найдена")
                payload = self._read_json(max_bytes=8_000)
                existing = db.get_profile()
                profile = self._validate_profile({
                    **existing,
                    **payload,
                    "company_inn": entry["inn"],
                    "pregnancy": existing.get("pregnancy", "not_applicable"),
                    "conditions": existing.get("conditions", []),
                    "medications": existing.get("medications", []),
                    "allergies": existing.get("allergies", []),
                })
                required = (
                    "preferred_name", "age", "sex", "height_cm", "weight_kg",
                    "smoking", "alcohol",
                )
                if any(profile.get(name) in {None, "", "unknown"} for name in required):
                    raise ValueError("Заполните все поля мини-анкеты")
                saved = db.save_profile(profile)
                updated_entry = db.mark_current_masterclass_profile_completed()
                self._track_analytics("masterclass_profile_completed", {
                    "screen": "masterclass_questionnaire",
                    "context": "masterclass",
                    "masterclass_code": entry["masterclass_code"],
                })
                return self._json(200, {
                    "status": "completed", "profile": saved,
                    "entry": updated_entry,
                })
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/masterclass-entry/psychology-chat":
            try:
                conversation = db.create_or_get_masterclass_psychology_conversation()
                self._track_analytics("masterclass_psychology_chat_opened", {
                    "screen": "masterclass_burnout",
                    "context": "masterclass",
                    "conversation_id": conversation["id"],
                })
                return self._json(200, conversation)
            except ValueError as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/memories":
            try:
                payload = self._read_json()
                return self._json(201, db.add_memory(str(payload.get("content", "")), str(payload.get("category", "preference"))))
            except ValueError as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/health-passport/decline":
            try:
                result = db.decline_health_passport()
                self._track_analytics("health_passport_declined")
                return self._json(200, result)
            except ValueError as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/health-passport/generate":
            existing = db.get_health_passport()
            if existing.get("status") == "ready":
                return self._json(200, existing)
            try:
                db.begin_health_passport_generation()
                self._track_analytics("health_passport_generation_started")
                content = orchestrator.llm.generate_health_passport(
                    db.get_profile(), db.get_onboarding(),
                    db.list_body_symptoms(status="active", limit=20),
                    db.list_examinations(),
                )
                profile = db.get_profile()
                examinations = db.list_examinations()
                result = db.save_health_passport(_normalize_health_passport(
                    content, examinations, profile,
                ))
                self._track_analytics("health_passport_generated", {
                    "question_count": len(result.get("content", {}).get("questions", [])),
                })
                return self._json(200, result)
            except (LLMNotConfigured, LLMProviderError, ValueError) as exc:
                db.fail_health_passport_generation(str(exc))
                status = 503 if isinstance(exc, (LLMNotConfigured, LLMProviderError)) else 422
                return self._json(status, {"detail": str(exc)})
            except Exception as exc:
                db.fail_health_passport_generation(str(exc))
                _record_server_error("Ошибка создания паспорта здоровья")
                return self._json(502, {"detail": "Не удалось создать паспорт здоровья. Попробуйте ещё раз"})
        if path == "/api/profile":
            try:
                previous_tube = str(db.get_profile().get("tube_number", "")).strip()
                profile = db.save_profile(self._validate_profile(self._read_json()))
                current_tube = str(profile.get("tube_number", "")).strip()
                if current_tube and current_tube != previous_tube:
                    self._track_analytics("tube_linked")
                return self._json(200, profile)
            except (ValueError, TypeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/admin/experiments/settings":
            if not self._admin_authorized():
                return
            try:
                payload = self._read_json(max_bytes=16_000)
                return self._json(200, {
                    "settings": db.admin_update_experiment_settings(payload),
                })
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/admin/assistant-personality":
            if not self._admin_authorized():
                return
            try:
                payload = self._read_json(max_bytes=8_000)
                if payload.get("settings_scope") == "yandex":
                    settings_item = db.admin_update_yandex_model_settings(payload)
                else:
                    settings_item = db.admin_update_assistant_personality_settings(payload)
                return self._json(200, {
                    "settings": settings_item,
                    "profiles": db.admin_assistant_personality_profiles(),
                    "presets": db.ASSISTANT_PERSONALITY_PRESETS,
                    "test_branch_models": db.TEST_BRANCH_MODEL_OPTIONS,
                    "provider_options": db.CHAT_PROVIDER_OPTIONS,
                    "openai_models": db.OPENAI_CHAT_MODEL_OPTIONS,
                })
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/lab-results/interpret":
            missing_profile = self._interpretation_profile_missing(db.get_profile())
            if missing_profile:
                return self._json(422, {
                    "code": "interpretation_profile_required",
                    "detail": "Перед расшифровкой заполните пол, возраст, рост и вес",
                    "missing_fields": missing_profile,
                })
            try:
                payload = self._read_json()
                self._track_analytics("lab_interpretation_started", {
                    "document_count": 1 if str(payload.get("document_id", "all")) != "all" else 0,
                })
                result = orchestrator.interpret_lab_results(
                    payload.get("conversation_id"),
                    str(payload.get("document_id", "all")),
                )
                result_payload = result.to_dict()
                self._track_analytics("lab_interpretation_completed", {
                    "cached": bool(result_payload.get("cached")),
                })
                return self._json(200, result_payload)
            except LLMNotConfigured as exc:
                return self._json(503, {"detail": str(exc)})
            except ValueError as exc:
                return self._json(422, {"detail": str(exc)})
            except Exception as exc:
                return self._json(502, {
                    "detail": f"Не удалось расшифровать результаты: {exc}",
                })
        if path == "/api/lab-results/specialist-analysis":
            missing_profile = self._interpretation_profile_missing(db.get_profile())
            if missing_profile:
                return self._json(422, {
                    "code": "specialist_profile_required",
                    "detail": "Перед анализом специалистом заполните пол, возраст, рост и вес",
                    "missing_fields": missing_profile,
                })
            try:
                payload = self._read_json()
                tube_number = str(db.get_profile().get("tube_number", "")).strip()
                if not tube_number:
                    raise ValueError("Сначала введите номер пробирки")
                lab_result = lookup_lab_results(tube_number).to_dict()
                documents = list(lab_result.get("documents") or [])
                if lab_result.get("status") != "found" or not documents:
                    raise ValueError("Результаты ещё не готовы. Повторите поиск позже")
                document_id = str(payload.get("document_id") or "all").strip()
                if document_id != "all":
                    documents = [
                        document for document in documents
                        if str(document.get("id") or "") == document_id
                    ]
                    if not documents:
                        raise ValueError("Выбранный документ результатов не найден")
                conversation_id = str(payload.get("conversation_id") or "").strip()
                conversation = db.get_conversation(conversation_id) if conversation_id else None
                if not conversation:
                    conversation = db.create_conversation("Расшифровка результатов")
                    conversation_id = conversation["id"]
                confirmed, created = db.confirm_human_chat(
                    conversation_id,
                    f"D-{secrets.token_hex(3).upper()}",
                    recipient_role="doctor",
                )
                if not confirmed:
                    return self._json(404, {"detail": "Диалог не найден"})
                ticket_id = confirmed["human_ticket_id"]
                user_message = db.add_message(
                    conversation_id, "user", "Прошу специалиста расшифровать результаты чек-апа.",
                    metadata={"action": "specialist_analysis_requested"},
                )
                text = (
                    "Результаты переданы врачу-специалисту на бесплатную расшифровку. "
                    "ИИ в этом диалоге выключен: все новые сообщения здесь получит специалист. "
                    "Чтобы снова общаться с ИИ, создайте новый диалог — нажмите «Новый диалог» "
                    "в списке чатов, а на телефоне сначала откройте меню ☰."
                )
                message = db.add_message(
                    conversation_id, "assistant", text, "manager",
                    {
                        "action": "specialist_analysis_request",
                        "human_channel": "chat",
                        "human_ticket_id": ticket_id,
                        "recipient_role": "doctor",
                        "lab_result_documents": documents,
                    },
                )
                if created:
                    db.enqueue_manager_notifications(
                        "new_request", conversation_id, message_id=message["id"],
                        recipient_role="doctor",
                    )
                self._track_analytics("lab_specialist_analysis_requested", {
                    "document_count": len(documents), "new_request": created,
                })
                return self._json(200, {
                    "conversation_id": conversation_id,
                    "ticket_id": ticket_id,
                    "human_status": "pending",
                    "ai_enabled": False,
                    "user_message": user_message,
                    "assistant_message": message,
                    "documents": documents,
                })
            except LabResultsUnavailable:
                return self._json(503, {
                    "detail": "Сервис результатов временно недоступен. Попробуйте позже.",
                })
            except ValueError as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/lab-results/consultation-offer":
            try:
                payload = self._read_json(max_bytes=1_000)
                never_show = payload.get("never_show")
                if not isinstance(never_show, bool):
                    raise ValueError("Передайте never_show=true или never_show=false")
                saved = db.set_current_user_result_consultation_offer_opt_out(
                    never_show
                )
                if not saved:
                    return self._json(404, {"detail": "Пользователь не найден"})
                return self._json(200, {"never_show": never_show})
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/lab-results":
            self._track_analytics("lab_results_requested")
            tube_number = str(db.get_profile().get("tube_number", "")).strip()
            if not tube_number:
                return self._json(422, {
                    "status": "tube_required",
                    "detail": "Сначала введите номер пробирки",
                })
            try:
                lab_result = lookup_lab_results(tube_number).to_dict()
                result_status = str(lab_result.get("status") or "not_found")
                if result_status == "found":
                    lab_result["consultation_offer"] = (
                        db.current_user_should_offer_result_consultation()
                    )
                    schedule_lab_result_value_estimate(
                        db.current_chel_id(), tube_number,
                        list(lab_result.get("documents") or []),
                    )
                event_name = _lab_result_analytics_event(result_status)
                self._track_analytics(event_name, {
                    "result": result_status,
                    "document_count": len(lab_result.get("documents", [])),
                })
                return self._json(200, lab_result)
            except ValueError as exc:
                self._track_analytics("lab_results_not_found", {"error_code": "invalid_tube"})
                return self._json(422, {"status": "invalid_tube", "detail": str(exc)})
            except LabResultsUnavailable:
                self._track_analytics("lab_results_error", {"error_code": "unavailable"})
                return self._json(503, {
                    "status": "unavailable",
                    "detail": "Сервис результатов временно недоступен. Попробуйте позже.",
                })
        if path == "/api/lab-results/notification":
            try:
                tube_number = str(db.get_profile().get("tube_number", "")).strip()
                subscription = db.create_lab_result_subscription(tube_number)
                self._track_analytics("lab_results_notification_requested", {
                    "provider": "+".join(subscription.get("providers", [])),
                })
                return self._json(201, {"subscription": subscription})
            except ValueError as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/body-symptoms":
            try:
                return self._json(201, db.add_body_symptom(self._validate_body_symptom(self._read_json())))
            except (ValueError, TypeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/body-symptoms/status":
            try:
                payload = self._read_json()
                symptom_id = int(payload.get("id"))
                item = db.set_body_symptom_status(symptom_id, str(payload.get("status", "")))
                if not item:
                    return self._json(404, {"detail": "Отметка симптома не найдена"})
                return self._json(200, item)
            except (ValueError, TypeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/onboarding/not-medical-exam":
            state = db.save_onboarding(
                status="not_medical_exam",
                selected_tests=[],
                payment_status="not_medical_exam",
                questionnaire_skipped=True,
                intro_seen=False,
            )
            self._track_analytics("not_medical_exam_selected")
            return self._json(200, public_onboarding(
                state, db.get_profile(), db.list_examinations(),
                db.list_body_symptoms(status="active", limit=20),
            ))
        if path == "/api/onboarding/not-medical-exam/back":
            state = db.save_onboarding(
                status="questionnaire", selected_tests=[], payment_status="none",
                questionnaire_skipped=False,
            )
            self._track_analytics("not_medical_exam_returned")
            return self._json(200, public_onboarding(
                state, db.get_profile(), db.list_examinations(),
                db.list_body_symptoms(status="active", limit=20),
            ))
        if path == "/api/onboarding/not-medical-exam/continue":
            state = db.save_onboarding(
                status="exams", selected_tests=[], payment_status="not_medical_exam",
                questionnaire_skipped=True,
            )
            self._track_analytics("not_medical_exam_services_offered")
            return self._json(200, public_onboarding(
                state, db.get_profile(), db.list_examinations(),
                db.list_body_symptoms(status="active", limit=20),
            ))
        if path == "/api/onboarding/profile":
            try:
                profile = db.save_profile(self._validate_profile(self._read_json(), required=True))
                state = db.save_onboarding(
                    status="exams", selected_tests=[], payment_status="none",
                    questionnaire_skipped=False, marketer_result_seen=False,
                )
                self._track_analytics("questionnaire_completed")
                return self._json(200, public_onboarding(
                    state, profile, db.list_examinations(),
                    db.list_body_symptoms(status="active", limit=20),
                ))
            except (ValueError, TypeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/onboarding/marketer-result-seen":
            state = db.mark_marketer_result_seen()
            return self._json(200, public_onboarding(
                state, db.get_profile(), db.list_examinations(),
                db.list_body_symptoms(status="active", limit=20),
            ))
        if path == "/api/onboarding/appearance":
            try:
                payload = self._read_json()
                font_size = str(payload.get("font_size", "extra"))
                if font_size not in {"standard", "large", "extra"}:
                    raise ValueError("Выберите доступный размер текста")
                current = db.get_onboarding()
                next_status = "questionnaire" if current["status"] == "appearance" else current["status"]
                state = db.save_onboarding(status=next_status, font_size=font_size)
                self._track_analytics("appearance_completed", {"font_size": font_size})
                return self._json(200, public_onboarding(
                    state, db.get_profile(), db.list_examinations(),
                    db.list_body_symptoms(status="active", limit=20),
                ))
            except (ValueError, TypeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/onboarding/exams":
            try:
                payload = self._read_json()
                allowed = {item["id"] for item in db.list_examinations()}
                selected = normalize_examination_selection(payload.get("selected_tests", []))
                if any(item not in allowed for item in selected):
                    raise ValueError("Выбран неизвестный набор обследований")
                state = db.save_onboarding(
                    status="payment" if selected else "complete",
                    selected_tests=selected,
                    payment_status="pending" if selected else "skipped",
                )
                priced_onboarding = public_onboarding(
                    state, db.get_profile(), db.list_examinations(),
                    db.list_body_symptoms(status="active", limit=20),
                )
                examination_items = priced_onboarding["tests"]
                total_price = sum(
                    int(item.get("effective_price", item.get("price", 0)))
                    for item in examination_items if item["id"] in selected
                )
                selection_id = f"selection-{secrets.token_hex(12)}"
                self._track_analytics("examinations_selection_completed", {
                    "selected_count": len(selected), "total_price": total_price,
                    "selection_id": selection_id,
                })
                selected_set = set(selected)
                for item in examination_items:
                    if item["id"] in selected_set:
                        self._track_analytics("examination_selection_confirmed", {
                            "selection_id": selection_id,
                            "exam_id": item["id"],
                            "exam_name": item.get("name") or item["id"],
                        })
                if not selected:
                    self._track_analytics("examinations_skipped")
                    self._track_analytics("onboarding_completed", {"result": "examinations_skipped"})
                return self._json(200, public_onboarding(
                    state, db.get_profile(), db.list_examinations(),
                    db.list_body_symptoms(status="active", limit=20),
                ))
            except (ValueError, TypeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/onboarding/payment":
            try:
                payload = self._read_json()
                payment_method = str(payload.get("method", "")).strip().lower()
                if payment_method != "at_exam":
                    raise ValueError("Онлайн-оплата временно недоступна")
                state = db.get_onboarding()
                if state["status"] != "payment" or not state["selected_tests"]:
                    raise ValueError("Сначала выберите обследования")
                state = db.save_onboarding(status="complete", payment_status="pay_at_exam")
                self._track_analytics("payment_method_selected", {
                    "method": "at_exam", "selected_count": len(state.get("selected_tests", [])),
                })
                self._track_analytics("onboarding_completed", {"result": "examinations_selected"})
                return self._json(200, public_onboarding(
                    state, db.get_profile(), db.list_examinations(),
                    db.list_body_symptoms(status="active", limit=20),
                ))
            except (ValueError, TypeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path == "/api/onboarding/intro-seen":
            state = db.get_onboarding()
            if state["status"] != "complete":
                return self._json(422, {"detail": "Сначала завершите анкету"})
            state = db.save_onboarding(status="complete", intro_seen=True)
            return self._json(200, public_onboarding(
                state, db.get_profile(), db.list_examinations(),
                db.list_body_symptoms(status="active", limit=20),
            ))
        if path == "/api/context":
            try:
                payload = self._read_json()
                conversation_id = str(payload.get("conversation_id", ""))
                if not db.get_conversation(conversation_id):
                    return self._json(404, {"detail": "Диалог не найден"})
                from .schemas import normalize_context
                context = normalize_context(payload.get("context"))
                db.update_context(conversation_id, context)
                return self._json(200, {"conversation_id": conversation_id, "context": context})
            except (json.JSONDecodeError, UnicodeDecodeError):
                return self._json(400, {"detail": "Некорректный JSON"})
        if path == "/api/human-preference":
            try:
                return self._set_human_preference(self._read_json())
            except (json.JSONDecodeError, UnicodeDecodeError):
                return self._json(400, {"detail": "Некорректный JSON"})
        if path == "/api/checkup-purchase/cancel":
            try:
                payload = self._read_json()
                conversation_id = str(payload.get("conversation_id", "")).strip()
                conversation, cancelled = db.cancel_checkup_purchase_request(conversation_id)
                if not conversation:
                    return self._json(404, {"detail": "Диалог не найден"})
                message = None
                if cancelled:
                    message = db.add_message(
                        conversation_id, "assistant",
                        "Заявка менеджеру отменена. ИИ снова отвечает в этом диалоге — можете продолжить общение здесь.",
                        "manager",
                        {
                            "action": "checkup_purchase_cancelled",
                            "human_ticket_id": conversation.get("human_ticket_id"),
                        },
                    )
                    db.enqueue_manager_notifications(
                        "request_cancelled", conversation_id,
                        message_id=message["id"],
                        request_kind="checkup_purchase_cancelled",
                    )
                    self._track_analytics("checkup_purchase_request_cancelled")
                return self._json(200, {
                    "conversation_id": conversation_id,
                    "cancelled": cancelled,
                    "ai_enabled": True,
                    "human_status": "closed",
                    "human_ticket_id": conversation.get("human_ticket_id"),
                    "assistant_message": message,
                })
            except (ValueError, TypeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path.startswith("/api/conversations/") and path.endswith("/compress-context"):
            conversation_id = path.removeprefix("/api/conversations/").removesuffix(
                "/compress-context"
            ).strip("/")
            try:
                payload = self._read_json(max_bytes=2_000)
                through_message_id = int(payload.get("through_message_id") or 0)
                if through_message_id <= 0:
                    raise ValueError("Не указано сообщение для сжатия")
                result = orchestrator.compress_context(
                    conversation_id, through_message_id,
                )
                self._track_analytics("conversation_context_compacted", {
                    "dialog_type": (db.get_conversation(conversation_id) or {}).get(
                        "dialog_type", "general"
                    ),
                })
                return self._json(200, result)
            except LLMNotConfigured as exc:
                return self._json(503, {"detail": str(exc)})
            except LLMProviderError as exc:
                return self._json(502, {"detail": str(exc)})
            except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path.startswith("/api/conversations/") and path.endswith("/reset"):
            conversation_id = path.removeprefix("/api/conversations/").removesuffix(
                "/reset"
            ).strip("/")
            result = db.reset_masterclass_psychology_conversation(conversation_id)
            if not result:
                return self._json(404, {"detail": "Психологический диалог не найден"})
            self._track_analytics("psychology_conversation_reset", {
                "screen": "psychology_chat",
                "action": "reset_conversation",
                "context": "masterclass",
            })
            return self._json(200, result)
        if path.startswith("/api/conversations/") and path.endswith("/read"):
            conversation_id = path.removeprefix("/api/conversations/").removesuffix("/read").strip("/")
            result = db.mark_conversation_read(conversation_id)
            if not result:
                return self._json(404, {"detail": "Диалог не найден"})
            return self._json(200, {**result, "unread_counts": db.conversation_unread_counts()})
        if path != "/api/chat":
            return self._json(404, {"detail": "Маршрут не найден"})
        try:
            chat_started = time.perf_counter()
            payload = self._read_json(max_bytes=17_000_000)
            message = str(payload.get("message", "")).strip()
            attachments = self._validate_attachments(payload.get("attachments", []))
            if (not message and not attachments) or len(message) > 12_000:
                return self._json(422, {"detail": "Сообщение должно содержать от 1 до 12000 символов"})
            conversation_id = str(payload.get("conversation_id") or "")
            conversation = db.get_conversation(conversation_id) if conversation_id else None
            if not message and not (
                conversation and conversation.get("dialog_type") == "weight_control"
            ):
                message = "Проанализируй прикреплённый файл и объясни, что в нём важно."
            is_first_message = not conversation or not db.list_messages(conversation_id, 1)
            self._track_analytics("message_sent")
            if is_first_message:
                self._track_analytics("first_message_sent")
            if (
                conversation
                and conversation.get("dialog_type") == "masterclass_psychology"
                and bool(conversation.get("ai_enabled", 1))
                and _psychology_crisis_detected(message)
                and not _psychology_immediate_crisis_detected(message)
            ):
                attachment_meta = [
                    chat_attachments.public_metadata(item) for item in attachments
                ]
                user_message = db.add_message(
                    conversation_id, "user", message, "psychologist", {
                        "action": "psychology_risk_clarification",
                        "attachments": attachment_meta,
                    },
                )
                psychology_state = db.get_psychology_dialog_state(conversation_id)
                flags = list(psychology_state.get("risk_flags") or [])
                flags.append({
                    "type": "suicide_or_self_harm",
                    "evidence": message[:500],
                    "client_answer": "",
                })
                psychology_state.update({
                    "risk_flags": flags[-10:],
                    "priority": "attention",
                })
                db.save_psychology_dialog_state(
                    conversation_id, psychology_state, increment_message=True,
                )
                assistant_message = db.add_message(
                    conversation_id, "assistant",
                    "Спасибо, что сказали. Мне важно уточнить: бывают ли у вас мысли, что не хочется жить?",
                    "psychologist", {
                        "action": "psychology_risk_clarification",
                        "urgency": "urgent",
                    },
                )
                return self._json(200, {
                    "conversation_id": conversation_id,
                    "user_message": user_message,
                    "assistant_message": assistant_message,
                    "agent": "psychologist",
                    "action": "ask",
                    "queued_for_human": False,
                    "crisis_escalation": False,
                    "emergency": False,
                    "urgency": "urgent",
                    "ai_enabled": True,
                    "human_status": conversation.get("human_status", "none"),
                    "human_ticket_id": conversation.get("human_ticket_id"),
                    "context": json.loads(conversation.get("context_summary") or "{}"),
                    "attachments": attachment_meta,
                })
            if (
                conversation
                and conversation.get("dialog_type") == "masterclass_psychology"
                and (
                    _psychology_immediate_crisis_detected(message)
                    or _psychology_pending_crisis_confirmation(
                        conversation_id, message,
                    )
                )
            ):
                attachment_meta = [
                    chat_attachments.public_metadata(item) for item in attachments
                ]
                user_message = db.add_message(
                    conversation_id, "user", message, "psychologist", {
                        "action": "psychology_crisis_escalation",
                        "attachments": attachment_meta,
                        "awaiting_manager": True,
                        "emergency": True,
                    },
                )
                try:
                    psychology_state = db.get_psychology_dialog_state(conversation_id)
                    flags = list(psychology_state.get("risk_flags") or [])
                    flags.append({
                        "type": "suicide_or_self_harm",
                        "evidence": "Подтверждённый или непосредственный риск в сообщении пользователя",
                        "client_answer": message[:300],
                    })
                    psychology_state.update({
                        "risk_flags": flags[-10:],
                        "priority": "urgent",
                        "stage": "done",
                    })
                    db.save_psychology_dialog_state(
                        conversation_id, psychology_state, increment_message=False,
                    )
                except ValueError:
                    pass
                profile = db.get_profile()
                child_help = (
                    " Также можно позвонить на детский телефон доверия "
                    "8-800-2000-122."
                    if isinstance(profile.get("age"), int) and profile["age"] < 18
                    else ""
                )
                safety_text = (
                    "Спасибо, что сказали об этом. Сейчас важно не оставаться с этим "
                    "в одиночку. Если есть риск, что вы причините вред себе или другому "
                    "человеку прямо сейчас, позвоните 112 или попросите находящегося "
                    "рядом человека вызвать экстренную помощь. Отойдите от всего, чем "
                    f"можно причинить вред, и оставайтесь рядом с безопасным человеком.{child_help} "
                    "Я остановила автоматические ответы и срочно передала чат психологу."
                )
                assistant_message = db.add_message(
                    conversation_id, "assistant", safety_text, "psychologist", {
                        "action": "psychology_crisis_safety_message",
                        "emergency": True,
                    },
                )
                confirmed, _ = db.confirm_human_chat(
                    conversation_id, f"URG-{secrets.token_hex(3).upper()}",
                    recipient_role="psychologist",
                )
                if not confirmed:
                    raise ValueError("Не удалось передать сообщение психологу")
                db.enqueue_manager_notifications(
                    "psychology_crisis", conversation_id,
                    message_id=user_message["id"], recipient_role="psychologist",
                )
                self._track_analytics("psychology_crisis_escalated")
                return self._json(202, {
                    "conversation_id": conversation_id,
                    "user_message": user_message,
                    "assistant_message": assistant_message,
                    "agent": "psychologist",
                    "action": "waiting_human",
                    "queued_for_human": True,
                    "crisis_escalation": True,
                    "emergency": True,
                    "urgency": "emergency",
                    "ai_enabled": False,
                    "human_status": confirmed.get("human_status", "pending"),
                    "human_ticket_id": confirmed.get("human_ticket_id"),
                    "context": json.loads(confirmed.get("context_summary") or "{}"),
                    "attachments": attachment_meta,
                })
            if conversation and not bool(conversation.get("ai_enabled", 1)):
                user_message, updated = db.add_user_message_waiting_for_manager(
                    conversation_id, message, attachments,
                )
                db.enqueue_manager_notifications(
                    "new_message", conversation_id,
                    message_id=user_message["id"], message_text=message,
                )
                return self._json(202, {
                    "conversation_id": conversation_id,
                    "user_message": user_message,
                    "assistant_message": None,
                    "agent": "manager",
                    "action": "waiting_human",
                    "queued_for_human": True,
                    "ai_enabled": False,
                    "human_status": updated.get("human_status", "connected"),
                    "human_ticket_id": updated.get("human_ticket_id"),
                    "context": json.loads(updated.get("context_summary") or "{}"),
                    "attachments": [
                        chat_attachments.public_metadata(item) for item in attachments
                    ],
                })
            result = orchestrator.process(
                payload.get("conversation_id"), message, attachments,
                retry=payload.get("retry") is True,
            )
            response = result.to_dict()
            saved = db.get_conversation(result.conversation_id) or {}
            response["ai_enabled"] = bool(saved.get("ai_enabled", 1))
            response["human_status"] = saved.get("human_status", "none")
            self._track_analytics("ai_response_completed", {
                "agent": response.get("agent", ""),
                "route_action": response.get("action", ""),
                "response_ms": int((time.perf_counter() - chat_started) * 1000),
            })
            if response.get("action") == "human":
                self._track_analytics("human_offer_shown")
            return self._json(200, response)
        except LLMNotConfigured as exc:
            return self._json(503, {"detail": str(exc)})
        except (json.JSONDecodeError, UnicodeDecodeError):
            return self._json(400, {"detail": "Некорректный JSON"})
        except ValueError as exc:
            return self._json(422, {"detail": str(exc)})
        except Exception as exc:
            return self._json(502, {"detail": f"Ошибка AI-провайдера: {exc}"})

    def _create_max_auth_link(self) -> None:
        configured_secret = settings.bot_integration_secret
        authorization = self.headers.get("Authorization", "")
        supplied_secret = authorization.removeprefix("Bearer ").strip()
        if not configured_secret:
            return self._json(503, {"detail": "Интеграция с MAX не настроена"})
        if not supplied_secret or not hmac.compare_digest(supplied_secret, configured_secret):
            return self._json(401, {"detail": "Неверные данные интеграции"})
        try:
            payload = self._read_json()
            max_user_id = int(payload.get("max_user_id"))
            legacy_chel_id = int(payload.get("chel_id"))
            login = db.create_max_login(max_user_id, legacy_chel_id)
            return self._json(201, {
                "auth_url": f"{settings.public_base_url}/auth/max?t={login['token']}",
                "expires_at": login["expires_at"],
            })
        except (ValueError, TypeError) as exc:
            return self._json(422, {"detail": str(exc)})
        except PermissionError as exc:
            return self._json(403, {"detail": str(exc)})

    def _create_messenger_auth_link(self) -> None:
        configured_secret = settings.bot_integration_secret
        authorization = self.headers.get("Authorization", "")
        supplied_secret = authorization.removeprefix("Bearer ").strip()
        if not configured_secret:
            return self._json(503, {"detail": "Интеграция с мессенджерами не настроена"})
        if not supplied_secret or not hmac.compare_digest(supplied_secret, configured_secret):
            return self._json(401, {"detail": "Неверные данные интеграции"})
        try:
            payload = self._read_json()
            login = db.create_messenger_login(
                provider=str(payload.get("provider", "")),
                provider_user_id=payload.get("provider_user_id", ""),
                chat_id=payload.get("chat_id", ""),
                intent_token=str(payload.get("intent_token", "")),
                legacy_chel_id=payload.get("legacy_chel_id"),
                from_manager=str(payload.get("from_manager", "")),
            )
            return self._json(201, {
                "auth_url": f"{settings.public_base_url}/auth/messenger?t={login['token']}",
                "expires_at": login["expires_at"],
                "chel_id": login["chel_id"],
            })
        except (ValueError, TypeError) as exc:
            return self._json(422, {"detail": str(exc)})
        except PermissionError as exc:
            return self._json(403, {"detail": str(exc)})

    def _start_messenger_auth(self) -> None:
        try:
            payload = self._read_json()
            provider = str(payload.get("provider", "")).strip().lower()
            return_path = str(payload.get("return_path", "")).strip()
            templates = {
                "telegram": settings.telegram_bot_auth_url,
                "max": settings.max_bot_auth_url,
            }
            if provider not in templates:
                raise ValueError("Выберите Telegram или MAX")
            template = templates[provider]
            if not template:
                return self._json(503, {
                    "detail": f"Бот {provider.upper() if provider == 'max' else 'Telegram'} пока не подключён",
                    "provider": provider,
                    "configured": False,
                })
            if "{token}" not in template or urlparse(template).scheme not in {"http", "https"}:
                return self._json(503, {
                    "detail": f"Ссылка на бота {provider} настроена некорректно",
                    "provider": provider,
                    "configured": False,
                })
            db.mark_current_user_registered(provider)
            intent = db.create_auth_intent(provider, return_path=return_path)
            bot_url = template.replace("{token}", quote(intent["token"], safe=""))
            return self._json(201, {
                "provider": provider,
                "bot_url": bot_url,
                "expires_at": intent["expires_at"],
                "configured": True,
            })
        except (ValueError, TypeError) as exc:
            return self._json(422, {"detail": str(exc)})

    def _consume_messenger_login(self, token: str) -> None:
        login = db.consume_login_token(token)
        if not login:
            owner_chel_id = db.get_consumed_login_owner(token)
            return_path = db.get_consumed_login_return_path(token)
            cookie = SimpleCookie()
            try:
                cookie.load(self.headers.get("Cookie", ""))
            except CookieError:
                cookie = SimpleCookie()
            session_cookie = cookie.get(settings.session_cookie_name)
            session_chel_id = db.get_session_chel_id(
                session_cookie.value if session_cookie else ""
            )
            if owner_chel_id and session_chel_id == owner_chel_id:
                db.set_current_chel_id(owner_chel_id)
                self.send_response(303)
                self._send_security_headers()
                self.send_header("Location", return_path or "/?auth=messenger_login")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                return
            if owner_chel_id:
                self.send_response(303)
                self._send_security_headers()
                self.send_header("Location", "/?auth=messenger_required")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                return
            return self._json(400, {
                "detail": "Ссылка недействительна. Вернитесь в мессенджер и получите новую.",
            })
        db.set_current_chel_id(login["chel_id"])
        identity = db.current_external_identity()
        db.mark_current_user_registered(identity["provider"] if identity else "max")
        self._track_analytics("registration_completed", {
            "method": identity["provider"] if identity else "max",
        })
        self.send_response(303)
        self._send_security_headers()
        self.send_header("Location", login.get("return_path") or "/?auth=messenger_login")
        self.send_header("Cache-Control", "no-store")
        self._send_session_cookie(login["session"])
        self.send_header(
            "Set-Cookie",
            "chel_id=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax"
            + (
                "; Secure"
                if settings.cookie_secure
                or self.headers.get("X-Forwarded-Proto", "").lower() == "https"
                else ""
            ),
        )
        self.end_headers()

    def _show_messenger_login_confirmation(self, path: str, token: str) -> None:
        """Do not consume one-time links on GET: messengers may prefetch them."""
        safe_path = "/auth/max" if path == "/auth/max" else "/auth/messenger"
        safe_token = escape(str(token or ""), quote=True)
        if not safe_token:
            return self._json(400, {
                "detail": "Ссылка недействительна. Вернитесь в мессенджер и получите новую.",
            })
        body = f"""<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Вход в Консилиум</title><style>
body{{margin:0;background:#f3f8f5;color:#17231f;font:16px/1.5 Arial,sans-serif;display:grid;min-height:100vh;place-items:center}}
main{{box-sizing:border-box;width:min(92vw,520px);padding:34px;border:1px solid #d8e5df;border-radius:28px;background:#fff;box-shadow:0 18px 50px #1232}}
span{{display:inline-grid;width:58px;height:58px;border-radius:18px;background:#e7f5ef;place-items:center;color:#176f57;font-size:30px}}
h1{{font-size:28px;line-height:1.2;margin:22px 0 12px}}p{{color:#60716b;margin:0 0 24px}}
button{{width:100%;border:0;border-radius:16px;background:#1f8063;color:#fff;font:700 18px Arial,sans-serif;padding:16px;cursor:pointer}}
small{{display:block;color:#82918c;text-align:center;margin-top:18px}}
</style></head><body><main><span>✓</span><h1>Подтвердите вход</h1>
<p>Нажмите кнопку, чтобы открыть свой аккаунт Консилиума на этом устройстве.</p>
<form method="post" action="{safe_path}"><input type="hidden" name="t" value="{safe_token}"><button type="submit">Войти в Консилиум</button></form>
<small>Ссылка одноразовая. Консилиум не получает пароль от мессенджера.</small></main></body></html>"""
        return self._bytes(200, body.encode("utf-8"), "text/html; charset=utf-8")

    def _set_human_preference(self, payload: dict) -> None:
        conversation_id = str(payload.get("conversation_id", "")).strip()
        channel = str(payload.get("channel", "")).strip()
        if channel != "chat":
            return self._json(422, {"detail": "Доступен чат с медицинским специалистом"})
        conversation = db.get_conversation(conversation_id)
        if not conversation:
            return self._json(404, {"detail": "Диалог не найден"})
        psychology_chat = conversation.get("dialog_type") == "masterclass_psychology"
        consultation_request = bool(payload.get("consultation_request")) and not psychology_chat
        if consultation_request:
            return self._json(422, {
                "detail": "Сначала оплатите консультацию в разделе «Консультации»",
            })
        recipient_role = "psychologist" if psychology_chat else "manager"
        missing_profile = ConsiliumHandler._interpretation_profile_missing(db.get_profile())
        if missing_profile:
            return self._json(422, {
                "code": "consultation_profile_required",
                "detail": "Перед консультацией заполните пол, возраст, рост и вес",
                "missing_fields": missing_profile,
            })

        confirmed, created = db.confirm_human_chat(
            conversation_id, f"H-{secrets.token_hex(3).upper()}",
            recipient_role=recipient_role,
            human_channel="chat",
        )
        if not confirmed:
            return self._json(404, {"detail": "Диалог не найден"})
        ticket_id = confirmed["human_ticket_id"]
        already_requested = not created
        self._track_analytics("human_channel_selected", {"channel": "chat"})
        if not already_requested:
            self._track_analytics("human_requested")

        specialist_name = "психологу" if psychology_chat else "медицинскому специалисту"
        text = (
            f"Обращение передано {specialist_name}. ИИ в этом диалоге приостановлен. "
            "Пишите сюда — специалист увидит сообщения и ответит в этой переписке. "
            "Пока ожидаете ответа, для общения с ИИ можно открыть новый диалог."
        )
        message = db.add_message(
            conversation_id, "assistant", text, recipient_role,
            {
                "action": "human_preference",
                "human_channel": "chat",
                "human_ticket_id": ticket_id,
                "human_recipient_role": recipient_role,
            },
        )
        if not already_requested:
            db.enqueue_manager_notifications(
                "new_request", conversation_id, message_id=message["id"],
                recipient_role=recipient_role,
                request_kind="",
            )
        return self._json(200, {
            "conversation_id": conversation_id,
            "ticket_id": ticket_id,
            "channel": "chat",
            "human_status": "pending",
            "recipient_role": recipient_role,
            "ai_enabled": False,
            "assistant_message": message,
        })

    @staticmethod
    def _normalize_russian_phone(value) -> str:
        digits = re.sub(r"\D", "", str(value))
        if len(digits) == 10:
            digits = "7" + digits
        elif len(digits) == 11 and digits.startswith("8"):
            digits = "7" + digits[1:]
        if not re.fullmatch(r"7[3489]\d{9}", digits):
            raise ValueError("Введите российский номер в формате +7 999 123-45-67")
        return f"+{digits}"

    @staticmethod
    def _validate_attachments(items) -> list[dict]:
        if not isinstance(items, list) or len(items) > 3:
            raise ValueError("Можно прикрепить не более трёх файлов")
        allowed = {"application/pdf", "text/plain", "text/csv", "image/jpeg", "image/png", "image/webp", "image/gif"}
        result = []
        for item in items:
            if not isinstance(item, dict):
                raise ValueError("Некорректное вложение")
            mime = str(item.get("type", ""))
            data_url = str(item.get("data_url", ""))
            if mime not in allowed or not data_url.startswith(f"data:{mime}"):
                raise ValueError("Поддерживаются изображения, PDF, TXT и CSV")
            if len(data_url) > 5_500_000:
                raise ValueError("Размер одного файла не должен превышать 4 МБ")
            validated = {
                "name": str(item.get("name", "file"))[:160], "type": mime,
                "data_url": data_url, "text": str(item.get("text", ""))[:12000],
            }
            validated.update(chat_attachments.store(validated, db.current_chel_id()))
            result.append(validated)
        return result

    @staticmethod
    def _interpretation_profile_missing(profile: dict) -> list[str]:
        required = ("sex", "age", "height_cm", "weight_kg")
        return [name for name in required if profile.get(name) in (None, "")]

    @staticmethod
    def _validate_payment_customer_name(value) -> str:
        full_name = " ".join(str(value or "").split())[:100]
        if len(full_name) < 5 or len(full_name.split()) < 2:
            raise ValueError("Введите фамилию и имя полностью")
        if any(char.isdigit() for char in full_name):
            raise ValueError("ФИО не должно содержать цифры")
        return full_name

    @staticmethod
    def _validate_profile(payload: dict, required: bool = False) -> dict:
        def optional_number(name: str, minimum: float, maximum: float):
            value = payload.get(name)
            if value in (None, ""):
                return None
            number = float(value)
            if not minimum <= number <= maximum:
                raise ValueError(f"Поле {name} должно быть от {minimum:g} до {maximum:g}")
            return number

        age_value = optional_number("age", 18, 99)
        if age_value is not None and not age_value.is_integer():
            raise ValueError("Возраст должен быть указан целым числом")
        age = int(age_value) if age_value is not None else None
        sex = str(payload.get("sex", ""))
        pregnancy = str(payload.get("pregnancy", "not_applicable"))
        smoking = str(payload.get("smoking", "unknown"))
        alcohol = str(payload.get("alcohol", "unknown"))
        activity = str(payload.get("activity", "unknown"))
        blood_pressure = str(payload.get("blood_pressure", "unknown"))
        blood_sugar = str(payload.get("blood_sugar", "unknown"))
        driving_time = str(payload.get("driving_time", "unknown"))
        dark_in_eyes = str(payload.get("dark_in_eyes", "unknown"))
        joint_pain = str(payload.get("joint_pain", "unknown"))
        fatigue = str(payload.get("fatigue", "unknown"))
        if sex not in {"", "female", "male"}:
            raise ValueError("Некорректное значение пола")
        if pregnancy not in {"yes", "no", "possible", "unknown", "not_applicable"}:
            raise ValueError("Некорректное значение беременности")
        if smoking not in {"never", "former", "current", "unknown"}:
            raise ValueError("Некорректный статус курения")
        choices = {
            "alcohol": (alcohol, {"never", "rarely", "weekly", "often", "unknown"}),
            "activity": (activity, {"low", "moderate", "high", "unknown"}),
            "blood_pressure": (blood_pressure, {"normal", "high", "low", "unstable", "unknown"}),
            "blood_sugar": (blood_sugar, {"normal", "high", "unknown"}),
            "driving_time": (driving_time, {"none", "up_to_1h", "1_to_2h", "over_2h", "unknown"}),
            "dark_in_eyes": (dark_in_eyes, {"yes", "no", "unknown"}),
            "joint_pain": (joint_pain, {"yes", "no", "unknown"}),
            "fatigue": (fatigue, {"yes", "no", "unknown"}),
        }
        for name, (value, allowed) in choices.items():
            if value not in allowed:
                raise ValueError(f"Некорректное значение поля {name}")

        def lines(name: str) -> list[str]:
            value = payload.get(name, [])
            if isinstance(value, str):
                value = value.splitlines()
            if not isinstance(value, list):
                raise ValueError(f"Поле {name} должно быть списком")
            return [" ".join(str(item).split())[:200] for item in value if str(item).strip()][:20]

        company_inn = "".join(str(payload.get("company_inn", "")).split())
        if company_inn and company_inn != db.TEST_COMPANY_INN and (
            not company_inn.isdigit() or len(company_inn) not in {10, 12}
        ):
            raise ValueError("ИНН должен состоять из 10 или 12 цифр")

        raw_tube_number = str(payload.get("tube_number", "")).strip()
        tube_number = db.normalize_tube_number(raw_tube_number)
        if raw_tube_number and not tube_number:
            raise ValueError("Номер пробирки должен состоять только из цифр")

        result = {
            "preferred_name": " ".join(str(payload.get("preferred_name", "")).split())[:100],
            "company_inn": company_inn, "age": age, "sex": sex,
            "height_cm": optional_number("height_cm", 50, 250),
            "weight_kg": optional_number("weight_kg", 40, 250),
            "pregnancy": pregnancy, "smoking": smoking,
            "alcohol": alcohol, "activity": activity, "blood_pressure": blood_pressure,
            "blood_sugar": blood_sugar, "dark_in_eyes": dark_in_eyes,
            "driving_time": driving_time,
            "joint_pain": joint_pain, "fatigue": fatigue,
            "conditions": lines("conditions"), "medications": lines("medications"),
            "allergies": lines("allergies"),
            "tube_number": tube_number,
            "notes": str(payload.get("notes", "")).strip()[:1000],
        }
        if required:
            missing = [name for name in ("company_inn", "age", "sex", "height_cm", "weight_kg") if result[name] in (None, "")]
            if missing:
                raise ValueError("Заполните обязательные поля: ИНН предприятия, возраст, пол, рост и вес")
            if smoking == "unknown" or alcohol == "unknown" or activity == "unknown" or driving_time == "unknown":
                raise ValueError("Ответьте на вопросы о курении, алкоголе, активности и времени за рулём")
        return result

    def _read_json(self, max_bytes: int = 32_000) -> dict:
        length = int(self.headers.get("Content-Length", "0"))
        if length > max_bytes:
            raise ValueError("Слишком большой запрос")
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def _track_analytics(self, event_name: str, properties: dict | None = None) -> None:
        analytics.record_server_event(
            db.current_chel_id(), event_name, properties,
            user_agent=self.headers.get("User-Agent", ""),
            session_id=self.headers.get("X-Analytics-Session", ""),
        )

    def _admin_authorized(self) -> bool:
        if not settings.admin_dashboard_token:
            self._json(503, {
                "detail": "Панель отключена: задайте ADMIN_DASHBOARD_TOKEN",
            })
            return False
        if not admin_token_valid(self.headers.get("Authorization", "")):
            self._json(401, {"detail": "Неверный токен администратора"})
            return False
        return True

    def _manager_cookie(self) -> str:
        cookie = SimpleCookie()
        try:
            cookie.load(self.headers.get("Cookie", ""))
        except CookieError:
            return ""
        value = cookie.get(MANAGER_SESSION_COOKIE)
        return value.value if value else ""

    def _user_session_cookie(self) -> str:
        cookie = SimpleCookie()
        try:
            cookie.load(self.headers.get("Cookie", ""))
        except CookieError:
            return ""
        value = cookie.get(settings.session_cookie_name)
        return value.value if value else ""

    def _manager_authorized(self) -> dict | None:
        manager = db.get_staff_session(self._manager_cookie())
        if not manager:
            self._json(401, {"detail": "Войдите под учётной записью менеджера"})
            return None
        if self.command != "GET" and self.headers.get("X-Consilium-Manager") != "1":
            self._json(403, {"detail": "Запрос менеджера не подтверждён"})
            return None
        return manager

    @staticmethod
    def _validate_body_symptom(payload: dict) -> dict:
        regions = {
            "Голова", "Шея", "Грудь", "Живот", "Таз",
            "Левое плечо", "Правое плечо", "Левая рука", "Правая рука",
            "Левая кисть", "Правая кисть", "Левое бедро", "Правое бедро",
            "Левая нога", "Правая нога", "Левая стопа", "Правая стопа",
            "Верх спины", "Поясница",
        }
        symptom_types = {
            "Боль", "Жжение", "Онемение", "Покалывание", "Зуд",
            "Отёк", "Слабость", "Сыпь", "Другое",
        }
        patterns = {"constant", "episodes", "movement", "touch", "unknown"}
        durations = {"", "minutes", "hours", "days", "weeks", "months"}
        region = " ".join(str(payload.get("region", "")).split())
        symptom_type = " ".join(str(payload.get("symptom_type", "")).split())
        if region not in regions:
            raise ValueError("Выберите область на карте тела")
        if symptom_type not in symptom_types:
            raise ValueError("Выберите характер симптома")
        if symptom_type == "Другое":
            custom_symptom = " ".join(str(payload.get("custom_symptom", "")).split())[:100]
            if not custom_symptom:
                raise ValueError("Опишите симптом своими словами")
            symptom_type = custom_symptom
        intensity = int(payload.get("intensity", 0))
        if intensity < 1 or intensity > 10:
            raise ValueError("Интенсивность должна быть от 1 до 10")
        view = str(payload.get("view", "front"))
        pattern = str(payload.get("pattern", "constant"))
        duration = str(payload.get("duration", ""))
        if view not in {"front", "back"} or pattern not in patterns or duration not in durations:
            raise ValueError("Некорректные параметры симптома")
        started_at = str(payload.get("started_at", "")).strip()[:40]
        notes = str(payload.get("notes", "")).strip()[:1000]
        return {
            "region": region, "view": view, "symptom_type": symptom_type,
            "intensity": intensity, "started_at": started_at,
            "duration": duration, "pattern": pattern, "notes": notes,
        }

    def do_DELETE(self) -> None:
        path = urlparse(self.path).path
        if path.startswith("/api/manager/conversations/") and "/messages/" in path:
            manager = self._manager_authorized()
            if not manager:
                return
            suffix = path.removeprefix("/api/manager/conversations/").strip("/")
            conversation_id, separator, message_value = suffix.partition("/messages/")
            if not separator or not conversation_id or "/" in message_value:
                return self._json(404, {"detail": "Маршрут панели менеджера не найден"})
            try:
                deleted = db.manager_delete_message(
                    conversation_id, int(message_value), manager["display_name"],
                    manager.get("role", "manager"),
                )
                if not deleted:
                    return self._json(404, {"detail": "Сообщение не найдено"})
                return self._json(200, deleted)
            except (ValueError, TypeError) as exc:
                return self._json(422, {"detail": str(exc)})
        if path.startswith("/api/admin/managers/"):
            if not self._admin_authorized():
                return
            try:
                staff_id = int(path.removeprefix("/api/admin/managers/").strip("/"))
            except ValueError:
                return self._json(400, {"detail": "Некорректный идентификатор менеджера"})
            if db.admin_delete_staff(staff_id):
                return self._json(200, {"deleted": staff_id})
            return self._json(404, {"detail": "Менеджер не найден"})
        if path.startswith("/api/admin/examinations/"):
            if not self._admin_authorized():
                return
            examination_id = path.removeprefix("/api/admin/examinations/").strip("/")
            if db.admin_delete_examination(examination_id):
                return self._json(200, {"deleted": examination_id})
            return self._json(404, {"detail": "Обследование не найдено"})
        self._ensure_user_context()
        if path.startswith("/api/purchases/"):
            order_id = path.removeprefix("/api/purchases/").strip("/")
            try:
                hidden = db.hide_payment_order(order_id)
                self._track_analytics("purchase_attempt_removed", {
                    "provider": "yookassa", "status": hidden.get("status", ""),
                })
                return self._json(200, {"deleted": order_id})
            except ValueError as exc:
                message = str(exc)
                status = 404 if message == "Заказ не найден" else 409
                return self._json(status, {"detail": message})
        if path.startswith("/api/memories/"):
            try:
                memory_id = int(path.removeprefix("/api/memories/"))
            except ValueError:
                return self._json(400, {"detail": "Некорректный идентификатор"})
            if db.delete_memory(memory_id):
                return self._json(200, {"deleted": memory_id})
            return self._json(404, {"detail": "Запись памяти не найдена"})
        if path.startswith("/api/body-symptoms/"):
            try:
                symptom_id = int(path.removeprefix("/api/body-symptoms/"))
            except ValueError:
                return self._json(400, {"detail": "Некорректный идентификатор"})
            if db.delete_body_symptom(symptom_id):
                return self._json(200, {"deleted": symptom_id})
            return self._json(404, {"detail": "Отметка симптома не найдена"})
        return self._json(404, {"detail": "Маршрут не найден"})

    def _json(self, status: int, payload) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._send_security_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self._send_identity_cookie()
        self._send_pending_user_session_cookie()
        self._send_cleared_user_session_cookie()
        self._send_manager_cookie()
        self.end_headers()
        self._write_response_body(body)

    def _bytes(
        self, status: int, body: bytes, content_type: str, *, disposition: str = "",
    ) -> None:
        self.send_response(status)
        self._send_security_headers()
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "private, no-store")
        if disposition:
            self.send_header("Content-Disposition", disposition)
        self._send_identity_cookie()
        self.end_headers()
        self._write_response_body(body)

    def _send_file(
        self, path: Path, content_type: str, *, allow_metrika_frame: bool = False,
        cache_control: str = "no-store",
    ) -> None:
        if not path.exists():
            return self._json(404, {"detail": "Файл не найден"})
        body = path.read_bytes()
        self.send_response(200)
        self._send_security_headers(allow_metrika_frame=allow_metrika_frame)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache_control)
        self._send_identity_cookie()
        self.end_headers()
        self._write_response_body(body)

    def _write_response_body(self, body: bytes) -> None:
        """Ignore a client disconnect after the response has already been built."""
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            # Browsers can cancel an obsolete polling request while a newer one
            # is already in flight. This is not a server-side chat failure.
            return

    def _stream_telegram_media(self, upstream, media: dict) -> None:
        """Copy Telegram bytes to the browser without buffering or local files."""
        try:
            status = int(getattr(upstream, "status", None) or upstream.getcode() or 200)
            content_type = str(
                upstream.headers.get("Content-Type")
                or media.get("mime_type") or "application/octet-stream"
            )
            self.send_response(status)
            self._send_security_headers()
            self.send_header("Content-Type", content_type)
            for header in ("Content-Length", "Content-Range", "Accept-Ranges"):
                value = upstream.headers.get(header)
                if value:
                    self.send_header(header, str(value))
            if not upstream.headers.get("Accept-Ranges"):
                self.send_header("Accept-Ranges", "bytes")
            self.send_header("Cache-Control", "private, max-age=300")
            self._send_identity_cookie()
            self.end_headers()
            while True:
                chunk = upstream.read(64 * 1024)
                if not chunk:
                    break
                self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError):
            return
        finally:
            upstream.close()

    def _serve_mtproto_media(self, media: dict, range_header: str) -> None:
        """Stream large Telegram media through MTProto without disk storage."""
        try:
            stream = telegram_mtproto.open_media(media, range_header)
        except telegram_mtproto.TelegramRangeNotSatisfiable as exc:
            self.send_response(416)
            self._send_security_headers()
            self.send_header("Content-Range", f"bytes */{exc.total_size}")
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        except telegram_mtproto.TelegramMTProtoUnavailable as exc:
            return self._json(503, {"detail": str(exc)})
        try:
            self.send_response(stream.status)
            self._send_security_headers()
            self.send_header("Content-Type", stream.content_type)
            self.send_header("Content-Length", str(stream.content_length))
            if stream.content_range:
                self.send_header("Content-Range", stream.content_range)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Cache-Control", "private, max-age=300")
            self._send_identity_cookie()
            self.end_headers()
            while True:
                chunk = stream.read()
                if not chunk:
                    break
                self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError, telegram_mtproto.TelegramMTProtoUnavailable):
            return
        finally:
            stream.close()

    def _ensure_user_context(self) -> None:
        query = parse_qs(urlparse(self.path).query)
        rop_link = str(query.get("rop", [""])[0]).strip().lower() in {
            "1", "true", "yes", "rop",
        }
        from_manager = (
            query.get("from_manager", [""])[0]
            or query.get("splitter_source", [""])[0]
        )
        cookie = SimpleCookie()
        try:
            cookie.load(self.headers.get("Cookie", ""))
        except CookieError:
            cookie = SimpleCookie()
        session_cookie = cookie.get(settings.session_cookie_name)
        session_chel_id = db.get_session_chel_id(session_cookie.value if session_cookie else "")
        if session_chel_id:
            self._identity_cookie_required = False
            self._authenticated_session = True
            db.set_current_chel_id(session_chel_id)
            if rop_link:
                db.mark_user_rop_link(session_chel_id)
            return
        self._authenticated_session = False
        candidate = cookie.get("chel_id").value if cookie.get("chel_id") else ""
        if not re.fullmatch(r"chel_[A-Za-z0-9_-]{8,64}", candidate) or not db.user_exists(candidate):
            candidate = f"chel_{secrets.token_hex(16)}"
            self._identity_cookie_required = True
        else:
            self._identity_cookie_required = False
        db.ensure_user(candidate, pending=True, from_manager=from_manager)
        if rop_link:
            db.mark_user_rop_link(candidate)
        db.set_current_chel_id(candidate)

    def _send_session_cookie(self, session_value: str) -> None:
        parts = [
            f"{settings.session_cookie_name}={session_value}",
            "Path=/",
            f"Max-Age={settings.session_ttl_days * 86400}",
            "HttpOnly",
            "SameSite=Lax",
        ]
        if settings.cookie_secure or self.headers.get("X-Forwarded-Proto", "").lower() == "https":
            parts.append("Secure")
        self.send_header("Set-Cookie", "; ".join(parts))

    def _send_pending_user_session_cookie(self) -> None:
        token = getattr(self, "_user_session_to_set", "")
        if token:
            self._send_session_cookie(token)

    def _send_identity_cookie(self) -> None:
        if not getattr(self, "_identity_cookie_required", False):
            return
        parts = [
            f"chel_id={db.current_chel_id()}",
            "Path=/",
            "Max-Age=31536000",
            "HttpOnly",
            "SameSite=Lax",
        ]
        if settings.cookie_secure or self.headers.get("X-Forwarded-Proto", "").lower() == "https":
            parts.append("Secure")
        self.send_header("Set-Cookie", "; ".join(parts))

    def _send_cleared_user_session_cookie(self) -> None:
        if not getattr(self, "_clear_user_session", False):
            return
        parts = [
            f"{settings.session_cookie_name}=",
            "Path=/",
            "Max-Age=0",
            "HttpOnly",
            "SameSite=Lax",
        ]
        if settings.cookie_secure or self.headers.get("X-Forwarded-Proto", "").lower() == "https":
            parts.append("Secure")
        self.send_header("Set-Cookie", "; ".join(parts))

    def _send_manager_cookie(self) -> None:
        token = getattr(self, "_manager_session_to_set", "")
        clear = getattr(self, "_clear_manager_session", False)
        if not token and not clear:
            return
        parts = [
            f"{MANAGER_SESSION_COOKIE}={token}",
            "Path=/",
            f"Max-Age={0 if clear else 43200}",
            "HttpOnly",
            "SameSite=Strict",
        ]
        if settings.cookie_secure or self.headers.get("X-Forwarded-Proto", "").lower() == "https":
            parts.append("Secure")
        self.send_header("Set-Cookie", "; ".join(parts))

    def _send_security_headers(self, *, allow_metrika_frame: bool = False) -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        if not allow_metrika_frame:
            self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
        metrika_configured = (
            settings.yandex_metrika_counter_id.isdigit()
            or settings.yandex_metrika_marketer_counter_id.isdigit()
        )
        metrika_sources = (
            " https://mc.yandex.ru https://mc.yandex.com https://mc.webvisor.com "
            "https://mc.webvisor.org https://yastatic.net wss://mc.yandex.ru "
            "wss://mc.yandex.com wss://mc.webvisor.com wss://mc.webvisor.org"
            if metrika_configured else ""
        )
        metrika_frame_ancestors = (
            "'self' https://metrika.yandex.ru https://metrika.yandex.by "
            "https://metrika.yandex.com https://metrika.yandex.com.tr "
            "https://metrika.yandex.kz https://metrika.yandex.uz "
            "https://metrica.yandex https://metrica.yandex.ru "
            "https://metrica.yandex.by https://metrica.yandex.com "
            "https://metrica.yandex.com.tr https://metrica.yandex.kz "
            "https://analytics.yandex.ru https://analytics.yandex.by "
            "https://analytics.yandex.com https://analytics.yandex.com.tr "
            "https://analytics.yandex.kz https://metr.yandex.ru "
            "https://metr.yandex.by https://metr.yandex.com "
            "https://metr.yandex.com.tr https://metr.yandex.kz "
            "https://metrika.ya.ru https://metrica.ya.ru "
            "https://webvisor.com https://*.webvisor.com"
            if allow_metrika_frame and metrika_configured
            else "'none'"
        )
        metrika_frame_sources = (
            " https://mc.yandex.ru https://mc.yandex.com "
            "https://mc.webvisor.com https://mc.webvisor.org"
            if metrika_configured else ""
        )
        self.send_header(
            "Content-Security-Policy",
            f"default-src 'self'; script-src 'self'{metrika_sources}; "
            "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
            "font-src 'self' https://fonts.gstatic.com data:; "
            f"img-src 'self' data: blob:{metrika_sources}; connect-src 'self'{metrika_sources}; "
            f"child-src 'self' blob:{metrika_frame_sources}; "
            f"frame-src 'self' blob:{metrika_frame_sources}; "
            "worker-src 'self' blob:; object-src 'none'; "
            "base-uri 'self'; form-action 'self'; "
            f"frame-ancestors {metrika_frame_ancestors}",
        )

    def log_message(self, format: str, *args) -> None:
        message = format % args
        message = re.sub(r"(/auth/(?:max|messenger)\?t=)[^ ]+", r"\1[REDACTED]", message)
        message = re.sub(r"([?&]branch=)[^ &]+", r"\1[REDACTED]", message)
        print(f"{self.address_string()} — {message}")


def serve() -> None:
    _record_startup_event("Начало запуска")
    db.init_db()
    analytics.init_db()
    analytics.cleanup_old_events()
    _record_startup_event("База данных готова")
    schedule_stop = examination_schedule.start_background_sync(_record_startup_event)
    reoffer_stop = checkup_reoffers.start_background_scheduler(_record_startup_event)
    weight_reminder_stop = weight_reminders.start_background_scheduler(_record_startup_event)
    funnel_monitor_stop = funnel_monitor.start_background_monitor(_record_startup_event)
    manager_daily_report_stop = manager_daily_report.start_background_scheduler(
        _record_startup_event,
    )
    notification_health_stop = notification_health.start_background_scheduler(
        _record_startup_event,
    )
    retention_stop = data_retention.start_background_scheduler(_record_startup_event)
    server = ConsiliumHTTPServer((settings.host, settings.port), ConsiliumHandler)
    _record_startup_event(f"Порт {settings.port} открыт")
    browser_host = "127.0.0.1" if settings.host in {"0.0.0.0", "::", ""} else settings.host
    browser_url = f"http://{browser_host}:{settings.port}"
    print(f"Консилиум запущен: {browser_url}")
    try:
        masterclass_test_url = _local_masterclass_test_url(browser_url)
    except (OSError, ValueError) as exc:
        masterclass_test_url = ""
        _record_startup_event(
            f"Не удалось подготовить локальную ссылку мастер-класса: {exc}",
        )
    if masterclass_test_url:
        print("ТЕСТОВЫЙ РЕЖИМ МАСТЕР-КЛАССА:")
        print(masterclass_test_url)
    if settings.host in {"0.0.0.0", "::", ""}:
        print("Для телефона используйте IP-адрес этого компьютера в той же Wi-Fi сети.")
    if settings.auto_open_browser:
        opener = threading.Timer(0.6, webbrowser.open, args=(browser_url,))
        opener.daemon = True
        opener.start()
    print("Нажмите Ctrl+C для остановки")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        schedule_stop.set()
        reoffer_stop.set()
        weight_reminder_stop.set()
        funnel_monitor_stop.set()
        manager_daily_report_stop.set()
        notification_health_stop.set()
        retention_stop.set()
        _record_startup_event("Остановка сервера")
        server.server_close()
