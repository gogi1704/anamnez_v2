const state = {
  active: 'manager',
  processing: false,
  conversationId: localStorage.getItem('consilium_conversation_id'),
  conversationType: 'general',
  context: null,
  urgency: 'routine',
  attachments: [],
  memories: [],
  profile: null,
  onboarding: null,
  onboardingStep: 0,
  onboardingAnswers: {},
  selectedTests: new Set(),
  mainInitialized: false,
  fontSize: 'standard',
  bodySymptoms: [],
  selectedBodyRegion: null,
  selectedBodyView: 'front',
  selectedSymptomType: null,
  bodyMapReturnScreen: '',
  healthHistory: [],
  healthHistoryFilter: 'all',
  labDocuments: [],
  identity: null,
  aiEnabled: true,
  humanStatus: 'none',
  unreadCounts: {},
  lastMessageId: 0,
  returnToHumanAfterContextEdit: false,
  contextEditTicketId: null,
  returnToChatAfterExaminations: false,
  paymentReviewSource: '',
  paymentReviewOrderId: '',
  paymentReceiptEmail: '',
  publicConfig: {},
  messengerLinkJustCompleted: '',
  purchases: [],
  consultations: [],
  paymentReviewConversationId: '',
  resultFlowActive: false,
  resultFlowDocuments: [],
  miniProfilePurpose: 'interpretation',
  pendingLabAction: null,
  checkupReoffer: null,
  marketerOfferInitialized: false,
  marketerAllPackagesExpanded: false,
  marketerExpandedTests: new Set(),
  marketerOfferObserver: null,
  marketerResultObserver: null,
  offerViewGoalTracked: false,
  metrikaVisitParamsSent: false,
  paymentSuccessGoalOrders: new Set(),
  weightReminders: [],
  weightDiary: null,
  weightDiaryEditingId: null,
  weightDiaryEditingDate: '',
  weightBodyMeasurements: null,
  weightPersonality: null,
  psychologySessions: null,
  psychologySessionPackageSize: 1,
  healthPassport: null,
  healthPassportOfferHandled: false,
  healthPassportProgressTimer: null,
  healthPassportCheckupMetric2: false,
  masterclassEntry: null,
  masterclassAnonymousPending: false,
  chatGuideStep: -1,
  chatGuideType: '',
  chatGuidesSeen: new Set(),
  postOnboardingFlowBlocked: false,
  postOnboardingConsultationPending: false,
  consultationTopic: '',
  entryDirectionReturnEnabled: false,
};

const $ = selector => document.querySelector(selector);
const messages = $('#messages');
const timeline = $('#timeline');
const input = $('#messageInput');
const ANONYMOUS_ACCESS_KEY = 'consilium_anonymous_access';
const WELCOME_SEEN_KEY = 'consilium_welcome_seen';
const INSTALL_DISMISSED_KEY = 'consilium_install_dismissed_at';
const MESSENGER_LINK_PENDING_KEY = 'consilium_messenger_link_pending';
const SPECIALIST_ANALYSIS_PENDING_KEY = 'consilium_specialist_analysis_pending';
const REQUESTED_CONVERSATION_KEY = 'consilium_requested_conversation_id';
const PAYMENT_PENDING_ORDER_KEY = 'consilium_pending_payment_order';
const RESULT_FLOW_KEY = 'consilium_result_flow_v1';
const ENTRY_DIRECTION_RETURN_KEY = 'consilium_entry_direction_return_v1';
const LEGACY_PSYCHOLOGY_CHAT_GUIDE_KEY = 'consilium_psychology_chat_guide_v1';
const INSTALL_REOFFER_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
let userAudioContext = null;
let deferredInstallPrompt = null;
let installOfferTimer = null;
let viewportSyncFrame = null;
let backNavigationArmed = false;
let allowBackNavigation = false;
let welcomeNextAction = null;
let installAfterCapabilities = false;
let analyticsFlushTimer = null;
let analyticsSending = false;
let questionShownAt = 0;
let currentOnboardingAnalyticsScreen = '';
let checkupDwellTimer = null;
let checkupDwellLastTick = 0;
let checkupDwellSeconds = 0;
let checkupDwellLastReported = -1;

const ANALYTICS_QUEUE_KEY = 'consilium_analytics_queue_v1';
const ANALYTICS_SESSION_KEY = 'consilium_analytics_session_v1';
const ANALYTICS_SESSION_TTL = 30 * 60 * 1000;
const SPLITTER_STAGE_QUEUE_KEY = 'consilium_splitter_stage_queue_v1';

function analyticsUuid() {
  return crypto.randomUUID?.() || `evt-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function getAnalyticsSession() {
  const now = Date.now();
  try {
    const saved = JSON.parse(sessionStorage.getItem(ANALYTICS_SESSION_KEY) || '{}');
    if (saved.id && now - Number(saved.lastSeen || 0) < ANALYTICS_SESSION_TTL) {
      saved.lastSeen = now;
      sessionStorage.setItem(ANALYTICS_SESSION_KEY, JSON.stringify(saved));
      return saved.id;
    }
  } catch {}
  const id = `ses-${analyticsUuid()}`;
  sessionStorage.setItem(ANALYTICS_SESSION_KEY, JSON.stringify({id,lastSeen:now}));
  return id;
}

const analyticsSessionId = getAnalyticsSession();

function analyticsAttribution() {
  const params = new URLSearchParams(location.search);
  return {
    source: state.checkupReoffer?.test
      ? 'diagnostic'
      : state.checkupReoffer?.active
      ? 'pre_exam_reminder'
      : isMasterclassEntryUrl()
      ? 'masterclass'
      : isResultEntryUrl()
      ? 'result'
      : params.get('splitter_source') || params.get('utm_source') || params.get('source') || '',
    campaign: params.get('utm_campaign') || '',
    medium: params.get('utm_medium') || '',
    app_mode: isInstalledApp() ? 'standalone' : 'browser',
    page_version: '20260805',
    audience_group: state.checkupReoffer?.audienceGroup || '',
  };
}

function currentSplitterTracking() {
  const params = new URLSearchParams(location.search);
  const attemptId = params.get('splitter_attempt') || '';
  const visitorId = params.get('splitter_id') || '';
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  return uuidPattern.test(attemptId) && uuidPattern.test(visitorId) ? {attemptId,visitorId} : null;
}

function isMedicalExamSplitterEntry() {
  const params = new URLSearchParams(location.search);
  const visitorId = params.get('splitter_id') || '';
  const variant = params.get('splitter_variant') || '';
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  return uuidPattern.test(visitorId) && ['a','b'].includes(variant);
}

function readSplitterStageQueue() {
  try {
    const queue = JSON.parse(localStorage.getItem(SPLITTER_STAGE_QUEUE_KEY) || '[]');
    return Array.isArray(queue) ? queue.slice(-30) : [];
  } catch { return []; }
}

function writeSplitterStageQueue(queue) {
  try { localStorage.setItem(SPLITTER_STAGE_QUEUE_KEY, JSON.stringify(queue.slice(-30))); } catch {}
}

function queueSplitterStage(event) {
  const tracking = currentSplitterTracking();
  if (!tracking || !['javascript_started','welcome_shown'].includes(event)) return;
  const queue = readSplitterStageQueue();
  const key = `${tracking.attemptId}:${event}`;
  if (!queue.some(item => item.key === key)) queue.push({key,...tracking,event});
  writeSplitterStageQueue(queue);
  flushSplitterStages();
}

async function flushSplitterStages({beacon = false} = {}) {
  const queue = readSplitterStageQueue();
  if (!queue.length) return;
  if (beacon && navigator.sendBeacon) {
    for (const item of queue) {
      navigator.sendBeacon('/api/splitter/event', new Blob([JSON.stringify(item)], {type:'application/json'}));
    }
    return;
  }
  for (const item of queue) {
    try {
      const response = await fetch('/api/splitter/event', {
        method:'POST', keepalive:true,
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify(item),
      });
      if (!response.ok) break;
      writeSplitterStageQueue(readSplitterStageQueue().filter(queued => queued.key !== item.key));
    } catch { break; }
  }
}

function readAnalyticsQueue() {
  try {
    const queue = JSON.parse(localStorage.getItem(ANALYTICS_QUEUE_KEY) || '[]');
    return Array.isArray(queue) ? queue.slice(-200) : [];
  } catch { return []; }
}

function writeAnalyticsQueue(queue) {
  try { localStorage.setItem(ANALYTICS_QUEUE_KEY, JSON.stringify(queue.slice(-200))); } catch {}
}

function experimentAnalyticsProperties() {
  const experiment = state.publicConfig?.experiment;
  if (!experiment?.enabled || !['control','marketer'].includes(experiment.variant)) return {};
  return {
    experiment_key:String(experiment.key || ''),
    experiment_variant:String(experiment.variant || ''),
    funnel_version:String(experiment.version || ''),
    marketer_variant:String(experiment.marketer_variant || ''),
  };
}

function isMarketerFunnel() {
  return state.publicConfig?.experiment?.enabled
    && state.publicConfig.experiment.variant === 'marketer';
}

function isMarketerVariantC() {
  return isMarketerFunnel()
    && state.publicConfig?.experiment?.marketer_variant === 'c';
}

function hasDedicatedMarketerMetrika() {
  return isMarketerFunnel()
    && state.publicConfig?.yandex_metrika_marketer_counter_active === true;
}

const MARKETER_SCREEN_GOALS = Object.freeze({
  exam_selection:'personal',
  exam_results_preview:'personal_kabinet',
  payment:'personal_proverka',
  exam_objection:'otkaz_1',
  completion_skipped:'otkaz_2',
});

function sendMarketerMetrikaGoal(goal, details = {}) {
  if (!hasDedicatedMarketerMetrika() || onboardingAnalyticsContext() !== 'onboarding') return;
  window.consiliumMetrikaGoal?.(goal, details);
}

function queueMarketerScreenGoal(screen, previousScreen = '') {
  // Re-rendering the current screen (for example after selecting a check-up)
  // is not a transition and must not create another Yandex goal.
  if (!screen || screen === previousScreen || !hasDedicatedMarketerMetrika()) return;
  let goal = MARKETER_SCREEN_GOALS[screen] || '';
  if (screen.startsWith('question_')) {
    const questionKey = screen.slice('question_'.length);
    const questionIndex = onboardingQuestions.findIndex(question => question.key === questionKey);
    if (questionIndex >= 0) goal = `step_${questionIndex + 1}`;
  } else if (screen === 'completion' && state.onboarding?.payment_status === 'pay_at_exam') {
    goal = 'offline';
  }
  if (!goal) return;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (currentOnboardingAnalyticsScreen !== screen) return;
    if ($('#onboarding')?.classList.contains('hidden')) return;
    sendMarketerMetrikaGoal(goal, {screen});
  }));
}

function trackEvent(eventName, properties = {}) {
  const queue = readAnalyticsQueue();
  queue.push({
    event_id:`web-${analyticsUuid()}`,
    session_id:analyticsSessionId,
    event_name:eventName,
    client_at:new Date().toISOString(),
    properties:{...analyticsAttribution(),...experimentAnalyticsProperties(),...properties},
  });
  writeAnalyticsQueue(queue);
  clearTimeout(analyticsFlushTimer);
  analyticsFlushTimer = setTimeout(() => flushAnalytics(), queue.length >= 10 ? 800 : 6000);
  trackMetrikaGoal(eventName, properties);
}

function onboardingAnalyticsContext() {
  if (state.resultFlowActive) return 'result';
  if (state.checkupReoffer?.test) return 'chat';
  if (state.checkupReoffer?.active) return 'reoffer';
  return state.returnToChatAfterExaminations ? 'chat' : 'onboarding';
}

const CHECKUP_DWELL_KEY = 'consilium_checkup_dwell_v1';

function checkupDwellJourney() {
  return `${analyticsSessionId}:exam_selection`;
}

function readCheckupDwell() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(CHECKUP_DWELL_KEY) || '{}');
    return saved.journeyId === checkupDwellJourney() ? Math.max(0, Number(saved.seconds || 0)) : 0;
  } catch { return 0; }
}

function saveCheckupDwell() {
  try {
    sessionStorage.setItem(CHECKUP_DWELL_KEY, JSON.stringify({
      journeyId:checkupDwellJourney(), seconds:Math.floor(checkupDwellSeconds),
    }));
  } catch {}
}

function reportCheckupDwell({beacon = false, force = false} = {}) {
  if (isMarketerFunnel() || state.checkupReoffer?.active) return;
  const seconds = Math.floor(checkupDwellSeconds);
  if (!force && seconds === checkupDwellLastReported) return;
  checkupDwellLastReported = seconds;
  const payload = JSON.stringify({journey_id:checkupDwellJourney(), active_seconds:seconds});
  if (beacon && navigator.sendBeacon) {
    navigator.sendBeacon('/api/checkup-reoffer/dwell', new Blob([payload], {type:'application/json'}));
    return;
  }
  fetch('/api/checkup-reoffer/dwell', {
    method:'POST', keepalive:true, headers:{'Content-Type':'application/json'}, body:payload,
  }).catch(() => {});
}

function tickCheckupDwell() {
  const now = performance.now();
  if (document.visibilityState === 'visible' && document.hasFocus()) {
    const elapsed = checkupDwellLastTick ? Math.min(2, (now - checkupDwellLastTick) / 1000) : 0;
    checkupDwellSeconds += Math.max(0, elapsed);
    saveCheckupDwell();
    const seconds = Math.floor(checkupDwellSeconds);
    if (
      (seconds >= 30 && checkupDwellLastReported < 30)
      || (seconds > 120 && checkupDwellLastReported <= 120)
      || (seconds > 0 && seconds % 30 === 0)
    ) {
      reportCheckupDwell();
    }
  }
  checkupDwellLastTick = now;
}

function startCheckupDwell() {
  if (isMarketerFunnel() || onboardingAnalyticsContext() !== 'onboarding') return;
  if (checkupDwellTimer) return;
  checkupDwellSeconds = readCheckupDwell();
  checkupDwellLastTick = performance.now();
  reportCheckupDwell({force:true});
  checkupDwellTimer = setInterval(tickCheckupDwell, 1000);
}

function stopCheckupDwell({beacon = false} = {}) {
  if (!checkupDwellTimer) return;
  tickCheckupDwell();
  clearInterval(checkupDwellTimer);
  checkupDwellTimer = null;
  checkupDwellLastTick = 0;
  reportCheckupDwell({beacon, force:true});
}

function onboardingMetric2Context(screen) {
  return ['health_passport_offer','health_passport_ready','health_passport_checkups'].includes(screen)
    ? 'onboarding'
    : onboardingAnalyticsContext();
}

function trackOnboardingScreen(screen) {
  const previousScreen = currentOnboardingAnalyticsScreen;
  currentOnboardingAnalyticsScreen = screen;
  trackEvent('onboarding_screen_viewed', {
    screen, previous_screen:previousScreen, context:onboardingMetric2Context(screen),
  });
  queueMarketerScreenGoal(screen, previousScreen);
  if (screen === 'exam_selection') startCheckupDwell();
  else stopCheckupDwell();
}

function trackOnboardingAction(action, screen = currentOnboardingAnalyticsScreen) {
  if (!screen || !action) return;
  trackEvent('onboarding_screen_action', {
    screen, action, context:onboardingMetric2Context(screen),
  });
}

function trackMetrikaGoal(eventName, properties = {}) {
  const fixedGoals = {
    experiment_assigned:'experiment_assigned',
    welcome_continued:'welcome_continue', appearance_completed:'font_size_selected',
    questionnaire_started:'questionnaire_started', questionnaire_completed:'questionnaire_completed',
    examinations_offer_viewed:'exam_offer_viewed', examinations_opened:'exam_options_opened',
    examinations_selection_completed:'exam_selection_completed', onboarding_completed:'onboarding_completed',
    payment_viewed:'payment_viewed', payment_redirected:'payment_redirected',
    payment_succeeded:'payment_succeeded', payment_canceled:'payment_canceled',
    payment_pending:'payment_pending', completion_viewed:'completion_viewed',
    capabilities_viewed:'capabilities_viewed', chat_opened:'chat_opened',
    first_message_sent:'first_message_sent', human_requested:'human_requested',
    install_clicked:'install_clicked',
  };
  let goal = fixedGoals[eventName] || '';
  if (eventName === 'registration_method_selected') {
    const method = String(properties.method || properties.provider || '');
    if (['max','telegram','anonymous'].includes(method)) goal = `registration_${method}`;
  }
  if (eventName === 'payment_method_selected') {
    const method = String(properties.method || '');
    if (method === 'online') goal = 'payment_online';
    if (method === 'at_exam') goal = 'payment_at_exam';
  }
  if (goal) window.consiliumMetrikaGoal?.(goal, {
    screen:String(properties.screen || currentOnboardingAnalyticsScreen || '').slice(0,80),
    action:String(properties.action || '').slice(0,80),
  });
}

async function flushAnalytics({ beacon = false } = {}) {
  if (analyticsSending) return;
  const queue = readAnalyticsQueue();
  if (!queue.length) return;
  const batch = queue.slice(0, 30);
  const body = JSON.stringify({events:batch});
  if (beacon && navigator.sendBeacon) {
    if (navigator.sendBeacon('/api/analytics/events', new Blob([body], {type:'application/json'}))) {
      writeAnalyticsQueue(queue.slice(batch.length));
    }
    return;
  }
  analyticsSending = true;
  try {
    const response = await fetch('/api/analytics/events', {
      method:'POST', body, keepalive:true,
      headers:{'Content-Type':'application/json','X-Analytics-Session':analyticsSessionId},
    });
    if (response.ok) {
      const sentIds = new Set(batch.map(event => event.event_id));
      writeAnalyticsQueue(readAnalyticsQueue().filter(item => !sentIds.has(item.event_id)));
    }
  } catch {}
  finally { analyticsSending = false; }
}

window.addEventListener('pagehide', () => {
  flushAnalytics({beacon:true});
  flushSplitterStages({beacon:true});
});
window.addEventListener('online', () => {
  flushAnalytics();
  flushSplitterStages();
});
queueSplitterStage('javascript_started');

function isIosDevice() {
  return /iphone|ipad|ipod/i.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function isInstalledApp() {
  return window.matchMedia('(display-mode: standalone)').matches
    || window.navigator.standalone === true;
}

function updateInstallMenu() {
  const button = $('#menuInstallAppButton');
  if (!button) return;
  const installed = isInstalledApp();
  button.classList.remove('hidden');
  button.disabled = installed;
  const status = $('#menuInstallAppStatus');
  if (status) {
    status.textContent = installed
      ? 'Уже установлено'
      : isIosDevice()
      ? 'Добавить на экран «Домой»'
      : 'Открывать как приложение';
  }
}

function closeInstallApp({ dismissed = false } = {}) {
  $('#installAppModal').classList.add('hidden');
  if (dismissed) {
    localStorage.setItem(INSTALL_DISMISSED_KEY, String(Date.now()));
    trackEvent('install_dismissed');
  }
}

function openInstallApp() {
  closeFunctionMenu();
  if (isInstalledApp()) return;
  const ios = isIosDevice();
  const hasNativePrompt = Boolean(deferredInstallPrompt);
  $('#iosInstallSteps').classList.toggle('hidden', !ios);
  $('#installAppConfirmButton').classList.toggle('hidden', !ios && !hasNativePrompt);
  $('#installAppConfirmButton').textContent = ios ? 'Понятно' : 'Добавить';
  $('#installAppDescription').textContent = ios
    ? 'На iPhone ярлык добавляется через меню Safari. После этого Консилиум будет открываться отдельным окном.'
    : hasNativePrompt
      ? 'Сервис будет открываться отдельным окном, почти как обычное приложение. Скачивать его из магазина не нужно.'
      : 'Откройте меню браузера и выберите «Установить приложение» или «Добавить на главный экран».';
  $('#installAppModal').classList.remove('hidden');
  trackEvent('install_offer_viewed', {install_method:ios ? 'ios_instructions' : hasNativePrompt ? 'native_prompt' : 'browser_instructions'});
}

function scheduleInstallOffer() {
  clearTimeout(installOfferTimer);
  if (
    isInstalledApp()
    || state.onboarding?.status !== 'complete'
    || !state.mainInitialized
    || (!isIosDevice() && !deferredInstallPrompt)
  ) return;
  const dismissedAt = Number(localStorage.getItem(INSTALL_DISMISSED_KEY) || 0);
  if (Date.now() - dismissedAt < INSTALL_REOFFER_AFTER_MS) return;
  installOfferTimer = setTimeout(() => {
    if (
      $('#capabilitiesModal').classList.contains('hidden')
      && $('#installAppModal').classList.contains('hidden')
    ) openInstallApp();
  }, 1800);
}

async function confirmInstallApp() {
  trackEvent('install_clicked', {install_method:isIosDevice() ? 'ios_instructions' : 'native_prompt'});
  if (isIosDevice()) {
    closeInstallApp({ dismissed: true });
    return;
  }
  if (!deferredInstallPrompt) return;
  const prompt = deferredInstallPrompt;
  deferredInstallPrompt = null;
  await prompt.prompt();
  const choice = await prompt.userChoice;
  if (choice.outcome !== 'accepted') {
    localStorage.setItem(INSTALL_DISMISSED_KEY, String(Date.now()));
  }
  closeInstallApp();
  updateInstallMenu();
}

window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  deferredInstallPrompt = event;
  updateInstallMenu();
  scheduleInstallOffer();
});

window.addEventListener('appinstalled', () => {
  trackEvent('app_installed', {install_method:'native_prompt'});
  deferredInstallPrompt = null;
  localStorage.removeItem(INSTALL_DISMISSED_KEY);
  closeInstallApp();
  updateInstallMenu();
});

if ('serviceWorker' in navigator) {
  let reloadingForServiceWorkerUpdate = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloadingForServiceWorkerUpdate) return;
    reloadingForServiceWorkerUpdate = true;
    window.location.reload();
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/service-worker.js')
      .then(registration => registration.update())
      .catch(error => {
        console.warn('Не удалось подключить режим приложения', error);
      });
  });
}

function unlockUserSound() {
  if (!userAudioContext) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return null;
    userAudioContext = new AudioContextClass();
  }
  if (userAudioContext.state === 'suspended') userAudioContext.resume().catch(() => {});
  return userAudioContext;
}

function playUserMessageSound() {
  const context = unlockUserSound();
  if (!context || context.state !== 'running') return;
  const now = context.currentTime + 0.012;
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(760, now);
  oscillator.frequency.exponentialRampToValueAtTime(940, now + 0.12);
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(0.065, now + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.2);
  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start(now);
  oscillator.stop(now + 0.22);
}

const onboardingQuestions = [
  { key:'company_inn', title:'Сообщите ИНН вашего предприятия', lead:'Если вы не владеете этой информацией, пожалуйста, уточните её у вашего работодателя.', type:'text', inputmode:'numeric', maxlength:12, placeholder:'10 или 12 цифр' },
  { key:'preferred_name', title:'Как к вам обращаться?', lead:'Имя необязательно, но с ним общение будет естественнее.', type:'text', placeholder:'Например, Алексей', optional:true },
  { key:'age', title:'Сколько вам полных лет?', lead:'Возраст помогает специалистам точнее учитывать риски и нормы.', type:'number', min:18, max:99, step:'1', placeholder:'От 18 до 99' },
  { key:'sex', title:'Укажите пол для медицинского контекста', lead:'Это важно для интерпретации части симптомов и обследований.', choices:[['female','Женский'],['male','Мужской']] },
  { key:'height_cm', title:'Какой у вас рост?', lead:'Введите значение в сантиметрах.', type:'number', min:50, max:250, step:'0.1', placeholder:'От 50 до 250' },
  { key:'weight_kg', title:'Какой у вас вес?', lead:'Введите актуальный вес в килограммах.', type:'number', min:40, max:250, step:'0.1', placeholder:'От 40 до 250' },
  { key:'smoking', title:'Вы курите?', lead:'Учитываются сигареты, электронные сигареты и другие способы употребления никотина.', choices:[['never','Не курю'],['former','Курил(а) раньше'],['current','Курю сейчас']] },
  { key:'alcohol', title:'Как часто вы употребляете алкоголь?', lead:'Выберите наиболее близкий вариант.', choices:[['never','Не употребляю'],['rarely','Редко / по праздникам'],['weekly','Примерно раз в неделю'],['often','Чаще раза в неделю']] },
  { key:'activity', title:'Какой у вас уровень активности?', lead:'Ориентируйтесь на обычный день: низкий — до 5 000 шагов в день, средний — 5–10 тысяч шагов в день, высокий — более 10 тысяч шагов в день или регулярный спорт.', choices:[['low','Низкий'],['moderate','Средний'],['high','Высокий']] },
  { key:'blood_pressure', title:'Как вы оцениваете своё давление?', lead:'Если не измеряли или не уверены, выберите «Не знаю».', choices:[['normal','Обычно в норме'],['high','Бывает повышенным'],['low','Бывает пониженным'],['unstable','Сильно меняется'],['unknown','Не знаю']] },
  { key:'dark_in_eyes', title:'Темнеет ли в глазах при резком подъёме?', lead:'Например, когда быстро встаёте с кровати или стула.', choices:[['no','Нет'],['yes','Да'],['unknown','Не уверен(а)']] },
  { key:'blood_sugar', title:'Знаете ли вы уровень сахара в крови?', lead:'Это не оценка диагноза — только уже известная вам информация.', choices:[['normal','Был в норме'],['high','Бывал повышен'],['unknown','Не измерял(а) / не знаю']] },
  { key:'driving_time', title:'Сколько в среднем времени в день вы проводите за рулём?', lead:'Выберите наиболее близкий вариант для обычного дня.', choices:[['none','Не управляю автомобилем'],['up_to_1h','До 1 часа'],['1_to_2h','От 1 до 2 часов'],['over_2h','Более 2 часов']] },
  { key:'joint_pain', title:'Бывают боли или отёчность суставов?', lead:'В том числе при нагрузке или смене погоды.', choices:[['no','Нет'],['yes','Да'],['unknown','Не уверен(а)']] },
  { key:'fatigue', title:'Беспокоит длительная усталость?', lead:'Имеется в виду усталость, которая сохраняется после обычного отдыха.', choices:[['no','Нет'],['yes','Да'],['unknown','Не уверен(а)']] },
  { key:'conditions', title:'Есть хронические заболевания?', lead:'Напишите по одному на строку. Если нет — этот шаг можно пропустить.', type:'textarea', placeholder:'Например:\nГипертония\nАстма', optional:true, list:true },
  { key:'medications', title:'Какие лекарства принимаете постоянно?', lead:'Название и дозировка, если известна. Шаг можно пропустить.', type:'textarea', placeholder:'По одному препарату на строку', optional:true, list:true },
  { key:'allergies', title:'Есть аллергии?', lead:'Укажите лекарства, продукты или другие известные аллергены. Шаг можно пропустить.', type:'textarea', placeholder:'По одному аллергену на строку', optional:true, list:true },
  { key:'notes', title:'Есть ли у вас жалобы?', lead:'Введите в одном сообщении всё, что вас тревожит: проблему, симптомы и что вы принимаете в связи с ними. Если жалоб нет, этот вопрос можно пропустить. Также можно отметить область тела и симптом на карте.', type:'textarea', maxlength:1000, placeholder:'Например: две недели болит голова по вечерам, принимаю ибупрофен', optional:true },
];

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: {
      'Content-Type': 'application/json',
      'X-Analytics-Session': analyticsSessionId,
      ...(options.headers || {}),
    },
    ...options,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    trackEvent('api_error', {status_code:response.status,error_code:`http_${response.status}`,reason:path.split('?')[0]});
    const error = new Error(data.detail || `Ошибка сервера: ${response.status}`);
    error.code = data.code || `http_${response.status}`;
    error.details = data;
    throw error;
  }
  return data;
}

let userProgressOperations = 0;
let userProgressTimer = null;

function beginUserProgress(message = 'Загружаем данные…', immediate = false) {
  userProgressOperations += 1;
  const text = $('#userTopProgressText');
  if (text) text.textContent = message;
  const progress = $('#userTopProgress');
  if (userProgressTimer) clearTimeout(userProgressTimer);
  if (immediate && progress) {
    progress.classList.remove('hidden');
    progress.setAttribute('aria-busy', 'true');
    return;
  }
  userProgressTimer = setTimeout(() => {
    if (progress && userProgressOperations > 0) {
      progress.classList.remove('hidden');
      progress.setAttribute('aria-busy', 'true');
    }
  }, 450);
}

function updateUserProgress(value, message = '') {
  const progress = $('#userTopProgress');
  if (!progress) return;
  const bar = progress.querySelector('.user-top-progress-track i');
  const hasValue = value !== null && value !== undefined && Number.isFinite(Number(value));
  const numeric = hasValue ? Number(value) : 0;
  progress.classList.toggle('determinate', hasValue);
  if (bar && hasValue) {
    bar.style.width = `${Math.max(0, Math.min(100, numeric))}%`;
  }
  if (message) $('#userTopProgressText').textContent = message;
}

function endUserProgress() {
  userProgressOperations = Math.max(0, userProgressOperations - 1);
  if (userProgressOperations) return;
  if (userProgressTimer) clearTimeout(userProgressTimer);
  userProgressTimer = null;
  const progress = $('#userTopProgress');
  if (progress) {
    progress.classList.add('hidden');
    progress.classList.remove('determinate');
    progress.setAttribute('aria-busy', 'false');
    const bar = progress.querySelector('.user-top-progress-track i');
    if (bar) bar.style.removeProperty('width');
  }
}

function setAuthStatus(message = '', error = false) {
  const status = $('#authStatus');
  status.textContent = message;
  status.classList.toggle('hidden', !message);
  status.classList.toggle('error', Boolean(error));
}

function hideEntryScreens() {
  placeEntryDirectionReturn('default');
  $('#welcomeScreen').classList.add('hidden');
  $('#entryDirectionScreen').classList.add('hidden');
  $('#psychologyEntryScreen').classList.add('hidden');
  $('#authGate').classList.add('hidden');
  $('#onboarding').classList.add('hidden');
  $('#appShell').classList.add('hidden');
}

function placeEntryDirectionReturn(context = 'default') {
  const button = $('#entryDirectionReturn');
  if (!button) return;
  button.classList.toggle('inline-return', context !== 'default');
  const targets = {
    welcome:$('#welcomeNextButton'),
    psychology:$('#psychologyEntrySubmit'),
    auth:$('#authGate .auth-options'),
    onboarding:$('#onboardingContent'),
  };
  const target = targets[context === 'result' ? 'onboarding' : context];
  if (target) {
    if (button.previousElementSibling !== target) target.after(button);
    return;
  }
  if (button.parentElement !== document.body) {
    const welcome = $('#welcomeScreen');
    document.body.insertBefore(button, welcome);
  }
}

function setEntryDirectionReturn(enabled) {
  state.entryDirectionReturnEnabled = Boolean(enabled);
  $('#entryDirectionReturn').classList.toggle('hidden', !state.entryDirectionReturnEnabled);
  if (state.entryDirectionReturnEnabled) sessionStorage.setItem(ENTRY_DIRECTION_RETURN_KEY, '1');
}

function clickCurrentScreenBackAction() {
  const actions = [
    'back', 'question-back', 'not-medical-exam-back',
    'close-exam-catalog-info', 'close-results-preview', 'marketer-result-back',
    'exam-offer', 'back-to-exams', 'back-to-payment',
    'back-to-consultation-payment', 'back-to-psychology-session-payment',
    'leave-payment-result', 'close-current-exams',
  ];
  for (const action of actions) {
    const button = document.querySelector(
      `#onboarding:not(.hidden) [data-onboarding-action="${action}"]`,
    );
    if (button && !button.disabled) {
      button.click();
      return true;
    }
  }
  return false;
}

function returnFromResultScreen() {
  const stage = readResultFlow()?.stage || '';
  if (stage === 'welcome') return false;
  if (stage === 'messenger') {
    renderResultWelcome();
    return true;
  }
  if (stage === 'tube') {
    const identified = Boolean(
      state.identity?.authenticated || linkedMessengerProviders().size,
    );
    if (identified) renderResultWelcome();
    else renderResultMessenger();
    return true;
  }
  if (stage === 'notification') {
    renderResultNotFound();
    return true;
  }
  if (['search', 'found', 'not_found'].includes(stage)) {
    renderResultTube();
    return true;
  }
  return false;
}

function returnToPreviousEntryScreen() {
  document.querySelectorAll('[role="dialog"]').forEach(item => item.classList.add('hidden'));
  document.body.classList.remove('show-team');

  if (!$('#psychologyEntryScreen').classList.contains('hidden')) {
    showEntryDirection();
    return;
  }
  if (!$('#authGate').classList.contains('hidden')) {
    showWelcome(welcomeNextAction || (() => showAuthGate()));
    return;
  }
  if (!$('#welcomeScreen').classList.contains('hidden')) {
    showEntryDirection();
    return;
  }
  if (!$('#onboarding').classList.contains('hidden')) {
    if (state.resultFlowActive && returnFromResultScreen()) return;
    if (clickCurrentScreenBackAction()) return;
    if (currentOnboardingAnalyticsScreen.startsWith('question_')) {
      if (state.onboardingStep > 0) state.onboardingStep -= 1;
      else return renderAppearance();
      renderQuestion();
      return;
    }
    if (currentOnboardingAnalyticsScreen === 'appearance') {
      showWelcome(startApplication);
      return;
    }
    if (currentOnboardingAnalyticsScreen === 'questionnaire_results') {
      state.onboardingStep = Math.max(0, activeOnboardingQuestions().length - 1);
      renderQuestion();
      return;
    }
    if (currentOnboardingAnalyticsScreen === 'exam_objection') {
      renderExamSelection();
      return;
    }
    if (currentOnboardingAnalyticsScreen === 'completion') {
      renderPayment();
      return;
    }
    if (currentOnboardingAnalyticsScreen === 'completion_skipped') {
      renderExamSkipConfirmation();
      return;
    }
  }

  clearResultFlow();
  history.replaceState({}, '', '/');
  showEntryDirection();
}

function showEntryDirection() {
  hideEntryScreens();
  setEntryDirectionReturn(false);
  document.querySelectorAll('[data-entry-route]').forEach(item => { item.disabled = false; });
  $('#entryDirectionError').classList.add('hidden');
  $('#entryDirectionError').textContent = '';
  $('#entryDirectionScreen').classList.remove('hidden');
  $('#entryDirectionScreen').scrollTop = 0;
  trackEvent('entry_route_viewed', {screen:'entry_route'});
}

async function selectEntryDirection(route, button) {
  const buttons = document.querySelectorAll('[data-entry-route]');
  buttons.forEach(item => { item.disabled = true; });
  $('#entryDirectionError').classList.add('hidden');
  try {
    const result = await api('/api/entry-route', {
      method:'POST', body:JSON.stringify({route}),
    });
    state.identity.entry_route = result.route;
    state.identity.entry_route_choice_required = false;
    setEntryDirectionReturn(true);
    trackEvent('entry_route_selected', {screen:'entry_route',route});
    // The chooser is a full-screen layer.  Leaving it visible here keeps the
    // next screen underneath an opaque page with all route buttons disabled,
    // which looks like the application has frozen.
    $('#entryDirectionScreen').classList.add('hidden');
    if (route === 'masterclass') {
      history.replaceState({}, '', result.route_path || '/');
      state.masterclassEntry = result.masterclass_entry || null;
      // A choice made on the direction screen always starts with the branch
      // landing.  Do not let a continuation flag left by another user of the
      // same browser skip this screen.
      renderMasterclassLanding(state.masterclassEntry);
      return;
    }
    if (route === 'medical_exam') {
      const canStartImmediately = Boolean(
        state.identity?.authenticated
        || localStorage.getItem(ANONYMOUS_ACCESS_KEY) === state.identity?.chel_id
      );
      showWelcome(canStartImmediately ? startApplication : () => showAuthGate());
      return;
    }
    if (route === 'results') {
      history.replaceState({}, '', '/result');
      await enterResultFlow({explicit:true});
      return;
    }
    if (route === 'psychology') {
      localStorage.setItem(
        ANONYMOUS_ACCESS_KEY, result.chel_id || state.identity?.chel_id || '',
      );
      state.profile = await api('/api/profile');
      showPsychologyEntry();
      return;
    }
    localStorage.setItem(
      ANONYMOUS_ACCESS_KEY, result.chel_id || state.identity?.chel_id || '',
    );
    state.onboarding = await api('/api/onboarding');
    state.profile = state.onboarding.profile;
    await openMainApp({skipIntro:true, allowIncompleteOnboarding:true});
    newConversation();
  } catch (error) {
    showEntryDirection();
    $('#entryDirectionError').textContent = error.message;
    $('#entryDirectionError').classList.remove('hidden');
    buttons.forEach(item => { item.disabled = false; });
    button?.focus();
  }
}

function showPsychologyEntry() {
  hideEntryScreens();
  placeEntryDirectionReturn('psychology');
  const profile = state.profile || {};
  $('#psychologyEntryName').value = profile.preferred_name || '';
  $('#psychologyEntrySex').value = ['female','male'].includes(profile.sex) ? profile.sex : '';
  $('#psychologyEntryAge').value = profile.age || '';
  $('#psychologyEntryProblem').value = '';
  $('#psychologyEntryError').textContent = '';
  $('#psychologyEntryError').classList.add('hidden');
  $('#psychologyEntrySubmit').disabled = false;
  $('#psychologyEntryScreen').classList.remove('hidden');
  $('#psychologyEntryScreen').scrollTop = 0;
  $('#psychologyEntryName').focus({preventScroll:true});
  trackEvent('psychology_entry_questionnaire_viewed', {screen:'psychology_entry'});
}

async function submitPsychologyEntry(event) {
  event.preventDefault();
  if (state.processing) return;
  const button = $('#psychologyEntrySubmit');
  const error = $('#psychologyEntryError');
  const payload = {
    preferred_name: $('#psychologyEntryName').value.trim(),
    sex: $('#psychologyEntrySex').value,
    age: $('#psychologyEntryAge').value,
    problem: $('#psychologyEntryProblem').value.trim(),
  };
  state.processing = true;
  button.disabled = true;
  error.classList.add('hidden');
  beginUserProgress('Открываем чат с Витой…');
  try {
    const result = await api('/api/psychology-entry', {
      method:'POST', body:JSON.stringify(payload),
    });
    state.profile = result.profile;
    state.onboarding = await api('/api/onboarding');
    const conversationId = result.conversation.id;
    const mainWasInitialized = state.mainInitialized;
    state.conversationId = conversationId;
    state.conversationType = result.conversation.dialog_type || 'masterclass_psychology';
    localStorage.setItem('consilium_conversation_id', conversationId);
    // openConversation intentionally ignores navigation while another action is
    // processing.  The questionnaire action is complete at this point, so
    // release that guard before entering Vita's chat.
    state.processing = false;
    trackEvent('psychology_entry_questionnaire_completed', {screen:'psychology_entry'});
    await openMainApp({skipIntro:true, allowIncompleteOnboarding:true});
    if (mainWasInitialized) await openConversation(conversationId);
    document.body.classList.remove('show-team');
  } catch (requestError) {
    error.textContent = requestError.message;
    error.classList.remove('hidden');
    button.disabled = false;
  } finally {
    state.processing = false;
    endUserProgress();
  }
}

$('#entryDirectionScreen').addEventListener('click', event => {
  const button = event.target.closest('[data-entry-route]');
  if (button) selectEntryDirection(button.dataset.entryRoute, button);
});
$('#entryDirectionReturn').addEventListener('click', returnToPreviousEntryScreen);
$('#psychologyEntryForm').addEventListener('submit', submitPsychologyEntry);

function showWelcome(nextAction) {
  welcomeNextAction = nextAction;
  hideEntryScreens();
  placeEntryDirectionReturn('welcome');
  $('#welcomeScreen').classList.remove('hidden');
  $('#welcomeScreen').scrollTop = 0;
  requestAnimationFrame(() => queueSplitterStage('welcome_shown'));
  trackEvent('welcome_viewed', {screen:'welcome'});
  trackOnboardingScreen('welcome');
}

async function continueFromWelcome() {
  const button = $('#welcomeNextButton');
  const nextAction = welcomeNextAction;
  button.disabled = true;
  localStorage.setItem(WELCOME_SEEN_KEY, '1');
  trackEvent('welcome_continued', {screen:'welcome'});
  trackOnboardingAction('continue', 'welcome');
  $('#welcomeScreen').classList.add('hidden');
  try {
    if (nextAction) await nextAction();
  } catch (error) {
    showAuthGate();
    setAuthStatus(`Не удалось продолжить: ${error.message}`, true);
  } finally {
    welcomeNextAction = null;
    button.disabled = false;
  }
}

function isResultEntryUrl() {
  const path = window.location.pathname.replace(/\/+$/, '') || '/';
  const params = new URLSearchParams(window.location.search);
  return path === '/result'
    || params.has('result')
    || params.get('flow') === 'result'
    || params.get('source') === 'result';
}

function isMasterclassEntryUrl() {
  return window.location.pathname.replace(/\/+$/, '').startsWith('/masterclass/');
}

function isIkpEntryUrl() {
  return window.location.pathname.replace(/\/+$/, '').startsWith('/ikp/');
}

function masterclassContinuationKey() {
  const token = window.location.pathname.replace(/\/+$/, '').split('/').pop() || '';
  const user = String(state.identity?.chel_id || 'anonymous').slice(0,80);
  return `consilium_masterclass_continued_${token.slice(0,80)}_${user}`;
}

function trackMasterclassScreen(screen = 'masterclass_landing') {
  const previousScreen = currentOnboardingAnalyticsScreen;
  currentOnboardingAnalyticsScreen = screen;
  trackEvent('onboarding_screen_viewed', {
    screen, previous_screen:previousScreen, context:'masterclass',
  });
}

function trackMasterclassAction(action, screen = currentOnboardingAnalyticsScreen || 'masterclass_landing') {
  trackEvent('onboarding_screen_action', {
    screen, action, context:'masterclass',
  });
}

function renderMasterclassLanding(entry) {
  state.masterclassEntry = entry;
  hideEntryScreens();
  $('#onboarding').classList.remove('hidden');
  setOnboardingMeta('Мастер-класс ·\nПсихология', 20);
  const knownUser = Boolean(
    state.identity?.authenticated
    || localStorage.getItem(ANONYMOUS_ACCESS_KEY) === state.identity?.chel_id
  );
  $('#onboardingContent').innerHTML = `<div class="masterclass-landing">
    <div class="masterclass-landing-orbit" aria-hidden="true"><i></i><i></i><i></i></div>
    <span class="onboarding-kicker">${escapeHtml(entry.masterclass_name || 'Мастер-класс')} · Психология</span>
    <h1>Это ещё стресс<br>или уже выгорание?</h1>
    <p class="masterclass-company">${escapeHtml(entry.company || `Предприятие · ИНН ${entry.inn || ''}`)}</p>
    <p class="onboarding-lead">Короткая персональная анкета, тест на выгорание и практики, которые помогают вернуть силы и ясность.</p>
    <div class="masterclass-topics">
      <article><i>01</i><strong>Понять состояние</strong><span>10 вопросов о последних двух неделях</span></article>
      <article><i>02</i><strong>Помочь себе</strong><span>Пять простых практик без сложных терминов</span></article>
      <article><i>03</i><strong>Обсудить</strong><span>Отдельный чат психологической поддержки</span></article>
    </div>
    <div class="masterclass-invitation"><b>Сохраните доступ</b><span>Войдите через мессенджер, чтобы продолжить на любом устройстве, или откройте материал анонимно.</span></div>
    ${knownUser ? `<div class="onboarding-actions"><button type="button" class="onboarding-next" data-masterclass-action="continue-account">Продолжить с текущим профилем →</button></div>` : `<div class="masterclass-auth-options">
      <button type="button" class="messenger-auth telegram" data-masterclass-action="telegram"><span aria-hidden="true">➤</span><div><strong>Войти через Telegram</strong><small>Сохранить доступ на других устройствах</small></div></button>
      <button type="button" class="messenger-auth max" data-masterclass-action="max"><span aria-hidden="true">М</span><div><strong>Войти через MAX</strong><small>Сохранить доступ на других устройствах</small></div></button>
      <button type="button" class="anonymous-auth" data-masterclass-action="anonymous">Войти анонимно</button>
    </div>`}
  </div>`;
  $('#onboarding').scrollTop = 0;
  trackMasterclassScreen();
}

async function continueMasterclassEntry(action = 'continue-account') {
  const button = $(`#onboardingContent [data-masterclass-action="${action}"]`);
  if (button) button.disabled = true;
  try {
    await api('/api/masterclass-entry/start', {method:'POST', body:'{}'});
    localStorage.setItem(masterclassContinuationKey(), '1');
    trackMasterclassAction(action);
    if (action === 'telegram' || action === 'max') {
      await startMessengerAuth(action, {source:'masterclass'});
      return;
    }
    await enterMasterclassFlow();
  } catch (error) {
    showOnboardingError(error.message);
    if (button) button.disabled = false;
  }
}

function masterclassAccessReady() {
  return Boolean(
    state.identity?.authenticated
    || localStorage.getItem(ANONYMOUS_ACCESS_KEY) === state.identity?.chel_id
  );
}

function masterclassDropdown(name, placeholder, options, selected = '') {
  const current = options.find(item => item.value === selected);
  return `<div class="masterclass-custom-select ${current ? 'has-value' : ''}" data-masterclass-select>
    <input type="hidden" name="${name}" value="${escapeAttr(current?.value || '')}">
    <button type="button" class="masterclass-select-trigger" aria-haspopup="listbox" aria-expanded="false">
      <span>${escapeHtml(current?.label || placeholder)}</span><i aria-hidden="true"></i>
    </button>
    <div class="masterclass-select-options hidden" role="listbox" aria-label="${escapeAttr(placeholder)}">
      ${options.map(item => `<button type="button" role="option" aria-selected="${String(item.value === current?.value)}" data-masterclass-select-value="${escapeAttr(item.value)}"><i aria-hidden="true">✓</i><span>${escapeHtml(item.label)}</span></button>`).join('')}
    </div>
  </div>`;
}

function closeMasterclassDropdowns(except = null) {
  document.querySelectorAll('.masterclass-custom-select.open').forEach(select => {
    if (select === except) return;
    select.classList.remove('open');
    select.querySelector('.masterclass-select-trigger')?.setAttribute('aria-expanded', 'false');
    select.querySelector('.masterclass-select-options')?.classList.add('hidden');
  });
}

function toggleMasterclassDropdown(select) {
  const opening = !select.classList.contains('open');
  closeMasterclassDropdowns(select);
  select.classList.toggle('open', opening);
  select.querySelector('.masterclass-select-trigger')?.setAttribute('aria-expanded', String(opening));
  select.querySelector('.masterclass-select-options')?.classList.toggle('hidden', !opening);
  select.classList.remove('open-up');
  if (opening) {
    const trigger = select.querySelector('.masterclass-select-trigger');
    const availableBelow = window.innerHeight - (trigger?.getBoundingClientRect().bottom || 0);
    const desktop = window.matchMedia('(min-width: 721px)').matches;
    select.classList.toggle('open-up', desktop && availableBelow < 230);
    requestAnimationFrame(() => trigger?.scrollIntoView({block:'nearest', behavior:'smooth'}));
  }
}

async function renderMasterclassQuestionnaire(entry) {
  state.masterclassEntry = entry;
  const profile = await api('/api/profile');
  state.profile = profile;
  hideEntryScreens();
  $('#onboarding').classList.remove('hidden');
  setOnboardingMeta('Мини-анкета', 48);
  $('#onboardingContent').innerHTML = `<div class="masterclass-questionnaire">
    <span class="onboarding-kicker">Перед материалом · 7 коротких пунктов</span>
    <h1>Расскажите немного о себе</h1>
    <p class="onboarding-lead">Ответы сохранятся в вашем профиле и помогут учитывать ваш контекст в психологическом чате.</p>
    <form id="masterclassProfileForm" class="masterclass-profile-form">
      <label><b><i>1</i>Как к вам обращаться?</b><input name="preferred_name" maxlength="100" autocomplete="name" required value="${escapeAttr(profile.preferred_name || '')}" placeholder="Например, Алексей"></label>
      <label><b><i>2</i>Пол</b>${masterclassDropdown('sex','Выберите пол',[{value:'female',label:'Женский'},{value:'male',label:'Мужской'}],profile.sex)}</label>
      <label><b><i>3</i>Возраст</b><input name="age" type="number" min="18" max="99" step="1" inputmode="numeric" required value="${escapeAttr(profile.age ?? '')}" placeholder="Полных лет"></label>
      <div class="masterclass-profile-pair"><label><b><i>4</i>Рост, см</b><input name="height_cm" type="number" min="50" max="250" step="0.1" inputmode="decimal" required value="${escapeAttr(profile.height_cm ?? '')}" placeholder="Например, 175"></label><label><b><i>5</i>Вес, кг</b><input name="weight_kg" type="number" min="40" max="250" step="0.1" inputmode="decimal" required value="${escapeAttr(profile.weight_kg ?? '')}" placeholder="Например, 72"></label></div>
      <div class="masterclass-profile-pair"><label><b><i>6</i>Курение</b>${masterclassDropdown('smoking','Выберите вариант',[{value:'never',label:'Не курю'},{value:'former',label:'Курил(а) раньше'},{value:'current',label:'Курю сейчас'}],profile.smoking)}</label><label><b><i>7</i>Алкоголь</b>${masterclassDropdown('alcohol','Выберите вариант',[{value:'never',label:'Не употребляю'},{value:'rarely',label:'Редко / по праздникам'},{value:'weekly',label:'Примерно раз в неделю'},{value:'often',label:'Чаще раза в неделю'}],profile.alcohol)}</label></div>
      <p class="reminder-error hidden" id="masterclassProfileError" role="alert"></p>
      <button type="submit" class="onboarding-next">Перейти к материалу →</button>
    </form>
  </div>`;
  $('#onboarding').scrollTop = 0;
  trackMasterclassScreen('masterclass_questionnaire');
}

function masterclassChatButton(label = 'Написать в чат') {
  return `<button type="button" class="masterclass-chat-button" data-masterclass-action="open-psychology-chat">${label}</button>`;
}

function renderMasterclassBurnout(entry) {
  state.masterclassEntry = entry;
  hideEntryScreens();
  $('#onboarding').classList.remove('hidden');
  setOnboardingMeta('Материал мастер-класса', 100);
  $('#onboardingContent').innerHTML = `<article class="masterclass-burnout">
    <header class="masterclass-burnout-cover"><span>ГК «Человек» · Экосистема здоровья</span><h1>Это ещё стресс<br>или уже выгорание?</h1><p>Небольшой тест и 5 практик, которые помогают вернуть силы и ясность.</p><small>Материал для сотрудников ${escapeHtml(entry.company || 'вашей компании')}</small></header>
    <section><p><strong>Здравствуйте.</strong></p><p>Стресс — это нормально. Ненормально, когда он не проходит месяцами. Этот материал поможет честно посмотреть на своё состояние и понять следующий шаг.</p><div class="masterclass-alert"><strong>Если вам плохо прямо сейчас</strong><span>Опишите своё состояние в <button type="button" class="masterclass-inline-chat" data-masterclass-action="open-psychology-chat">чате</button>, и мы вам поможем. При непосредственной угрозе жизни или безопасности звоните 112.</span></div></section>
    <section><h2>Часть 1. Самоанализ: где вы сейчас?</h2><p>Вспомните последние две недели и ответьте «Да» или «Нет» на каждый вопрос.</p><form id="masterclassBurnoutQuiz" class="masterclass-burnout-quiz">
      ${[
        'Утром вы просыпаетесь с мыслью «скорее бы этот день закончился»?',
        'Вас раздражают вещи, которые раньше не задевали?',
        'Вы проверяете рабочие чаты и почту в выходные и поздно вечером?',
        'Вам стало сложно концентрироваться на одной задаче дольше 15 минут?',
        'Вы стали хуже засыпать или часто просыпаетесь ночью?',
        'Вы заедаете стресс или, наоборот, забываете поесть?',
        'Вы чувствуете усталость, даже если спали 8 часов?',
        'Вам стало всё равно на работу, хобби или общение?',
        'Вы часто думаете: «я ничего не успеваю, я не справляюсь»?',
        'Вы не помните, когда последний раз искренне радовались?',
      ].map((question,index) => `<fieldset><legend><i>${index + 1}</i>${question}</legend><label><input type="radio" name="burnout_q${index + 1}" value="yes"><span>Да</span></label><label><input type="radio" name="burnout_q${index + 1}" value="no"><span>Нет</span></label></fieldset>`).join('')}
    </form><div class="masterclass-burnout-result" id="masterclassBurnoutResult"><b>Результат появится здесь</b><span>Ответьте на все 10 вопросов.</span></div></section>
    <section><h2>Как читать результат</h2><div class="masterclass-result-grid">
      <article data-burnout-level="0"><b>0 «Да»: стресса нет</b><p>Вы в ресурсе. Продолжайте поддерживать сон, отдых и движение.</p></article>
      <article data-burnout-level="1"><b>1–2 «Да»: небольшое напряжение</b><p>Вы справляетесь, но организму полезны регулярные паузы и восстановление.</p></article>
      <article data-burnout-level="2"><b>3–5 «Да»: усталость накопилась</b><p>Напряжение уже влияет на силы и настроение. Сейчас хороший момент что-то изменить.</p></article>
      <article data-burnout-level="3"><b>6–8 «Да»: вы на пределе</b><p>Многое держится на силе воли. Снижайте нагрузку там, где это возможно, и не оставайтесь без поддержки.</p></article>
      <article data-burnout-level="4"><b>9–10 «Да»: истощение</b><p>Вы не ленивый и не слабый — ресурс закончился. Стоит обсудить состояние со специалистом.</p></article>
    </div></section>
    <section><h2>Часть 2. Что происходит с вами</h2><div class="masterclass-stages" id="masterclassBurnoutStages"><p class="masterclass-stages-placeholder">Ответьте на все вопросы — здесь появятся три пояснения именно к вашему результату.</p></div></section>
    <section class="masterclass-next-step"><h2>Часть 3. Что дальше?</h2><p class="masterclass-next-step-sub">Выберите, что вам сейчас важнее</p>
      <div class="masterclass-next-step-buttons">
        <button type="button" data-masterclass-panel="practices"><i>✓</i><b>Узнать, что поможет</b><span>5 практик, которые можно применить уже сегодня</span></button>
        <button type="button" data-masterclass-panel="chat"><i>✉</i><b>Получить ответ специалиста</b><span>Специалист ГК «Человек» ответит бесплатно</span></button>
      </div>
      <div class="masterclass-next-panel" data-masterclass-panel-content="practices" hidden>
        <h3>5 практик, которые помогают вернуть силы</h3><p>Это не позитивное мышление. Это конкретные инструменты, которые психологи дают клиентам на первых сессиях.</p>
        <div class="masterclass-practices">
          <article><header><i>1</i><span><b>Стоп-кран</b><small>Для момента, когда накрывает</small></span></header><ul><li>Встаньте и выйдите из комнаты</li><li>Умойтесь прохладной водой</li><li>Сделайте 10 медленных приседаний или пройдитесь по лестнице</li><li>Вернитесь и скажите то, что чувствуете, без обвинений</li></ul><p><b>Почему работает:</b> переключает тело, чтобы мозг вышел из режима «бей или беги». Это не слабость, это управление.</p></article>
          <article><header><i>2</i><span><b>Дыхание 4–7–8</b><small>Для тревоги и бессонницы</small></span></header><ul><li>Вдохните носом на 4 счёта</li><li>Задержите дыхание на 7 счётов</li><li>Выдохните ртом на 8 счётов</li><li>Повторите 4 раза</li></ul><p><b>Почему работает:</b> длинный выдох включает в теле режим покоя. Если закружится голова, вернитесь к обычному дыханию.</p></article>
          <article><header><i>3</i><span><b>Заземление 5–4–3–2–1</b><small>При панике и тревоге</small></span></header><ul><li>Назовите 5 предметов, которые видите вокруг</li><li>Прислушайтесь и назовите 4 звука</li><li>Почувствуйте 3 прикосновения к телу: одежда, стул, пол</li><li>Вдохните и почувствуйте 2 запаха</li><li>Почувствуйте 1 вкус: глоток воды или чай</li></ul><p><b>Почему работает:</b> вы возвращаетесь из головы в тело и в «здесь и сейчас».</p></article>
          <article><header><i>4</i><span><b>Дневник «выжало / дало»</b><small>Чтобы понять, откуда уходит энергия</small></span></header><ul><li>Каждый вечер выделите 5 минут</li><li>Запишите, что за день вымотало вас больше всего</li><li>Что, наоборот, придало сил и порадовало</li><li>Что вы могли бы сделать по-другому завтра</li></ul><p><b>Почему работает:</b> записи показывают конкретные источники усталости и восстановления, а не оставляют ощущение сплошного тяжёлого дня.</p></article>
          <article><header><i>5</i><span><b>Одно дело</b><small>Для тех, кто всё время в делах</small></span></header><ul><li>Утром выберите одно дело, которое важнее всего</li><li>Не список из 20 дел — одно</li><li>Сделайте его первым, остальное потом</li><li>Вечером отметьте, что получилось</li></ul><p><b>Почему работает:</b> снижает тревогу «я ничего не успеваю» до конкретного «я сделал главное».</p></article>
        </div>
        <div class="masterclass-practices-save"><b>Сохранить эти практики</b><span>Готовый PDF сохранится на телефон или компьютер.</span><button type="button" data-masterclass-action="download-practices">Скачать 5 практик (PDF)</button></div>
      </div>
      <div class="masterclass-next-panel masterclass-specialist-panel" data-masterclass-panel-content="chat" hidden>
        <div class="masterclass-specialist-head"><i>В</i><span><b>Поможем разобраться, что с вами происходит</b><small>Задайте вопрос о стрессе, выгорании или самочувствии</small></span></div>
        <p>Мы поможем понять, что с вами происходит и какой следующий шаг будет полезен.</p>
        <ul><li>«Как понять, что у меня выгорание, а не просто усталость?»</li><li>«Стоит ли идти к психологу или можно справиться самому?»</li><li>«Почему я постоянно чувствую усталость и раздражение?»</li></ul>
        <p><small>Ответ бесплатно, без записи и обязательств. Просто напишите свой вопрос.</small></p>${masterclassChatButton()}
      </div>
    </section>
    <section><h2>Часть 4. Что рекомендуют психологи</h2><div class="masterclass-do-dont"><article><b>✓ Помогает</b><ul><li>Стабильный сон и час без телефона перед ним</li><li>Посильное движение каждый день</li><li>Честный разговор с человеком, которому доверяете</li><li>Ограничение новостей и соцсетей</li><li>Обращение за помощью, если легче не становится</li></ul></article><article><b>Не помогает</b><ul><li>Требовать от себя «просто собраться»</li><li>Использовать алкоголь для расслабления</li><li>Игнорировать постоянные телесные симптомы</li><li>Сравнивать себя с другими</li><li>Обесценивать собственную усталость</li></ul></article></div></section>
    <section><h2>Когда пора обратиться к специалисту</h2><ul class="masterclass-check-list"><li>Больше двух недель не становится легче</li><li>Нарушился сон</li><li>Появляются панические атаки</li><li>Пропадает интерес к привычным делам и людям</li><li>Состояние мешает работе, отношениям или повседневным делам</li></ul><p>Это забота о себе, а не слабость.</p></section>
    <section class="masterclass-emergency"><h2>Если вам плохо прямо сейчас</h2><p>Не оставайтесь с этим один на один. Опишите, что чувствуете, своими словами. Мы поможем понять, что делать дальше.</p>${masterclassChatButton('Перейти в чат')}<em>Мы поможем. Просто напишите нам.</em></section>
    <section class="masterclass-next-meeting"><i>▣</i><span><b>Следующая встреча</b><small>Дату и время уточняйте у вашего руководства.</small></span></section>
    <footer><b>ГК «Человек» · Экосистема здоровья</b><span>13 лет заботимся о здоровье ваших сотрудников</span><span>Гайд подготовлен для сотрудников <strong>«${escapeHtml(entry.company || 'вашей компании')}»</strong></span></footer>
  </article>`;
  $('#onboarding').scrollTop = 0;
  trackMasterclassScreen('masterclass_burnout');
  trackMasterclassAction('material_tracking_ready', 'masterclass_burnout');
}

const MASTERCLASS_BURNOUT_DETAILS = [
  [
    ['Сохранение ресурса','Вы находитесь в стабильном состоянии, ваша нервная система не перегружена.'],
    ['Качественное восстановление','Сон и отдых полностью возвращают вам силы.'],
    ['Поддержание тонуса','Движение помогает сохранять ясность мыслей и хорошее настроение.'],
  ],
  [
    ['Успешное совладание','Вы продолжаете справляться с задачами, контроль пока сохранен.'],
    ['Накопление легкой усталости','Появляется фоновое напряжение, которое требует разрядки.'],
    ['Потребность в паузах','Организму становятся необходимы регулярные перерывы и восстановление.'],
  ],
  [
    ['Снижение энергетического запаса','Напряжение начинает напрямую отнимать у вас физические силы.'],
    ['Колебания настроения','Эмоциональный фон становится нестабильным из-за накопленной усталости.'],
    ['Готовность к изменениям','Пришло время пересмотреть режим и найти способы снять напряжение.'],
  ],
  [
    ['Работа на силе воли','Внутренние ресурсы иссякли, и вы продолжаете действовать только за счет волевого усилия.'],
    ['Критическая перегрузка','Вы находитесь на грани своих возможностей, что требует немедленного снижения нагрузки.'],
    ['Потребность в поддержке','Оставаться один на один с задачами становится опасно, важно получить помощь и не изолироваться.'],
  ],
  [
    ['Полное истощение','Ресурс закончился, это не лень и не слабость, а объективное состояние организма.'],
    ['Утрата сил и мотивации','Дальнейшая деятельность требует внешнего вмешательства и восстановления.'],
    ['Потребность в специалисте','Необходимо обсудить свое состояние с врачом или психологом для восстановления.'],
  ],
];

function updateMasterclassBurnoutResult() {
  const form = $('#masterclassBurnoutQuiz');
  const result = $('#masterclassBurnoutResult');
  if (!form || !result) return;
  const answers = [...form.querySelectorAll('input:checked')];
  const yes = answers.filter(input => input.value === 'yes').length;
  if (answers.length > 0 && form.dataset.analyticsStarted !== '1') {
    form.dataset.analyticsStarted = '1';
    trackMasterclassAction('self_check_started', 'masterclass_burnout');
  }
  if (answers.length < 10) {
    result.innerHTML = `<b>Отвечено ${answers.length} из 10</b><span>Продолжайте — результат появится после последнего ответа.</span>`;
    return;
  }
  const level = yes === 0 ? 0 : yes <= 2 ? 1 : yes <= 5 ? 2 : yes <= 8 ? 3 : 4;
  const labels = ['Стресса нет — вы в ресурсе','Небольшое напряжение','Усталость накопилась','Вы на пределе','Признаки истощения'];
  result.innerHTML = `<b>${yes} ответов «Да» · ${labels[level]}</b><span>Ниже подсвечена подходящая рекомендация. Это самопроверка, а не диагноз.</span>`;
  document.querySelectorAll('[data-burnout-level]').forEach(card => card.classList.toggle('active', Number(card.dataset.burnoutLevel) === level));
  const stages = $('#masterclassBurnoutStages');
  if (stages) {
    stages.innerHTML = MASTERCLASS_BURNOUT_DETAILS[level].map((item, index) => `
      <article><i>${index + 1}</i><b>${escapeHtml(item[0])}</b><p>${escapeHtml(item[1])}</p></article>
    `).join('');
  }
  if (form.dataset.analyticsCompleted !== '1') {
    form.dataset.analyticsCompleted = '1';
    trackMasterclassAction('self_check_completed', 'masterclass_burnout');
  }
  trackEvent('masterclass_burnout_test_completed', {screen:'masterclass_burnout', context:'masterclass', yes_count:yes, level});
}

function toggleMasterclassBurnoutPanel(panelName) {
  const section = document.querySelector('.masterclass-next-step');
  if (!section) return;
  const selected = section.querySelector(`[data-masterclass-panel-content="${panelName}"]`);
  const willOpen = Boolean(selected?.hidden);
  section.querySelectorAll('[data-masterclass-panel-content]').forEach(panel => { panel.hidden = true; });
  section.querySelectorAll('[data-masterclass-panel]').forEach(button => {
    button.classList.toggle('active', willOpen && button.dataset.masterclassPanel === panelName);
    button.setAttribute('aria-expanded', String(willOpen && button.dataset.masterclassPanel === panelName));
  });
  if (selected && willOpen) {
    selected.hidden = false;
    selected.scrollIntoView({behavior:'smooth', block:'nearest'});
  }
  trackEvent('masterclass_burnout_next_step_selected', {
    screen:'masterclass_burnout', context:'masterclass', choice:panelName,
  });
}

function downloadMasterclassPractices() {
  trackMasterclassAction('download_guide', 'masterclass_burnout');
  trackEvent('masterclass_burnout_practices_downloaded', {screen:'masterclass_burnout', context:'masterclass'});
  const link = document.createElement('a');
  link.href = '/api/masterclass-practices/pdf';
  link.download = '5-практик-для-восстановления.pdf';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

async function saveMasterclassProfile(form) {
  if (!form.reportValidity()) return;
  const button = form.querySelector('button[type="submit"]');
  const error = $('#masterclassProfileError');
  const missingSelect = [...form.querySelectorAll('.masterclass-custom-select')]
    .find(select => !select.querySelector('input[type="hidden"]')?.value);
  form.querySelectorAll('.masterclass-custom-select.invalid').forEach(select => select.classList.remove('invalid'));
  if (missingSelect) {
    missingSelect.classList.add('invalid');
    error.textContent = 'Выберите вариант во всех выпадающих полях';
    error.classList.remove('hidden');
    missingSelect.querySelector('.masterclass-select-trigger')?.focus();
    return;
  }
  button.disabled = true;
  error.classList.add('hidden');
  try {
    const values = Object.fromEntries(new FormData(form));
    const result = await api('/api/masterclass-entry/profile', {method:'POST', body:JSON.stringify(values)});
    state.profile = result.profile;
    state.masterclassEntry = result.entry;
    trackMasterclassAction('complete', 'masterclass_questionnaire');
    renderMasterclassBurnout(result.entry);
  } catch (requestError) {
    error.textContent = requestError.message;
    error.classList.remove('hidden');
    button.disabled = false;
  }
}

async function openMasterclassPsychologyChat() {
  beginUserProgress('Открываем чат психологической поддержки…');
  try {
    const conversation = await api('/api/masterclass-entry/psychology-chat', {method:'POST', body:'{}'});
    localStorage.setItem(REQUESTED_CONVERSATION_KEY, conversation.id);
    history.replaceState({}, '', `/?conversation=${encodeURIComponent(conversation.id)}`);
    state.onboarding = await api('/api/onboarding');
    state.profile = state.onboarding.profile;
    await openMainApp({skipIntro:true, allowIncompleteOnboarding:true});
    await openConversation(conversation.id);
    trackMasterclassScreen('psychology_chat');
  } catch (error) {
    showOnboardingError(error.message);
  } finally {
    endUserProgress();
  }
}

async function enterMasterclassFlow() {
  const entry = await api('/api/masterclass-entry');
  state.masterclassEntry = entry;
  if (entry.test_payment_token) {
    state.publicConfig.psychology_session_payment_test_mode = true;
    state.publicConfig.psychology_session_payments_enabled = true;
  }
  if (entry.psychology_chat_started) {
    trackMasterclassScreen('masterclass_returning');
    trackMasterclassAction('open_chat', 'masterclass_returning');
    await openMasterclassPsychologyChat();
    return;
  }
  if (!entry.continued_at && localStorage.getItem(masterclassContinuationKey()) !== '1') {
    renderMasterclassLanding(entry);
    return;
  }
  if (!entry.continued_at) await api('/api/masterclass-entry/start', {method:'POST', body:'{}'});
  if (!masterclassAccessReady()) {
    showAuthGate();
    return;
  }
  if (!entry.profile_completed_at) {
    await renderMasterclassQuestionnaire(entry);
    return;
  }
  renderMasterclassBurnout(entry);
}

function readResultFlow() {
  try {
    const value = JSON.parse(localStorage.getItem(RESULT_FLOW_KEY) || 'null');
    if (!value?.stage || Date.now() - Number(value.updatedAt || 0) > 48 * 60 * 60 * 1000) {
      localStorage.removeItem(RESULT_FLOW_KEY);
      return null;
    }
    return value;
  } catch {
    localStorage.removeItem(RESULT_FLOW_KEY);
    return null;
  }
}

function writeResultFlow(stage, extra = {}) {
  const value = {...(readResultFlow() || {}), ...extra, stage, updatedAt:Date.now()};
  localStorage.setItem(RESULT_FLOW_KEY, JSON.stringify(value));
  return value;
}

function clearResultFlow() {
  state.resultFlowActive = false;
  state.resultFlowDocuments = [];
  localStorage.removeItem(RESULT_FLOW_KEY);
}

function trackResultScreen(screen, previousScreen = currentOnboardingAnalyticsScreen) {
  currentOnboardingAnalyticsScreen = screen;
  trackEvent('onboarding_screen_viewed', {screen, previous_screen:previousScreen, context:'result'});
}

function trackResultAction(action, screen = currentOnboardingAnalyticsScreen) {
  if (!screen || !action) return;
  trackEvent('onboarding_screen_action', {screen, action, context:'result'});
}

function showResultScreen(screen, stage, progress, content) {
  hideEntryScreens();
  state.resultFlowActive = true;
  $('#onboarding').classList.remove('hidden');
  setOnboardingMeta(stage, progress);
  placeEntryDirectionReturn('result');
  $('#onboardingContent').innerHTML = `<div class="result-flow">${content}</div>`;
  $('#onboarding').scrollTop = 0;
  trackResultScreen(screen);
}

function renderResultWelcome() {
  writeResultFlow('welcome');
  showResultScreen('result_welcome', 'Результаты', 12, `
    <div class="result-flow-icon" aria-hidden="true">▤</div>
    <span class="onboarding-kicker">Результаты обследований</span>
    <h1>Ваши анализы — в одном месте</h1>
    <p class="onboarding-lead">Здесь можно получить документы по номеру пробирки, попросить помочь с расшифровкой и задать вопрос о результатах помощнику.</p>
    <div class="result-flow-note"><strong>Что понадобится</strong><p>Индивидуальный номер пробирки, который сообщили во время медицинского осмотра.</p></div>
    <div class="onboarding-actions"><button type="button" class="onboarding-next" data-result-action="begin">Далее</button></div>`);
}

function renderResultTube() {
  const saved = state.profile?.tube_number || readResultFlow()?.tubeNumber || '';
  writeResultFlow('tube', {tubeNumber:saved});
  showResultScreen('result_tube', 'Номер пробирки', 54, `
    <div class="result-flow-icon" aria-hidden="true">№</div>
    <span class="onboarding-kicker">Поиск результатов</span>
    <h1>Введите номер пробирки</h1>
    <p class="onboarding-lead">Он указан на вашей наклейке или был сообщён бригадой на медицинском осмотре.</p>
    <label class="result-tube-field"><span>Номер пробирки</span><input id="resultTubeInput" type="text" maxlength="80" inputmode="numeric" pattern="[0-9]*" autocomplete="off" value="${escapeAttr(saved)}" placeholder="Например, 123456"></label>
    <p class="result-inline-error hidden" id="resultTubeError" role="alert"></p>
    <div class="onboarding-actions"><button type="button" class="onboarding-next" data-result-action="save-tube">Продолжить</button></div>`);
  requestAnimationFrame(() => $('#resultTubeInput')?.focus());
}

function renderResultMessenger() {
  const linked = linkedMessengerProviders().size > 0;
  if (linked) state.messengerLinkJustCompleted = '';
  writeResultFlow('messenger');
  showResultScreen('result_messenger', 'Вход', 32, `
    <div class="result-flow-icon" aria-hidden="true">↗</div>
    <span class="onboarding-kicker">Сохраните доступ</span>
    <h1>${linked ? 'Вход выполнен' : 'Войдите через мессенджер'}</h1>
    <p class="onboarding-lead">${linked
      ? 'Ваш профиль опознан. Теперь можно перейти к поиску по номеру пробирки.'
      : 'Войдите через Telegram или MAX перед поиском пробирки. Так мы сохраним найденные документы, расшифровку и историю обращений.'}</p>
    <ul class="result-benefits"><li>доступ к документам с телефона и компьютера;</li><li>история расшифровок и консультаций в одном профиле;</li><li>возможность получить уведомление, когда результаты будут готовы.</li></ul>
    <div class="result-flow-actions">
      ${linked ? '' : '<button type="button" class="result-link-button" data-result-action="link-messenger">Войти через мессенджер</button>'}
      <button type="button" class="onboarding-next" data-result-action="continue-to-tube">${linked ? 'Перейти к номеру пробирки' : 'Продолжить без входа'}</button>
    </div>`);
}

function resultDocumentsMarkup(items) {
  const documents = normalizeLabDocuments(items);
  return `<div class="result-document-list">${documents.map((item, index) => `
    <a class="result-document" href="${escapeAttr(item.url)}" target="_blank" rel="noopener noreferrer">
      <i aria-hidden="true">▤</i><span><strong>${escapeHtml(item.title || `Результаты анализов · документ ${index + 1}`)}</strong><small>Открыть оригинальный документ</small></span><b aria-hidden="true">→</b>
    </a>`).join('')}</div>`;
}

async function searchResultDocuments() {
  writeResultFlow('search');
  showResultScreen('result_search', 'Поиск результатов', 72, `
    <div class="result-search-spinner" aria-hidden="true"></div>
    <span class="onboarding-kicker">Проверяем номер</span>
    <h1>Ищем ваши результаты</h1>
    <p class="onboarding-lead">Обычно это занимает несколько секунд.</p>`);
  try {
    const result = await api('/api/lab-results', {method:'POST'});
    if (result.status === 'found' && result.urls?.length) {
      trackResultAction('found', 'result_search');
      renderResultFound(result.documents || result.urls);
    } else {
      trackResultAction('not_found', 'result_search');
      renderResultNotFound(result.status === 'processing');
    }
  } catch (error) {
    trackResultAction('not_found', 'result_search');
    renderResultNotFound(false, error.message);
  }
}

function renderResultFound(items) {
  state.resultFlowDocuments = normalizeLabDocuments(items);
  writeResultFlow('found');
  showResultScreen('result_found', 'Результаты готовы', 100, `
    <div class="result-flow-icon success" aria-hidden="true">✓</div>
    <span class="onboarding-kicker">Готово</span>
    <h1>Результаты найдены</h1>
    <p class="onboarding-lead">Документы уже доступны. В чате можно попросить Ольгу помочь с расшифровкой или пригласить медицинского специалиста.</p>
    ${resultDocumentsMarkup(state.resultFlowDocuments)}
    <div class="onboarding-actions"><button type="button" class="onboarding-next" data-result-action="open-chat">Перейти в чат и получить консультацию</button></div>`);
}

function renderResultNotFound(processing = false, errorMessage = '') {
  writeResultFlow('not_found');
  const text = errorMessage
    ? `Не удалось выполнить поиск: ${escapeHtml(errorMessage)}`
    : processing
      ? 'Номер найден, но документы ещё обрабатываются.'
      : 'По этому номеру документы пока не появились. Проверьте номер или запросите уведомление о готовности.';
  showResultScreen('result_not_found', 'Ожидание результатов', 88, `
    <div class="result-flow-icon waiting" aria-hidden="true">…</div>
    <span class="onboarding-kicker">Пока не готовы</span>
    <h1>Результаты ещё не найдены</h1>
    <p class="onboarding-lead">${text}</p>
    <div class="result-flow-note"><strong>Сообщим о готовности</strong><p>Для уведомления нужен привязанный Telegram или MAX — иначе мы не сможем связаться с вами.</p></div>
    <div class="result-flow-actions"><button type="button" class="result-link-button" data-result-action="notify">Получить уведомление</button><button type="button" class="onboarding-next" data-result-action="retry-search">Проверить ещё раз</button><button type="button" class="result-quiet-button" data-result-action="open-chat">Перейти в чат</button></div>`);
}

function renderResultNotification() {
  writeResultFlow('notification');
  showResultScreen('result_notification', 'Уведомление', 100, `
    <div class="result-flow-icon success" aria-hidden="true">✓</div>
    <span class="onboarding-kicker">Запрос сохранён</span>
    <h1>Сообщим, когда результаты появятся</h1>
    <p class="onboarding-lead">Уведомление будет связано с номером пробирки и вашим профилем.</p>
    <div class="onboarding-actions"><button type="button" class="onboarding-next" data-result-action="open-chat">Перейти в чат</button></div>`);
}

function normalizeTubeNumber(value) {
  const raw = String(value || '').trim();
  if (/^[0-9\s-]+$/.test(raw)) return raw.replace(/\D/g, '').slice(0, 80);
  const prefixed = raw.match(/^[A-Za-zА-Яа-яЁё]\s*[-–—]?\s*([0-9][0-9\s-]*)$/u);
  return prefixed ? prefixed[1].replace(/\D/g, '').slice(0, 80) : '';
}

async function saveResultTube() {
  const input = $('#resultTubeInput');
  const tubeNumber = normalizeTubeNumber(input?.value);
  if (input) input.value = tubeNumber;
  if (!tubeNumber) {
    $('#resultTubeError').textContent = 'Введите номер пробирки';
    $('#resultTubeError').classList.remove('hidden');
    input?.focus();
    return;
  }
  const button = $('#onboardingContent [data-result-action="save-tube"]');
  button.disabled = true;
  try {
    state.profile = await api('/api/profile', {method:'POST', body:JSON.stringify(profilePayloadWithTube(tubeNumber))});
    writeResultFlow('search', {tubeNumber});
    trackResultAction('continue', 'result_tube');
    await searchResultDocuments();
  } catch (error) {
    $('#resultTubeError').textContent = error.message;
    $('#resultTubeError').classList.remove('hidden');
    button.disabled = false;
  }
}

async function requestResultNotification() {
  if (!linkedMessengerProviders().size) {
    writeResultFlow('not_found', {pendingNotification:true});
    trackResultAction('notify', 'result_not_found');
    openMessengerLinkModal({source:'result_notification'});
    return;
  }
  try {
    state.messengerLinkJustCompleted = '';
    await api('/api/lab-results/notification', {method:'POST', body:'{}'});
    trackResultAction('notify', 'result_not_found');
    renderResultNotification();
  } catch (error) {
    showOnboardingError(error.message);
  }
}

async function finishResultFlow({openResults = false} = {}) {
  trackResultAction('open_chat');
  const documents = [...state.resultFlowDocuments];
  clearResultFlow();
  await openMainApp({skipIntro:true, allowIncompleteOnboarding:true});
  if (openResults || documents.length) await openLabResults();
}

async function enterResultFlow({explicit = false} = {}) {
  const onboarding = await api('/api/onboarding');
  state.onboarding = onboarding;
  state.profile = onboarding.profile || await api('/api/profile');
  applyFontSize(onboarding.font_size || 'extra');
  if (
    ['questionnaire','not_medical_exam','exams','payment'].includes(onboarding.status)
    || (onboarding.status === 'complete' && !onboarding.intro_seen
      && (onboarding.payment_status === 'skipped' || onboarding.selected_tests?.length))
  ) {
    clearResultFlow();
    await loadOnboarding({initialOnboarding:onboarding});
    return;
  }
  const registration = await api('/api/result-entry/start', {method:'POST', body:'{}'});
  state.identity = {...state.identity, result_entry:true};
  localStorage.setItem(ANONYMOUS_ACCESS_KEY, registration.chel_id || state.identity?.chel_id || '');

  if (hasCompletedQuestionnaire(onboarding)) {
    clearResultFlow();
    trackResultScreen('result_existing', '');
    await openMainApp({skipIntro:true});
    await openLabResults();
    return;
  }

  state.resultFlowActive = true;
  const saved = readResultFlow();
  if (explicit || !saved) return renderResultWelcome();
  if (saved.stage === 'messenger') {
    if (state.identity?.authenticated || linkedMessengerProviders().size) {
      if (state.messengerLinkJustCompleted) {
        trackResultAction('authenticated', 'result_messenger');
      }
      currentOnboardingAnalyticsScreen = 'result_messenger';
      return renderResultTube();
    }
    return renderResultMessenger();
  }
  if (saved.stage === 'tube') return renderResultTube();
  if (saved.stage === 'not_found') {
    if (saved.pendingNotification && linkedMessengerProviders().size) return requestResultNotification();
    return renderResultNotFound();
  }
  if (saved.stage === 'notification') return renderResultNotification();
  return renderResultWelcome();
}

function hasCompletedQuestionnaire(onboarding) {
  return Boolean(
    onboarding?.profile?.updated_at
    && ['exams','payment','complete'].includes(onboarding?.status)
  );
}

async function enterKnownUser() {
  const entryParams = new URLSearchParams(location.search);
  const reofferToken = entryParams.get('checkup_reoffer');
  if (reofferToken) {
    await openCheckupReoffer(reofferToken, {render:!entryParams.get('payment_return')});
    if (entryParams.get('payment_return') && !(await handlePaymentReturn())) {
      $('#welcomeScreen').classList.add('hidden');
      $('#authGate').classList.add('hidden');
      $('#appShell').classList.add('hidden');
      $('#onboarding').classList.remove('hidden');
      renderExamSelection();
    }
    return;
  }
  const onboarding = await api('/api/onboarding');
  if (
    state.identity?.psychology_conversation_id
    && !hasCompletedQuestionnaire(onboarding)
  ) {
    localStorage.setItem(
      REQUESTED_CONVERSATION_KEY,
      state.identity.psychology_conversation_id,
    );
    state.onboarding = onboarding;
    state.profile = onboarding.profile;
    await openMainApp({skipIntro:true, allowIncompleteOnboarding:true});
    return;
  }
  if (onboarding.entry_route === 'masterclass') {
    if (state.identity?.masterclass_path && !isMasterclassEntryUrl()) {
      history.replaceState({}, '', state.identity.masterclass_path);
    }
    await enterMasterclassFlow();
    return;
  }
  if (onboarding.entry_route === 'results') {
    if (!isResultEntryUrl()) history.replaceState({}, '', '/result');
    await enterResultFlow();
    return;
  }
  if (onboarding.entry_route === 'other') {
    state.onboarding = onboarding;
    state.profile = onboarding.profile;
    await openMainApp({skipIntro:true, allowIncompleteOnboarding:true});
    return;
  }
  if (hasCompletedQuestionnaire(onboarding)) {
    localStorage.setItem(WELCOME_SEEN_KEY, '1');
    await startApplication({ openCompletedMessengerAccount:true, initialOnboarding:onboarding });
    return;
  }
  if (localStorage.getItem(WELCOME_SEEN_KEY)) {
    await startApplication();
    return;
  }
  if (onboarding.status === 'complete') {
    localStorage.setItem(WELCOME_SEEN_KEY, '1');
    await startApplication();
    return;
  }
  showWelcome(startApplication);
}

async function openCheckupReoffer(token, {render = true} = {}) {
  const result = await api('/api/checkup-reoffer/open', {
    method:'POST', body:JSON.stringify({token}),
  });
  state.identity = await api('/api/me');
  updateMessengerLinkMenu();
  state.publicConfig = await api('/api/public-config');
  const experiment = state.publicConfig?.experiment;
  document.documentElement.dataset.experimentVariant = experiment?.enabled
    ? String(experiment.variant || 'control') : 'off';
  document.body.classList.toggle('experiment-marketer', isMarketerFunnel());
  state.checkupReoffer = {
    active:true, test:Boolean(result.test), id:Number(result.reoffer_id || 0),
    token:String(result.token || token),
    audienceGroup:String(result.audience_group || 'unselected'),
  };
  const reofferUrl = new URL(location.href);
  reofferUrl.searchParams.set('checkup_reoffer', state.checkupReoffer.token);
  history.replaceState({}, '', reofferUrl);
  state.resultFlowActive = false;
  state.returnToChatAfterExaminations = false;
  state.paymentReviewSource = 'pre_exam_reminder';
  state.onboarding = result.onboarding;
  state.profile = result.onboarding.profile;
  seedOnboardingAnswers(state.profile);
  state.selectedTests = new Set(result.onboarding.selected_tests || []);
  const messageScreen = state.checkupReoffer.audienceGroup === 'selected'
    ? 'pre_exam_selected_message'
    : 'pre_exam_unselected_message';
  trackOnboardingScreen(messageScreen);
  if (!render) return;
  $('#welcomeScreen').classList.add('hidden');
  $('#authGate').classList.add('hidden');
  $('#appShell').classList.add('hidden');
  $('#onboarding').classList.remove('hidden');
  if (state.checkupReoffer.audienceGroup === 'selected') {
    renderPayment();
  } else renderExamSelection();
}

function clearCheckupReoffer() {
  if (!state.checkupReoffer?.active) return;
  state.checkupReoffer = null;
  const url = new URL(location.href);
  url.searchParams.delete('checkup_reoffer');
  history.replaceState({}, '', url);
}

function preExamReminderActive() {
  return Boolean(
    state.checkupReoffer?.active
    || state.paymentReviewSource === 'pre_exam_reminder'
  );
}

async function closePreExamReminder() {
  trackOnboardingAction('close', currentOnboardingAnalyticsScreen || 'pre_exam_reminder');
  clearCheckupReoffer();
  state.paymentReviewSource = '';
  state.paymentReviewOrderId = '';
  state.paymentReceiptEmail = '';
  state.returnToChatAfterExaminations = false;
  await openMainApp({skipIntro:true, allowIncompleteOnboarding:true});
}

function showAuthGate() {
  placeEntryDirectionReturn('auth');
  $('#welcomeScreen').classList.add('hidden');
  $('#entryDirectionScreen').classList.add('hidden');
  $('#authGate').classList.remove('hidden');
  $('#onboarding').classList.add('hidden');
  $('#appShell').classList.add('hidden');
  trackEvent('auth_gate_viewed', {screen:'registration'});
  trackOnboardingScreen('registration');
}

function messengerName(provider) {
  return provider === 'max' ? 'MAX' : 'Telegram';
}

function linkedMessengerProviders() {
  return new Set(state.identity?.providers || []);
}

function updateMessengerLinkMenu() {
  const status = $('#menuMessengerLinkStatus');
  if (!status) return;
  const linked = [...linkedMessengerProviders()];
  if (!linked.length) status.textContent = 'Telegram или MAX';
  else if (linked.length === 1) status.textContent = `${messengerName(linked[0])} привязан · можно добавить ещё`;
  else status.textContent = 'Telegram и MAX привязаны';
}

function closeMessengerLinkModal() {
  if ($('#messengerLinkModal').dataset.source === 'lab_specialist') {
    sessionStorage.removeItem(SPECIALIST_ANALYSIS_PENDING_KEY);
  }
  $('#messengerLinkModal').classList.add('hidden');
}

function continueFromMessengerLinkModal() {
  const source = $('#messengerLinkModal').dataset.source || 'menu';
  if (source === 'weight_control') {
    closeMessengerLinkModal();
    openWeightReminders();
    return;
  }
  if (source !== 'lab_specialist') {
    closeMessengerLinkModal();
    return;
  }
  const pending = state.pendingLabAction || {type:'specialist', documentId:'all'};
  sessionStorage.removeItem(SPECIALIST_ANALYSIS_PENDING_KEY);
  $('#messengerLinkModal').classList.add('hidden');
  requestSpecialistAnalysis(pending.documentId, null, {messengerOfferShown:true});
}

function renderMessengerLinkOptions() {
  const linked = linkedMessengerProviders();
  const providers = [
    {id:'telegram', icon:'➤', title:'Telegram'},
    {id:'max', icon:'М', title:'MAX'},
  ];
  $('#messengerLinkOptions').innerHTML = providers.map(item => {
    const configured = Boolean(state.identity?.messengers?.[item.id]?.configured);
    const connected = linked.has(item.id);
    const subtitle = connected
      ? 'Уже привязан к этому профилю'
      : configured ? 'Подтвердить через официального бота' : 'Временно недоступен';
    return `<button type="button" class="messenger-link-option ${item.id} ${connected ? 'connected' : ''}" data-link-provider="${item.id}" ${connected || !configured ? 'disabled' : ''}>
      <i aria-hidden="true">${item.icon}</i>
      <span><strong>${item.title}</strong><small>${subtitle}</small></span>
      <b>${connected ? '✓' : '→'}</b>
    </button>`;
  }).join('');
}

function openMessengerLinkModal({ source = 'menu', justLinked = '' } = {}) {
  closeFunctionMenu();
  renderMessengerLinkOptions();
  const success = $('#messengerLinkSuccess');
  success.classList.remove('error');
  success.classList.toggle('hidden', !justLinked);
  success.textContent = justLinked ? `Готово — ${messengerName(justLinked)} привязан к вашему профилю.` : '';
  const specialist = source === 'lab_specialist';
  const resultFlow = source === 'result_flow';
  const weightControl = source === 'weight_control';
  const psychologySessionRequest = source === 'psychology_session_request';
  $('#messengerLinkTitle').textContent = resultFlow
    ? 'Войти через мессенджер'
    : 'Привязать мессенджер';
  $('#messengerLinkDescription').textContent = specialist
    ? 'Привяжите Telegram или MAX, чтобы не потерять доступ к диалогу и увидеть ответ врача на любом устройстве.'
    : resultFlow
      ? 'Войдите через Telegram или MAX, чтобы сохранить найденные результаты и открывать их с других устройств.'
    : weightControl
      ? 'Привяжите Telegram или MAX, чтобы получать напоминания о приёмах пищи и не терять дневник питания.'
    : psychologySessionRequest
      ? 'Для заявки на платную сессию привяжите Telegram или MAX — психологу понадобится способ связаться с вами и согласовать детали.'
    : linkedMessengerProviders().size
      ? 'Добавьте ещё один способ входа или проверьте уже подключённые мессенджеры.'
      : 'Сохраните доступ к анкете, выбранным обследованиям, результатам и расшифровкам на любом устройстве.';
  $('#messengerLinkLater').textContent = specialist
    ? 'Продолжить без привязки'
    : resultFlow ? 'Продолжить без входа'
    : weightControl ? 'Настроить время питания'
    : psychologySessionRequest ? 'Вернуться к сессиям'
    : justLinked ? 'Готово' : 'Не сейчас';
  $('#messengerLinkClose').classList.remove('hidden');
  $('#messengerLinkLater').classList.remove('hidden');
  $('#messengerLinkModal').dataset.source = source;
  $('#messengerLinkModal').classList.remove('hidden');
  trackEvent('messenger_link_modal_viewed', {source, linked_count:linkedMessengerProviders().size});
}

async function startMessengerLink(provider, button) {
  button.disabled = true;
  const source = $('#messengerLinkModal').dataset.source || 'menu';
  try {
    trackEvent('messenger_auth_started', {provider, method:provider, context:'profile_link', source});
    const result = await api('/api/auth/messenger/start', {
      method:'POST', body:JSON.stringify({provider}),
    });
    sessionStorage.setItem(MESSENGER_LINK_PENDING_KEY, JSON.stringify({provider, source}));
    window.location.assign(result.bot_url);
  } catch (error) {
    button.disabled = false;
    const success = $('#messengerLinkSuccess');
    success.textContent = error.message;
    success.classList.remove('hidden');
    success.classList.add('error');
  }
}

function consumeCompletedMessengerLink(identity) {
  let pending = null;
  try { pending = JSON.parse(sessionStorage.getItem(MESSENGER_LINK_PENDING_KEY) || 'null'); } catch {}
  if (!pending?.provider || !(identity.providers || []).includes(pending.provider)) return;
  sessionStorage.removeItem(MESSENGER_LINK_PENDING_KEY);
  state.messengerLinkJustCompleted = pending.provider;
  trackEvent('messenger_auth_completed', {provider:pending.provider, context:'profile_link', source:pending.source || 'menu'});
}

function closeAnonymousWarning() {
  $('#anonymousWarning').classList.add('hidden');
}

function returnFromAnonymousWarning(action = 'anonymous_close') {
  trackEvent('anonymous_warning_cancelled');
  trackOnboardingAction(action, 'anonymous_warning');
  closeAnonymousWarning();
  state.masterclassAnonymousPending = false;
  trackOnboardingScreen('registration');
}

async function startApplication(options = {}) {
  $('#welcomeScreen').classList.add('hidden');
  $('#entryDirectionScreen').classList.add('hidden');
  $('#authGate').classList.add('hidden');
  closeAnonymousWarning();
  await loadOnboarding(options);
}

$('#welcomeNextButton').addEventListener('click', continueFromWelcome);

async function startMessengerAuth(provider, {source = 'registration'} = {}) {
  trackEvent('registration_method_selected', {provider,method:provider,screen:'registration'});
  trackOnboardingAction(provider, 'registration');
  trackEvent('messenger_auth_started', {provider,method:provider});
  const button = provider === 'telegram' ? $('#telegramAuthButton') : $('#maxAuthButton');
  button.disabled = true;
  setAuthStatus('');
  try {
    const result = await api('/api/auth/messenger/start', {
      method:'POST',
      body:JSON.stringify({
        provider,
        return_path:(source === 'masterclass' || isIkpEntryUrl())
          ? window.location.pathname : '',
      }),
    });
    window.location.assign(result.bot_url);
  } catch (error) {
    if (source === 'masterclass') throw error;
    setAuthStatus(`${error.message}. Анонимный вход уже доступен, а подключение бота можно завершить позже.`, true);
    button.disabled = false;
  }
}

$('#telegramAuthButton').addEventListener('click', () => startMessengerAuth('telegram'));
$('#maxAuthButton').addEventListener('click', () => startMessengerAuth('max'));
$('#anonymousAuthButton').addEventListener('click', () => {
  trackEvent('registration_method_selected', {provider:'anonymous',method:'anonymous',screen:'registration'});
  trackEvent('anonymous_warning_viewed', {screen:'registration'});
  trackOnboardingAction('anonymous', 'registration');
  trackOnboardingScreen('anonymous_warning');
  $('#anonymousWarning').classList.remove('hidden');
});
$('#anonymousWarningClose').addEventListener('click', () => returnFromAnonymousWarning('anonymous_close'));
$('#anonymousWarningCancel').addEventListener('click', () => returnFromAnonymousWarning('anonymous_cancel'));
$('#anonymousWarning').addEventListener('click', event => {
  if (event.target === $('#anonymousWarning')) returnFromAnonymousWarning('anonymous_close');
});
function closeMasterclassChatConfirmation(trackCancel = true) {
  $('#masterclassChatConfirmation').classList.add('hidden');
  if (trackCancel) {
    trackMasterclassAction('cancel', 'masterclass_chat_confirmation');
    trackMasterclassScreen('masterclass_burnout');
  }
}
$('#masterclassChatConfirmationClose').addEventListener('click', () => closeMasterclassChatConfirmation());
$('#masterclassChatConfirmationCancel').addEventListener('click', () => closeMasterclassChatConfirmation());
$('#masterclassChatConfirmation').addEventListener('click', event => {
  if (event.target === $('#masterclassChatConfirmation')) closeMasterclassChatConfirmation();
});
$('#masterclassChatConfirmationConfirm').addEventListener('click', async () => {
  const button = $('#masterclassChatConfirmationConfirm');
  button.disabled = true;
  button.textContent = 'Открываем…';
  closeMasterclassChatConfirmation(false);
  trackMasterclassAction('continue', 'masterclass_chat_confirmation');
  try {
    await openMasterclassPsychologyChat();
  } finally {
    button.disabled = false;
    button.textContent = 'Перейти в чат';
  }
});
$('#anonymousWarningConfirm').addEventListener('click', async () => {
  try {
    trackEvent('registration_method_selected', {provider:'anonymous',method:'anonymous',result:'confirmed'});
    trackOnboardingAction('anonymous_confirm', 'anonymous_warning');
    const registration = await api('/api/register-choice', {
      method:'POST',
      body:JSON.stringify({ method:'anonymous' }),
    });
    $('#anonymousWarning').classList.add('hidden');
    localStorage.setItem(ANONYMOUS_ACCESS_KEY, registration.chel_id || state.identity?.chel_id || '');
    if (state.masterclassAnonymousPending && isMasterclassEntryUrl()) {
      state.masterclassAnonymousPending = false;
      await api('/api/masterclass-entry/start', {method:'POST', body:'{}'});
      localStorage.setItem(masterclassContinuationKey(), '1');
      await enterMasterclassFlow();
    } else {
      await startApplication();
    }
  } catch (error) {
    showAuthGate();
    setAuthStatus(`Не удалось открыть Консилиум: ${error.message}`, true);
  }
});

function activeOnboardingQuestions() {
  return onboardingQuestions;
}

function seedOnboardingAnswers(profile = {}) {
  for (const question of onboardingQuestions) {
    const value = profile[question.key];
    if (Array.isArray(value) && !value.length) continue;
    if (value !== undefined && value !== null && value !== 'unknown' && value !== 'not_applicable') {
      state.onboardingAnswers[question.key] = value;
    }
  }
}

function escapeAttr(value) {
  return String(value ?? '').replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;');
}

function safeUrl(value) {
  try {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const url = new URL(raw, location.origin);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : '';
  } catch {
    return '';
  }
}

function attachmentUrl(value) {
  try {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const url = new URL(raw, location.origin);
    if (!url.pathname.startsWith('/api/chat-attachments/')) return '';
    return `${url.pathname}${url.search}`;
  } catch {
    return '';
  }
}

function setOnboardingMeta(stage, progress) {
  placeEntryDirectionReturn('onboarding');
  $('#onboardingStage').textContent = stage;
  $('#onboardingProgress').style.width = `${progress}%`;
  $('#onboardingError').classList.add('hidden');
}

const fontSizeLabels = { standard:'Обычный', large:'Крупный', extra:'Очень крупный' };

function applyFontSize(size) {
  state.fontSize = fontSizeLabels[size] ? size : 'standard';
  document.body.dataset.fontSize = state.fontSize;
  if ($('#menuFontSizeStatus')) $('#menuFontSizeStatus').textContent = fontSizeLabels[state.fontSize];
}

function fontSizeChoices(className) {
  return Object.entries(fontSizeLabels).map(([size,label]) => `
    <button type="button" class="${className} ${state.fontSize === size ? 'selected' : ''}" data-size="${size}">
      <i>Аа</i><span><b>${label}</b><small>${size === 'standard' ? 'Чуть крупнее базового интерфейса' : size === 'large' ? 'Комфортно для большинства экранов' : 'Максимальная читаемость'}</small></span>
    </button>`).join('');
}

function renderAppearance() {
  setOnboardingMeta('Настройка', 2);
  $('#onboardingContent').innerHTML = `<span class="onboarding-kicker">Перед началом</span><h1>Какой размер текста вам удобен?</h1><p class="onboarding-lead">Вы увидите изменение сразу. Позже размер можно поменять через меню функций.</p><div class="appearance-options">${fontSizeChoices('appearance-choice')}</div><div class="onboarding-actions"><button type="button" class="onboarding-next" data-onboarding-action="save-appearance">Продолжить</button></div>`;
  trackEvent('appearance_viewed', {screen:'appearance'});
  trackOnboardingScreen('appearance');
}

async function saveAppearance(size = state.fontSize) {
  try {
    state.onboarding = await api('/api/onboarding/appearance', { method:'POST', body:JSON.stringify({ font_size:size }) });
    applyFontSize(state.onboarding.font_size);
    renderQuestion();
  } catch (error) { showOnboardingError(error.message); }
}

function showOnboardingError(message) {
  $('#onboardingError').textContent = message;
  $('#onboardingError').classList.remove('hidden');
}

function onboardingNextLabel(question, value, isLast) {
  const empty = Array.isArray(value) ? !value.length : !String(value ?? '').trim();
  if (question.optional && empty) return 'Пропустить';
  return isLast ? 'Завершить анкету' : 'Продолжить';
}

function companyInnControl(inputMarkup, listId) {
  return `<div class="company-inn-field">${inputMarkup}<div class="company-inn-suggestions hidden" id="${listId}" role="listbox" aria-label="Организации по ИНН"></div></div>`;
}

function setupCompanyInnSuggestions(inputSelector, listSelector) {
  const field = $(inputSelector);
  const list = $(listSelector);
  if (!field || !list || field.dataset.suggestionsReady === '1') return;
  field.dataset.suggestionsReady = '1';
  field.setAttribute('autocomplete', 'off');
  field.setAttribute('aria-autocomplete', 'list');
  field.setAttribute('aria-controls', list.id);
  field.setAttribute('aria-expanded', 'false');
  let timer = null;
  let requestNumber = 0;
  let activeIndex = -1;

  const close = () => {
    list.classList.add('hidden');
    list.innerHTML = '';
    field.setAttribute('aria-expanded', 'false');
    activeIndex = -1;
  };
  const select = button => {
    if (!button) return;
    field.value = button.dataset.inn || '';
    if (field.id === 'onboardingInput') state.onboardingAnswers.company_inn = field.value;
    field.dispatchEvent(new Event('input', {bubbles:true}));
    close();
    field.focus();
  };
  const setActive = index => {
    const buttons = [...list.querySelectorAll('[data-inn]')];
    if (!buttons.length) return;
    activeIndex = (index + buttons.length) % buttons.length;
    buttons.forEach((button, buttonIndex) => button.classList.toggle('active', buttonIndex === activeIndex));
    buttons[activeIndex].scrollIntoView({block:'nearest'});
  };

  field.addEventListener('input', () => {
    const digits = field.value.replace(/\D/g, '').slice(0, 12);
    if (field.value !== digits) field.value = digits;
    clearTimeout(timer);
    requestNumber += 1;
    const currentRequest = requestNumber;
    if (!state.publicConfig.company_suggestions_enabled || digits.length < 4) {
      close();
      return;
    }
    list.innerHTML = '<div class="company-inn-suggestion-status">Ищем организацию…</div>';
    list.classList.remove('hidden');
    field.setAttribute('aria-expanded', 'true');
    timer = setTimeout(async () => {
      try {
        const result = await api('/api/company-suggestions', {
          method:'POST', body:JSON.stringify({query:digits}),
        });
        if (currentRequest !== requestNumber || field.value !== digits) return;
        const suggestions = Array.isArray(result.suggestions) ? result.suggestions : [];
        list.innerHTML = suggestions.length
          ? suggestions.map(item => `<button type="button" class="company-inn-suggestion" role="option" data-inn="${escapeAttr(item.inn)}"><strong>${escapeHtml(item.name)}</strong><small>ИНН ${escapeHtml(item.inn)}</small></button>`).join('')
          : '<div class="company-inn-suggestion-status">Совпадений не найдено. Можно ввести ИНН вручную.</div>';
        list.classList.remove('hidden');
        field.setAttribute('aria-expanded', 'true');
      } catch {
        if (currentRequest !== requestNumber) return;
        close();
      }
    }, 320);
  });
  field.addEventListener('keydown', event => {
    const buttons = [...list.querySelectorAll('[data-inn]')];
    if (event.key === 'ArrowDown' && buttons.length) {
      event.preventDefault(); setActive(activeIndex + 1);
    } else if (event.key === 'ArrowUp' && buttons.length) {
      event.preventDefault(); setActive(activeIndex - 1);
    } else if (event.key === 'Enter' && activeIndex >= 0) {
      event.preventDefault(); select(buttons[activeIndex]);
    } else if (event.key === 'Escape') close();
  });
  list.addEventListener('pointerdown', event => event.preventDefault());
  list.addEventListener('click', event => select(event.target.closest('[data-inn]')));
  field.addEventListener('blur', () => setTimeout(close, 150));
}

function renderQuestion() {
  const questions = activeOnboardingQuestions();
  state.onboardingStep = Math.max(0, Math.min(state.onboardingStep, questions.length - 1));
  const question = questions[state.onboardingStep];
  const value = state.onboardingAnswers[question.key] ?? '';
  questionShownAt = performance.now();
  if (state.onboardingStep === 0) trackEvent('questionnaire_started', {screen:'questionnaire'});
  trackEvent('question_viewed', {
    question_key:question.key, step_number:state.onboardingStep + 1,
    optional:Boolean(question.optional), screen:'questionnaire',
  });
  trackOnboardingScreen(`question_${question.key}`);
  setOnboardingMeta('Анкета', 5 + Math.round((state.onboardingStep / questions.length) * 60));
  let control = question.choices
    ? `<div class="choice-grid">${question.choices.map(([id,label]) => `<button type="button" class="choice-button ${value === id ? 'selected' : ''}" data-choice="${id}">${label}</button>`).join('')}</div>`
    : question.type === 'textarea'
      ? `<textarea class="onboarding-input onboarding-input-area" id="onboardingInput" placeholder="${escapeAttr(question.placeholder || '')}" ${question.maxlength ? `maxlength="${question.maxlength}"` : ''}>${escapeHtml(Array.isArray(value) ? value.join('\n') : value)}</textarea>`
      : `<input class="onboarding-input" id="onboardingInput" type="${question.type || 'text'}" value="${escapeAttr(value)}" placeholder="${escapeAttr(question.placeholder || '')}" ${question.inputmode ? `inputmode="${question.inputmode}"` : ''} ${question.maxlength ? `maxlength="${question.maxlength}"` : ''} ${question.min !== undefined ? `min="${question.min}"` : ''} ${question.max !== undefined ? `max="${question.max}"` : ''} ${question.step ? `step="${question.step}"` : ''}>`;
  if (question.key === 'company_inn') control = companyInnControl(control, 'onboardingCompanyInnSuggestions');
  const bodyMapAction = question.key === 'notes'
    ? '<button type="button" class="onboarding-body-map-button" data-onboarding-action="question-body-map"><span>Указать на карте тела</span><b aria-hidden="true">→</b></button>'
    : '';
  const notMedicalExam = question.key === 'company_inn'
    ? '<button type="button" class="not-medical-exam-button" data-onboarding-action="skip-medical-exam">Я не на мед-осмотр</button>'
    : '';
  $('#onboardingContent').innerHTML = `<span class="onboarding-kicker">Шаг ${state.onboardingStep + 1} из ${questions.length}</span><h1>${question.title}</h1><p class="onboarding-lead">${question.lead}</p>${control}${bodyMapAction}<div class="onboarding-actions">${state.onboardingStep ? '<button type="button" class="onboarding-back" data-onboarding-action="back">Назад</button>' : ''}<button type="button" class="onboarding-next" data-onboarding-action="next">${onboardingNextLabel(question, value, state.onboardingStep === questions.length - 1)}</button></div>${notMedicalExam}`;
  if (question.key === 'company_inn') setupCompanyInnSuggestions('#onboardingInput', '#onboardingCompanyInnSuggestions');
  $('#onboardingInput')?.focus();
}

function captureQuestionAnswer({ trackAction = true } = {}) {
  const question = activeOnboardingQuestions()[state.onboardingStep];
  if (!question.choices) {
    let value = $('#onboardingInput').value.trim();
    if (question.key === 'company_inn' && value !== '123123' && !/^\d{10}(?:\d{2})?$/.test(value)) {
      throw new Error('Введите ИНН предприятия: 10 или 12 цифр');
    }
    if (question.list) value = value.split('\n').map(item => item.trim()).filter(Boolean);
    if (!question.optional && (value === '' || (Array.isArray(value) && !value.length))) throw new Error('Ответьте на вопрос, чтобы продолжить');
    if (question.type === 'number' && value !== '') {
      const number = Number(value);
      if (!Number.isFinite(number) || number < question.min || number > question.max) throw new Error(`Введите значение от ${question.min} до ${question.max}`);
      if (question.key === 'age' && !Number.isInteger(number)) throw new Error('Введите возраст целым числом');
      value = number;
    }
    state.onboardingAnswers[question.key] = value;
  } else if (!state.onboardingAnswers[question.key]) {
    throw new Error('Выберите один из вариантов');
  }
  const stored = state.onboardingAnswers[question.key];
  const empty = Array.isArray(stored) ? !stored.length : !String(stored ?? '').trim();
  trackEvent(empty ? 'question_skipped' : 'question_answered', {
    question_key:question.key, step_number:state.onboardingStep + 1,
    optional:Boolean(question.optional), duration_ms:Math.round(performance.now() - questionShownAt),
  });
  if (trackAction) trackOnboardingAction(empty ? 'skip' : 'answer', `question_${question.key}`);
}

async function nextQuestion() {
  try {
    captureQuestionAnswer();
    const questions = activeOnboardingQuestions();
    if (state.onboardingStep < questions.length - 1) {
      state.onboardingStep += 1;
      renderQuestion();
      return;
    }
    const payload = {
      company_inn:'', preferred_name:'', age:'', sex:'', height_cm:'', weight_kg:'', pregnancy:'not_applicable',
      conditions:[], medications:[], allergies:[], smoking:'unknown', alcohol:'unknown', activity:'unknown',
      blood_pressure:'unknown', blood_sugar:'unknown', dark_in_eyes:'unknown', driving_time:'unknown', joint_pain:'unknown', fatigue:'unknown', notes:'',
      ...state.onboardingAnswers,
    };
    state.onboarding = isMarketerVariantC()
      ? await completeMarketerQuestionnaire(payload)
      : await api('/api/onboarding/profile', { method:'POST', body:JSON.stringify(payload) });
    state.profile = state.onboarding.profile;
    trackEvent('examinations_opened', { screen:'examinations' });
    if (isMarketerVariantC()) renderMarketerQuestionnaireResult();
    else renderExamSelection();
  } catch (error) {
    if (isMarketerVariantC() && $('#onboardingContent .marketer-loading-screen')) renderQuestion();
    const question = activeOnboardingQuestions()[state.onboardingStep];
    trackEvent('question_validation_error', {
      question_key:question?.key || '', step_number:state.onboardingStep + 1,
      error_code:'invalid_or_missing',
    });
    showOnboardingError(error.message);
  }
}

function waitFor(milliseconds) {
  return new Promise(resolve => setTimeout(resolve,Math.max(0,Number(milliseconds) || 0)));
}

function renderMarketerQuestionnaireLoading(name = '') {
  const texts = marketerOfferTexts();
  const title = name
    ? offerTemplate(texts.loading_title_template || '{имя}, готовим ваши рекомендации',{имя:name})
    : (texts.loading_title_without_name || 'Готовим ваши рекомендации');
  const steps = [1,2,3,4].map(index => texts[`loading_step_${index}`] || '').filter(Boolean);
  trackOnboardingScreen('questionnaire_processing');
  setOnboardingMeta('Анкета заполнена',100);
  $('#onboardingContent').innerHTML = `<div class="marketer-loading-screen">
    <small class="marketer-loading-progress-label">${escapeHtml(texts.result_progress_label || '')}</small>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(texts.loading_subtitle || 'Это займёт несколько секунд')}</p>
    <div class="marketer-loading-progress" aria-label="Прогресс подготовки рекомендаций"><i></i></div>
    <ol>${steps.map((step,index) => `<li class="${index === 0 ? 'running' : 'waiting'}" data-loading-step="${index}"><span><b>✓</b><i></i></span><em>${escapeHtml(step)}</em></li>`).join('')}</ol>
    <small class="marketer-loading-privacy"><span aria-hidden="true">⌾</span>${escapeHtml(texts.loading_privacy || 'Ваши ответы видите только вы')}</small>
  </div>`;
}

function updateMarketerLoadingStep(doneIndex, runningIndex = null) {
  const screen = $('#onboardingContent .marketer-loading-screen');
  if (!screen) return;
  screen.querySelectorAll('[data-loading-step]').forEach((node,index) => {
    node.classList.toggle('done',index <= doneIndex);
    node.classList.toggle('running',index === runningIndex);
    node.classList.toggle('waiting',index > doneIndex && index !== runningIndex);
  });
  const progress = screen.querySelector('.marketer-loading-progress i');
  if (progress) progress.style.width = `${Math.max(0,Math.min(100,(doneIndex + 1) * 25))}%`;
}

async function completeMarketerQuestionnaire(payload) {
  const request = api('/api/onboarding/profile', { method:'POST', body:JSON.stringify(payload) });
  renderMarketerQuestionnaireLoading(String(payload.preferred_name || '').trim());
  const duration = Math.max(300,Math.min(5000,Number(marketerOfferTexts().loading_step_duration_ms || 1200)));
  for (let index = 0; index < 3; index += 1) {
    await waitFor(duration);
    updateMarketerLoadingStep(index,index + 1);
  }
  const [onboarding] = await Promise.all([request,waitFor(duration)]);
  updateMarketerLoadingStep(3,null);
  await waitFor(200);
  trackOnboardingAction('automatic','questionnaire_processing');
  return onboarding;
}

async function skipMedicalExam() {
  const button = $('#onboardingContent [data-onboarding-action="skip-medical-exam"]');
  if (button) button.disabled = true;
  try {
    trackOnboardingAction('not_medical_exam', 'question_company_inn');
    state.onboarding = await api('/api/onboarding/not-medical-exam', { method:'POST', body:'{}' });
    state.profile = state.onboarding.profile;
    renderNotMedicalExamExplanation();
  } catch (error) {
    if (button) button.disabled = false;
    showOnboardingError(error.message);
  }
}

function renderNotMedicalExamExplanation() {
  trackOnboardingScreen('not_medical_exam_info');
  setOnboardingMeta('Анкета', 8);
  $('#onboardingContent').innerHTML = `
    <span class="onboarding-kicker">Перед продолжением</span>
    <h1>Анкета — важная часть медосмотра</h1>
    <p class="onboarding-lead">Ответы помогают подготовиться к осмотру и подобрать актуальные для вас дополнительные обследования.</p>
    <div class="not-medical-exam-info">
      <strong>Если вы нажали эту кнопку только потому, что не знаете ИНН</strong>
      <p>Лучше уточните ИНН у работодателя и вернитесь к анкете. Так рекомендации будут учитывать ваши ответы.</p>
    </div>
    <p class="onboarding-lead">Если вы действительно не проходите медосмотр, можно продолжить без анкеты и выбрать дополнительные услуги из общего списка.</p>
    <div class="onboarding-actions">
      <button type="button" class="onboarding-back" data-onboarding-action="not-medical-exam-back">Вернуться</button>
      <button type="button" class="onboarding-next" data-onboarding-action="not-medical-exam-continue">Продолжить</button>
    </div>`;
}

async function returnFromNotMedicalExam() {
  try {
    trackOnboardingAction('back', 'not_medical_exam_info');
    state.onboarding = await api('/api/onboarding/not-medical-exam/back', {method:'POST', body:'{}'});
    state.profile = state.onboarding.profile;
    state.onboardingStep = 0;
    renderQuestion();
  } catch (error) { showOnboardingError(error.message); }
}

async function continueFromNotMedicalExam() {
  try {
    trackOnboardingAction('continue', 'not_medical_exam_info');
    state.onboarding = await api('/api/onboarding/not-medical-exam/continue', {method:'POST', body:'{}'});
    state.profile = state.onboarding.profile;
    state.selectedTests = new Set();
    trackEvent('examinations_opened', {screen:'examinations', source:'not_medical_exam'});
    renderExamSelection();
  } catch (error) { showOnboardingError(error.message); }
}

const EXAMINATION_AUDIENCES = {
  fatigue_basic:'Тем, кого беспокоят слабость, сонливость или снижение работоспособности.',
  fatigue_extended:'Тем, у кого усталость сохраняется длительно или сочетается с другими жалобами.',
  weight_basic:'Тем, кто хочет разобраться в возможных обменных причинах набора веса.',
  weight_extended:'Тем, кому нужна более широкая оценка гормональных и обменных факторов веса.',
  hair_loss:'При заметном выпадении волос, ломкости и подозрении на дефициты.',
  lipids:'Для оценки сердечно-сосудистого риска, особенно при повышенном давлении или лишнем весе.',
  liver_basic:'Для базовой проверки показателей печени и поджелудочной железы.',
  liver_extended:'При необходимости более широкой оценки печени, поджелудочной и желчевыводящих путей.',
  iron:'При утомляемости, слабости, бледности или подозрении на дефицит железа.',
  kidneys:'Для базовой оценки функции почек и азотистого обмена.',
  protein:'Для оценки белкового обмена, питания и синтетической функции печени.',
  joints:'При боли, скованности или отёчности суставов.',
  inflammation:'Когда важно дополнительно оценить наличие воспалительной реакции.',
  thyroid:'При изменениях веса, утомляемости, сердцебиении или других возможных признаках нарушения функции щитовидной железы.',
  female_hormones:'Женщинам при наличии показаний к оценке гормонального фона; сроки сдачи важно обсудить с врачом.',
  male_health:'Мужчинам для оценки гормонального фона и показателей предстательной железы с учётом возраста и показаний.',
  vitamin_d:'Тем, кому важно узнать уровень витамина D и обсудить необходимость коррекции.',
  ca125:'Только при наличии врачебных показаний; онкомаркер не подходит для самостоятельной диагностики.',
  ca153:'Только при наличии врачебных показаний; онкомаркер не подходит для самостоятельной диагностики.',
  ca199:'Только при наличии врачебных показаний; онкомаркер не подходит для самостоятельной диагностики.',
};

function examinationEffectivePrice(test) {
  const effective = Number(test?.effective_price);
  return Number.isFinite(effective) ? effective : Number(test?.price || 0);
}

function examinationPriceMarkup(test, recommended = false) {
  const offer = Number(test?.price || 0);
  const full = Number(test?.price_without_discount || 0);
  const competitor = Number(test?.competitor_price || 0);
  const discounted = Boolean(recommended && full > offer);
  const visiblePrice = examinationEffectivePrice(test);
  const competitorLabel = escapeHtml(test?.competitor_label || 'У конкурентов');
  const retailLabel = escapeHtml(test?.retail_price_label || 'Розничная цена');
  const discountLabel = escapeHtml(test?.discount_price_label || 'С учётом вашей скидки');
  const showCompetitor = test?.show_competitor_price !== 0 && test?.show_competitor_price !== false;
  const showRetail = test?.show_retail_price !== 0 && test?.show_retail_price !== false;
  const showDiscount = test?.show_discount_price !== 0 && test?.show_discount_price !== false;
  const rows = [];
  if (competitor > 0 && showCompetitor) {
    rows.push(`<small class="exam-competitor-price">${competitorLabel} — ${competitor.toLocaleString('ru')} ₽</small>`);
  }
  if (discounted) {
    if (showRetail) {
      const retailValue = showDiscount
        ? `<s>${full.toLocaleString('ru')} ₽</s>`
        : `<span>${full.toLocaleString('ru')} ₽</span>`;
      rows.push(`<span class="exam-price-label">${retailLabel} —</span><span class="exam-price-value retail">${retailValue}</span>`);
    }
    if (showDiscount) {
      rows.push(`<span class="exam-price-label discount">${discountLabel} —</span><span class="exam-price-value discount"><b>${offer.toLocaleString('ru')} ₽</b></span>`);
    }
  } else if (showRetail) {
    rows.push(`<span class="exam-price-line"><span>${retailLabel} —</span><b>${visiblePrice.toLocaleString('ru')} ₽</b></span>`);
  }
  return rows.length
    ? `<div class="exam-pricing ${discounted ? 'discounted' : ''}">${rows.join('')}</div>`
    : '';
}

function sortExaminationsForUser(tests, recommended, featuredIds = [], genderIncompatible = new Set()) {
  const featuredOrder = new Map(featuredIds.map((id, index) => [id, index]));
  return [...tests].sort((left, right) => {
    const genderOrder = Number(genderIncompatible.has(left.id)) - Number(genderIncompatible.has(right.id));
    if (genderOrder) return genderOrder;
    const leftFeatured = featuredOrder.has(left.id);
    const rightFeatured = featuredOrder.has(right.id);
    if (leftFeatured !== rightFeatured) return rightFeatured - leftFeatured;
    if (leftFeatured && rightFeatured) return featuredOrder.get(left.id) - featuredOrder.get(right.id);
    const recommendationOrder = Number(recommended.has(right.id)) - Number(recommended.has(left.id));
    if (recommendationOrder) return recommendationOrder;
    const priceOrder = examinationEffectivePrice(left) - examinationEffectivePrice(right);
    if (priceOrder) return priceOrder;
    return String(left.name || '').localeCompare(String(right.name || ''), 'ru');
  });
}

function renderExamCatalogInfo() {
  trackOnboardingScreen('exam_catalog');
  setOnboardingMeta('Описание чек-апов', 76);
  const recommended = new Set(state.onboarding?.recommended_test_ids || []);
  const genderIncompatible = new Set(state.onboarding?.gender_incompatible_test_ids || []);
  const tests = sortExaminationsForUser(
    state.onboarding?.tests || [], recommended, state.onboarding?.featured_test_ids || [], genderIncompatible,
  );
  const cards = tests.map(test => `
    <article class="exam-info-card">
      ${genderIncompatible.has(test.id) ? '<small class="gender-alternative-badge">Можно посоветовать близким</small>' : ''}
      <header><strong>${escapeHtml(test.name)}</strong>${examinationPriceMarkup(test, recommended.has(test.id))}</header>
      <p><span>Кому подходит</span>${escapeHtml(EXAMINATION_AUDIENCES[test.id] || test.description || 'Тем, кто хочет получить больше информации о состоянии здоровья.')}</p>
      <p><span>Для чего</span>${escapeHtml(test.description || 'Для дополнительной оценки показателей здоровья.')}</p>
      <p class="exam-info-includes"><span>Что входит</span>${escapeHtml(test.includes || 'Состав уточняется')}</p>
    </article>`).join('');
  $('#onboardingContent').innerHTML = `
    <div class="exam-info-screen">
      <span class="onboarding-kicker">Доступные чек-апы</span>
      <h1>Что можно проверить</h1>
      <p class="onboarding-lead">Краткое описание поможет сориентироваться. Необходимость обследований и интерпретацию результатов лучше обсуждать с врачом.</p>
      <div class="exam-info-list">${cards}</div>
      <div class="exam-info-actions"><button type="button" class="onboarding-next" data-onboarding-action="start-exams">Выбрать анализы</button><button type="button" class="onboarding-back" data-onboarding-action="close-exam-catalog-info">Вернуться к вопросу</button></div>
    </div>`;
}

const EXAM_RESULTS_PREVIEW_INTERPRETATION = `
### 1. Короткий общий вывод

Уровень **СА 125 находится в пределах референса лаборатории**. По представленному результату срочных отклонений нет.

### 2. Что в пределах референсов

- **СА 125 — 10,20 Ед/мл**
- Референс лаборатории: **< 34,53 Ед/мл**

Показатель не повышен.

### 3. Отклонения и их возможное значение

Отклонений в документе не выявлено. Возраст 42 года и женский пол важны для контекста применения СА 125. Расчётный ИМТ — **23,7 кг/м²**, что не меняет интерпретацию этого результата.

### 4. Связи и ограничения интерпретации

СА 125 — неспецифический маркер. Его обычно оценивают вместе с жалобами, осмотром, УЗИ и динамикой предыдущих результатов. Нормальный СА 125 сам по себе **не исключает заболевания яичников и не используется как самостоятельное подтверждение отсутствия онкологического процесса**. Анализ также не является универсальным скринингом рака яичников у женщин без симптомов и факторов высокого риска.

В документе представлен только один показатель. Сведений о причине назначения, беременности, менструальном цикле, гинекологических заболеваниях, лекарствах и предыдущих значениях нет, поэтому оценить клинический контекст и динамику невозможно.

### 5. Что обсудить со специалистом и когда

- Если анализ был назначен профилактически и жалоб нет, результат можно обсудить с врачом **в плановом порядке**; сам по себе он не требует срочных действий.
- Если СА 125 исследовали из-за образования по УЗИ, стойкого вздутия или увеличения живота, тазовой боли, необычных кровянистых выделений либо для наблюдения за уже известным заболеванием, необходимо продолжить обследование по плану гинеколога: нормальный маркер его не отменяет.
- Срочного обращения именно из-за данного лабораторного значения не требуется.
`.trim();

function renderExamResultsPreview() {
  trackEvent('exam_results_preview_viewed', {screen:examSelectionAnalyticsScreen()});
  trackOnboardingScreen('exam_results_preview');
  setOnboardingMeta('После результатов', 80);
  $('#onboardingContent').innerHTML = `
    <div class="exam-results-preview">
      <button type="button" class="exam-results-preview-back" data-onboarding-action="close-results-preview">← Вернуться к обследованиям</button>
      <span class="onboarding-kicker">После получения результатов</span>
      <h1>Всё необходимое — в личном кабинете</h1>
      <p class="onboarding-lead">Здесь появятся оригиналы анализов, понятная ИИ-расшифровка и возможность бесплатно передать документы специалисту.</p>
      <section class="exam-results-sample" aria-label="Пример результатов анализов">
        <header><span aria-hidden="true">▤</span><div><strong>Оригинальный результат анализов</strong><small>Один общий пример документа для всех пользователей</small></div><b>PDF</b></header>
        <div class="exam-results-document-preview">
          <div><i>▤</i><span><strong>Документ лаборатории</strong><small>Так выглядит оригинальный файл с результатами</small></span></div>
          <a href="/static/example-lab-result.pdf" target="_blank" rel="noopener noreferrer">Открыть пример документа →</a>
        </div>
      </section>
      <section class="exam-results-ai-preview">
        <span class="exam-results-section-label">Реальная ИИ-расшифровка этого документа</span>
        <small class="exam-results-preview-context">Для примера использована демонстрационная анкета: женщина, 42 года, рост 168 см, вес 67 кг.</small>
        ${labInterpretationMarkup(EXAM_RESULTS_PREVIEW_INTERPRETATION, {document_id:'sample'})}
      </section>
      <section class="exam-results-specialist-preview">
        <div><span aria-hidden="true">♙</span><div><strong>Проверка медицинским специалистом</strong><p>После появления ваших результатов их можно бесплатно передать специалисту. Ответ придёт в этот же чат.</p></div></div>
        <button type="button" data-onboarding-action="preview-specialist-analysis">Получить расшифровку специалиста</button>
        <p class="exam-results-specialist-status hidden" id="examResultsSpecialistStatus" role="status">Эта возможность откроется после привязки пробирки и появления ваших результатов.</p>
      </section>
      <button type="button" class="exam-results-preview-bottom-back" data-onboarding-action="close-results-preview">← Вернуться к выбору обследований</button>
    </div>`;
  $('#onboarding').scrollTop = 0;
}

const EXAMINATION_UPGRADE_PAIRS = {
  fatigue_basic:'fatigue_extended',
  weight_basic:'weight_extended',
  liver_basic:'liver_extended',
};
const EXAMINATION_BASIC_BY_EXTENDED = Object.fromEntries(
  Object.entries(EXAMINATION_UPGRADE_PAIRS).map(([basicId, extendedId]) => [extendedId, basicId]),
);

function normalizeSelectedTestPairs() {
  Object.entries(EXAMINATION_UPGRADE_PAIRS).forEach(([basicId, extendedId]) => {
    if (state.selectedTests.has(extendedId)) state.selectedTests.delete(basicId);
  });
}

function selectExamination(id) {
  const extendedId = EXAMINATION_UPGRADE_PAIRS[id];
  if (extendedId && state.selectedTests.has(extendedId)) return { changed:false, removing:false };
  const removing = state.selectedTests.has(id);
  if (removing) state.selectedTests.delete(id);
  else {
    const basicId = EXAMINATION_BASIC_BY_EXTENDED[id];
    if (basicId) state.selectedTests.delete(basicId);
    state.selectedTests.add(id);
  }
  return { changed:true, removing };
}

function examSelectionAnalyticsScreen() {
  if (state.healthPassportCheckupMetric2) return 'health_passport_checkups';
  return state.onboarding?.questionnaire_skipped
    ? 'exam_selection_no_questionnaire'
    : 'exam_selection';
}

function marketerOfferActive() {
  return isMarketerFunnel()
    && onboardingAnalyticsContext() === 'onboarding'
    && !state.onboarding?.questionnaire_skipped
    && !state.returnToChatAfterExaminations;
}

function marketerOfferTexts() {
  return state.publicConfig?.marketer_examination_texts || {};
}

function offerTemplate(value, replacements = {}) {
  let result = String(value || '');
  Object.entries(replacements).forEach(([key,replacement]) => {
    result = result.replaceAll(`{${key}}`, String(replacement));
  });
  return result;
}

function marketerResultContext() {
  const texts = marketerOfferTexts();
  const source = state.onboarding?.marketer_result || {};
  const matched = (source.matched_rule_ids || []).map(Number).filter(Number.isFinite);
  const configuredPriority = String(texts.result_signal_priority || '1,2,3,4,5,6,7,8,9,10')
    .split(',').map(value => Number(value.trim())).filter(value => value >= 1 && value <= 10);
  const priority = [...new Set([...configuredPriority,...matched])];
  const ordered = matched.slice().sort((left,right) => priority.indexOf(left) - priority.indexOf(right));
  const explanationRuleIds = ordered.slice(0,2);
  const parseCsv = value => String(value || '').split(',').map(item => item.trim()).filter(Boolean);
  const parseRow = id => {
    const [label = '',subtitle = '',phrase = ''] = String(texts[`result_row_${id}`] || '').split('|').map(item => item.trim());
    return {id,label,subtitle,phrase:phrase || label.toLowerCase()};
  };
  const uniqueRows = ids => [...new Set(ids)].map(parseRow).filter(row => row.label);
  const medicalRows = uniqueRows(explanationRuleIds.flatMap(ruleId => parseCsv(texts[`result_rule_${ruleId}_medical_rows`])));
  let additionalRows = uniqueRows(explanationRuleIds.flatMap(ruleId => parseCsv(texts[`result_rule_${ruleId}_additional_rows`])));
  if (explanationRuleIds.includes(9) && !additionalRows.length) {
    additionalRows = (source.rule_check_lines?.['9'] || []).map((value,index) => ({
      id:`R9-${index}`,label:String(value || '').trim(),subtitle:'',phrase:String(value || '').trim().toLowerCase(),
    })).filter(row => row.label);
  }
  const packageLists = explanationRuleIds.map(ruleId => {
    const configured = parseCsv(texts[`result_rule_${ruleId}_packages`]);
    const values = configured.includes('dynamic') || !configured.length
      ? (source.rule_test_ids?.[String(ruleId)] || [])
      : configured;
    return values.filter(testId => !['ca125','ca153','ca199'].includes(testId));
  });
  const packageOrder = packageLists.length > 1
    ? [packageLists[0][0],packageLists[1][0],...packageLists[0].slice(1),...packageLists[1].slice(1)]
    : (packageLists[0] || []);
  const byId = new Map((state.onboarding?.tests || []).map(test => [test.id,test]));
  const indicators = testId => new Set(String(byId.get(testId)?.includes || '')
    .split(/[,;\n]/).map(item => item.trim().toLowerCase().replace(/[«»"'.]/g,'')).filter(Boolean));
  const packageIds = [];
  packageOrder.filter((testId,index,list) => testId && list.indexOf(testId) === index).forEach(testId => {
    const candidate = indicators(testId);
    const covered = candidate.size && packageIds.some(previousId => {
      const previous = indicators(previousId);
      return [...candidate].every(item => previous.has(item));
    });
    if (!covered && packageIds.length < 3) packageIds.push(testId);
  });
  const joinPhrases = rows => {
    const values = rows.map(row => row.phrase).filter(Boolean);
    if (values.length < 2) return values[0] || '';
    return `${values.slice(0,-1).join(', ')} и ${values.at(-1)}`;
  };
  const gapText = explanationRuleIds.length === 1
    ? String(texts[`result_rule_${explanationRuleIds[0]}_gap`] || '')
    : offerTemplate(
        medicalRows.length ? texts.result_two_signal_gap_with_medical : texts.result_two_signal_gap_without_medical,
        {medical:joinPhrases(medicalRows),additional:joinPhrases(additionalRows)},
      );
  const recommendations = explanationRuleIds.map(ruleId => ({
    ruleId,
    title:texts[`result_rule_${ruleId}_title`] || '',
    reason:texts[`result_rule_${ruleId}_reason`] || '',
    ending:texts[`result_rule_${ruleId}_ending`] || '',
  }));
  return {matched,explanationRuleIds,packageIds,medicalRows,additionalRows,gapText,recommendations};
}

function marketerResultRowMarkup(row, additional = false) {
  return `<li><span class="${additional ? 'additional' : 'included'}">${additional ? '+' : '✓'}</span><b>${escapeHtml(row.label || '')}</b>${row.subtitle && row.subtitle !== '—' ? `<small>${escapeHtml(row.subtitle)}</small>` : ''}</li>`;
}

function setupMarketerResultObserver() {
  state.marketerResultObserver?.disconnect?.();
  const main = $('#marketerResultMainCta');
  const sticky = $('#marketerResultStickyCta');
  if (!main || !sticky || !('IntersectionObserver' in window)) return;
  state.marketerResultObserver = new IntersectionObserver(entries => {
    sticky.classList.toggle('hidden',entries.some(entry => entry.isIntersecting));
  },{threshold:.2});
  state.marketerResultObserver.observe(main);
}

function renderMarketerQuestionnaireResult() {
  const texts = marketerOfferTexts();
  const context = marketerResultContext();
  const name = String(state.profile?.preferred_name || '').trim();
  const title = name
    ? offerTemplate(texts.result_title_template || '{имя}, вот что показали ваши ответы',{имя:name})
    : (texts.result_title_without_name || 'Вот что показали ваши ответы');
  const prevention = context.explanationRuleIds.length === 1 && context.explanationRuleIds[0] === 10;
  const recommendationItems = context.recommendations.map(item => `<article class="marketer-recommendation-item"><span aria-hidden="true">→</span><div><h2>${escapeHtml(item.title)}</h2><p>${escapeHtml(item.reason)}</p><strong>${escapeHtml(item.ending)}</strong></div></article>`).join('');
  const totalRows = context.medicalRows.length + context.additionalRows.length;
  const segments = Array.from({length:Math.max(1,totalRows)},(_,index) => `<i class="${index < context.medicalRows.length ? 'included' : 'additional'}"></i>`).join('');
  trackOnboardingScreen('questionnaire_results');
  setOnboardingMeta('Рекомендации',100);
  $('#onboardingContent').innerHTML = `<div class="marketer-result-screen">
    <small class="marketer-result-progress">${escapeHtml(texts.result_progress_label || '')}</small>
    <h1>${escapeHtml(title)}</h1>
    <p class="marketer-result-bridge">${escapeHtml(texts.result_bridge || '')}</p>
    <section class="marketer-result-recommendations">${recommendationItems}<aside><b>✓</b><div><h2>${escapeHtml(texts.result_help_title || '')}</h2><p>${escapeHtml(texts.result_help_body || '')}</p></div></aside><small class="marketer-result-doctor"><i>${escapeHtml(texts.result_doctor_initials || 'ТВ')}</i>${escapeHtml(texts.result_doctor_signature || '')}</small></section>
    <section class="marketer-result-comparison">
      <h2>${escapeHtml(prevention ? texts.result_prevention_checks_title : texts.result_checks_title)}</h2>
      <h3>${escapeHtml(texts.result_comparison_title || '')}</h3>
      <div class="marketer-coverage"><strong>${escapeHtml(offerTemplate(texts.result_coverage_template || 'Медосмотр проверит {n} из {m}',{n:context.medicalRows.length,m:totalRows}))}</strong><span>${segments}</span></div>
      ${context.medicalRows.length ? `<h4>${escapeHtml(texts.result_standard_title || '')}</h4><ul>${context.medicalRows.map(row => marketerResultRowMarkup(row,false)).join('')}</ul>` : `<p class="marketer-no-medical">${escapeHtml(texts.result_no_medical_title || '')}</p>`}
      <h4>${escapeHtml(texts.result_additional_title || '')}</h4><ul>${context.additionalRows.map(row => marketerResultRowMarkup(row,true)).join('')}</ul>
      <p class="marketer-result-gap">${escapeHtml(context.gapText || '')}</p>
    </section>
    <section class="marketer-result-decision"><h2>${escapeHtml(texts.result_decision_title || '')}</h2><p>${escapeHtml(texts.result_decision_body || '')}</p><small><span>🔒</span>${escapeHtml(texts.result_privacy || '')}</small></section>
    <p class="marketer-result-callout">${escapeHtml(texts.result_callout || '')}</p>
    <button id="marketerResultMainCta" type="button" class="marketer-primary-cta" data-onboarding-action="marketer-result-continue">${escapeHtml(texts.result_primary_cta || 'Выбрать анализы')}</button>
    <button type="button" class="marketer-decline-link" data-onboarding-action="marketer-result-decline">${escapeHtml(texts.result_decline_link || '')}</button>
    <p class="marketer-fine-print">${escapeHtml(texts.result_disclaimer || '')}</p>
    <button id="marketerResultStickyCta" type="button" class="marketer-sticky-cta" data-onboarding-action="marketer-result-continue">${escapeHtml(texts.result_primary_cta || 'Выбрать анализы')}</button>
  </div>`;
  requestAnimationFrame(setupMarketerResultObserver);
}

function examinationOnlinePrice(test) {
  const value = Number(test?.online_price);
  if (Number.isFinite(value)) return Math.max(0,value);
  return Math.max(0,Math.round(examinationEffectivePrice(test) * .9));
}

function selectedOfferTotals() {
  const selected = (state.onboarding?.tests || []).filter(test => state.selectedTests.has(test.id));
  const full = selected.reduce((sum,test) => sum + examinationEffectivePrice(test),0);
  const online = selected.reduce((sum,test) => sum + examinationOnlinePrice(test),0);
  return {selected,full,online,discount:Math.max(0,full-online)};
}

function offerMetrikaDetails(extra = {}) {
  const profile = state.profile || state.onboarding?.profile || {};
  const age = Number(profile.age || 0);
  const ageGroup = age >= 55 ? '55+' : age >= 45 ? '45-54' : age >= 35 ? '35-44' : age >= 25 ? '25-34' : '18-24';
  const notes = String(profile.notes || '').trim().toLowerCase();
  const complaints = notes && !['нет','нет жалоб','жалоб нет','не беспокоит','ничего'].includes(notes) ? 'yes' : 'no';
  return {
    variant:String(state.publicConfig?.experiment?.variant || ''),
    marketer_variant:String(state.publicConfig?.experiment?.marketer_variant || ''),
    sex:String(profile.sex || ''),
    age_group:ageGroup,
    pressure:String(profile.blood_pressure || ''),
    sugar:String(profile.blood_sugar || ''),
    smoking:String(profile.smoking || ''),
    complaints,
    is_test:Boolean(state.publicConfig?.is_test),
    ...extra,
  };
}

function sendOfferGoal(goal, extra = {}) {
  if (!hasDedicatedMarketerMetrika() || onboardingAnalyticsContext() !== 'onboarding') return;
  window.consiliumMetrikaGoal?.(goal, offerMetrikaDetails(extra));
}

function trackOfferViewGoal() {
  if (state.offerViewGoalTracked) return;
  state.offerViewGoalTracked = true;
  const context = state.onboarding?.marketer_offer || {};
  const primary = context.primary_test_id || state.onboarding?.featured_test_ids?.[0]
    || state.onboarding?.recommended_test_ids?.[0] || '';
  const details = offerMetrikaDetails({
    recommended_package:primary,
    rule_id:isMarketerFunnel() ? String(context.rule_id || '') : '',
  });
  sendOfferGoal('offer_view', details);
  if (!state.metrikaVisitParamsSent) {
    state.metrikaVisitParamsSent = true;
    window.consiliumMetrikaParams?.(details);
  }
}

function marketerPersonalText() {
  const texts = marketerOfferTexts();
  const ruleId = Number(state.onboarding?.marketer_offer?.rule_id || 10);
  const template = String(texts[`personal_rule_${ruleId}`] || texts.personal_rule_10 || '');
  const name = String(state.profile?.preferred_name || '').trim();
  let result = template.replaceAll('{имя}, ', name ? `${name}, ` : '').replaceAll('{имя}',name);
  result = result.trim();
  return result ? result.charAt(0).toUpperCase() + result.slice(1) : '';
}

function marketerPriceMarkup(test) {
  const full = examinationEffectivePrice(test);
  const online = examinationOnlinePrice(test);
  const caption = offerTemplate(marketerOfferTexts().price_caption_template || 'При оплате онлайн',{
    online:online.toLocaleString('ru-RU'),full:full.toLocaleString('ru-RU'),
  });
  return `<span class="marketer-price"><span><s>${full.toLocaleString('ru-RU')} ₽</s><b>${online.toLocaleString('ru-RU')} ₽</b></span><small>${escapeHtml(caption)}</small></span>`;
}

function marketerOfferCard(test, {primary = false, visible = false, recommended = false} = {}) {
  const selected = state.selectedTests.has(test.id);
  const expanded = primary || selected || state.marketerExpandedTests.has(test.id);
  const extendedId = EXAMINATION_UPGRADE_PAIRS[test.id];
  const disabled = Boolean(extendedId && state.selectedTests.has(extendedId));
  const indicators = String(test.includes || '').split(',').map(item => item.trim()).filter(Boolean).slice(0,3);
  return `<label class="marketer-package-card${primary ? ' primary' : ''}${expanded ? ' expanded' : ' compact'}${selected ? ' selected' : ''}${disabled ? ' disabled-by-upgrade' : ''}${visible ? ' recommended-extra' : ''}" data-test-card="${escapeAttr(test.id)}" ${disabled ? 'aria-disabled="true"' : ''}>
    <input type="checkbox" ${selected ? 'checked' : ''} ${disabled ? 'disabled' : ''}>
    <span class="marketer-package-check">✓</span>
    ${primary || recommended ? `<small class="marketer-recommended-badge">${escapeHtml(marketerOfferTexts().recommended_badge || 'Рекомендуем по вашим ответам')}</small>` : ''}
    <span class="marketer-package-heading"><strong>${escapeHtml(test.name)}</strong>${marketerPriceMarkup(test)}</span>
    ${expanded ? `<span class="marketer-package-details"><small>${escapeHtml(test.description || '')}</small>${indicators.length ? `<em>${indicators.map(item => `<i>${escapeHtml(item)}</i>`).join('')}</em>` : `<em>${escapeHtml(test.includes || '')}</em>`}</span>` : `<span class="marketer-package-add">${escapeHtml(marketerOfferTexts().package_add_label || '+ добавить')}</span>`}
  </label>`;
}

function marketerOfferCardC(test, {primary = false, recommended = false} = {}) {
  const selected = state.selectedTests.has(test.id);
  const expanded = primary || selected || state.marketerExpandedTests.has(test.id);
  const extendedId = EXAMINATION_UPGRADE_PAIRS[test.id];
  const disabled = Boolean(extendedId && state.selectedTests.has(extendedId));
  const indicators = String(test.includes || '').split(',').map(item => item.trim()).filter(Boolean);
  return `<article class="marketer-package-card marketer-package-card-c${primary ? ' primary' : ''}${expanded ? ' expanded' : ' compact'}${selected ? ' selected' : ''}${disabled ? ' disabled-by-upgrade' : ''}" ${disabled ? 'aria-disabled="true"' : ''}>
    <label class="marketer-package-toggle" data-test-card="${escapeAttr(test.id)}" aria-label="${selected ? 'Убрать' : 'Выбрать'} ${escapeAttr(test.name)}">
      <input type="checkbox" ${selected ? 'checked' : ''} ${disabled ? 'disabled' : ''}>
      <span class="marketer-package-check">✓</span>
    </label>
    ${primary || recommended ? `<small class="marketer-recommended-badge">${escapeHtml(marketerOfferTexts().recommended_badge || 'Рекомендуем по вашим ответам')}</small>` : ''}
    <button type="button" class="marketer-package-heading" data-onboarding-action="toggle-marketer-card" data-test-id="${escapeAttr(test.id)}" aria-expanded="${expanded}"><strong>${escapeHtml(test.name)}</strong>${marketerPriceMarkup(test)}</button>
    ${expanded ? `<span class="marketer-package-details"><small>${escapeHtml(test.description || '')}</small>${indicators.length ? `<em>${indicators.map(item => `<i>${escapeHtml(item)}</i>`).join('')}</em>` : `<em>${escapeHtml(test.includes || '')}</em>`}</span>` : `<small class="marketer-package-composition">${escapeHtml(test.includes || '')}</small>`}
  </article>`;
}

function marketerSelectionPersonalText(context) {
  const texts = marketerOfferTexts();
  const name = String(state.profile?.preferred_name || '').trim();
  return name
    ? offerTemplate(texts.selection_personal_template || '{имя}, мы отметили анализы по вашим рекомендациям',{имя:name})
    : (texts.selection_personal_without_name || 'Мы отметили анализы по вашим рекомендациям');
}

function setupMarketerOfferObserver() {
  state.marketerOfferObserver?.disconnect?.();
  const main = $('#marketerOfferMainCta');
  const sticky = $('#marketerOfferStickyCta');
  if (!main || !sticky) return;
  const fitSingleLine = button => {
    if (!button?.clientWidth) return;
    button.style.fontSize = '';
    let size = Number.parseFloat(getComputedStyle(button).fontSize) || 16;
    while (button.scrollWidth > button.clientWidth && size > 8) {
      size -= .5;
      button.style.fontSize = `${size}px`;
    }
  };
  fitSingleLine(main);
  if (!('IntersectionObserver' in window)) return;
  state.marketerOfferObserver = new IntersectionObserver(entries => {
    const hidden = entries.some(entry => entry.isIntersecting);
    sticky.classList.toggle('hidden',hidden);
    if (!hidden) requestAnimationFrame(() => fitSingleLine(sticky));
  },{threshold:.15});
  state.marketerOfferObserver.observe(main);
}

function renderMarketerExamSelection(scrollPosition = null) {
  normalizeSelectedTestPairs();
  const texts = marketerOfferTexts();
  setOnboardingMeta(texts.stage_label || 'Обследования',100);
  const genderIncompatible = new Set(state.onboarding?.gender_incompatible_test_ids || []);
  const tests = (state.onboarding?.tests || []).filter(test => !genderIncompatible.has(test.id));
  genderIncompatible.forEach(id => state.selectedTests.delete(id));
  const byId = new Map(tests.map(test => [test.id,test]));
  const variantC = isMarketerVariantC();
  const resultContext = marketerResultContext();
  const context = variantC ? {} : (state.onboarding?.marketer_offer || {});
  const configuredScenarioIds = variantC
    ? resultContext.packageIds
    : (context.recommended_test_ids || context.visible_recommended_test_ids || []);
  const scenarioIds = configuredScenarioIds.filter(id => byId.has(id));
  const scenarioSet = new Set(scenarioIds);
  const scenarioOrder = new Map(scenarioIds.map((id,index) => [id,index]));
  const visibleIds = (variantC ? scenarioIds : (context.visible_recommended_test_ids || state.onboarding?.featured_test_ids || [])).filter(id => byId.has(id));
  const primaryId = context.primary_test_id || visibleIds[0] || tests[0]?.id || '';
  if (!state.marketerOfferInitialized) {
    state.marketerOfferInitialized = true;
    if (variantC) {
      scenarioIds.forEach(id => state.selectedTests.add(id));
      normalizeSelectedTestPairs();
    } else if (!state.selectedTests.size && primaryId) {
      state.selectedTests.add(primaryId);
    }
  }
  const primary = byId.get(primaryId);
  const recommendedExtras = visibleIds.filter(id => id !== primaryId).slice(0,2).map(id => byId.get(id)).filter(Boolean);
  const usedIds = new Set([primaryId,...recommendedExtras.map(test => test.id)]);
  const rest = tests.filter(test => !usedIds.has(test.id)).sort((left,right) => {
    const leftOrder = scenarioOrder.has(left.id) ? scenarioOrder.get(left.id) : Number.MAX_SAFE_INTEGER;
    const rightOrder = scenarioOrder.has(right.id) ? scenarioOrder.get(right.id) : Number.MAX_SAFE_INTEGER;
    return leftOrder - rightOrder
      || examinationEffectivePrice(right) - examinationEffectivePrice(left)
      || String(left.name || '').localeCompare(String(right.name || ''),'ru');
  });
  const totals = selectedOfferTotals();
  const hasSelection = totals.selected.length > 0;
  const amount = totals.online.toLocaleString('ru-RU');
  const mainLabel = hasSelection
    ? offerTemplate(texts.primary_cta_template || 'Добавить к медосмотру — {amount} ₽',{amount})
    : (texts.empty_cta || 'Продолжить без обследований');
  const mainAction = hasSelection ? 'continue-payment' : 'review-exam-skip';
  const mainButton = `<button id="marketerOfferMainCta" type="button" class="marketer-primary-cta${hasSelection ? '' : ' empty'}" data-onboarding-action="${mainAction}"${hasSelection ? '' : ' data-decline-source="button"'}>${escapeHtml(mainLabel)}</button>`;
  const stickyButton = `<button id="marketerOfferStickyCta" type="button" class="marketer-sticky-cta${hasSelection ? '' : ' empty'}" data-onboarding-action="${mainAction}"${hasSelection ? '' : ' data-decline-source="button"'}>${escapeHtml(mainLabel)}</button>`;
  const totalText = offerTemplate(texts.total_template || 'Выбрано: {count} · {amount} ₽ (экономия {discount} ₽',{
    count:totals.selected.length,amount,discount:totals.discount.toLocaleString('ru-RU'),
  });
  const finePrint = offerTemplate(texts.fine_print_template || '',{days:Number(texts.result_days || 14)});
  const renderCard = variantC ? marketerOfferCardC : marketerOfferCard;
  const otherCards = recommendedExtras.map(test => renderCard(test,{visible:true,recommended:true})).join('');
  const restCards = rest.map(test => renderCard(test,{recommended:scenarioSet.has(test.id)})).join('');
  $('#onboardingContent').innerHTML = `<div class="marketer-offer-screen">
    ${variantC ? `<small class="marketer-offer-progress-label">${escapeHtml(texts.selection_title || 'Анализы к медосмотру')}</small>` : `<small class="marketer-offer-progress-label">${escapeHtml(texts.progress_label || 'Шаг 20 из 20 · последний шаг')}</small><h1>${escapeHtml(texts.headline || '')}</h1>`}
    <p class="marketer-personal-copy">${escapeHtml(variantC ? marketerSelectionPersonalText(resultContext) : marketerPersonalText())}</p>
    ${variantC ? '' : `<p class="marketer-zero-effort"><span aria-hidden="true">🩸</span>${escapeHtml(texts.zero_effort || '')}</p>`}
    ${primary ? renderCard(primary,{primary:true}) : ''}
    ${otherCards ? `<section class="marketer-recommended-extras">${otherCards}</section>` : ''}
    ${rest.length ? `<section class="marketer-all-packages"><button type="button" data-onboarding-action="toggle-marketer-all" aria-expanded="${state.marketerAllPackagesExpanded}"><span>${escapeHtml(state.marketerAllPackagesExpanded ? texts.hide_all_packages : texts.show_all_packages)}</span><b>${state.marketerAllPackagesExpanded ? '−' : '+'}</b></button>${state.marketerAllPackagesExpanded ? `<div class="marketer-all-package-list"><h2>${escapeHtml(texts.all_packages_title || '')}</h2>${restCards}</div>` : ''}</section>` : ''}
    <section class="marketer-benefits"><ul><li>✓ <span>${escapeHtml(texts.benefit_results || '')}</span></li><li>✓ <span>${escapeHtml(texts.benefit_doctor || '')}</span></li><li>✓ <span>${escapeHtml(texts.benefit_visit || '')}</span></li></ul><button type="button" data-onboarding-action="open-results-preview">${escapeHtml(texts.benefits_link || '')}</button></section>
    <div class="marketer-offer-total"><strong>${escapeHtml(totalText)}</strong><small>${escapeHtml(texts.discount_note || '')}</small></div>
    ${!hasSelection ? `<p class="marketer-empty-warning">${escapeHtml(texts.empty_warning || '')}</p>` : ''}
    <div class="marketer-offer-actions"><button type="button" class="onboarding-back" data-onboarding-action="${variantC ? 'marketer-result-back' : 'exam-offer'}">Назад</button>${mainButton}</div>
    ${hasSelection ? `<button type="button" class="marketer-decline-link" data-onboarding-action="review-exam-skip" data-decline-source="link">${escapeHtml(texts.decline_link || '')}</button>` : ''}
    <p class="marketer-fine-print">${escapeHtml(finePrint)}</p>
    ${stickyButton}
  </div>`;
  if (scrollPosition) {
    $('#onboarding').scrollTop = scrollPosition.onboarding || 0;
    requestAnimationFrame(() => { $('#onboarding').scrollTop = scrollPosition.onboarding || 0; });
  }
  requestAnimationFrame(setupMarketerOfferObserver);
}

function renderExamSelection(scrollPosition = null) {
  trackOnboardingScreen(examSelectionAnalyticsScreen());
  trackOfferViewGoal();
  if (marketerOfferActive()) {
    renderMarketerExamSelection(scrollPosition);
    return;
  }
  normalizeSelectedTestPairs();
  setOnboardingMeta('Обследования', 80);
  const recommended = new Set(state.onboarding.recommended_test_ids || []);
  const genderIncompatible = new Set(state.onboarding.gender_incompatible_test_ids || []);
  const sortedTests = sortExaminationsForUser(
    state.onboarding.tests, recommended, state.onboarding.featured_test_ids || [], genderIncompatible,
  );
  const cards = sortedTests.map(test => {
    const selected = state.selectedTests.has(test.id);
    const extendedId = EXAMINATION_UPGRADE_PAIRS[test.id];
    const disabled = Boolean(extendedId && state.selectedTests.has(extendedId));
    const extended = extendedId
      ? state.onboarding.tests.find(item => item.id === extendedId)
      : null;
    const disabledNote = disabled
      ? `<small class="exam-upgrade-note">Уже входит в «${escapeHtml(extended?.name || 'Расширенный комплекс')}»</small>`
      : '';
    return `<label class="exam-card ${selected ? 'selected' : ''} ${disabled ? 'disabled-by-upgrade' : ''}" data-test-card="${test.id}" ${disabled ? 'aria-disabled="true"' : ''}><input type="checkbox" ${selected ? 'checked' : ''} ${disabled ? 'disabled' : ''}><span class="exam-check">✓</span>${recommended.has(test.id) ? '<small class="recommended-badge">Актуально для вас</small>' : ''}${genderIncompatible.has(test.id) ? '<small class="gender-alternative-badge">Можно посоветовать близким</small>' : ''}<span class="exam-card-top"><strong>${escapeHtml(test.name)}</strong>${marketerPriceMarkup(test)}</span><small>${escapeHtml(test.description)}</small><em>${escapeHtml(test.includes)}</em>${disabledNote}</label>`;
  }).join('');
  const totals = selectedOfferTotals();
  const copy = state.onboarding.examination_recommendation_copy || {};
  const questionnaireSkipped = Boolean(state.onboarding.questionnaire_skipped);
  const reminderSelection = preExamReminderActive();
  const repeatedSelection = Boolean(state.returnToChatAfterExaminations);
  const selectionHeader = repeatedSelection
    ? `<span class="onboarding-kicker">Ваши обследования</span><h1>Выберите чекапы</h1><p class="onboarding-lead">Проверьте выбор и при необходимости измените его. Рекомендованные варианты уже отмечены.</p>`
    : questionnaireSkipped
    ? `<span class="onboarding-kicker">Дополнительные услуги</span><h1>Выберите дополнительные обследования</h1><p class="onboarding-lead">Анкета не заполнена, поэтому подбор не персонализирован. Выберите нужные обследования из общего списка.</p>`
    : `<span class="onboarding-kicker">После анкеты</span><h1>${escapeHtml(copy.title || 'Дополнительные обследования для вас')}</h1><p class="onboarding-lead">${escapeHtml(copy.description || 'Рекомендации отмечены по ответам анкеты и не являются назначением.')}</p>`;
  const resultsBenefit = `<div class="exam-ai-note"><span aria-hidden="true">🩺</span><div><p><strong>После результатов — рекомендации медицинского ИИ и чат с врачом прямо в личном кабинете.</strong></p><button type="button" data-onboarding-action="open-results-preview">Что вы получите →</button></div></div>`;
  const selectionBenefits = repeatedSelection ? '' : questionnaireSkipped
    ? `<div class="exam-selection-benefits"><div class="exam-blood-note"><span aria-hidden="true">＋</span><p>Состав и стоимость указаны в каждой карточке. Вы можете выбрать один или несколько подходящих вариантов.</p></div>${resultsBenefit}</div>`
    : `<div class="exam-selection-benefits"><div class="exam-blood-note"><span aria-hidden="true">🩸</span><p>Во время медосмотра у вас в любом случае возьмут кровь на общий анализ — за счёт работодателя. Дополнительные чек-апы делаются из той же пробы, без нового укола.</p></div>${resultsBenefit}</div>`;
  const selectionActions = reminderSelection
    ? `<div class="onboarding-actions"><button type="button" class="onboarding-back" data-onboarding-action="close-pre-exam-reminder">Закрыть</button><button type="button" class="onboarding-next" data-onboarding-action="continue-payment" ${state.selectedTests.size ? '' : 'disabled'}>Далее</button></div>`
    : repeatedSelection
    ? `<div class="onboarding-actions"><button type="button" class="onboarding-next" data-onboarding-action="continue-payment" ${state.selectedTests.size ? '' : 'disabled'}>Далее</button></div><button type="button" class="exam-skip" data-onboarding-action="close-current-exams">Закрыть</button>`
    : `<div class="onboarding-actions"><button type="button" class="onboarding-back" data-onboarding-action="exam-offer">Назад</button><button type="button" class="onboarding-next" data-onboarding-action="continue-payment" ${state.selectedTests.size ? '' : 'disabled'}>Далее</button></div><button type="button" class="exam-skip" data-onboarding-action="review-exam-skip">Ничего не выбирать</button>`;
  const totalMarkup = `<div class="exam-total exam-total-online"><span>Выбрано: ${state.selectedTests.size}</span><span class="exam-total-prices"><span><s>${totals.full.toLocaleString('ru-RU')} ₽</s><strong>${totals.online.toLocaleString('ru-RU')} ₽</strong></span><small>При оплате онлайн · скидка 10 %</small></span></div>`;
  $('#onboardingContent').innerHTML = `${selectionHeader}${selectionBenefits}<div class="exam-list">${cards}</div>${totalMarkup}${selectionActions}`;
  if (scrollPosition) {
    const examList = $('#onboardingContent .exam-list');
    const onboarding = $('#onboarding');
    examList.scrollTop = scrollPosition.examList || 0;
    onboarding.scrollTop = scrollPosition.onboarding || 0;
    requestAnimationFrame(() => {
      examList.scrollTop = scrollPosition.examList || 0;
      onboarding.scrollTop = scrollPosition.onboarding || 0;
    });
  }
}

function renderExamSkipConfirmation() {
  trackEvent('examinations_objection_viewed', { screen:'examinations_skip' });
  trackOnboardingScreen('exam_objection');
  const primaryId = (isMarketerVariantC() ? marketerResultContext().packageIds[0] : '')
    || state.onboarding?.marketer_offer?.primary_test_id
    || state.onboarding?.featured_test_ids?.[0] || state.onboarding?.recommended_test_ids?.[0] || '';
  const primary = state.onboarding?.tests?.find(test => test.id === primaryId);
  if (marketerOfferActive() && primary) {
    const texts = marketerOfferTexts();
    state.marketerRetentionPackageId = primary.id;
    sendOfferGoal('retain_view',{package:primary.id});
    setOnboardingMeta(texts.stage_label || 'Обследования',100);
    const price = examinationOnlinePrice(primary).toLocaleString('ru-RU');
    const backLabel = offerTemplate(texts.retention_back_template || 'Вернуться и добавить «{package}» — {price} ₽',{
      package:primary.name,price,
    });
    $('#onboardingContent').innerHTML = `
      <div class="marketer-retention-screen">
        <span class="onboarding-kicker">${escapeHtml(texts.retention_kicker || '')}</span>
        <h1>${escapeHtml(texts.retention_title || '')}</h1>
        <div class="exam-objection-intro">
          <p>${escapeHtml(texts.retention_body_1 || '')}</p>
          <p>${escapeHtml(texts.retention_body_2 || '')}</p>
          <p>${escapeHtml(texts.retention_body_3 || '')}</p>
        </div>
        <ul class="marketer-retention-benefits">
          ${[1,2,3,4].map(index => `<li><span aria-hidden="true">✓</span><div><strong>${escapeHtml(texts[`retention_benefit_${index}_title`] || '')}</strong><small>${escapeHtml(texts[`retention_benefit_${index}_body`] || '')}</small></div></li>`).join('')}
        </ul>
        <p class="marketer-retention-voluntary">${escapeHtml(texts.retention_voluntary_note || '')}</p>
        <p class="marketer-retention-discount">${escapeHtml(texts.retention_discount_note || '')}</p>
        <button type="button" class="onboarding-next marketer-retention-back" data-onboarding-action="start-exams">${escapeHtml(backLabel)}</button>
        <button type="button" class="marketer-retention-decline" data-onboarding-action="confirm-skip-exams">${escapeHtml(texts.retention_decline || 'Всё равно отказаться')}</button>
      </div>`;
    return;
  }
  setOnboardingMeta('Обследования', 76);
  $('#onboardingContent').innerHTML = `
    <span class="onboarding-kicker">Перед тем как продолжить</span>
    <h1>После обследований вы получите больше, чем результаты</h1>
    <div class="exam-objection-intro">
      <p>Врач высшей категории <strong>Татьяна Витальевна</strong> подготовит подробную расшифровку сложных показателей.</p>
      <p>И самое главное — вы получите <strong>бесплатную консультацию</strong> по результатам.</p>
      <p>Всё будет доступно в этом сервисе — без очередей и доплат за расшифровку.</p>
    </div>
    <ul class="exam-benefits">
      <li><span>✓</span><div><strong>Ничего дополнительно делать не нужно</strong><small>Выберите обследования сейчас, а в день медосмотра сдайте всё вместе.</small></div></li>
      <li><span>✓</span><div><strong>Один визит вместо отдельной поездки</strong><small>Вы уже будете на осмотре — дополнительные анализы можно сдать за один раз.</small></div></li>
      <li><span>✓</span><div><strong>Бесплатная консультация специалиста</strong><small>После готовности дополнительных анализов врач высшей категории поможет разобраться в результатах.</small></div></li>
      <li><span>✓</span><div><strong>Не придётся записываться отдельно</strong><small>Если отложить обследования, позже могут потребоваться отдельная запись и поездка.</small></div></li>
    </ul>
    <p class="exam-benefits-note">Дополнительные обследования добровольны — окончательное решение остаётся за вами.</p>
    <div class="onboarding-actions skip-decision-actions"><button type="button" class="onboarding-next" data-onboarding-action="start-exams">Выбрать обследования</button><button type="button" class="exam-refuse" data-onboarding-action="confirm-skip-exams">Всё равно отказаться</button></div>`;
}

async function submitExamSelection(skip = false) {
  try {
    const submittedTotals = selectedOfferTotals();
    state.onboarding = await api('/api/onboarding/exams', { method:'POST', body:JSON.stringify({ selected_tests:skip ? [] : [...state.selectedTests] }) });
    window.consiliumMetrikaGoal?.('exam_selection_completed');
    if (skip) {
      window.consiliumMetrikaGoal?.('onboarding_completed');
      if (state.returnToChatAfterExaminations) return openMainApp({ skipIntro:true });
      renderExamSkipCompletion();
      return;
    }
    // Count Continue only after the server has accepted a non-empty selection.
    // Otherwise a failed request looks like a real transition in Metric 2.0.
    trackOnboardingAction('continue', examSelectionAnalyticsScreen());
    sendOfferGoal('offer_continue',{
      packages:submittedTotals.selected.map(test => test.id).join(','),
      amount:submittedTotals.online,
      discount:submittedTotals.discount,
    });
    renderPayment();
  } catch (error) { showOnboardingError(error.message); }
}

function selectedTestDetails() {
  return state.onboarding.tests.filter(test => state.onboarding.selected_tests.includes(test.id));
}

function renderCurrentExamSelectionSummary() {
  setOnboardingMeta('Обследования', 100);
  const selected = selectedTestDetails();
  const total = selected.reduce((sum,test) => sum + examinationEffectivePrice(test), 0);
  const paymentLabels = {
    paid_online:'Оплачено онлайн',
    pay_at_exam:'Оплата на медосмотре',
    demo_paid:'Оплачено',
    pending:'Способ оплаты ещё не выбран',
    skipped:'Обследования не выбраны',
  };
  const paymentLabel = paymentLabels[state.onboarding?.payment_status] || 'Статус оплаты не указан';
  const selection = selected.length
    ? `<div class="current-exams-list">${selected.map(test => `
        <article class="current-exam-item">
          <div><strong>${escapeHtml(test.name)}</strong><small>${escapeHtml(test.description || '')}</small></div>
          <b>${examinationEffectivePrice(test).toLocaleString('ru')} ₽</b>
        </article>`).join('')}</div>
       <div class="current-exams-total"><span>${escapeHtml(paymentLabel)}</span><strong>Итого: ${total.toLocaleString('ru')} ₽</strong></div>`
    : '<div class="current-exams-empty"><span aria-hidden="true">◫</span><strong>Дополнительные обследования пока не выбраны</strong><p>Вы можете выбрать подходящие наборы сейчас или вернуться к этому позже.</p></div>';
  $('#onboardingContent').innerHTML = `
    <div class="current-exams-summary">
      <span class="onboarding-kicker">Ваш выбор</span>
      <h1>${selected.length ? 'У вас выбраны обследования' : 'Ваши обследования'}</h1>
      <p class="onboarding-lead">Проверьте сохранённый выбор. Его можно изменить, не проходя анкету заново.</p>
      ${selection}
      <div class="current-exams-actions">
        <button type="button" class="onboarding-next" data-onboarding-action="edit-current-exams">${selected.length ? 'Изменить выбор' : 'Выбрать обследования'}</button>
        <button type="button" class="current-exams-close" data-onboarding-action="close-current-exams">Закрыть</button>
      </div>
    </div>`;
}

function renderPayment() {
  trackEvent('payment_viewed', { screen:'payment', selected_count:selectedTestDetails().length });
  trackOnboardingScreen('payment');
  setOnboardingMeta('Оплата', 92);
  const selected = selectedTestDetails();
  const total = selected.reduce((sum,test) => sum + examinationEffectivePrice(test), 0);
  const onlineTotal = selected.reduce((sum,test) => sum + examinationOnlinePrice(test), 0);
  const onlineSavings = Math.max(0,total - onlineTotal);
  const customerName = String(state.profile?.preferred_name || '').trim();
  const nameField = `<label class="payment-email-label">ФИО <span>только при оплате онлайн — нужно, чтобы идентифицировать вас на предприятии</span><input id="paymentCustomerName" type="text" autocomplete="name" maxlength="100" placeholder="Иванов Иван Иванович" value="${escapeAttr(customerName)}"></label>`;
  const emailField = state.publicConfig.online_payments_enabled && state.publicConfig.payment_receipt_email_required
    ? `<label class="payment-email-label">Электронная почта для онлайн-чека <span>только при оплате онлайн</span><input id="paymentReceiptEmail" type="email" autocomplete="email" maxlength="254" placeholder="name@example.ru" required value="${escapeAttr(state.paymentReceiptEmail)}"></label>` : '';
  const exitAction = state.paymentReviewSource === 'pre_exam_reminder'
    ? '<button type="button" class="payment-back-button" data-onboarding-action="close-pre-exam-reminder">Закрыть</button>'
    : state.paymentReviewSource === 'purchases'
    ? '<button type="button" class="payment-back-button" data-onboarding-action="close-payment-review">Закрыть</button>'
    : '<button type="button" class="payment-back-button" data-onboarding-action="back-to-exams">← Вернуться к обследованиям</button>';
  const onlineLabel = `Оплатить онлайн · ${onlineTotal.toLocaleString('ru')} ₽`;
  const atExamLabel = `Оплатить на медосмотре · ${total.toLocaleString('ru')} ₽`;
  $('#onboardingContent').innerHTML = `<span class="onboarding-kicker">Последний шаг</span><h1>Проверим заказ</h1><p class="onboarding-lead">Выберите, как вам будет удобнее оплатить дополнительные обследования.</p><div class="payment-stub"><span class="demo-badge">ВЫБРАННЫЕ ОБСЛЕДОВАНИЯ</span><ul class="payment-lines">${selected.map(test => `<li><span>${test.name}</span><strong>${examinationEffectivePrice(test).toLocaleString('ru')} ₽</strong></li>`).join('')}</ul><div class="payment-total"><span>Полная цена</span><strong>${total.toLocaleString('ru')} ₽</strong></div><div class="payment-online-total"><span>При оплате онлайн · скидка 10 %</span><strong>${onlineTotal.toLocaleString('ru')} ₽</strong><small>Экономия ${onlineSavings.toLocaleString('ru')} ₽</small></div></div><div class="payment-customer-fields">${nameField}${emailField}</div><div class="payment-actions"><button type="button" class="payment-online-button" data-onboarding-action="pay-online" data-idle-label="${escapeAttr(onlineLabel)}">${escapeHtml(onlineLabel)}</button><button type="button" class="payment-at-exam-button" data-onboarding-action="pay-at-exam" data-idle-label="${escapeAttr(atExamLabel)}">${escapeHtml(atExamLabel)}</button></div>${exitAction}`;
}

function paymentCustomerName() {
  const input = $('#paymentCustomerName');
  if (!input) return '';
  input.required = true;
  const fullName = input.value.trim().replace(/\s+/g, ' ');
  input.setCustomValidity(fullName.split(' ').filter(Boolean).length >= 2
    ? '' : 'Введите фамилию и имя полностью');
  if (!input.checkValidity()) {
    input.reportValidity();
    return '';
  }
  input.value = fullName;
  return fullName;
}

function setPaymentActionsBusy(busy, activeLabel = '') {
  const controls = [...document.querySelectorAll('#onboardingContent [data-onboarding-action="pay-online"], #onboardingContent [data-onboarding-action="pay-at-exam"], #onboardingContent [data-onboarding-action="back-to-exams"], #onboardingContent [data-onboarding-action="close-payment-review"], #onboardingContent [data-onboarding-action="close-pre-exam-reminder"]')];
  controls.forEach(control => { control.disabled = Boolean(busy); });
  const online = $('#onboardingContent [data-onboarding-action="pay-online"]');
  const atExam = $('#onboardingContent [data-onboarding-action="pay-at-exam"]');
  if (online) online.textContent = busy && activeLabel === 'online' ? 'Открываем оплату…' : (online.dataset.idleLabel || online.textContent);
  if (atExam) atExam.textContent = busy && activeLabel === 'at_exam' ? 'Сохраняем…' : (atExam.dataset.idleLabel || atExam.textContent);
}

async function persistPreExamReminderSelection() {
  if (!preExamReminderActive()) return;
  const selectedTests = [...state.selectedTests];
  if (!selectedTests.length) throw new Error('Выберите хотя бы один чек-ап');
  state.onboarding = await api('/api/onboarding/exams', {
    method:'POST', body:JSON.stringify({selected_tests:selectedTests}),
  });
  state.profile = state.onboarding.profile;
  state.selectedTests = new Set(state.onboarding.selected_tests || []);
}

async function startOnlinePayment() {
  if (!state.publicConfig.online_payments_enabled) {
    showOnlinePaymentUnavailable();
    return;
  }
  const receiptInput = $('#paymentReceiptEmail');
  if (receiptInput && !receiptInput.checkValidity()) {
    receiptInput.reportValidity();
    return;
  }
  const customerFullName = paymentCustomerName();
  if (!customerFullName) return;
  const receiptEmail = receiptInput?.value?.trim() || '';
  trackOnboardingAction('pay_online', 'payment');
  trackEvent('funnel_action', {stage:'examinations_options',action:'pay_online'});
  setPaymentActionsBusy(true, 'online');
  try {
    await persistPreExamReminderSelection();
    const result = await api('/api/payments/yookassa/create', {
      method:'POST', body:JSON.stringify({
        receipt_email:receiptEmail,
        customer_full_name:customerFullName,
        return_to_chat:Boolean(state.returnToChatAfterExaminations),
        payment_source:state.paymentReviewSource || 'onboarding',
      }),
    });
    const url = result.order?.confirmation_url;
    window.consiliumMetrikaGoal?.('payment_online');
    sendOfferGoal('payment_start',{
      amount:Number(result.order?.amount_kopecks || 0) / 100,
      packages:selectedTestDetails().map(test => test.id).join(','),
    });
    if (url) {
      trackEvent('payment_redirected', {provider:'yookassa'});
      localStorage.setItem(PAYMENT_PENDING_ORDER_KEY, JSON.stringify({
        id:result.order.id,
        returnToChat:Boolean(state.returnToChatAfterExaminations),
        source:state.paymentReviewSource || 'onboarding',
        receiptEmail,
        customerFullName,
        savedAt:Date.now(),
      }));
      window.location.assign(url);
      return;
    }
    if (!result.order?.id) throw new Error('ЮKassa не вернула данные платежа');
    const returnUrl = new URL(location.href);
    returnUrl.searchParams.set('payment_return', result.order.id);
    if (state.returnToChatAfterExaminations) returnUrl.searchParams.set('return_to_chat', '1');
    returnUrl.searchParams.set('payment_source', state.paymentReviewSource || 'onboarding');
    history.replaceState({}, '', returnUrl);
    await handlePaymentReturn();
  } catch (error) {
    setPaymentActionsBusy(false);
    showOnboardingError(error.message);
  }
}

function showOnlinePaymentUnavailable() {
  document.querySelector('.payment-unavailable-backdrop')?.remove();
  const backdrop = document.createElement('div');
  backdrop.className = 'payment-unavailable-backdrop';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.setAttribute('aria-labelledby', 'paymentUnavailableTitle');
  backdrop.innerHTML = `
    <div class="payment-unavailable-card">
      <span class="payment-unavailable-icon" aria-hidden="true">⌛</span>
      <h2 id="paymentUnavailableTitle">Онлайн-оплата временно недоступна</h2>
      <p>Мы уже работаем над её подключением. Пока вы можете выбрать оплату на медицинском осмотре.</p>
      <button type="button" data-close-payment-unavailable>Понятно</button>
    </div>`;
  const close = () => { trackOnboardingAction('close', 'payment_unavailable'); backdrop.remove(); trackOnboardingScreen('payment'); };
  backdrop.addEventListener('click', event => {
    if (event.target === backdrop || event.target.closest('[data-close-payment-unavailable]')) close();
  });
  document.body.appendChild(backdrop);
  backdrop.querySelector('button').focus();
  trackEvent('payment_unavailable_viewed', {provider:'yookassa'});
  trackOnboardingScreen('payment_unavailable');
}

async function handlePaymentReturn() {
  const params = new URLSearchParams(location.search);
  let pendingOrder = {};
  try { pendingOrder = JSON.parse(localStorage.getItem(PAYMENT_PENDING_ORDER_KEY) || '{}'); } catch {}
  const orderId = params.get('payment_return') || pendingOrder.id;
  if (!orderId) return false;
  // A saved source reflects the place where the user most recently launched
  // this redirect. It intentionally has priority over an older return_url
  // stored inside an already-created YooKassa payment.
  state.paymentReviewSource = pendingOrder.source || params.get('payment_source') || '';
  state.paymentReviewOrderId = orderId;
  state.paymentReviewConversationId = String(pendingOrder.conversationId || '');
  state.paymentReceiptEmail = String(pendingOrder.receiptEmail || '').trim();
  state.psychologySessionPackageSize = Math.max(1, Math.min(7, Number(pendingOrder.sessionCount || 1)));
  state.returnToChatAfterExaminations = Boolean(
    pendingOrder.returnToChat || params.get('return_to_chat') === '1' || state.paymentReviewSource === 'purchases'
  );
  const clearPaymentReturn = () => {
    localStorage.removeItem(PAYMENT_PENDING_ORDER_KEY);
    history.replaceState({}, '', `${location.pathname}${location.hash || ''}`);
  };
  $('#onboarding').classList.remove('hidden');
  $('#appShell').classList.add('hidden');
  setOnboardingMeta('Проверка оплаты', 96);
  trackEvent('payment_return_viewed', {provider:'yookassa'});
  trackOnboardingScreen('payment_processing');
  $('#onboardingContent').innerHTML = `<div class="payment-result"><span class="payment-result-icon">⌛</span><h1>Проверяем оплату</h1><p class="onboarding-lead">Обычно это занимает несколько секунд. Не закрывайте страницу.</p></div>`;
  try {
    let result;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      result = await api(`/api/payments/${encodeURIComponent(orderId)}`);
      const currentStatus = result.order?.status;
      if (['succeeded','canceled','abandoned'].includes(currentStatus)) break;
      if (attempt < 7) await new Promise(resolve => setTimeout(resolve, 1500));
    }
    if (result.order?.order_type === 'psychology_session') {
      state.psychologySessionPackageSize = psychologyPackageFromOrder(result.order).sessions;
    }
    let status = result.order?.status;
    if (status === 'succeeded' && result.order?.paid) {
      clearPaymentReturn();
      if (result.order.order_type === 'psychology_session' || state.paymentReviewSource === 'psychology_session') {
        state.paymentReviewConversationId = result.order.conversation_id || state.paymentReviewConversationId;
        trackEvent('psychology_session_payment_succeeded', {provider:'yookassa'});
        renderPsychologySessionPaymentSuccess(result.order);
        return true;
      }
      if (result.order.order_type === 'consultation' || state.paymentReviewSource === 'consultation') {
        state.paymentReviewConversationId = result.order.conversation_id || state.paymentReviewConversationId;
        trackEvent('consultation_payment_succeeded', {provider:'yookassa'});
        renderConsultationPaymentSuccess(result.order);
        return true;
      }
      state.onboarding = await api('/api/onboarding');
      state.profile = state.onboarding.profile;
      state.selectedTests = new Set(state.onboarding.selected_tests || []);
      trackEvent('payment_succeeded', {provider:'yookassa'});
      trackEvent('payment_completed', {provider:'yookassa', result:'succeeded'});
      window.consiliumMetrikaGoal?.('onboarding_completed');
      renderPaymentSuccess(result.order);
      return true;
    }
    if (['pending','waiting_for_capture'].includes(status)) {
      result = await api(`/api/payments/${encodeURIComponent(orderId)}/abandon`, {method:'POST', body:'{}'});
      status = result.order?.status;
      if (status === 'succeeded' && result.order?.paid) {
        clearPaymentReturn();
        if (result.order.order_type === 'psychology_session' || state.paymentReviewSource === 'psychology_session') {
          state.paymentReviewConversationId = result.order.conversation_id || state.paymentReviewConversationId;
          trackEvent('psychology_session_payment_succeeded', {provider:'yookassa'});
          renderPsychologySessionPaymentSuccess(result.order);
          return true;
        }
        if (result.order.order_type === 'consultation' || state.paymentReviewSource === 'consultation') {
          state.paymentReviewConversationId = result.order.conversation_id || state.paymentReviewConversationId;
          trackEvent('consultation_payment_succeeded', {provider:'yookassa'});
          renderConsultationPaymentSuccess(result.order);
          return true;
        }
        state.onboarding = await api('/api/onboarding');
        state.profile = state.onboarding.profile;
        state.selectedTests = new Set(state.onboarding.selected_tests || []);
        trackEvent('payment_succeeded', {provider:'yookassa'});
        trackEvent('payment_completed', {provider:'yookassa', result:'succeeded'});
        renderPaymentSuccess(result.order);
        return true;
      }
    }
    const canceled = status === 'canceled';
    const abandoned = status === 'abandoned';
    if (canceled || abandoned) clearPaymentReturn();
    trackEvent(canceled ? 'payment_canceled' : abandoned ? 'payment_abandoned' : 'payment_pending', {provider:'yookassa'});
    trackEvent('payment_result_viewed', {provider:'yookassa', status});
    trackOnboardingScreen('payment_result');
    const title = canceled ? 'Оплата не прошла' : abandoned ? 'Оплата не завершена' : 'Оплата ещё обрабатывается';
    const psychologyPayment = state.paymentReviewSource === 'psychology_session' || result.order?.order_type === 'psychology_session';
    const consultationPayment = state.paymentReviewSource === 'consultation' || result.order?.order_type === 'consultation';
    const message = canceled
      ? (psychologyPayment ? 'ЮKassa отменила платёж. Можно попробовать оплатить сессию ещё раз.' : consultationPayment ? 'ЮKassa отменила платёж. Можно попробовать оплатить консультацию ещё раз.' : 'ЮKassa отменила платёж. Можно попробовать ещё раз или выбрать оплату на медосмотре.')
      : abandoned
        ? 'Вы вернулись без подтверждённой оплаты. Попытка сохранена в разделе «Мои покупки».'
        : 'ЮKassa ещё не подтвердила платёж. Подождите немного и проверьте снова.';
    const retryAction = psychologyPayment ? 'back-to-psychology-session-payment' : consultationPayment ? 'back-to-consultation-payment' : 'back-to-payment';
    $('#onboardingContent').innerHTML = `<div class="payment-result"><span class="payment-result-icon ${(canceled || abandoned) ? 'error' : ''}">${(canceled || abandoned) ? '!' : '⌛'}</span><h1>${title}</h1><p class="onboarding-lead">${message}</p><div class="onboarding-actions payment-result-actions"><button type="button" class="onboarding-back" data-onboarding-action="${retryAction}">Вернуться к оплате</button><button type="button" class="onboarding-next" data-onboarding-action="open-purchases">Мои покупки</button><button type="button" class="payment-result-back" data-onboarding-action="leave-payment-result">Назад</button></div></div>`;
    return true;
  } catch (error) {
    $('#onboardingContent').innerHTML = `<div class="payment-result"><span class="payment-result-icon error">!</span><h1>Не удалось проверить оплату</h1><p class="onboarding-lead">${escapeHtml(error.message)}</p><button type="button" class="onboarding-next" data-onboarding-action="check-payment" data-order-id="${escapeHtml(orderId)}">Повторить проверку</button></div>`;
    return true;
  }
}

async function restorePaymentReviewState() {
  state.onboarding = await api('/api/onboarding');
  state.profile = state.onboarding.profile;
  state.selectedTests = new Set(state.onboarding.selected_tests || []);
  if (!state.selectedTests.size) throw new Error('В заказе не найдены выбранные обследования');
}

async function returnToOnlinePayment() {
  const buttons = [...document.querySelectorAll('#onboardingContent [data-onboarding-action]')];
  buttons.forEach(button => { button.disabled = true; });
  try {
    await restorePaymentReviewState();
    trackOnboardingAction('retry', 'payment_result');
    renderPayment();
    const receiptInput = $('#paymentReceiptEmail');
    if (receiptInput && state.paymentReceiptEmail) receiptInput.value = state.paymentReceiptEmail;
    if (receiptInput && !receiptInput.value.trim()) {
      receiptInput.focus();
      showOnboardingError('Укажите электронную почту для чека, затем нажмите «Оплатить онлайн».');
      return;
    }
    await startOnlinePayment();
  } catch (error) {
    buttons.forEach(button => { button.disabled = false; });
    showOnboardingError(error.message);
  }
}

async function leavePaymentResult() {
  const source = state.paymentReviewSource;
  const returnToChat = state.returnToChatAfterExaminations;
  const orderId = state.paymentReviewOrderId;
  const buttons = [...document.querySelectorAll('#onboardingContent [data-onboarding-action]')];
  buttons.forEach(button => { button.disabled = true; });
  try {
    trackOnboardingAction('back', 'payment_result');
    if (source === 'pre_exam_reminder') {
      await closePreExamReminder();
    } else if (source === 'psychology_session') {
      await openMainApp({skipIntro:true, allowIncompleteOnboarding:true});
      if (state.paymentReviewConversationId) await openConversation(state.paymentReviewConversationId);
      state.paymentReviewSource = '';
      state.paymentReviewOrderId = '';
      state.paymentReceiptEmail = '';
      await openPsychologySessions();
    } else if (source === 'consultation') {
      await openMainApp({skipIntro:true});
      state.paymentReviewSource = '';
      state.paymentReviewOrderId = '';
      state.paymentReviewConversationId = '';
      state.paymentReceiptEmail = '';
      await openConsultations();
    } else if (source === 'purchases') {
      await openMainApp({skipIntro:true});
      state.paymentReviewSource = '';
      state.paymentReviewOrderId = '';
      state.paymentReceiptEmail = '';
      await openPurchases({highlightOrderId:orderId});
    } else if (returnToChat) {
      state.paymentReviewSource = '';
      state.paymentReviewOrderId = '';
      state.paymentReceiptEmail = '';
      await openMainApp({skipIntro:true});
    } else {
      await restorePaymentReviewState();
      state.paymentReviewSource = '';
      state.paymentReviewOrderId = '';
      state.paymentReceiptEmail = '';
      renderExamSelection();
    }
  } catch (error) {
    buttons.forEach(button => { button.disabled = false; });
    showOnboardingError(error.message);
  }
}

async function returnToConsultationPayment() {
  renderConsultationPayment();
  const receiptInput = $('#consultationReceiptEmail');
  if (receiptInput && !receiptInput.value.trim()) {
    receiptInput.focus();
    showOnboardingError('Укажите электронную почту для чека, затем нажмите «Оплатить 900 ₽».');
    return;
  }
  await startConsultationPayment();
}

function renderPaymentSuccess(order) {
  const orderNumber = String(order?.id || state.paymentReviewOrderId || '').slice(-8).toUpperCase();
  const successGoalKey = String(order?.id || state.paymentReviewOrderId || 'current');
  if (!state.paymentSuccessGoalOrders.has(successGoalKey)) {
    state.paymentSuccessGoalOrders.add(successGoalKey);
    sendOfferGoal('payment_success',{
      amount:Number(order?.amount_kopecks || 0) / 100,
      packages:selectedTestDetails().map(test => test.id).join(','),
    });
  }
  trackEvent('payment_success_viewed', {provider:'yookassa'});
  trackOnboardingScreen('payment_success');
  setOnboardingMeta('Оплачено', 100);
  $('#onboardingContent').innerHTML = `
    <div class="payment-success-result">
      <span class="payment-result-icon success" aria-hidden="true">✓</span>
      <span class="onboarding-kicker">Оплата подтверждена</span>
      <h1>Всё получилось!</h1>
      <p class="onboarding-lead">ЮKassa подтвердила оплату${orderNumber ? ` заказа № ${escapeHtml(orderNumber)}` : ''}. Выбранные обследования сохранены.</p>
      <section class="payment-find-guide">
        <strong>Где потом найти оплату</strong>
        <ol><li>Откройте чат Консилиума.</li><li>Нажмите кнопку меню <b>☰</b> справа вверху.</li><li>Выберите <b>«Мои покупки»</b> — там будут сумма, дата, состав заказа и статус «Оплачено».</li></ol>
        <p>Успешная покупка хранится в истории и не удаляется. Электронный чек придёт на указанную при оплате почту.</p>
      </section>
      <div class="onboarding-actions payment-success-actions">
        <button type="button" class="onboarding-next" data-onboarding-action="open-purchases-after-payment">Открыть мои покупки</button>
        <button type="button" class="onboarding-back" data-onboarding-action="continue-after-payment">Перейти в чат</button>
      </div>
    </div>`;
}

function renderConsultationPayment() {
  closeConsultations();
  $('#appShell').classList.add('hidden');
  $('#onboarding').classList.remove('hidden');
  setOnboardingMeta('Консультация', 92);
  const emailField = state.publicConfig.online_payments_enabled && state.publicConfig.payment_receipt_email_required
    ? `<label class="payment-email-label">Электронная почта для онлайн-чека <span>обязательное поле</span><input id="consultationReceiptEmail" type="email" autocomplete="email" maxlength="254" placeholder="name@example.ru" required value="${escapeAttr(state.paymentReceiptEmail)}"></label>` : '';
  $('#onboardingContent').innerHTML = `
    <span class="onboarding-kicker">Консультация врача</span>
    <h1>Оплата консультации</h1>
    <p class="onboarding-lead">Оплатите консультацию со скидкой 50%. После подтверждения врач получит заявку и согласует с вами дату и формат.</p>
    <section class="consultation-payment-card"><header><strong>Консультация Татьяны Витальевны</strong><b><s>1 800 ₽</s> 900 ₽</b></header><p>Врач-терапевт, эндокринолог. История и статус оплаты сохранятся в разделе «Мои покупки».</p></section>
    ${emailField}
    <div class="onboarding-actions"><button type="button" class="onboarding-back" data-onboarding-action="cancel-consultation-payment">Назад</button><button type="button" class="onboarding-next" data-onboarding-action="pay-consultation">Оплатить 900 ₽</button></div>`;
}

async function startConsultationPayment() {
  const receiptInput = $('#consultationReceiptEmail');
  if (receiptInput && !receiptInput.checkValidity()) {
    receiptInput.reportValidity();
    return;
  }
  state.paymentReceiptEmail = receiptInput?.value?.trim() || '';
  const buttons = [...document.querySelectorAll('#onboardingContent button')];
  buttons.forEach(button => { button.disabled = true; });
  beginUserProgress('Открываем безопасную оплату…');
  try {
    const result = await api('/api/payments/yookassa/create-consultation', {
      method:'POST',
      body:JSON.stringify({
        conversation_id:state.paymentReviewConversationId || state.conversationId,
        consultation_topic:state.consultationTopic,
        receipt_email:state.paymentReceiptEmail,
      }),
    });
    const order = result.order || {};
    state.paymentReviewOrderId = order.id || '';
    state.paymentReviewConversationId = order.conversation_id || state.conversationId || '';
    state.paymentReviewSource = 'consultation';
    localStorage.setItem(PAYMENT_PENDING_ORDER_KEY, JSON.stringify({
      id:order.id, returnToChat:true, source:'consultation',
      conversationId:state.paymentReviewConversationId,
      receiptEmail:state.paymentReceiptEmail, savedAt:Date.now(),
    }));
    trackEvent('consultation_payment_created', {provider:'yookassa', amount_kopecks:90000});
    if (order.confirmation_url?.startsWith('https://')) {
      window.location.assign(order.confirmation_url);
      return;
    }
    const returnUrl = new URL(location.href);
    returnUrl.searchParams.set('payment_return', order.id);
    returnUrl.searchParams.set('return_to_chat', '1');
    returnUrl.searchParams.set('payment_source', 'consultation');
    history.replaceState({}, '', returnUrl);
    await handlePaymentReturn();
  } catch (error) {
    buttons.forEach(button => { button.disabled = false; });
    showOnboardingError(error.message);
  } finally {
    endUserProgress();
  }
}

function renderConsultationPaymentSuccess(order) {
  state.paymentReviewConversationId = order?.conversation_id || state.paymentReviewConversationId;
  setOnboardingMeta('Оплачено', 100);
  $('#onboardingContent').innerHTML = `
    <div class="payment-success-result">
      <span class="payment-result-icon success" aria-hidden="true">✓</span>
      <span class="onboarding-kicker">Консультация оплачена</span>
      <h1>Оплата подтверждена</h1>
      <p class="onboarding-lead">Предоплата 900 ₽ подтверждена. Скидка составила 50% от обычной цены 1 800 ₽. Врач получил заявку и напишет вам в чате.</p>
      <section class="payment-find-guide"><strong>Где найти консультацию</strong><p>Запись об оплате находится в «Моих покупках», а приобретённые консультации — в разделе «Консультации».</p></section>
      <div class="onboarding-actions"><button type="button" class="onboarding-next" data-onboarding-action="open-paid-consultation-chat">Открыть чат с врачом</button><button type="button" class="onboarding-back" data-onboarding-action="open-consultations-after-payment">Мои консультации</button></div>
    </div>`;
}

async function finishConsultationPayment(openList = false) {
  const conversationId = state.paymentReviewConversationId;
  await openMainApp({skipIntro:true});
  if (conversationId) await openConversation(conversationId);
  if (openList) await openConsultations();
  state.consultationTopic = '';
  state.paymentReviewSource = '';
  state.paymentReviewOrderId = '';
  state.paymentReviewConversationId = '';
  state.paymentReceiptEmail = '';
}

function psychologySessionPackage(count = state.psychologySessionPackageSize) {
  const sessions = 1;
  const unitPrice = 3500;
  return {sessions,unitPrice,totalPrice:unitPrice,saving:0};
}

function psychologySessionCountLabel(count) {
  return `${count} ${count === 1 ? 'сессия' : count < 5 ? 'сессии' : 'сессий'}`;
}

function psychologyPackageFromOrder(order) {
  const product = (order?.items || []).find(item => ['psychology_session','psychology_session_package'].includes(item.id));
  if (!product) return psychologySessionPackage(1);
  const sessions = Math.max(1, Number(product.sessions || 1));
  const totalPrice = Math.max(0, Number(product.price || 0));
  const unitPrice = Math.max(0, Number(product.unit_price || totalPrice / sessions));
  return {sessions,unitPrice,totalPrice,saving:0};
}

function renderPsychologySessionPayment() {
  closePsychologySessions();
  closePsychologyPackages();
  const packageInfo = psychologySessionPackage();
  const countLabel = psychologySessionCountLabel(packageInfo.sessions);
  const totalLabel = packageInfo.totalPrice.toLocaleString('ru-RU');
  const offerUrl = safeUrl(state.publicConfig.psychology_offer_url);
  const testPayment = Boolean(state.publicConfig.psychology_session_payment_test_mode);
  const legalConsents = !testPayment && offerUrl !== '#'
    ? `<div class="psychology-payment-consents">
      <label><input id="psychologyAcceptOffer" type="checkbox" required><span>Я принимаю условия <a href="${escapeAttr(offerUrl)}" target="_blank" rel="noopener noreferrer">публичной оферты</a></span></label>
    </div>` : '';
  $('#appShell').classList.add('hidden');
  $('#onboarding').classList.remove('hidden');
  setOnboardingMeta('Сессия с психологом', 92);
  const emailField = !testPayment && state.publicConfig.online_payments_enabled && state.publicConfig.payment_receipt_email_required
    ? `<label class="payment-email-label">Электронная почта для онлайн-чека <span>обязательное поле</span><input id="psychologySessionReceiptEmail" type="email" autocomplete="email" maxlength="254" placeholder="name@example.ru" required value="${escapeAttr(state.paymentReceiptEmail)}"></label>` : '';
  $('#onboardingContent').innerHTML = `
    <span class="onboarding-kicker">Психологическая поддержка</span>
    <h1>${testPayment ? 'Тестовая оплата сессии' : 'Оплата сессии'}</h1>
    <p class="onboarding-lead">${testPayment ? 'Это тестовый переход из Метрики 2.0. Деньги не списываются, ЮKassa не открывается.' : 'После подтверждения оплаты одна 60-минутная сессия появится в вашем балансе. Заявку можно будет оставить в меню психологического чата, а формат согласовать с психологом.'}</p>
    <section class="consultation-payment-card"><header><strong>${countLabel} с психологом · 60 минут</strong><b>${totalLabel} ₽</b></header><p>История сессий и доступный баланс сохраняются в меню психологического чата.</p></section>
    ${emailField}
    ${legalConsents}
    <div class="onboarding-actions"><button type="button" class="onboarding-back" data-onboarding-action="cancel-psychology-session-payment">Назад</button><button type="button" class="onboarding-next" data-onboarding-action="pay-psychology-session">${testPayment ? 'Подтвердить тестовую оплату' : `Оплатить ${totalLabel} ₽`}</button></div>`;
  trackMasterclassScreen('psychology_session_payment');
}

async function startPsychologySessionPayment() {
  const receiptInput = $('#psychologySessionReceiptEmail');
  if (receiptInput && !receiptInput.checkValidity()) {
    receiptInput.reportValidity();
    return;
  }
  const offerConsent = $('#psychologyAcceptOffer');
  if (offerConsent && !offerConsent.checked) {
    showOnboardingError('Подтвердите согласие с условиями оферты перед переходом к оплате');
    return;
  }
  state.paymentReceiptEmail = receiptInput?.value?.trim() || '';
  trackMasterclassAction('pay', 'psychology_session_payment');
  const buttons = [...document.querySelectorAll('#onboardingContent button')];
  buttons.forEach(button => { button.disabled = true; });
  beginUserProgress(state.publicConfig.psychology_session_payment_test_mode ? 'Подтверждаем тестовую оплату…' : 'Открываем безопасную оплату…');
  try {
    const result = await api('/api/payments/yookassa/create-psychology-session', {
      method:'POST',
      body:JSON.stringify({
        conversation_id:state.paymentReviewConversationId || state.conversationId,
        session_count:psychologySessionPackage().sessions,
        receipt_email:state.paymentReceiptEmail,
        accept_offer:offerConsent?.checked === true,
        test_payment_token:state.masterclassEntry?.test_payment_token || '',
      }),
    });
    const order = result.order || {};
    state.paymentReviewOrderId = order.id || '';
    state.paymentReviewConversationId = order.conversation_id || state.conversationId || '';
    state.paymentReviewSource = 'psychology_session';
    localStorage.setItem(PAYMENT_PENDING_ORDER_KEY, JSON.stringify({
      id:order.id, returnToChat:true, source:'psychology_session',
      conversationId:state.paymentReviewConversationId,
      receiptEmail:state.paymentReceiptEmail,
      sessionCount:psychologySessionPackage().sessions, savedAt:Date.now(),
    }));
    trackEvent('psychology_session_payment_created', {
      provider:order.test ? 'test' : 'yookassa', amount_kopecks:psychologySessionPackage().totalPrice * 100,
      session_count:psychologySessionPackage().sessions,
    });
    if (order.confirmation_url?.startsWith('https://')) {
      window.location.assign(order.confirmation_url);
      return;
    }
    const returnUrl = new URL(location.href);
    returnUrl.searchParams.set('payment_return', order.id);
    returnUrl.searchParams.set('return_to_chat', '1');
    returnUrl.searchParams.set('payment_source', 'psychology_session');
    history.replaceState({}, '', returnUrl);
    await handlePaymentReturn();
  } catch (error) {
    buttons.forEach(button => { button.disabled = false; });
    showOnboardingError(error.message);
  } finally {
    endUserProgress();
  }
}

function renderPsychologySessionPaymentSuccess(order) {
  state.paymentReviewConversationId = order?.conversation_id || state.paymentReviewConversationId;
  const packageInfo = psychologyPackageFromOrder(order);
  const countLabel = psychologySessionCountLabel(packageInfo.sessions);
  setOnboardingMeta('Оплачено', 100);
  $('#onboardingContent').innerHTML = `
    <div class="payment-success-result">
      <span class="payment-result-icon success" aria-hidden="true">✓</span>
      <span class="onboarding-kicker">Сессия оплачена</span>
      <h1>${countLabel} добавлена</h1>
      <p class="onboarding-lead">Оплата ${packageInfo.totalPrice.toLocaleString('ru-RU')} ₽ подтверждена. 60-минутная сессия доступна в балансе психологического чата.</p>
      <section class="payment-find-guide"><strong>Как оставить заявку</strong><p>Откройте список сессий в психологическом чате и нажмите «Новая сессия». После этого психолог свяжется с вами для согласования времени и формата.</p></section>
      <div class="onboarding-actions"><button type="button" class="onboarding-next" data-onboarding-action="open-psychology-sessions-after-payment">Оставить заявку</button><button type="button" class="onboarding-back" data-onboarding-action="open-psychology-session-chat">Вернуться в чат</button></div>
    </div>`;
  trackMasterclassScreen('psychology_session_payment_success');
}

async function finishPsychologySessionPayment(openList = false) {
  const conversationId = state.paymentReviewConversationId;
  await openMainApp({skipIntro:true, allowIncompleteOnboarding:true});
  if (conversationId) await openConversation(conversationId);
  if (openList) {
    await openPsychologySessions();
  } else {
    trackMasterclassAction('return_chat', 'psychology_session_payment_success');
    trackMasterclassScreen('psychology_chat');
  }
  state.paymentReviewSource = '';
  state.paymentReviewOrderId = '';
  state.paymentReviewConversationId = '';
  state.paymentReceiptEmail = '';
}

function beginPsychologySessionPurchase() {
  state.paymentReviewSource = 'psychology_session';
  state.paymentReviewOrderId = '';
  state.paymentReviewConversationId = state.conversationId || '';
  state.psychologySessionPackageSize = 1;
  closePsychologySessions();
  openPsychologyPackages();
}

async function returnToPsychologySessionPayment() {
  renderPsychologySessionPayment();
  const receiptInput = $('#psychologySessionReceiptEmail');
  if (receiptInput && !receiptInput.value.trim()) {
    receiptInput.focus();
    showOnboardingError(`Укажите электронную почту для чека, затем нажмите «Оплатить ${psychologySessionPackage().totalPrice.toLocaleString('ru-RU')} ₽».`);
    return;
  }
  await startPsychologySessionPayment();
}

async function finishPaymentSuccess(openHistory = false) {
  const orderId = state.paymentReviewOrderId;
  if (!state.onboarding?.intro_seen) {
    state.onboarding = await api('/api/onboarding/intro-seen', {method:'POST', body:'{}'});
  }
  clearCheckupReoffer();
  await openMainApp({skipIntro:true});
  if (openHistory) await openPurchases({highlightOrderId:orderId});
  state.paymentReviewSource = '';
  state.paymentReviewOrderId = '';
  state.paymentReceiptEmail = '';
}

async function confirmPaymentAtExam() {
  trackOnboardingAction('pay_at_exam', 'payment');
  trackEvent('funnel_action', {stage:'examinations_options',action:'pay_at_exam'});
  setPaymentActionsBusy(true, 'at_exam');
  try {
    await persistPreExamReminderSelection();
    const returnDirectlyToChat = state.returnToChatAfterExaminations;
    state.onboarding = await api('/api/onboarding/payment', { method:'POST', body:JSON.stringify({method:'at_exam'}) });
    state.profile = state.onboarding.profile;
    window.consiliumMetrikaGoal?.('payment_at_exam');
    window.consiliumMetrikaGoal?.('onboarding_completed');
    if (returnDirectlyToChat) return openMainApp({ skipIntro:true });
    renderExamCompletion();
  } catch (error) { setPaymentActionsBusy(false); showOnboardingError(error.message); }
}

function renderExamCompletion() {
  trackEvent('completion_viewed', { screen:'exam_completion' });
  trackOnboardingScreen('completion');
  setOnboardingMeta('Готово', 100);
  const messengerOffer = state.identity?.authenticated ? '' : `
    <section class="exam-messenger-offer">
      <span class="exam-messenger-offer-icon" aria-hidden="true">↗</span>
      <div><strong>Сохраните результаты и расшифровки</strong><p>Привяжите Telegram или MAX, чтобы вернуться к анкете, выбранным обследованиям и готовым результатам с другого устройства.</p></div>
      <button type="button" data-onboarding-action="link-messenger-after-exams">Привязать мессенджер</button>
    </section>`;
  $('#onboardingContent').innerHTML = `
    <div class="exam-completion">
      <div class="exam-completion-mark" aria-hidden="true">🎉</div>
      <span class="onboarding-kicker">Обследования выбраны</span>
      <h1>Отлично! Вы выбрали дополнительные обследования.</h1>

      <div class="exam-completion-copy">
        <p>В день медицинского осмотра наша бригада сообщит вам <strong>индивидуальный номер пробирки</strong>.</p>
        <p>Чтобы получить результаты анализов, достаточно будет ввести этот номер в соответствующее поле нашего сервиса.</p>

        <div class="exam-tube-note">
          <span aria-hidden="true">№</span>
          <p>Сейчас у вас этого номера еще нет — это нормально. Когда он появится, просто напишите в чат нашему менеджеру. Он подскажет, куда ввести этот номер и как получить результаты.</p>
        </div>

        <p>После этого сообщения для вас откроется чат, в котором вы сможете:</p>
        <ul class="exam-chat-benefits">
          <li>узнать, как получить результаты анализов;</li>
          <li>задать любые вопросы о медицинском осмотре;</li>
          <li>получить консультацию по анализам, питанию и вопросам здоровья.</li>
        </ul>

        <p>Как только результаты будут готовы, вы сможете <strong>бесплатно получить их расшифровку</strong> у нашего специалиста.</p>

        <div class="exam-install-note">
          <span aria-hidden="true">📱</span>
          <p><strong>Также рекомендуем установить наше приложение на смартфон.</strong> Так вы не потеряете доступ к своим результатам, сможете в любой момент обратиться к онлайн-врачу и всегда будете иметь все необходимые медицинские сервисы под рукой.</p>
        </div>

        <p class="exam-help-note"><span aria-hidden="true">💬</span> Не стесняйтесь писать в чат — мы всегда рады помочь!</p>
        ${messengerOffer}
      </div>

      <div class="exam-completion-actions">
        <button type="button" class="onboarding-next exam-install-button" data-onboarding-action="install-after-exams"><span aria-hidden="true">＋</span> Установить приложение</button>
        <button type="button" class="exam-later-button" data-onboarding-action="later-after-exams">Установлю позже</button>
      </div>
    </div>`;
  if (state.messengerLinkJustCompleted && !passportOffered) {
    const provider = state.messengerLinkJustCompleted;
    state.messengerLinkJustCompleted = '';
    requestAnimationFrame(() => openMessengerLinkModal({source:'exam_completion', justLinked:provider}));
  }
}

function renderExamSkipCompletion() {
  trackEvent('completion_skipped_viewed', { screen:'exam_skip_completion' });
  trackOnboardingScreen('completion_skipped');
  setOnboardingMeta('Готово', 100);
  const messengerOffer = state.identity?.authenticated ? '' : `
    <section class="exam-messenger-offer">
      <span class="exam-messenger-offer-icon" aria-hidden="true">↗</span>
      <div><strong>Не потеряйте доступ</strong><p>Привяжите Telegram или MAX, чтобы открыть анкету, историю диалогов и результаты с другого устройства или после очистки браузера.</p></div>
      <button type="button" data-onboarding-action="link-messenger-after-skip">Привязать мессенджер</button>
    </section>`;
  $('#onboardingContent').innerHTML = `
    <div class="exam-completion exam-skip-completion">
      <div class="exam-completion-mark" aria-hidden="true">✓</div>
      <span class="onboarding-kicker">Анкета завершена</span>
      <h1>Спасибо! Ваши ответы сохранены.</h1>
      <div class="exam-completion-copy">
        <p>Вы решили пока не выбирать дополнительные обследования. Если захотите, к ним можно будет вернуться позже через меню сервиса.</p>
        <p><strong>В Консилиуме вы сможете:</strong></p>
        <ul class="exam-chat-benefits">
          <li>задавать помощнику вопросы о здоровье, питании и медицинском осмотре;</li>
          <li>получать результаты анализов по номеру пробирки и просить помочь с расшифровкой;</li>
          <li>сохранять историю обращений и важные сведения о здоровье;</li>
          <li>при необходимости пригласить медицинского специалиста в чат.</li>
        </ul>
        ${messengerOffer}
        <div class="exam-install-note">
          <span aria-hidden="true">📱</span>
          <p><strong>Установите приложение на устройство.</strong> Так Консилиум будет всегда под рукой, а вернуться к вопросам о здоровье станет проще.</p>
        </div>
      </div>
      <div class="exam-completion-actions">
        <button type="button" class="onboarding-next exam-install-button" data-onboarding-action="install-after-skip"><span aria-hidden="true">＋</span> Установить приложение</button>
        <button type="button" class="exam-later-button" data-onboarding-action="continue-after-skip">Перейти в Консилиум</button>
      </div>
    </div>`;
  if (state.messengerLinkJustCompleted) {
    const provider = state.messengerLinkJustCompleted;
    state.messengerLinkJustCompleted = '';
    requestAnimationFrame(() => openMessengerLinkModal({source:'exam_skip_completion', justLinked:provider}));
  }
}

async function finishExamOnboarding(installApp = false) {
  const buttons = $('#onboardingContent').querySelectorAll('[data-onboarding-action]');
  buttons.forEach(button => { button.disabled = true; });
  try {
    if (!state.onboarding?.intro_seen) {
      state.onboarding = await api('/api/onboarding/intro-seen', { method:'POST', body:'{}' });
    }
    if (!installApp) localStorage.setItem(INSTALL_DISMISSED_KEY, String(Date.now()));
    clearCheckupReoffer();
    await openMainApp({ skipIntro:true });
    if (installApp) openInstallApp();
  } catch (error) {
    buttons.forEach(button => { button.disabled = false; });
    showOnboardingError(error.message);
  }
}

async function loadOnboarding({ openCompletedMessengerAccount = false, initialOnboarding = null } = {}) {
  state.returnToChatAfterExaminations = false;
  state.healthPassportCheckupMetric2 = false;
  state.paymentReviewSource = '';
  state.paymentReviewOrderId = '';
  state.paymentReceiptEmail = '';
  state.marketerOfferInitialized = false;
  state.marketerAllPackagesExpanded = false;
  state.marketerExpandedTests = new Set();
  state.offerViewGoalTracked = false;
  state.metrikaVisitParamsSent = false;
  state.onboarding = initialOnboarding || await api('/api/onboarding');
  applyFontSize(state.onboarding.font_size || 'extra');
  state.profile = state.onboarding.profile;
  seedOnboardingAnswers(state.profile);
  state.selectedTests = new Set(state.onboarding.selected_tests || []);
  if (
    openCompletedMessengerAccount
    && state.onboarding.status === 'complete'
    && state.onboarding.intro_seen
  ) {
    return openMainApp({ skipIntro:true });
  }
  if (state.onboarding.status === 'complete') {
    if (
      state.onboarding.payment_status === 'skipped'
      && !state.onboarding.intro_seen
    ) {
      $('#onboarding').classList.remove('hidden');
      $('#appShell').classList.add('hidden');
      return renderExamSkipCompletion();
    }
    if (
      state.onboarding.selected_tests?.length
      && ['demo_paid','paid_online','pay_at_exam'].includes(state.onboarding.payment_status)
      && !state.onboarding.intro_seen
    ) {
      $('#onboarding').classList.remove('hidden');
      $('#appShell').classList.add('hidden');
      return renderExamCompletion();
    }
    return openMainApp();
  }
  $('#onboarding').classList.remove('hidden');
  $('#appShell').classList.add('hidden');
  if (state.onboarding.status === 'appearance') renderAppearance();
  else if (state.onboarding.status === 'not_medical_exam') renderNotMedicalExamExplanation();
  else if (state.onboarding.status === 'payment') renderPayment();
  else if (state.onboarding.status === 'exams') {
    if (isMarketerVariantC() && !state.onboarding.marketer_result_seen
      && !state.onboarding.questionnaire_skipped) renderMarketerQuestionnaireResult();
    else renderExamSelection();
  }
  else renderQuestion();
}

function renderRequiredStandardOnboarding() {
  if (!state.onboarding) return false;
  if (state.returnToChatAfterExaminations && state.onboarding.intro_seen) return false;
  const onboarding = state.onboarding;
  const finalScreenRequired = onboarding.status === 'complete'
    && !onboarding.intro_seen
    && (onboarding.payment_status === 'skipped' || Boolean(onboarding.selected_tests?.length));
  if (onboarding.status === 'complete' && !finalScreenRequired) return false;
  $('#onboarding').classList.remove('hidden');
  $('#appShell').classList.add('hidden');
  if (finalScreenRequired) {
    if (onboarding.payment_status === 'skipped') renderExamSkipCompletion();
    else renderExamCompletion();
  } else if (onboarding.status === 'appearance') renderAppearance();
  else if (onboarding.status === 'not_medical_exam') renderNotMedicalExamExplanation();
  else if (onboarding.status === 'payment') renderPayment();
  else if (onboarding.status === 'exams') {
    if (isMarketerVariantC() && !onboarding.marketer_result_seen
      && !onboarding.questionnaire_skipped) renderMarketerQuestionnaireResult();
    else renderExamSelection();
  }
  else renderQuestion();
  return true;
}

async function openMainApp({ skipIntro = false, allowIncompleteOnboarding = false } = {}) {
  if (!allowIncompleteOnboarding && renderRequiredStandardOnboarding()) return false;
  const needsGeneralGuide = state.onboarding?.status === 'complete'
    && !state.chatGuidesSeen.has('general')
    && (state.conversationType === 'general' || !state.mainInitialized);
  if (needsGeneralGuide) {
    state.postOnboardingFlowBlocked = true;
    state.postOnboardingConsultationPending = true;
  }
  state.returnToChatAfterExaminations = false;
  state.healthPassportCheckupMetric2 = false;
  $('#welcomeScreen').classList.add('hidden');
  $('#psychologyEntryScreen').classList.add('hidden');
  $('#authGate').classList.add('hidden');
  $('#onboarding').classList.add('hidden');
  $('#entryDirectionScreen').classList.add('hidden');
  setEntryDirectionReturn(false);
  $('#appShell').classList.remove('hidden');
  if (!state.mainInitialized) await initMainApp();
  trackEvent('chat_opened', { screen:'chat' });
  const passportOffered = await maybeOfferHealthPassport();
  if (!passportOffered && state.postOnboardingFlowBlocked) {
    state.postOnboardingFlowBlocked = false;
    maybeOpenChatGuide();
  }
  if (!skipIntro && !state.onboarding?.intro_seen) {
    installAfterCapabilities = false;
    requestAnimationFrame(openCapabilities);
  }
  else if (!passportOffered) scheduleInstallOffer();
  if (state.messengerLinkJustCompleted) {
    const provider = state.messengerLinkJustCompleted;
    state.messengerLinkJustCompleted = '';
    requestAnimationFrame(() => openMessengerLinkModal({source:'return', justLinked:provider}));
  }
  return true;
}

$('#onboardingContent').addEventListener('click', async event => {
  const selectOption = event.target.closest('[data-masterclass-select-value]');
  if (selectOption) {
    const select = selectOption.closest('[data-masterclass-select]');
    const input = select.querySelector('input[type="hidden"]');
    input.value = selectOption.dataset.masterclassSelectValue;
    select.querySelector('.masterclass-select-trigger span').textContent = selectOption.querySelector('span').textContent;
    select.classList.add('has-value');
    select.classList.remove('invalid');
    select.querySelectorAll('[role="option"]').forEach(option => {
      option.setAttribute('aria-selected', String(option === selectOption));
    });
    closeMasterclassDropdowns();
    input.dispatchEvent(new Event('change', {bubbles:true}));
    return;
  }
  const selectTrigger = event.target.closest('.masterclass-select-trigger');
  if (selectTrigger) {
    toggleMasterclassDropdown(selectTrigger.closest('[data-masterclass-select]'));
    return;
  }
  closeMasterclassDropdowns();
  const masterclassPanel = event.target.closest('[data-masterclass-panel]')?.dataset.masterclassPanel;
  if (masterclassPanel) {
    toggleMasterclassBurnoutPanel(masterclassPanel);
    return;
  }
  const masterclassAction = event.target.closest('[data-masterclass-action]')?.dataset.masterclassAction;
  if (masterclassAction) {
    if (['telegram','max','continue-account'].includes(masterclassAction)) {
      await continueMasterclassEntry(masterclassAction);
    } else if (masterclassAction === 'anonymous') {
      state.masterclassAnonymousPending = true;
      trackMasterclassAction('anonymous', 'masterclass_landing');
      trackEvent('anonymous_warning_viewed', {screen:'masterclass_landing',context:'masterclass'});
      $('#anonymousWarning').classList.remove('hidden');
    } else if (masterclassAction === 'open-psychology-chat') {
      trackMasterclassAction('open_psychology_chat', 'masterclass_burnout');
      trackMasterclassScreen('masterclass_chat_confirmation');
      trackEvent('masterclass_psychology_chat_confirmation_viewed', {screen:'masterclass_burnout', context:'masterclass'});
      $('#masterclassChatConfirmation').classList.remove('hidden');
    } else if (masterclassAction === 'download-practices') {
      downloadMasterclassPractices();
    }
    return;
  }
  const resultAction = event.target.closest('[data-result-action]')?.dataset.resultAction;
  if (resultAction) {
    if (resultAction === 'begin') {
      const identified = Boolean(
        state.identity?.authenticated || linkedMessengerProviders().size,
      );
      trackResultAction(identified ? 'continue_identified' : 'continue', 'result_welcome');
      if (identified) renderResultTube();
      else renderResultMessenger();
    }
    else if (resultAction === 'save-tube') await saveResultTube();
    else if (resultAction === 'link-messenger') {
      trackResultAction('link_messenger', 'result_messenger');
      openMessengerLinkModal({source:'result_flow'});
    }
    else if (resultAction === 'continue-to-tube') {
      trackResultAction('continue', 'result_messenger');
      renderResultTube();
    }
    else if (resultAction === 'retry-search') {
      trackResultAction('retry', currentOnboardingAnalyticsScreen);
      await searchResultDocuments();
    }
    else if (resultAction === 'notify') await requestResultNotification();
    else if (resultAction === 'open-chat') await finishResultFlow({openResults:state.resultFlowDocuments.length > 0});
    return;
  }
  const choice = event.target.closest('[data-choice]');
  if (choice) {
    const question = activeOnboardingQuestions()[state.onboardingStep];
    trackOnboardingAction('select_option', `question_${question.key}`);
    state.onboardingAnswers[question.key] = choice.dataset.choice;
    renderQuestion();
    return;
  }
  const appearance = event.target.closest('.appearance-choice[data-size]');
  if (appearance) {
    trackOnboardingAction(`size_${appearance.dataset.size}`, 'appearance');
    applyFontSize(appearance.dataset.size);
    renderAppearance();
    return;
  }
  const card = event.target.closest('[data-test-card]');
  if (card) {
    const id = card.dataset.testCard;
    const scrollPosition = {
      examList:card.closest('.exam-list')?.scrollTop || 0,
      onboarding:$('#onboarding').scrollTop || 0,
    };
    const selection = selectExamination(id);
    if (!selection.changed) return;
    if (marketerOfferActive()) {
      if (!selection.removing) state.marketerExpandedTests.add(id);
      sendOfferGoal('offer_package_toggle',{
        package:id,
        selected:selection.removing ? 'no' : 'yes',
      });
      trackOnboardingAction('toggle_package', examSelectionAnalyticsScreen());
    }
    trackEvent(selection.removing ? 'examination_deselected' : 'examination_selected', {
      exam_id:id,
      recommended:(state.onboarding.recommended_test_ids || []).includes(id),
      selected_count:state.selectedTests.size,
    });
    if (!selection.removing && !marketerOfferActive()) {
      trackOnboardingAction('select_exam', examSelectionAnalyticsScreen());
    }
    renderExamSelection(scrollPosition);
    return;
  }
  const action = event.target.closest('[data-onboarding-action]')?.dataset.onboardingAction;
  if (!action) return;
  if (action === 'next') nextQuestion();
  else if (action === 'marketer-result-continue') {
    trackOnboardingAction('continue','questionnaire_results');
    state.onboarding = await api('/api/onboarding/marketer-result-seen',{method:'POST',body:'{}'});
    state.profile = state.onboarding.profile;
    renderExamSelection();
  }
  else if (action === 'marketer-result-decline') {
    trackOnboardingAction('decline','questionnaire_results');
    state.onboarding = await api('/api/onboarding/marketer-result-seen',{method:'POST',body:'{}'});
    state.profile = state.onboarding.profile;
    renderExamSkipConfirmation();
  }
  else if (action === 'marketer-result-back') renderMarketerQuestionnaireResult();
  else if (action === 'toggle-marketer-card') {
    const testId = event.target.closest('[data-test-id]')?.dataset.testId;
    if (testId) {
      if (state.marketerExpandedTests.has(testId)) state.marketerExpandedTests.delete(testId);
      else state.marketerExpandedTests.add(testId);
      trackOnboardingAction('toggle_details',examSelectionAnalyticsScreen());
      renderExamSelection({onboarding:$('#onboarding').scrollTop || 0});
    }
  }
  else if (action === 'not-medical-exam-back') await returnFromNotMedicalExam();
  else if (action === 'not-medical-exam-continue') await continueFromNotMedicalExam();
  else if (action === 'back') { const question = activeOnboardingQuestions()[state.onboardingStep]; try { captureQuestionAnswer({trackAction:false}); } catch {} trackOnboardingAction('back', `question_${question.key}`); trackEvent('question_back', { step_number:state.onboardingStep + 1 }); state.onboardingStep -= 1; renderQuestion(); }
  else if (action === 'question-body-map') { openQuestionnaireBodyMap(); }
  else if (action === 'question-back') { if (state.returnToChatAfterExaminations) editProfileFromChatExamFlow(); else { state.onboardingStep = activeOnboardingQuestions().length - 1; renderQuestion(); } }
  else if (action === 'open-exam-catalog-info') { trackOnboardingAction('catalog_info', 'exam_selection'); renderExamCatalogInfo(); }
  else if (action === 'close-exam-catalog-info') { trackOnboardingAction('back', 'exam_catalog'); renderExamSelection(); }
  else if (action === 'toggle-marketer-all') {
    state.marketerAllPackagesExpanded = !state.marketerAllPackagesExpanded;
    trackOnboardingAction(state.marketerAllPackagesExpanded ? 'show_all' : 'hide_all', examSelectionAnalyticsScreen());
    renderExamSelection({onboarding:$('#onboarding').scrollTop || 0});
  }
  else if (action === 'open-results-preview') {
    sendOfferGoal('offer_benefits_open');
    state.examResultsPreviewScroll = {
      examList:$('#onboardingContent .exam-list')?.scrollTop || 0,
      onboarding:$('#onboarding').scrollTop || 0,
    };
    renderExamResultsPreview();
  }
  else if (action === 'close-results-preview') {
    trackEvent('exam_results_preview_closed', {screen:examSelectionAnalyticsScreen()});
    trackOnboardingAction('back', 'exam_results_preview');
    const scrollPosition = state.examResultsPreviewScroll || null;
    state.examResultsPreviewScroll = null;
    renderExamSelection(scrollPosition);
  }
  else if (action === 'preview-specialist-analysis') {
    trackEvent('exam_results_preview_specialist_clicked', {screen:examSelectionAnalyticsScreen()});
    trackOnboardingAction('specialist', 'exam_results_preview');
    $('#examResultsSpecialistStatus')?.classList.remove('hidden');
  }
  else if (action === 'start-exams') { const sourceScreen = currentOnboardingAnalyticsScreen; const afterObjection = sourceScreen === 'exam_objection'; const actionId = sourceScreen === 'exam_catalog' ? 'choose' : afterObjection && state.onboarding?.questionnaire_skipped ? 'choose_no_questionnaire' : afterObjection ? 'choose' : 'view_options'; trackOnboardingAction(actionId, sourceScreen); trackEvent('funnel_action', {stage:'examinations_offer',action:afterObjection ? 'choose_after_objection' : 'view_options'}); trackEvent('examinations_opened', { screen:'examinations' }); if (marketerOfferActive() && afterObjection && state.marketerRetentionPackageId) { state.selectedTests.add(state.marketerRetentionPackageId); state.marketerExpandedTests.add(state.marketerRetentionPackageId); sendOfferGoal('retain_back',{package:state.marketerRetentionPackageId}); } renderExamSelection(); }
  else if (action === 'exam-offer') { const skippedQuestionnaire = Boolean(state.onboarding?.questionnaire_skipped); trackOnboardingAction('back', examSelectionAnalyticsScreen()); trackEvent('funnel_action', {stage:'examinations_options',action:skippedQuestionnaire ? 'options_back_non_medical' : 'options_back'}); if (state.returnToChatAfterExaminations) { state.selectedTests = new Set(state.onboarding?.selected_tests || []); renderCurrentExamSelectionSummary(); } else if (skippedQuestionnaire) { renderNotMedicalExamExplanation(); } else { state.onboardingStep = activeOnboardingQuestions().length - 1; renderQuestion(); } }
  else if (action === 'review-exam-skip') { const fromOptions = Boolean($('#onboardingContent .exam-list')) || marketerOfferActive(); const source = event.target.closest('[data-decline-source]')?.dataset.declineSource || 'button'; trackOnboardingAction(marketerOfferActive() ? 'decline' : fromOptions ? 'nothing' : 'skip', fromOptions ? examSelectionAnalyticsScreen() : 'exam_offer'); trackEvent('funnel_action', {stage:fromOptions ? 'examinations_options' : 'examinations_offer',action:fromOptions ? 'nothing_selected' : 'skip'}); trackEvent('examinations_skip_clicked', { selected_count:state.selectedTests.size }); sendOfferGoal('offer_decline',{source}); renderExamSkipConfirmation(); }
  else if (action === 'confirm-skip-exams') { trackOnboardingAction('refuse', 'exam_objection'); trackEvent('funnel_action', {stage:'examinations_offer',action:'refuse'}); trackEvent('examinations_skipped', { screen:'examinations_skip' }); sendOfferGoal('retain_decline'); submitExamSelection(true); }
  else if (action === 'continue-payment') { submitExamSelection(false); }
  else if (action === 'back-to-exams') { trackOnboardingAction('back', 'payment'); renderExamSelection(); }
  else if (action === 'close-pre-exam-reminder') await closePreExamReminder();
  else if (action === 'close-payment-review') {
    trackOnboardingAction('close', 'payment');
    const orderId = state.paymentReviewOrderId;
    await openMainApp({skipIntro:true});
    state.paymentReviewSource = '';
    state.paymentReviewOrderId = '';
    await openPurchases({highlightOrderId:orderId});
  }
  else if (action === 'pay-online') {
    sendMarketerMetrikaGoal('klick_online', {screen:'payment', action:'click'});
    startOnlinePayment();
  }
  else if (action === 'pay-at-exam') { confirmPaymentAtExam(); }
  else if (action === 'back-to-payment') await returnToOnlinePayment();
  else if (action === 'back-to-consultation-payment') await returnToConsultationPayment();
  else if (action === 'back-to-psychology-session-payment') await returnToPsychologySessionPayment();
  else if (action === 'pay-consultation') await startConsultationPayment();
  else if (action === 'cancel-consultation-payment') {
    state.paymentReviewSource = '';
    state.paymentReviewOrderId = '';
    state.paymentReviewConversationId = '';
    await openMainApp({skipIntro:true});
    await openConsultations();
  }
  else if (action === 'open-paid-consultation-chat') await finishConsultationPayment(false);
  else if (action === 'open-consultations-after-payment') await finishConsultationPayment(true);
  else if (action === 'pay-psychology-session') await startPsychologySessionPayment();
  else if (action === 'cancel-psychology-session-payment') {
    trackMasterclassAction('back', 'psychology_session_payment');
    const conversationId = state.paymentReviewConversationId;
    state.paymentReviewSource = '';
    state.paymentReviewOrderId = '';
    state.paymentReviewConversationId = '';
    state.paymentReceiptEmail = '';
    await openMainApp({skipIntro:true, allowIncompleteOnboarding:true});
    if (conversationId) await openConversation(conversationId);
    openPsychologyPackages();
  }
  else if (action === 'open-psychology-session-chat') await finishPsychologySessionPayment(false);
  else if (action === 'open-psychology-sessions-after-payment') await finishPsychologySessionPayment(true);
  else if (action === 'leave-payment-result') await leavePaymentResult();
  else if (action === 'open-purchases') openPurchases();
  else if (action === 'open-purchases-after-payment') await finishPaymentSuccess(true);
  else if (action === 'continue-after-payment') await finishPaymentSuccess(false);
  else if (action === 'check-payment') { const orderId = event.target.closest('[data-order-id]')?.dataset.orderId; if (orderId) { const url = new URL(location.href); url.searchParams.set('payment_return', orderId); if (state.returnToChatAfterExaminations) url.searchParams.set('return_to_chat', '1'); history.replaceState({}, '', url); handlePaymentReturn(); } }
  else if (action === 'edit-current-exams') { trackEvent('funnel_action', {stage:'chat_examinations',action:'edit_selection'}); renderExamSelection(); }
  else if (action === 'close-current-exams') {
    if (state.healthPassportCheckupMetric2) {
      trackOnboardingAction('close', 'health_passport_checkups');
    }
    openMainApp({ skipIntro:true });
  }
  else if (action === 'open-app') openMainApp();
  else if (action === 'install-after-exams') { trackOnboardingAction('install', 'completion'); trackEvent('install_clicked', { screen:'exam_completion' }); finishExamOnboarding(true); }
  else if (action === 'later-after-exams') { trackOnboardingAction('later', 'completion'); trackEvent('install_dismissed', { screen:'exam_completion' }); finishExamOnboarding(false); }
  else if (action === 'link-messenger-after-exams') { trackOnboardingAction('link_messenger', 'completion'); openMessengerLinkModal({source:'exam_completion'}); }
  else if (action === 'install-after-skip') { trackOnboardingAction('install', 'completion_skipped'); trackEvent('install_clicked', { screen:'exam_skip_completion' }); finishExamOnboarding(true); }
  else if (action === 'continue-after-skip') { trackOnboardingAction('continue', 'completion_skipped'); trackEvent('install_dismissed', { screen:'exam_skip_completion' }); finishExamOnboarding(false); }
  else if (action === 'link-messenger-after-skip') { trackOnboardingAction('link_messenger', 'completion_skipped'); openMessengerLinkModal({source:'exam_skip_completion'}); }
  else if (action === 'skip-medical-exam') skipMedicalExam();
  else if (action === 'save-appearance') { trackOnboardingAction('continue', 'appearance'); saveAppearance(); }
});

$('#onboardingContent').addEventListener('submit', async event => {
  if (event.target.id !== 'masterclassProfileForm') return;
  event.preventDefault();
  await saveMasterclassProfile(event.target);
});

$('#onboardingContent').addEventListener('change', event => {
  if (event.target.closest('#masterclassBurnoutQuiz')) updateMasterclassBurnoutResult();
});

$('#onboardingContent').addEventListener('input', event => {
  if (event.target.id !== 'onboardingInput') return;
  const questions = activeOnboardingQuestions();
  const question = questions[state.onboardingStep];
  const nextButton = $('#onboardingContent [data-onboarding-action="next"]');
  if (nextButton) nextButton.textContent = onboardingNextLabel(
    question, event.target.value, state.onboardingStep === questions.length - 1,
  );
});
$('#onboardingContent').addEventListener('focusin', event => {
  if (!event.target.matches('.onboarding-input-area') || !window.matchMedia('(max-width: 720px)').matches) return;
  setTimeout(() => {
    $('#onboardingContent .onboarding-actions')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, 180);
});

function visibleAssistant(agent) {
  return state.conversationType === 'masterclass_psychology'
    ? {...agent, name:'Вита', role:'Помощник-психолог', initials:'В'}
    : agent;
}

function setActiveAgent(id) {
  state.active = 'manager';
  const agent = visibleAssistant(AGENTS.manager);
  $('#headerAvatar').textContent = agent.initials;
  $('#headerName').textContent = agent.name;
  $('#headerRole').textContent = agent.role;
}

const labInterpretationSections = [
  { id:'summary', title:'Общая картина', icon:'✓', tone:'summary', test:/общ(?:ий|ая)\s+(?:вывод|картин)|коротк(?:ий|ая)\s+.*вывод/i },
  { id:'normal', title:'В пределах референсов', icon:'●', tone:'normal', test:/пределах\s+референс|в\s+норме|без\s+отклонен/i },
  { id:'deviations', title:'На что обратить внимание', icon:'!', tone:'attention', test:/отклонен|обратить\s+внимание|вне\s+референс/i },
  { id:'connections', title:'Связи и ограничения', icon:'↔', tone:'context', test:/связ(?:и|ь)\s+между|ограничен.*интерпретац|важн.*ограничен/i },
  { id:'next', title:'Что делать дальше', icon:'→', tone:'next', test:/обсудить\s+со\s+специалист|что\s+делать|следующ(?:ий|ие)\s+шаг|когда\s+.*сделать/i },
];

function labRichTextMarkup(value) {
  return window.ConsiliumRichText.render(value);
}
function labInterpretationMarkup(text, metadata = {}) {
  const raw = String(text || '').replace(/\r/g, '').trim();
  const buckets = new Map();
  const intro = [];
  let active = null;
  for (const originalLine of raw.split('\n')) {
    const line = originalLine.trim();
    if (!line) {
      if (active) buckets.get(active).push('');
      else intro.push('');
      continue;
    }
    const cleaned = line
      .replace(/^#{1,4}\s*/, '')
      .replace(/^\*\*(.*?)\*\*:?\s*$/, '$1')
      .replace(/^\d+[.)]\s*/, '')
      .replace(/:$/, '')
      .trim();
    const section = labInterpretationSections.find(item => item.test.test(cleaned));
    if (section && cleaned.length <= 150) {
      active = section.id;
      if (!buckets.has(active)) buckets.set(active, []);
      const colon = line.indexOf(':');
      if (colon >= 0 && line.slice(colon + 1).trim()) buckets.get(active).push(line.slice(colon + 1).trim());
      continue;
    }
    (active ? buckets.get(active) : intro).push(line);
  }
  if (intro.join('').trim()) {
    const target = buckets.has('summary') ? 'details' : 'summary';
    if (!buckets.has(target)) buckets.set(target, []);
    buckets.set(target, [...intro, ...buckets.get(target)]);
  }
  if (!buckets.size) buckets.set('details', [raw]);
  const scope = metadata.document_id === 'all'
    ? 'Все документы проанализированы вместе'
    : 'Проанализирован выбранный документ';
  const cards = [];
  for (const [id, lines] of buckets) {
    const section = labInterpretationSections.find(item => item.id === id) || {
      id:'details', title:'Подробная расшифровка', icon:'≡', tone:'context',
    };
    const body = lines.join('\n').trim();
    if (!body) continue;
    const initiallyOpen = ['summary', 'deviations'].includes(id);
    cards.push(`<details class="lab-report-section ${section.tone}" ${initiallyOpen ? 'open' : ''}>
      <summary><i>${section.icon}</i><strong>${section.title}</strong><span></span></summary>
      <div class="lab-report-body">${labRichTextMarkup(body)}</div>
    </details>`);
  }
  return `<div class="lab-report">
    <div class="lab-report-heading"><i>▤</i><div><strong>Расшифровка результатов</strong><small>${scope} · с учётом данных анкеты</small></div></div>
    <div class="lab-report-sections">${cards.join('')}</div>
    <p class="lab-report-disclaimer">Расшифровка помогает понять результаты, но не заменяет диагноз и очную консультацию врача.</p>
  </div>`;
}

function attachmentTypeLabel(item) {
  const mime = String(item.type || '').toLowerCase();
  const extension = String(item.name || '').split('.').pop().toUpperCase();
  if (mime === 'application/pdf') return 'PDF';
  if (mime === 'text/csv') return 'CSV';
  if (mime.startsWith('text/')) return extension === 'CSV' ? 'CSV' : 'TXT';
  return extension && extension.length <= 5 ? extension : 'ФАЙЛ';
}

function chatAttachmentMarkup(item) {
  const mime = String(item.type || '').toLowerCase();
  const isImage = mime.startsWith('image/');
  const rawPreview = item.thumbnail_url || '';
  const preview = isImage && String(rawPreview).startsWith('data:image/')
    ? String(rawPreview) : attachmentUrl(rawPreview);
  const originalUrl = attachmentUrl(item.url);
  const openUrl = originalUrl || preview;
  const downloadUrl = attachmentUrl(item.download_url) || originalUrl || preview;
  const name = item.name || 'Файл';
  const actions = openUrl || downloadUrl
    ? `<div class="message-attachment-actions">
        ${openUrl ? `<button type="button" data-attachment-open="${escapeAttr(openUrl)}" data-attachment-name="${escapeAttr(name)}" data-attachment-type="${escapeAttr(mime)}">Открыть</button>` : ''}
        ${downloadUrl ? `<button type="button" data-attachment-download="${escapeAttr(downloadUrl)}" data-attachment-name="${escapeAttr(name)}">Скачать</button>` : ''}
      </div>` : '';
  if (isImage && preview) {
    return `<figure class="message-photo">
      ${openUrl ? `<button type="button" class="message-photo-preview" data-attachment-open="${escapeAttr(openUrl)}" data-attachment-name="${escapeAttr(name)}" data-attachment-type="${escapeAttr(mime)}" aria-label="Открыть ${escapeAttr(name)}">` : ''}
      <img src="${escapeAttr(preview)}" alt="${escapeAttr(name)}" loading="lazy">
      ${openUrl ? '</button>' : ''}
      <figcaption><span>${escapeHtml(name)}</span>${actions}</figcaption>
    </figure>`;
  }
  return `<article class="message-document${openUrl ? '' : ' unavailable'}">
    <span class="message-document-icon" aria-hidden="true">${escapeHtml(attachmentTypeLabel(item))}</span>
    <div class="message-document-copy"><strong>${escapeHtml(name)}</strong><small>${openUrl ? 'Документ' : 'Оригинал недоступен'}</small></div>
    ${actions}
  </article>`;
}

let attachmentViewerObjectUrl = '';

function closeAttachmentViewer() {
  $('#attachmentViewer').classList.add('hidden');
  $('#attachmentViewerBody').replaceChildren();
  $('#attachmentViewerStatus').classList.remove('hidden');
  $('#attachmentViewerStatus').textContent = 'Загружаем файл…';
  $('#attachmentViewerDownload').classList.add('hidden');
  $('#attachmentViewerDownload').removeAttribute('href');
  if (attachmentViewerObjectUrl) URL.revokeObjectURL(attachmentViewerObjectUrl);
  attachmentViewerObjectUrl = '';
}

async function attachmentBlob(url, onProgress = null) {
  const response = await fetch(url, {credentials:'same-origin', cache:'no-store'});
  if (!response.ok) {
    let message = 'Не удалось загрузить файл';
    try { message = (await response.json()).detail || message; } catch {}
    throw new Error(message);
  }
  if (typeof onProgress !== 'function' || !response.body) return response.blob();
  const total = Number(response.headers.get('Content-Length')) || 0;
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  onProgress(total ? 0 : null, received, total);
  while (true) {
    const {done, value} = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
    onProgress(total ? received / total * 100 : null, received, total);
  }
  return new Blob(chunks, {type:response.headers.get('Content-Type') || 'application/octet-stream'});
}

async function openAttachmentViewer(button) {
  const url = button.dataset.attachmentOpen;
  const name = button.dataset.attachmentName || 'Документ';
  const declaredType = String(button.dataset.attachmentType || '').toLowerCase();
  if (!url) return;
  closeAttachmentViewer();
  $('#attachmentViewerTitle').textContent = name;
  $('#attachmentViewer').classList.remove('hidden');
  try {
    const blob = await attachmentBlob(url);
    const mime = String(blob.type || declaredType).toLowerCase();
    if (mime === 'text/html' && declaredType && declaredType !== 'text/html') {
      throw new Error('Оригинал этого вложения не сохранился. Отправьте файл в чат ещё раз.');
    }
    attachmentViewerObjectUrl = URL.createObjectURL(blob);
    const body = $('#attachmentViewerBody');
    if (mime.startsWith('image/')) {
      const image = document.createElement('img');
      image.src = attachmentViewerObjectUrl;
      image.alt = name;
      body.append(image);
    } else if (mime === 'application/pdf') {
      const frame = document.createElement('iframe');
      frame.src = attachmentViewerObjectUrl;
      frame.title = name;
      body.append(frame);
    } else if (mime.startsWith('text/')) {
      const pre = document.createElement('pre');
      pre.textContent = await blob.text();
      body.append(pre);
    } else {
      const note = document.createElement('p');
      note.textContent = 'Предпросмотр для этого формата недоступен. Файл можно скачать.';
      body.append(note);
    }
    $('#attachmentViewerStatus').classList.add('hidden');
    const download = $('#attachmentViewerDownload');
    download.href = attachmentViewerObjectUrl;
    download.download = name;
    download.classList.remove('hidden');
  } catch (error) {
    $('#attachmentViewerStatus').textContent = error.message;
  }
}

async function downloadAttachment(button) {
  const original = button.textContent;
  const name = button.dataset.attachmentName || 'файл';
  button.disabled = true;
  button.textContent = 'Скачиваем…';
  beginUserProgress(`Скачиваем «${name}»…`, true);
  try {
    const blob = await attachmentBlob(button.dataset.attachmentDownload, percent => {
      updateUserProgress(percent, Number.isFinite(percent)
        ? `Скачиваем «${name}» — ${Math.round(percent)}%`
        : `Скачиваем «${name}»…`);
    });
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = button.dataset.attachmentName || 'file';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    button.textContent = 'Скачано ✓';
  } catch (error) {
    button.textContent = 'Ошибка';
    addSystemError(error.message);
  } finally {
    endUserProgress();
    button.disabled = false;
    setTimeout(() => { if (button.isConnected) button.textContent = original; }, 1200);
  }
}

function addMessage(sender, text, agentId = state.active, urgent = false, createdAt = null, metadata = {}) {
  const messageId = Number(metadata._message_id || 0);
  if (messageId) {
    state.lastMessageId = Math.max(state.lastMessageId, messageId);
    const existing = messages.querySelector(`[data-message-id="${messageId}"]`);
    if (existing) return existing;
  }
  const agent = visibleAssistant(AGENTS[agentId] || AGENTS.manager);
  const humanManager = sender === 'agent' && metadata.sender_type === 'human_manager';
  const humanRole = metadata.staff_role === 'doctor'
    ? 'Врач-специалист' : metadata.staff_role === 'psychologist' ? 'Психолог' : 'Менеджер';
  const wrapper = document.createElement('div');
  const labInterpretation = sender === 'agent' && metadata.action === 'lab_interpretation';
  const weightConclusion = sender === 'agent' && metadata.action === 'weight_program_conclusion';
  wrapper.className = `message-row ${sender}${urgent ? ' urgent' : ''}${humanManager ? ' human-manager' : ''}${labInterpretation ? ' lab-interpretation' : ''}${weightConclusion ? ' weight-conclusion' : ''}`;
  if (messageId) wrapper.dataset.messageId = String(messageId);
  const date = createdAt ? new Date(createdAt) : new Date();
  const time = new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit' }).format(date);
  const attachmentMarkup = (metadata.attachments || []).map(chatAttachmentMarkup).join('');
  const cached = metadata.action === 'lab_interpretation' && metadata.interpretation_cached
    ? '<b class="special-label">Сохранённая расшифровка</b>' : '';
  const labDocuments = sender === 'agent'
    ? labDocumentsMarkup(
        metadata.lab_result_documents || [], 'message',
        metadata.action !== 'specialist_analysis_request',
      ) : '';
  const assistantContent = labInterpretation
    ? labInterpretationMarkup(text, metadata)
    : weightConclusion
      ? `<article class="weight-conclusion-card"><header><i>✓</i><div><strong>Ваш анализ питания готов</strong><small>Итоги 14-дневного марафона</small></div></header><div class="weight-conclusion-content">${formatAssistantText(text)}</div></article>`
      : formatAssistantText(text);
  const reofferAction = sender === 'agent' && metadata.action === 'checkup_reoffer'
    ? `<button type="button" class="message-checkup-reoffer" data-checkup-reoffer="${escapeAttr(metadata.access_token || '')}">${escapeHtml(metadata.action_label || 'Выбрать чек-апы →')}</button>`
    : '';
  const reminderAction = sender === 'agent' && metadata.action === 'weight_reminder_setup'
    ? `<button type="button" class="message-checkup-reoffer message-reminder-setup" data-weight-reminder-setup="${escapeAttr(metadata.reminder_type || 'custom')}">⏰ ${escapeHtml(metadata.action_label || 'Настроить напоминание')}</button>`
    : '';
  const weightDiaryAction = sender === 'agent' && metadata.weight_diary_open
    ? `<button type="button" class="message-checkup-reoffer" data-weight-diary-open>${escapeHtml(metadata.action_label || 'Открыть дневник')}</button>`
    : '';
  const messengerLinkAction = sender === 'agent' && (metadata.action === 'weight_messenger_link' || metadata.weight_messenger_link)
    ? `<div class="message-messenger-actions"><button type="button" class="message-checkup-reoffer message-messenger-link" data-weight-messenger-link>↗ ${escapeHtml(metadata.weight_messenger_label || (metadata.action === 'weight_messenger_link' ? metadata.action_label : '') || 'Привязать мессенджер')}</button>${metadata.weight_messenger_dismiss ? '<button type="button" class="message-messenger-dismiss" data-weight-messenger-dismiss>Больше не предлагать</button>' : ''}</div>`
    : '';
  const bodyParametersAction = sender === 'agent' && metadata.weight_body_prompt
    ? `<div class="message-messenger-actions message-body-actions"><button type="button" class="message-checkup-reoffer" data-weight-body-open>↔ Указать параметры тела</button>${metadata.weight_body_remind_later ? '<button type="button" class="message-messenger-dismiss" data-weight-body-later>Напомнить завтра</button>' : ''}</div>`
    : '';
  const mealConfirmationAction = sender === 'agent' && metadata.action === 'weight_meal_confirmation'
    ? `<div class="message-meal-confirmation-actions">
        <button type="button" class="message-checkup-reoffer" data-weight-meal-confirm>✓ ${escapeHtml(metadata.action_label || 'Всё верно')}</button>
        <button type="button" class="message-meal-edit" data-weight-meal-edit>Исправить или добавить</button>
      </div>`
    : '';
  const checkupPurchaseCancelAction = sender === 'agent'
      && metadata.action === 'checkup_purchase_handoff'
      && metadata.checkup_purchase_cancel !== false
      && !metadata.checkup_purchase_cancelled
    ? '<div class="message-messenger-actions message-checkup-purchase-actions"><button type="button" class="message-messenger-dismiss" data-checkup-purchase-cancel>Отменить заявку менеджеру</button></div>'
    : '';
  const psychologySessionPaymentAction = sender === 'agent'
      && metadata.action === 'psychology_session_payment_instruction'
    ? '<div class="message-messenger-actions message-psychology-session-actions"><button type="button" class="message-checkup-reoffer" data-psychology-sessions-open>Открыть меню сессий</button></div>'
    : '';
  const psychologySessionInvitationAction = sender === 'agent'
      && metadata.action === 'psychology_session_invitation'
      && safeUrl(metadata.meeting_url)
    ? `<div class="message-messenger-actions message-psychology-session-actions"><a class="message-checkup-reoffer" href="${escapeAttr(safeUrl(metadata.meeting_url))}" target="_blank" rel="noopener noreferrer">${escapeHtml(metadata.action_label || 'Подключиться к видеовстрече')}</a></div>`
    : '';
  const contextCompactAction = sender === 'agent' && metadata.context_limit_warning
    ? metadata.context_compacted
      ? '<div class="message-context-compaction compacted"><small>✓ Предыдущая часть диалога сжата — новый отсчёт начат</small></div>'
      : `<div class="message-context-compaction"><button type="button" class="message-checkup-reoffer" data-context-compact="${messageId}">Сжать контекст</button><small>История останется видимой. ИИ сохранит главное и начнёт новый отсчёт сообщений.</small></div>`
    : '';
  const userTextMarkup = String(text || '').trim() ? `<p>${escapeHtml(text)}</p>` : '';
  wrapper.innerHTML = sender === 'user'
    ? `<div class="bubble user-bubble">${attachmentMarkup}${userTextMarkup}<span>${time}</span></div><div class="message-send-error hidden" role="status"><span>Ошибка отправки</span><button type="button" data-message-retry>Повторить</button></div>`
    : `<div class="message-avatar">${humanManager ? (metadata.staff_role === 'doctor' ? 'В' : metadata.staff_role === 'psychologist' ? 'Ψ' : 'Ч') : agent.initials}</div><div><div class="message-author"><strong>${humanManager ? escapeHtml(metadata.manager_name || humanRole) : agent.name}</strong><span>${humanManager ? humanRole : agent.role}</span>${cached}</div><div class="bubble agent-bubble">${assistantContent}${labDocuments}${reofferAction}${reminderAction}${weightDiaryAction}${messengerLinkAction}${bodyParametersAction}${mealConfirmationAction}${checkupPurchaseCancelAction}${psychologySessionPaymentAction}${psychologySessionInvitationAction}${contextCompactAction}<span>${time}</span></div></div>`;
  messages.appendChild(wrapper);
  scrollChatToBottom();
  return wrapper;
}

function updateChatMode(aiEnabled = true, humanStatus = 'none', humanTicketId = null) {
  state.aiEnabled = Boolean(aiEnabled);
  state.humanStatus = humanStatus || 'none';
  const banner = $('#chatModeBanner');
  const newDialogButton = $('#chatModeNewDialog');
  const toggleButton = $('#chatModeToggle');
  const relevant = !state.aiEnabled || ['pending', 'connected'].includes(state.humanStatus);
  const psychologyChat = state.conversationType === 'masterclass_psychology';
  const specialist = psychologyChat ? 'психолог' : 'медицинский специалист';
  const expandable = !state.aiEnabled && relevant;
  banner.classList.toggle('hidden', !relevant);
  banner.classList.toggle('ai-paused', !state.aiEnabled);
  banner.classList.toggle('expandable', expandable);
  banner.tabIndex = expandable ? 0 : -1;
  if (!expandable) {
    banner.classList.remove('expanded');
    banner.setAttribute('aria-expanded', 'false');
    toggleButton.setAttribute('aria-expanded', 'false');
    toggleButton.setAttribute('aria-label', 'Показать подробности');
  }
  newDialogButton.classList.toggle('hidden', state.aiEnabled || !relevant);
  toggleButton.classList.toggle('hidden', state.aiEnabled || !relevant);
  input.placeholder = state.aiEnabled
    ? psychologyChat ? 'Расскажите, что вас беспокоит...' : 'Задайте вопрос о здоровье...'
    : psychologyChat ? 'Напишите психологу...' : 'Напишите медицинскому специалисту...';
  if (!relevant) return;
  $('#chatModeIcon').textContent = state.aiEnabled ? '✓' : '♙';
  $('#chatModeTitle').textContent = state.aiEnabled
    ? 'ИИ снова отвечает в этом диалоге'
    : state.humanStatus === 'connected' ? `С вами общается ${specialist}` : `Ожидаем ответа: ${specialist}`;
  $('#chatModeText').textContent = state.aiEnabled
    ? `Специалист включил ИИ${humanTicketId ? ` · обращение ${humanTicketId}` : ''}.`
    : `ИИ в этом диалоге приостановлен. Новые сообщения получит ${specialist}.`;
  $('#chatModeDetailsText').textContent = state.aiEnabled
    ? ''
    : 'Пока ожидаете ответ, вы можете продолжить общение с ИИ в новом диалоге.';
}

function toggleChatModeDetails() {
  const banner = $('#chatModeBanner');
  const toggle = $('#chatModeToggle');
  if (!banner.classList.contains('expandable')) return;
  const expanded = banner.classList.toggle('expanded');
  banner.setAttribute('aria-expanded', String(expanded));
  toggle.setAttribute('aria-expanded', String(expanded));
  toggle.setAttribute('aria-label', expanded ? 'Скрыть подробности' : 'Показать подробности');
}

function addCouncilResult(result, createdAt = null) {
  return addMessage(
    'agent', result.message?.content || '', 'manager', false, createdAt,
    { ...(result.message?.metadata || {}), _message_id:result.message?.id },
  );
}

function showTyping(agentId = 'manager') {
  $('#typing')?.remove();
  const el = document.createElement('div');
  el.className = 'message-row agent typing-row';
  el.id = 'typing';
  el.innerHTML = `<div class="message-avatar">${visibleAssistant(AGENTS[agentId] || AGENTS.manager).initials}</div><div class="typing"><i></i><i></i><i></i></div>`;
  messages.appendChild(el);
  scrollChatToBottom();
}

function resetTimeline() {
  timeline.innerHTML = `<div class="empty-state"><div class="empty-icon">⌁</div><strong>Здесь появятся следующие шаги</strong><p>Покажем, что происходит с вашим обращением и какие шаги будут дальше.</p></div>`;
}

function addTimeline(agentId, title, detail, status = 'done') {
  if (timeline.querySelector('.empty-state')) timeline.innerHTML = '';
  const agent = visibleAssistant(AGENTS[agentId] || AGENTS.manager);
  const item = document.createElement('div');
  item.className = `timeline-item ${status}`;
  item.innerHTML = `<div class="timeline-marker">${status === 'active' ? '<i></i>' : '✓'}</div><div><strong>${escapeHtml(title)}</strong><p>${escapeHtml(detail)}</p><span>${agent.name} · ${agent.role}</span></div>`;
  timeline.appendChild(item);
}

function showHandoff(fromId, toId) {
  $('#handoffBanner').classList.add('hidden');
}

function clearMessageSendError(messageRow) {
  if (!messageRow) return;
  messageRow.classList.remove('has-send-error');
  messageRow.querySelector('.message-send-error')?.classList.add('hidden');
}

function markMessageSendError(messageRow) {
  if (!messageRow) return;
  messageRow.classList.add('has-send-error');
  messageRow.querySelector('.message-send-error')?.classList.remove('hidden');
  scrollChatToBottom();
}

async function processMessage(text, options = {}) {
  if (state.processing) return;
  state.processing = true;
  beginUserProgress('Готовим ответ…');
  $('#taskStatus').textContent = state.conversationType === 'masterclass_psychology'
    ? 'Вита изучает вопрос' : 'Ольга изучает вопрос';
  $('#suggestions').classList.add('hidden');
  const outgoingAttachments = options.attachments
    ? [...options.attachments]
    : [...state.attachments];
  const userMessageRow = options.existingRow || addMessage(
    'user', text, state.active, false, null, { attachments: outgoingAttachments },
  );
  userMessageRow._retryPayload = {text, attachments:outgoingAttachments};
  clearMessageSendError(userMessageRow);
  if (!options.existingRow) clearAttachments();
  addTimeline('manager', 'Изучаю вопрос', 'Учитываю контекст и выбираю, кто лучше поможет');
  showTyping('manager');

  try {
    const result = await api('/api/chat', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: state.conversationId,
        message: text,
        attachments: outgoingAttachments,
        retry: Boolean(options.existingRow),
      }),
    });
    $('#typing')?.remove();
    state.conversationId = result.conversation_id;
    localStorage.setItem('consilium_conversation_id', state.conversationId);
    if (result.user_message?.id) {
      userMessageRow.dataset.messageId = String(result.user_message.id);
    }
    state.lastMessageId = Math.max(
      state.lastMessageId,
      Number(result.user_message?.id || 0),
      Number(result.assistant_message?.id || 0),
    );
    updateChatMode(result.ai_enabled !== false, result.human_status, result.human_ticket_id);
    if (result.assistant_message) {
      showHandoff(result.handoff_from, result.agent);
      setActiveAgent(result.agent);
      addTimeline(
        result.agent,
        result.emergency ? 'Срочная оценка' : state.conversationType === 'masterclass_psychology' ? 'Вита ответила' : 'Ольга ответила',
        result.handoff_reason,
        'active',
      );
      addMessage(
        'agent', result.assistant_message.content, result.agent, result.emergency,
        result.assistant_message.created_at,
        { ...(result.assistant_message.metadata || {}), _message_id:result.assistant_message.id },
      );
      playUserMessageSound();
    }
    state.context = result.context || state.context;
    state.urgency = result.urgency || 'routine';
    renderInsights();

    if (result.action === 'waiting_human') {
      const psychologyChat = state.conversationType === 'masterclass_psychology';
      $('#taskStatus').textContent = psychologyChat
        ? 'Сообщение ожидает ответа психолога'
        : 'Сообщение ожидает ответа специалиста';
      addTimeline(
        psychologyChat ? 'psychologist' : 'manager',
        'Сообщение передано',
        psychologyChat
          ? 'Психолог получил уведомление и увидит сообщение в своей очереди'
          : 'Специалист увидит его в своей очереди',
        'active',
      );
    } else if (result.action === 'human_preference') {
      $('#taskStatus').textContent = state.conversationType === 'masterclass_psychology'
        ? 'Сообщения ждут ответа психолога'
        : 'Сообщения ждут ответа специалиста';
    } else if (result.action === 'checkup_purchase') {
      $('#taskStatus').textContent = 'Заявка на чекап передана менеджеру';
      addTimeline('manager', 'Заявка на чекап передана', 'Менеджер поможет оформить покупку в этом диалоге', 'active');
    } else if (result.action === 'lab_results_prompt') {
      await openLabResults();
      $('#taskStatus').textContent = 'Укажите номер пробирки';
    } else if (result.human_escalation) {
      await openHumanModal();
      $('#taskStatus').textContent = 'Ожидает вашего решения · ИИ продолжает работать';
    } else {
      $('#taskStatus').textContent = result.emergency ? 'Требуется срочное действие' : 'Контекст сохранён';
    }
    if (result.assistant_message) await markConversationRead(result.conversation_id);
    await loadConversationList();
  } catch (error) {
    $('#typing')?.remove();
    markMessageSendError(userMessageRow);
    $('#taskStatus').textContent = 'Ошибка подключения';
  } finally {
    state.processing = false;
    endUserProgress();
    focusChatInput();
  }
}

function addSystemError(text) {
  const el = document.createElement('div');
  el.className = 'system-error';
  el.innerHTML = `<strong>Не удалось получить ответ</strong><p>${escapeHtml(text)}</p>`;
  messages.appendChild(el);
  scrollChatToBottom();
}

function renderInsights() {
  const context = state.context;
  const visible = context && (context.current_topic || context.user_goal || context.known_facts?.length);
  const riskBar = $('#headerRiskBar');
  const chatHeader = document.querySelector('.chat-header');
  riskBar.classList.toggle('hidden', !visible);
  chatHeader.classList.toggle('has-risk', Boolean(visible));
  if (!visible) return;
  const urgencyMap = { routine: [8, 'Плановая оценка'], soon: [38, 'Стоит заняться в ближайшее время'], urgent: [70, 'Нужна срочная оценка'], emergency: [94, 'Немедленное действие'] };
  const [position, label] = urgencyMap[state.urgency] || urgencyMap.routine;
  riskBar.dataset.urgency = state.urgency || 'routine';
  $('#urgencyMarker').style.left = `${position}%`;
  $('#urgencyLabel').textContent = label;
  $('#stateTopic').textContent = context.current_topic || 'Тема уточняется';
}

async function loadConversationList() {
  try {
    const items = await api('/api/conversations');
    applyUnreadCounts(Object.fromEntries(items.map(item => [item.id, Number(item.unread_count || 0)])));
    $('#mobileConversationCount').textContent = String(items.length);
    $('#conversationList').innerHTML = items.length ? items.map(item => `
      <button class="conversation-row ${item.id === state.conversationId ? 'active' : ''} ${Number(item.unread_count || 0) ? 'unread' : ''} ${['weight_control','masterclass_psychology'].includes(item.dialog_type) ? 'specialized' : ''} ${item.dialog_type === 'masterclass_psychology' ? 'psychology-specialized' : ''}" data-id="${item.id}">
        <span class="conversation-row-title"><strong>${escapeHtml(item.title)}</strong>${item.pinned ? '<i class="conversation-pin" aria-label="Закреплён">●</i>' : ''}${Number(item.unread_count || 0) ? `<b>${formatUnreadCount(item.unread_count)}</b>` : ''}</span>
        ${item.dialog_type === 'weight_control' ? '<span class="conversation-specialized-badge">Персональная программа</span>' : item.dialog_type === 'masterclass_psychology' ? '<span class="conversation-specialized-badge">Психологическая поддержка</span>' : ''}
        <span>${escapeHtml(conversationSummary(item))}</span><small>${formatRelative(item.updated_at)}</small>
      </button>`).join('') : '<p class="no-conversations">Пока нет сохранённых диалогов</p>';
  } catch {
    $('#mobileConversationCount').textContent = '0';
    $('#conversationList').innerHTML = '<p class="no-conversations">Не удалось загрузить диалоги</p>';
  }
}

function formatUnreadCount(count) {
  const value = Math.max(0, Number(count || 0));
  return value > 99 ? '99+' : String(value);
}

function applyUnreadCounts(counts = {}) {
  state.unreadCounts = Object.fromEntries(
    Object.entries(counts || {}).map(([id, count]) => [id, Math.max(0, Number(count || 0))]),
  );
  const total = Object.values(state.unreadCounts).reduce((sum, count) => sum + count, 0);
  const badge = $('#mobileDialogsUnread');
  badge.textContent = formatUnreadCount(total);
  badge.classList.toggle('hidden', total === 0);
  const button = $('#mobileHeaderDialogsButton');
  button.classList.toggle('has-unread', total > 0);
  button.setAttribute('aria-label', total
    ? `Открыть диалоги, новых сообщений: ${total}`
    : 'Открыть диалоги, новых сообщений нет');
  document.querySelectorAll('.conversation-row[data-id]').forEach(row => {
    const count = state.unreadCounts[row.dataset.id] || 0;
    row.classList.toggle('unread', count > 0);
    const title = row.querySelector('.conversation-row-title');
    let rowBadge = title?.querySelector('b');
    if (count && title && !rowBadge) {
      rowBadge = document.createElement('b');
      title.appendChild(rowBadge);
    }
    if (rowBadge) {
      rowBadge.textContent = formatUnreadCount(count);
      rowBadge.classList.toggle('hidden', count === 0);
    }
  });
}

async function markConversationRead(conversationId = state.conversationId) {
  if (!conversationId) return;
  try {
    const result = await api(`/api/conversations/${encodeURIComponent(conversationId)}/read`, {
      method:'POST', body:'{}',
    });
    applyUnreadCounts(result.unread_counts || {});
  } catch {}
}

function conversationSummary(item) {
  try {
    const context = JSON.parse(item.context_summary || '{}');
    const topic = String(context.current_topic || context.user_goal || '').trim();
    if (topic && topic.toLocaleLowerCase('ru') !== String(item.title || '').toLocaleLowerCase('ru')) {
      return `Тема: ${topic}`;
    }
  } catch {}
  if (item.human_status === 'pending') return item.human_recipient_role === 'psychologist'
    ? 'Ожидает ответа психолога' : 'Ожидает ответа медицинского специалиста';
  if (item.human_status === 'connected') return item.human_recipient_role === 'doctor'
    ? 'Врач-специалист подключён'
    : item.human_recipient_role === 'psychologist'
      ? 'Психолог подключён'
      : 'Менеджер подключён';
  return 'История разговора сохранена';
}

async function syncConversationUpdates() {
  if (state.processing || !state.mainInitialized) return;
  if (!state.conversationId) {
    try {
      const summary = await api('/api/conversations/unread');
      applyUnreadCounts(summary.unread_counts || {});
    } catch {}
    return;
  }
  try {
    const data = await api(
      `/api/conversations/${state.conversationId}/updates?after_id=${state.lastMessageId}`,
    );
    updateChatMode(
      data.ai_enabled, data.human_status, data.human_ticket_id,
    );
    applyUnreadCounts(data.unread_counts || {});
    for (const messageId of data.deleted_message_ids || []) {
      const numericId = Number(messageId);
      if (Number.isInteger(numericId) && numericId > 0) {
        messages.querySelector(`[data-message-id="${numericId}"]`)?.remove();
      }
    }
    let incomingMessageReceived = false;
    for (const message of data.messages || []) {
      state.lastMessageId = Math.max(state.lastMessageId, Number(message.id || 0));
      const exists = messages.querySelector(`[data-message-id="${message.id}"]`);
      if (exists) continue;
      if (message.role === 'user') {
        const attachmentKey = items => JSON.stringify((items || []).map(item => ({
          name:String(item.name || ''), type:String(item.type || ''),
        })));
        const failedRow = [...messages.querySelectorAll('.message-row.user.has-send-error')]
          .reverse()
          .find(row => !row.dataset.messageId
            && row._retryPayload?.text === message.content
            && attachmentKey(row._retryPayload?.attachments) === attachmentKey(message.metadata?.attachments));
        if (failedRow) {
          failedRow.dataset.messageId = String(message.id);
          continue;
        }
      }
      if (message.metadata?.action === 'council' && message.metadata?.opinions) {
        addCouncilResult({
          agents: message.metadata.agents || [],
          opinions: message.metadata.opinions,
          message,
        }, message.created_at);
      } else {
        addMessage(
          message.role === 'user' ? 'user' : 'agent',
          message.content,
          message.agent_id || 'manager',
          Boolean(message.metadata?.emergency),
          message.created_at,
          { ...(message.metadata || {}), _message_id:message.id },
        );
      }
      if (message.role !== 'user') incomingMessageReceived = true;
      if (message.metadata?.sender_type === 'human_manager') {
        $('#taskStatus').textContent = 'Менеджер ответил';
      }
    }
    if (incomingMessageReceived) {
      playUserMessageSound();
      await markConversationRead(state.conversationId);
    }
  } catch (error) {
    if (error.message === 'Диалог не найден') {
      state.conversationId = null;
      localStorage.removeItem('consilium_conversation_id');
      state.conversationType = 'general';
      const items = await api('/api/conversations').catch(() => []);
      const fallback = items.find(item => item.dialog_type === 'masterclass_psychology') || items[0];
      if (fallback) await openConversation(fallback.id);
      else newConversation();
    }
  }
}

async function openConversation(id) {
  if (state.processing) return;
  beginUserProgress('Открываем диалог…');
  try {
    const data = await api(`/api/conversations/${id}`);
    state.conversationId = id;
    state.conversationType = data.dialog_type || 'general';
    updateWeightControlTools();
    localStorage.setItem('consilium_conversation_id', id);
    messages.innerHTML = '';
    resetTimeline();
    state.lastMessageId = 0;
    data.messages.forEach(message => {
      state.lastMessageId = Math.max(state.lastMessageId, Number(message.id || 0));
      if (message.metadata?.action === 'council' && message.metadata?.opinions) {
        addCouncilResult({ agents: message.metadata.agents || [], opinions: message.metadata.opinions, message }, message.created_at);
      } else {
        addMessage(
          message.role === 'user' ? 'user' : 'agent', message.content,
          message.agent_id || 'manager', Boolean(message.metadata?.emergency), message.created_at,
          { ...(message.metadata || {}), _message_id:message.id },
        );
      }
    });
    setActiveAgent(data.active_agent);
    try { state.context = JSON.parse(data.context_summary || '{}'); } catch { state.context = null; }
    const medicalAgents = ['therapist','cardiologist','neurologist','dermatologist','pediatrician','psychologist'];
    const lastAssistant = [...data.messages].reverse().find(item => item.role === 'assistant' && item.metadata?.urgency && medicalAgents.includes(item.agent_id));
    state.urgency = lastAssistant?.metadata?.urgency || 'routine';
    updateChatMode(
      data.ai_enabled === undefined ? true : Boolean(data.ai_enabled),
      data.human_status, data.human_ticket_id,
    );
    renderInsights();
    $('#suggestions').classList.add('hidden');
    $('#taskStatus').textContent = 'Диалог загружен';
    await markConversationRead(id);
    await loadConversationList();
    document.body.classList.remove('show-team');
    maybeOpenChatGuide();
  } catch (error) {
    if (error.code === 'http_404' && id === state.conversationId) {
      state.conversationId = null;
      localStorage.removeItem('consilium_conversation_id');
      const items = await api('/api/conversations').catch(() => []);
      const fallback = items.find(item => item.dialog_type === 'masterclass_psychology') || items[0];
      if (fallback && fallback.id !== id) await openConversation(fallback.id);
      else newConversation();
    } else {
      console.error('Не удалось открыть диалог', error);
      addSystemError(error.message);
    }
  } finally {
    endUserProgress();
  }
}

function newConversation() {
  closeNewChatMenu();
  state.conversationId = null;
  state.conversationType = 'general';
  updateWeightControlTools();
  localStorage.removeItem('consilium_conversation_id');
  messages.innerHTML = '';
  resetTimeline();
  state.context = null;
  state.urgency = 'routine';
  state.lastMessageId = 0;
  updateChatMode(true, 'none', null);
  clearAttachments();
  renderInsights();
  setActiveAgent('manager');
  $('#suggestions').classList.remove('hidden');
  $('#taskStatus').textContent = 'Ожидает задачу';
  addMessage('agent', 'Здравствуйте! Я Ольга, ваш помощник. Задавайте вопросы о здоровье, питании, спорте или возможностях сервиса — я помогу разобраться и при необходимости предложу подключить человека.', 'manager');
  loadConversationList();
  maybeOpenChatGuide();
}

function closeNewChatMenu() {
  const menu = $('#newChatMenu');
  if (!menu) return;
  menu.classList.add('hidden');
  $('#newChatButton')?.setAttribute('aria-expanded', 'false');
}

function toggleNewChatMenu() {
  const menu = $('#newChatMenu');
  const opening = menu.classList.contains('hidden');
  menu.classList.toggle('hidden', !opening);
  $('#newChatButton').setAttribute('aria-expanded', String(opening));
}

async function startWeightControlConversation() {
  if (state.processing) return;
  closeNewChatMenu();
  state.processing = true;
  beginUserProgress('Открываем «Контроль питания»…');
  let conversation = null;
  try {
    conversation = await api('/api/conversations/weight-control', {
      method:'POST', body:'{}',
    });
  } catch (error) {
    addSystemError(error.message);
  } finally {
    state.processing = false;
    endUserProgress();
  }
  if (conversation) {
    await openConversation(conversation.id);
    document.body.classList.remove('show-team');
  }
}

async function startPsychologyConversation() {
  if (state.processing) return;
  closeNewChatMenu();
  state.processing = true;
  beginUserProgress('Открываем чат с Витой…');
  let conversation = null;
  try {
    conversation = await api('/api/conversations/psychology', {
      method:'POST', body:'{}',
    });
  } catch (error) {
    addSystemError(error.message);
  } finally {
    state.processing = false;
    endUserProgress();
  }
  if (conversation) {
    await openConversation(conversation.id);
    document.body.classList.remove('show-team');
  }
}

const WEIGHT_REMINDER_TEMPLATES = {
  breakfast: {type:'meal', title:'Завтрак', time:'09:00', message:'Время отметить завтрак. Пришлите в чат описание или фото — разберём состав и баланс.'},
  lunch: {type:'meal', title:'Обед', time:'13:00', message:'Время отметить обед. Пришлите в чат описание или фото того, что съели.'},
  dinner: {type:'meal', title:'Ужин', time:'19:00', message:'Время отметить ужин. Пришлите описание или фото — подскажу, что можно улучшить.'},
};

function updateWeightControlTools() {
  const weightVisible = state.conversationType === 'weight_control';
  const psychologyVisible = state.conversationType === 'masterclass_psychology';
  $('#weightToolsMenuWrap')?.classList.toggle('hidden', !weightVisible);
  $('#psychologySessionsMenuWrap')?.classList.toggle('hidden', !psychologyVisible);
  $('#psychologyResetMenuWrap')?.classList.toggle('hidden', !psychologyVisible);
  if (!weightVisible) closeWeightToolsMenu();
}

function openPsychologyResetConfirmation() {
  if (!state.conversationId || state.conversationType !== 'masterclass_psychology') return;
  $('#psychologyResetError').classList.add('hidden');
  $('#psychologyResetModal').classList.remove('hidden');
}

function closePsychologyResetConfirmation() {
  $('#psychologyResetModal').classList.add('hidden');
}

async function confirmPsychologyConversationReset() {
  if (state.processing || !state.conversationId) return;
  const conversationId = state.conversationId;
  const button = $('#psychologyResetConfirm');
  state.processing = true;
  button.disabled = true;
  $('#psychologyResetCancel').disabled = true;
  $('#psychologyResetError').classList.add('hidden');
  beginUserProgress('Очищаем диалог…');
  try {
    await api(`/api/conversations/${encodeURIComponent(conversationId)}/reset`, {
      method:'POST', body:'{}',
    });
    closePsychologyResetConfirmation();
    state.context = null;
    state.urgency = 'routine';
    state.psychologySessions = null;
    clearAttachments();
    state.processing = false;
    await openConversation(conversationId);
    $('#taskStatus').textContent = 'Диалог очищен';
  } catch (error) {
    $('#psychologyResetError').textContent = error.message;
    $('#psychologyResetError').classList.remove('hidden');
  } finally {
    state.processing = false;
    button.disabled = false;
    $('#psychologyResetCancel').disabled = false;
    endUserProgress();
  }
}

const CHAT_GUIDE_SLIDES = {
  general: [
    {
      target:'#messageInput',
      title:'Задайте вопрос Ольге',
      text:'Можно спросить о здоровье, питании, активности или возможностях сервиса. Ольга уточнит детали и при необходимости подключит подходящего ИИ-специалиста.',
    },
    {
      target:'#attachButton',
      title:'Добавляйте файлы',
      text:'К сообщению можно приложить фотографию, результат анализа или документ. Файлы можно открыть и скачать прямо из диалога.',
    },
    {
      target:'#capabilitiesButton',
      title:'Возможности Консилиума',
      text:'Здесь собрана краткая памятка о том, чем может помочь сервис и какие задачи доступны в приложении.',
    },
    {
      target:'#functionMenuButton',
      title:'Ваши данные и покупки',
      text:'В меню находятся профиль, история здоровья, результаты анализов, покупки, консультации и настройки приложения.',
    },
    {
      target:() => window.matchMedia('(max-width: 720px)').matches
        ? '#mobileHeaderDialogsButton' : '#newChatButton',
      title:'Выбирайте нужный чат',
      text:'Отсюда можно открыть новый обычный диалог, чат с Витой или контроль питания. История каждого чата сохраняется отдельно.',
    },
  ],
  weight_control: [
    {
      target:'#weightToolsButton',
      title:'Инструменты контроля питания',
      text:'Здесь находятся дневник питания, замеры тела, напоминания о приёмах пищи и настройка характера помощника.',
    },
    {
      target:'#messageInput',
      title:'Расскажите о питании и цели',
      text:'Пишите о рационе, режиме, голоде, сне и активности. Помощник будет учитывать историю именно этого диалога.',
    },
    {
      target:'#attachButton',
      title:'Прикладывайте фотографии',
      text:'Можно отправлять фотографии еды и документов. Это поможет точнее разобрать рацион и связанные с ним вопросы.',
    },
    {
      target:() => window.matchMedia('(max-width: 720px)').matches
        ? '#mobileHeaderDialogsButton' : '#newChatButton',
      title:'Другие диалоги',
      text:'Контроль питания хранится отдельно. Вы можете перейти к Ольге или Вите и позднее вернуться сюда без потери истории.',
    },
  ],
  masterclass_psychology: [
    {
      target:'#psychologySessionsButton',
      title:'Сессии с психологом',
      text:'Здесь находится история встреч, остаток предоплаченных 60-минутных сессий и кнопка новой заявки.',
    },
    {
      target:'#messageInput',
      title:'Напишите Вите',
      text:'Опишите ситуацию своими словами. Вита поможет разобраться в состоянии, задаст уточняющие вопросы и предложит следующий шаг.',
    },
    {
      target:'#attachButton',
      title:'Можно приложить файл',
      text:'Эта кнопка позволяет добавить фотографию или документ к сообщению, если без них трудно объяснить вопрос.',
    },
    {
      target:'#functionMenuButton',
      title:'Дополнительные функции',
      text:'В общем меню доступны ваши данные, история, покупки, настройки текста и другие возможности Консилиума.',
    },
    {
      target:() => window.matchMedia('(max-width: 720px)').matches
        ? '#mobileHeaderDialogsButton' : '#newChatButton',
      title:'Другие диалоги',
      text:'Здесь можно открыть историю переписки или перейти в другой чат. Психологический диалог останется сохранённым.',
    },
  ],
};

const CHAT_GUIDE_FINAL_COPY = {
  general:'Обучение завершено. Его можно повторить сейчас или закрыть и начать общение с Ольгой.',
  weight_control:'Обучение завершено. Его можно повторить сейчас или закрыть и перейти к контролю питания.',
  masterclass_psychology:'Обучение завершено. Его можно повторить сейчас или закрыть и начать общение с Витой.',
};

function initializeChatGuides(identity = {}) {
  state.chatGuidesSeen = new Set(
    (Array.isArray(identity.chat_guides) ? identity.chat_guides : [])
      .filter(type => Object.prototype.hasOwnProperty.call(CHAT_GUIDE_SLIDES,type)),
  );
  try {
    if (localStorage.getItem(LEGACY_PSYCHOLOGY_CHAT_GUIDE_KEY) === '1') {
      state.chatGuidesSeen.add('masterclass_psychology');
      api('/api/chat-guides/complete', {
        method:'POST', body:JSON.stringify({guide_type:'masterclass_psychology'}),
      }).catch(() => {});
    }
  } catch {}
}

function currentChatGuideType() {
  return Object.prototype.hasOwnProperty.call(CHAT_GUIDE_SLIDES,state.conversationType)
    ? state.conversationType : 'general';
}

function chatGuideTarget(slide) {
  const selector = typeof slide?.target === 'function' ? slide.target() : slide?.target;
  const target = selector ? document.querySelector(selector) : null;
  if (!target || target.getClientRects().length === 0) return null;
  return target;
}

function positionChatGuide(target) {
  const spotlight = $('#chatGuideSpotlight');
  const arrow = $('#chatGuideArrow');
  const card = $('#chatGuideCard');
  const rect = target.getBoundingClientRect();
  const padding = 7;
  const spotlightLeft = Math.max(4, rect.left - padding);
  const spotlightWidth = Math.max(1, Math.min(
    window.innerWidth - spotlightLeft - 4,
    rect.width + padding * 2,
  ));
  spotlight.style.cssText = `left:${spotlightLeft}px;top:${Math.max(4, rect.top - padding)}px;width:${spotlightWidth}px;height:${rect.height + padding * 2}px`;
  const cardWidth = Math.min(390, window.innerWidth - 28);
  card.style.width = `${cardWidth}px`;
  card.style.transform = 'none';
  card.style.left = '0px';
  card.style.top = '0px';
  const cardHeight = card.offsetHeight;
  const roomBelow = window.innerHeight - rect.bottom;
  const below = roomBelow >= cardHeight + 42 || rect.top < cardHeight + 42;
  const top = below
    ? Math.min(window.innerHeight - cardHeight - 14, rect.bottom + 30)
    : Math.max(14, rect.top - cardHeight - 30);
  const left = Math.max(14, Math.min(
    window.innerWidth - cardWidth - 14,
    rect.left + rect.width / 2 - cardWidth / 2,
  ));
  card.style.left = `${left}px`;
  card.style.top = `${top}px`;
  arrow.textContent = below ? '↑' : '↓';
  arrow.style.left = `${Math.max(20, Math.min(window.innerWidth - 20, rect.left + rect.width / 2))}px`;
  arrow.style.top = `${below ? rect.bottom + 3 : rect.top - 35}px`;
}

function renderChatGuide() {
  const guide = $('#chatGuide');
  if (!guide || guide.classList.contains('hidden')) return;
  const slides = CHAT_GUIDE_SLIDES[state.chatGuideType] || [];
  const step = state.chatGuideStep;
  const finalStep = step >= slides.length;
  guide.dataset.guideType = state.chatGuideType;
  guide.classList.toggle('final', finalStep);
  $('#chatGuideFinish').classList.toggle('hidden', !finalStep);
  $('#chatGuideNext').classList.toggle('hidden', finalStep);
  $('#chatGuideTapHint').classList.toggle('hidden', finalStep);
  $('#chatGuideSpotlight').classList.toggle('hidden', finalStep);
  $('#chatGuideArrow').classList.toggle('hidden', finalStep);
  if (finalStep) {
    $('#chatGuideProgress').textContent = 'ГОТОВО';
    $('#chatGuideTitle').textContent = 'Всё понятно?';
    $('#chatGuideText').textContent = CHAT_GUIDE_FINAL_COPY[state.chatGuideType] || CHAT_GUIDE_FINAL_COPY.general;
    $('#chatGuideCard').style.cssText = 'left:50%;top:50%;transform:translate(-50%,-50%);width:min(410px,calc(100vw - 28px))';
    return;
  }
  const slide = slides[step];
  $('#chatGuideProgress').textContent = `${step + 1} из ${slides.length}`;
  $('#chatGuideTitle').textContent = slide.title;
  $('#chatGuideText').textContent = slide.text;
  $('#chatGuideNext').textContent = step === slides.length - 1 ? 'Понятно' : 'Далее';
  requestAnimationFrame(() => {
    const target = chatGuideTarget(slide);
    if (target) positionChatGuide(target);
    else {
      state.chatGuideStep += 1;
      renderChatGuide();
    }
  });
}

function startChatGuide(guideType = currentChatGuideType()) {
  state.chatGuideType = guideType;
  state.chatGuideStep = 0;
  closeFunctionMenu();
  closeWeightToolsMenu();
  document.body.classList.remove('show-team');
  $('#chatGuide').classList.remove('hidden');
  renderChatGuide();
  if (guideType === 'masterclass_psychology') trackMasterclassScreen('psychology_chat_guide');
  trackEvent('chat_guide_started', {screen:'chat',guide_type:guideType});
}

function maybeOpenChatGuide() {
  const guideType = currentChatGuideType();
  if (state.chatGuidesSeen.has(guideType)
      || state.postOnboardingFlowBlocked
      || !$('#healthPassportModal').classList.contains('hidden')
      || !$('#chatGuide').classList.contains('hidden')) return;
  setTimeout(() => {
    if (currentChatGuideType() === guideType
        && !state.chatGuidesSeen.has(guideType)
        && !state.postOnboardingFlowBlocked
        && $('#healthPassportModal').classList.contains('hidden')
        && $('#chatGuide').classList.contains('hidden')) {
      startChatGuide(guideType);
    }
  }, 350);
}

function nextChatGuideSlide() {
  const slides = CHAT_GUIDE_SLIDES[state.chatGuideType] || [];
  if (state.chatGuideStep < 0 || state.chatGuideStep >= slides.length) return;
  state.chatGuideStep += 1;
  renderChatGuide();
}

function closeChatGuide() {
  const guideType = state.chatGuideType || currentChatGuideType();
  state.chatGuidesSeen.add(guideType);
  if (guideType === 'masterclass_psychology') {
    try { localStorage.setItem(LEGACY_PSYCHOLOGY_CHAT_GUIDE_KEY, '1'); } catch {}
    trackMasterclassAction('complete', 'psychology_chat_guide');
    trackMasterclassScreen('psychology_chat');
  }
  state.chatGuideStep = -1;
  state.chatGuideType = '';
  $('#chatGuide').classList.add('hidden');
  api('/api/chat-guides/complete', {
    method:'POST', body:JSON.stringify({guide_type:guideType}),
  }).catch(() => {});
  trackEvent('chat_guide_completed', {screen:'chat',guide_type:guideType});
  if (guideType === 'general' && state.postOnboardingConsultationPending) {
    state.postOnboardingConsultationPending = false;
    requestAnimationFrame(() => openHumanModal());
  }
}

function psychologySessionDate(value) {
  if (!value) return 'Дата не указана';
  return new Intl.DateTimeFormat('ru-RU', {
    day:'numeric', month:'long', year:'numeric', hour:'2-digit', minute:'2-digit',
  }).format(new Date(value));
}

function renderPsychologySessions(summary = {}) {
  state.psychologySessions = summary;
  const completed = Number(summary.completed_count || 0);
  const prepaid = Number(summary.remaining_paid || 0);
  $('#psychologySessionsSummary').innerHTML = `
    <span>Сессий проведено <strong>${completed}</strong></span>
    <span>Сессий предоплачено <strong>${prepaid}</strong></span>`;
  const sessions = (summary.sessions || []).filter(item => item.status === 'completed');
  const pending = summary.pending_session;
  const newSessionSubtitle = pending
    ? `Заявка № ${escapeHtml(pending.request_number || '—')} отправлена · психолог свяжется для согласования времени`
    : Number(summary.remaining_paid || 0) > 0
      ? '60 минут · будет использована оплаченная сессия'
      : 'Для заявки потребуется купить 60-минутную сессию';
  const newCard = `<button type="button" class="psychology-session-card psychology-session-new ${pending ? 'requested' : ''}" data-psychology-session-request>
    <i>＋</i><div><strong>Новая сессия</strong><span>${newSessionSubtitle}</span></div><b>Открыть</b>
  </button>`;
  const history = sessions.length ? sessions.map(item => {
    return `<article class="psychology-session-card">
      <i>№ ${item.session_number}</i><div><strong>${item.access_type === 'free' ? 'Ознакомительная консультация · 30 минут' : 'Сессия с психологом · 60 минут'}</strong><span>${psychologySessionDate(item.completed_at || item.started_at)}</span></div><b>Проведена</b>
    </article>`;
  }).join('') : '<div class="psychology-sessions-empty">Проведённых сессий пока нет</div>';
  $('#psychologySessionsList').innerHTML = newCard + history;
  const buyButton = $('#psychologySessionBuyButton');
  const paymentsEnabled = Boolean(state.publicConfig.psychology_session_payments_enabled);
  buyButton.disabled = !paymentsEnabled;
  buyButton.textContent = paymentsEnabled
    ? 'Купить'
    : 'Онлайн-оплата временно недоступна';
}

async function openPsychologySessions() {
  if (!state.conversationId || state.conversationType !== 'masterclass_psychology') return;
  const sourceScreen = currentOnboardingAnalyticsScreen === 'psychology_session_payment_success'
    ? 'psychology_session_payment_success' : 'psychology_chat';
  trackMasterclassAction('open_sessions', sourceScreen);
  trackMasterclassScreen('psychology_sessions');
  $('#psychologySessionsError').classList.add('hidden');
  $('#psychologySessionsList').innerHTML = '<div class="purchases-loading"><span></span><p>Загружаем сессии…</p></div>';
  $('#psychologySessionsModal').classList.remove('hidden');
  try {
    const result = await api(`/api/psychology-sessions?conversation_id=${encodeURIComponent(state.conversationId)}`);
    renderPsychologySessions(result);
    trackEvent('psychology_sessions_viewed', {
      total_started:result.total_started || 0,
      remaining_paid:result.remaining_paid || 0,
    });
  } catch (error) {
    $('#psychologySessionsError').textContent = error.message;
    $('#psychologySessionsError').classList.remove('hidden');
  }
}

function closePsychologySessions() {
  $('#psychologySessionsModal').classList.add('hidden');
}

function renderPsychologyPackages() {
  const selected = psychologySessionPackage();
  $('#psychologyPackagesList').innerHTML = `<button type="button" class="psychology-package-option selected" data-psychology-package="1" role="radio" aria-checked="true">
    <i aria-hidden="true">✓</i><span><strong>1 сессия с психологом</strong><small>Согласованный формат · 60 минут</small></span><b>${selected.totalPrice.toLocaleString('ru-RU')} ₽</b>
  </button>`;
  $('#psychologyPackageTotal').innerHTML = `<span>К оплате за 1 сессию</span><strong>${selected.totalPrice.toLocaleString('ru-RU')} ₽</strong>`;
  $('#psychologyPackagesContinue').textContent = `Купить · ${selected.totalPrice.toLocaleString('ru-RU')} ₽`;
  const security = $('#psychologyPackagesModal .psychology-sessions-security');
  if (security) security.innerHTML = '<span aria-hidden="true">✓</span> Оплата и статус подтверждаются напрямую через ЮKassa';
}

function openPsychologyPackages() {
  const sourceScreen = currentOnboardingAnalyticsScreen === 'psychology_session_request'
    ? 'psychology_session_request' : 'psychology_sessions';
  trackMasterclassAction('buy', sourceScreen);
  renderPsychologyPackages();
  $('#psychologyPackagesModal').classList.remove('hidden');
  trackMasterclassScreen('psychology_session_packages');
  trackEvent('psychology_session_packages_viewed', {});
}

function closePsychologyPackages() {
  $('#psychologyPackagesModal').classList.add('hidden');
}

function continuePsychologySessionPackagePurchase() {
  const selected = psychologySessionPackage();
  trackMasterclassAction('continue', 'psychology_session_packages');
  trackEvent('psychology_session_package_selected', {
    session_count:selected.sessions, amount_kopecks:selected.totalPrice * 100,
  });
  renderPsychologySessionPayment();
}

function openPsychologySessionRequest() {
  const summary = state.psychologySessions || {};
  const button = $('#psychologySessionRequestConfirm');
  const pending = summary.pending_session;
  const canRequest = Boolean(Number(summary.remaining_paid || 0) > 0);
  const paidRequestNeedsMessenger = Number(summary.remaining_paid || 0) > 0
    && !linkedMessengerProviders().size;
  const managerButton = $('#psychologySessionRequestManager');
  trackMasterclassAction('request', 'psychology_sessions');
  trackMasterclassScreen('psychology_session_request');
  $('#psychologySessionRequestError').classList.add('hidden');
  if (pending) {
    $('#psychologySessionRequestTitle').textContent = 'Заявка уже отправлена';
    $('#psychologySessionRequestText').textContent = `Заявка № ${pending.request_number || '—'} отправлена. Ожидайте ответа специалиста — психолог свяжется с вами, чтобы согласовать время и формат сессии.`;
    button.dataset.mode = 'close';
    button.textContent = 'Понятно';
    $('#psychologySessionRequestCancel').classList.add('hidden');
    managerButton.classList.add('hidden');
  } else if (paidRequestNeedsMessenger) {
    $('#psychologySessionRequestTitle').textContent = 'Для сессии нужен способ связи';
    $('#psychologySessionRequestText').textContent = 'Чтобы психолог смог согласовать платную сессию, привяжите Telegram или MAX. Если вы не хотите привязывать мессенджер, позовите менеджера в чат — он поможет обсудить другой способ связи.';
    button.dataset.mode = 'link_messenger';
    button.textContent = 'Привязать Telegram или MAX';
    $('#psychologySessionRequestCancel').classList.remove('hidden');
    managerButton.classList.remove('hidden');
  } else if (canRequest) {
    $('#psychologySessionRequestTitle').textContent = 'Оставить заявку на сессию?';
    $('#psychologySessionRequestText').textContent = 'Будет зарезервирована одна предоплаченная 60-минутная сессия. После отправки заявки психолог свяжется с вами и согласует время и формат.';
    button.dataset.mode = 'request';
    button.textContent = 'Да, оставить заявку';
    $('#psychologySessionRequestCancel').classList.remove('hidden');
    managerButton.classList.add('hidden');
  } else {
    $('#psychologySessionRequestTitle').textContent = 'Нужна оплаченная сессия';
    $('#psychologySessionRequestText').textContent = 'Купите одну 60-минутную сессию, после чего сможете оставить заявку.';
    button.dataset.mode = 'purchase';
    button.textContent = 'Купить сессию';
    $('#psychologySessionRequestCancel').classList.remove('hidden');
    managerButton.classList.add('hidden');
  }
  $('#psychologySessionRequestModal').classList.remove('hidden');
}

function closePsychologySessionRequest() {
  $('#psychologySessionRequestModal').classList.add('hidden');
}

async function confirmPsychologySessionRequest() {
  const button = $('#psychologySessionRequestConfirm');
  const mode = button.dataset.mode;
  if (mode === 'close') {
    trackMasterclassAction('close', 'psychology_session_request');
    trackMasterclassScreen('psychology_sessions');
    closePsychologySessionRequest();
    return;
  }
  if (mode === 'purchase') {
    closePsychologySessionRequest();
    beginPsychologySessionPurchase();
    return;
  }
  if (mode === 'link_messenger') {
    closePsychologySessionRequest();
    openMessengerLinkModal({source:'psychology_session_request'});
    return;
  }
  button.disabled = true;
  try {
    const result = await api('/api/psychology-sessions/request', {
      method:'POST', body:JSON.stringify({conversation_id:state.conversationId}),
    });
    renderPsychologySessions(result.summary || {});
    if (result.message) {
      addMessage(
        'agent', result.message.content, result.message.agent_id || 'manager', false,
        result.message.created_at,
        {...(result.message.metadata || {}), _message_id:result.message.id},
      );
      state.lastMessageId = Math.max(state.lastMessageId || 0, Number(result.message.id || 0));
    }
    trackMasterclassAction('submit', 'psychology_session_request');
    trackMasterclassScreen('psychology_sessions');
    closePsychologySessionRequest();
    trackEvent('psychology_session_requested', {
      access_type:result.session?.access_type || '',
    });
  } catch (error) {
    $('#psychologySessionRequestError').textContent = error.message;
    $('#psychologySessionRequestError').classList.remove('hidden');
  } finally {
    button.disabled = false;
  }
}

async function requestPsychologySessionManagerHelp() {
  const button = $('#psychologySessionRequestManager');
  if (!state.conversationId || button.disabled) return;
  const originalText = button.textContent;
  button.disabled = true;
  button.textContent = 'Подключаем психолога…';
  try {
    const result = await api('/api/psychology-sessions/manager-help', {
      method:'POST',
      body:JSON.stringify({conversation_id:state.conversationId}),
    });
    closePsychologySessionRequest();
    closePsychologySessions();
    await openConversation(result.conversation_id);
    $('#taskStatus').textContent = result.already_requested
      ? 'Психолог уже приглашён'
      : 'Психолог приглашён в чат';
    trackEvent('psychology_session_manager_help_requested', {});
  } catch (error) {
    $('#psychologySessionRequestError').textContent = error.message;
    $('#psychologySessionRequestError').classList.remove('hidden');
  } finally {
    button.disabled = false;
    button.textContent = originalText;
  }
}

function renderWeightPersonality(item = {}) {
  state.weightPersonality = item;
  const mode = ['friendly','balanced','strict'].includes(item.personality_mode)
    ? item.personality_mode : 'balanced';
  const address = item.address_mode === 'informal' ? 'informal' : 'formal';
  document.querySelectorAll('input[name="weightPersonalityMode"]').forEach(input => {
    input.checked = input.value === mode;
  });
  document.querySelectorAll('input[name="weightAddressMode"]').forEach(input => {
    input.checked = input.value === address;
  });
  $('#weightPersonalityEmoji').checked = Boolean(item.use_emoji);
}

async function openWeightPersonality() {
  if (!state.conversationId || state.conversationType !== 'weight_control') return;
  $('#weightPersonalityError').classList.add('hidden');
  $('#weightPersonalitySuccess').classList.add('hidden');
  $('#weightPersonalityModal').classList.remove('hidden');
  try {
    const item = await api(`/api/weight-control/personality?conversation_id=${encodeURIComponent(state.conversationId)}`);
    renderWeightPersonality(item);
  } catch (error) {
    $('#weightPersonalityError').textContent = error.message;
    $('#weightPersonalityError').classList.remove('hidden');
  }
}

function closeWeightPersonality() {
  $('#weightPersonalityModal').classList.add('hidden');
}

async function saveWeightPersonality() {
  if (!state.conversationId || state.conversationType !== 'weight_control') return;
  const button = $('#saveWeightPersonalityButton');
  const errorNode = $('#weightPersonalityError');
  const successNode = $('#weightPersonalitySuccess');
  errorNode.classList.add('hidden');
  successNode.classList.add('hidden');
  button.disabled = true;
  button.textContent = 'Сохраняем…';
  try {
    const item = await api('/api/weight-control/personality', {
      method:'POST',
      body:JSON.stringify({
        conversation_id:state.conversationId,
        personality_mode:document.querySelector('input[name="weightPersonalityMode"]:checked')?.value || 'balanced',
        address_mode:document.querySelector('input[name="weightAddressMode"]:checked')?.value || 'formal',
        use_emoji:$('#weightPersonalityEmoji').checked,
      }),
    });
    renderWeightPersonality(item);
    successNode.textContent = 'Характер сохранён. Настройки применятся к следующему ответу Ольги.';
    successNode.classList.remove('hidden');
  } catch (error) {
    errorNode.textContent = error.message;
    errorNode.classList.remove('hidden');
  } finally {
    button.disabled = false;
    button.textContent = 'Сохранить характер';
  }
}

function weightDiaryDateLabel(value) {
  const date = new Date(`${value}T12:00:00`);
  return new Intl.DateTimeFormat('ru', {day:'numeric', month:'long'}).format(date);
}

function weightDiaryMealMeta(item) {
  const parts = [item.source_type === 'photo' ? 'Фото' : item.source_type === 'manual' ? 'Добавлено вручную' : 'Текст'];
  const created = item.created_at ? new Date(item.created_at) : null;
  if (created && !Number.isNaN(created.getTime())) {
    parts.unshift(new Intl.DateTimeFormat('ru', {hour:'2-digit', minute:'2-digit'}).format(created));
  }
  return parts.join(' · ');
}

function renderWeightDiary(data) {
  state.weightDiary = data;
  const analysisSection = $('#weightDiaryAnalysis');
  const analysisButton = $('#weightDiaryAnalysisButton');
  const analysisText = $('#weightDiaryAnalysisText');
  const analysisError = $('#weightDiaryAnalysisError');
  analysisSection.classList.add('hidden');
  analysisError.classList.add('hidden');
  analysisButton.disabled = false;
  analysisButton.textContent = 'Анализ питания';
  if (!data.program_started) {
    $('#weightDiaryProgressLabel').textContent = 'Программа ещё не началась';
    $('#weightDiaryMealCount').textContent = 'Сначала закончим короткую анкету';
    $('#weightDiaryProgressBar').style.width = '0%';
    $('#weightDiarySubtitle').textContent = 'Подготовка к двухнедельному дневнику';
    $('#weightDiaryNote').textContent = 'После анкеты начнётся 14-дневная программа: вы будете присылать питание текстом или фотографией, а Консилиум — помогать разбирать рацион.';
    $('#weightDiaryDays').innerHTML = '<div class="reminder-empty">Ответьте на оставшиеся вопросы в чате — после этого здесь появятся 14 дней дневника.</div>';
    return;
  }
  const elapsed = Math.max(1, Math.min(14, Number(data.elapsed_days || 1)));
  $('#weightDiaryProgressLabel').textContent = data.completed
    ? '14 дней завершены'
    : `День ${elapsed} из 14`;
  $('#weightDiaryMealCount').textContent = `Записей о питании: ${Number(data.meal_count || 0)}`;
  $('#weightDiaryProgressBar').style.width = `${Math.round(elapsed / 14 * 100)}%`;
  $('#weightDiarySubtitle').textContent = data.conclusion_ready
    ? 'Итоговое заключение готово в чате'
    : data.completed ? 'Марафон завершён' : `До итога осталось ${data.remaining_days} дн.`;
  $('#weightDiaryNote').textContent = data.conclusion_ready
    ? 'Программа завершена. Итоговое заключение находится в диалоге «Контроль питания».'
    : data.completed && !data.analysis_available
      ? `Программа завершена. Анализ станет доступен после ${Number(data.analysis_minimum_meals || 20)} подтверждённых записей о питании. Сейчас: ${Number(data.meal_count || 0)}.`
      : `Добавляйте каждый приём пищи текстом или фотографией. После 14 дней и при наличии не менее ${Number(data.analysis_minimum_meals || 20)} подтверждённых записей здесь можно будет получить персональный анализ.`;
  if (data.analysis_available) {
    analysisSection.classList.remove('hidden');
    if (data.conclusion_ready) {
      analysisText.textContent = 'Анализ уже готов и сохранён в диалоге «Контроль питания».';
      analysisButton.textContent = 'Открыть анализ в чате';
    } else if (data.conclusion_status === 'generating') {
      analysisText.textContent = 'Анализ формируется. Это может занять немного времени.';
      analysisButton.textContent = 'Анализ формируется…';
      analysisButton.disabled = true;
    } else {
      analysisText.textContent = 'Разберём качество и регулярность питания, заметим устойчивые привычки и подготовим конкретные рекомендации.';
      if (data.conclusion_status === 'failed' && data.conclusion_error) {
        analysisError.textContent = 'Предыдущая попытка не завершилась. Нажмите кнопку, чтобы повторить.';
        analysisError.classList.remove('hidden');
      }
    }
  }
  $('#weightDiaryDays').innerHTML = (data.days || []).map(day => {
    const meals = day.meals || [];
    const status = day.status === 'today' ? 'Сегодня' : day.status === 'future' ? 'Впереди' : (meals.length ? 'Заполнен' : 'Нет записей');
    const mealMarkup = meals.length ? meals.map(item => `
      <div class="weight-diary-meal ${item.status === 'pending' ? 'pending' : ''}">
        <i>${item.source_type === 'photo' ? '▧' : '≡'}</i>
        <div><strong>${item.status === 'pending' ? 'Ждёт уточнения состава' : 'Приём пищи'}</strong><small>${escapeHtml(weightDiaryMealMeta(item))}</small><p>${escapeHtml(item.description || 'Состав уточняется')}</p>
        ${day.status !== 'future' ? `<span class="weight-diary-meal-actions"><button type="button" data-weight-diary-edit="${Number(item.id)}">Изменить</button><button type="button" data-weight-diary-delete="${Number(item.id)}">Удалить</button></span>` : ''}</div>
      </div>`).join('') : '<p class="weight-diary-empty">Приёмы пищи пока не добавлены</p>';
    const addButton = day.status === 'future'
      ? '<p class="weight-diary-locked">Записи можно будет добавлять в этот день</p>'
      : `<button class="weight-diary-add" type="button" data-weight-diary-add="${escapeAttr(day.date)}">+ Добавить приём пищи</button>`;
    return `<details class="weight-diary-day ${day.status}" ${day.status === 'today' ? 'open' : ''}>
      <summary><span><b>День ${day.day}</b><small>${escapeHtml(weightDiaryDateLabel(day.date))}</small></span><em>${status}</em></summary>
      <div class="weight-diary-meals">${mealMarkup}${addButton}</div>
    </details>`;
  }).join('');
}

function closeWeightDiaryEditor() {
  state.weightDiaryEditingId = null;
  state.weightDiaryEditingDate = '';
  $('#weightDiaryEntryDescription').value = '';
  $('#weightDiaryEntryError').classList.add('hidden');
  $('#weightDiaryEditor').classList.add('hidden');
}

function openWeightDiaryEditor(entryDate, mealId = null) {
  const day = (state.weightDiary?.days || []).find(item => item.date === entryDate);
  if (!day || day.status === 'future') return;
  const meal = mealId
    ? (day.meals || []).find(item => Number(item.id) === Number(mealId))
    : null;
  state.weightDiaryEditingId = meal ? Number(meal.id) : null;
  state.weightDiaryEditingDate = entryDate;
  $('#weightDiaryEditorTitle').textContent = meal
    ? `Изменить запись за ${weightDiaryDateLabel(entryDate)}`
    : `Добавить за ${weightDiaryDateLabel(entryDate)}`;
  $('#weightDiaryEntryDescription').value = meal?.description || '';
  $('#weightDiaryEntryError').classList.add('hidden');
  $('#weightDiaryEditor').classList.remove('hidden');
  $('#weightDiaryEntryDescription').focus();
  $('#weightDiaryEditor').scrollIntoView({behavior:'smooth', block:'nearest'});
}

async function saveWeightDiaryEntry() {
  const description = $('#weightDiaryEntryDescription').value.trim();
  const error = $('#weightDiaryEntryError');
  if (!description) {
    error.textContent = 'Опишите, что вы ели.';
    error.classList.remove('hidden');
    return;
  }
  const button = $('#weightDiaryEntrySave');
  button.disabled = true;
  try {
    const editId = state.weightDiaryEditingId;
    await api(editId
      ? `/api/weight-control/diary/entries/${editId}/update`
      : '/api/weight-control/diary/entries', {
      method:'POST',
      body:JSON.stringify(editId ? {description} : {
        conversation_id:state.conversationId,
        entry_date:state.weightDiaryEditingDate,
        description,
      }),
    });
    closeWeightDiaryEditor();
    await reloadWeightDiary();
  } catch (requestError) {
    error.textContent = requestError.message;
    error.classList.remove('hidden');
  } finally {
    button.disabled = false;
  }
}

async function deleteWeightDiaryEntry(mealId) {
  if (!confirm('Удалить эту запись из дневника?')) return;
  try {
    await api(`/api/weight-control/diary/entries/${mealId}/delete`, {method:'POST'});
    closeWeightDiaryEditor();
    await reloadWeightDiary();
  } catch (error) {
    $('#weightDiaryEntryError').textContent = error.message;
    $('#weightDiaryEntryError').classList.remove('hidden');
    $('#weightDiaryEditor').classList.remove('hidden');
  }
}

async function reloadWeightDiary() {
  const data = await api(`/api/weight-control/diary?conversation_id=${encodeURIComponent(state.conversationId)}`);
  renderWeightDiary(data);
}

async function analyzeWeightDiary() {
  if (!state.weightDiary?.analysis_available) return;
  if (state.weightDiary.conclusion_ready) {
    closeWeightDiary();
    await openConversation(state.conversationId);
    scrollChatToBottom();
    return;
  }
  const button = $('#weightDiaryAnalysisButton');
  const error = $('#weightDiaryAnalysisError');
  const labels = [
    'Изучаем дневник…', 'Сравниваем дни…',
    'Ищем устойчивые привычки…', 'Готовим рекомендации…',
  ];
  let labelIndex = 0;
  button.disabled = true;
  button.textContent = labels[0];
  error.classList.add('hidden');
  const labelTimer = setInterval(() => {
    labelIndex = (labelIndex + 1) % labels.length;
    button.textContent = labels[labelIndex];
  }, 1800);
  try {
    const result = await api('/api/weight-control/conclusion', {
      method:'POST', body:JSON.stringify({conversation_id:state.conversationId}),
    });
    if (result.status === 'generating') {
      await reloadWeightDiary();
      return;
    }
    closeWeightDiary();
    await openConversation(state.conversationId);
    scrollChatToBottom();
  } catch (requestError) {
    error.textContent = requestError.message === 'Failed to fetch'
      ? 'Не удалось связаться с сервером. Попробуйте ещё раз.'
      : requestError.message;
    error.classList.remove('hidden');
    button.disabled = false;
    button.textContent = 'Повторить анализ';
  } finally {
    clearInterval(labelTimer);
  }
}

async function openWeightDiary() {
  closeFunctionMenu();
  if (!state.conversationId || state.conversationType !== 'weight_control') return;
  $('#weightDiaryModal').classList.remove('hidden');
  closeWeightDiaryEditor();
  $('#weightDiaryDays').innerHTML = '<div class="reminder-empty">Загружаем дневник…</div>';
  try {
    await reloadWeightDiary();
  } catch (error) {
    $('#weightDiaryDays').innerHTML = `<div class="reminder-error">${escapeHtml(error.message)}</div>`;
  }
}

function closeWeightDiary() { closeWeightDiaryEditor(); $('#weightDiaryModal').classList.add('hidden'); }

const WEIGHT_BODY_FIELDS = {
  weight_kg:'#weightBodyWeight',
  waist_cm:'#weightBodyWaist',
  hips_cm:'#weightBodyHips',
  chest_cm:'#weightBodyChest',
  thigh_cm:'#weightBodyThigh',
  arm_cm:'#weightBodyArm',
};

const WEIGHT_BODY_LABELS = {
  weight_kg:['Вес','кг'], waist_cm:['Талия','см'], hips_cm:['Бёдра','см'],
  chest_cm:['Грудь','см'], thigh_cm:['Бедро','см'], arm_cm:['Плечо','см'],
};

function populateWeightBodyForm(record = {}, fallbackWeight = null) {
  Object.entries(WEIGHT_BODY_FIELDS).forEach(([key, selector]) => {
    $(selector).value = record[key] ?? (key === 'weight_kg' ? fallbackWeight ?? '' : '');
  });
  $('#weightBodyNotes').value = record.notes || '';
}

function selectWeightBodyDate(value) {
  const data = state.weightBodyMeasurements || {};
  const record = (data.history || []).find(item => item.measured_on === value);
  $('#weightBodyDate').value = value;
  populateWeightBodyForm(
    record || {},
    !data.history?.length && value === data.today ? data.measurements?.weight_kg : null,
  );
  $('#weightBodySuccess').classList.add('hidden');
}

function formatWeightBodyDate(value) {
  const parsed = new Date(`${value}T12:00:00`);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleDateString('ru-RU', {
    day:'numeric', month:'long', year:'numeric',
  });
}

function renderWeightBodyHistory(history = []) {
  const target = $('#weightBodyHistory');
  if (!history.length) {
    target.innerHTML = '<div class="reminder-empty">Замеров пока нет</div>';
    return;
  }
  target.innerHTML = history.map(item => {
    const values = Object.entries(WEIGHT_BODY_LABELS).filter(([key]) => item[key] != null).map(([key, [label, unit]]) => {
      const delta = item.changes_from_previous?.[key];
      const deltaHtml = delta == null || delta === 0 ? ''
        : `<b class="${delta < 0 ? 'negative' : ''}">${delta > 0 ? '+' : ''}${escapeHtml(String(delta).replace('.', ','))}</b>`;
      return `<span>${escapeHtml(label)}: ${escapeHtml(String(item[key]).replace('.', ','))} ${unit}${deltaHtml}</span>`;
    }).join('');
    return `<button class="weight-body-history-item" type="button" data-weight-body-date="${escapeHtml(item.measured_on)}">
      <span class="weight-body-history-head"><strong>${escapeHtml(formatWeightBodyDate(item.measured_on))}</strong><span>Открыть и изменить</span></span>
      <span class="weight-body-history-values">${values}</span>
      ${item.notes ? `<span class="weight-body-history-note">${escapeHtml(item.notes)}</span>` : ''}
    </button>`;
  }).join('');
}

function renderWeightBodyMeasurements(data, selectedDate = '') {
  state.weightBodyMeasurements = data;
  const dateInput = $('#weightBodyDate');
  dateInput.max = data.today;
  renderWeightBodyHistory(data.history || []);
  selectWeightBodyDate(selectedDate || data.today);
  $('#weightBodyHeight').textContent = data.height_cm
    ? `Рост из основной анкеты: ${Number(data.height_cm).toLocaleString('ru-RU')} см`
    : 'Рост в основной анкете пока не указан';
  const goal = data.goal;
  $('#weightBodyGoal').classList.toggle('hidden', !goal);
  if (goal) {
    const target = Number(goal.target_weight_kg).toLocaleString('ru-RU');
    const current = Number(goal.current_weight_kg).toLocaleString('ru-RU');
    const remaining = Number(goal.remaining_kg).toLocaleString('ru-RU');
    $('#weightBodyGoalTitle').textContent = `Цель: ${target} кг`;
    $('#weightBodyGoalStatus').textContent = `${Number(goal.progress_percent).toLocaleString('ru-RU')}% пути`;
    $('#weightBodyGoalBar').style.width = `${Math.max(0, Math.min(100, Number(goal.progress_percent) || 0))}%`;
    $('#weightBodyGoalCaption').textContent = goal.achieved
      ? `Целевой вес достигнут · текущий вес ${current} кг`
      : `Сейчас ${current} кг · до цели ${remaining} кг`;
  }
}

async function openWeightBody() {
  closeFunctionMenu();
  closeWeightToolsMenu();
  if (!state.conversationId || state.conversationType !== 'weight_control') return;
  $('#weightBodyError').classList.add('hidden');
  $('#weightBodySuccess').classList.add('hidden');
  $('#weightBodyModal').classList.remove('hidden');
  const button = $('#saveWeightBodyButton');
  button.disabled = true;
  try {
    const data = await api(`/api/weight-control/body-measurements?conversation_id=${encodeURIComponent(state.conversationId)}`);
    renderWeightBodyMeasurements(data);
  } catch (error) {
    $('#weightBodyError').textContent = error.message === 'Failed to fetch'
      ? 'Не удалось загрузить параметры. Обновите страницу и попробуйте ещё раз.'
      : error.message;
    $('#weightBodyError').classList.remove('hidden');
  } finally { button.disabled = false; }
}

function closeWeightBody() { $('#weightBodyModal').classList.add('hidden'); }

async function saveWeightBodyMeasurements() {
  const errorNode = $('#weightBodyError');
  const successNode = $('#weightBodySuccess');
  errorNode.classList.add('hidden');
  successNode.classList.add('hidden');
  const payload = {
    conversation_id:state.conversationId,
    measured_on:$('#weightBodyDate').value,
    notes:$('#weightBodyNotes').value.trim(),
  };
  if (!$('#weightBodyDate').reportValidity()) return;
  for (const [key, selector] of Object.entries(WEIGHT_BODY_FIELDS)) {
    const inputNode = $(selector);
    if (!inputNode.reportValidity()) return;
    payload[key] = inputNode.value === '' ? null : Number(inputNode.value.replace(',', '.'));
  }
  const button = $('#saveWeightBodyButton');
  button.disabled = true;
  try {
    const data = await api('/api/weight-control/body-measurements', {
      method:'POST', body:JSON.stringify(payload),
    });
    renderWeightBodyMeasurements(data, data.saved_measurement?.measured_on || payload.measured_on);
    successNode.textContent = 'Замер сохранён. История и динамика обновлены.';
    successNode.classList.remove('hidden');
  } catch (error) {
    errorNode.textContent = error.message === 'Failed to fetch'
      ? 'Не удалось сохранить параметры. Обновите страницу и попробуйте ещё раз.'
      : error.message;
    errorNode.classList.remove('hidden');
  } finally { button.disabled = false; }
}

function selectWeightReminderTemplate(type) {
  const template = WEIGHT_REMINDER_TEMPLATES[type];
  if (!template) return;
  $('#weightReminderTitle').value = template.title;
  $('#weightReminderMessage').value = template.message;
  $('#weightReminderTime').value = template.time;
  $('#weightRemindersModal').dataset.reminderType = template.type || type;
  $('#weightRemindersModal').dataset.intervalDays = '0';
  $('#weightReminderWeekdays').classList.remove('hidden');
  $('#weightReminderIntervalNote').classList.add('hidden');
  document.querySelectorAll('[data-reminder-template]').forEach(button => {
    button.classList.toggle('selected', button.dataset.reminderTemplate === type);
  });
}

function reminderDaysLabel(days) {
  const labels = ['Пн','Вт','Ср','Чт','Пт','Сб','Вс'];
  if ((days || []).length === 7) return 'каждый день';
  return (days || []).map(day => labels[Number(day) - 1]).filter(Boolean).join(', ');
}

function reminderScheduleLabel(item) {
  if (item.one_off) return 'однократно';
  if (Number(item.interval_days || 0) > 0) return `каждые ${Number(item.interval_days)} дней`;
  return reminderDaysLabel(item.weekdays);
}

const WEIGHT_REMINDER_CATEGORIES = [
  {id:'meal', label:'Приём пищи', icon:'🍽', types:new Set(['meal'])},
  {id:'body', label:'Параметры тела', icon:'↔', types:new Set(['body_measurement','body_prompt_once'])},
  {id:'other', label:'Другое', icon:'⏰', types:new Set(['medication','sport','warmup','custom'])},
];

function renderWeightReminderItem(item) {
  return `<article class="reminder-item ${item.enabled ? '' : 'disabled'}">
    <strong>${escapeHtml(item.title)} · ${escapeHtml(item.time_local)} <em class="reminder-state ${item.enabled ? 'active' : ''}">${item.enabled ? 'Активно' : 'Выключено'}</em></strong>
    <small>${escapeHtml(reminderScheduleLabel(item))} · ${escapeHtml(item.message)}</small>
    <div class="reminder-item-actions">
      <button type="button" data-reminder-edit="${item.id}">Настроить</button>
      <button type="button" data-reminder-toggle="${item.id}" data-enabled="${item.enabled ? '1' : '0'}">${item.enabled ? 'Выключить' : 'Включить'}</button>
      <button type="button" class="danger" data-reminder-delete="${item.id}" aria-label="Удалить">Удалить</button>
    </div>
  </article>`;
}

function renderWeightReminders(data) {
  const reminders = data.reminders || [];
  state.weightReminders = reminders;
  $('#weightReminderMessengerNote').classList.toggle('hidden', Boolean(data.messenger_linked));
  if (!reminders.length) {
    $('#weightReminderList').innerHTML = '<div class="reminder-empty">Напоминаний пока нет</div>';
    return;
  }
  const knownTypes = new Set(WEIGHT_REMINDER_CATEGORIES.flatMap(category => [...category.types]));
  $('#weightReminderList').innerHTML = WEIGHT_REMINDER_CATEGORIES.map(category => {
    const items = reminders.filter(item => category.id === 'other'
      ? !knownTypes.has(item.reminder_type) || category.types.has(item.reminder_type)
      : category.types.has(item.reminder_type));
    if (!items.length) return '';
    return `<section class="reminder-category" data-reminder-category="${category.id}">
      <h4><span>${category.icon}</span>${category.label}<b>${items.length}</b></h4>
      <div>${items.map(renderWeightReminderItem).join('')}</div>
    </section>`;
  }).join('');
}

async function loadWeightReminders() {
  if (!state.conversationId || state.conversationType !== 'weight_control') return;
  const data = await api(`/api/weight-control/reminders?conversation_id=${encodeURIComponent(state.conversationId)}`);
  renderWeightReminders(data);
}

async function openWeightReminders() {
  closeFunctionMenu();
  if (state.conversationType !== 'weight_control') return;
  $('#weightReminderError').classList.add('hidden');
  $('#weightReminderSuccess').classList.add('hidden');
  $('#weightRemindersModal').classList.remove('hidden');
  try { await loadWeightReminders(); }
  catch (error) {
    $('#weightReminderError').textContent = error.message === 'Failed to fetch'
      ? 'Не удалось загрузить напоминания. Обновите страницу и попробуйте ещё раз.'
      : error.message;
    $('#weightReminderError').classList.remove('hidden');
  }
}

function resetWeightReminderForm() {
  $('#weightReminderTitle').value = '';
  $('#weightReminderMessage').value = '';
  $('#weightReminderTime').value = '09:00';
  $('#weightRemindersModal').dataset.reminderType = 'custom';
  $('#weightRemindersModal').dataset.intervalDays = '0';
  delete $('#weightRemindersModal').dataset.editId;
  $('#weightReminderEditorTitle').textContent = 'Новое напоминание';
  $('#saveWeightReminderButton').textContent = 'Сохранить напоминание';
  $('#cancelWeightReminderEdit').classList.add('hidden');
  document.querySelectorAll('[data-reminder-template]').forEach(item => item.classList.remove('selected'));
  document.querySelectorAll('.reminder-weekdays input').forEach(box => { box.checked = true; });
  $('#weightReminderWeekdays').classList.remove('hidden');
  $('#weightReminderIntervalNote').classList.add('hidden');
}

function editWeightReminder(reminderId) {
  const reminder = state.weightReminders.find(item => Number(item.id) === Number(reminderId));
  if (!reminder) return;
  $('#weightReminderTitle').value = reminder.title || '';
  $('#weightReminderMessage').value = reminder.message || '';
  $('#weightReminderTime').value = reminder.time_local || '09:00';
  $('#weightRemindersModal').dataset.reminderType = reminder.reminder_type || 'custom';
  const intervalDays = Number(reminder.interval_days || 0);
  $('#weightRemindersModal').dataset.intervalDays = String(intervalDays);
  $('#weightRemindersModal').dataset.editId = String(reminder.id);
  $('#weightReminderEditorTitle').textContent = `Настройка: ${reminder.title || 'напоминание'}`;
  const selectedDays = new Set((reminder.weekdays || []).map(Number));
  document.querySelectorAll('.reminder-weekdays input').forEach(box => {
    box.checked = selectedDays.has(Number(box.value));
  });
  $('#weightReminderWeekdays').classList.toggle('hidden', intervalDays > 0);
  $('#weightReminderIntervalNote').textContent = intervalDays > 0
    ? `Повторяется каждые ${intervalDays} дней. Можно изменить время и текст.` : '';
  $('#weightReminderIntervalNote').classList.toggle('hidden', intervalDays <= 0);
  $('#saveWeightReminderButton').textContent = 'Сохранить изменения';
  $('#cancelWeightReminderEdit').classList.remove('hidden');
  $('#weightReminderError').classList.add('hidden');
  $('#weightReminderSuccess').classList.add('hidden');
  document.querySelectorAll('[data-reminder-template]').forEach(item => item.classList.remove('selected'));
  $('#weightReminderTitle').focus();
  $('#weightReminderEditor').scrollIntoView({behavior:'smooth', block:'start'});
}

function closeWeightReminders() {
  $('#weightRemindersModal').classList.add('hidden');
  resetWeightReminderForm();
}

async function saveWeightReminder() {
  const errorNode = $('#weightReminderError');
  errorNode.classList.add('hidden');
  const successNode = $('#weightReminderSuccess');
  successNode.classList.add('hidden');
  const weekdays = [...document.querySelectorAll('.reminder-weekdays input:checked')].map(input => Number(input.value));
  const button = $('#saveWeightReminderButton');
  const editId = $('#weightRemindersModal').dataset.editId || '';
  button.disabled = true;
  try {
    await api(editId
      ? `/api/weight-control/reminders/${encodeURIComponent(editId)}/update`
      : '/api/weight-control/reminders', {
      method:'POST',
      body:JSON.stringify({
        conversation_id:state.conversationId,
        reminder_type:$('#weightRemindersModal').dataset.reminderType || 'custom',
        title:$('#weightReminderTitle').value,
        message:$('#weightReminderMessage').value,
        time_local:$('#weightReminderTime').value,
        weekdays,
        interval_days:Number($('#weightRemindersModal').dataset.intervalDays || 0),
      }),
    });
    const wasEditing = Boolean(editId);
    resetWeightReminderForm();
    await loadWeightReminders();
    successNode.textContent = wasEditing ? 'Изменения сохранены.' : 'Напоминание сохранено и включено.';
    successNode.classList.remove('hidden');
  } catch (error) {
    errorNode.textContent = error.message === 'Failed to fetch'
      ? 'Не удалось связаться с сервером. Обновите страницу и попробуйте ещё раз.'
      : error.message;
    errorNode.classList.remove('hidden');
  } finally { button.disabled = false; }
}

async function handleWeightReminderAction(event) {
  const edit = event.target.closest('[data-reminder-edit]');
  const toggle = event.target.closest('[data-reminder-toggle]');
  const remove = event.target.closest('[data-reminder-delete]');
  $('#weightReminderError').classList.add('hidden');
  $('#weightReminderSuccess').classList.add('hidden');
  try {
    if (edit) {
      editWeightReminder(edit.dataset.reminderEdit);
      return;
    }
    if (toggle) {
      const enable = toggle.dataset.enabled !== '1';
      await api(`/api/weight-control/reminders/${toggle.dataset.reminderToggle}/status`, {
        method:'POST', body:JSON.stringify({enabled:enable}),
      });
      $('#weightReminderSuccess').textContent = enable ? 'Напоминание включено.' : 'Напоминание выключено.';
      $('#weightReminderSuccess').classList.remove('hidden');
    }
    if (remove) {
      await api(`/api/weight-control/reminders/${remove.dataset.reminderDelete}/delete`, {
        method:'POST', body:'{}',
      });
      $('#weightReminderSuccess').textContent = 'Напоминание удалено.';
      $('#weightReminderSuccess').classList.remove('hidden');
    }
    if (toggle || remove) await loadWeightReminders();
  } catch (error) {
    $('#weightReminderError').textContent = error.message === 'Failed to fetch'
      ? 'Не удалось связаться с сервером. Обновите страницу и попробуйте ещё раз.'
      : error.message;
    $('#weightReminderError').classList.remove('hidden');
  }
}

async function openHumanModal(options = {}) {
  const offerSource = options?.source === 'lab_results' ? 'lab_results' : 'general';
  const labResultsOffer = offerSource === 'lab_results';
  const psychologyChat = state.conversationType === 'masterclass_psychology';
  const selectedCheckups = state.onboarding?.selected_tests || [...(state.selectedTests || [])];
  const checkupCustomer = !psychologyChat && (
    selectedCheckups.length > 0
    || ['paid_online','pay_at_exam','selected'].includes(state.onboarding?.payment_status)
  );
  $('#humanTitle').textContent = psychologyChat
    ? 'Подключить психолога?'
    : labResultsOffer ? 'Обсудить результаты с врачом?' : 'Консультация Татьяны Витальевны';
  $('#humanDescription').textContent = psychologyChat
    ? 'Контекст разговора уже подготовлен. Обращение будет создано только после вашего подтверждения.'
    : labResultsOffer
      ? 'Результаты уже получены. Вы можете обсудить их и другие вопросы о здоровье на персональной консультации по телефону.'
    : checkupCustomer
      ? 'Для вас доступно специальное предложение перед переходом в чат врача.'
      : 'Перед переходом в чат можно записаться на персональную консультацию врача.';
  const offer = $('#consultationOfferCard');
  offer.classList.toggle('hidden', psychologyChat);
  offer.classList.toggle('special', checkupCustomer || labResultsOffer);
  if (!psychologyChat) {
    offer.innerHTML = `
      <em>${labResultsOffer ? 'Результаты уже готовы' : checkupCustomer ? 'Специальное предложение' : 'Консультация врача'}</em>
      <strong>Татьяна Витальевна</strong>
      <p>${labResultsOffer ? 'Врач высшей категории, терапевт и эндокринолог разберёт полученные результаты, ответит на другие вопросы о здоровье и проведёт консультацию по телефону.' : 'Можно задать вопросы о самочувствии, симптомах, результатах анализов, питании, обмене веществ и гормональном здоровье. Врач-терапевт, эндокринолог поможет разобраться и согласует формат консультации.'}</p>
      <div class="consultation-price"><s>1 800 ₽</s><b>900 ₽</b></div>
      <small>Постоянная скидка 50% для клиентов Консилиума · предоплата перед консультацией</small>`;
  }
  const option = $('#humanChatButton');
  option.querySelector('strong').textContent = psychologyChat
    ? 'Чат с психологом'
    : labResultsOffer ? 'Записаться на консультацию · 900 ₽' : 'Оплатить и записаться · 900 ₽';
  option.querySelector('small').textContent = psychologyChat
    ? 'Психолог получит обращение и ответит в этой переписке'
    : labResultsOffer
      ? 'После оплаты врач и менеджеры согласуют дату телефонной консультации'
      : 'После оплаты заявку получат врач и менеджеры; дату и формат согласуют в чате';
  const reviewTitle = document.querySelector('.handoff-review > strong');
  const reviewDescription = document.querySelector('.handoff-review > p');
  const preview = $('#handoffPreview');
  if (!psychologyChat) {
    reviewTitle.textContent = 'Укажите предварительную тему разговора';
    reviewDescription.textContent = labResultsOffer
      ? 'Мы уже указали разбор полученных анализов. При желании добавьте другие вопросы, которые хотите обсудить.'
      : 'Кратко опишите, что вы хотите обсудить с врачом. Это поможет заранее подготовиться к консультации.';
    preview.innerHTML = `<label class="consultation-topic-field"><span>Тема консультации</span><textarea id="consultationTopic" rows="4" maxlength="1000" placeholder="Например: хочу обсудить результаты анализов, усталость и возможные причины изменений веса">${escapeHtml(state.consultationTopic)}</textarea><small id="consultationTopicError" class="hidden" role="alert"></small></label>`;
  } else {
    reviewTitle.textContent = 'Проверьте сведения обращения';
    reviewDescription.textContent = 'Если что-то указано неточно, исправьте сведения — психолог увидит обновлённую версию.';
    preview.innerHTML = '<span>Подготавливаю сводку…</span>';
  }
  const decline = $('#humanDeclineButton');
  decline.querySelector('strong').textContent = psychologyChat
    ? 'Не звать психолога'
    : labResultsOffer ? 'Не сейчас' : 'Продолжить в обычный чат';
  setHumanChoiceDisabled(false);
  $('#humanModal').classList.remove('hidden');
  if (psychologyChat && state.conversationId) {
    try {
      const preview = await api(`/api/handoff-preview/${state.conversationId}`);
      const facts = preview.facts?.length ? `<ul>${preview.facts.slice(0, 5).map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` : '<span>Подтверждённые факты пока не собраны.</span>';
      $('#handoffPreview').innerHTML = `<strong>${escapeHtml(preview.goal || preview.topic || 'Цель обращения')}</strong>${facts}${preview.open_questions?.length ? `<span>Открытых вопросов: ${preview.open_questions.length}</span>` : ''}<button class="preview-edit" id="editHandoffContext">Исправить сведения</button>`;
    } catch { $('#handoffPreview').innerHTML = '<span>Контекст диалога будет передан вместе с обращением.</span>'; }
  }
}
function closeHumanModal() {
  $('#humanModal').classList.add('hidden');
}
function declineHumanSpecialist() {
  if (state.conversationType !== 'masterclass_psychology') {
    closeHumanModal();
    $('#taskStatus').textContent = 'ИИ продолжает отвечать';
    updateChatMode(true, 'none', null);
    focusChatInput();
    return;
  }
  closeHumanModal();
  $('#taskStatus').textContent = 'ИИ продолжает отвечать';
  updateChatMode(true, 'none', null);
  focusChatInput();
}
function setHumanChoiceDisabled(disabled) {
  $('#humanChatButton').disabled = disabled;
  $('#humanDeclineButton').disabled = disabled;
}

async function chooseHumanSpecialistChat(consultationRequest = true) {
  if (state.processing) return;
  if (consultationRequest) {
    const topicInput = $('#consultationTopic');
    const topic = topicInput?.value.trim() || state.consultationTopic.trim();
    if (topic.length < 5) {
      const error = $('#consultationTopicError');
      if (error) {
        error.textContent = 'Кратко укажите тему разговора с врачом.';
        error.classList.remove('hidden');
      }
      topicInput?.focus();
      return;
    }
    state.consultationTopic = topic;
  }
  if (!state.profile) await loadProfile();
  if (!interpretationProfileComplete()) {
    closeHumanModal();
    openInterpretationProfileModal(consultationRequest ? 'consultation' : 'human_chat');
    return;
  }
  if (consultationRequest) {
    if (!state.conversationId) {
      state.processing = true;
      setHumanChoiceDisabled(true);
      beginUserProgress('Открываем запись на консультацию…');
      try {
        const conversation = await api('/api/conversations', {
          method:'POST', body:JSON.stringify({title:'Консультация врача'}),
        });
        state.conversationId = conversation.id;
        state.conversationType = conversation.dialog_type || 'general';
        localStorage.setItem('consilium_conversation_id', state.conversationId);
        await loadConversationList();
      } catch (error) {
        const topicError = $('#consultationTopicError');
        if (topicError) {
          topicError.textContent = error.message || 'Не удалось открыть запись. Попробуйте ещё раз.';
          topicError.classList.remove('hidden');
        } else addSystemError(error.message);
        return;
      } finally {
        state.processing = false;
        setHumanChoiceDisabled(false);
        endUserProgress();
      }
    }
    closeHumanModal();
    state.paymentReviewSource = 'consultation';
    state.paymentReviewOrderId = '';
    state.paymentReviewConversationId = state.conversationId;
    renderConsultationPayment();
    return;
  }
  state.processing = true;
  setHumanChoiceDisabled(true);
  try {
    const result = await api('/api/human-preference', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: state.conversationId,
        channel:'chat',
        consultation_request:false,
      }),
    });
    closeHumanModal();
    updateChatMode(false, result.human_status, result.ticket_id);
    const recipientRole = result.recipient_role || 'manager';
    setActiveAgent(recipientRole);
    addMessage(
      'agent', result.assistant_message.content, recipientRole, false,
      result.assistant_message.created_at,
      { ...(result.assistant_message.metadata || {}), _message_id:result.assistant_message.id },
    );
    const psychologyChat = recipientRole === 'psychologist';
    $('#taskStatus').textContent = psychologyChat
      ? 'Сообщения ждут ответа психолога'
      : recipientRole === 'doctor'
        ? 'Заявка на консультацию передана врачу'
        : 'Сообщения ждут ответа медицинского специалиста';
    input.placeholder = psychologyChat
      ? 'Напишите психологу...'
      : 'Напишите медицинскому специалисту...';
    await markConversationRead(state.conversationId);
    await loadConversationList();
  } catch (error) {
    if (error.code === 'consultation_profile_required') {
      closeHumanModal();
      openInterpretationProfileModal(consultationRequest ? 'consultation' : 'human_chat');
      return;
    }
    addSystemError(error.message);
    setHumanChoiceDisabled(false);
  } finally {
    state.processing = false;
    focusChatInput();
  }
}
function closeFunctionMenu() {
  $('#functionMenu').classList.add('hidden');
  $('#functionMenuButton').setAttribute('aria-expanded', 'false');
}

function closeWeightToolsMenu() {
  $('#weightToolsMenu').classList.add('hidden');
  $('#weightToolsButton').setAttribute('aria-expanded', 'false');
}

function toggleWeightToolsMenu() {
  const willOpen = $('#weightToolsMenu').classList.contains('hidden');
  closeFunctionMenu();
  $('#weightToolsMenu').classList.toggle('hidden', !willOpen);
  $('#weightToolsButton').setAttribute('aria-expanded', String(willOpen));
}

function toggleFunctionMenu() {
  const willOpen = $('#functionMenu').classList.contains('hidden');
  closeWeightToolsMenu();
  $('#functionMenu').classList.toggle('hidden', !willOpen);
  $('#functionMenuButton').setAttribute('aria-expanded', String(willOpen));
}

function openCapabilities() {
  closeFunctionMenu();
  $('#capabilitiesModal').classList.remove('hidden');
  trackEvent('capabilities_viewed', {screen:'capabilities'});
}

const purchaseStatusLabels = {
  creating:'Создаётся', pending:'Ожидает оплаты', waiting_for_capture:'Подтверждается',
  succeeded:'Оплачено', canceled:'Неуспешно', abandoned:'Не завершено', failed:'Ошибка',
};

const purchaseStatusDetails = {
  creating:{icon:'…',note:'Заказ создаётся. Если это занимает долго, попробуйте повторить.'},
  pending:{icon:'→',note:'Оплата ещё не завершена. Можно вернуться на защищённую страницу оплаты.'},
  waiting_for_capture:{icon:'⌛',note:'ЮKassa уже обрабатывает платёж. Дополнительных действий не требуется.'},
  succeeded:{icon:'✓',note:'Оплата подтверждена ЮKassa. Запись нельзя удалить.'},
  canceled:{icon:'×',note:'Платёж отменён или отклонён. Деньги не списаны.'},
  abandoned:{icon:'↩',note:'Вы вышли до подтверждения оплаты.'},
  failed:{icon:'!',note:'Не удалось создать платёж. Можно оформить заказ повторно.'},
};

function purchaseDate(value) {
  if (!value) return 'Дата не указана';
  return new Intl.DateTimeFormat('ru', {
    day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit',
  }).format(new Date(value));
}

function renderPurchases(items, highlightOrderId = '') {
  const list = $('#purchasesList');
  const paidCount = items.filter(item => item.status === 'succeeded' && item.paid).length;
  const attentionCount = items.length - paidCount;
  $('#purchasesSummary').innerHTML = items.length
    ? `<span><small>Всего заказов</small><strong>${items.length}</strong></span><span><small>Оплачено</small><strong>${paidCount}</strong></span><span class="${attentionCount ? 'active' : ''}"><small>Требуют внимания</small><strong>${attentionCount}</strong></span>`
    : '';
  if (!items.length) {
    list.innerHTML = '<div class="purchases-empty"><span>₽</span><strong>Покупок пока нет</strong><p>Здесь появятся ваши попытки онлайн-оплаты.</p></div>';
    return;
  }
  list.innerHTML = items.map((item, index) => {
    const rawStatus = String(item.status || 'failed');
    const status = purchaseStatusLabels[rawStatus] ? rawStatus : 'failed';
    const detail = purchaseStatusDetails[status];
    const products = Array.isArray(item.items) ? item.items : [];
    const orderLabel = item.order_type === 'psychology_session'
      ? 'Сессия с психологом'
      : item.order_type === 'consultation' ? 'Консультация' : 'Заказ';
    const classes = ['purchase-card', `status-${status}`];
    if (item.id === highlightOrderId) classes.push('highlighted');
    return `<article class="${classes.join(' ')}" data-purchase-id="${escapeHtml(item.id)}">
      <header class="purchase-card-head">
        <div class="purchase-status-icon" aria-hidden="true">${detail.icon}</div>
        <div class="purchase-card-title"><small>${orderLabel} ${items.length - index} · ${purchaseDate(item.created_at)}</small><strong>${escapeHtml(purchaseStatusLabels[status])}</strong></div>
        <b class="purchase-card-amount">${Number(item.amount || 0).toLocaleString('ru-RU', {minimumFractionDigits:0, maximumFractionDigits:2})} ₽</b>
      </header>
      <p class="purchase-status-note">${escapeHtml(detail.note)}</p>
      <div class="purchase-products"><span>Состав заказа</span><ul>${products.map(product => `<li><span>${escapeHtml(product.name || 'Обследование')}</span><b>${Number(product.price || 0).toLocaleString('ru-RU')} ₽</b></li>`).join('')}</ul></div>
      <footer><span>№ ${escapeHtml(String(item.id || '').slice(-8).toUpperCase())}</span>${item.test ? '<em>Тестовый платёж</em>' : '<em>ЮKassa</em>'}</footer>
      <div class="purchase-actions">
        ${status === 'pending' && item.confirmation_url ? `<button type="button" class="purchase-primary-action" data-purchase-action="continue">Продолжить оплату</button>` : ''}
        ${['creating','canceled','abandoned','failed'].includes(status) ? `<button type="button" class="purchase-primary-action" data-purchase-action="retry">Повторить заказ</button>` : ''}
        ${['pending','waiting_for_capture','abandoned'].includes(status) ? `<button type="button" class="purchase-refresh-action" data-purchase-action="refresh">Проверить статус</button>` : ''}
        ${['canceled','abandoned','failed'].includes(status) ? `<button type="button" class="purchase-delete-action" data-purchase-action="delete">Удалить из списка</button>` : ''}
      </div>
      <div class="purchase-delete-confirm hidden" data-purchase-confirm>
        <div><strong>Удалить эту попытку?</strong><small>Успешные оплаты всегда сохраняются.</small></div>
        <button type="button" data-purchase-action="cancel-delete">Оставить</button>
        <button type="button" data-purchase-action="confirm-delete">Удалить</button>
      </div>
    </article>`;
  }).join('');
  if (highlightOrderId) requestAnimationFrame(() => list.querySelector('.highlighted')?.scrollIntoView({block:'nearest'}));
}

async function openPurchases({ highlightOrderId = '' } = {}) {
  closeFunctionMenu();
  $('#purchasesSummary').innerHTML = '';
  $('#purchasesList').innerHTML = '<div class="purchases-loading"><span></span><p>Загружаем покупки…</p></div>';
  $('#purchasesModal').classList.remove('hidden');
  try {
    const result = await api('/api/purchases');
    state.purchases = result.purchases || [];
    renderPurchases(state.purchases, highlightOrderId);
    trackEvent('purchases_viewed', {purchase_count:state.purchases.length});
  } catch (error) {
    $('#purchasesList').innerHTML = `<div class="purchases-empty error"><strong>Не удалось загрузить покупки</strong><p>${escapeHtml(error.message)}</p></div>`;
  }
}

function closePurchases() { $('#purchasesModal').classList.add('hidden'); }

function renderConsultations(items) {
  const root = $('#consultationsList');
  if (!items.length) {
    root.innerHTML = '<div class="consultations-empty"><strong>Оплаченных консультаций пока нет</strong><span>Оплатите консультацию за 900 ₽, и врач получит заявку для согласования даты и формата.</span></div>';
    return;
  }
  root.innerHTML = items.map((item, index) => `
    <article class="consultation-card">
      <i aria-hidden="true">✓</i>
      <div><strong>Консультация Татьяны Витальевны № ${items.length - index}</strong><small>${purchaseDate(item.paid_at || item.created_at)}</small></div>
      <b>${Number(item.amount || 900).toLocaleString('ru-RU', {maximumFractionDigits:2})} ₽</b>
    </article>`).join('');
}

async function openConsultations() {
  closeFunctionMenu();
  const requestButton = $('#consultationRequestButton');
  requestButton.classList.add('hidden');
  $('#consultationsList').innerHTML = '<div class="purchases-loading"><span></span><p>Загружаем консультации…</p></div>';
  $('#consultationsModal').classList.remove('hidden');
  beginUserProgress('Загружаем консультации…');
  try {
    const result = await api('/api/consultations');
    state.consultations = result.consultations || [];
    renderConsultations(state.consultations);
    requestButton.classList.remove('hidden');
    trackEvent('consultations_viewed', {consultation_count:state.consultations.length});
  } catch (error) {
    requestButton.classList.add('hidden');
    $('#consultationsList').innerHTML = `<div class="consultations-empty"><strong>Не удалось загрузить консультации</strong><span>${escapeHtml(error.message)}</span></div>`;
  } finally {
    endUserProgress();
  }
}

function closeConsultations() { $('#consultationsModal').classList.add('hidden'); }

async function requestConsultationFromMenu() {
  closeConsultations();
  trackEvent('consultation_request_opened', {source:'consultations_menu'});
  if (!state.conversationId) {
    beginUserProgress('Открываем запись на консультацию…');
    try {
      const conversation = await api('/api/conversations', {
        method:'POST', body:JSON.stringify({title:'Консультация врача'}),
      });
      await openConversation(conversation.id);
    } catch (error) {
      addSystemError(error.message);
      return;
    } finally {
      endUserProgress();
    }
  }
  await chooseHumanSpecialistChat(true);
}

function purchaseById(orderId) {
  return state.purchases.find(item => item.id === orderId);
}

function continuePurchase(item) {
  if (!item?.confirmation_url?.startsWith('https://')) return;
  localStorage.setItem(PAYMENT_PENDING_ORDER_KEY, JSON.stringify({
    id:item.id, returnToChat:true,
    source:item.order_type === 'psychology_session' ? 'psychology_session' : item.order_type === 'consultation' ? 'consultation' : 'purchases',
    conversationId:item.conversation_id || '',
    sessionCount:item.order_type === 'psychology_session' ? psychologyPackageFromOrder(item).sessions : undefined,
    savedAt:Date.now(),
  }));
  trackEvent('payment_continued', {provider:'yookassa'});
  window.location.assign(item.confirmation_url);
}

async function retryPurchase(item) {
  if (item?.status === 'abandoned') {
    const checked = await api(`/api/payments/${encodeURIComponent(item.id)}`);
    const refreshed = checked.order;
    state.purchases = state.purchases.map(purchase => purchase.id === item.id ? refreshed : purchase);
    if (['pending','waiting_for_capture','succeeded'].includes(refreshed.status)) {
      if (refreshed.status === 'succeeded' && refreshed.paid && refreshed.order_type === 'examinations') {
        state.onboarding = await api('/api/onboarding');
        state.profile = state.onboarding.profile;
        state.selectedTests = new Set(state.onboarding.selected_tests || []);
        trackEvent('payment_succeeded', {provider:'yookassa', source:'purchases_retry'});
      }
      renderPurchases(state.purchases, item.id);
      return false;
    }
  }
  if (item?.order_type === 'consultation') {
    closePurchases();
    state.paymentReviewSource = 'consultation';
    state.paymentReviewOrderId = item.id;
    state.paymentReviewConversationId = item.conversation_id || state.conversationId || '';
    renderConsultationPayment();
    return true;
  }
  if (item?.order_type === 'psychology_session') {
    closePurchases();
    state.paymentReviewSource = 'psychology_session';
    state.paymentReviewOrderId = item.id;
    state.paymentReviewConversationId = item.conversation_id || state.conversationId || '';
    state.psychologySessionPackageSize = psychologyPackageFromOrder(item).sessions;
    renderPsychologySessionPayment();
    return true;
  }
  const available = new Set((state.onboarding?.tests || []).map(test => test.id));
  const selected = (item?.items || []).map(product => product.id).filter(id => available.has(id));
  if (!selected.length) throw new Error('Эти обследования больше недоступны. Выберите актуальные варианты заново.');
  closePurchases();
  state.returnToChatAfterExaminations = true;
  state.paymentReviewSource = 'purchases';
  state.paymentReviewOrderId = item.id;
  state.selectedTests = new Set(selected);
  $('#appShell').classList.add('hidden');
  $('#onboarding').classList.remove('hidden');
  state.onboarding = await api('/api/onboarding/exams', {
    method:'POST', body:JSON.stringify({selected_tests:selected}),
  });
  trackEvent('payment_retried', {provider:'yookassa', selected_count:selected.length});
  renderPayment();
  return true;
}

async function deletePurchaseAttempt(card, item) {
  const confirmBox = card.querySelector('[data-purchase-confirm]');
  confirmBox.querySelectorAll('button').forEach(button => { button.disabled = true; });
  try {
    await api(`/api/purchases/${encodeURIComponent(item.id)}`, {method:'DELETE'});
    trackEvent('purchase_attempt_removed', {provider:'yookassa', status:item.status});
    state.purchases = state.purchases.filter(purchase => purchase.id !== item.id);
    renderPurchases(state.purchases);
  } catch (error) {
    confirmBox.classList.add('error');
    confirmBox.querySelector('small').textContent = error.message;
    confirmBox.querySelectorAll('button').forEach(button => { button.disabled = false; });
  }
}

async function refreshPurchase(item, button) {
  button.disabled = true;
  const label = button.textContent;
  button.textContent = 'Проверяем…';
  try {
    const result = await api(`/api/payments/${encodeURIComponent(item.id)}`);
    const refreshed = result.order;
    state.purchases = state.purchases.map(purchase => purchase.id === item.id ? refreshed : purchase);
    if (refreshed.status === 'succeeded' && refreshed.paid) {
      state.onboarding = await api('/api/onboarding');
      state.profile = state.onboarding.profile;
      state.selectedTests = new Set(state.onboarding.selected_tests || []);
      trackEvent('payment_succeeded', {provider:'yookassa', source:'purchases'});
    }
    renderPurchases(state.purchases, item.id);
  } catch (error) {
    button.disabled = false;
    button.textContent = label;
    const confirmBox = button.closest('.purchase-card').querySelector('[data-purchase-confirm]');
    confirmBox.classList.remove('hidden');
    confirmBox.classList.add('error');
    confirmBox.querySelector('strong').textContent = 'Не удалось проверить оплату';
    confirmBox.querySelector('small').textContent = error.message;
  }
}

async function handlePurchaseAction(event) {
  const button = event.target.closest('[data-purchase-action]');
  const card = button?.closest('[data-purchase-id]');
  if (!button || !card) return;
  const item = purchaseById(card.dataset.purchaseId);
  if (!item) return;
  const action = button.dataset.purchaseAction;
  const confirmBox = card.querySelector('[data-purchase-confirm]');
  if (action === 'continue') continuePurchase(item);
  else if (action === 'refresh') await refreshPurchase(item, button);
  else if (action === 'retry') {
    button.disabled = true;
    button.textContent = 'Готовим заказ…';
    try {
      const started = await retryPurchase(item);
      if (!started) return;
    }
    catch (error) { button.disabled = false; button.textContent = 'Повторить заказ'; confirmBox.classList.remove('hidden'); confirmBox.classList.add('error'); confirmBox.querySelector('strong').textContent = 'Не удалось повторить заказ'; confirmBox.querySelector('small').textContent = error.message; }
  }
  else if (action === 'delete') { confirmBox.classList.remove('hidden'); button.closest('.purchase-actions').classList.add('hidden'); }
  else if (action === 'cancel-delete') { confirmBox.classList.add('hidden'); confirmBox.classList.remove('error'); card.querySelector('.purchase-actions').classList.remove('hidden'); }
  else if (action === 'confirm-delete') await deletePurchaseAttempt(card, item);
}

function openDeleteMyDataConfirmation() {
  const error = $('#deleteMyDataError');
  error.textContent = '';
  error.classList.add('hidden');
  $('#deleteMyDataConfirm').disabled = false;
  $('#deleteMyDataConfirm').textContent = 'Удалить всё';
  $('#deleteMyDataModal').classList.remove('hidden');
  requestAnimationFrame(() => $('#deleteMyDataCancel').focus());
}

function openLogoutConfirmation() {
  const error = $('#logoutError');
  error.textContent = '';
  error.classList.add('hidden');
  $('#logoutConfirm').disabled = false;
  $('#logoutConfirm').textContent = 'Выйти';
  $('#capabilitiesModal').classList.add('hidden');
  $('#logoutModal').classList.remove('hidden');
  requestAnimationFrame(() => $('#logoutCancel').focus());
}

function closeLogoutConfirmation() {
  if ($('#logoutConfirm').disabled) return;
  $('#logoutModal').classList.add('hidden');
}

async function logoutCurrentDevice() {
  const confirmButton = $('#logoutConfirm');
  const errorBox = $('#logoutError');
  confirmButton.disabled = true;
  confirmButton.textContent = 'Выходим…';
  errorBox.textContent = '';
  errorBox.classList.add('hidden');
  try {
    await api('/api/logout', {
      method:'POST',
      headers:{'X-Consilium-Action':'logout'},
      body:JSON.stringify({confirmation:'logout'}),
    });
    await clearLocalUserData();
    window.location.replace('/');
  } catch (error) {
    errorBox.textContent = `Не удалось выйти: ${error.message}`;
    errorBox.classList.remove('hidden');
    confirmButton.disabled = false;
    confirmButton.textContent = 'Выйти';
  }
}

function closeDeleteMyDataConfirmation() {
  if ($('#deleteMyDataConfirm').disabled) return;
  $('#deleteMyDataModal').classList.add('hidden');
}

async function clearLocalUserData() {
  localStorage.clear();
  sessionStorage.clear();
  if ('caches' in window) {
    try {
      const cacheNames = await caches.keys();
      await Promise.all(cacheNames.map(cacheName => caches.delete(cacheName)));
    } catch (error) {
      console.warn('Не удалось очистить кэш приложения', error);
    }
  }
}

async function deleteMyData() {
  const confirmButton = $('#deleteMyDataConfirm');
  const errorBox = $('#deleteMyDataError');
  confirmButton.disabled = true;
  confirmButton.textContent = 'Удаляем…';
  errorBox.textContent = '';
  errorBox.classList.add('hidden');
  try {
    await api('/api/delete-my-data', {
      method:'POST',
      headers:{'X-Consilium-Action':'delete-my-data'},
      body:JSON.stringify({confirmation:'delete-my-data'}),
    });
    await clearLocalUserData();
    window.location.replace('/');
  } catch (error) {
    errorBox.textContent = `Не удалось удалить данные: ${error.message}`;
    errorBox.classList.remove('hidden');
    confirmButton.disabled = false;
    confirmButton.textContent = 'Удалить всё';
  }
}

function renderFontSizeModal() {
  $('#fontSizeOptions').innerHTML = fontSizeChoices('font-size-choice');
}

function openFontSizeModal() {
  closeFunctionMenu();
  renderFontSizeModal();
  $('#fontSizeModal').classList.remove('hidden');
}

function closeFontSizeModal() { $('#fontSizeModal').classList.add('hidden'); }

async function updateFontSize(size) {
  applyFontSize(size);
  renderFontSizeModal();
  try {
    state.onboarding = await api('/api/onboarding/appearance', { method:'POST', body:JSON.stringify({ font_size:size }) });
  } catch (error) { addSystemError(error.message); }
}

async function closeCapabilities({ suppressFollowup = false } = {}) {
  $('#capabilitiesModal').classList.add('hidden');
  trackEvent('capabilities_closed', {screen:'capabilities'});
  if (state.onboarding?.status === 'complete' && !state.onboarding.intro_seen) {
    try {
      state.onboarding = await api('/api/onboarding/intro-seen', { method:'POST', body:'{}' });
    } catch (error) { console.warn('Не удалось сохранить просмотр возможностей', error); }
  }
  if (await maybeOfferHealthPassport()) {
    installAfterCapabilities = false;
    return;
  }
  if (suppressFollowup) {
    installAfterCapabilities = false;
  } else if (installAfterCapabilities) {
    installAfterCapabilities = false;
    openInstallApp();
  } else {
    scheduleInstallOffer();
  }
}

async function openExaminationsFromCapabilities() {
  await closeCapabilities({ suppressFollowup:true });
  state.returnToChatAfterExaminations = true;
  state.selectedTests = new Set(state.onboarding?.selected_tests || []);
  $('#appShell').classList.add('hidden');
  $('#onboarding').classList.remove('hidden');
  renderCurrentExamSelectionSummary();
}

async function editProfileFromChatExamFlow() {
  await openMainApp({ skipIntro:true });
  await openProfile();
}

function openContextEditor() {
  if (!state.context) return;
  $('#contextGoal').value = state.context.user_goal || '';
  $('#contextFacts').value = (state.context.known_facts || []).join('\n');
  $('#contextQuestions').value = (state.context.open_questions || []).join('\n');
  $('#contextModal').classList.remove('hidden');
}

async function saveContext() {
  if (!state.conversationId || !state.context) return;
  const updated = { ...state.context,
    user_goal: $('#contextGoal').value.trim(),
    known_facts: $('#contextFacts').value.split('\n').map(x => x.trim()).filter(Boolean),
    open_questions: $('#contextQuestions').value.split('\n').map(x => x.trim()).filter(Boolean),
  };
  try {
    const result = await api('/api/context', { method: 'POST', body: JSON.stringify({ conversation_id: state.conversationId, context: updated }) });
    state.context = result.context;
    renderInsights();
    $('#contextModal').classList.add('hidden');
    $('#taskStatus').textContent = 'Контекст подтверждён пользователем';
    if (state.returnToHumanAfterContextEdit) {
      const ticketId = state.contextEditTicketId;
      state.returnToHumanAfterContextEdit = false;
      state.contextEditTicketId = null;
      await openHumanModal();
    }
  } catch (error) { addSystemError(error.message); }
}

function closeContextEditor() {
  $('#contextModal').classList.add('hidden');
  if (!state.returnToHumanAfterContextEdit) return;
  const ticketId = state.contextEditTicketId;
  state.returnToHumanAfterContextEdit = false;
  state.contextEditTicketId = null;
  openHumanModal();
}

async function loadMemories() {
  try { state.memories = await api('/api/memories'); } catch { state.memories = []; }
  $('#memoryCount').textContent = state.memories.length;
  const labels = { preference:'Предпочтение', health:'Здоровье', constraint:'Ограничение', goal:'Цель' };
  $('#memoryList').innerHTML = state.memories.length ? state.memories.map(item => `<div class="memory-item"><small>${labels[item.category] || item.category}</small><span>${escapeHtml(item.content)}</span><button data-memory-delete="${item.id}" aria-label="Удалить">×</button></div>`).join('') : '<p class="no-conversations">Пока ничего не сохранено</p>';
}

async function loadProfile() {
  try { state.profile = await api('/api/profile'); }
  catch { state.profile = null; }
  renderProfileStatus();
}

const HEALTH_PASSPORT_PROGRESS = [
  'Изучаю ответы анкеты',
  'Считаю индекс массы тела',
  'Сопоставляю показатели и привычки',
  'Выделяю важное без лишней тревоги',
  'Формулирую вопросы специалисту',
  'Собираю паспорт здоровья',
];

async function loadHealthPassport() {
  try { state.healthPassport = await api('/api/health-passport'); }
  catch { state.healthPassport = null; }
  renderProfileHealthPassport();
  return state.healthPassport;
}

function renderProfileHealthPassport() {
  const card = $('#profileHealthPassport');
  if (!card) return;
  const passport = state.healthPassport;
  const ready = passport?.status === 'ready';
  const generating = passport?.status === 'generating';
  card.classList.toggle('hidden', !ready && !passport?.eligible);
  $('#profileHealthPassportStatus').textContent = ready
    ? 'Готов · персональное резюме и вопросы специалисту'
    : generating ? 'Формируется — можно открыть и проверить'
    : 'Персональное резюме по вашей анкете';
  $('#profileHealthPassportOpen').textContent = ready
    ? 'Открыть' : generating ? 'Проверить' : 'Создать бесплатно';
  $('#profileHealthPassportDownload').classList.toggle('hidden', !ready);
}

function stopHealthPassportProgress() {
  if (state.healthPassportProgressTimer) clearInterval(state.healthPassportProgressTimer);
  state.healthPassportProgressTimer = null;
}

function showHealthPassportModal() {
  $('#healthPassportModal').classList.remove('hidden');
}

function closeHealthPassportModal({showMessengerFollowup = true, resumeOnboardingFlow = true} = {}) {
  stopHealthPassportProgress();
  $('#healthPassportModal').classList.add('hidden');
  if (showMessengerFollowup && state.messengerLinkJustCompleted) {
    const provider = state.messengerLinkJustCompleted;
    state.messengerLinkJustCompleted = '';
    requestAnimationFrame(() => openMessengerLinkModal({source:'return', justLinked:provider}));
  }
  if (resumeOnboardingFlow && state.postOnboardingFlowBlocked) {
    state.postOnboardingFlowBlocked = false;
    maybeOpenChatGuide();
  }
}

function healthPassportMetric2Active() {
  const modal = $('#healthPassportModal');
  return modal.dataset.metric2Flow === 'true' && modal.dataset.metric2Screen === 'ready';
}

function closeHealthPassportFromUser() {
  if (healthPassportMetric2Active()) {
    trackOnboardingAction('close', 'health_passport_ready');
    $('#healthPassportModal').dataset.metric2Flow = 'false';
  }
  closeHealthPassportModal();
}

function renderHealthPassportOffer({manual = false} = {}) {
  $('#healthPassportModal').dataset.metric2Offer = manual ? 'false' : 'true';
  $('#healthPassportModal').dataset.metric2Flow = manual ? 'false' : 'true';
  $('#healthPassportModal').dataset.metric2Screen = manual ? '' : 'offer';
  $('#healthPassportClose').classList.add('hidden');
  $('#healthPassportContent').innerHTML = `
    <div class="health-passport-offer">
      <div class="health-passport-icon" aria-hidden="true">▤</div>
      <span class="health-passport-kicker">Бесплатно по вашей анкете</span>
      <h2 id="healthPassportTitle">Получить паспорт здоровья?</h2>
      <p>Соберём ответы анкеты в короткий и понятный документ: покажем ключевые показатели, зоны внимания и безопасные следующие шаги.</p>
      <ul><li>важное — без медицинской воды и запугивания;</li><li>вопросы, которые можно сразу обсудить со специалистом;</li><li>PDF можно скачать и позже найти в разделе «Мои данные».</li></ul>
      <p class="health-passport-privacy">Паспорт основан только на ваших ответах и не является диагнозом.</p>
      <div class="health-passport-offer-actions">
        <button type="button" class="primary-button" data-health-passport-generate>Да, получить</button>
        <button type="button" class="secondary-button" ${manual ? 'data-health-passport-close' : 'data-health-passport-decline'}>${manual ? 'Закрыть' : 'Не интересно'}</button>
      </div>
    </div>`;
}

function renderHealthPassportProgress() {
  stopHealthPassportProgress();
  let index = 0;
  $('#healthPassportClose').classList.add('hidden');
  $('#healthPassportContent').innerHTML = `
    <div class="health-passport-loading">
      <div class="health-passport-spinner" aria-hidden="true"></div>
      <span class="health-passport-kicker">Персональный анализ</span>
      <h2 id="healthPassportTitle">Формирую паспорт здоровья</h2>
      <p id="healthPassportProgressText">${HEALTH_PASSPORT_PROGRESS[0]}</p>
      <div class="health-passport-progress" aria-hidden="true"><i id="healthPassportProgressBar"></i></div>
      <small>Обычно это занимает меньше минуты. Окно можно оставить открытым.</small>
    </div>`;
  state.healthPassportProgressTimer = setInterval(() => {
    index = (index + 1) % HEALTH_PASSPORT_PROGRESS.length;
    const text = $('#healthPassportProgressText');
    const bar = $('#healthPassportProgressBar');
    if (text) text.textContent = HEALTH_PASSPORT_PROGRESS[index];
    if (bar) bar.style.width = `${Math.min(94, 18 + index * 15)}%`;
  }, 1400);
}

function healthPassportList(items, className = '') {
  if (!items?.length) return '';
  return `<ul class="${className}">${items.map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`;
}

function healthPassportRecommendedCheckups(content = state.healthPassport?.content || {}) {
  const explicit = (content.recommended_checkups || []).map(item => ({
    id:String(item.id || ''), reason:String(item.reason || ''),
  }));
  const fallback = (state.onboarding?.recommended_test_ids || []).map(id => ({
    id:String(id),
    reason:'Подходит по ответам вашей анкеты и данным паспорта здоровья.',
  }));
  const result = [];
  const families = new Set();
  for (const item of (explicit.length ? explicit : fallback)) {
    const family = EXAMINATION_BASIC_BY_EXTENDED[item.id] || item.id;
    if (!item.id || families.has(family)) continue;
    families.add(family);
    result.push(item);
    if (result.length === 2) break;
  }
  return result;
}

function renderHealthPassportReady(passport = state.healthPassport) {
  stopHealthPassportProgress();
  const content = passport?.content || {};
  const questions = (content.questions || []).slice(0, 3).map((question, index) => `
    <button type="button" data-health-passport-question="${index}"><span>${index + 1}</span>${escapeHtml(question)}<b>→</b></button>`).join('');
  const availableCheckups = new Map(
    (state.onboarding?.tests || []).map(item => [String(item.id), item]),
  );
  const recommendedCheckups = healthPassportRecommendedCheckups(content)
    .map(item => ({...item, test:availableCheckups.get(String(item.id || ''))}))
    .filter(item => item.test);
  const checkups = recommendedCheckups.length ? `
    <section class="health-passport-checkups">
      <h3>Рекомендованные чекапы</h3>
      <p>Подобрали по данным паспорта не больше двух наиболее подходящих вариантов.</p>
      <div>${recommendedCheckups.map(item => `<article><span>✓</span><div><strong>${escapeHtml(item.test.name || '')}</strong><small>${escapeHtml(item.reason || item.test.description || '')}</small></div></article>`).join('')}</div>
      <button type="button" class="primary-button" data-health-passport-checkups>Выбрать чекапы</button>
    </section>` : '';
  $('#healthPassportClose').classList.remove('hidden');
  $('#healthPassportContent').innerHTML = `
    <div class="health-passport-ready">
      <header><div class="health-passport-icon" aria-hidden="true">✓</div><div><span class="health-passport-kicker">Готово</span><h2 id="healthPassportTitle">Паспорт здоровья сформирован</h2></div></header>
      <div class="health-passport-document-ready"><strong>Документ готов</strong><p>Его можно просмотреть сейчас или скачать в формате PDF. Позже паспорт будет доступен в разделе «Мои данные».</p><div><button type="button" class="primary-button" data-health-passport-view>Просмотреть</button><button type="button" class="secondary-button" data-health-passport-download>Скачать PDF</button></div><small class="hidden" id="healthPassportPdfStatus" role="status"></small></div>
      <section class="health-passport-questions"><h3>Главные вопросы специалисту</h3><p>Выбрали не больше трёх самых важных вопросов по вашей анкете. Нажмите на вопрос — он сразу отправится в чат.</p><div>${questions}</div></section>
      ${checkups}
      <div class="health-passport-ready-actions"><button type="button" class="secondary-button" data-health-passport-close>Закрыть</button></div>
    </div>`;
}

function openHealthPassportCheckups() {
  const recommendations = healthPassportRecommendedCheckups()
    .map(item => String(item.id || ''));
  const availableIds = new Set((state.onboarding?.tests || []).map(item => String(item.id)));
  const selected = new Set(state.onboarding?.selected_tests || []);
  recommendations.forEach(id => { if (availableIds.has(id)) selected.add(id); });
  state.selectedTests = selected;
  normalizeSelectedTestPairs();
  if (healthPassportMetric2Active()) {
    trackOnboardingAction('choose_checkups', 'health_passport_ready');
    state.healthPassportCheckupMetric2 = true;
    $('#healthPassportModal').dataset.metric2Flow = 'false';
  }
  state.returnToChatAfterExaminations = true;
  closeHealthPassportModal({showMessengerFollowup:false, resumeOnboardingFlow:false});
  $('#appShell').classList.add('hidden');
  $('#onboarding').classList.remove('hidden');
  renderExamSelection();
  trackEvent('health_passport_checkups_opened', {
    recommended_count:recommendations.filter(id => availableIds.has(id)).length,
  });
}

async function openHealthPassportPdf(mode = 'view') {
  if (healthPassportMetric2Active()) {
    trackOnboardingAction(mode === 'download' ? 'download_pdf' : 'view_pdf', 'health_passport_ready');
  }
  const status = $('#healthPassportPdfStatus');
  const viewer = mode === 'view' ? window.open('', '_blank') : null;
  if (viewer) {
    viewer.document.title = 'Паспорт здоровья';
    viewer.document.body.textContent = 'Открываем паспорт здоровья…';
  }
  if (status) {
    status.textContent = mode === 'view' ? 'Открываем документ…' : 'Готовим файл…';
    status.classList.remove('hidden', 'error');
  }
  try {
    const response = await fetch('/api/health-passport/pdf', {
      credentials:'same-origin', headers:{Accept:'application/pdf'},
    });
    const buffer = await response.arrayBuffer();
    const signature = String.fromCharCode(...new Uint8Array(buffer.slice(0, 5)));
    if (!response.ok || !String(response.headers.get('Content-Type') || '').includes('application/pdf') || signature !== '%PDF-') {
      let detail = 'Не удалось сформировать PDF. Попробуйте ещё раз.';
      try { detail = JSON.parse(new TextDecoder().decode(buffer)).detail || detail; } catch {}
      throw new Error(detail);
    }
    const url = URL.createObjectURL(new Blob([buffer], {type:'application/pdf'}));
    if (mode === 'view') {
      if (viewer) viewer.location.replace(url);
      else {
        const link = document.createElement('a'); link.href = url; link.target = '_blank'; link.rel = 'noopener'; link.click();
      }
    } else {
      const link = document.createElement('a');
      link.href = url; link.download = 'Паспорт-здоровья.pdf';
      document.body.appendChild(link); link.click(); link.remove();
    }
    if (status) status.classList.add('hidden');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (error) {
    if (viewer) viewer.close();
    if (status) {
      status.textContent = error.message;
      status.classList.add('error');
      status.classList.remove('hidden');
    }
  }
}

function renderHealthPassportError(message) {
  stopHealthPassportProgress();
  $('#healthPassportClose').classList.remove('hidden');
  $('#healthPassportContent').innerHTML = `
    <div class="health-passport-error">
      <div class="health-passport-icon" aria-hidden="true">!</div>
      <h2 id="healthPassportTitle">Не удалось создать паспорт</h2>
      <p>${escapeHtml(message || 'Попробуйте ещё раз через минуту.')}</p>
      <div class="health-passport-offer-actions"><button type="button" class="primary-button" data-health-passport-generate>Попробовать ещё раз</button><button type="button" class="secondary-button" data-health-passport-close>Закрыть</button></div>
    </div>`;
}

async function maybeOfferHealthPassport() {
  if (state.healthPassportOfferHandled) return false;
  const passport = await loadHealthPassport();
  if (!passport?.should_offer) return false;
  state.healthPassportOfferHandled = true;
  renderHealthPassportOffer();
  showHealthPassportModal();
  trackOnboardingScreen('health_passport_offer');
  trackEvent('health_passport_offer_viewed', {screen:'chat'});
  return true;
}

async function openHealthPassport() {
  closeFunctionMenu();
  closeProfileModal();
  $('#healthPassportModal').dataset.metric2Offer = 'false';
  $('#healthPassportModal').dataset.metric2Flow = 'false';
  $('#healthPassportModal').dataset.metric2Screen = '';
  const passport = await loadHealthPassport();
  if (passport?.status === 'ready') renderHealthPassportReady(passport);
  else if (passport?.status === 'generating') renderHealthPassportProgress();
  else renderHealthPassportOffer({manual:true});
  showHealthPassportModal();
}

async function declineHealthPassport() {
  if ($('#healthPassportModal').dataset.metric2Offer === 'true') {
    trackOnboardingAction('decline', 'health_passport_offer');
    $('#healthPassportModal').dataset.metric2Offer = 'false';
    $('#healthPassportModal').dataset.metric2Flow = 'false';
    $('#healthPassportModal').dataset.metric2Screen = '';
  }
  try {
    state.healthPassport = await api('/api/health-passport/decline', {method:'POST', body:'{}'});
    renderProfileHealthPassport();
  } catch (error) { console.warn('Не удалось сохранить отказ от паспорта', error); }
  closeHealthPassportModal();
}

async function generateHealthPassport() {
  const metric2Flow = $('#healthPassportModal').dataset.metric2Flow === 'true';
  if ($('#healthPassportModal').dataset.metric2Offer === 'true') {
    trackOnboardingAction('accept', 'health_passport_offer');
    $('#healthPassportModal').dataset.metric2Offer = 'false';
  }
  renderHealthPassportProgress();
  trackEvent('health_passport_generation_requested', {screen:'health_passport'});
  try {
    state.healthPassport = await api('/api/health-passport/generate', {method:'POST', body:'{}'});
    renderProfileHealthPassport();
    renderHealthPassportReady(state.healthPassport);
    if (metric2Flow) {
      $('#healthPassportModal').dataset.metric2Screen = 'ready';
      trackOnboardingScreen('health_passport_ready');
    }
  } catch (error) {
    state.healthPassport = null;
    renderProfileHealthPassport();
    renderHealthPassportError(error.message);
  }
}

async function askHealthPassportQuestion(index) {
  const question = state.healthPassport?.content?.questions?.[Number(index)];
  if (!question || state.processing) return;
  if (healthPassportMetric2Active()) {
    trackOnboardingAction('ask_question', 'health_passport_ready');
    $('#healthPassportModal').dataset.metric2Flow = 'false';
  }
  closeHealthPassportModal({showMessengerFollowup:false, resumeOnboardingFlow:false});
  closeProfileModal();
  if (state.conversationType !== 'general' || !state.aiEnabled) newConversation();
  await processMessage(question);
  if (state.postOnboardingFlowBlocked) {
    state.postOnboardingFlowBlocked = false;
    maybeOpenChatGuide();
  }
}

function profileCompletion(profile = state.profile) {
  if (!profile) return 0;
  const checks = [profile.company_inn, profile.age, profile.sex, profile.height_cm, profile.weight_kg,
    profile.smoking && profile.smoking !== 'unknown', profile.alcohol && profile.alcohol !== 'unknown',
    profile.activity && profile.activity !== 'unknown', profile.blood_pressure && profile.blood_pressure !== 'unknown',
    profile.driving_time && profile.driving_time !== 'unknown'];
  return Math.round(checks.filter(Boolean).length / checks.length * 100);
}

function renderProfileStatus() {
  const completion = profileCompletion();
  $('#profileCompletion').textContent = `${completion}%`;
  $('#profileStatus').textContent = completion ? `Заполнено на ${completion}%` : 'Не заполнены';
  $('#capabilityProfileStatus').textContent = completion ? `${completion}%` : 'Заполнить';
  const hasTubeNumber = Boolean(state.profile?.tube_number?.trim());
  $('#menuLabResultsStatus').textContent = hasTubeNumber ? 'Номер пробирки сохранён' : 'Нужно ввести номер пробирки';
  $('#capabilityLabResultsStatus').textContent = hasTubeNumber ? 'Проверить' : 'Ввести номер';
}

async function openProfile() {
  await loadMemories();
  await loadHealthPassport();
  const profile = state.profile || {};
  $('#profileChelId').value = profile.chel_id || '';
  $('#profileCompanyInn').value = profile.company_inn || '';
  $('#profileName').value = profile.preferred_name || '';
  $('#profileAge').value = profile.age ?? '';
  $('#profileSex').value = profile.sex || '';
  $('#profileHeight').value = profile.height_cm ?? '';
  $('#profileWeight').value = profile.weight_kg ?? '';
  $('#profileSmoking').value = profile.smoking || 'unknown';
  $('#profileAlcohol').value = profile.alcohol || 'unknown';
  $('#profileActivity').value = profile.activity || 'unknown';
  $('#profilePressure').value = profile.blood_pressure || 'unknown';
  $('#profileSugar').value = profile.blood_sugar || 'unknown';
  $('#profileDrivingTime').value = profile.driving_time || 'unknown';
  $('#profileFatigue').value = profile.fatigue || 'unknown';
  $('#profileJoints').value = profile.joint_pain || 'unknown';
  $('#profileConditions').value = (profile.conditions || []).join('\n');
  $('#profileMedications').value = (profile.medications || []).join('\n');
  $('#profileAllergies').value = (profile.allergies || []).join('\n');
  $('#profileTubeNumber').value = profile.tube_number || '';
  $('#profileNotes').value = profile.notes || '';
  updateProfileBmi();
  $('#profileModal').classList.remove('hidden');
  setupCompanyInnSuggestions('#profileCompanyInn', '#profileCompanyInnSuggestions');
}

function updateProfileBmi() {
  const height = Number($('#profileHeight').value);
  const weight = Number($('#profileWeight').value);
  $('#profileBmi').textContent = height > 0 && weight > 0
    ? `Расчётный ИМТ: ${(weight / ((height / 100) ** 2)).toFixed(1)}. Специалисты учтут его только вместе с остальными данными.`
    : 'ИМТ появится после заполнения роста и веса';
}

function profileLines(selector) {
  return $(selector).value.split('\n').map(item => item.trim()).filter(Boolean);
}

async function saveProfile() {
  for (const selector of ['#profileAge', '#profileHeight', '#profileWeight']) {
    const field = $(selector);
    if (field.value && !field.checkValidity()) {
      field.reportValidity();
      return;
    }
  }
  const payload = {
    company_inn: $('#profileCompanyInn').value.trim(),
    preferred_name: $('#profileName').value.trim(), age: $('#profileAge').value,
    sex: $('#profileSex').value, height_cm: $('#profileHeight').value,
    weight_kg: $('#profileWeight').value,
    pregnancy: state.profile?.pregnancy || 'not_applicable',
    smoking: $('#profileSmoking').value, conditions: profileLines('#profileConditions'),
    alcohol: $('#profileAlcohol').value, activity: $('#profileActivity').value,
    blood_pressure: $('#profilePressure').value, blood_sugar: $('#profileSugar').value,
    driving_time: $('#profileDrivingTime').value,
    fatigue: $('#profileFatigue').value, joint_pain: $('#profileJoints').value,
    dark_in_eyes: state.profile?.dark_in_eyes || 'unknown',
    medications: profileLines('#profileMedications'), allergies: profileLines('#profileAllergies'),
    tube_number: normalizeTubeNumber($('#profileTubeNumber').value),
    notes: $('#profileNotes').value.trim(),
  };
  try {
    state.profile = await api('/api/profile', { method:'POST', body:JSON.stringify(payload) });
    renderProfileStatus();
    $('#profileModal').classList.add('hidden');
    $('#taskStatus').textContent = 'Данные сохранены · специалисты учтут их в ответах';
  } catch (error) { addSystemError(error.message); }
}

function profilePayloadWithTube(tubeNumber) {
  const profile = state.profile || {};
  return {
    company_inn: profile.company_inn || '',
    preferred_name: profile.preferred_name || '',
    age: profile.age ?? '',
    sex: profile.sex || '',
    height_cm: profile.height_cm ?? '',
    weight_kg: profile.weight_kg ?? '',
    pregnancy: profile.pregnancy || 'not_applicable',
    smoking: profile.smoking || 'unknown',
    alcohol: profile.alcohol || 'unknown',
    activity: profile.activity || 'unknown',
    blood_pressure: profile.blood_pressure || 'unknown',
    blood_sugar: profile.blood_sugar || 'unknown',
    driving_time: profile.driving_time || 'unknown',
    dark_in_eyes: profile.dark_in_eyes || 'unknown',
    joint_pain: profile.joint_pain || 'unknown',
    fatigue: profile.fatigue || 'unknown',
    conditions: profile.conditions || [],
    medications: profile.medications || [],
    allergies: profile.allergies || [],
    tube_number: tubeNumber,
    notes: profile.notes || '',
  };
}

function renderLabResults() {
  const tubeNumber = state.profile?.tube_number?.trim() || '';
  $('#labTubeStep').classList.toggle('hidden', Boolean(tubeNumber));
  $('#labResultsReady').classList.toggle('hidden', !tubeNumber);
  $('#labTubeError').classList.add('hidden');
  if (tubeNumber) $('#labSavedTube').textContent = tubeNumber;
  else $('#labTubeInput').value = '';
  $('#labResultDocuments').classList.add('hidden');
  $('#labConsultationOffer').classList.add('hidden');
  setLabResultNotificationAction(false);
}

async function openLabResults() {
  closeFunctionMenu();
  if (!state.profile) await loadProfile();
  renderLabResults();
  $('#labResultsModal').classList.remove('hidden');
  if (!state.profile?.tube_number?.trim()) requestAnimationFrame(() => $('#labTubeInput').focus());
  else await fetchLabResults();
}

function closeLabResults() { $('#labResultsModal').classList.add('hidden'); }

function changeLabTube() {
  $('#labTubeInput').value = state.profile?.tube_number || '';
  $('#labResultsReady').classList.add('hidden');
  $('#labTubeStep').classList.remove('hidden');
  $('#labTubeError').classList.add('hidden');
  requestAnimationFrame(() => $('#labTubeInput').focus());
}

async function saveLabTube() {
  const tubeInput = $('#labTubeInput');
  const tubeNumber = normalizeTubeNumber(tubeInput.value);
  tubeInput.value = tubeNumber;
  if (!tubeNumber) {
    $('#labTubeError').classList.remove('hidden');
    $('#labTubeInput').focus();
    return;
  }
  const button = $('#saveLabTubeButton');
  button.disabled = true;
  button.textContent = 'Сохраняю…';
  try {
    state.profile = await api('/api/profile', {
      method:'POST',
      body:JSON.stringify(profilePayloadWithTube(tubeNumber)),
    });
    renderProfileStatus();
    renderLabResults();
    $('#taskStatus').textContent = 'Номер пробирки сохранён';
    await fetchLabResults();
  } catch (error) {
    $('#labTubeError').textContent = error.message;
    $('#labTubeError').classList.remove('hidden');
  } finally {
    button.disabled = false;
    button.textContent = 'Сохранить и продолжить';
  }
}

function setLabResultsState(icon, title, text) {
  $('#labResultsStateIcon').textContent = icon;
  $('#labResultsStateTitle').textContent = title;
  $('#labResultsStateText').textContent = text;
}

function setLabResultNotificationAction(visible, message = '', success = false) {
  const button = $('#requestLabResultNotificationButton');
  const status = $('#labResultNotificationStatus');
  button.classList.toggle('hidden', !visible);
  if (!button.disabled) button.textContent = 'Получить уведомление';
  status.textContent = message;
  status.classList.toggle('hidden', !message);
  status.classList.toggle('success', Boolean(message && success));
}

async function requestLabResultNotification() {
  const button = $('#requestLabResultNotificationButton');
  const status = $('#labResultNotificationStatus');
  if (!linkedMessengerProviders().size) {
    status.textContent = 'Чтобы получить уведомление о готовности результатов, сначала привяжите Telegram или MAX.';
    status.classList.remove('hidden', 'success');
    openMessengerLinkModal({source:'lab_results_notification'});
    return;
  }
  button.disabled = true;
  button.textContent = 'Подключаю…';
  try {
    await api('/api/lab-results/notification', {method:'POST', body:'{}'});
    button.textContent = 'Уведомление подключено';
    status.textContent = 'Готово. Мы напишем в привязанный мессенджер, когда результаты появятся.';
    status.classList.remove('hidden');
    status.classList.add('success');
    $('#taskStatus').textContent = 'Уведомление о результатах подключено';
  } catch (error) {
    button.disabled = false;
    button.textContent = 'Получить уведомление';
    status.textContent = error.message;
    status.classList.remove('hidden', 'success');
  }
}

function normalizeLabDocuments(items = []) {
  return items.map((item, index) => typeof item === 'string'
    ? { id:`legacy-${index}`, index, title:`Результаты анализов${items.length > 1 ? ` · документ ${index + 1}` : ''}`, url:item }
    : item
  ).filter(item => item?.url && item?.id);
}

function labDocumentsMarkup(items, placement = 'modal', interactive = true) {
  const documents = normalizeLabDocuments(items);
  if (!documents.length) return '';
  const cards = documents.map((document, index) => `
    <article class="lab-document-card">
      <a href="${escapeAttr(document.url)}" target="_blank" rel="noopener noreferrer">
        <i>▤</i><span><strong>${escapeHtml(document.title || `Документ ${index + 1}`)}</strong><small>Открыть оригинальный документ</small></span>
      </a>
      ${interactive ? `<div class="lab-document-actions">
        <button type="button" data-lab-interpret="${escapeAttr(document.id)}">ИИ-расшифровка</button>
        <button type="button" data-lab-specialist="${escapeAttr(document.id)}">Анализ специалистом</button>
      </div>` : ''}
    </article>`).join('');
  const allButton = interactive && documents.length > 1
    ? '<div class="lab-all-actions"><button class="lab-interpret-all" type="button" data-lab-interpret="all">ИИ: все документы</button><button class="lab-specialist-all" type="button" data-lab-specialist="all">Специалист: все документы</button></div>'
    : '';
  const note = interactive
    ? 'ИИ даст ответ сразу. Бесплатный анализ специалистом поступит в этот чат после проверки врачом.'
    : 'Эти документы переданы врачу вместе с запросом.';
  return `<div class="lab-document-list" data-placement="${placement}">${cards}${allButton}<small class="lab-ai-note">${note}</small></div>`;
}

function renderLabResultDocuments(documents) {
  const container = $('#labResultDocuments');
  state.labDocuments = normalizeLabDocuments(documents);
  container.innerHTML = labDocumentsMarkup(state.labDocuments);
  container.classList.toggle('hidden', !state.labDocuments.length);
}

function showLabConsultationOffer() {
  const optOut = $('#labConsultationOfferOptOut');
  const status = $('#labConsultationOfferPreferenceStatus');
  optOut.checked = false;
  optOut.disabled = false;
  status.textContent = '';
  status.classList.add('hidden');
  $('#labConsultationOffer').classList.remove('hidden');
  trackEvent('lab_consultation_offer_viewed', {source:'lab_results'});
}

async function updateLabConsultationOfferPreference(event) {
  const checkbox = event.currentTarget;
  const neverShow = checkbox.checked;
  const status = $('#labConsultationOfferPreferenceStatus');
  checkbox.disabled = true;
  status.textContent = 'Сохраняю настройку…';
  status.classList.remove('hidden');
  try {
    await api('/api/lab-results/consultation-offer', {
      method:'POST', body:JSON.stringify({never_show:neverShow}),
    });
    status.textContent = neverShow
      ? 'Сохранено: это предложение больше не будет показываться.'
      : 'Сохранено: предложение снова будет показываться с результатами.';
    if (neverShow) {
      trackEvent('lab_consultation_offer_opted_out', {source:'lab_results'});
    }
  } catch (error) {
    checkbox.checked = !neverShow;
    status.textContent = error.message === 'Failed to fetch'
      ? 'Не удалось сохранить настройку. Проверьте соединение.'
      : error.message;
  } finally {
    checkbox.disabled = false;
  }
}

async function openLabConsultationOffer() {
  $('#labConsultationOffer').classList.add('hidden');
  closeLabResults();
  state.consultationTopic = 'Хочу обсудить полученные результаты анализов и другие вопросы о здоровье.';
  trackEvent('lab_consultation_offer_clicked', {source:'lab_results'});
  await openHumanModal({source:'lab_results'});
}

function dismissLabConsultationOffer() {
  $('#labConsultationOffer').classList.add('hidden');
  trackEvent('lab_consultation_offer_dismissed', {source:'lab_results'});
}

function interpretationProfileComplete(profile = state.profile) {
  return Boolean(
    profile?.sex
    && profile?.age !== null && profile?.age !== undefined && profile?.age !== ''
    && profile?.height_cm !== null && profile?.height_cm !== undefined && profile?.height_cm !== ''
    && profile?.weight_kg !== null && profile?.weight_kg !== undefined && profile?.weight_kg !== ''
  );
}

function openInterpretationProfileModal(purpose = 'interpretation') {
  state.miniProfilePurpose = purpose;
  const profile = state.profile || {};
  $('#interpretationProfileSex').value = profile.sex || '';
  $('#interpretationProfileAge').value = profile.age ?? '';
  $('#interpretationProfileHeight').value = profile.height_cm ?? '';
  $('#interpretationProfileWeight').value = profile.weight_kg ?? '';
  $('#interpretationProfileError').classList.add('hidden');
  const consultation = purpose === 'consultation';
  const humanChat = purpose === 'human_chat';
  const specialist = purpose === 'specialist_analysis';
  $('#interpretationProfileKicker').textContent = consultation || humanChat || specialist ? 'Перед консультацией' : 'Перед расшифровкой';
  $('#interpretationProfileDescription').textContent = consultation || humanChat || specialist
    ? 'Медицинскому специалисту нужны пол, возраст, рост и вес. Это займёт меньше минуты.'
    : 'Для корректной расшифровки результатов и бесплатной консультации специалисту нужны четыре основных показателя. Это займёт меньше минуты.';
  $('#saveInterpretationProfileButton').textContent = consultation
    ? 'Сохранить и записаться на консультацию'
    : humanChat ? 'Сохранить и открыть обычный чат'
    : specialist ? 'Сохранить и передать специалисту'
    : 'Сохранить и перейти к анализам';
  $('#interpretationProfileModal').classList.remove('hidden');
  trackEvent(specialist ? 'lab_specialist_profile_requested' : consultation || humanChat ? 'human_consultation_profile_requested' : 'lab_interpretation_profile_requested', {
    source:consultation || humanChat ? 'human_handoff' : 'lab_results',
    stage:'mini_profile',
  });
  requestAnimationFrame(() => {
    const firstMissing = [
      '#interpretationProfileSex', '#interpretationProfileAge',
      '#interpretationProfileHeight', '#interpretationProfileWeight',
    ].map(selector => $(selector)).find(field => !field.value);
    firstMissing?.focus();
  });
}

function closeInterpretationProfileModal() {
  $('#interpretationProfileModal').classList.add('hidden');
}

async function saveInterpretationProfile() {
  const fields = [
    $('#interpretationProfileSex'), $('#interpretationProfileAge'),
    $('#interpretationProfileHeight'), $('#interpretationProfileWeight'),
  ];
  const error = $('#interpretationProfileError');
  if (fields.some(field => !field.value)) {
    error.textContent = 'Заполните пол, возраст, рост и вес';
    error.classList.remove('hidden');
    fields.find(field => !field.value)?.focus();
    return;
  }
  for (const field of fields.slice(1)) {
    if (!field.checkValidity()) {
      field.reportValidity();
      return;
    }
  }
  const button = $('#saveInterpretationProfileButton');
  const purpose = state.miniProfilePurpose;
  button.disabled = true;
  button.textContent = 'Сохраняю…';
  try {
    const payload = profilePayloadWithTube(state.profile?.tube_number || '');
    payload.sex = $('#interpretationProfileSex').value;
    payload.age = $('#interpretationProfileAge').value;
    payload.height_cm = $('#interpretationProfileHeight').value;
    payload.weight_kg = $('#interpretationProfileWeight').value;
    state.profile = await api('/api/profile', {
      method:'POST',
      body:JSON.stringify(payload),
    });
    renderProfileStatus();
    trackEvent(purpose === 'specialist_analysis' ? 'lab_specialist_profile_completed' : ['consultation','human_chat'].includes(purpose) ? 'human_consultation_profile_completed' : 'lab_interpretation_profile_completed', {
      source:['consultation','human_chat'].includes(purpose) ? 'human_handoff' : 'lab_results',
      stage:'mini_profile',
    });
    closeInterpretationProfileModal();
    $('#taskStatus').textContent = 'Мини-анкета сохранена';
    state.miniProfilePurpose = 'interpretation';
    if (purpose === 'consultation') await chooseHumanSpecialistChat();
    else if (purpose === 'human_chat') await chooseHumanSpecialistChat(false);
    else if (purpose === 'specialist_analysis') {
      await requestSpecialistAnalysis(state.pendingLabAction?.documentId || 'all');
    } else if (state.pendingLabAction?.type === 'ai') {
      await interpretLabResults(state.pendingLabAction.documentId || 'all');
    } else await openLabResults();
  } catch (saveError) {
    error.textContent = saveError.message;
    error.classList.remove('hidden');
  } finally {
    button.disabled = false;
    button.textContent = state.miniProfilePurpose === 'consultation'
      ? 'Сохранить и вызвать специалиста'
      : 'Сохранить и перейти к анализам';
  }
}

async function fetchLabResults() {
  if (!state.profile?.tube_number?.trim()) return;
  const button = $('#fetchLabResultsButton');
  button.disabled = true;
  beginUserProgress('Ищем результаты анализов…');
  button.textContent = 'Проверяю…';
  setLabResultNotificationAction(false);
  $('#labConsultationOffer').classList.add('hidden');
  renderLabResultDocuments([]);
  setLabResultsState('⌕', 'Ищу результаты', 'Проверяю номер пробирки в базе лаборатории.');
  try {
    const result = await api('/api/lab-results', { method:'POST' });
    if (result.status === 'found' && result.urls?.length) {
      setLabResultsState('✓', 'Результаты готовы', 'Откройте оригинал или выберите расшифровку с помощью ИИ либо бесплатный анализ специалистом.');
      renderLabResultDocuments(result.documents || result.urls);
      $('#taskStatus').textContent = 'Результаты анализов найдены';
      if (result.consultation_offer) showLabConsultationOffer();
    } else if (result.status === 'processing') {
      setLabResultsState('…', 'Результаты обрабатываются', 'Номер найден, но ссылка на документ пока не добавлена. Попробуйте позже.');
      setLabResultNotificationAction(true);
      $('#taskStatus').textContent = 'Результаты ещё обрабатываются';
    } else {
      setLabResultsState('!', 'Результаты пока не найдены', 'Проверьте номер пробирки или повторите поиск позже.');
      setLabResultNotificationAction(true);
      $('#taskStatus').textContent = 'Результаты не найдены';
    }
  } catch (error) {
    setLabResultsState('!', 'Не удалось выполнить поиск', error.message);
    $('#taskStatus').textContent = 'Ошибка получения результатов';
  } finally {
    endUserProgress();
    button.disabled = false;
    button.textContent = 'Проверить ещё раз';
  }
}

async function interpretLabResults(documentId, sourceButton) {
  if (state.processing) return;
  if (!state.profile) await loadProfile();
  if (!interpretationProfileComplete()) {
    state.pendingLabAction = {type:'ai', documentId};
    openInterpretationProfileModal('interpretation');
    return;
  }
  state.processing = true;
  beginUserProgress('ИИ расшифровывает результаты…');
  const buttons = document.querySelectorAll('[data-lab-interpret]');
  buttons.forEach(button => { button.disabled = true; });
  const originalText = sourceButton?.textContent;
  if (sourceButton) sourceButton.textContent = 'Расшифровываю…';
  $('#taskStatus').textContent = 'Ольга анализирует результаты и анкету';
  try {
    const result = await api('/api/lab-results/interpret', {
      method:'POST',
      body:JSON.stringify({
        conversation_id:state.conversationId,
        document_id:documentId,
      }),
    });
    state.conversationId = result.conversation_id;
    localStorage.setItem('consilium_conversation_id', state.conversationId);
    closeLabResults();
    addMessage(
      'user',
      result.user_message.content,
      state.active,
      false,
      result.user_message.created_at,
      { ...(result.user_message.metadata || {}), _message_id:result.user_message.id },
    );
    showHandoff(result.handoff_from, result.agent);
    setActiveAgent(result.agent);
    addMessage(
      'agent',
      result.assistant_message.content,
      result.agent,
      Boolean(result.emergency),
      result.assistant_message.created_at,
      { ...(result.assistant_message.metadata || {}), _message_id:result.assistant_message.id },
    );
    state.context = result.context;
    state.urgency = result.urgency || 'routine';
    renderInsights();
    if (result.action === 'lab_results_prompt') await openLabResults();
    $('#taskStatus').textContent = result.assistant_message.metadata?.interpretation_cached
      ? 'Показана сохранённая расшифровка'
      : 'Расшифровка готова';
    await loadConversationList();
    state.pendingLabAction = null;
  } catch (error) {
    addSystemError(error.message);
    $('#taskStatus').textContent = 'Не удалось расшифровать результаты';
  } finally {
    state.processing = false;
    endUserProgress();
    buttons.forEach(button => { button.disabled = false; });
    if (sourceButton && originalText) sourceButton.textContent = originalText;
    focusChatInput();
  }
}

async function requestSpecialistAnalysis(documentId = 'all', sourceButton = null, options = {}) {
  if (state.processing) return;
  if (!state.profile) await loadProfile();
  state.pendingLabAction = {type:'specialist', documentId};
  if (!interpretationProfileComplete()) {
    openInterpretationProfileModal('specialist_analysis');
    return;
  }
  if (!linkedMessengerProviders().size && !options.messengerOfferShown) {
    sessionStorage.setItem(SPECIALIST_ANALYSIS_PENDING_KEY, documentId);
    openMessengerLinkModal({source:'lab_specialist'});
    return;
  }
  state.processing = true;
  beginUserProgress('Передаём результаты врачу…');
  const buttons = document.querySelectorAll('[data-lab-interpret],[data-lab-specialist]');
  buttons.forEach(button => { button.disabled = true; });
  const originalText = sourceButton?.textContent;
  if (sourceButton) sourceButton.textContent = 'Передаю…';
  $('#taskStatus').textContent = 'Передаю результаты врачу-специалисту';
  try {
    const result = await api('/api/lab-results/specialist-analysis', {
      method:'POST',
      body:JSON.stringify({conversation_id:state.conversationId, document_id:documentId}),
    });
    state.conversationId = result.conversation_id;
    localStorage.setItem('consilium_conversation_id', state.conversationId);
    closeLabResults();
    addMessage('user', result.user_message.content, state.active, false,
      result.user_message.created_at,
      {...(result.user_message.metadata || {}), _message_id:result.user_message.id});
    setActiveAgent('manager');
    addMessage('agent', result.assistant_message.content, 'manager', false,
      result.assistant_message.created_at,
      {...(result.assistant_message.metadata || {}), _message_id:result.assistant_message.id});
    updateChatMode(false, result.human_status, result.ticket_id);
    $('#taskStatus').textContent = 'Результаты переданы врачу-специалисту';
    input.placeholder = 'Напишите врачу-специалисту...';
    sessionStorage.removeItem(SPECIALIST_ANALYSIS_PENDING_KEY);
    state.pendingLabAction = null;
    await markConversationRead(state.conversationId);
    await loadConversationList();
  } catch (error) {
    if (error.code === 'specialist_profile_required') {
      openInterpretationProfileModal('specialist_analysis');
      return;
    }
    addSystemError(error.message);
    $('#taskStatus').textContent = 'Не удалось передать результаты специалисту';
  } finally {
    state.processing = false;
    endUserProgress();
    buttons.forEach(button => { button.disabled = false; });
    if (sourceButton && originalText) sourceButton.textContent = originalText;
    focusChatInput();
  }
}

async function addMemory() {
  const content = $('#memoryText').value.trim();
  if (!content) return;
  try {
    await api('/api/memories', { method:'POST', body:JSON.stringify({ content, category:$('#memoryCategory').value }) });
    $('#memoryText').value = '';
    await loadMemories();
  } catch (error) { addSystemError(error.message); }
}

async function deleteMemory(id) {
  try { await api(`/api/memories/${id}`, { method:'DELETE' }); await loadMemories(); }
  catch (error) { addSystemError(error.message); }
}

const durationLabels = { minutes:'Несколько минут', hours:'Несколько часов', days:'Несколько дней', weeks:'Несколько недель', months:'Несколько месяцев' };
const patternLabels = { constant:'Постоянно', episodes:'Приступами', movement:'При движении', touch:'При прикосновении', unknown:'Не уверен(а)' };
const agentLabels = Object.fromEntries(Object.keys(AGENTS).map(id => [id, 'Ольга · Помощник']));

function renderActiveBodySymptoms() {
  const active = state.bodySymptoms.filter(item => item.status === 'active');
  $('#bodyMapActiveCount').textContent = active.length;
  $('#bodyMapActiveList').innerHTML = active.length
    ? active.map(item => `<article class="body-map-active-item">
        <div><strong>${escapeHtml(item.region)}</strong><span>${escapeHtml(item.symptom_type)} · интенсивность ${Number(item.intensity) || 0}/10</span><small>${healthEventDate(item.started_at || item.created_at)}</small></div>
        <button type="button" data-body-map-delete="${Number(item.id)}" aria-label="Удалить отметку: ${escapeAttr(item.region)}">Удалить</button>
      </article>`).join('')
    : '<div class="body-map-active-empty">Активных отметок пока нет.</div>';
}

async function loadBodySymptoms() {
  try { state.bodySymptoms = await api('/api/body-symptoms'); }
  catch { state.bodySymptoms = []; }
  const active = state.bodySymptoms.filter(item => item.status === 'active');
  $('#bodySymptomCount').textContent = active.length;
  $('#bodyMapStatus').textContent = active.length ? `Активных отметок: ${active.length}` : 'Отметить симптом';
  document.querySelectorAll('.body-zone').forEach(zone => {
    zone.classList.toggle('has-symptom', active.some(item => item.region === zone.dataset.region && item.view === zone.dataset.view));
  });
  renderActiveBodySymptoms();
}

function resetBodySymptomForm() {
  state.selectedBodyRegion = null;
  state.selectedSymptomType = null;
  document.querySelectorAll('.body-zone,.symptom-choice-grid button').forEach(item => item.classList.remove('selected'));
  $('#selectedBodyRegion').innerHTML = '<span>—</span><div><small>Выбранная область</small><strong>Нажмите на карту</strong></div>';
  $('#symptomTypeField').disabled = true;
  $('#customSymptomField').classList.add('hidden');
  $('#customSymptomText').value = '';
  $('#symptomIntensity').value = 5;
  $('#symptomIntensityValue').textContent = '5 из 10';
  $('#symptomStartedAt').value = '';
  $('#symptomDuration').value = '';
  $('#symptomPattern').value = 'constant';
  $('#symptomNotes').value = '';
  $('#saveBodySymptomButton').disabled = true;
  updateBodyMapProgress();
}

function setBodyView(view) {
  state.selectedBodyView = view;
  document.querySelectorAll('[data-body-view]').forEach(button => button.classList.toggle('selected', button.dataset.bodyView === view));
  $('#bodyFront').classList.toggle('hidden', view !== 'front');
  $('#bodyBack').classList.toggle('hidden', view !== 'back');
}

function selectBodyRegion(zone) {
  state.selectedBodyRegion = zone.dataset.region;
  state.selectedBodyView = zone.dataset.view;
  document.querySelectorAll('.body-zone').forEach(item => item.classList.toggle(
    'selected', item.dataset.region === state.selectedBodyRegion && item.dataset.view === state.selectedBodyView,
  ));
  $('#selectedBodyRegion').innerHTML = `<span>✓</span><div><small>Выбранная область</small><strong>${escapeHtml(state.selectedBodyRegion)}</strong></div>`;
  $('#symptomTypeField').disabled = false;
  updateBodySymptomSaveState();
}

function updateBodySymptomSaveState() {
  const customReady = state.selectedSymptomType !== 'Другое' || Boolean($('#customSymptomText').value.trim());
  $('#saveBodySymptomButton').disabled = !(state.selectedBodyRegion && state.selectedSymptomType && customReady);
  updateBodyMapProgress();
}

function updateBodyMapProgress() {
  const regionReady = Boolean(state.selectedBodyRegion);
  const customReady = state.selectedSymptomType !== 'Другое' || Boolean($('#customSymptomText').value.trim());
  const symptomReady = regionReady && Boolean(state.selectedSymptomType) && customReady;
  const setStep = (selector, {active = false, complete = false}) => {
    const step = $(selector);
    step.classList.toggle('active', active);
    step.classList.toggle('complete', complete);
  };
  setStep('#bodyRegionStep', {active:!regionReady, complete:regionReady});
  setStep('#bodySymptomStep', {active:regionReady && !symptomReady, complete:symptomReady});
  setStep('#bodyDetailsStep', {active:symptomReady});
  $('#symptomTypeField').disabled = !regionReady;
  const details = $('#bodyMapDetailsFields');
  details.classList.toggle('is-locked', !symptomReady);
  details.querySelectorAll('input,select,textarea').forEach(field => { field.disabled = !symptomReady; });
}

function selectSymptomType(button) {
  state.selectedSymptomType = button.dataset.symptomType;
  document.querySelectorAll('#symptomTypeChoices button').forEach(item => item.classList.toggle('selected', item === button));
  const isCustom = state.selectedSymptomType === 'Другое';
  $('#customSymptomField').classList.toggle('hidden', !isCustom);
  updateBodySymptomSaveState();
  if (isCustom) $('#customSymptomText').focus();
}

async function openBodyMap({returnScreen = ''} = {}) {
  closeFunctionMenu();
  state.bodyMapReturnScreen = returnScreen;
  await loadBodySymptoms();
  resetBodySymptomForm();
  setBodyView('front');
  $('#bodyMapModal').classList.remove('hidden');
  document.querySelector('#bodyMapModal .body-map-modal').scrollTop = 0;
}

function closeBodyMap(outcome = '') {
  if (typeof outcome !== 'string') outcome = '';
  $('#bodyMapModal').classList.add('hidden');
  const returnScreen = state.bodyMapReturnScreen;
  state.bodyMapReturnScreen = '';
  if (returnScreen !== 'question_notes') return;
  trackOnboardingAction(
    outcome === 'with_selection' ? 'return_with_selection' : 'return_without_selection',
    'question_body_map',
  );
  renderQuestion();
}

function openQuestionnaireBodyMap() {
  const input = $('#onboardingInput');
  if (input) state.onboardingAnswers.notes = input.value;
  trackOnboardingAction('open_body_map', 'question_notes');
  trackOnboardingScreen('question_body_map');
  openBodyMap({returnScreen:'question_notes'});
}

function questionnaireBodySymptomText() {
  const symptom = state.selectedSymptomType === 'Другое'
    ? $('#customSymptomText').value.trim()
    : state.selectedSymptomType;
  const details = [
    `${state.selectedBodyRegion}: ${symptom}`,
    `интенсивность ${$('#symptomIntensity').value} из 10`,
  ];
  const duration = durationLabels[$('#symptomDuration').value];
  if (duration) details.push(`длительность — ${duration.toLocaleLowerCase('ru')}`);
  const pattern = patternLabels[$('#symptomPattern').value];
  if (pattern && $('#symptomPattern').value !== 'unknown') {
    details.push(`проявляется ${pattern.toLocaleLowerCase('ru')}`);
  }
  const notes = $('#symptomNotes').value.trim();
  if (notes) details.push(notes);
  return `${details.join(', ')}.`;
}

async function saveBodySymptom() {
  if (!state.selectedBodyRegion || !state.selectedSymptomType) return;
  const button = $('#saveBodySymptomButton');
  button.disabled = true;
  const returnToQuestionnaire = state.bodyMapReturnScreen === 'question_notes';
  const questionnaireText = returnToQuestionnaire ? questionnaireBodySymptomText() : '';
  try {
    await api('/api/body-symptoms', {
      method:'POST',
      body:JSON.stringify({
        region:state.selectedBodyRegion, view:state.selectedBodyView,
        symptom_type:state.selectedSymptomType, intensity:Number($('#symptomIntensity').value),
        custom_symptom:$('#customSymptomText').value.trim(),
        started_at:$('#symptomStartedAt').value, duration:$('#symptomDuration').value,
        pattern:$('#symptomPattern').value, notes:$('#symptomNotes').value.trim(),
      }),
    });
    await loadBodySymptoms();
    resetBodySymptomForm();
    $('#taskStatus').textContent = 'Симптом добавлен в историю · специалисты учтут его';
    if (returnToQuestionnaire) {
      const currentNotes = String(state.onboardingAnswers.notes || '').trim();
      state.onboardingAnswers.notes = [currentNotes, questionnaireText]
        .filter(Boolean).join('\n').slice(0, 1000);
      closeBodyMap('with_selection');
    } else {
      closeBodyMap();
      await openHealthHistory('symptom');
    }
  } catch (error) {
    button.disabled = false;
    addSystemError(error.message);
  }
}

function healthEventDate(value) {
  if (!value) return 'Дата не указана';
  return new Intl.DateTimeFormat('ru', { day:'2-digit', month:'long', year:'numeric', hour:'2-digit', minute:'2-digit' }).format(new Date(value));
}

function healthEventMarkup(item) {
  const icons = { symptom:'●', consultation:'✚', document:'▱', council:'◎', profile:'♙', tests:'◫' };
  const details = item.details || {};
  let summary = item.summary || '';
  let meta = '';
  let actions = '';
  if (item.type === 'symptom') {
    summary = `${details.region} · ${details.symptom_type}`;
    meta = `<span>Интенсивность: ${details.intensity}/10</span><span>${patternLabels[details.pattern] || details.pattern}</span>${details.duration ? `<span>${durationLabels[details.duration] || details.duration}</span>` : ''}${details.notes ? `<span>${escapeHtml(details.notes)}</span>` : ''}`;
    actions = `<button data-symptom-status="${details.id}" data-next-status="${details.status === 'active' ? 'resolved' : 'active'}">${details.status === 'active' ? 'Отметить улучшение' : 'Вернуть в активные'}</button><button class="danger" data-symptom-delete="${details.id}">Удалить</button>`;
  } else if (item.type === 'consultation') {
    summary = agentLabels[details.agent_id] || 'Ольга · Помощник';
    actions = `<button data-history-conversation="${escapeHtml(details.conversation_id)}">Открыть диалог</button>`;
  } else if (item.type === 'document') {
    summary = item.summary || 'Добавлен медицинский документ';
    if (details.conversation_id) actions = `<button data-history-conversation="${escapeHtml(details.conversation_id)}">Открыть диалог</button>`;
  } else if (item.type === 'council') {
    meta = '<span>Ольга · Помощник</span>';
    if (details.conversation_id) actions = `<button data-history-conversation="${escapeHtml(details.conversation_id)}">Открыть заключение</button>`;
  }
  return `<article class="health-event" data-type="${item.type}">
    <div class="health-event-icon">${icons[item.type] || '•'}</div>
    <div class="health-event-card"><div class="health-event-top"><div><strong>${escapeHtml(item.title)}</strong><small>${escapeHtml(summary)}</small></div><span class="health-event-date">${healthEventDate(item.occurred_at)}</span></div>
    ${meta ? `<div class="health-event-meta">${meta}</div>` : ''}${actions ? `<div class="health-event-actions">${actions}</div>` : ''}</div>
  </article>`;
}

function renderHealthHistory() {
  const items = state.healthHistoryFilter === 'all'
    ? state.healthHistory
    : state.healthHistory.filter(item => item.type === state.healthHistoryFilter);
  const symptoms = state.healthHistory.filter(item => item.type === 'symptom');
  const active = symptoms.filter(item => item.status === 'active');
  const documents = state.healthHistory.filter(item => item.type === 'document');
  $('#healthHistorySummary').innerHTML = `<div class="history-stat"><strong>${active.length}</strong><span>активных симптомов</span></div><div class="history-stat"><strong>${documents.length}</strong><span>документов</span></div><div class="history-stat"><strong>${state.healthHistory.length}</strong><span>событий всего</span></div>`;
  $('#healthHistoryList').innerHTML = items.length ? items.map(healthEventMarkup).join('') : '<div class="history-empty">В этой категории пока нет событий.</div>';
  $('#healthHistoryCount').textContent = state.healthHistory.length;
}

async function loadHealthHistory() {
  try { state.healthHistory = await api('/api/health-history'); }
  catch { state.healthHistory = []; }
  renderHealthHistory();
}

async function openHealthHistory(filter = 'all') {
  closeFunctionMenu();
  state.healthHistoryFilter = filter;
  document.querySelectorAll('[data-history-filter]').forEach(button => button.classList.toggle('selected', button.dataset.historyFilter === filter));
  await loadHealthHistory();
  $('#healthHistoryModal').classList.remove('hidden');
  document.querySelector('#healthHistoryModal .health-history-modal').scrollTop = 0;
}

function closeHealthHistory() { $('#healthHistoryModal').classList.add('hidden'); }

async function changeBodySymptomStatus(id, status) {
  try {
    await api('/api/body-symptoms/status', { method:'POST', body:JSON.stringify({ id, status }) });
    await Promise.all([loadBodySymptoms(), loadHealthHistory()]);
  } catch (error) { addSystemError(error.message); }
}

async function deleteBodySymptom(id, sourceButton = null) {
  const originalText = sourceButton?.textContent || '';
  if (sourceButton) {
    sourceButton.disabled = true;
    sourceButton.textContent = 'Удаляем…';
  }
  try {
    await api(`/api/body-symptoms/${id}`, { method:'DELETE' });
    await Promise.all([loadBodySymptoms(), loadHealthHistory()]);
  } catch (error) {
    addSystemError(error.message);
    if (sourceButton) {
      sourceButton.disabled = false;
      sourceButton.textContent = originalText;
    }
  }
}

const ATTACHMENT_MAX_BYTES = 4 * 1024 * 1024;
const PHOTO_SOURCE_MAX_BYTES = 30 * 1024 * 1024;

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Не удалось прочитать файл'));
    reader.readAsDataURL(file);
  });
}

function canvasBlob(canvas, quality) {
  return new Promise(resolve => canvas.toBlob(resolve, 'image/webp', quality));
}

async function compressPhotoForUpload(file) {
  if (file.size > PHOTO_SOURCE_MAX_BYTES) {
    throw new Error('фотография больше 30 МБ');
  }
  if (file.type === 'image/gif') {
    throw new Error('GIF больше 4 МБ нельзя уменьшить без потери анимации');
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const image = new Image();
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error('не удалось прочитать фотографию'));
      image.src = objectUrl;
    });
    const attempts = [
      {side:1920, quality:.82}, {side:1600, quality:.74},
      {side:1280, quality:.68}, {side:1080, quality:.62},
    ];
    let blob = null;
    for (const attempt of attempts) {
      const scale = Math.min(1, attempt.side / Math.max(image.naturalWidth || 1, image.naturalHeight || 1));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      blob = await canvasBlob(canvas, attempt.quality);
      if (blob && blob.size <= 3.5 * 1024 * 1024) break;
    }
    if (!blob || blob.size > ATTACHMENT_MAX_BYTES) {
      throw new Error('не удалось уменьшить фотографию до 4 МБ');
    }
    return {
      name: `${String(file.name || 'photo').replace(/\.[^.]+$/, '')}.webp`,
      type: 'image/webp',
      data_url: await readFileAsDataUrl(blob),
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function addAttachments(files) {
  for (const file of [...files].slice(0, 3 - state.attachments.length)) {
    try {
      const isPhoto = file.type.startsWith('image/');
      if (file.size > ATTACHMENT_MAX_BYTES && !isPhoto) {
        throw new Error('файл больше 4 МБ');
      }
      const prepared = file.size > ATTACHMENT_MAX_BYTES
        ? await compressPhotoForUpload(file)
        : {
            name:file.name,
            type:file.type || 'text/plain',
            data_url:await readFileAsDataUrl(file),
          };
      const text = file.type.startsWith('text/') ? await file.text() : '';
      state.attachments.push({...prepared, text:text.slice(0,12000)});
    } catch (error) {
      addSystemError(`${file.name}: ${error.message}`);
    }
  }
  renderAttachments();
}

function renderAttachments() {
  $('#attachmentList').classList.toggle('hidden', !state.attachments.length);
  $('#attachmentList').innerHTML = state.attachments.map((item,index) => `<div class="attachment-chip"><span>▱ ${escapeHtml(item.name)}</span><button type="button" data-attachment-remove="${index}">×</button></div>`).join('');
}
function clearAttachments() { state.attachments = []; renderAttachments(); }
function escapeHtml(value) { const d = document.createElement('div'); d.textContent = value ?? ''; return d.innerHTML; }
function formatAssistantText(value) {
  return window.ConsiliumRichText.render(value);
}
function scrollChatToBottom() {
  requestAnimationFrame(() => {
    messages.scrollTop = messages.scrollHeight;
    requestAnimationFrame(() => { messages.scrollTop = messages.scrollHeight; });
  });
}
function focusChatInput() {
  input.focus({ preventScroll: true });
  if (window.matchMedia('(min-width: 721px)').matches) window.scrollTo(0, 0);
}
function syncVisualViewport() {
  if (viewportSyncFrame) cancelAnimationFrame(viewportSyncFrame);
  viewportSyncFrame = requestAnimationFrame(() => {
    const viewport = window.visualViewport;
    const height = Math.max(1, viewport?.height || window.innerHeight);
    const top = Math.max(0, viewport?.offsetTop || 0);
    const editableFocused = Boolean(document.activeElement?.matches(
      'input:not([type="button"]):not([type="checkbox"]):not([type="radio"]), textarea, [contenteditable="true"]',
    ));
    document.documentElement.style.setProperty('--app-height', `${Math.round(height)}px`);
    document.documentElement.style.setProperty('--app-top', `${Math.round(top)}px`);
    document.body.classList.toggle(
      'keyboard-open',
      editableFocused && window.matchMedia('(max-width: 720px)').matches,
    );
    viewportSyncFrame = null;
  });
}
function formatRelative(value) { return new Intl.DateTimeFormat('ru', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(value)); }

$('#chatForm').addEventListener('submit', event => {
  event.preventDefault();
  const text = input.value.trim();
  if ((!text && !state.attachments.length) || state.processing) return;
  input.value = '';
  input.style.height = 'auto';
  processMessage(text);
});
input.addEventListener('input', () => { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 140)}px`; });
input.addEventListener('focus', () => {
  syncVisualViewport();
  setTimeout(scrollChatToBottom, 120);
  setTimeout(scrollChatToBottom, 320);
});
document.addEventListener('focusin', syncVisualViewport);
document.addEventListener('focusout', () => setTimeout(syncVisualViewport, 30));
syncVisualViewport();
window.addEventListener('resize', syncVisualViewport, { passive: true });
window.addEventListener('orientationchange', syncVisualViewport, { passive: true });
const handleVisualViewportChange = () => {
  syncVisualViewport();
  if (document.activeElement === input) scrollChatToBottom();
};
window.visualViewport?.addEventListener('resize', handleVisualViewportChange, { passive: true });
window.visualViewport?.addEventListener('scroll', handleVisualViewportChange, { passive: true });

function openMobileSidebar() {
  closeFunctionMenu();
  document.body.classList.add('show-team');
  requestAnimationFrame(() => $('#conversationList').querySelector('.active')?.scrollIntoView({ block:'nearest' }));
}

function closeProfileModal() { $('#profileModal').classList.add('hidden'); }

function feedPreviewMode() {
  return new URLSearchParams(location.search).get('preview_feed') === '1';
}

function feedDate(value) {
  const date = new Date(value || '');
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('ru', {
    day:'numeric', month:'long', hour:'2-digit', minute:'2-digit',
  }).format(date);
}

function feedPostMarkup(post) {
  const text = String(post.text || '').trim();
  const lines = text.split(/\n+/).map(line => line.trim()).filter(Boolean);
  const title = lines.length > 1 && lines[0].length <= 140 ? lines.shift() : '';
  const copy = lines.length ? lines.join('\n\n') : (title ? '' : text);
  const media = Array.isArray(post.media) ? post.media : [];
  const mediaMarkup = media.map(item => {
    const url = escapeAttr(item.url || '');
    if (item.kind === 'photo') {
      return `<figure class="feed-media feed-photo"><img src="${url}" loading="lazy" alt="Изображение из публикации"></figure>`;
    }
    if (item.kind === 'video' || item.kind === 'animation') {
      return `<div class="feed-media feed-video"><video controls playsinline preload="metadata"><source src="${url}"${item.mime_type ? ` type="${escapeAttr(item.mime_type)}"` : ''}></video></div>`;
    }
    return `<a class="feed-media feed-document" href="${url}" download="${escapeAttr(item.file_name || 'file')}"><strong>Скачать документ</strong><span>${escapeHtml(item.file_name || 'Файл')}</span></a>`;
  }).join('');
  const safePostUrl = /^https:\/\/t\.me\//i.test(String(post.post_url || '')) ? post.post_url : '';
  return `<article class="feed-post" data-feed-post="${Number(post.id) || 0}">
    <header class="feed-post-author"><span>К</span><div><strong>${escapeHtml(post.channel_title || 'Консилиум')}</strong><small>${escapeHtml(feedDate(post.published_at))}</small></div><i aria-label="Публичный канал">✓</i></header>
    ${mediaMarkup}
    ${text ? `<div class="feed-post-copy">${title ? `<h3>${escapeHtml(title)}</h3>` : ''}<p>${escapeHtml(copy || text).replace(/\n/g, '<br>')}</p></div>` : ''}
    <footer class="feed-post-footer">${safePostUrl ? `<a href="${escapeAttr(safePostUrl)}" target="_blank" rel="noopener noreferrer" data-feed-source>Открыть в Telegram <span>↗</span></a>` : '<span></span>'}<span>${media.some(item => ['video','animation'].includes(item.kind)) ? 'Видео' : 'Публикация'}</span></footer>
  </article>`;
}

async function loadFeed() {
  if (feedPreviewMode()) return;
  const list = $('#feedList');
  stopFeedVideos({release:true});
  $('#feedPreviewNote').classList.add('hidden');
  list.innerHTML = '<p class="feed-loading">Загружаем публикации…</p>';
  try {
    const payload = await api('/api/feed?limit=20');
    if (!payload.enabled) {
      list.innerHTML = '<p class="feed-empty">Лента скоро появится. Канал пока не подключён.</p>';
      return;
    }
    list.innerHTML = payload.posts?.length
      ? payload.posts.map(feedPostMarkup).join('')
      : '<p class="feed-empty">В ленте пока нет публикаций.</p>';
  } catch (error) {
    list.innerHTML = `<p class="feed-empty">${escapeHtml(error.message || 'Не удалось загрузить ленту')}</p>`;
  }
}

function openFeed() {
  closeFunctionMenu();
  $('#feedDemoStatus').classList.add('hidden');
  $('#feedModal').classList.remove('hidden');
  $('#feedModal').scrollTop = 0;
  trackEvent('feed_opened', { source:'menu', mode:feedPreviewMode() ? 'preview' : 'live' });
  void loadFeed();
}

function stopFeedVideos({except = null, release = false} = {}) {
  $('#feedModal').querySelectorAll('video').forEach(video => {
    if (video === except) return;
    video.pause();
    if (!release) return;
    video.removeAttribute('src');
    video.querySelectorAll('source').forEach(source => source.removeAttribute('src'));
    video.load();
  });
}

function closeFeed() {
  stopFeedVideos({release:true});
  $('#feedModal').classList.add('hidden');
}

function showFeedDemoStatus(message) {
  const status = $('#feedDemoStatus');
  status.textContent = message;
  status.classList.remove('hidden');
  status.scrollIntoView({ behavior:'smooth', block:'nearest' });
}

function closeVisibleModal() {
  const layers = [...document.querySelectorAll(
    '.auth-warning-backdrop:not(.hidden), .modal-backdrop:not(.hidden)',
  )];
  const layer = layers[layers.length - 1];
  if (!layer) return false;
  switch (layer.id) {
    case 'anonymousWarning': returnFromAnonymousWarning('anonymous_close'); break;
    case 'fontSizeModal': closeFontSizeModal(); break;
    case 'humanModal': declineHumanSpecialist(); break;
    case 'contextModal': closeContextEditor(); break;
    case 'capabilitiesModal': void closeCapabilities(); break;
    case 'deleteMyDataModal': closeDeleteMyDataConfirmation(); break;
    case 'installAppModal': closeInstallApp(); break;
    case 'messengerLinkModal': closeMessengerLinkModal(); break;
    case 'purchasesModal': closePurchases(); break;
    case 'feedModal': closeFeed(); break;
    case 'consultationsModal': closeConsultations(); break;
    case 'psychologySessionsModal': closePsychologySessions(); break;
    case 'psychologySessionRequestModal': closePsychologySessionRequest(); break;
    case 'psychologyResetModal': closePsychologyResetConfirmation(); break;
    case 'bodyMapModal': closeBodyMap(); break;
    case 'healthHistoryModal': closeHealthHistory(); break;
    case 'healthPassportModal': closeHealthPassportModal(); break;
    case 'profileModal': closeProfileModal(); break;
    case 'labResultsModal': closeLabResults(); break;
    case 'interpretationProfileModal': closeInterpretationProfileModal(); break;
    case 'weightPersonalityModal': closeWeightPersonality(); break;
    default: layer.classList.add('hidden');
  }
  return true;
}

function closeTopUiLayer() {
  const paymentUnavailable = document.querySelector('.payment-unavailable-backdrop');
  if (paymentUnavailable) {
    trackOnboardingAction('close', 'payment_unavailable');
    paymentUnavailable.remove();
    trackOnboardingScreen('payment');
    return true;
  }
  const editable = document.activeElement?.matches(
    'input:not([type="button"]):not([type="checkbox"]):not([type="radio"]), textarea, [contenteditable="true"]',
  );
  if (document.body.classList.contains('keyboard-open') && editable) {
    document.activeElement.blur();
    syncVisualViewport();
    return true;
  }

  if (closeVisibleModal()) return true;
  if (!$('#functionMenu').classList.contains('hidden')) {
    closeFunctionMenu();
    return true;
  }
  if (!$('#weightToolsMenu').classList.contains('hidden')) {
    closeWeightToolsMenu();
    return true;
  }
  if (document.body.classList.contains('show-team')) {
    closeMobileTeam();
    return true;
  }
  return false;
}

function armBackNavigationGuard() {
  if (history.state?.consiliumBackGuard) {
    backNavigationArmed = true;
    return;
  }
  history.pushState({ ...(history.state || {}), consiliumBackGuard:true }, '', window.location.href);
  backNavigationArmed = true;
}

window.addEventListener('popstate', () => {
  if (!backNavigationArmed || allowBackNavigation) return;
  if (closeTopUiLayer()) {
    history.pushState({ consiliumBackGuard:true }, '', window.location.href);
    return;
  }
  const shouldExit = window.confirm('Закрыть Консилиум? Несохранённый текст сообщения будет потерян.');
  if (!shouldExit) {
    history.pushState({ consiliumBackGuard:true }, '', window.location.href);
    return;
  }
  allowBackNavigation = true;
  if (isInstalledApp()) window.close();
  setTimeout(() => history.back(), 0);
});

$('#suggestions').addEventListener('click', event => { const button = event.target.closest('[data-prompt]'); if (button) processMessage(button.dataset.prompt); });
$('#humanButton').addEventListener('click', () => processMessage('Я хочу поговорить с человеком'));
$('#contextClose').addEventListener('click', closeContextEditor);
$('#contextModal').addEventListener('click', event => { if (event.target.id === 'contextModal') closeContextEditor(); });
$('#saveContextButton').addEventListener('click', saveContext);
$('#addMemoryButton').addEventListener('click', addMemory);
$('#capabilitiesButton').addEventListener('click', openCapabilities);
$('#capabilitiesClose').addEventListener('click', closeCapabilities);
$('#capabilitiesModal').addEventListener('click', event => { if (event.target.id === 'capabilitiesModal') closeCapabilities(); });
$('#capabilityProfile').addEventListener('click', () => { closeCapabilities(); openProfile(); });
$('#capabilityLabResults').addEventListener('click', () => { closeCapabilities(); openLabResults(); });
$('#capabilityBodyMap').addEventListener('click', () => { closeCapabilities(); openBodyMap(); });
$('#capabilityHealthHistory').addEventListener('click', () => { closeCapabilities(); openHealthHistory(); });
$('#capabilityExaminations').addEventListener('click', openExaminationsFromCapabilities);
$('#capabilityLogout').addEventListener('click', openLogoutConfirmation);
$('#logoutClose').addEventListener('click', closeLogoutConfirmation);
$('#logoutCancel').addEventListener('click', closeLogoutConfirmation);
$('#logoutConfirm').addEventListener('click', logoutCurrentDevice);
$('#logoutModal').addEventListener('click', event => {
  if (event.target.id === 'logoutModal') closeLogoutConfirmation();
});
$('#capabilityDeleteData').addEventListener('click', openDeleteMyDataConfirmation);
$('#deleteMyDataClose').addEventListener('click', closeDeleteMyDataConfirmation);
$('#deleteMyDataCancel').addEventListener('click', closeDeleteMyDataConfirmation);
$('#deleteMyDataConfirm').addEventListener('click', deleteMyData);
$('#deleteMyDataModal').addEventListener('click', event => {
  if (event.target.id === 'deleteMyDataModal') closeDeleteMyDataConfirmation();
});
$('#functionMenuButton').addEventListener('click', toggleFunctionMenu);
$('#functionMenu').addEventListener('click', event => { if (event.target.closest('button')) closeFunctionMenu(); });
$('#weightToolsButton').addEventListener('click', toggleWeightToolsMenu);
$('#weightToolsMenu').addEventListener('click', event => { if (event.target.closest('button')) closeWeightToolsMenu(); });
$('#menuFontSizeButton').addEventListener('click', openFontSizeModal);
$('#fontSizeClose').addEventListener('click', closeFontSizeModal);
$('#fontSizeModal').addEventListener('click', event => { if (event.target.id === 'fontSizeModal') closeFontSizeModal(); });
$('#fontSizeOptions').addEventListener('click', event => { const option=event.target.closest('.font-size-choice[data-size]'); if (option) updateFontSize(option.dataset.size); });
$('#menuProfileButton').addEventListener('click', openProfile);
$('#menuFeedButton').addEventListener('click', openFeed);
$('#feedClose').addEventListener('click', closeFeed);
$('#feedModal').addEventListener('play', event => {
  const video = event.target.closest('video');
  if (!video) return;
  stopFeedVideos({except:video});
  trackEvent('feed_video_started', {
    post_id:video.closest('.feed-post')?.dataset.feedPost || '', mode:'live',
  });
}, true);
$('#feedModal').addEventListener('click', event => {
  if (event.target.id === 'feedModal') closeFeed();
  if (event.target.closest('[data-feed-demo-video]')) {
    trackEvent('feed_video_started', { post_id:'demo-video', mode:'preview' });
    showFeedDemoStatus('В рабочей ленте здесь запустится видео непосредственно из Telegram.');
  }
  if (event.target.closest('[data-feed-demo-link]')) {
    trackEvent('feed_telegram_opened', { post_id:event.target.closest('.feed-post')?.dataset.demoPost || 'demo', mode:'preview' });
    showFeedDemoStatus('После подключения канала эта кнопка откроет исходную публикацию в Telegram.');
  }
  const source = event.target.closest('[data-feed-source]');
  if (source) trackEvent('feed_telegram_opened', { post_id:source.closest('.feed-post')?.dataset.feedPost || '', mode:'live' });
});
$('#menuMessengerLinkButton').addEventListener('click', () => openMessengerLinkModal({source:'menu'}));
$('#menuLabResultsButton').addEventListener('click', openLabResults);
$('#menuPurchasesButton').addEventListener('click', () => openPurchases());
$('#menuConsultationsButton').addEventListener('click', openConsultations);
$('#menuBodyMapButton').addEventListener('click', openBodyMap);
$('#menuHealthHistoryButton').addEventListener('click', () => openHealthHistory());
$('#menuWeightRemindersButton').addEventListener('click', openWeightReminders);
$('#menuWeightDiaryButton').addEventListener('click', openWeightDiary);
$('#menuWeightBodyButton').addEventListener('click', openWeightBody);
$('#menuWeightPersonalityButton').addEventListener('click', openWeightPersonality);
$('#menuInstallAppButton').addEventListener('click', openInstallApp);
$('#installAppClose').addEventListener('click', () => closeInstallApp({ dismissed:true }));
$('#installAppLaterButton').addEventListener('click', () => closeInstallApp({ dismissed:true }));
$('#installAppConfirmButton').addEventListener('click', confirmInstallApp);
$('#installAppModal').addEventListener('click', event => {
  if (event.target.id === 'installAppModal') closeInstallApp({ dismissed:true });
});
$('#messengerLinkClose').addEventListener('click', closeMessengerLinkModal);
$('#messengerLinkLater').addEventListener('click', continueFromMessengerLinkModal);
$('#messengerLinkModal').addEventListener('click', event => {
  if (event.target.id === 'messengerLinkModal') closeMessengerLinkModal();
  const button = event.target.closest('[data-link-provider]');
  if (button) startMessengerLink(button.dataset.linkProvider, button);
});
$('#purchasesClose').addEventListener('click', closePurchases);
$('#purchasesModal').addEventListener('click', event => { if (event.target.id === 'purchasesModal') closePurchases(); });
$('#purchasesList').addEventListener('click', handlePurchaseAction);
$('#consultationsClose').addEventListener('click', closeConsultations);
$('#consultationsModal').addEventListener('click', event => { if (event.target.id === 'consultationsModal') closeConsultations(); });
$('#consultationRequestButton').addEventListener('click', requestConsultationFromMenu);
$('#chatGuide').addEventListener('click', event => {
  if (event.target.closest('#chatGuideFinish')) return;
  if (event.target.closest('#chatGuideNext')) return;
  nextChatGuideSlide();
});
$('#chatGuideNext').addEventListener('click', event => {
  event.stopPropagation();
  nextChatGuideSlide();
});
$('#chatGuideRepeat').addEventListener('click', event => {
  event.stopPropagation();
  state.chatGuideStep = 0;
  renderChatGuide();
  if (state.chatGuideType === 'masterclass_psychology') {
    trackMasterclassAction('repeat', 'psychology_chat_guide');
  }
  trackEvent('chat_guide_repeated', {screen:'chat',guide_type:state.chatGuideType});
});
$('#chatGuideClose').addEventListener('click', event => {
  event.stopPropagation();
  closeChatGuide();
});
window.addEventListener('resize', () => {
  if (!$('#chatGuide').classList.contains('hidden')) renderChatGuide();
}, {passive:true});
$('#psychologySessionsButton').addEventListener('click', openPsychologySessions);
$('#psychologyResetButton').addEventListener('click', openPsychologyResetConfirmation);
$('#psychologyResetClose').addEventListener('click', closePsychologyResetConfirmation);
$('#psychologyResetCancel').addEventListener('click', closePsychologyResetConfirmation);
$('#psychologyResetConfirm').addEventListener('click', confirmPsychologyConversationReset);
$('#psychologyResetModal').addEventListener('click', event => {
  if (event.target.id === 'psychologyResetModal') closePsychologyResetConfirmation();
});
function closePsychologySessionsToChat() {
  closePsychologySessions();
  trackMasterclassAction('close', 'psychology_sessions');
  trackMasterclassScreen('psychology_chat');
}
$('#psychologySessionsClose').addEventListener('click', closePsychologySessionsToChat);
$('#psychologySessionsBottomClose').addEventListener('click', closePsychologySessionsToChat);
$('#psychologySessionsModal').addEventListener('click', event => {
  if (event.target.id === 'psychologySessionsModal') closePsychologySessionsToChat();
});
$('#psychologySessionsList').addEventListener('click', event => {
  if (event.target.closest('[data-psychology-session-request]')) openPsychologySessionRequest();
});
$('#psychologySessionBuyButton').addEventListener('click', beginPsychologySessionPurchase);
function closePsychologyPackagesToSessions() {
  closePsychologyPackages();
  trackMasterclassAction('close', 'psychology_session_packages');
  trackMasterclassScreen('psychology_chat');
}
$('#psychologyPackagesClose').addEventListener('click', closePsychologyPackagesToSessions);
$('#psychologyPackagesCancel').addEventListener('click', closePsychologyPackagesToSessions);
$('#psychologyPackagesContinue').addEventListener('click', continuePsychologySessionPackagePurchase);
$('#psychologyPackagesModal').addEventListener('click', event => {
  if (event.target.id === 'psychologyPackagesModal') closePsychologyPackagesToSessions();
  const option = event.target.closest('[data-psychology-package]');
  if (option) {
    state.psychologySessionPackageSize = Number(option.dataset.psychologyPackage || 1);
    trackMasterclassAction('select', 'psychology_session_packages');
    renderPsychologyPackages();
  }
});
function closePsychologySessionRequestToSessions() {
  closePsychologySessionRequest();
  trackMasterclassAction('close', 'psychology_session_request');
  trackMasterclassScreen('psychology_sessions');
}
$('#psychologySessionRequestClose').addEventListener('click', closePsychologySessionRequestToSessions);
$('#psychologySessionRequestCancel').addEventListener('click', closePsychologySessionRequestToSessions);
$('#psychologySessionRequestConfirm').addEventListener('click', confirmPsychologySessionRequest);
$('#psychologySessionRequestManager').addEventListener('click', requestPsychologySessionManagerHelp);
$('#psychologySessionRequestModal').addEventListener('click', event => {
  if (event.target.id === 'psychologySessionRequestModal') closePsychologySessionRequestToSessions();
});
$('#profileButton').addEventListener('click', openProfile);
$('#bodyMapButton').addEventListener('click', openBodyMap);
$('#healthHistoryButton').addEventListener('click', () => openHealthHistory());
$('#profileClose').addEventListener('click', closeProfileModal);
$('#profileModal').addEventListener('click', event => { if (event.target.id === 'profileModal') closeProfileModal(); });
$('#saveProfileButton').addEventListener('click', saveProfile);
$('#profileHealthPassportOpen').addEventListener('click', openHealthPassport);
$('#profileHealthPassportDownload').addEventListener('click', () => openHealthPassportPdf('download'));
$('#healthPassportClose').addEventListener('click', closeHealthPassportFromUser);
$('#healthPassportContent').addEventListener('click', event => {
  if (event.target.closest('[data-health-passport-generate]')) generateHealthPassport();
  else if (event.target.closest('[data-health-passport-decline]')) declineHealthPassport();
  else if (event.target.closest('[data-health-passport-close]')) closeHealthPassportFromUser();
  else if (event.target.closest('[data-health-passport-view]')) openHealthPassportPdf('view');
  else if (event.target.closest('[data-health-passport-download]')) openHealthPassportPdf('download');
  else if (event.target.closest('[data-health-passport-checkups]')) openHealthPassportCheckups();
  else {
    const question = event.target.closest('[data-health-passport-question]');
    if (question) askHealthPassportQuestion(question.dataset.healthPassportQuestion);
  }
});
$('#labResultsClose').addEventListener('click', closeLabResults);
$('#labConsultationOfferButton').addEventListener('click', openLabConsultationOffer);
$('#labConsultationOfferDismiss').addEventListener('click', dismissLabConsultationOffer);
$('#labConsultationOfferOptOut').addEventListener('change', updateLabConsultationOfferPreference);
$('#labResultsModal').addEventListener('click', event => { if (event.target.id === 'labResultsModal') closeLabResults(); });
$('#interpretationProfileClose').addEventListener('click', closeInterpretationProfileModal);
$('#interpretationProfileModal').addEventListener('click', event => {
  if (event.target.id === 'interpretationProfileModal') closeInterpretationProfileModal();
});
$('#saveInterpretationProfileButton').addEventListener('click', saveInterpretationProfile);
['#interpretationProfileSex', '#interpretationProfileAge', '#interpretationProfileHeight', '#interpretationProfileWeight'].forEach(selector => {
  $(selector).addEventListener('input', () => $('#interpretationProfileError').classList.add('hidden'));
});
$('#saveLabTubeButton').addEventListener('click', saveLabTube);
$('#changeLabTubeButton').addEventListener('click', changeLabTube);
$('#fetchLabResultsButton').addEventListener('click', fetchLabResults);
$('#requestLabResultNotificationButton').addEventListener('click', requestLabResultNotification);
async function dismissWeightMessengerPrompt(button) {
  const actions = button.closest('.message-messenger-actions');
  actions?.querySelectorAll('button').forEach(item => { item.disabled = true; });
  try {
    await api('/api/weight-control/messenger-prompt/dismiss', {
      method:'POST',
      body:JSON.stringify({conversation_id:state.conversationId}),
    });
    if (actions) actions.innerHTML = '<small>Больше не будем предлагать привязку мессенджера.</small>';
  } catch (error) {
    actions?.querySelectorAll('button').forEach(item => { item.disabled = false; });
    addSystemError(error.message);
  }
}
async function snoozeWeightBodyPrompt(button) {
  const actions = button.closest('.message-body-actions');
  actions?.querySelectorAll('button').forEach(item => { item.disabled = true; });
  try {
    const result = await api('/api/weight-control/body-prompt/remind-later', {
      method:'POST', body:JSON.stringify({conversation_id:state.conversationId}),
    });
    if (actions) actions.innerHTML = result.status === 'already_completed'
      ? '<small>Параметры уже сохранены.</small>'
      : '<small>Хорошо, напомню завтра.</small>';
    await loadWeightReminders();
  } catch (error) {
    actions?.querySelectorAll('button').forEach(item => { item.disabled = false; });
    addSystemError(error.message);
  }
}
async function cancelCheckupPurchaseRequest(button) {
  const actions = button.closest('.message-checkup-purchase-actions');
  button.disabled = true;
  button.textContent = 'Отменяем…';
  try {
    const result = await api('/api/checkup-purchase/cancel', {
      method:'POST', body:JSON.stringify({conversation_id:state.conversationId}),
    });
    if (actions) actions.innerHTML = '<small>Заявка менеджеру отменена</small>';
    updateChatMode(true, 'closed', result.human_ticket_id);
    if (result.assistant_message) {
      addMessage(
        'agent', result.assistant_message.content, 'manager', false,
        result.assistant_message.created_at,
        { ...(result.assistant_message.metadata || {}), _message_id:result.assistant_message.id },
      );
      state.lastMessageId = Math.max(state.lastMessageId, Number(result.assistant_message.id || 0));
    }
    $('#taskStatus').textContent = 'Заявка отменена · ИИ снова отвечает';
    await loadConversationList();
    focusChatInput();
  } catch (error) {
    button.disabled = false;
    button.textContent = 'Отменить заявку менеджеру';
    addSystemError(error.message);
  }
}
async function compactConversationContext(button) {
  const container = button.closest('.message-context-compaction');
  const throughMessageId = Number(button.dataset.contextCompact || 0);
  if (!state.conversationId || !throughMessageId) return;
  button.disabled = true;
  button.textContent = 'Сжимаем…';
  try {
    const result = await api(`/api/conversations/${encodeURIComponent(state.conversationId)}/compress-context`, {
      method:'POST', body:JSON.stringify({through_message_id:throughMessageId}),
    });
    if (container) {
      container.classList.add('compacted');
      container.innerHTML = '<small>✓ Предыдущая часть диалога сжата — новый отсчёт начат</small>';
    }
    trackEvent('conversation_context_compacted', {
      remaining_until_warning:Number(result.remaining_until_warning || 0),
      dialog_type:state.conversationType || 'general',
    });
  } catch (error) {
    button.disabled = false;
    button.textContent = 'Сжать контекст';
    addSystemError(error.message);
  }
}
function handleLabInterpretClick(event) {
  const retryButton = event.target.closest('[data-message-retry]');
  if (retryButton) {
    const messageRow = retryButton.closest('.message-row.user');
    const retryPayload = messageRow?._retryPayload;
    if (retryPayload && !state.processing) {
      processMessage(retryPayload.text, {
        existingRow:messageRow,
        attachments:retryPayload.attachments,
      });
    }
    return;
  }
  const checkupPurchaseCancelButton = event.target.closest('[data-checkup-purchase-cancel]');
  if (checkupPurchaseCancelButton) {
    cancelCheckupPurchaseRequest(checkupPurchaseCancelButton);
    return;
  }
  const psychologySessionsButton = event.target.closest('[data-psychology-sessions-open]');
  if (psychologySessionsButton) {
    openPsychologySessions();
    trackEvent('psychology_sessions_opened_from_message', {source:'psychologist_instruction'});
    return;
  }
  const contextCompactButton = event.target.closest('[data-context-compact]');
  if (contextCompactButton) {
    compactConversationContext(contextCompactButton);
    return;
  }
  const weightDiaryButton = event.target.closest('[data-weight-diary-open]');
  if (weightDiaryButton) {
    openWeightDiary();
    return;
  }
  const mealConfirmButton = event.target.closest('[data-weight-meal-confirm]');
  if (mealConfirmButton) {
    mealConfirmButton.closest('.message-meal-confirmation-actions')?.querySelectorAll('button').forEach(button => { button.disabled = true; });
    processMessage('Всё верно, можно анализировать этот приём пищи.');
    return;
  }
  const mealEditButton = event.target.closest('[data-weight-meal-edit]');
  if (mealEditButton) {
    input.value = 'Нужно исправить или добавить: ';
    focusChatInput();
    return;
  }
  const messengerLinkButton = event.target.closest('[data-weight-messenger-link]');
  if (messengerLinkButton) {
    openMessengerLinkModal({source:'weight_control'});
    return;
  }
  const messengerDismissButton = event.target.closest('[data-weight-messenger-dismiss]');
  if (messengerDismissButton) {
    dismissWeightMessengerPrompt(messengerDismissButton);
    return;
  }
  const bodyOpenButton = event.target.closest('[data-weight-body-open]');
  if (bodyOpenButton) {
    openWeightBody();
    return;
  }
  const bodyLaterButton = event.target.closest('[data-weight-body-later]');
  if (bodyLaterButton) {
    snoozeWeightBodyPrompt(bodyLaterButton);
    return;
  }
  const reminderButton = event.target.closest('[data-weight-reminder-setup]');
  if (reminderButton) {
    openWeightReminders();
    selectWeightReminderTemplate(reminderButton.dataset.weightReminderSetup);
    return;
  }
  const reofferButton = event.target.closest('[data-checkup-reoffer]');
  if (reofferButton) {
    reofferButton.disabled = true;
    openCheckupReoffer(reofferButton.dataset.checkupReoffer)
      .catch(error => {
        reofferButton.disabled = false;
        window.alert(error.message);
      });
    return;
  }
  const button = event.target.closest('[data-lab-interpret]');
  if (button) interpretLabResults(button.dataset.labInterpret, button);
  const specialistButton = event.target.closest('[data-lab-specialist]');
  if (specialistButton) requestSpecialistAnalysis(specialistButton.dataset.labSpecialist, specialistButton);
}
$('#labResultDocuments').addEventListener('click', handleLabInterpretClick);
messages.addEventListener('click', handleLabInterpretClick);
messages.addEventListener('click', event => {
  const openButton = event.target.closest('[data-attachment-open]');
  const downloadButton = event.target.closest('[data-attachment-download]');
  if (openButton) openAttachmentViewer(openButton);
  else if (downloadButton) downloadAttachment(downloadButton);
});
$('#attachmentViewerClose').addEventListener('click', closeAttachmentViewer);
$('#attachmentViewer').addEventListener('click', event => {
  if (event.target === event.currentTarget) closeAttachmentViewer();
});
$('#labTubeInput').addEventListener('input', () => $('#labTubeError').classList.add('hidden'));
$('#profileHeight').addEventListener('input', updateProfileBmi);
$('#profileWeight').addEventListener('input', updateProfileBmi);
$('#memoryList').addEventListener('click', event => { const button = event.target.closest('[data-memory-delete]'); if (button) deleteMemory(Number(button.dataset.memoryDelete)); });
$('#bodyMapClose').addEventListener('click', closeBodyMap);
$('#bodyMapBottomClose').addEventListener('click', closeBodyMap);
$('#bodyMapModal').addEventListener('click', event => { if (event.target.id === 'bodyMapModal') closeBodyMap(); });
document.querySelectorAll('[data-body-view]').forEach(button => button.addEventListener('click', () => setBodyView(button.dataset.bodyView)));
document.querySelectorAll('.body-zone').forEach(zone => {
  zone.setAttribute('aria-label', zone.dataset.region);
  zone.addEventListener('click', () => selectBodyRegion(zone));
  zone.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectBodyRegion(zone); } });
});
$('#symptomTypeChoices').addEventListener('click', event => { const button=event.target.closest('[data-symptom-type]'); if (button) selectSymptomType(button); });
$('#bodyMapActiveList').addEventListener('click', event => {
  const button = event.target.closest('[data-body-map-delete]');
  if (button) deleteBodySymptom(Number(button.dataset.bodyMapDelete), button);
});
$('#customSymptomText').addEventListener('input', updateBodySymptomSaveState);
$('#symptomIntensity').addEventListener('input', event => { $('#symptomIntensityValue').textContent = `${event.target.value} из 10`; });
$('#saveBodySymptomButton').addEventListener('click', saveBodySymptom);
$('#healthHistoryClose').addEventListener('click', closeHealthHistory);
$('#healthHistoryModal').addEventListener('click', event => { if (event.target.id === 'healthHistoryModal') closeHealthHistory(); });
$('#historyAddSymptom').addEventListener('click', () => { closeHealthHistory(); openBodyMap(); });
$('#historyFilters').addEventListener('click', event => {
  const button=event.target.closest('[data-history-filter]');
  if (!button) return;
  state.healthHistoryFilter = button.dataset.historyFilter;
  document.querySelectorAll('[data-history-filter]').forEach(item => item.classList.toggle('selected', item === button));
  renderHealthHistory();
});
$('#healthHistoryList').addEventListener('click', event => {
  const statusButton=event.target.closest('[data-symptom-status]');
  const deleteButton=event.target.closest('[data-symptom-delete]');
  const conversationButton=event.target.closest('[data-history-conversation]');
  if (statusButton) changeBodySymptomStatus(Number(statusButton.dataset.symptomStatus), statusButton.dataset.nextStatus);
  else if (deleteButton) deleteBodySymptom(Number(deleteButton.dataset.symptomDelete));
  else if (conversationButton) { closeHealthHistory(); openConversation(conversationButton.dataset.historyConversation); }
});
$('#attachButton').addEventListener('click', () => $('#attachmentInput').click());
$('#attachmentInput').addEventListener('change', async event => { await addAttachments(event.target.files); event.target.value = ''; });
$('#attachmentList').addEventListener('click', event => { const button = event.target.closest('[data-attachment-remove]'); if (button) { state.attachments.splice(Number(button.dataset.attachmentRemove), 1); renderAttachments(); } });
$('#newChatButton').addEventListener('click', event => {
  event.stopPropagation();
  toggleNewChatMenu();
});
$('#weightRemindersClose').addEventListener('click', closeWeightReminders);
$('#weightRemindersModal').addEventListener('click', event => {
  if (event.target.id === 'weightRemindersModal') closeWeightReminders();
});
$('#weightReminderTemplates').addEventListener('click', event => {
  const button = event.target.closest('[data-reminder-template]');
  if (button) selectWeightReminderTemplate(button.dataset.reminderTemplate);
});
$('#saveWeightReminderButton').addEventListener('click', saveWeightReminder);
$('#cancelWeightReminderEdit').addEventListener('click', () => {
  resetWeightReminderForm();
  $('#weightReminderError').classList.add('hidden');
});
$('#weightReminderList').addEventListener('click', handleWeightReminderAction);
$('#linkMessengerFromReminder').addEventListener('click', () => {
  closeWeightReminders();
  openMessengerLinkModal({source:'weight_reminder'});
});
$('#weightBodyClose').addEventListener('click', closeWeightBody);
$('#weightBodyModal').addEventListener('click', event => {
  if (event.target.id === 'weightBodyModal') closeWeightBody();
});
$('#weightPersonalityClose').addEventListener('click', closeWeightPersonality);
$('#saveWeightPersonalityButton').addEventListener('click', saveWeightPersonality);
$('#weightPersonalityModal').addEventListener('click', event => {
  if (event.target.id === 'weightPersonalityModal') closeWeightPersonality();
});
$('#weightBodyDate').addEventListener('change', event => selectWeightBodyDate(event.target.value));
$('#weightBodyHistory').addEventListener('click', event => {
  const button = event.target.closest('[data-weight-body-date]');
  if (!button) return;
  selectWeightBodyDate(button.dataset.weightBodyDate);
  $('#weightBodyDate').scrollIntoView({behavior:'smooth', block:'center'});
});
$('#saveWeightBodyButton').addEventListener('click', saveWeightBodyMeasurements);
$('#weightDiaryClose').addEventListener('click', closeWeightDiary);
$('#weightDiaryModal').addEventListener('click', event => {
  if (event.target.id === 'weightDiaryModal') closeWeightDiary();
});
$('#weightDiaryDays').addEventListener('click', event => {
  const addButton = event.target.closest('[data-weight-diary-add]');
  const editButton = event.target.closest('[data-weight-diary-edit]');
  const deleteButton = event.target.closest('[data-weight-diary-delete]');
  if (addButton) openWeightDiaryEditor(addButton.dataset.weightDiaryAdd);
  else if (editButton) {
    const mealId = Number(editButton.dataset.weightDiaryEdit);
    const day = (state.weightDiary?.days || []).find(item =>
      (item.meals || []).some(meal => Number(meal.id) === mealId)
    );
    if (day) openWeightDiaryEditor(day.date, mealId);
  } else if (deleteButton) deleteWeightDiaryEntry(Number(deleteButton.dataset.weightDiaryDelete));
});
$('#weightDiaryEditorCancel').addEventListener('click', closeWeightDiaryEditor);
$('#weightDiaryEntrySave').addEventListener('click', saveWeightDiaryEntry);
$('#weightDiaryAnalysisButton').addEventListener('click', analyzeWeightDiary);
$('#weightDiaryReminderButton').addEventListener('click', () => {
  closeWeightDiary();
  openWeightReminders();
});
$('#newChatMenu').addEventListener('click', event => {
  const button = event.target.closest('[data-new-dialog]');
  if (!button) return;
  if (button.dataset.newDialog === 'weight_control') startWeightControlConversation();
  else if (button.dataset.newDialog === 'psychology') startPsychologyConversation();
  else newConversation();
});
$('#chatModeNewDialog').addEventListener('click', newConversation);
$('#chatModeBanner').addEventListener('click', event => {
  if (event.target.closest('#chatModeNewDialog')) return;
  toggleChatModeDetails();
});
$('#chatModeBanner').addEventListener('keydown', event => {
  if (event.target !== event.currentTarget || !['Enter', ' '].includes(event.key)) return;
  event.preventDefault();
  toggleChatModeDetails();
});
$('#conversationList').addEventListener('click', event => { const row = event.target.closest('[data-id]'); if (row) openConversation(row.dataset.id); });
$('#modalClose').addEventListener('click', declineHumanSpecialist);
$('#humanChatButton').addEventListener('click', () => chooseHumanSpecialistChat(true));
$('#humanDeclineButton').addEventListener('click', declineHumanSpecialist);
$('#humanModal').addEventListener('click', event => { if (event.target.id === 'humanModal') declineHumanSpecialist(); });
$('#handoffPreview').addEventListener('click', event => {
  if (event.target.id !== 'editHandoffContext') return;
  state.returnToHumanAfterContextEdit = true;
  state.contextEditTicketId = null;
  closeHumanModal();
  openContextEditor();
});
function closeMobileTeam() { document.body.classList.remove('show-team'); }
$('#mobileDialogsButton').addEventListener('click', openMobileSidebar);
$('#mobileHeaderDialogsButton').addEventListener('click', openMobileSidebar);
$('#mobileTeamClose').addEventListener('click', closeMobileTeam);
$('#teamBackdrop').addEventListener('click', closeMobileTeam);
document.addEventListener('click', event => {
  if (!event.target.closest('[data-masterclass-select]')) closeMasterclassDropdowns();
  if (!event.target.closest('.new-chat-menu-wrap')) closeNewChatMenu();
  if (!event.target.closest('#functionMenuButton') && !event.target.closest('#functionMenu')) closeFunctionMenu();
  if (!event.target.closest('#weightToolsMenuWrap')) closeWeightToolsMenu();
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  closeNewChatMenu();
  closeWeightToolsMenu();
  closeTopUiLayer();
});
document.addEventListener('keydown', event => {
  if ($('#chatGuide').classList.contains('hidden')) return;
  if (event.target.closest('button')) return;
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    nextChatGuideSlide();
  }
});

async function initMainApp() {
  state.mainInitialized = true;
  updateInstallMenu();
  await loadMemories();
  await loadProfile();
  await Promise.all([loadBodySymptoms(), loadHealthHistory()]);
  await loadConversationList();
  const query = new URLSearchParams(location.search);
  const requestedConversation = query.get('conversation')
    || localStorage.getItem(REQUESTED_CONVERSATION_KEY) || '';
  const openRequestedWeightDiary = query.get('weight_diary') === '1';
  const validRequestedConversation = /^[0-9a-f-]{36}$/i.test(requestedConversation)
    ? requestedConversation : '';
  if (validRequestedConversation) {
    await openConversation(validRequestedConversation);
    if (state.conversationId === validRequestedConversation) {
      localStorage.removeItem(REQUESTED_CONVERSATION_KEY);
      if (openRequestedWeightDiary && state.conversationType === 'weight_control') {
        await openWeightDiary();
      }
      query.delete('conversation');
      query.delete('weight_diary');
      const cleanQuery = query.toString();
      history.replaceState({}, '', `${location.pathname}${cleanQuery ? `?${cleanQuery}` : ''}`);
    }
  } else if (state.conversationId) await openConversation(state.conversationId);
  else newConversation();
  if (query.get('open') === 'consultations') {
    await openConsultations();
    query.delete('open');
    const cleanQuery = query.toString();
    history.replaceState({}, '', `${location.pathname}${cleanQuery ? `?${cleanQuery}` : ''}`);
  }
  if (query.get('preview_feed') === '1') requestAnimationFrame(openFeed);
  const pendingSpecialistDocument = sessionStorage.getItem(SPECIALIST_ANALYSIS_PENDING_KEY);
  if (pendingSpecialistDocument && linkedMessengerProviders().size) {
    sessionStorage.removeItem(SPECIALIST_ANALYSIS_PENDING_KEY);
    await requestSpecialistAnalysis(
      pendingSpecialistDocument, null, {messengerOfferShown:true},
    );
  }
}

async function init() {
  beginUserProgress('Открываем Консилиум…');
  trackEvent('landing_viewed', {screen:'entry'});
  trackEvent('app_opened', {app_mode:isInstalledApp() ? 'standalone' : 'browser'});
  try {
    const previewParams = new URLSearchParams(location.search);
    const previewFunnel = previewParams.get('preview_funnel');
    const publicConfigUrl = new URL('/api/public-config',location.origin);
    if (['marketer','control'].includes(previewFunnel)) {
      publicConfigUrl.searchParams.set('preview_funnel',previewFunnel);
      const previewMarketerVariant = previewParams.get('preview_marketer_variant');
      if (['b','c'].includes(previewMarketerVariant)) {
        publicConfigUrl.searchParams.set('preview_marketer_variant',previewMarketerVariant);
      }
    }
    const publicConfigPath = `${publicConfigUrl.pathname}${publicConfigUrl.search}`;
    state.publicConfig = await api(publicConfigPath);
    const experiment = state.publicConfig?.experiment;
    document.documentElement.dataset.experimentVariant = experiment?.enabled
      ? String(experiment.variant || 'control') : 'off';
    document.documentElement.dataset.marketerVariant = String(experiment?.marketer_variant || '');
    document.body.classList.toggle('experiment-marketer',isMarketerFunnel());
    if (experiment?.enabled) {
      trackEvent('experiment_assigned', {screen:'entry'});
    }
    const identity = await api('/api/me');
    state.identity = identity;
    // The direction chooser is the common parent of every public branch.
    // Keep its return control available for established users and after a
    // page reload as well; showEntryDirection() hides it on the chooser itself.
    setEntryDirectionReturn(true);
    initializeChatGuides(identity);
    consumeCompletedMessengerLink(identity);
    updateMessengerLinkMenu();
    const entryParams = new URLSearchParams(window.location.search);
    const requestedConversation = entryParams.get('conversation') || '';
    if (/^[0-9a-f-]{36}$/i.test(requestedConversation)) {
      localStorage.setItem(REQUESTED_CONVERSATION_KEY, requestedConversation);
    }
    const messengerLoginRequired = entryParams.get('auth') === 'messenger_required';
    const messengerLoginCompleted = entryParams.get('auth') === 'messenger_login';
    const forceWelcomePreview = entryParams.get('welcome') === '1';
    const resultEntryRequested = isResultEntryUrl();
    const masterclassEntryRequested = isMasterclassEntryUrl();
    const ikpEntryRequested = isIkpEntryUrl();
    const pendingResultFlow = readResultFlow();
    const funnelPreviewRequested = ['marketer','control'].includes(previewFunnel);
    const feedPreviewRequested = previewParams.get('preview_feed') === '1';
    const splitterMedicalExamEntry = isMedicalExamSplitterEntry();
    if (messengerLoginCompleted) {
      entryParams.delete('auth');
      const cleanQuery = entryParams.toString();
      history.replaceState({}, '', `${window.location.pathname}${cleanQuery ? `?${cleanQuery}` : ''}`);
    }
    if ((resultEntryRequested || pendingResultFlow) && !messengerLoginRequired) {
      await enterResultFlow({explicit:resultEntryRequested && !pendingResultFlow});
      return;
    }
    if (masterclassEntryRequested && !messengerLoginRequired) {
      await enterMasterclassFlow();
      return;
    }
    // The QA links from the dashboard must open the selected medical funnel
    // directly.  They are preview-only and must not be routed through the
    // generic "why are you here" chooser used for an unattributed real visit.
    if (funnelPreviewRequested && !messengerLoginRequired) {
      await startApplication();
      return;
    }
    if (feedPreviewRequested && !messengerLoginRequired) {
      await startApplication();
      return;
    }
    if (
      ikpEntryRequested && !messengerLoginRequired
      && (identity.authenticated
        || localStorage.getItem(ANONYMOUS_ACCESS_KEY) === identity.chel_id)
    ) {
      await startApplication();
      return;
    }
    if (entryParams.get('checkup_reoffer') && !messengerLoginRequired) {
      await enterKnownUser();
      return;
    }
    // The public splitter is the entry point for the medical-exam funnel.
    // Persist that route for a genuinely new visitor instead of showing the
    // generic direction chooser. Established users keep their existing route.
    if (
      identity.entry_route_choice_required
      && splitterMedicalExamEntry
      && !messengerLoginRequired
      && !entryParams.get('payment_return')
      && !requestedConversation
    ) {
      await selectEntryDirection('medical_exam');
      return;
    }
    if (
      identity.entry_route_choice_required
      && !messengerLoginRequired
      && !entryParams.get('payment_return')
      && !requestedConversation
    ) {
      showEntryDirection();
      return;
    }
    if (identity.authenticated) {
      localStorage.removeItem(ANONYMOUS_ACCESS_KEY);
      if (forceWelcomePreview) showWelcome(startApplication);
      else if (!(await handlePaymentReturn())) await enterKnownUser();
    } else if (messengerLoginRequired) {
      showAuthGate();
      setAuthStatus('Эта ссылка принадлежит другому пользователю. Войдите через свой мессенджер.', true);
    } else if (localStorage.getItem(ANONYMOUS_ACCESS_KEY) === identity.chel_id) {
      if (forceWelcomePreview) showWelcome(startApplication);
      else if (!(await handlePaymentReturn())) await enterKnownUser();
    } else {
      if (forceWelcomePreview) showWelcome(() => showAuthGate());
      else if (localStorage.getItem(WELCOME_SEEN_KEY)) showAuthGate();
      else showWelcome(() => showAuthGate());
    }
  }
  catch (error) {
    showAuthGate();
    setAuthStatus(`Не удалось загрузить сервис: ${error.message}`, true);
  } finally {
    endUserProgress();
  }
}
window.addEventListener('error', () => trackEvent('javascript_error', {error_code:'window_error',screen:'browser'}));
window.addEventListener('unhandledrejection', () => trackEvent('javascript_error', {error_code:'unhandled_rejection',screen:'browser'}));
window.addEventListener('load', () => {
  const navigation = performance.getEntriesByType?.('navigation')?.[0];
  if (navigation) trackEvent('performance_measured', {duration_ms:Math.round(navigation.duration),screen:'page_load'});
});
window.addEventListener('pagehide', () => stopCheckupDwell({beacon:true}));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && checkupDwellTimer) {
    tickCheckupDwell();
    reportCheckupDwell({beacon:true, force:true});
  } else if (document.visibilityState === 'visible' && checkupDwellTimer) {
    checkupDwellLastTick = performance.now();
  }
});
setInterval(syncConversationUpdates, 3000);
document.addEventListener('pointerdown', unlockUserSound, {once:true});
document.addEventListener('keydown', unlockUserSound, {once:true});
armBackNavigationGuard();
init();
