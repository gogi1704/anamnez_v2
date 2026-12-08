const TOKEN_KEY = 'consilium_admin_dashboard_token';
const FAVORITES_KEY = 'consilium_admin_analytics_favorites_v1';
const $ = selector => document.querySelector(selector);
const agentNames = {
  manager:'Мария · Менеджер', safety:'Алексей · Безопасность',
  therapist:'Ирина · Терапевт', cardiologist:'Дмитрий · Кардиолог',
  neurologist:'Ольга · Невролог', dermatologist:'Анна · Дерматолог',
  pediatrician:'Сергей · Педиатр', psychologist:'Елена · Психолог',
  general:'Максим · Общий специалист',
};
const statusNames = {
  complete:'Завершена', questionnaire:'Анкета', appearance:'Настройка',
  exams:'Обследования', payment:'Оплата', not_started:'Не начата',
  active:'Активен', waiting_human:'Ожидает человека', pending:'Ожидает',
  none:'Нет', chat:'Чат', call:'Созвон', not_selected:'Не выбран',
  succeeded:'Оплачено', canceled:'Отменено', abandoned:'Не завершено',
  failed:'Ошибка', creating:'Создаётся', waiting_for_capture:'Подтверждается',
};
const deviceNames = {
  desktop:'ПК', android:'Android', ios:'iOS', other:'Другое',
};
const registrationNames = {
  anonymous:'Анонимно', max:'MAX', telegram:'Telegram', result:'Ссылка результатов',
};
const operationNames = {
  routing:'Выбор специалиста', agent_response:'Ответ ИИ-агента',
  lab_interpretation:'Расшифровка анализов', council_opinion:'Мнение консилиума',
  council_summary:'Итог консилиума', health_passport:'Паспорт здоровья',
  other:'Другой запрос',
};
const aiModelNames = {
  'deepseek-v4-flash':'DeepSeek V4 Flash · Yandex',
  'deepseek-v4.1-flash':'DeepSeek V4.1 Flash · Yandex',
  'qwen3.6-35b-a3b':'Qwen 3.6 35B · Yandex',
  'gpt-oss-120b':'GPT-OSS 120B · Yandex',
};
const searchAliases = {
  'завершена':'complete','завершено':'complete','анкета':'questionnaire',
  'не начата':'not_started','активен':'active','активный':'active',
  'ожидает':'pending','созвон':'call','звонок':'call','чат':'chat',
  'менеджер':'manager','терапевт':'therapist','кардиолог':'cardiologist',
  'невролог':'neurologist','дерматолог':'dermatologist',
  'педиатр':'pediatrician','психолог':'psychologist',
  'пк':'desktop','компьютер':'desktop','айфон':'ios',
};
const summaryCards = [
  ['users_total','Пользователи','за всё время'],
  ['users_active_7d','Активные','за последние 7 дней'],
  ['onboarding_complete','Завершили старт','анкета и обследования'],
  ['messenger_users','Связаны с мессенджером','надёжная идентификация'],
  ['tracked_devices','Определено устройство','уникальные пользователи'],
  ['profiles_with_tube','С номером пробирки','могут получать результаты'],
  ['result_entry_users','Пришли за результатами','по специальной ссылке result'],
  ['conversations_total','Диалоги','без текстов сообщений'],
  ['messages_total','Сообщения','входящие и ответы ИИ'],
  ['human_requests','Позвали человека','все обращения'],
  ['human_pending','Ожидают человека','текущая очередь'],
];

let dashboardLoading = false;
let topProgressRequests = 0;
let staffItems = [];
let examinationItems = [];
let activeAdminView = 'dashboard';
let analyticsRecentPage = 1;
let analyticsFunnelMode = 'start';
let latestAnalyticsData = null;
let latestMetric2Data = null;
let metric2ActiveFlow = 'standard';
let activeContentTextPanel = 'offer';
let contentTextPreviewExaminations = [];
let personalityPreset = 'balanced';
let activePersonalityProfile = 'general';
let personalityProfiles = {};
let personalitySaveTimer = null;
let personalitySaveInFlight = false;
let personalitySaveQueued = false;
let broadcastAudienceSnapshot = {users:0,telegram:0,max:0};
let personalityPresets = {
  professional:{address_mode:'formal',formality:75,warmth:55,sociability:35,supportiveness:65,humor:0,emoji:0,initiative:40},
  balanced:{address_mode:'formal',formality:35,warmth:80,sociability:70,supportiveness:85,humor:15,emoji:5,initiative:60},
  friendly:{address_mode:'contextual',formality:15,warmth:95,sociability:85,supportiveness:95,humor:45,emoji:15,initiative:80},
  companion:{address_mode:'informal',formality:5,warmth:95,sociability:95,supportiveness:95,humor:70,emoji:25,initiative:90},
};
const adminGetRequests = new Map();
const loadedAdminViews = new Set();
const panelLoadingCounts = new WeakMap();
const expandedFunnelRows = new Set();
const favoriteAnalytics = new Set((() => {
  try {
    const value = JSON.parse(localStorage.getItem(FAVORITES_KEY) || '[]');
    return Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];
  } catch { return []; }
})());
const favoriteDefinitions = [
  ['dashboard-activity','.activity-panel','Активность','dashboard'],
  ['dashboard-agents','#agentDistribution','Ответы агентов','dashboard'],
  ['dashboard-channels','#channelDistribution','Каналы обращений','dashboard'],
  ['dashboard-devices','#deviceDistribution','Устройства пользователей','dashboard'],
  ['dashboard-os','#osDistribution','Операционные системы','dashboard'],
  ['dashboard-browsers','#browserDistribution','Браузеры','dashboard'],
  ['dashboard-users','#usersTable','Пользователи','dashboard'],
  ['analytics-funnel','#analyticsFunnel','Полная воронка','analytics'],
  ['analytics-daily','#analyticsDaily','Пользователи по дням','analytics'],
  ['analytics-devices','#analyticsDevices','Устройства','analytics'],
  ['analytics-registrations','#analyticsRegistrations','Способы регистрации','analytics'],
  ['analytics-sources','#analyticsSources','Источники','analytics'],
  ['analytics-managers','#managerAttributionTable','Статистика по менеджерам','analytics'],
  ['analytics-examinations','#analyticsExaminations','Популярность обследований','analytics'],
  ['analytics-payments','.payment-analytics-panel','Статистика по оплате','analytics'],
  ['analytics-driving-time','.driving-time-analytics-panel','Время за рулём','analytics'],
  ['analytics-questionnaire','#analyticsQuestionsChart','Статистика по анкете','analytics'],
  ['analytics-events','#analyticsRecent','Ошибки и последние события','analytics'],
  ['cost-daily','#costDailyChart','Расход по дням','costs'],
  ['cost-operations','#costOperationDistribution','Расходы по операциям','costs'],
  ['cost-models','#costModelsTable','Токены и стоимость по моделям','costs'],
  ['cost-recent','#costRecentTable','Последние вызовы ИИ','costs'],
  ['cost-pricing','#costPricingList','Цена за 1 млн токенов','costs'],
];
const tableStates = {
  users:{apiName:'users',prefix:'users',offset:0,limit:25,total:0,query:'',createdFrom:'',createdTo:'',sort:'last_seen_at',order:'desc'},
};

function favoriteSourceBlock(node) {
  return node?.closest('.panel,.summary-card,.analytics-metric') || node;
}

function findFavoriteSource(id) {
  return [...document.querySelectorAll('[data-favorite-id]')]
    .find(node => node.dataset.favoriteId === id) || null;
}

function favoriteButton(id, title) {
  const button = document.createElement('button');
  const selected = favoriteAnalytics.has(id);
  button.type = 'button';
  button.className = `favorite-toggle${selected ? ' selected' : ''}`;
  button.dataset.favoriteToggle = id;
  button.setAttribute('aria-pressed', String(selected));
  button.setAttribute('aria-label', selected ? `Убрать «${title}» из избранного` : `Добавить «${title}» в избранное`);
  button.title = selected ? 'Убрать из избранного' : 'Добавить в избранное';
  button.textContent = selected ? '★' : '☆';
  return button;
}

function decorateFavoriteSources() {
  for (const [id,selector,title,view] of favoriteDefinitions) {
    const block = favoriteSourceBlock($(selector));
    if (!block) continue;
    block.dataset.favoriteId = id;
    block.dataset.favoriteTitle = title;
    block.dataset.favoriteView = view;
  }
  for (const block of document.querySelectorAll('[data-favorite-id]')) {
    block.classList.add('favorite-source');
    const title = block.dataset.favoriteTitle || 'Аналитика';
    const existing = block.querySelector(':scope > .favorite-toggle,:scope > .panel-heading > .favorite-toggle');
    if (existing) existing.remove();
    const host = block.querySelector(':scope > .panel-heading') || block;
    host.append(favoriteButton(block.dataset.favoriteId,title));
  }
  $('#favoritesCount').textContent = String(favoriteAnalytics.size);
}

function saveFavoriteAnalytics() {
  localStorage.setItem(FAVORITES_KEY,JSON.stringify([...favoriteAnalytics]));
  decorateFavoriteSources();
  if (activeAdminView === 'favorites') renderFavorites();
}

function renderFavorites() {
  const root = $('#favoritesGrid');
  root.replaceChildren();
  if (!favoriteAnalytics.size) {
    const empty = document.createElement('div');
    empty.className = 'favorites-empty';
    empty.innerHTML = '<span>☆</span><h3>Здесь пока пусто</h3><p>Откройте любой раздел аналитики и нажмите звезду у нужного показателя, графика или таблицы.</p>';
    root.append(empty);
    return;
  }
  for (const id of favoriteAnalytics) {
    const source = findFavoriteSource(id);
    if (!source) continue;
    const title = source.dataset.favoriteTitle || 'Аналитика';
    const view = source.dataset.favoriteView || 'dashboard';
    const card = document.createElement('article');
    card.className = `favorite-card${source.matches('.table-panel,.funnel-panel,.activity-panel,.questionnaire-analytics-panel,.examination-analytics-panel,.cost-chart-panel') ? ' wide' : ''}`;
    const header = document.createElement('header');
    const heading = document.createElement('div');
    const label = document.createElement('strong'); label.textContent = title;
    const sourceLabel = document.createElement('small');
    sourceLabel.textContent = ({dashboard:'Дашборд',analytics:'Воронка и поведение',costs:'Расходы'})[view] || 'Аналитика';
    heading.append(label,sourceLabel);
    const actions = document.createElement('div');
    const open = document.createElement('button'); open.type = 'button'; open.className = 'favorite-open'; open.dataset.favoriteOpen = view; open.dataset.favoriteTarget = id; open.textContent = 'Открыть раздел';
    actions.append(open,favoriteButton(id,title)); header.append(heading,actions);
    const snapshot = source.cloneNode(true);
    snapshot.classList.remove('favorite-source');
    snapshot.classList.add('favorite-snapshot');
    snapshot.removeAttribute('data-favorite-id');
    snapshot.removeAttribute('data-favorite-title');
    snapshot.removeAttribute('data-favorite-view');
    snapshot.querySelectorAll('.favorite-toggle').forEach(node => node.remove());
    snapshot.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
    snapshot.querySelectorAll('button,input,select,textarea').forEach(node => { node.disabled = true; });
    card.append(header,snapshot); root.append(card);
  }
}

function formatDate(value, dateOnly = false) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat('ru-RU', dateOnly
    ? {day:'2-digit',month:'2-digit'}
    : {day:'2-digit',month:'2-digit',year:'2-digit',hour:'2-digit',minute:'2-digit'}
  ).format(date);
}

function formatTokens(value) {
  return Number(value || 0).toLocaleString('ru-RU');
}

function formatUsd(value, compact = false) {
  const amount = Number(value || 0);
  const digits = compact && Math.abs(amount) >= 0.01 ? 4 : 6;
  return `$${amount.toLocaleString('en-US',{minimumFractionDigits:digits,maximumFractionDigits:digits})}`;
}

function textCell(row, value, title = '') {
  const cell = document.createElement('td');
  cell.textContent = value ?? '—';
  if (title) cell.title = title;
  row.append(cell);
  return cell;
}

function statusCell(row, value, goodValues = []) {
  const cell = document.createElement('td');
  const badge = document.createElement('span');
  badge.className = `status ${goodValues.includes(value) ? 'good' : value === 'pending' || value === 'waiting_human' ? 'warn' : ''}`;
  badge.textContent = statusNames[value] || value || '—';
  cell.append(badge);
  row.append(cell);
}

function renderSummary(summary) {
  const root = $('#summaryGrid');
  root.replaceChildren();
  for (const [key,label,note] of summaryCards) {
    const card = document.createElement('article');
    card.className = 'summary-card';
    card.dataset.favoriteId = `dashboard-summary-${key}`;
    card.dataset.favoriteTitle = label;
    card.dataset.favoriteView = 'dashboard';
    const name = document.createElement('span');
    const value = document.createElement('strong');
    const helper = document.createElement('small');
    name.textContent = label;
    value.textContent = Number(summary[key] || 0).toLocaleString('ru-RU');
    helper.textContent = note;
    card.append(name,value,helper);
    root.append(card);
  }
  decorateFavoriteSources();
}

function renderActivity(items) {
  const root = $('#activityChart');
  root.replaceChildren();
  const max = Math.max(1, ...items.flatMap(item => [item.messages, item.conversations]));
  for (const item of items) {
    const day = document.createElement('div');
    day.className = 'activity-day';
    const bars = document.createElement('div');
    bars.className = 'day-bars';
    const messages = document.createElement('i');
    messages.className = 'messages';
    messages.style.height = `${Math.max(2, item.messages / max * 100)}%`;
    messages.title = `Сообщения: ${item.messages}`;
    const conversations = document.createElement('i');
    conversations.className = 'conversations';
    conversations.style.height = `${Math.max(2, item.conversations / max * 100)}%`;
    conversations.title = `Диалоги: ${item.conversations}`;
    const label = document.createElement('small');
    label.textContent = formatDate(`${item.date}T00:00:00Z`, true);
    bars.append(messages, conversations);
    day.append(bars,label);
    root.append(day);
  }
}

function renderDistribution(rootSelector, items, labelKey, valueKey, labels = {}) {
  const root = $(rootSelector);
  root.replaceChildren();
  const max = Math.max(1, ...items.map(item => Number(item[valueKey] || 0)));
  if (!items.length) {
    const empty = document.createElement('p');
    empty.textContent = 'Пока нет данных';
    empty.className = 'form-error';
    root.append(empty);
    return;
  }
  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'distribution-row';
    const label = document.createElement('span');
    label.textContent = labels[item[labelKey]] || item[labelKey] || 'Не указано';
    const progress = document.createElement('div');
    progress.className = 'progress';
    const bar = document.createElement('i');
    bar.style.width = `${Number(item[valueKey] || 0) / max * 100}%`;
    const value = document.createElement('b');
    value.textContent = Number(item[valueKey] || 0).toLocaleString('ru-RU');
    progress.append(bar);
    row.append(label,progress,value);
    root.append(row);
  }
}

function emptyTable(root, columns) {
  const row = document.createElement('tr');
  row.className = 'table-empty';
  const cell = document.createElement('td');
  cell.colSpan = columns;
  cell.textContent = 'Ничего не найдено';
  row.append(cell);
  root.append(row);
}

function renderUsers(items, total = items.length, counts = {}) {
  const root = $('#usersTable');
  root.replaceChildren();
  const overall = Number(counts.overallTotal ?? total);
  const period = Number(counts.periodTotal ?? total);
  $('#usersTotalCount').textContent = `Всего: ${overall.toLocaleString('ru-RU')}`;
  $('#usersPeriodCount').textContent = `Новых за период: ${period.toLocaleString('ru-RU')}`;
  $('#usersCount').textContent = `Найдено: ${Number(total).toLocaleString('ru-RU')}`;
  $('#usersCount').classList.toggle('hidden',!counts.filterActive);
  if (!items.length) emptyTable(root,9);
  for (const item of items) {
    const row = document.createElement('tr');
    textCell(row,item.chel_id,item.chel_id);
    textCell(row,item.from_manager || '—');
    statusCell(row,item.entry_flow === 'result' ? 'За результатами' : 'Обычный путь',item.entry_flow === 'result' ? ['complete'] : []);
    textCell(row,formatDate(item.created_at));
    textCell(row,formatDate(item.last_seen_at));
    statusCell(row,item.onboarding_status,['complete']);
    const messengerNames = String(item.messengers || '').split(',').filter(Boolean)
      .map(value => value === 'telegram' ? 'Telegram' : value.toUpperCase());
    statusCell(row,messengerNames.join(' + ') || 'Нет',messengerNames.length ? ['Связан'] : []);
    textCell(row,item.conversations);
    textCell(row,item.messages);
    root.append(row);
  }
}

function shortId(value) {
  const text = String(value || '');
  return text.length > 16 ? `${text.slice(0,8)}…${text.slice(-6)}` : text;
}

function renderConversations(items, total = items.length) {
  const root = $('#conversationsTable');
  root.replaceChildren();
  $('#conversationsCount').textContent = `${total} записей`;
  if (!items.length) emptyTable(root,7);
  for (const item of items) {
    const row = document.createElement('tr');
    textCell(row,shortId(item.id),item.id);
    textCell(row,item.chel_id,item.chel_id);
    textCell(row,agentNames[item.active_agent] || item.active_agent);
    statusCell(row,item.status,['active']);
    statusCell(row,item.human_channel || item.human_status,['chat','call']);
    textCell(row,item.messages);
    textCell(row,formatDate(item.updated_at));
    root.append(row);
  }
}

function renderDevices(items, total = items.length) {
  const root = $('#devicesTable');
  root.replaceChildren();
  $('#devicesCount').textContent = `${total} записей`;
  if (!items.length) emptyTable(root,7);
  for (const item of items) {
    const row = document.createElement('tr');
    textCell(row,item.chel_id,item.chel_id);
    textCell(row,deviceNames[item.device_type] || item.device_type || 'Другое');
    textCell(row,item.operating_system);
    textCell(row,item.browser);
    textCell(row,formatDate(item.first_seen_at));
    textCell(row,formatDate(item.last_seen_at));
    textCell(row,Number(item.visit_count || 0).toLocaleString('ru-RU'));
    root.append(row);
  }
}

function renderRequests(items, total = items.length) {
  const root = $('#requestsTable');
  root.replaceChildren();
  $('#requestsCount').textContent = `${total} записей`;
  if (!items.length) emptyTable(root,6);
  for (const item of items) {
    const row = document.createElement('tr');
    textCell(row,item.ticket_id);
    textCell(row,item.chel_id,item.chel_id);
    statusCell(row,item.channel,['chat','call']);
    statusCell(row,item.human_status);
    textCell(row,item.phone || '—');
    textCell(row,formatDate(item.updated_at));
    root.append(row);
  }
}

function renderDashboard(data) {
  renderSummary(data.summary || {});
  renderActivity(data.activity || []);
  renderDistribution('#agentDistribution',data.agents || [],'agent','messages',agentNames);
  renderDistribution('#channelDistribution',data.human_channels || [],'channel','requests',statusNames);
  renderDistribution('#deviceDistribution',data.devices || [],'device_type','users',deviceNames);
  renderDistribution('#osDistribution',data.operating_systems || [],'operating_system','users');
  renderDistribution('#browserDistribution',data.browsers || [],'browser','users');
  $('#generatedAt').textContent = `Данные обновлены ${formatDate(data.generated_at)} · следующее обновление только по кнопке «Обновить»`;
}

function renderCostSummary(data) {
  const summary = data.summary || {};
  const allTime = data.all_time || {};
  const cards = [
    ['Расход за период',formatUsd(summary.total_cost_usd,true),'по выбранному периоду'],
    ['Расход за всё время',formatUsd(allTime.total_cost_usd,true),'с момента установки учёта'],
    ['Всего токенов',formatTokens(summary.total_tokens),'входные и выходные'],
    ['Запросы к ИИ',formatTokens(summary.requests),'успешные ответы API'],
    ['Кешированные',formatTokens(summary.cached_input_tokens),'входные токены со скидкой'],
    ['Выходные',formatTokens(summary.output_tokens),`reasoning: ${formatTokens(summary.reasoning_tokens)}`],
  ];
  const root = $('#costSummaryGrid');
  root.replaceChildren();
  for (const [index,[label,value,note]] of cards.entries()) {
    const card = document.createElement('article');
    card.className = 'summary-card';
    card.dataset.favoriteId = `cost-summary-${index}`;
    card.dataset.favoriteTitle = label;
    card.dataset.favoriteView = 'costs';
    const name = document.createElement('span');
    const amount = document.createElement('strong');
    const helper = document.createElement('small');
    name.textContent = label;
    amount.textContent = value;
    helper.textContent = note;
    card.append(name,amount,helper);
    root.append(card);
  }
  decorateFavoriteSources();
  if (Number(summary.unpriced_requests || 0) > 0) {
    const warning = document.createElement('p');
    warning.className = 'cost-warning';
    warning.textContent = `${formatTokens(summary.unpriced_requests)} запросов не вошли в стоимость: для их модели нет тарифа в справочнике.`;
    root.append(warning);
  }
}

function renderCostChart(items) {
  const root = $('#costDailyChart');
  root.replaceChildren();
  const max = Math.max(0.000000001,...items.map(item => Number(item.total_cost_usd || 0)));
  root.style.setProperty('--cost-days',Math.max(7,items.length));
  for (const item of items) {
    const day = document.createElement('div');
    day.className = 'cost-day';
    const bar = document.createElement('i');
    const amount = Number(item.total_cost_usd || 0);
    bar.style.height = `${amount ? Math.max(3,amount/max*100) : 1}%`;
    bar.title = `${formatDate(`${item.date}T00:00:00Z`,true)} · ${formatUsd(amount)} · ${formatTokens(item.total_tokens)} токенов`;
    const label = document.createElement('small');
    label.textContent = formatDate(`${item.date}T00:00:00Z`,true);
    day.append(bar,label);
    root.append(day);
  }
}

function renderCostOperations(items) {
  const root = $('#costOperationDistribution');
  root.replaceChildren();
  const max = Math.max(0.000000001,...items.map(item => Number(item.total_cost_usd || 0)));
  if (!items.length) {
    const empty = document.createElement('p');
    empty.className = 'form-error';
    empty.textContent = 'Пока нет данных';
    root.append(empty);
    return;
  }
  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'distribution-row cost-operation-row';
    const label = document.createElement('span');
    label.textContent = operationNames[item.operation] || item.operation;
    const progress = document.createElement('div');
    progress.className = 'progress';
    const bar = document.createElement('i');
    bar.style.width = `${Number(item.total_cost_usd || 0)/max*100}%`;
    progress.append(bar);
    const value = document.createElement('b');
    value.textContent = formatUsd(item.total_cost_usd);
    value.title = `${formatTokens(item.requests)} запросов · ${formatTokens(item.total_tokens)} токенов`;
    row.append(label,progress,value);
    root.append(row);
  }
}

function renderCostModels(items) {
  const root = $('#costModelsTable');
  root.replaceChildren();
  if (!items.length) emptyTable(root,7);
  for (const item of items) {
    const row = document.createElement('tr');
    textCell(row,aiModelNames[item.model] || item.model,item.model);
    textCell(row,formatTokens(item.requests));
    textCell(row,formatTokens(item.input_tokens));
    textCell(row,formatTokens(item.cached_input_tokens));
    textCell(row,formatTokens(item.output_tokens));
    textCell(row,formatTokens(item.total_tokens));
    textCell(row,item.pricing_known ? formatUsd(item.total_cost_usd) : 'Тариф не задан');
    root.append(row);
  }
}

function renderCostRecent(items) {
  const root = $('#costRecentTable');
  root.replaceChildren();
  $('#costRequestsCount').textContent = `${formatTokens(items.length)} последних`;
  if (!items.length) emptyTable(root,10);
  for (const item of items) {
    const row = document.createElement('tr');
    textCell(row,formatDate(item.created_at));
    textCell(row,operationNames[item.operation] || item.operation);
    textCell(row,aiModelNames[item.model] || item.model,item.model);
    textCell(row,shortId(item.chel_id),item.chel_id);
    textCell(row,formatTokens(item.input_tokens));
    textCell(row,formatTokens(item.cached_input_tokens));
    textCell(row,formatTokens(item.output_tokens));
    textCell(row,formatTokens(item.reasoning_tokens));
    textCell(row,formatTokens(item.total_tokens));
    textCell(row,item.pricing_known ? formatUsd(item.total_cost_usd) : '—');
    root.append(row);
  }
}

function renderPricing(items) {
  const root = $('#costPricingList');
  root.replaceChildren();
  for (const item of items) {
    const card = document.createElement('div');
    card.className = 'pricing-card';
    const model = document.createElement('strong');
    const rates = document.createElement('span');
    model.textContent = aiModelNames[item.model] || item.model;
    rates.textContent = `вход $${item.input} · кеш $${item.cached_input} · выход $${item.output}`;
    card.append(model,rates);
    root.append(card);
  }
}

async function loadCosts() {
  return withPanelLoading('#costsAdminView', async () => {
    const period = $('#costsPeriod').value;
    const data = await adminFetch(`/api/admin/ai-costs?period=${encodeURIComponent(period)}&limit=100`);
    renderCostSummary(data);
    renderCostChart(data.daily || []);
    renderCostOperations(data.by_operation || []);
    renderCostModels(data.by_model || []);
    renderCostRecent(data.recent || []);
    renderPricing(data.pricing || []);
    decorateFavoriteSources();
    if (activeAdminView === 'favorites') renderFavorites();
    $('#costsNotice').textContent = `${data.notice} Обновлено ${formatDate(data.generated_at)}.`;
  }, 'Считаем расходы…');
}

const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function loadingTarget(target) {
  return typeof target === 'string' ? $(target) : target;
}

function setPanelLoading(target, loading, label = 'Загружаем данные…') {
  const node = loadingTarget(target);
  if (!node) return;
  const current = panelLoadingCounts.get(node) || 0;
  const next = Math.max(0, current + (loading ? 1 : -1));
  panelLoadingCounts.set(node, next);
  if (loading && !node.querySelector(':scope > .admin-panel-loader')) {
    const loader = document.createElement('div');
    loader.className = 'admin-panel-loader';
    loader.setAttribute('role', 'status');
    loader.setAttribute('aria-live', 'polite');
    loader.innerHTML = `<span class="admin-loading-spinner" aria-hidden="true"></span><strong>${escapeHtml(label)}</strong><small>Пожалуйста, подождите</small>`;
    node.append(loader);
  }
  node.classList.toggle('admin-loading', next > 0);
  node.setAttribute('aria-busy', String(next > 0));
  if (!next) node.querySelector(':scope > .admin-panel-loader')?.remove();
}

async function withPanelLoading(target, operation, label = 'Загружаем данные…') {
  setPanelLoading(target, true, label);
  try { return await operation(); }
  finally { setPanelLoading(target, false, label); }
}

function setTopProgress(loading, label = 'Обновляем данные…') {
  const wasActive = topProgressRequests > 0;
  topProgressRequests = Math.max(0, topProgressRequests + (loading ? 1 : -1));
  const progress = $('#adminTopProgress');
  if (!progress) return;
  if (loading && label && !wasActive) $('#adminTopProgressLabel').textContent = label;
  const active = topProgressRequests > 0;
  progress.classList.toggle('hidden', !active);
  progress.setAttribute('aria-busy', String(active));
}

async function withTopProgress(operation, label = 'Обновляем данные…') {
  setTopProgress(true, label);
  try { return await operation; }
  finally { setTopProgress(false); }
}

function adminFetch(path, token = sessionStorage.getItem(TOKEN_KEY), options = {}, retryAttempt = 0) {
  const method = String(options.method || 'GET').toUpperCase();
  if (method !== 'GET' || retryAttempt > 0) {
    return withTopProgress(adminFetchRequest(path, token, options, retryAttempt));
  }
  const requestKey = `${token || ''}:${path}`;
  if (adminGetRequests.has(requestKey)) return adminGetRequests.get(requestKey);
  const request = withTopProgress(adminFetchRequest(path, token, options, retryAttempt))
    .finally(() => adminGetRequests.delete(requestKey));
  adminGetRequests.set(requestKey, request);
  return request;
}

async function adminFetchRequest(path, token, options = {}, retryAttempt = 0) {
  const response = await fetch(path, {
    ...options,
    headers:{
      Authorization:`Bearer ${token || ''}`,
      'Content-Type':'application/json',
      ...(options.headers || {}),
    },
    cache:'no-store',
  });
  const data = await response.json().catch(() => ({}));
  const method = String(options.method || 'GET').toUpperCase();
  if (response.status === 429 && method === 'GET' && retryAttempt < 3) {
    const retryAfterSeconds = Number(response.headers.get('Retry-After') || 0);
    const delay = retryAfterSeconds > 0
      ? Math.min(retryAfterSeconds * 1000, 10000)
      : 1000 * (2 ** retryAttempt);
    await wait(delay);
    return adminFetchRequest(path, token, options, retryAttempt + 1);
  }
  if (!response.ok) {
    const error = new Error(data.detail || `Ошибка сервера: ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

async function adminReportFetch(path, label = 'Готовим отчёт…') {
  setTopProgress(true, label);
  try {
    const startedAt = Date.now();
    let requestPath = path;
    while (Date.now() - startedAt < 120000) {
      const data = await adminFetch(requestPath);
      if (data?.status !== 'building') return data;
      // Keep the top indicator active while the server calculates the report,
      // including the pauses between short polling requests.
      const pollingUrl = new URL(requestPath, window.location.origin);
      pollingUrl.searchParams.delete('refresh');
      requestPath = `${pollingUrl.pathname}${pollingUrl.search}`;
      await wait(Math.max(250, Math.min(Number(data.retry_after_ms) || 750, 2000)));
    }
    throw new Error('Расчёт занимает слишком много времени. Попробуйте обновить отчёт ещё раз.');
  } finally {
    setTopProgress(false);
  }
}

function showManagerStatus(message, error = false) {
  const status = $('#managerFormStatus');
  status.textContent = message;
  status.classList.toggle('error', error);
  status.classList.toggle('hidden', !message);
}

function renderStaff(items) {
  staffItems = items;
  $('#staffCount').textContent = `${items.length} сотрудников`;
  $('#staffList').innerHTML = items.length ? items.map(item => {
    const initial = escapeHtml(String(item.display_name || 'М').trim().charAt(0).toUpperCase() || 'М');
    const telegramLinked = Boolean(item.telegram_id);
    const maxLinked = Boolean(item.max_id);
    const userIds = Array.isArray(item.user_chel_ids) ? item.user_chel_ids : [];
    const roleLabel = item.role === 'doctor' ? 'Врач-специалист' : item.role === 'psychologist' ? 'Психолог' : 'Менеджер';
    const requestTitle = item.role === 'doctor' ? 'Расшифровки и консультации' : item.role === 'psychologist' ? 'Заявки на сессии' : 'Новые обращения';
    const requestHint = item.role === 'doctor' ? 'Новые расшифровки анализов и оплаченные консультации' : item.role === 'psychologist' ? 'Новые заявки на сессии с психологом' : 'Сигнал при каждом новом обращении';
    const messageTitle = item.role === 'doctor' ? 'Сообщения в активных расшифровках' : item.role === 'psychologist' ? 'Сообщения в чатах психолога' : 'Сообщения без ИИ';
    const messageHint = item.role === 'doctor' ? 'Только из чатов, переданных этому врачу' : item.role === 'psychologist' ? 'Только из заявок, переданных психологам' : 'Сигнал, когда пользователь ждёт человека';
    const userIdBlock = userIds.length
      ? userIds.map(chelId => `
          <div class="staff-user-id-row">
            <code title="${escapeHtml(chelId)}">${escapeHtml(chelId)}</code>
          </div>`).join('')
      : '<small>Не найден. Он появится здесь, если сотрудник зарегистрируется в приложении через привязанный Telegram или MAX.</small>';
    return `
    <article class="staff-card ${item.is_active ? '' : 'inactive'}" data-staff-id="${item.id}">
      <header class="staff-card-header">
        <div class="staff-identity">
          <span class="staff-avatar" aria-hidden="true">${initial}</span>
          <div>
            <strong>${escapeHtml(item.display_name)}</strong>
            <small>${roleLabel} · Логин: ${escapeHtml(item.login)} · ID сотрудника: ${item.id}</small>
          </div>
        </div>
        <span class="staff-access-status ${item.is_active ? 'active' : 'disabled'}">${item.is_active ? 'Доступ активен' : 'Доступ отключён'}</span>
      </header>

      <div class="staff-card-content">
        <section class="staff-info-section" aria-label="Мессенджеры">
          <h3>Мессенджеры</h3>
          <div class="staff-channel-row">
            <span class="staff-channel-badge telegram" aria-hidden="true">TG</span>
            <div><strong>Telegram</strong><small>${escapeHtml(item.telegram_id || 'Не привязан')}</small></div>
            <button class="staff-inline-action" data-staff-action="telegram-link" type="button">${telegramLinked ? 'Перепривязать' : 'Привязать'}</button>
          </div>
          <div class="staff-channel-row">
            <span class="staff-channel-badge max" aria-hidden="true">MAX</span>
            <div><strong>MAX</strong><small>${escapeHtml(item.max_id || 'Не привязан')}</small></div>
            <button class="staff-inline-action" data-staff-action="max-link" type="button">${maxLinked ? 'Перепривязать' : 'Привязать'}</button>
          </div>
          <button class="staff-text-action" data-staff-action="messenger-ids" type="button">Изменить ID вручную</button>
          <div class="staff-user-id">
            <h4>chel_id для тестирования анкеты</h4>
            ${userIdBlock}
          </div>
        </section>

        <section class="staff-info-section" aria-label="Уведомления">
          <h3>Уведомления</h3>
          <div class="staff-setting-row">
            <div><strong>${requestTitle}</strong><small>${requestHint}</small></div>
            <button class="staff-switch ${item.notify_new_requests ? 'is-on' : ''}" data-staff-action="requests" aria-pressed="${item.notify_new_requests}" type="button">${item.notify_new_requests ? 'Включены' : 'Выключены'}</button>
          </div>
          <div class="staff-setting-row">
            <div><strong>${messageTitle}</strong><small>${messageHint}</small></div>
            <button class="staff-switch ${item.notify_new_messages ? 'is-on' : ''}" data-staff-action="messages" aria-pressed="${item.notify_new_messages}" type="button">${item.notify_new_messages ? 'Включены' : 'Выключены'}</button>
          </div>
          ${item.role === 'psychologist' ? `<div class="staff-setting-row">
            <div><strong>Успешные оплаты сессий</strong><small>Уведомление приходит в привязанный Telegram или MAX после подтверждения ЮKassa</small></div>
            <button class="staff-switch ${item.notify_successful_payments ? 'is-on' : ''}" data-staff-action="payments" aria-pressed="${item.notify_successful_payments}" type="button">${item.notify_successful_payments ? 'Включены' : 'Выключены'}</button>
          </div>` : ''}
          <p class="staff-last-login">Последний вход: <strong>${escapeHtml(formatDate(item.last_login_at))}</strong></p>
        </section>
      </div>

      <footer class="staff-card-actions">
        <div class="staff-main-actions">
          <button class="reset-password" data-staff-action="name" type="button">Изменить имя</button>
          <button class="reset-password" data-staff-action="role" type="button">Изменить роль</button>
          <button class="reset-password" data-staff-action="password" type="button">Новый пароль</button>
        </div>
        <div class="staff-danger-actions">
          <button class="toggle-staff" data-staff-action="toggle" data-active="${item.is_active}" type="button">${item.is_active ? 'Отключить' : 'Включить'}</button>
          <button class="delete-staff" data-staff-action="delete" type="button">Удалить</button>
        </div>
      </footer>
    </article>`;
  }).join('') : '<p class="form-error">Сотрудники ещё не созданы</p>';
}

function updateStaffNotificationLabels() {
  const role = $('#staffRole')?.value;
  const doctor = role === 'doctor';
  const psychologist = role === 'psychologist';
  const requests = $('#staffNotifyRequestsLabel');
  const messages = $('#staffNotifyMessagesLabel');
  const payments = $('#staffNotifyPaymentsOption');
  if (requests) requests.textContent = doctor
    ? 'О расшифровках и оплаченных консультациях'
    : psychologist ? 'О новых заявках на сессии' : 'О новых обращениях';
  if (messages) messages.textContent = doctor
    ? 'О сообщениях в активных расшифровках'
    : psychologist ? 'О сообщениях в чатах психолога' : 'О сообщениях, когда ИИ выключен';
  payments?.classList.toggle('hidden', !psychologist);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;',
  }[char]));
}

async function loadStaff() {
  const panel = $('#staffList')?.closest('.panel');
  return withPanelLoading(panel, async () => {
    renderStaff(await adminFetch('/api/admin/managers'));
  }, 'Загружаем сотрудников…');
}

async function loadIkp() {
  const data = await adminFetch('/api/admin/ikp');
  const summary = data.summary || {};
  $('#ikpGeneratedAt').textContent = `Обновлено ${formatDate(data.generated_at)}`;
  $('#ikpSummary').innerHTML = [
    ['Ссылки',summary.links || 0],['Переходы',summary.visits || 0],
    ['Пользователи',summary.users || 0],['Использовали сервис',summary.active_users || 0],
  ].map(([label,value]) => `<article><strong>${Number(value).toLocaleString('ru-RU')}</strong><span>${label}</span></article>`).join('');
  $('#ikpLinkCount').textContent = `${(data.links || []).length} ссылок`;
  $('#ikpLinksTable').innerHTML = (data.links || []).map(item => `<tr><td><strong>${escapeHtml(item.company || 'Без названия')}</strong></td><td>${escapeHtml(item.inn || '—')}</td><td>${item.visit_count}</td><td>${item.users}</td><td>${item.conversations} диалогов · ${item.messages} сообщений</td><td>${escapeHtml(formatDate(item.last_accessed_at))}</td></tr>`).join('') || '<tr><td colspan="6">Ссылки ещё не создавались</td></tr>';
  $('#ikpUserCount').textContent = `${(data.users || []).length} записей`;
  $('#ikpUsersTable').innerHTML = (data.users || []).map(item => `<tr><td><strong>${escapeHtml(item.company || 'Без названия')}</strong><small>${escapeHtml(item.inn || '')}</small></td><td><code>${escapeHtml(item.chel_id)}</code></td><td>${item.visit_count}</td><td>${escapeHtml(statusNames[item.onboarding_status] || item.onboarding_status)}</td><td>${item.conversations}</td><td>${item.messages}</td><td>${escapeHtml(formatDate(item.last_seen_at))}</td></tr>`).join('') || '<tr><td colspan="7">Переходов пока нет</td></tr>';
}

function scheduleMetricCard(label, value, note = '') {
  return `<article><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong>${note ? `<small>${escapeHtml(note)}</small>` : ''}</article>`;
}

function scheduleMonthLocative(value) {
  const names = ['январе','феврале','марте','апреле','мае','июне','июле','августе','сентябре','октябре','ноябре','декабре'];
  const match = String(value || '').match(/^(\d{4})-(\d{2})$/);
  if (!match) return 'выбранном месяце';
  return `${names[Number(match[2]) - 1]} ${match[1]}`;
}

function scheduleMetricGroup(title, items) {
  return `<section class="schedule-revenue-metric-group"><h3>${escapeHtml(title)}</h3><div class="schedule-revenue-group-cards">${items.map(item => scheduleMetricCard(...item)).join('')}</div></section>`;
}

function salesDynamicsBucketLabel(key, granularity) {
  const parts = String(key || '').split('-').map(Number);
  if (granularity === 'month') {
    const names = ['янв','фев','мар','апр','май','июн','июл','авг','сен','окт','ноя','дек'];
    return `${names[(parts[1] || 1) - 1]} ${String(parts[0] || '').slice(-2)}`;
  }
  const label = `${String(parts[2] || '').padStart(2,'0')}.${String(parts[1] || '').padStart(2,'0')}`;
  return granularity === 'week' ? `с ${label}` : label;
}

function renderSalesDynamics(data = {}) {
  const root = $('#salesDynamicsChart');
  const items = data.buckets || [];
  const granularity = data.granularity || 'day';
  const maximum = Math.max(1,...items.flatMap(item => [
    Number(item.online_sales || 0),
    Number(item.offline_sales || 0),
    Number(item.checkup_selections || 0),
  ]));
  root.style.setProperty('--sales-buckets',Math.max(1,items.length));
  root.innerHTML = items.map(item => {
    const values = [
      ['online',Number(item.online_sales || 0),'Онлайн-продажи'],
      ['offline',Number(item.offline_sales || 0),'Подтверждённые офлайн-продажи · получили результаты'],
      ['selections',Number(item.checkup_selections || 0),'Выбрали чекапы'],
    ];
    const bars = values.map(([kind,value,title]) => `<i class="${kind}" style="height:${value ? Math.max(4,value / maximum * 100) : 1}%" title="${escapeHtml(title)}: ${value.toLocaleString('ru-RU')}"><b>${value.toLocaleString('ru-RU')}</b></i>`).join('');
    return `<div class="sales-dynamics-bucket"><div class="sales-dynamics-bars">${bars}</div><small>${escapeHtml(salesDynamicsBucketLabel(item.key,granularity))}</small></div>`;
  }).join('');
  const summary = data.summary || {};
  const paymentCountLabel = value => {
    const count = Number(value || 0);
    const mod100 = count % 100;
    const mod10 = count % 10;
    const noun = mod100 >= 11 && mod100 <= 14
      ? 'оплат'
      : mod10 === 1 ? 'оплата' : mod10 >= 2 && mod10 <= 4 ? 'оплаты' : 'оплат';
    return `${count.toLocaleString('ru-RU')} ${noun}`;
  };
  const paymentRevenueLabel = value => `${(Number(value || 0) / 100).toLocaleString('ru-RU',{maximumFractionDigits:2})} ₽`;
  $('#salesDynamicsOnlineCount').textContent = paymentCountLabel(summary.online_sales);
  $('#salesDynamicsOnlineRevenue').textContent = paymentRevenueLabel(summary.online_revenue_kopecks);
  $('#salesDynamicsRopCount').textContent = paymentCountLabel(summary.rop_online_sales);
  $('#salesDynamicsRopRevenue').textContent = paymentRevenueLabel(summary.rop_online_revenue_kopecks);
  $('#salesDynamicsRopUsers').textContent = Number(summary.rop_users_total || 0).toLocaleString('ru-RU');
  $('#salesDynamicsNote').textContent = [
    `Выбрали чекапы: ${Number(summary.checkup_selections || 0).toLocaleString('ru-RU')}`,
    `онлайн-продажи: ${Number(summary.online_sales || 0).toLocaleString('ru-RU')}`,
    `из них по ссылке РОПа: ${Number(summary.rop_online_sales || 0).toLocaleString('ru-RU')}`,
    `подтверждённые офлайн-продажи (получили результаты): ${Number(summary.offline_sales || 0).toLocaleString('ru-RU')}`,
  ].join(' · ');
}

async function loadSalesDynamics() {
  const panel = $('.sales-dynamics-panel');
  return withPanelLoading(panel, async () => {
    const granularity = $('#salesDynamicsGranularity').value || 'day';
    renderSalesDynamics(await adminFetch(`/api/admin/sales-dynamics?granularity=${encodeURIComponent(granularity)}`));
  }, 'Строим динамику продаж…');
}

function renderScheduleRevenue(data = {}) {
  const sheets = data.sheets || [];
  const report = data.report;
  const select = $('#scheduleRevenueSheet');
  const previous = select.value;
  select.innerHTML = sheets.map(item => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.title)}${item.month ? ` · ${escapeHtml(item.month)}` : ''}</option>`).join('');
  if (previous && sheets.some(item => item.id === previous)) select.value = previous;
  else if (report?.sheet?.id) select.value = report.sheet.id;
  select.disabled = !sheets.length;
  $('#scheduleRevenueApply').disabled = !sheets.length;
  if (!report) {
    $('#scheduleRevenueGeneratedAt').textContent = '';
    $('#scheduleRevenueDiagnostics').textContent = 'В ЧеловекГрафик не найдено доступных листов.';
    $('#scheduleRevenueAttendanceSummary').innerHTML = '';
    $('#scheduleRevenueMoneySummary').innerHTML = '';
    $('#scheduleRevenueManagersTable').innerHTML = '<tr><td colspan="10">Нет данных</td></tr>';
    $('#scheduleRevenueCompaniesTable').innerHTML = '<tr><td colspan="10">Нет данных</td></tr>';
    return;
  }
  const summary = report.summary || {};
  const diagnostics = report.diagnostics || {};
  const monthLabel = scheduleMonthLocative(report.month);
  $('#scheduleRevenueGeneratedAt').textContent = `Обновлено ${formatDate(report.generated_at)}`;
  $('#scheduleRevenueDiagnostics').textContent = [
    `Лист: ${report.sheet?.title || report.month}`,
    `строк получено: ${diagnostics.rows_total || 0}`,
    `согласовано: ${diagnostics.rows_approved || 0}`,
    `не согласовано и исключено: ${diagnostics.rows_unapproved || 0}`,
    diagnostics.rows_missing_agreement ? `без значения «Согласовано»: ${diagnostics.rows_missing_agreement}` : '',
    diagnostics.rows_missing_inn ? `без корректного ИНН: ${diagnostics.rows_missing_inn}` : '',
    diagnostics.rows_missing_people ? `без количества людей: ${diagnostics.rows_missing_people}` : '',
  ].filter(Boolean).join(' · ');
  $('#scheduleRevenueAttendanceSummary').innerHTML = [
    ['Должны прийти',summary.planned_people || 0,'человек по согласованному графику'],
    [`Всего ИНН в ${monthLabel}`,summary.approved_inns || 0,'уникальные согласованные ИНН'],
    [`Пришли всего в ${monthLabel}`,summary.arrived_people || 0,'новые пользователи выбранного месяца'],
    ['Выполнение плана',`${Number(summary.attendance_conversion || 0).toLocaleString('ru-RU')}%`,'явка'],
    [`Неактивированные ИНН в ${monthLabel}`,summary.inactive_approved_inns || 0,'нет пользователей в выбранном месяце'],
  ].map(item => scheduleMetricCard(...item)).join('');
  $('#scheduleRevenueMoneySummary').innerHTML = [
    scheduleMetricGroup('Заявки', [
      ['Заявок',summary.applications || 0,`конверсия ${Number(summary.application_conversion || 0).toLocaleString('ru-RU')}%`],
      ['Средний чек заявок',formatRublesFromKopecks(summary.average_application_value_kopecks),'по актуальному прайсу'],
      ['Сумма по заявкам',formatRublesFromKopecks(summary.application_value_kopecks),'по актуальному прайсу'],
    ]),
    scheduleMetricGroup('Онлайн-оплата', [
      ['Онлайн',summary.online_payers || 0,`конверсия ${Number(summary.online_payment_conversion || 0).toLocaleString('ru-RU')}% от заявок`],
      ['Онлайн-выручка',formatRublesFromKopecks(summary.online_revenue_kopecks),'только успешные платежи'],
    ]),
    scheduleMetricGroup('Утраченный потенциал', [
      ['Утраченные заявки',Number(summary.expected_lost_applications || 0).toLocaleString('ru-RU'),'оценка из-за неявки'],
      ['Утраченный потенциал',formatRublesFromKopecks(summary.lost_revenue_kopecks),'по фактической конверсии'],
    ]),
  ].join('');
  const managers = report.managers || [];
  $('#scheduleRevenueManagersCount').textContent = `${managers.length} менеджеров`;
  $('#scheduleRevenueManagersTable').innerHTML = managers.map(item => `<tr><td><strong>${escapeHtml(item.manager)}</strong></td><td>${item.approved_inns}</td><td>${item.planned_people}</td><td>${item.arrived_people}</td><td>${Number(item.attendance_conversion || 0).toLocaleString('ru-RU')}%</td><td>${item.applications}</td><td>${Number(item.application_conversion || 0).toLocaleString('ru-RU')}%</td><td>${item.online_payers}</td><td>${escapeHtml(formatRublesFromKopecks(item.online_revenue_kopecks))}</td><td><strong>${escapeHtml(formatRublesFromKopecks(item.lost_revenue_kopecks))}</strong></td></tr>`).join('') || '<tr><td colspan="10">Согласованных строк нет</td></tr>';
  const companies = report.companies || [];
  $('#scheduleRevenueCompaniesCount').textContent = `${companies.length} предприятий`;
  $('#scheduleRevenueCompaniesTable').innerHTML = companies.map(item => {
    const schedule = [item.dates?.join(', '), item.brigades?.join(', ')].filter(Boolean).join(' · ') || '—';
    return `<tr><td>${escapeHtml(item.manager)}</td><td><strong>${escapeHtml(item.organization_name || 'Без названия')}</strong></td><td>${escapeHtml(item.inn)}</td><td>${escapeHtml(schedule)}</td><td>${item.planned_people}</td><td>${item.arrived_people}</td><td>${item.applications}</td><td>${escapeHtml(formatRublesFromKopecks(item.application_value_kopecks))}</td><td>${item.online_payers}</td><td><strong>${escapeHtml(formatRublesFromKopecks(item.lost_revenue_kopecks))}</strong></td></tr>`;
  }).join('') || '<tr><td colspan="10">Согласованных предприятий нет</td></tr>';
}

async function loadScheduleRevenue() {
  const panel = $('#scheduleRevenueAdminView');
  return withPanelLoading(panel, async () => {
    const sheetId = $('#scheduleRevenueSheet').value;
    const query = sheetId ? `?sheet_id=${encodeURIComponent(sheetId)}` : '';
    renderScheduleRevenue(await adminFetch(`/api/admin/schedule-revenue${query}`));
  }, 'Сверяем график, заявки и оплаты…');
}

async function loadScheduleRevenueView() {
  await Promise.all([loadSalesDynamics(),loadScheduleRevenue()]);
}

async function deleteUserData(event) {
  event.preventDefault();
  const chelId = $('#userDataCleanupId').value.trim();
  const status = $('#userDataCleanupStatus');
  if (!/^chel_[A-Za-z0-9_-]{8,64}$/.test(chelId)) {
    status.textContent = 'Укажите корректный chel_id пользователя.';
    status.classList.add('error');
    status.classList.remove('hidden');
    return;
  }
  const confirmation = window.prompt(
    `Это действие нельзя отменить. Для полного удаления данных повторите ID пользователя:\n\n${chelId}`,
  );
  if (confirmation === null) return;
  if (confirmation.trim() !== chelId) {
    status.textContent = 'Удаление отменено: введённый ID не совпадает.';
    status.classList.add('error');
    status.classList.remove('hidden');
    return;
  }
  const button = $('#deleteUserDataButton');
  button.disabled = true;
  status.classList.add('hidden');
  try {
    const result = await adminFetch('/api/admin/users/delete-data', undefined, {
      method:'POST',
      headers:{'X-Consilium-Action':'delete-user-data'},
      body:JSON.stringify({chel_id:chelId,confirmation:chelId}),
    });
    $('#userDataCleanupForm').reset();
    status.textContent = `Все данные ${result.chel_id} удалены. Пользователь сможет пройти регистрацию и анкету заново.`;
    status.classList.remove('error','hidden');
    await loadDashboard();
  } catch (error) {
    status.textContent = error.message;
    status.classList.add('error');
    status.classList.remove('hidden');
  } finally {
    button.disabled = false;
  }
}

function showExaminationStatus(message, error = false) {
  const status = $('#examinationFormStatus');
  status.textContent = message;
  status.classList.toggle('error', error);
  status.classList.toggle('hidden', !message);
}

function resetExaminationForm() {
  $('#examinationForm').reset();
  $('#examinationId').value = '';
  $('#examinationFormTitle').textContent = 'Добавить обследование';
  $('#saveExaminationButton').textContent = 'Добавить обследование';
  $('#cancelExaminationEdit').classList.add('hidden');
}

function adminExaminationPrices(item) {
  const parts = [];
  if (Number(item.competitor_price || 0) > 0) {
    parts.push(`У конкурентов: ${Number(item.competitor_price).toLocaleString('ru-RU')} ₽`);
  }
  if (Number(item.price_without_discount || 0) > 0) {
    parts.push(`Без скидки: ${Number(item.price_without_discount).toLocaleString('ru-RU')} ₽`);
  }
  parts.push(`С учётом скидки (фактическая): ${Number(item.price || 0).toLocaleString('ru-RU')} ₽`);
  return parts.map(part => `<span>${escapeHtml(part)}</span>`).join('');
}

function examinationPriceSettingEnabled(item, key) {
  return item[key] !== 0 && item[key] !== false;
}

function adminExaminationLabels(item) {
  const settings = [
    [item.competitor_label || 'У конкурентов', examinationPriceSettingEnabled(item, 'show_competitor_price')],
    [item.retail_price_label || 'Розничная цена', examinationPriceSettingEnabled(item, 'show_retail_price')],
    [item.discount_price_label || 'С учётом вашей скидки', examinationPriceSettingEnabled(item, 'show_discount_price')],
  ];
  return settings.map(([label, visible]) => `${label}${visible ? '' : ' (скрыто)'}`).join(' · ');
}

function renderExaminations(items) {
  examinationItems = items;
  $('#examinationsCount').textContent = `${items.length} позиций`;
  $('#examinationList').innerHTML = items.length ? items.map(item => `
    <article class="examination-admin-card" data-examination-id="${escapeHtml(item.id)}">
      <div class="examination-card-heading">
        <strong>${escapeHtml(item.name)}</strong>
        <div class="examination-admin-prices">${adminExaminationPrices(item)}</div>
      </div>
      <p>${escapeHtml(item.description)}</p>
      <small><b>Название для Bitrix:</b> ${escapeHtml(item.default_name || item.name)}</small>
      <small><b>Состав:</b> ${escapeHtml(item.includes || 'Не указан')}</small>
      <small><b>Подписи цен:</b> ${escapeHtml(adminExaminationLabels(item))}</small>
      <div class="examination-card-actions">
        <button type="button" class="edit-examination" data-examination-action="edit">Изменить</button>
        <button type="button" class="delete-examination" data-examination-action="delete">Удалить</button>
      </div>
    </article>`).join('') : '<p class="form-error">В каталоге пока нет обследований</p>';
}

async function loadExaminations() {
  const panel = $('#examinationList')?.closest('.panel');
  return withPanelLoading(panel, async () => {
    renderExaminations(await adminFetch('/api/admin/examinations'));
  }, 'Загружаем обследования…');
}

const analyticsEventNames = {
  registration_completed:'Регистрация завершена', appearance_completed:'Размер текста выбран',
  questionnaire_started:'Вход в анкету', questionnaire_completed:'Выход из анкеты',
  examinations_offer_viewed:'Предложение обследований', examinations_opened:'Список обследований открыт',
  examinations_selection_completed:'Выбор обследований завершён', examination_selection_confirmed:'Обследование подтверждено', onboarding_completed:'Старт завершён',
  not_medical_exam_selected:'Выбран путь без медосмотра', not_medical_exam_returned:'Возврат к вводу ИНН', not_medical_exam_services_offered:'Продолжение к дополнительным услугам',
  capabilities_viewed:'Возможности показаны', chat_opened:'Чат открыт', first_message_sent:'Первое сообщение',
  human_requested:'Запрошен человек', api_error:'Ошибка API', javascript_error:'Ошибка браузера',
};

function fillAnalyticsSelect(selector, values, emptyLabel) {
  const select = $(selector);
  const current = select.value;
  select.replaceChildren(new Option(emptyLabel,''), ...values.map(value => new Option(
    selector.toLowerCase().includes('device') ? (deviceNames[value] || value)
      : selector.toLowerCase().includes('method') ? (registrationNames[value] || value)
      : value,
    value,
  )));
  if ([...select.options].some(option => option.value === current)) select.value = current;
}

function renderAnalyticsFunnel(items = []) {
  const funnel = $('#analyticsFunnel');
  funnel.replaceChildren();
  const fromPrevious = analyticsFunnelMode === 'previous';
  $('#funnelFromStart').classList.toggle('active', !fromPrevious);
  $('#funnelFromPrevious').classList.toggle('active', fromPrevious);
  $('#funnelFromStart').setAttribute('aria-selected', String(!fromPrevious));
  $('#funnelFromPrevious').setAttribute('aria-selected', String(fromPrevious));
  for (const item of items) {
    const percent = fromPrevious ? item.from_previous : item.from_start;
    const stage = document.createElement('section'); stage.className = 'funnel-stage';
    const expandable = Boolean(item.details?.length);
    const row = document.createElement(expandable ? 'button' : 'div'); row.className = `funnel-row${expandable ? ' funnel-row-button' : ''}`;
    if (expandable) row.type = 'button';
    const label = document.createElement('span'); label.className = 'funnel-label'; label.textContent = item.label;
    if (expandable) {
      const chevron = document.createElement('i'); chevron.className = 'funnel-chevron'; chevron.textContent = '⌄'; label.append(chevron);
      row.setAttribute('aria-expanded', String(expandedFunnelRows.has(item.event_name)));
    }
    const progress = document.createElement('div'); progress.className = 'progress';
    const bar = document.createElement('i'); bar.style.width = `${Math.max(0,percent || 0)}%`; progress.append(bar);
    const users = document.createElement('b'); users.textContent = Number(item.users || 0).toLocaleString('ru-RU');
    const conversion = document.createElement('small'); conversion.className = 'funnel-conversion';
    conversion.textContent = `${percent || 0}% ${fromPrevious ? 'от предыдущего' : 'от начала'}`;
    const dropoff = document.createElement('small'); dropoff.className = 'dropoff'; dropoff.textContent = item.dropoff ? `−${item.dropoff}` : '—';
    row.append(label,progress,users,conversion,dropoff); stage.append(row);
    if (expandable) {
      const details = document.createElement('div'); details.className = 'funnel-breakdown';
      details.classList.toggle('hidden', !expandedFunnelRows.has(item.event_name));
      const max = Math.max(1,...item.details.map(detail => Number(detail.users || 0)));
      for (const detail of item.details) {
        const detailRow = document.createElement('div'); detailRow.className = 'funnel-breakdown-row';
        const detailLabel = document.createElement('span'); detailLabel.textContent = detail.label;
        const detailProgress = document.createElement('div'); detailProgress.className = 'progress';
        const detailBar = document.createElement('i'); detailBar.style.width = `${Number(detail.users || 0) / max * 100}%`; detailProgress.append(detailBar);
        const detailUsers = document.createElement('b'); detailUsers.textContent = Number(detail.users || 0).toLocaleString('ru-RU'); detailUsers.title = 'Уникальные пользователи';
        const detailEvents = document.createElement('small'); detailEvents.textContent = `${Number(detail.events || 0).toLocaleString('ru-RU')} нажатий`;
        detailRow.append(detailLabel,detailProgress,detailUsers,detailEvents); details.append(detailRow);
      }
      row.addEventListener('click', () => {
        if (expandedFunnelRows.has(item.event_name)) expandedFunnelRows.delete(item.event_name);
        else expandedFunnelRows.add(item.event_name);
        const open = expandedFunnelRows.has(item.event_name);
        row.setAttribute('aria-expanded', String(open)); details.classList.toggle('hidden', !open);
      });
      stage.append(details);
    }
    funnel.append(stage);
  }
}

function renderExaminationAnalytics(items = [], summary = {}) {
  const root = $('#analyticsExaminations');
  const summaryNode = $('#analyticsExaminationsSummary');
  root.replaceChildren();
  summaryNode.textContent = [
    `${Number(summary.users_with_selection || 0).toLocaleString('ru-RU')} пользователей выбрали`,
    `${Number(summary.selected_items || 0).toLocaleString('ru-RU')} позиций`,
  ].join(' · ');
  if (!items.length) {
    const empty = document.createElement('p');
    empty.className = 'form-error';
    empty.textContent = 'Пока нет подтверждённых выборов обследований за этот период';
    root.append(empty);
    return;
  }
  const max = Math.max(1, ...items.map(item => Number(item.users || 0)));
  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'examination-popularity-row';
    const heading = document.createElement('div');
    heading.className = 'examination-popularity-heading';
    const label = document.createElement('strong');
    label.textContent = item.label || item.exam_id || 'Обследование';
    const count = document.createElement('b');
    count.textContent = `${Number(item.users || 0).toLocaleString('ru-RU')} чел.`;
    heading.append(label, count);
    const track = document.createElement('div');
    track.className = 'examination-popularity-track';
    const bar = document.createElement('i');
    bar.style.width = `${Number(item.users || 0) / max * 100}%`;
    track.append(bar);
    const details = document.createElement('div');
    details.className = 'examination-popularity-details';
    details.textContent = `${Number(item.percent_of_selectors || 0).toLocaleString('ru-RU')}% среди выбравших обследования · ${Number(item.percent_of_completed || 0).toLocaleString('ru-RU')}% среди завершивших этап`;
    row.append(heading, track, details);
    root.append(row);
  }
}

function renderManagerAttribution(data = {}) {
  const root = $('#managerAttributionTable');
  const summary = $('#managerAttributionSummary');
  const items = data.managers || [];
  root.replaceChildren();
  summary.textContent = [
    `${Number(data.attributed_users || 0).toLocaleString('ru-RU')} с меткой`,
    `${Number(data.attributed_percent || 0).toLocaleString('ru-RU')}% от всех`,
  ].join(' · ');
  if (!items.length) {
    emptyTable(root,5);
    return;
  }
  for (const item of items) {
    const row = document.createElement('tr');
    const managerName = item.manager_name || item.from_manager || '—';
    const managerLabel = item.from_manager && item.from_manager !== managerName
      ? `${managerName} (${item.from_manager})`
      : managerName;
    textCell(row,managerLabel);
    textCell(row,Number(item.users || 0).toLocaleString('ru-RU'));
    textCell(row,`${Number(item.percent_of_all || 0).toLocaleString('ru-RU')}%`);
    textCell(row,Number(item.users_with_examinations || 0).toLocaleString('ru-RU'));
    textCell(row,`${Number(item.examination_conversion || 0).toLocaleString('ru-RU')}%`);
    root.append(row);
  }
}

function formatRublesFromKopecks(value) {
  return `${(Number(value || 0) / 100).toLocaleString('ru-RU', {minimumFractionDigits:0, maximumFractionDigits:2})} ₽`;
}

function renderServiceResultAnalytics(data = {}) {
  $('#serviceResultsSummary').textContent = `${Number(data.users || 0).toLocaleString('ru-RU')} пользователей`;
  const root = $('#serviceResultsGroups');
  root.replaceChildren();
  for (const item of data.groups || []) {
    const card = document.createElement('article');
    card.className = 'service-results-group';
    const count = document.createElement('strong');
    count.textContent = Number(item.users || 0).toLocaleString('ru-RU');
    const label = document.createElement('b');
    label.textContent = item.label || item.key || '';
    const share = document.createElement('em');
    share.textContent = `${Number(item.percent || 0).toLocaleString('ru-RU')}% от этих пользователей`;
    const amount = document.createElement('span');
    amount.className = 'service-results-amount';
    amount.textContent = `${item.amount_kind === 'estimated' ? 'Оценка по PDF' : 'По актуальному прайсу'}: ${Number(item.estimated_amount || 0).toLocaleString('ru-RU')} ₽`;
    const coverage = document.createElement('small');
    coverage.className = 'service-results-coverage';
    const pricedUsers = Number(item.priced_users || 0);
    const unpricedUsers = Number(item.unpriced_users || 0);
    coverage.textContent = item.amount_kind === 'estimated'
      ? `Распознано: ${pricedUsers} из ${Number(item.users || 0)}${pricedUsers ? ` · уверенность ${Number(item.average_confidence || 0).toLocaleString('ru-RU')}%` : ''}${Number(item.ocr_users || 0) ? ` · OCR: ${Number(item.ocr_users).toLocaleString('ru-RU')}` : ''}${unpricedUsers ? ' · остальные документы ещё обрабатываются или не распознаны' : ''}`
      : `Рассчитано заявок: ${pricedUsers} из ${Number(item.users || 0)}${unpricedUsers ? ' · для части старых заявок состав не сохранился' : ''}`;
    const description = document.createElement('small');
    description.textContent = item.description || '';
    card.append(count, label, share, amount, coverage, description);
    const breakdownItems = Array.isArray(item.breakdown) ? item.breakdown : [];
    if (breakdownItems.length) {
      const details = document.createElement('details');
      details.className = 'service-results-breakdown';
      const summary = document.createElement('summary');
      summary.textContent = 'Показать детализацию';
      details.append(summary);
      for (const breakdown of breakdownItems) {
        const row = document.createElement('span');
        const title = document.createElement('b');
        title.textContent = breakdown.label || breakdown.exam_id || 'Чек-ап';
        const users = document.createElement('small');
        users.textContent = `${Number(breakdown.users || 0).toLocaleString('ru-RU')} чел. × ${Number(breakdown.price || 0).toLocaleString('ru-RU')} ₽`;
        const value = document.createElement('strong');
        value.textContent = `${Number(breakdown.amount || 0).toLocaleString('ru-RU')} ₽`;
        row.append(title, users, value);
        details.append(row);
      }
      card.append(details);
    }
    root.append(card);
  }
  if (!(data.groups || []).length) root.textContent = 'Пока нет данных';
}

function renderPaymentAnalytics(payments = {}) {
  const summary = payments.summary || {};
  const root = $('#paymentAnalyticsSummary');
  document.querySelectorAll('.payment-test-note').forEach(node => node.remove());
  root.innerHTML = [
    ['Попытки онлайн',summary.attempts || 0,'все созданные заказы'],
    ['Успешные оплаты',summary.succeeded || 0,`${Number(summary.conversion || 0).toLocaleString('ru-RU')}% пользователей оплатили`],
    ['Выручка',formatRublesFromKopecks(summary.revenue_kopecks),'без тестовых платежей'],
    ['Ожидают',summary.pending || 0,'создаются или обрабатываются'],
    ['Неуспешные',summary.unsuccessful || 0,'отменены, прерваны или с ошибкой'],
    ['На медосмотре',summary.at_exam_users || 0,'выбрали оплату при прохождении'],
  ].map(([label,value,note]) => `<article><span>${escapeHtml(String(label))}</span><strong>${typeof value === 'number' ? value.toLocaleString('ru-RU') : escapeHtml(String(value))}</strong><small>${escapeHtml(String(note))}</small></article>`).join('');
  if (Number(summary.test_attempts || 0)) {
    root.insertAdjacentHTML('afterend', `<p class="payment-test-note">Тестовых попыток за период: <b>${Number(summary.test_attempts).toLocaleString('ru-RU')}</b>. Они показаны в статусах, но исключены из выручки.</p>`);
  }
  $('#consultationPaymentSummary').innerHTML = [
    ['Попытки',summary.consultation_attempts || 0,'созданные оплаты консультаций'],
    ['Оплачено',summary.consultations_succeeded || 0,'подтверждено ЮKassa'],
    ['Выручка',formatRublesFromKopecks(summary.consultation_revenue_kopecks),'без тестовых платежей'],
  ].map(([label,value,note]) => `<article><span>${escapeHtml(String(label))}</span><strong>${typeof value === 'number' ? value.toLocaleString('ru-RU') : escapeHtml(String(value))}</strong><small>${escapeHtml(String(note))}</small></article>`).join('');
  renderDistribution('#paymentStatusDistribution',payments.statuses || [],'label','orders');
  renderDistribution('#paymentTypesDistribution',payments.types || [],'label','orders');
  renderDistribution('#paymentItemsDistribution',payments.items || [],'label','purchases');
  const recent = $('#paymentRecentTable');
  recent.replaceChildren();
  for (const item of payments.recent || []) {
    const row = document.createElement('tr');
    textCell(row,formatDate(item.created_at));
    const orderType = item.order_type === 'consultation' ? 'консультация' : 'обследования';
    textCell(row,`${String(item.id || '').slice(-8).toUpperCase()} · ${orderType}${item.test ? ' · тест' : ''}`);
    textCell(row,item.chel_id || '—',item.chel_id || '');
    statusCell(row,item.status);
    textCell(row,formatRublesFromKopecks(item.amount_kopecks));
    recent.append(row);
  }
  if (!(payments.recent || []).length) {
    const row = document.createElement('tr');
    const cell = document.createElement('td'); cell.colSpan = 5; cell.textContent = 'За выбранный период платежей нет';
    row.append(cell); recent.append(row);
  }
}

function renderAnalytics(data) {
  latestAnalyticsData = data;
  const summary = $('#analyticsSummary');
  summary.replaceChildren();
  for (const [index,[label,value,note]] of [
    ['Новые пользователи',data.summary.new_users,'первый вход · без мастер-классов'],
    ['Завершили регистрацию',data.summary.users,'выбрали способ входа'],
    ['Посетители',data.summary.visitors,'включая экран входа'],
    ['Сессии',data.summary.sessions,'визиты в сервис'],
    ['События',data.summary.events,'технические действия'],
  ].entries()) {
    const card = document.createElement('article'); card.className = 'analytics-metric';
    card.dataset.favoriteId = `analytics-summary-${index}`;
    card.dataset.favoriteTitle = label;
    card.dataset.favoriteView = 'analytics';
    const title = document.createElement('span'); title.textContent = label;
    const number = document.createElement('strong'); number.textContent = Number(value || 0).toLocaleString('ru-RU');
    const helper = document.createElement('small'); helper.textContent = note;
    card.append(title,number,helper); summary.append(card);
  }

  renderAnalyticsFunnel(data.funnel || []);

  const daily = $('#analyticsDaily'); daily.replaceChildren();
  const maxDaily = Math.max(1,...(data.daily || []).map(item => Number(item.users || 0)));
  for (const item of data.daily || []) {
    const day = document.createElement('div'); day.className = 'analytics-day';
    const bar = document.createElement('i'); bar.style.height = `${Math.max(2,Number(item.users || 0)/maxDaily*100)}%`; bar.title = `${item.users} пользователей`;
    const label = document.createElement('small'); label.textContent = formatDate(`${item.date}T00:00:00Z`,true);
    day.append(bar,label); daily.append(day);
  }
  if (!(data.daily || []).length) daily.textContent = 'Пока нет данных';
  renderDistribution('#analyticsDevices',data.devices || [],'label','users',deviceNames);
  renderDistribution('#analyticsRegistrations',data.registrations || [],'label','users',registrationNames);
  renderDistribution('#analyticsSources',data.sources || [],'label','users');
  renderManagerAttribution(data.manager_attribution || {});
  renderExaminationAnalytics(data.examinations || [], data.examination_summary || {});
  renderPaymentAnalytics(data.payments || {});

  const drivingTime = data.driving_time || {};
  const drivingAnswers = drivingTime.answers || [];
  $('#drivingTimeAnswered').textContent = `${Number(drivingTime.answered_users || 0).toLocaleString('ru-RU')} ответов`;
  const drivingRoot = $('#drivingTimeDistribution');
  drivingRoot.replaceChildren();
  const maxDriving = Math.max(1, ...drivingAnswers.map(item => Number(item.users || 0)));
  for (const item of drivingAnswers) {
    const row = document.createElement('div'); row.className = 'distribution-row driving-time-row';
    const label = document.createElement('span'); label.textContent = item.label || item.value || 'Не указано';
    const progress = document.createElement('div'); progress.className = 'progress';
    const bar = document.createElement('i'); bar.style.width = `${Number(item.users || 0) / maxDriving * 100}%`; progress.append(bar);
    const value = document.createElement('b');
    value.textContent = `${Number(item.users || 0).toLocaleString('ru-RU')} · ${Number(item.percent || 0).toLocaleString('ru-RU')}%`;
    row.append(label,progress,value); drivingRoot.append(row);
  }
  if (!drivingAnswers.length) drivingRoot.textContent = 'Пока нет данных';

  const questions = $('#analyticsQuestionsChart'); questions.replaceChildren();
  if (!(data.questions || []).length) {
    const empty = document.createElement('p'); empty.className = 'form-error'; empty.textContent = 'Пока нет данных по заполнению анкеты'; questions.append(empty);
  }
  for (const item of data.questions || []) {
    const row = document.createElement('div'); row.className = 'questionnaire-row';
    const heading = document.createElement('div'); heading.className = 'questionnaire-row-heading';
    const label = document.createElement('strong'); label.textContent = item.label;
    const conversion = document.createElement('b'); conversion.textContent = `${item.conversion}%`;
    heading.append(label,conversion);
    const track = document.createElement('div'); track.className = 'questionnaire-track';
    const answered = document.createElement('i'); answered.style.width = `${Math.max(0,Math.min(100,item.conversion || 0))}%`; track.append(answered);
    const details = document.createElement('div'); details.className = 'questionnaire-details';
    const duration = item.avg_duration_ms ? `${Math.round(item.avg_duration_ms / 100) / 10} с` : '—';
    details.textContent = `Увидели: ${item.viewed} · Ответили: ${item.answered} · Пропустили: ${item.skipped} · Назад: ${item.back_count} · Ошибки: ${item.validation_errors} · Среднее время: ${duration}`;
    row.append(heading,track,details); questions.append(row);
  }
  const recent = $('#analyticsRecent'); recent.replaceChildren();
  if (!(data.recent || []).length) emptyTable(recent,6);
  for (const item of data.recent || []) {
    const row = document.createElement('tr');
    textCell(row,formatDate(item.received_at));
    textCell(row,analyticsEventNames[item.event_name] || item.event_name);
    textCell(row,item.chel_id || '—'); textCell(row,item.screen || item.step_key || '—');
    textCell(row,deviceNames[item.device_type] || item.device_type); textCell(row,item.browser);
    recent.append(row);
  }
  const errorCount = (data.errors || []).reduce((sum,item) => sum + Number(item.events || 0),0);
  $('#analyticsErrors').textContent = `${errorCount.toLocaleString('ru-RU')} ошибок`;
  const pagination = data.recent_pagination || {page:1,pages:1,total:data.recent?.length || 0};
  analyticsRecentPage = pagination.page;
  $('#analyticsRecentPage').textContent = `Страница ${pagination.page} из ${pagination.pages} · ${Number(pagination.total || 0).toLocaleString('ru-RU')} событий`;
  $('#analyticsRecentPrev').disabled = pagination.page <= 1;
  $('#analyticsRecentNext').disabled = pagination.page >= pagination.pages;
  fillAnalyticsSelect('#analyticsDevice',data.filter_options?.devices || [],'Все устройства');
  fillAnalyticsSelect('#analyticsMethod',data.filter_options?.methods || [],'Все способы');
  fillAnalyticsSelect('#analyticsSource',data.filter_options?.sources || [],'Все источники');
  decorateFavoriteSources();
  if (activeAdminView === 'favorites') renderFavorites();
}

function renderRetention(data = {}) {
  const lifecycle = data.lifecycle || {};
  const base = Number(lifecycle.new_users || 0);
  const stages = [
    ['Впервые пришли',base,'открыли Консилиум в выбранный период'],
    ['Начали пользоваться',lifecycle.activated_users,'совершили хотя бы одно полезное действие'],
    ['Пользовались повторно',lifecycle.repeat_users,'были активны минимум в два разных дня'],
    ['Вернулись после паузы',lifecycle.returned_users,'возобновили активность после перерыва 7+ дней'],
  ];
  $('#retentionLifecycleChart').innerHTML = stages.map(([label,rawValue,note],index) => {
    const value = Number(rawValue || 0);
    const percent = base ? Math.min(100,Math.round(value / base * 1000) / 10) : 0;
    const previous = index ? Number(stages[index - 1][1] || 0) : base;
    const stepPercent = previous ? Math.min(100,Math.round(value / previous * 1000) / 10) : 0;
    return `<div class="retention-lifecycle-stage">
      <div class="retention-lifecycle-copy"><strong>${escapeHtml(label)}</strong><small>${escapeHtml(note)}</small></div>
      <div class="retention-lifecycle-track" aria-label="${escapeHtml(label)}: ${value.toLocaleString('ru-RU')}"><i style="width:${Math.max(percent,value ? 2 : 0)}%">${percent.toLocaleString('ru-RU')}%</i></div>
      <div class="retention-lifecycle-value"><strong>${value.toLocaleString('ru-RU')}</strong><small>${index ? `${stepPercent.toLocaleString('ru-RU')}% от прошлого этапа` : 'база графика'}</small></div>
    </div>`;
  }).join('');
  const rates = data.retention || {};
  $('#retentionRates').innerHTML = [['D1',rates.d1],['D7',rates.d7],['D30',rates.d30]].map(([label,item = {}]) => (
    `<article><span>${label}</span><strong>${Number(item.percent || 0).toLocaleString('ru-RU')}%</strong><small>${Number(item.users || 0).toLocaleString('ru-RU')} из ${Number(item.eligible_users || 0).toLocaleString('ru-RU')} пользователей</small></article>`
  )).join('');
  const unclassified = Number(data.diagnostics?.unclassified_users || 0);
  $('#retentionNote').textContent = unclassified
    ? `Сбор жизненного цикла ведётся инкрементально. Пока не определена ветка у ${unclassified.toLocaleString('ru-RU')} пользователей; они входят только в показатель «Все ветки».`
    : 'Данные обновляются вместе с действиями пользователей без полного пересчёта таблицы событий.';
}

async function loadRetention() {
  return withPanelLoading('#retentionAdminView', async () => {
    const params = new URLSearchParams({period:$('#retentionPeriod').value});
    if ($('#retentionBranch').value) params.set('branch',$('#retentionBranch').value);
    renderRetention(await adminFetch(`/api/admin/retention?${params}`));
  }, 'Считаем жизненный цикл…');
}

async function loadAnalytics() {
  return withPanelLoading('#analyticsAdminView', async () => {
    const params = new URLSearchParams({period:$('#analyticsPeriod').value,recent_page:String(analyticsRecentPage),recent_limit:'25'});
    for (const [key,selector] of [['device','#analyticsDevice'],['method','#analyticsMethod'],['source','#analyticsSource']]) {
      if ($(selector).value) params.set(key,$(selector).value);
    }
    appendDateRange(params, '#analyticsDateFrom', '#analyticsDateTo');
    renderAnalytics(await adminReportFetch(
      `/api/admin/analytics?${params}`, 'Считаем воронку и поведение…',
    ));
  }, 'Считаем воронку и поведение…');
}

async function loadServiceResults() {
  return withPanelLoading('#serviceResultsAdminView', async () => {
    const params = new URLSearchParams({period:$('#serviceResultsPeriod').value});
    params.set('date_basis', $('#serviceResultsDateBasis').value || 'any');
    appendDateRange(params, '#serviceResultsDateFrom', '#serviceResultsDateTo');
    renderServiceResultAnalytics(
      await adminReportFetch(
        `/api/admin/service-results?${params}`, 'Сопоставляем заявки и результаты…',
      ),
    );
  }, 'Сопоставляем заявки и результаты…');
}

function updateServiceResultsDateNote() {
  const basis = $('#serviceResultsDateBasis').value;
  const descriptions = {
    application:'В выборку входят пользователи, которые оставили заявку в выбранный период. Наличие результата проверяется по всей истории пользователя.',
    result:'В выборку входят пользователи, которые получили результат — привязали пробирку — в выбранный период. Наличие заявки проверяется по всей истории пользователя.',
    any:'По умолчанию в выборку входят пользователи, у которых в период появилась заявка или была привязана пробирка.',
  };
  $('#serviceResultsDateNote').textContent = `${descriptions[basis] || descriptions.any} Если указаны даты «с» или «по», они заменяют готовый период. Дата «по» включается целиком.`;
}

function appendDateRange(params, fromSelector, toSelector) {
  const dateFrom = $(fromSelector).value;
  const dateTo = $(toSelector).value;
  if (dateFrom && dateTo && dateFrom > dateTo) {
    throw new Error('Дата начала периода не может быть позже даты окончания');
  }
  if (dateFrom) params.set('date_from', dateFrom);
  if (dateTo) params.set('date_to', dateTo);
}

const metric2QuestionContent = [
  {key:'company_inn',title:'Сообщите ИНН вашего предприятия',lead:'Если вы не владеете этой информацией, пожалуйста, уточните её у вашего работодателя.',placeholder:'10 или 12 цифр'},
  {key:'preferred_name',title:'Как к вам обращаться?',lead:'Имя необязательно, но с ним общение будет естественнее.',placeholder:'Например, Алексей',optional:true},
  {key:'age',title:'Сколько вам полных лет?',lead:'Возраст помогает специалистам точнее учитывать риски и нормы.',placeholder:'От 18 до 99'},
  {key:'sex',title:'Укажите пол для медицинского контекста',lead:'Это важно для интерпретации части симптомов и обследований.',choices:['Женский','Мужской']},
  {key:'height_cm',title:'Какой у вас рост?',lead:'Введите значение в сантиметрах.',placeholder:'От 50 до 250'},
  {key:'weight_kg',title:'Какой у вас вес?',lead:'Введите актуальный вес в килограммах.',placeholder:'От 40 до 250'},
  {key:'smoking',title:'Вы курите?',lead:'Учитываются сигареты, электронные сигареты и другие способы употребления никотина.',choices:['Не курю','Курил(а) раньше','Курю сейчас']},
  {key:'alcohol',title:'Как часто вы употребляете алкоголь?',lead:'Выберите наиболее близкий вариант.',choices:['Не употребляю','Редко / по праздникам','Примерно раз в неделю','Чаще раза в неделю']},
  {key:'activity',title:'Какой у вас уровень активности?',lead:'Ориентируйтесь на обычный день: низкий — до 5 000 шагов в день, средний — 5–10 тысяч шагов в день, высокий — более 10 тысяч шагов в день или регулярный спорт.',choices:['Низкий','Средний','Высокий']},
  {key:'blood_pressure',title:'Как вы оцениваете своё давление?',lead:'Если не измеряли или не уверены, выберите «Не знаю».',choices:['Обычно в норме','Бывает повышенным','Бывает пониженным','Сильно меняется','Не знаю']},
  {key:'dark_in_eyes',title:'Темнеет ли в глазах при резком подъёме?',lead:'Например, когда быстро встаёте с кровати или стула.',choices:['Нет','Да','Не уверен(а)']},
  {key:'blood_sugar',title:'Знаете ли вы уровень сахара в крови?',lead:'Это не оценка диагноза — только уже известная вам информация.',choices:['Был в норме','Бывал повышен','Не измерял(а) / не знаю']},
  {key:'driving_time',title:'Сколько в среднем времени в день вы проводите за рулём?',lead:'Выберите наиболее близкий вариант для обычного дня.',choices:['Не управляю автомобилем','До 1 часа','От 1 до 2 часов','Более 2 часов']},
  {key:'joint_pain',title:'Бывают боли или отёчность суставов?',lead:'В том числе при нагрузке или смене погоды.',choices:['Нет','Да','Не уверен(а)']},
  {key:'fatigue',title:'Беспокоит длительная усталость?',lead:'Имеется в виду усталость, которая сохраняется после обычного отдыха.',choices:['Нет','Да','Не уверен(а)']},
  {key:'conditions',title:'Есть хронические заболевания?',lead:'Напишите по одному на строку. Если нет — этот шаг можно пропустить.',placeholder:'Например:\nГипертония\nАстма',optional:true,textarea:true},
  {key:'medications',title:'Какие лекарства принимаете постоянно?',lead:'Название и дозировка, если известна. Шаг можно пропустить.',placeholder:'По одному препарату на строку',optional:true,textarea:true},
  {key:'allergies',title:'Есть аллергии?',lead:'Укажите лекарства, продукты или другие известные аллергены. Шаг можно пропустить.',placeholder:'По одному аллергену на строку',optional:true,textarea:true},
  {key:'notes',title:'Есть ли у вас жалобы?',lead:'Введите в одном сообщении всё, что вас тревожит: проблему, симптомы и что вы принимаете в связи с ними. Если жалоб нет, этот вопрос можно пропустить. Также можно отметить область тела и симптом на карте.',placeholder:'Например: две недели болит голова по вечерам, принимаю ибупрофен',optional:true,textarea:true},
];

const metric2ExamAudiences = {
  fatigue_basic:'Тем, кого беспокоят слабость, сонливость или снижение работоспособности.',fatigue_extended:'Тем, у кого усталость сохраняется длительно или сочетается с другими жалобами.',weight_basic:'Тем, кто хочет разобраться в возможных обменных причинах набора веса.',weight_extended:'Тем, кому нужна более широкая оценка гормональных и обменных факторов веса.',hair_loss:'При заметном выпадении волос, ломкости и подозрении на дефициты.',lipids:'Для оценки сердечно-сосудистого риска, особенно при повышенном давлении или лишнем весе.',liver_basic:'Для базовой проверки показателей печени и поджелудочной железы.',liver_extended:'При необходимости более широкой оценки печени, поджелудочной и желчевыводящих путей.',iron:'При утомляемости, слабости, бледности или подозрении на дефицит железа.',kidneys:'Для базовой оценки функции почек и азотистого обмена.',protein:'Для оценки белкового обмена, питания и синтетической функции печени.',joints:'При боли, скованности или отёчности суставов.',inflammation:'Когда важно дополнительно оценить наличие воспалительной реакции.',thyroid:'При изменениях веса, утомляемости, сердцебиении или других возможных признаках нарушения функции щитовидной железы.',female_hormones:'Женщинам при наличии показаний к оценке гормонального фона; сроки сдачи важно обсудить с врачом.',male_health:'Мужчинам для оценки гормонального фона и показателей предстательной железы с учётом возраста и показаний.',vitamin_d:'Тем, кому важно узнать уровень витамина D и обсудить необходимость коррекции.',ca125:'Только при наличии врачебных показаний; онкомаркер не подходит для самостоятельной диагностики.',ca153:'Только при наличии врачебных показаний; онкомаркер не подходит для самостоятельной диагностики.',ca199:'Только при наличии врачебных показаний; онкомаркер не подходит для самостоятельной диагностики.',
};

function metric2PreviewMarkup(screen, large = false, suppliedData = null) {
  const kind = screen.kind || '';
  const action = (label,secondary = false,disabled = false) => `<span class="metric2-mock-button${secondary ? ' secondary' : ''}${disabled ? ' disabled' : ''}">${escapeHtml(label)}</span>`;
  const messengerAction = (icon,label) => `<span class="metric2-mock-button metric2-mock-messenger"><i>${escapeHtml(icon)}</i><span><b>${escapeHtml(label)}</b><small>Подтверждение через бота</small></span></span>`;
  const previewData = suppliedData || latestMetric2Data || {};
  const examinations = previewData.examinations || [];
  const previewRuleId = Number(previewData.marketer_preview_rule_id || 10);
  const marketerScenarioIds = {
    2:['kidneys','thyroid','lipids'],3:['weight_basic','lipids','liver_basic','kidneys','thyroid'],
    4:['liver_basic','kidneys'],5:['iron','fatigue_basic','vitamin_d'],6:['vitamin_d','fatigue_basic'],
    7:['joints','inflammation'],8:['female_hormones'],9:['male_health'],10:['liver_basic','kidneys','vitamin_d'],
  };
  const marketerScenario = (marketerScenarioIds[previewRuleId] || marketerScenarioIds[10])
    .map(id => examinations.find(test => test.id === id)).filter(Boolean);
  const previewTemplate = (value,replacements = {}) => Object.entries(replacements)
    .reduce((result,[key,replacement]) => result.replaceAll(`{${key}}`,String(replacement)),String(value || ''));
  let content = '';
  if (kind === 'welcome') content = `<div class="metric2-mock-brand"><span>К</span><div><strong>Консилиум</strong><small>Забота о здоровье начинается здесь</small></div></div><small>● ПЛАНОВЫЙ МЕДОСМОТР</small><b>Вам предстоит плановый медицинский осмотр</b><p>Анкетирование — обязательный этап медосмотра. Оно займёт не более 10 минут и поможет точнее оценить ваше состояние.</p><p>После этого вы сможете выбрать дополнительные обследования — они помогают обнаружить то, что обычно остаётся незамеченным.</p><span class="metric2-mock-pulse">⌁</span><span class="metric2-mock-welcome-highlight">☆ &nbsp; Все, кто пройдёт анкету до конца, получат <b>бесплатный доступ к новому сервису-помощнику</b>.</span><em class="metric2-mock-welcome-closing">Пройдите осмотр осознанно, с полной картиной своего здоровья — и без лишних переживаний.</em>${action('Начать анкету →')}<span class="metric2-mock-time">Анкета займёт около 10 минут</span>`;
  else if (kind === 'masterclass_landing') content = `<small>● МАСТЕР-КЛАСС · ПСИХОЛОГИЯ</small><b>Это ещё стресс или уже выгорание?</b><p>Короткая персональная анкета, тест и практики для восстановления.</p>${messengerAction('➤','Войти через Telegram')}${messengerAction('М','Войти через MAX')}<span class="metric2-mock-link">Войти анонимно</span>`;
  else if (kind === 'masterclass_questionnaire') content = `<small>МИНИ-АНКЕТА · 7 ПУНКТОВ</small><b>Расскажите немного о себе</b><p>Имя, пол, возраст, рост, вес, курение и алкоголь.</p><span class="metric2-mock-input">Как к вам обращаться?</span><span class="metric2-mock-choice-grid"><span class="metric2-mock-choice">Женский</span><span class="metric2-mock-choice">Мужской</span></span>${action('Перейти к материалу →')}`;
  else if (kind === 'masterclass_returning') content = `<small>ПОВТОРНЫЙ ВХОД</small><b>Возвращаем в психологический чат</b><p>Анкета и материал уже пройдены. Чат с Витой открывается сразу.</p>${action('Сразу открыть чат →')}`;
  else if (kind === 'masterclass_burnout') content = `<small>● ЭКОСИСТЕМА ЗДОРОВЬЯ</small><b>Это ещё стресс или уже выгорание?</b><p>Часть 1. Самоанализ: 10 вопросов с вариантами «Да» и «Нет».</p><span class="metric2-mock-info"><b>Результат самопроверки</b><small>После всех ответов показываются уровень состояния и три персональных пояснения.</small></span><p>Часть 3. Что дальше?</p>${action('Узнать, что поможет')}<span class="metric2-mock-info"><b>5 практик для восстановления</b><small>Гайд можно скачать в формате PDF.</small></span>${action('Скачать 5 практик (PDF)',true)}${action('Получить ответ специалиста')}`;
  else if (kind === 'masterclass_chat_confirmation') content = `<small>ПСИХОЛОГИЧЕСКАЯ ПОДДЕРЖКА</small><b>Перейти в чат с Витой?</b><p>Откроется отдельный диалог психологической поддержки. Ответы мини-анкеты и источник мастер-класса будут учтены в разговоре.</p><span class="metric2-mock-info"><b>Это не общий медицинский диалог</b><small>Он предназначен для вопросов о стрессе, выгорании и психологическом самочувствии.</small></span>${action('Остаться здесь',true)}${action('Перейти в чат')}`;
  else if (kind === 'psychology_chat') content = `<small>● ПСИХОЛОГИЧЕСКАЯ ПОДДЕРЖКА</small><b>Чат с Витой</b><p>Отдельный диалог, где можно обсудить эмоциональное состояние и получить следующий небольшой шаг.</p><span class="metric2-mock-info"><b>Сессии с психологом</b><small>Оплаченная встреча длится 60 минут.</small></span><span class="metric2-mock-input">Напишите сообщение…</span>`;
  else if (kind === 'psychology_chat_guide') content = `<small>ОБУЧЕНИЕ · 1 ИЗ 4</small><b>Сессии с психологом</b><p>По этой кнопке открываются проведённые и предоплаченные сессии, новая заявка и покупка сессии.</p>${action('Далее')}`;
  else if (kind === 'psychology_sessions') content = `<small>Ψ ПСИХОЛОГИЧЕСКАЯ ПОДДЕРЖКА</small><b>Сессии с психологом</b><p>Сессий проведено: <strong>0</strong> · Сессий предоплачено: <strong>0</strong></p><span class="metric2-mock-info"><b>＋ Новая сессия</b><small>Для заявки нужна предоплаченная 60-минутная сессия</small></span>${action('Закрыть',true)}${action('Купить')}`;
  else if (kind === 'psychology_session_request') content = `<small>НОВАЯ СЕССИЯ</small><b>Оставить заявку?</b><p>После отправки заявки психолог свяжется с пользователем и согласует время и формат.</p>${action('Да, оставить заявку')}${action('Отмена',true)}`;
  else if (kind === 'psychology_session_packages') content = `<small>СЕССИЯ С ПСИХОЛОГОМ</small><b>Покупка сессии</b><p>Одна сессия продолжительностью 60 минут в согласованном формате.</p><span class="metric2-mock-info"><b>1 сессия · 3 500 ₽</b><small>60 минут</small></span>${action('Продолжить к оплате')}`;
  else if (kind === 'psychology_session_payment') content = `<small>ПСИХОЛОГИЧЕСКАЯ ПОДДЕРЖКА</small><b>Оплата сессии</b><p>Одна 60-минутная сессия будет добавлена в баланс после подтверждения оплаты.</p><span class="metric2-mock-input">Электронная почта для чека</span>${action('Оплатить')}${action('Назад',true)}`;
  else if (kind === 'psychology_session_payment_success') content = `<small>✓ СЕССИЯ ОПЛАЧЕНА</small><b>Сессия добавлена</b><p>60-минутная сессия доступна в балансе психологического чата.</p>${action('Оставить заявку')}${action('Вернуться в чат',true)}`;
  else if (kind === 'registration') content = `<div class="metric2-mock-brand"><span>К</span><div><strong>Консилиум</strong><small>Ваше личное пространство здоровья</small></div></div><small>БЕЗ ПАРОЛЯ</small><b>Войдите через удобный мессенджер</b><p>Так анкета, история диалогов и результаты останутся доступны на другом устройстве и после очистки браузера.</p>${messengerAction('➤','Продолжить с Telegram')}${messengerAction('М','Продолжить с MAX')}<span class="metric2-mock-link">Войти анонимно</span><p class="metric2-mock-note">Консилиум не получает пароль от мессенджера. Сохраняется только его технический ID для восстановления доступа.</p>`;
  else if (kind === 'warning') content = `<div class="metric2-mock-modal"><span class="metric2-mock-close">×</span><span class="metric2-mock-icon">!</span><b>Продолжить без мессенджера?</b><p>Данные будут связаны только с этим браузером.</p><ul><li>после очистки cookies доступ может потеряться;</li><li>на другом телефоне или компьютере история не откроется;</li><li>восстановить анонимный профиль служба поддержки не сможет.</li></ul><p class="metric2-mock-note">Мессенджер можно будет привязать позже без повторного заполнения анкеты.</p><div class="metric2-mock-actions">${action('Назад',true)}${action('Понимаю, продолжить')}</div></div>`;
  else if (kind === 'appearance') content = `<small>ПЕРЕД НАЧАЛОМ</small><b>Какой размер текста вам удобен?</b><p>Вы увидите изменение сразу. Позже размер можно поменять через меню функций.</p><span class="metric2-mock-choice"><b>Аа &nbsp; Обычный</b><small>Чуть крупнее базового интерфейса</small></span><span class="metric2-mock-choice"><b>Аа &nbsp; Крупный</b><small>Комфортно для большинства экранов</small></span><span class="metric2-mock-choice selected"><b>Аа &nbsp; Очень крупный</b><small>Максимальная читаемость</small></span>${action('Продолжить')}`;
  else if (kind === 'not_medical_exam_info') content = `<small>ПЕРЕД ПРОДОЛЖЕНИЕМ</small><b>Анкета — важная часть медосмотра</b><p>Ответы помогают подготовиться к осмотру и подобрать актуальные для вас дополнительные обследования.</p><span class="metric2-mock-info"><b>Если вы нажали эту кнопку только потому, что не знаете ИНН</b><small>Лучше уточните ИНН у работодателя и вернитесь к анкете. Так рекомендации будут учитывать ваши ответы.</small></span><p>Если вы действительно не проходите медосмотр, можно продолжить без анкеты и выбрать дополнительные услуги из общего списка.</p><div class="metric2-mock-actions">${action('Вернуться',true)}${action('Продолжить')}</div>`;
  else if (kind === 'reoffer_message' && screen.id === 'pre_exam_paid_message') content = `<small>📅 ЗАВТРА МЕДОСМОТР</small><b>✅ Обследования уже оплачены</b><p>🧾 Заказ №A1B2C3D4</p><span class="metric2-mock-info"><b>В заказ входят</b><small>«Здоровье сердца и сосудов»<br>«Витамин D и иммунитет»</small></span><p>💳 Оплачено: 2 900 ₽ · полностью</p><p>📱 Покажите это сообщение сотруднику медицинской бригады.</p>`;
  else if (kind === 'reoffer_message' && screen.id === 'pre_exam_selected_message') content = `<small>📅 ЗАВТРА МЕДОСМОТР</small><b>Вы выбрали дополнительные обследования</b><span class="metric2-mock-info"><b>Сохранённый выбор</b><small>«Здоровье сердца и сосудов»<br>«Витамин D и иммунитет»</small></span><p>💚 При оплате онлайн действует скидка 10%.</p><p>На медосмотре: 2 900 ₽<br>Онлайн: 2 610 ₽<br>Экономия: 290 ₽</p>${action('Оплатить онлайн со скидкой')}`;
  else if (kind === 'reoffer_message') content = `<small>📅 ЗАВТРА МЕДОСМОТР</small><b>Можно сразу сдать дополнительные обследования</b><p>Без отдельной записи и повторной поездки.</p><span class="metric2-mock-info"><b>По вашим ответам могут быть полезны</b><small>«Здоровье сердца и сосудов»<br>«Витамин D и иммунитет»</small></span><p>💚 При оплате онлайн действует скидка 10%.</p>${action('Выбрать чек-апы')}`;
  else if (kind === 'questionnaire_body_map') content = `<div class="metric2-mock-modal"><span class="metric2-mock-close">×</span><span class="metric2-mock-icon">◉</span><b>Интерактивная карта тела</b><p>Пользователь проходит три понятных этапа и возвращается к вопросу о жалобах.</p><span class="metric2-mock-info"><b>1. Выберите область тела</b><small>Нажмите на нужную область на изображении</small></span><span class="metric2-mock-info"><b>2. Укажите ощущение</b><small>Выберите наиболее подходящий вариант</small></span><span class="metric2-mock-info"><b>3. Добавьте подробности</b><small>Уточните интенсивность и особенности симптома</small></span>${action('Сохранить отметку')}${action('Закрыть')}</div>`;
  else if (kind.startsWith('question_')) {
    const index = metric2QuestionContent.findIndex(item => item.key === screen.question_key);
    const question = metric2QuestionContent[index] || {title:screen.title,lead:'',placeholder:''};
    const control = question.choices
      ? `<span class="metric2-mock-choice-grid">${question.choices.map(label => `<span class="metric2-mock-choice">${escapeHtml(label)}</span>`).join('')}</span>`
      : `<span class="metric2-mock-input${question.textarea ? ' textarea' : ''}">${escapeHtml(question.placeholder || '')}</span>`;
    const nextLabel = question.optional ? 'Пропустить' : 'Продолжить';
    const controls = index > 0 ? `<div class="metric2-mock-actions">${action('Назад',true)}${action(nextLabel)}</div>` : action(nextLabel);
    const notMedical = question.key === 'company_inn' ? action('Я не на мед-осмотр',true) : '';
    const bodyMapAction = question.key === 'notes' ? action('Указать на карте тела →',true) : '';
    content = `<small>ШАГ ${index + 1} ИЗ ${metric2QuestionContent.length}</small><b>${escapeHtml(question.title)}</b><p>${escapeHtml(question.lead)}</p>${control}${bodyMapAction}${controls}${notMedical}`;
  } else if (kind === 'exam_catalog') {
    const cards = examinations.map(test => `<span class="metric2-mock-catalog-card"><header><strong>${escapeHtml(test.name)}</strong><em>${Number(test.price || 0).toLocaleString('ru-RU')} ₽</em></header><small>КОМУ ПОДХОДИТ</small><p>${escapeHtml(metric2ExamAudiences[test.id] || test.description || 'Тем, кто хочет получить больше информации о состоянии здоровья.')}</p><small>ДЛЯ ЧЕГО</small><p>${escapeHtml(test.description || 'Для дополнительной оценки показателей здоровья.')}</p><small>ЧТО ВХОДИТ</small><p>${escapeHtml(test.includes || 'Состав уточняется')}</p></span>`).join('');
    content = `<small>ДОСТУПНЫЕ ЧЕК-АПЫ</small><b>Что можно проверить</b><p>Краткое описание поможет сориентироваться. Необходимость обследований и интерпретацию результатов лучше обсуждать с врачом.</p>${cards}${action('Выбрать анализы')}${action('Вернуться к вопросу',true)}`;
  } else if (kind === 'questionnaire_processing_c') {
    const texts = previewData.marketer_examination_texts || {};
    const steps = [1,2,3,4].map(index => texts[`loading_step_${index}`] || '').filter(Boolean);
    content = `<small>${escapeHtml(texts.result_progress_label || 'АНКЕТА ЗАПОЛНЕНА')}</small><b>${escapeHtml(previewTemplate(texts.loading_title_template || '{имя}, готовим ваши рекомендации',{имя:'Анна'}))}</b><p>${escapeHtml(texts.loading_subtitle || '')}</p>${steps.map((step,index) => `<span class="metric2-mock-info"><b>${index < 3 ? '✓' : '◌'} ${escapeHtml(step)}</b></span>`).join('')}<p class="metric2-mock-note">⌾ ${escapeHtml(texts.loading_privacy || '')}</p>`;
  } else if (kind === 'questionnaire_results_c') {
    const texts = previewData.marketer_examination_texts || {};
    const medicalIds = String(texts[`result_rule_${previewRuleId}_medical_rows`] || '').split(',').filter(Boolean);
    const additionalIds = String(texts[`result_rule_${previewRuleId}_additional_rows`] || '').split(',').filter(Boolean);
    const rowLabel = id => String(texts[`result_row_${id.trim()}`] || id).split('|')[0];
    const rows = [...medicalIds.map(id => `✓ ${rowLabel(id)}`),...additionalIds.map(id => `＋ ${rowLabel(id)}`)];
    content = `<small>${escapeHtml(texts.result_progress_label || 'АНКЕТА ЗАПОЛНЕНА')}</small><b>${escapeHtml(previewTemplate(texts.result_title_template || '{имя}, рекомендации по вашим ответам',{имя:'Анна'}))}</b><p>${escapeHtml(texts.result_bridge || '')}</p><span class="metric2-mock-info"><b>${escapeHtml(texts[`result_rule_${previewRuleId}_title`] || '')}</b><small>${escapeHtml(texts[`result_rule_${previewRuleId}_reason`] || '')}</small><small>${escapeHtml(texts[`result_rule_${previewRuleId}_ending`] || '')}</small></span><span class="metric2-mock-info"><b>✓ ${escapeHtml(texts.result_help_title || '')}</b><small>${escapeHtml(texts.result_help_body || '')}</small></span><span class="metric2-mock-info"><b>${escapeHtml(previewRuleId === 10 ? texts.result_prevention_checks_title : texts.result_checks_title)}</b><small>${rows.map(escapeHtml).join(' · ')}</small><small>${escapeHtml(texts[`result_rule_${previewRuleId}_gap`] || '')}</small></span><span class="metric2-mock-info"><b>${escapeHtml(texts.result_decision_title || '')}</b><small>${escapeHtml(texts.result_decision_body || '')}</small><small>🔒 ${escapeHtml(texts.result_privacy || '')}</small></span>${action(texts.result_primary_cta || 'Добавить к медосмотру')}${action(texts.result_decline_link || 'Завершить без дополнительных анализов',true)}<p>${escapeHtml(texts.result_disclaimer || '')}</p>`;
  } else if (kind === 'exam_objection_marketer') {
    const texts = previewData.marketer_examination_texts || {};
    const first = marketerScenario[0] || examinations[0] || {};
    const price = Math.round(Number(first.price || 0) * .9).toLocaleString('ru-RU');
    const backLabel = previewTemplate(texts.retention_back_template || 'Вернуться и добавить «{package}» — {price} ₽',{
      package:first.name || 'чек-ап',price,
    });
    const benefits = [1,2,3,4].map(index => `<span class="metric2-mock-benefit"><b>✓ ${escapeHtml(texts[`retention_benefit_${index}_title`] || '')}</b><small>${escapeHtml(texts[`retention_benefit_${index}_body`] || '')}</small></span>`).join('');
    content = `<small>${escapeHtml(texts.retention_kicker || 'ПЕРЕД ТЕМ КАК ПРОДОЛЖИТЬ')}</small><b>${escapeHtml(texts.retention_title || '')}</b><span class="metric2-mock-retention-intro"><p>${escapeHtml(texts.retention_body_1 || '')}</p><p>${escapeHtml(texts.retention_body_2 || '')}</p><p>${escapeHtml(texts.retention_body_3 || '')}</p></span>${benefits}<p class="metric2-mock-note">${escapeHtml(texts.retention_voluntary_note || '')}</p><span class="metric2-mock-warning">${escapeHtml(texts.retention_discount_note || '')}</span>${action(backLabel)}${action(texts.retention_decline || 'Всё равно отказаться',true)}`;
  } else if (kind === 'exam_objection') content = `<small>ПЕРЕД ТЕМ КАК ПРОДОЛЖИТЬ</small><b>После обследований вы получите больше, чем результаты</b><p>Врач высшей категории <strong>Татьяна Витальевна</strong> подготовит подробную расшифровку сложных показателей.</p><p>И самое главное — вы получите <strong>бесплатную консультацию</strong> по результатам.</p><p>Всё будет доступно в этом сервисе — без очередей и доплат за расшифровку.</p><span class="metric2-mock-benefit"><b>✓ Ничего дополнительно делать не нужно</b><small>Выберите обследования сейчас, а в день медосмотра сдайте всё вместе.</small></span><span class="metric2-mock-benefit"><b>✓ Один визит вместо отдельной поездки</b><small>Вы уже будете на осмотре — дополнительные анализы можно сдать за один раз.</small></span><span class="metric2-mock-benefit"><b>✓ Бесплатная консультация специалиста</b><small>После готовности дополнительных анализов врач высшей категории поможет разобраться в результатах.</small></span><span class="metric2-mock-benefit"><b>✓ Не придётся записываться отдельно</b><small>Если отложить обследования, позже могут потребоваться отдельная запись и поездка.</small></span><p class="metric2-mock-note">Дополнительные обследования добровольны — окончательное решение остаётся за вами.</p>${action('Выбрать обследования')}${action('Всё равно отказаться',true)}`;
  else if (kind === 'exam_selection_marketer' || kind === 'exam_selection_marketer_c') {
    const variantC = kind === 'exam_selection_marketer_c';
    const texts = previewData.marketer_examination_texts || {};
    const genderSpecificIds = new Set(['female_hormones','ca125','ca153','male_health']);
    const compatibleExaminations = examinations.filter(test => !genderSpecificIds.has(test.id));
    const [primary,...extras] = marketerScenario.length ? marketerScenario : compatibleExaminations;
    const card = (test,expanded=false,selected=false) => {
      if (!test) return '';
      const full = Number(test.price || 0);
      const online = Math.round(full * .9);
      const caption = previewTemplate(texts.price_caption_template || 'При оплате онлайн',{
        online:online.toLocaleString('ru-RU'),full:full.toLocaleString('ru-RU'),
      });
      return `<span class="metric2-mock-test"><i class="metric2-mock-checkbox${selected ? ' checked' : ''}">${selected ? '✓' : ''}</i>${expanded ? `<mark>${escapeHtml(texts.recommended_badge || 'РЕКОМЕНДУЕМ ПО ВАШИМ ОТВЕТАМ')}</mark>` : ''}<strong>${escapeHtml(test.name || '')}</strong><span class="metric2-mock-pricing"><small><s>${full.toLocaleString('ru-RU')} ₽</s></small><b>${online.toLocaleString('ru-RU')} ₽</b><small>${escapeHtml(caption)}</small></span>${expanded ? `<small>${escapeHtml(test.description || '')}</small><em>${escapeHtml(test.includes || '')}</em>` : variantC ? '' : `<small>${escapeHtml(texts.package_add_label || '+ добавить')}</small>`}</span>`;
    };
    const full = Number(primary?.price || 0);
    const total = Math.round(full * .9);
    const discount = full - total;
    const formatted = {count:1,amount:total.toLocaleString('ru-RU'),discount:discount.toLocaleString('ru-RU'),days:Number(texts.result_days || 14)};
    const resultPhrase = texts[`result_rule_${previewRuleId}_phrase`] || texts.result_rule_10_phrase || '';
    const personal = variantC
      ? previewTemplate(texts.selection_personal_template || '{имя}, эти анализы покажут, {phrase1}{phrase2_part}.',{'имя':'Анна',phrase1:resultPhrase,phrase2_part:''})
      : previewTemplate(texts[`personal_rule_${previewRuleId}`] || texts.personal_rule_10 || '',{'имя':'Анна'});
    const totalLabel = previewTemplate(texts.total_template || 'Выбрано: {count} · {amount} ₽',formatted);
    const primaryLabel = previewTemplate(texts.primary_cta_template || 'Добавить к медосмотру — {amount} ₽',formatted);
    const finePrint = previewTemplate(texts.fine_print_template || '',formatted);
    content = `${variantC ? `<small>${escapeHtml(texts.selection_title || 'Анализы к медосмотру')}</small>` : `<small>${escapeHtml(texts.progress_label || 'ШАГ 20 ИЗ 20 · ПОСЛЕДНИЙ ШАГ')}</small><b>${escapeHtml(texts.headline || '')}</b>`}<p class="metric2-mock-alert">${escapeHtml(personal)}</p>${variantC ? '' : `<span class="metric2-mock-info metric2-mock-blood"><small>${escapeHtml(texts.zero_effort || '')}</small></span>`}${card(primary,true,true)}${extras.slice(0,2).map(test => card(test)).join('')}<span class="metric2-mock-info"><b>${escapeHtml(texts.show_all_packages || 'Показать все чек-апы')} ＋</b></span><span class="metric2-mock-benefit"><small>✓ ${escapeHtml(texts.benefit_results || '')}<br>✓ ${escapeHtml(texts.benefit_doctor || '')}<br>✓ ${escapeHtml(texts.benefit_visit || '')}</small><i class="metric2-mock-inline-action">${escapeHtml(texts.benefits_link || '')}</i></span><span class="metric2-mock-total"><b>${escapeHtml(totalLabel)}</b><small>${escapeHtml(texts.discount_note || '')}</small></span><div class="metric2-mock-actions">${action('Назад',true)}${action(primaryLabel)}</div>${action(texts.decline_link || 'Продолжить без дополнительных обследований',true)}<p class="metric2-mock-note">${escapeHtml(finePrint)}</p>`;
  }
  else if (kind === 'exam_selection' || kind === 'exam_selection_no_questionnaire') {
    const questionnaireSkipped = kind === 'exam_selection_no_questionnaire';
    const priceMarkup = (test,recommended) => {
      const price = Number(test.price || 0);
      const retail = Number(test.price_without_discount || 0);
      const competitor = Number(test.competitor_price || 0);
      const showCompetitor = test.show_competitor_price !== 0 && test.show_competitor_price !== false;
      const showRetail = test.show_retail_price !== 0 && test.show_retail_price !== false;
      const showDiscount = test.show_discount_price !== 0 && test.show_discount_price !== false;
      const discounted = recommended && retail > price;
      const rows = [];
      if (competitor > 0 && showCompetitor) rows.push(`<small>${escapeHtml(test.competitor_label || 'У конкурентов')} — ${competitor.toLocaleString('ru-RU')} ₽</small>`);
      if (discounted) {
        if (showRetail) rows.push(`<small>${escapeHtml(test.retail_price_label || 'Розничная цена')} — <s>${retail.toLocaleString('ru-RU')} ₽</s></small>`);
        if (showDiscount) rows.push(`<b>${escapeHtml(test.discount_price_label || 'С учётом вашей скидки')} — ${price.toLocaleString('ru-RU')} ₽</b>`);
      } else if (showRetail) rows.push(`<b>${escapeHtml(test.retail_price_label || 'Розничная цена')} — ${price.toLocaleString('ru-RU')} ₽</b>`);
      return `<span class="metric2-mock-pricing">${rows.join('')}</span>`;
    };
    const cards = examinations.map((test,index) => {
      const recommended = !questionnaireSkipped && index === 0;
      return `<span class="metric2-mock-test"><i class="metric2-mock-checkbox"></i>${recommended ? '<mark>АКТУАЛЬНО ДЛЯ ВАС</mark>' : ''}<strong>${escapeHtml(test.name)}</strong>${priceMarkup(test,recommended)}<small>${escapeHtml(test.description || '')}</small><em>${escapeHtml(test.includes || '')}</em></span>`;
    }).join('');
    const heading = questionnaireSkipped
      ? `<small>ДОПОЛНИТЕЛЬНЫЕ УСЛУГИ</small><b>Выберите дополнительные обследования</b><p>Анкета не заполнена, поэтому подбор не персонализирован. Выберите нужные обследования из общего списка.</p><span class="metric2-mock-info metric2-mock-blood"><b>＋ Доступные варианты</b><small>Состав и стоимость указаны в каждой карточке. Можно выбрать один или несколько вариантов.</small></span>`
      : `<small>ПОСЛЕ АНКЕТЫ</small><b>Дополнительные обследования для вас</b><p>Рекомендации отмечены по ответам анкеты и не являются назначением.</p><span class="metric2-mock-info metric2-mock-blood"><b>🩸 Во время медосмотра</b><small>У вас в любом случае возьмут кровь на общий анализ — за счёт работодателя. Дополнительные чек-апы делаются из той же пробы, без нового укола.</small></span>`;
    content = `${heading}<span class="metric2-mock-info"><b>🩺 После результатов</b><small>Рекомендации медицинского ИИ и чат с врачом прямо в личном кабинете.</small><i class="metric2-mock-inline-action">Что вы получите →</i></span>${cards}<span class="metric2-mock-total">Выбрано: 0<b>0 ₽</b></span><div class="metric2-mock-actions">${action('Назад',true)}${action('Далее',false,true)}</div>${action('Ничего не выбирать',true)}`;
  } else if (kind === 'exam_results_preview') {
    content = `<small>ПОСЛЕ ПОЛУЧЕНИЯ РЕЗУЛЬТАТОВ</small><b>Всё необходимое — в личном кабинете</b><p>Здесь появятся оригиналы анализов, понятная ИИ-расшифровка и возможность бесплатно передать документы специалисту.</p><span class="metric2-mock-info"><b>▤ Оригинальный результат анализов</b><small>Один общий пример документа для всех пользователей · PDF</small><i class="metric2-mock-inline-action">Открыть пример документа →</i></span><span class="metric2-mock-info"><b>✦ Реальная ИИ-расшифровка</b><small><strong>СА 125: 10,20 Ед/мл</strong><br>Показатель находится в пределах референсного диапазона лаборатории (&lt; 34,53 Ед/мл).</small></span><span class="metric2-mock-benefit"><b>♙ Проверка медицинским специалистом</b><small>После появления результатов их можно бесплатно передать специалисту. Ответ придёт в этот же чат.</small></span>${action('Получить расшифровку специалиста')}${action('← Вернуться к выбору обследований',true)}`;
  } else if (kind === 'payment') {
    const selected = examinations[0];
    const full = Number(selected?.price || 0); const online = Math.round(full * .9);
    content = `<small>ПОСЛЕДНИЙ ШАГ</small><b>Проверим заказ</b><p>Выберите, как вам будет удобнее оплатить дополнительные обследования.</p><span class="metric2-mock-test"><strong>${escapeHtml(selected?.name || 'Выбранное обследование')}</strong><em>${full.toLocaleString('ru-RU')} ₽</em></span><span class="metric2-mock-total">Полная цена <b>${full.toLocaleString('ru-RU')} ₽</b></span><span class="metric2-mock-info"><b>Онлайн со скидкой 10 % — ${online.toLocaleString('ru-RU')} ₽</b></span>${action(`Оплатить онлайн · ${online.toLocaleString('ru-RU')} ₽`)}${action(`Оплатить на медосмотре · ${full.toLocaleString('ru-RU')} ₽`)}${action('← Вернуться к обследованиям',true)}`;
  } else if (kind === 'payment_processing') content = `<div class="metric2-mock-modal"><span class="metric2-mock-icon">⌛</span><b>Проверяем оплату</b><p>Обычно это занимает несколько секунд. Не закрывайте страницу.</p></div>`;
  else if (kind === 'payment_success') content = `<span class="metric2-mock-icon">✓</span><small>ОПЛАТА ПОДТВЕРЖДЕНА</small><b>Всё получилось!</b><p>ЮKassa подтвердила оплату. Выбранные обследования сохранены.</p><span class="metric2-mock-info"><b>Где потом найти оплату</b><small>Откройте чат → нажмите меню ☰ справа вверху → выберите «Мои покупки». Там будут сумма, дата, состав заказа и статус «Оплачено».</small></span><p class="metric2-mock-note">Успешная покупка хранится в истории и не удаляется. Электронный чек придёт на указанную при оплате почту.</p>${action('Открыть мои покупки')}${action('Перейти в чат',true)}`;
  else if (kind === 'payment_result') content = `<div class="metric2-mock-modal"><span class="metric2-mock-icon">!</span><b>Оплата не завершена</b><p>Попытка сохранена в разделе «Мои покупки». Можно проверить статус или повторить оплату.</p>${action('Вернуться к оплате')}${action('Мои покупки',true)}</div>`;
  else if (kind === 'payment_unavailable') content = `<div class="metric2-mock-modal"><span class="metric2-mock-icon">⌛</span><b>Онлайн-оплата временно недоступна</b><p>Мы уже работаем над её подключением. Пока вы можете выбрать оплату на медицинском осмотре.</p>${action('Понятно')}</div>`;
  else if (kind === 'completion') content = `<span class="metric2-mock-emoji">🎉</span><small>ОБСЛЕДОВАНИЯ ВЫБРАНЫ</small><b>Отлично! Вы выбрали дополнительные обследования.</b><p>В день медицинского осмотра наша бригада сообщит вам <strong>индивидуальный номер пробирки</strong>.</p><p>Чтобы получить результаты анализов, достаточно будет ввести этот номер в соответствующее поле нашего сервиса.</p><p class="metric2-mock-note">№ Сейчас у вас этого номера еще нет — это нормально. Когда он появится, просто напишите в чат нашему менеджеру. Он подскажет, куда ввести этот номер и как получить результаты.</p><p>После этого сообщения для вас откроется чат, в котором вы сможете:</p><ul><li>узнать, как получить результаты анализов;</li><li>задать любые вопросы о медицинском осмотре;</li><li>получить консультацию по анализам, питанию и вопросам здоровья.</li></ul><p>Как только результаты будут готовы, вы сможете <strong>бесплатно получить их расшифровку</strong> у нашего специалиста.</p><p class="metric2-mock-note"><strong>📱 Также рекомендуем установить наше приложение на смартфон.</strong> Так вы не потеряете доступ к своим результатам, сможете в любой момент обратиться к онлайн-врачу и всегда будете иметь все необходимые медицинские сервисы под рукой.</p><p>💬 Не стесняйтесь писать в чат — мы всегда рады помочь!</p><span class="metric2-mock-info"><b>↗ Сохраните результаты и расшифровки</b><small>Привяжите Telegram или MAX, чтобы вернуться к анкете, выбранным обследованиям и готовым результатам с другого устройства.</small></span>${action('Привязать мессенджер')}${action('＋ Установить приложение')}${action('Установлю позже',true)}`;
  else if (kind === 'completion_skipped') content = `<span class="metric2-mock-icon">✓</span><small>АНКЕТА ЗАВЕРШЕНА</small><b>Спасибо! Ваши ответы сохранены.</b><p>Вы решили пока не выбирать дополнительные обследования. Если захотите, к ним можно будет вернуться позже через меню сервиса.</p><p><strong>В Консилиуме вы сможете:</strong></p><ul><li>задавать помощнику вопросы о здоровье, питании и медицинском осмотре;</li><li>получать результаты анализов по номеру пробирки и просить помочь с расшифровкой;</li><li>сохранять историю обращений и важные сведения о здоровье;</li><li>при необходимости пригласить медицинского специалиста в чат.</li></ul><span class="metric2-mock-info"><b>↗ Не потеряйте доступ</b><small>Привяжите Telegram или MAX, чтобы открыть анкету, историю диалогов и результаты с другого устройства или после очистки браузера.</small></span>${action('Привязать мессенджер')}<p class="metric2-mock-note"><strong>📱 Установите приложение на устройство.</strong> Так Консилиум будет всегда под рукой, а вернуться к вопросам о здоровье станет проще.</p>${action('＋ Установить приложение')}${action('Перейти в Консилиум',true)}`;
  else if (kind === 'health_passport_offer') content = `<div class="metric2-mock-modal"><span class="metric2-mock-icon">▤</span><small>БЕСПЛАТНО ПО ВАШЕЙ АНКЕТЕ</small><b>Получить паспорт здоровья?</b><p>Соберём ответы анкеты в короткий и понятный документ: покажем ключевые показатели, зоны внимания и безопасные следующие шаги.</p><ul><li>важное — без медицинской воды и запугивания;</li><li>вопросы, которые можно сразу обсудить со специалистом;</li><li>PDF можно скачать и позже найти в разделе «Мои данные».</li></ul><p class="metric2-mock-note">Паспорт основан только на ответах пользователя и не является диагнозом.</p><div class="metric2-mock-actions">${action('Да, получить')}${action('Не интересно',true)}</div></div>`;
  else if (kind === 'health_passport_ready') content = `<div class="metric2-mock-modal"><span class="metric2-mock-icon">✓</span><small>ГОТОВО</small><b>Паспорт здоровья сформирован</b><span class="metric2-mock-info"><b>Документ готов</b><small>Его можно просмотреть или скачать в формате PDF. Позже паспорт будет доступен в разделе «Мои данные».</small></span><div class="metric2-mock-actions">${action('Просмотреть')}${action('Скачать PDF',true)}</div><p><strong>Главные вопросы специалисту</strong></p><ul><li>До трёх важных вопросов по анкете можно сразу отправить в чат.</li></ul><span class="metric2-mock-info"><b>Рекомендованные чекапы</b><small>Не больше двух наиболее подходящих вариантов по данным паспорта.</small></span>${action('Выбрать чекапы')}${action('Закрыть',true)}</div>`;
  else if (kind === 'health_passport_checkups') content = `<small>РЕКОМЕНДАЦИИ ПАСПОРТА ЗДОРОВЬЯ</small><b>Выберите чекапы</b><p>Рекомендованные варианты уже отмечены. Выбор можно изменить перед оформлением.</p><span class="metric2-mock-info"><b>✓ Контроль веса — базовый</b><small>Подходит по ответам анкеты и данным паспорта здоровья.</small></span><span class="metric2-mock-info"><b>✓ Здоровье сердца и сосудов</b><small>Не больше двух персональных рекомендаций.</small></span><div class="metric2-mock-actions">${action('Далее')}${action('Закрыть',true)}</div>`;
  else if (kind === 'result_existing') content = `<span class="metric2-mock-icon">▤</span><small>РЕЗУЛЬТАТЫ АНАЛИЗОВ</small><b>Введите номер пробирки</b><p>Чат уже открыт, а поверх него показано окно получения результатов. Если номер сохранён, поиск начинается автоматически.</p><span class="metric2-mock-input">Например, LAB-2026-0042</span>${action('Сохранить и продолжить')}`;
  else if (kind === 'result_welcome') content = `<span class="metric2-mock-icon">▤</span><small>РЕЗУЛЬТАТЫ ОБСЛЕДОВАНИЙ</small><b>Ваши анализы — в одном месте</b><p>Здесь можно получить документы по номеру пробирки, попросить помочь с расшифровкой и задать вопрос о результатах помощнику.</p><span class="metric2-mock-info"><b>Что понадобится</b><small>Индивидуальный номер пробирки, который сообщили во время медицинского осмотра.</small></span>${action('Далее')}`;
  else if (kind === 'result_messenger') content = `<span class="metric2-mock-icon">↗</span><small>СОХРАНИТЕ ДОСТУП</small><b>Войдите через мессенджер</b><p>Войдите через Telegram или MAX перед поиском пробирки. Так мы сохраним найденные документы, расшифровку и историю обращений.</p><ul><li>доступ к документам с телефона и компьютера;</li><li>история расшифровок и консультаций;</li><li>уведомление о готовности результатов.</li></ul>${action('Войти через мессенджер')}${action('Продолжить без входа',true)}`;
  else if (kind === 'result_tube') content = `<span class="metric2-mock-icon">№</span><small>ПОИСК РЕЗУЛЬТАТОВ</small><b>Введите номер пробирки</b><p>Он указан на вашей наклейке или был сообщён бригадой на медицинском осмотре.</p><span class="metric2-mock-input">Например, 123456</span>${action('Продолжить')}`;
  else if (kind === 'result_search') content = `<span class="metric2-mock-icon">⌕</span><small>ПРОВЕРЯЕМ НОМЕР</small><b>Ищем ваши результаты</b><p>Обычно это занимает несколько секунд.</p>`;
  else if (kind === 'result_found') content = `<span class="metric2-mock-icon">✓</span><small>ГОТОВО</small><b>Результаты найдены</b><p>Документы уже доступны. В чате можно попросить Ольгу помочь с расшифровкой или пригласить медицинского специалиста.</p><span class="metric2-mock-info"><b>▤ Результаты анализов</b><small>Открыть документ →</small></span>${action('Перейти в чат и получить консультацию')}`;
  else if (kind === 'result_not_found') content = `<span class="metric2-mock-icon">…</span><small>ПОКА НЕ ГОТОВЫ</small><b>Результаты ещё не найдены</b><p>По этому номеру документы пока не появились. Проверьте номер или запросите уведомление о готовности.</p><span class="metric2-mock-info"><b>Сообщим о готовности</b><small>Для уведомления нужен привязанный Telegram или MAX.</small></span>${action('Получить уведомление')}${action('Проверить ещё раз',true)}${action('Перейти в чат',true)}`;
  else if (kind === 'result_notification') content = `<span class="metric2-mock-icon">✓</span><small>ЗАПРОС СОХРАНЁН</small><b>Сообщим, когда результаты появятся</b><p>Уведомление будет связано с номером пробирки и вашим профилем.</p>${action('Перейти в чат')}`;
  else content = `<small>${escapeHtml(screen.stage || '')}</small><b>${escapeHtml(screen.title)}</b><p>${escapeHtml(screen.description || '')}</p>`;

  const standalone = ['welcome','registration','warning','masterclass_landing'].includes(kind);
  const questionIndex = metric2QuestionContent.findIndex(item => item.key === screen.question_key);
  const stage = kind === 'appearance' ? 'Настройка'
    : kind === 'not_medical_exam_info' ? 'Анкета'
    : kind.startsWith('question_') ? 'Анкета'
    : kind === 'exam_catalog' ? 'Описание чек-апов'
    : kind === 'questionnaire_processing_c' ? 'Подготовка рекомендаций'
    : kind === 'questionnaire_results_c' ? 'Рекомендации'
    : ['exam_objection','exam_objection_marketer','exam_selection','exam_selection_marketer','exam_selection_marketer_c','exam_selection_no_questionnaire','exam_results_preview'].includes(kind) ? 'Обследования'
    : ['payment','payment_processing','payment_success','payment_result','payment_unavailable'].includes(kind) ? 'Оплата'
    : ['health_passport_offer','health_passport_ready','health_passport_checkups'].includes(kind) ? 'Паспорт здоровья'
    : ['completion','completion_skipped'].includes(kind) ? 'Готово'
    : kind.startsWith('result_') ? (screen.stage || 'Результаты').replace('Результаты · ', '')
    : (screen.stage || '').split(' · ')[0] || 'Анкета';
  const progress = kind === 'appearance' ? 2
    : kind === 'not_medical_exam_info' ? 8
    : kind.startsWith('question_') ? 5 + Math.round((Math.max(0,questionIndex) / metric2QuestionContent.length) * 60)
    : kind === 'questionnaire_processing_c' ? 90
    : kind === 'questionnaire_results_c' ? 100
    : ['exam_catalog','exam_objection','exam_objection_marketer'].includes(kind) ? 76
    : ['exam_selection','exam_selection_marketer','exam_selection_marketer_c','exam_selection_no_questionnaire','exam_results_preview'].includes(kind) ? 80
    : kind === 'payment' ? 92
    : kind === 'payment_processing' ? 96
    : kind === 'payment_result' ? 96
    : kind === 'payment_success' ? 100
    : kind === 'payment_unavailable' ? 92
    : ['completion','completion_skipped','health_passport_offer','health_passport_ready','health_passport_checkups'].includes(kind) ? 100
    : kind === 'result_welcome' ? 12 : kind === 'result_messenger' ? 32
    : kind === 'result_tube' ? 54 : kind === 'result_search' ? 72
    : kind === 'result_not_found' ? 88 : kind.startsWith('result_') ? 100 : 0;
  const appHeader = standalone ? '' : `<div class="metric2-phone-app"><span class="metric2-phone-brand"><b>К</b><span><strong>Консилиум</strong><small>Персональный старт</small></span></span><em>${escapeHtml(stage)}</em></div><div class="metric2-phone-progress"><i style="width:${progress}%"></i></div>`;
  const safety = standalone ? '' : '<div class="metric2-phone-safety">Медицинская деятельность осуществляется на основании лицензий № Л041-01197-26/00343424 и № Л041-01050-61/00339366. Данные используются для персонализации ответов. Сервис не заменяет очную диагностику и экстренную помощь.</div>';
  return `<div class="metric2-phone ${kind}${large ? ' large' : ''}"><div class="metric2-phone-status"><span>11:37</span><span>● ▰</span></div>${appHeader}<div class="metric2-phone-content">${content}</div>${safety}<div class="metric2-phone-home"></div></div>`;
}

function renderMetric2(data) {
  data = {
    ...data,
    screens:(data.screens || []).map(screen => screen.id === 'question_company_inn'
      ? {...screen,actions:(screen.actions || []).filter(action => action.id !== 'skip')}
      : screen),
  };
  latestMetric2Data = data;
  $('#metric2AdminView').classList.remove('awaiting-period');
  $('#metric2PeriodPrompt').classList.add('hidden');
  metric2ActiveFlow = ['result','experiment','marketer_b','marketer_c','reoffer','masterclass'].includes(data.flow) ? data.flow : 'standard';
  const resultFlow = metric2ActiveFlow === 'result';
  const marketerBFlow = ['experiment','marketer_b'].includes(metric2ActiveFlow);
  const marketerCFlow = metric2ActiveFlow === 'marketer_c';
  const experimentFlow = marketerBFlow || marketerCFlow;
  const reofferFlow = metric2ActiveFlow === 'reoffer';
  const masterclassFlow = metric2ActiveFlow === 'masterclass';
  const standardFlow = !resultFlow && !experimentFlow && !reofferFlow && !masterclassFlow;
  $('#metric2StandardFlow').classList.toggle('active', !resultFlow && !experimentFlow && !reofferFlow && !masterclassFlow);
  $('#metric2StandardFlow').setAttribute('aria-selected', String(!resultFlow && !experimentFlow && !reofferFlow && !masterclassFlow));
  $('#metric2ResultFlow').classList.toggle('active', resultFlow);
  $('#metric2ResultFlow').setAttribute('aria-selected', String(resultFlow));
  $('#metric2ExperimentFlow').classList.toggle('active', marketerBFlow);
  $('#metric2ExperimentFlow').setAttribute('aria-selected', String(marketerBFlow));
  $('#metric2MarketerCFlow').classList.toggle('active', marketerCFlow);
  $('#metric2MarketerCFlow').setAttribute('aria-selected', String(marketerCFlow));
  $('#metric2ReofferFlow').classList.toggle('active', reofferFlow);
  $('#metric2ReofferFlow').setAttribute('aria-selected', String(reofferFlow));
  $('#metric2MasterclassFlow').classList.toggle('active', masterclassFlow);
  $('#metric2MasterclassFlow').setAttribute('aria-selected', String(masterclassFlow));
  $('#metric2StandardTestNote').classList.toggle('hidden', !standardFlow);
  $('#metric2ExperimentNote').classList.toggle('hidden', !experimentFlow);
  $('#metric2ReofferDiagnostics').classList.toggle('hidden', !reofferFlow);
  $('#metric2MasterclassStats').classList.toggle('hidden', !masterclassFlow);
  $('#metric2MasterclassTestNote').classList.toggle('hidden', !masterclassFlow);
  if (standardFlow) {
    const link = `${location.origin}/?preview_funnel=control`;
    $('#metric2StandardTestLink').textContent = link;
    $('#metric2StandardTestLink').dataset.link = link;
    $('#metric2StandardTestLinkOpen').href = link;
  }
  if (experimentFlow) {
    const link = `${location.origin}/?preview_funnel=marketer&preview_marketer_variant=${marketerCFlow ? 'c' : 'b'}`;
    $('#metric2ExperimentLink').textContent = link;
    $('#metric2ExperimentLink').dataset.link = link;
    $('#metric2ExperimentLinkOpen').href = link;
    $('#metric2ExperimentLinkOpen').textContent = marketerCFlow ? 'Открыть тестовую ветку C' : 'Открыть тестовую ветку B';
    $('#metric2ExperimentLinkTitle').textContent = marketerCFlow
      ? 'Тестовая ссылка новой ветки C'
      : 'Тестовая ссылка текущей ветки B';
    $('#metric2ExperimentLinkDescription').textContent = marketerCFlow
      ? 'Открывает новый экран результатов анкеты и следующий за ним выбор анализов. Ссылка обходит распределение 50/50 и не меняет закреплённый вариант пользователя.'
      : 'Открывает текущую ветку маркетолога B. Ссылка обходит распределение 50/50 и не меняет закреплённый вариант пользователя.';
  }
  $('#metric2FlowEyebrow').textContent = resultFlow ? 'Ссылка /result' : masterclassFlow ? 'QR-коды мастер-классов' : marketerCFlow ? 'Ветка маркетолога C' : marketerBFlow ? 'Ветка маркетолога B' : reofferFlow ? 'За день до медосмотра' : 'Обычная ссылка';
  $('#metric2FlowTitle').textContent = resultFlow ? 'Получение результатов анализов' : masterclassFlow ? 'Посадочная страница мастер-класса' : marketerCFlow ? 'Результаты анкеты и выбор анализов' : marketerBFlow ? 'Текущее предложение marketer' : reofferFlow ? 'Напоминание перед медосмотром' : 'Основной вариант анкеты';
  $('#metric2FlowDescription').textContent = resultFlow
    ? 'Отдельная воронка для пользователей, которые пришли по специальной ссылке за результатами. Обычное анкетирование сюда не входит.'
    : masterclassFlow
    ? 'Отдельная ветка пользователей, которые отсканировали QR-код конкретного предприятия и мастер-класса.'
    : marketerCFlow
    ? 'Новый путь C: результаты анкеты, персональный выбор анализов, удержание, оплата и финальный результат. Считаются только закреплённые за C пользователи.'
    : marketerBFlow
    ? 'Текущий путь B: предложение чек-апов, экран удержания, выбор оплаты и финальный результат. Считаются только закреплённые за B пользователи.'
    : reofferFlow
    ? 'Все пользователи с медосмотром на следующий день: оплатившие онлайн, выбравшие оплату на месте и пока ничего не выбравшие.'
    : 'Основная воронка новых пользователей: приветствие, регистрация, анкета, обследования и завершение. Переходы по ссылке /result сюда не входят.';
  const summary = $('#metric2Summary');
  const primarySummary = [
    [resultFlow ? 'Пришли по пути result' : masterclassFlow ? 'Открыли страницу мастер-класса' : experimentFlow ? 'Попали в вариант «маркетолог»' : reofferFlow ? 'Получили напоминание' : 'На первом экране',data.summary?.start_users || 0,'100% — база этой ветки'],
    [resultFlow ? 'Получили результат пути' : masterclassFlow ? 'Открыли Консилиум' : 'Дошли до завершения',data.summary?.reached_completion || 0,'уникальных пользователей'],
  ];
  const metricCards = items => items.map(([label,value,note]) => `<article class="analytics-metric"><span>${escapeHtml(label)}</span><strong>${typeof value === 'number' ? Number(value).toLocaleString('ru-RU') : escapeHtml(String(value))}</strong><small>${escapeHtml(note)}</small></article>`).join('');
  const metricGroup = (title,description,items,className = '') => `<section class="metric2-summary-group ${className}">
    <header class="metric2-summary-group-heading"><div><h3>${escapeHtml(title)}</h3><p>${escapeHtml(description)}</p></div></header>
    <div class="metric2-summary-group-grid">${metricCards(items)}</div>
  </section>`;
  summary.innerHTML = masterclassFlow
    ? metricGroup('Вход в мастер-класс','Переход от отдельной страницы мастер-класса к основному приложению.',primarySummary,'entry')
    : metricCards(primarySummary);
  if (marketerBFlow || marketerCFlow) {
    const business = data.summary?.marketer_business || {};
    summary.innerHTML += metricCards([
      ['Выбрали анализы',business.selected_users || 0,'уникальных пользователей'],
      ['Сумма выбранного',`${Number(business.selected_amount || 0).toLocaleString('ru-RU')} ₽`,'по текущему прайсу'],
      ['Успешно оплатили',business.paid_users || 0,'онлайн-плательщиков'],
      ['Онлайн-выручка',`${Number(business.online_revenue || 0).toLocaleString('ru-RU')} ₽`,'успешные нетестовые оплаты'],
    ]);
  }
  if (reofferFlow) {
    const reoffer = data.summary?.reoffer || {};
    const groupNames = {
      paid_online:'Оплатили онлайн', selected:'Выбрали, но не оплатили', unselected:'Ничего не выбрали',
    };
    summary.innerHTML += metricGroup(
      'Получатели напоминаний',
      'Разделение по состоянию заказа на момент формирования сообщения.',
      (reoffer.audience_groups || []).flatMap(item => [
        [`${groupNames[item.id] || item.label || item.id}: отправлено`,item.sent_users || 0,'уникальных пользователей'],
        [`${groupNames[item.id] || item.label || item.id}: доставлено`,item.delivered_users || 0,'в Telegram или MAX'],
        [`${groupNames[item.id] || item.label || item.id}: перешли`,item.clicked_users || 0,'нажали кнопку в сообщении'],
      ]),
      'pre-exam-groups',
    );
  }
  if (masterclassFlow) {
    const material = (data.screens || []).find(item => item.id === 'masterclass_burnout');
    const dialogResets = data.summary?.psychology_dialog_resets || {};
    const materialActions = Object.fromEntries(
      (material?.actions || []).map(item => [item.id, item]),
    );
    summary.innerHTML += metricGroup(
      'Материалы',
      'Отдельные полезные действия с материалами мастер-класса.',
      [['Скачали гайд',materialActions.download_guide?.users || 0,'уникальных пользователей']],
      'material',
    );
    summary.innerHTML += metricGroup(
      'Самопроверка',
      'Насколько пользователи взаимодействовали с десятью вопросами самопроверки.',
      [
        ['Не отвечали',materialActions.self_check_none?.users || 0,'открыли новую версию материала, но не выбрали ответ'],
        ['Начали',materialActions.self_check_started?.users || 0,'ответили хотя бы на один вопрос · учёт с новой версии'],
        ['Завершили',materialActions.self_check_completed?.users || 0,'ответили на все 10 вопросов · учёт с новой версии'],
      ],
      'self-check',
    );
    summary.innerHTML += metricGroup(
      'Чат с Витой',
      'Использование функции безвозвратной очистки психологического диалога.',
      [
        ['Очисток диалога',dialogResets.total_clicks || 0,'общее количество успешных очисток'],
        ['Пользователи',dialogResets.unique_users || 0,'уникальные пользователи, очищавшие диалог хотя бы один раз'],
      ],
      'vita-chat',
    );
    const testPath = String(data.masterclasses?.test_path || '');
    const testLink = testPath
      ? new URL(testPath, location.origin).href
      : String(data.masterclasses?.test_url || '');
    $('#metric2MasterclassTestLink').textContent = testLink || 'Ссылка пока недоступна';
    $('#metric2MasterclassTestLink').dataset.link = testLink;
    $('#metric2MasterclassTestLinkOpen').href = testLink || '/';
    $('#metric2MasterclassTestLinkOpen').classList.toggle('hidden', !testLink);
    $('#metric2MasterclassTestLinkCopy').disabled = !testLink;
    const table = $('#metric2MasterclassTable');
    table.replaceChildren();
    for (const item of data.masterclasses?.enterprises || []) {
      const row = document.createElement('tr');
      [item.company || '—',item.inn || '—',item.masterclass_name || item.masterclass_code || '—',item.users || 0,item.continued_users || 0,item.visit_count || 0].forEach(value => textCell(row,String(value)));
      table.append(row);
    }
    if (!(data.masterclasses?.enterprises || []).length) emptyTable(table,6);
  }
  const root = $('#metric2Flow');
  root.replaceChildren();
  const titleById = Object.fromEntries((data.screens || []).map(item => [item.id,item.title]));
  const logicalGroups = resultFlow
    ? [['result_existing','result_welcome'],['result_found','result_not_found']]
    : [['payment_success','payment_result','payment_unavailable'],['completion','completion_skipped']];
  const logicalGroupById = new Map();
  logicalGroups.forEach(group => group.forEach(id => logicalGroupById.set(id, group)));
  const desktopIds = (data.screens || []).map(screen => screen.id);
  if (!resultFlow && desktopIds.includes('payment_processing')) {
    desktopIds.splice(desktopIds.indexOf('payment_processing'), 1);
    const outcomeEnd = Math.max(...['payment_success','payment_result','payment_unavailable'].map(id => desktopIds.indexOf(id)));
    desktopIds.splice(outcomeEnd + 1, 0, 'payment_processing');
  }
  const desktopOrder = new Map(desktopIds.map((id,index) => [id,index + 1]));
  const desktopLevel = new Map();
  const completedGroups = new Set();
  let desktopSequence = 0;
  for (const id of desktopIds) {
    const screen = (data.screens || []).find(item => item.id === id);
    const group = logicalGroupById.get(id);
    if (group) {
      const groupKey = group.join('|');
      if (!completedGroups.has(groupKey)) {
        desktopSequence += 1;
        completedGroups.add(groupKey);
        group.forEach(groupId => desktopLevel.set(groupId, desktopSequence));
      }
    } else if (screen && (!screen.branch || screen.display_as_main)) {
      desktopSequence += 1;
      desktopLevel.set(id, desktopSequence);
    }
  }
  let mainSequence = 0;
  for (const screen of (data.screens || [])) {
    const logicalGroup = logicalGroupById.get(screen.id);
    const visualBranch = Boolean(screen.branch && !screen.display_as_main && !logicalGroup);
    if (!visualBranch) mainSequence += 1;
    const item = document.createElement('article');
    item.className = `metric2-screen-row${visualBranch ? ' branch' : ''}${logicalGroup ? ` metric2-logical-level metric2-logical-level-${logicalGroup.length}` : ''}`;
    item.style.setProperty('--metric2-desktop-order', desktopOrder.get(screen.id) || 999);
    if (screen.branch) item.dataset.parent = screen.parent_id || '';
    const sequence = document.createElement('div'); sequence.className = 'metric2-sequence';
    sequence.innerHTML = `<span><b class="metric2-sequence-default">${visualBranch ? '↳' : mainSequence}</b><b class="metric2-sequence-desktop">${logicalGroup ? desktopLevel.get(screen.id) : visualBranch ? '↳' : desktopLevel.get(screen.id) || mainSequence}</b></span><i></i>`;
    const open = document.createElement('button'); open.type = 'button'; open.className = 'metric2-screen-open'; open.dataset.metric2Screen = screen.id;
    open.innerHTML = metric2PreviewMarkup(screen);
    const stats = document.createElement('div'); stats.className = 'metric2-screen-stats';
    const comparison = screen.root ? 'Первый экран этого пути — база расчёта'
      : screen.branch ? `${screen.percent_of_parent}% от экрана «${escapeHtml(titleById[screen.parent_id] || 'родительский экран')}»`
      : `${screen.percent_of_parent}% от предыдущего основного экрана`;
    const dropoff = screen.root ? '' : `<div class="metric2-row-dropoff"><b>Не перешли на этот экран: ${Number(screen.dropoff_users || 0).toLocaleString('ru-RU')} из ${Number(screen.comparison_users || 0).toLocaleString('ru-RU')}</b><span class="metric2-dropoff-percent"><span>${Number(screen.dropoff_percent_of_parent || 0).toLocaleString('ru-RU')}% от предыдущего</span><span>${Number(screen.dropoff_percent_of_start || 0).toLocaleString('ru-RU')}% от первого</span></span><small><span>Выбрали другой путь: ${Number(screen.alternate_path_users || 0).toLocaleString('ru-RU')}</span><span>Остановились на предыдущем: ${Number(screen.actual_dropoff_users || 0).toLocaleString('ru-RU')}</span></small></div>`;
    const quality = screen.data_quality === 'incomplete'
      ? `<span class="metric2-quality incomplete">Неполные данные · ${Number(screen.incomplete_transition_users || 0).toLocaleString('ru-RU')}</span>`
      : '<span class="metric2-quality complete">Маршрут полный</span>';
    stats.innerHTML = `<span class="metric2-stage">${visualBranch ? 'Ответвление · ' : ''}${escapeHtml(screen.stage || '')}</span>${quality}<h3>${escapeHtml(screen.title)}</h3><div class="metric2-reach"><strong>${Number(screen.percent_of_start || 0).toLocaleString('ru-RU')}%</strong><span>от первого экрана</span></div><p><b>${Number(screen.users || 0).toLocaleString('ru-RU')}</b> пользователей · ${comparison}</p>${dropoff}<div class="metric2-reach-track"><i style="width:${Math.min(100,Number(screen.percent_of_start || 0))}%"></i></div><button type="button" data-metric2-screen="${escapeHtml(screen.id)}">Открыть экран и всю статистику →</button>`;
    item.append(sequence,open,stats); root.append(item);
  }
  if (!(data.screens || []).length) root.innerHTML = `<p class="form-error">Пока нет данных по ветке «${resultFlow ? 'Ссылка result' : experimentFlow ? 'Эксперимент' : 'Обычная ссылка'}»</p>`;
  fillAnalyticsSelect('#metric2Device',data.filter_options?.devices || [],'Все устройства');
  fillAnalyticsSelect('#metric2Method',data.filter_options?.methods || [],'Все способы');
  fillAnalyticsSelect('#metric2Source',data.filter_options?.sources || [],'Все источники');
}

function openMetric2Screen(screenId) {
  const screen = latestMetric2Data?.screens?.find(item => item.id === screenId);
  if (!screen) return;
  const titleById = Object.fromEntries(latestMetric2Data.screens.map(item => [item.id,item.title]));
  $('#metric2ModalPreview').innerHTML = metric2PreviewMarkup(screen,true);
  $('#metric2ModalStage').textContent = screen.stage || '';
  const quality = $('#metric2ModalQuality');
  quality.className = `metric2-quality ${screen.data_quality === 'incomplete' ? 'incomplete' : 'complete'}`;
  quality.textContent = screen.data_quality === 'incomplete'
    ? `Неполные данные маршрута · ${Number(screen.incomplete_transition_users || 0).toLocaleString('ru-RU')} пользователей`
    : 'Маршрут полный';
  $('#metric2ModalTitle').textContent = screen.title;
  $('#metric2ModalDescription').textContent = screen.description || '';
  const comparisonTitle = screen.comparison_id ? titleById[screen.comparison_id] || 'предыдущий экран' : '';
  const finishLabel = screen.terminal ? 'Завершили путь здесь' : 'Не перешли дальше';
  $('#metric2ModalReach').innerHTML = `
    <article><span>Пришли на экран</span><strong>${Number(screen.users || 0).toLocaleString('ru-RU')}</strong><small><span>${Number(screen.percent_of_start || 0).toLocaleString('ru-RU')}% от первого</span>${screen.comparison_id ? `<span>${Number(screen.percent_of_parent || 0).toLocaleString('ru-RU')}% от «${escapeHtml(comparisonTitle)}»</span>` : ''}</small></article>
    <article><span>Перешли на другой экран</span><strong>${Number(screen.outgoing_users || 0).toLocaleString('ru-RU')}</strong><small><span>${Number(screen.outgoing_percent_of_screen || 0).toLocaleString('ru-RU')}% от этого экрана</span><span>${Number(screen.outgoing_percent_of_start || 0).toLocaleString('ru-RU')}% от первого</span></small></article>
    <article class="${screen.terminal ? 'terminal' : 'dropoff'}"><span>${finishLabel}</span><strong>${Number(screen.stopped_users || 0).toLocaleString('ru-RU')}</strong><small><span>${Number(screen.stopped_percent_of_screen || 0).toLocaleString('ru-RU')}% от этого экрана</span><span>${Number(screen.stopped_percent_of_start || 0).toLocaleString('ru-RU')}% от первого</span></small></article>
    ${screen.comparison_id ? `<article class="dropoff"><span>Не перешли на этот экран</span><strong>${Number(screen.dropoff_users || 0).toLocaleString('ru-RU')} из ${Number(screen.comparison_users || 0).toLocaleString('ru-RU')}</strong><small><span>${Number(screen.dropoff_percent_of_parent || 0).toLocaleString('ru-RU')}% от «${escapeHtml(comparisonTitle)}»</span><span>${Number(screen.dropoff_percent_of_start || 0).toLocaleString('ru-RU')}% от первого</span><span>Другой путь: ${Number(screen.alternate_path_users || 0).toLocaleString('ru-RU')}</span><span>Остановились на предыдущем: ${Number(screen.actual_dropoff_users || 0).toLocaleString('ru-RU')}</span></small></article>` : ''}`;
  const actions = $('#metric2ModalActions'); actions.replaceChildren();
  const actionGroups = [
    {mode:'final_transition', title:'Итоговый переход', note:'Для каждого пользователя учитывается только последнее действие, определившее дальнейший путь.'},
    {mode:'final_choice', title:'Итоговый выбор', note:'Если пользователь менял выбор, учитывается только последний вариант.'},
    {mode:'interaction', title:'Дополнительные действия', note:'Один пользователь может выполнить несколько таких действий, поэтому эти строки не нужно складывать между собой.'},
  ];
  for (const group of actionGroups) {
    const groupActions = (screen.actions || []).filter(action => (action.counting_mode || 'interaction') === group.mode);
    if (!groupActions.length) continue;
    const section = document.createElement('section'); section.className = `metric2-action-group ${group.mode}`;
    section.innerHTML = `<h4>${group.title}</h4><p>${group.note}</p>`;
    for (const action of groupActions) {
      const target = action.target ? titleById[action.target] : action.target_label;
      const row = document.createElement('article'); row.className = 'metric2-action-row';
      row.innerHTML = `<div><strong>${escapeHtml(action.label)}</strong><b>${Number(action.percent_of_screen || 0).toLocaleString('ru-RU')}%</b></div><div class="metric2-action-track"><i style="width:${Math.min(100,Number(action.percent_of_screen || 0))}%"></i></div><p>${Number(action.users || 0).toLocaleString('ru-RU')} уникальных пользователей · ${Number(action.percent_of_start || 0).toLocaleString('ru-RU')}% от первого${target ? ` · действие ведёт → ${escapeHtml(target)}` : ''}</p>`;
      section.append(row);
    }
    actions.append(section);
  }
  if (!(screen.actions || []).length) actions.innerHTML = '<p class="form-error">На этом экране нет отдельных действий</p>';
  const transitions = $('#metric2ModalTransitions'); transitions.replaceChildren();
  const routeNote = document.createElement('p');
  routeNote.className = 'metric2-route-note';
  routeNote.textContent = 'Маршрут построен по последнему решению пользователя на каждом экране. Промежуточные клики, отменённые последующим выбором, в итоговый путь не входят. Для старых клиентов переход может быть восстановлен по подтверждённому серверному действию.';
  transitions.append(routeNote);
  const transitionSection = (title,items,direction) => {
    const section = document.createElement('section');
    section.innerHTML = `<h4>${title}</h4>`;
    const list = document.createElement('div'); list.className = 'metric2-transition-list';
    for (const item of items || []) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = `metric2-transition-row${item.direct === false ? ' incomplete' : ''}`;
      row.dataset.metric2Screen = item.screen_id;
      row.setAttribute('aria-label', `Открыть экран «${item.title}»`);
      const localPercent = direction === 'in' ? item.percent_of_source : item.percent_of_screen;
      row.innerHTML = `${item.direct === false ? '<em>Неполный маршрут</em>' : ''}<div><strong>${escapeHtml(item.title)}</strong><span><b>${Number(item.users || 0).toLocaleString('ru-RU')}</b><i aria-hidden="true">→</i></span></div><p><span>${Number(localPercent || 0).toLocaleString('ru-RU')}% ${direction === 'in' ? 'от исходного экрана' : 'от этого экрана'}</span><span>${Number(item.percent_of_start || 0).toLocaleString('ru-RU')}% от первого экрана</span></p><small>${escapeHtml(item.explanation || '')}</small>`;
      list.append(row);
    }
    if (!(items || []).length) list.innerHTML = `<p class="form-error">${direction === 'in' ? 'Это первый экран или переходов пока нет' : 'Переходов на другие экраны пока нет'}</p>`;
    section.append(list); transitions.append(section);
  };
  const incomingTransitions = screen.incoming_transitions || [];
  const outgoingTransitions = screen.outgoing_transitions || [];
  transitionSection('Откуда пришли — финальный путь', incomingTransitions.filter(item => item.direct !== false), 'in');
  transitionSection('Куда перешли — финальный путь', outgoingTransitions.filter(item => item.direct !== false), 'out');
  const incompleteTransitions = [
    ...incomingTransitions.filter(item => item.direct === false).map(item => ({...item, gapDirection: 'in'})),
    ...outgoingTransitions.filter(item => item.direct === false).map(item => ({...item, gapDirection: 'out'})),
  ];
  if (incompleteTransitions.length) {
    const section = document.createElement('section');
    section.className = 'metric2-incomplete-section';
    section.innerHTML = '<h4>Неполные связи данных</h4><p>Это не прямые переходы. В истории этих пользователей отсутствуют обязательные промежуточные экраны.</p>';
    const list = document.createElement('div');
    list.className = 'metric2-transition-list';
    for (const item of incompleteTransitions) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'metric2-transition-row incomplete';
      row.dataset.metric2Screen = item.screen_id;
      row.setAttribute('aria-label', `Открыть связанный экран «${item.title}»`);
      const localPercent = item.gapDirection === 'in' ? item.percent_of_source : item.percent_of_screen;
      row.innerHTML = `<em>${item.gapDirection === 'in' ? 'До этого экрана' : 'После этого экрана'} · неполный маршрут</em><div><strong>${escapeHtml(item.title)}</strong><span><b>${Number(item.users || 0).toLocaleString('ru-RU')}</b><i aria-hidden="true">→</i></span></div><p><span>${Number(localPercent || 0).toLocaleString('ru-RU')}% ${item.gapDirection === 'in' ? 'от связанного экрана' : 'от этого экрана'}</span><span>${Number(item.percent_of_start || 0).toLocaleString('ru-RU')}% от первого экрана</span></p><small>${escapeHtml(item.explanation || '')}</small>`;
      list.append(row);
    }
    section.append(list);
    transitions.append(section);
  }
  $('#metric2Modal').classList.remove('hidden');
  document.body.classList.add('metric2-modal-open');
  $('.metric2-modal-close').focus();
}

function closeMetric2Modal() {
  $('#metric2Modal').classList.add('hidden');
  document.body.classList.remove('metric2-modal-open');
}

function metric2PeriodSelection() {
  const period = $('#metric2Period').value;
  const dateFrom = $('#metric2DateFrom').value;
  const dateTo = $('#metric2DateTo').value;
  return {period,dateFrom,dateTo,selected:Boolean(period || dateFrom || dateTo)};
}

function showMetric2PeriodPrompt() {
  const selection = metric2PeriodSelection();
  $('#metric2Apply').disabled = !selection.selected;
  const selectedTab = {
    standard:'#metric2StandardFlow', result:'#metric2ResultFlow',
    masterclass:'#metric2MasterclassFlow', marketer_b:'#metric2ExperimentFlow',
    marketer_c:'#metric2MarketerCFlow', reoffer:'#metric2ReofferFlow',
  }[metric2ActiveFlow] || '#metric2StandardFlow';
  document.querySelectorAll('.metric2-flow-tabs button').forEach(button => {
    const active = button.matches(selectedTab);
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
  });
  if (latestMetric2Data) return;
  $('#metric2AdminView').classList.add('awaiting-period');
  $('#metric2PeriodPrompt').classList.remove('hidden');
}

async function loadMetric2(flow = metric2ActiveFlow) {
  metric2ActiveFlow = ['result','experiment','marketer_b','marketer_c','reoffer','masterclass'].includes(flow) ? flow : 'standard';
  closeMetric2Modal();
  const selection = metric2PeriodSelection();
  if (!selection.selected) {
    showMetric2PeriodPrompt();
    return;
  }
  const loadingLabel = metric2ActiveFlow === 'result' ? 'Строим путь получения результатов…'
    : metric2ActiveFlow === 'masterclass' ? 'Строим путь мастер-классов…'
    : ['experiment','marketer_b','marketer_c'].includes(metric2ActiveFlow) ? 'Строим путь воронки маркетолога…'
    : metric2ActiveFlow === 'reoffer' ? 'Строим путь напоминаний перед медосмотром…' : 'Строим обычный стартовый путь…';
  return withPanelLoading('#metric2AdminView', async () => {
    const params = new URLSearchParams({period:selection.period || 'all',flow:metric2ActiveFlow});
    for (const [key,selector] of [['device','#metric2Device'],['method','#metric2Method'],['source','#metric2Source']]) {
      if ($(selector).value) params.set(key,$(selector).value);
    }
    appendDateRange(params, '#metric2DateFrom', '#metric2DateTo');
    const requestedFlow = metric2ActiveFlow;
    const report = await adminReportFetch(`/api/admin/metric2?${params}`, loadingLabel);
    if (requestedFlow === metric2ActiveFlow) {
      renderMetric2(report);
      if (requestedFlow === 'reoffer') await loadCheckupReofferDiagnostics();
    }
  }, loadingLabel);
}

function showReofferDiagnosticStatus(message, error = false) {
  const status = $('#reofferDiagnosticStatus');
  status.textContent = message;
  status.classList.toggle('error', error);
  status.classList.toggle('hidden', !message);
}

function renderCheckupReofferDiagnostics(data) {
  const settings = data.settings || {};
  const schedule = data.schedule || {};
  const outbox = data.outbox || {};
  const linked = data.linked_messengers || {};
  $('#reofferEnabled').checked = Boolean(settings.enabled);
  const checks = Object.values(data.checks || {});
  const healthy = checks.length > 0 && checks.every(Boolean);
  const badge = $('#reofferHealthBadge');
  badge.className = `reoffer-health-badge ${healthy ? 'good' : settings.enabled ? 'error' : ''}`;
  badge.textContent = healthy ? 'Система работает' : settings.enabled ? 'Нужна проверка' : 'Отправка выключена';
  const pending = Number(outbox.pending || 0) + Number(outbox.delivering || 0);
  const messengerText = [
    linked.telegram ? `Telegram: ${Number(linked.telegram).toLocaleString('ru-RU')}` : '',
    linked.max ? `MAX: ${Number(linked.max).toLocaleString('ru-RU')}` : '',
  ].filter(Boolean).join(' · ') || 'нет привязанных аккаунтов';
  const groups = data.audience_groups || {};
  const scheduledGroups = data.scheduled_audience_groups || {};
  const groupNote = values => `оплачено: ${Number(values.paid_online || 0).toLocaleString('ru-RU')} · выбрано: ${Number(values.selected || 0).toLocaleString('ru-RU')} · не выбрано: ${Number(values.unselected || 0).toLocaleString('ru-RU')}`;
  const cards = [
    ['Режим', settings.enabled ? 'Включено' : 'Выключено', settings.updated_at ? `изменено ${formatDate(settings.updated_at)}` : 'настройка по умолчанию'],
    ['График chelovekgrafik', `${Number(schedule.rows || 0).toLocaleString('ru-RU')} строк`, `${Number(schedule.inns || 0).toLocaleString('ru-RU')} ИНН · синхронизация ${formatDate(schedule.last_synced_at)}`],
    ['Ближайшая отправка', `${Number(data.pending_today || 0).toLocaleString('ru-RU')} пользователей`, `медосмотр ${data.tomorrow || 'завтра'} · ${groupNote(groups)}`],
    ['Следующий запуск', `${Number(data.scheduled_tomorrow || 0).toLocaleString('ru-RU')} пользователей`, `медосмотр ${data.day_after_tomorrow || 'послезавтра'} · ${groupNote(scheduledGroups)}`],
    ['Отправлено', Number(data.sent_total || 0).toLocaleString('ru-RU'), `последняя отправка ${formatDate(data.last_sent_at)}`],
    ['Очередь мессенджеров', pending.toLocaleString('ru-RU'), `повторных ошибок: ${Number(outbox.errors || 0).toLocaleString('ru-RU')} · исчерпано попыток: ${Number(outbox.exhausted || 0).toLocaleString('ru-RU')}`],
    ['Привязанные мессенджеры', Number(Object.values(linked).reduce((sum,value) => sum + Number(value || 0),0)).toLocaleString('ru-RU'), messengerText],
    ['Диапазон графика', schedule.first_date || '—', schedule.last_date ? `по ${schedule.last_date}` : 'данных пока нет'],
  ];
  $('#reofferDiagnosticGrid').innerHTML = cards.map(([label,value,note]) => `<article class="reoffer-diagnostic-item"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong><small>${escapeHtml(note)}</small></article>`).join('');
}

async function loadCheckupReofferDiagnostics() {
  const data = await adminFetch('/api/admin/checkup-reoffers');
  renderCheckupReofferDiagnostics(data);
  return data;
}

async function saveCheckupReofferSettings() {
  const enabled = $('#reofferEnabled').checked;
  await adminFetch('/api/admin/checkup-reoffers/settings', undefined, {
    method:'POST', body:JSON.stringify({enabled}),
  });
  showReofferDiagnosticStatus(enabled ? 'Автоматические напоминания включены.' : 'Автоматические напоминания выключены.');
  await loadCheckupReofferDiagnostics();
}

async function checkExaminationSchedule() {
  showReofferDiagnosticStatus('Проверяем доступность chelovekgrafik и обновляем график…');
  const data = await adminFetch('/api/admin/checkup-reoffers/check-schedule', undefined, {
    method:'POST', body:'{}',
  });
  showReofferDiagnosticStatus(`chelovekgrafik доступен: получено ${Number(data.sync?.rows || 0).toLocaleString('ru-RU')} строк из ${Number(data.sync?.sheets || 0).toLocaleString('ru-RU')} таблиц.`);
  await loadCheckupReofferDiagnostics();
}

async function sendCheckupReofferTest() {
  const identifier = $('#reofferTestIdentifier').value.trim();
  const audience_group = $('#reofferTestAudienceGroup').value;
  if (!identifier) throw new Error('Укажите chel_id или ИНН пользователя');
  if (!window.confirm(`Отправить тестовое сообщение пользователю ${identifier}?`)) return;
  const data = await adminFetch('/api/admin/checkup-reoffers/test-send', undefined, {
    method:'POST', body:JSON.stringify({identifier,audience_group}),
  });
  const providers = (data.messenger_providers || []).join(', ') || 'нет — сообщение создано только в чате';
  const groupLabels = {paid_online:'оплачено онлайн',selected:'выбрано без онлайн-оплаты',unselected:'ничего не выбрано'};
  showReofferDiagnosticStatus(`Тест отправлен: сценарий «${groupLabels[data.audience_group] || data.audience_group}», мессенджеры: ${providers}.`);
  await loadCheckupReofferDiagnostics();
}

function broadcastPayload() {
  const kind = $('#broadcastKind').value;
  return {
    kind,
    provider_scope:$('#broadcastProvider').value,
    title:$('#broadcastTitle').value.trim(),
    body:$('#broadcastBody').value.trim(),
    button_label:kind === 'consultation'
      ? 'Записаться на консультацию'
      : $('#broadcastButtonLabel').value.trim(),
    options:$('#broadcastOptions').value.split('\n').map(value => value.trim()).filter(Boolean),
  };
}

function showBroadcastStatus(message = '', error = false) {
  const node = $('#broadcastStatus');
  node.textContent = message;
  node.classList.toggle('hidden', !message);
  node.classList.toggle('error', error);
}

function renderBroadcastPreview() {
  const payload = broadcastPayload();
  const isPoll = payload.kind === 'poll';
  const isConsultation = payload.kind === 'consultation';
  $('#broadcastButtonLabelWrap').classList.toggle('hidden', isPoll || isConsultation);
  $('#broadcastOptionsWrap').classList.toggle('hidden', !isPoll);
  $('#broadcastBodyLength').textContent = String($('#broadcastBody').value.length);
  const options = payload.options.slice(0,10);
  $('#broadcastPreview').innerHTML = `
    <small>${isConsultation ? 'Предпросмотр предложения консультации' : 'Предпросмотр'}</small>
    <strong>${escapeHtml(payload.title || 'Консилиум')}</strong>
    <p>${escapeHtml(payload.body || 'Здесь появится текст рассылки').replace(/\n/g,'<br>')}</p>
    <div>${isPoll
      ? (options.length ? options.map(value => `<span>${escapeHtml(value)}</span>`).join('') : '<em>Добавьте варианты ответа</em>')
      : `<span>${escapeHtml(payload.button_label || 'Открыть Консилиум')}</span>`}</div>`;
}

function handleBroadcastKindChange() {
  const consultation = $('#broadcastKind').value === 'consultation';
  if (consultation) {
    if (!$('#broadcastBody').value.trim()) {
      $('#broadcastBody').value = 'Запишитесь на консультацию Татьяны Витальевны — врача-терапевта, эндокринолога. Для клиентов Консилиума действует постоянная скидка 50%: стоимость 900 ₽ вместо 1 800 ₽. После оплаты врач получит заявку и свяжется с вами для согласования даты и формата консультации.';
    }
    if (!$('#broadcastTitle').value.trim() || $('#broadcastTitle').value.trim() === 'Консилиум') {
      $('#broadcastTitle').value = 'Консультация Татьяны Витальевны';
    }
    $('#broadcastButtonLabel').value = 'Записаться на консультацию';
  } else if ($('#broadcastButtonLabel').value === 'Записаться на консультацию') {
    $('#broadcastButtonLabel').value = 'Открыть Консилиум';
  }
  renderBroadcastPreview();
}

function renderBroadcasts(data) {
  const audience = data.audience || {};
  broadcastAudienceSnapshot = {
    users:Number(audience.users || 0),
    telegram:Number(audience.telegram || 0),
    max:Number(audience.max || 0),
  };
  $('#broadcastAudience').innerHTML = `
    <div><strong>${formatTokens(audience.users)}</strong><span>уникальных пользователей</span></div>
    <div><strong>${formatTokens(audience.telegram)}</strong><span>доступны в Telegram</span></div>
    <div><strong>${formatTokens(audience.max)}</strong><span>доступны в MAX</span></div>`;
  const root = $('#broadcastHistory');
  const campaigns = data.campaigns || [];
  if (!campaigns.length) {
    root.innerHTML = '<div class="broadcast-empty"><strong>Рассылок пока нет</strong><span>Создайте сообщение, предложение консультации или голосование слева.</span></div>';
    return;
  }
  root.innerHTML = campaigns.map(item => {
    const deliveries = Number(item.recipient_deliveries || 0);
    const sent = Number(item.sent || 0);
    const failed = Number(item.failed || 0);
    const pending = Number(item.pending || 0);
    const uniqueClicks = Number(item.unique_clicks || 0);
    const clickRate = Number(item.recipient_users || 0)
      ? Math.round(uniqueClicks * 1000 / Number(item.recipient_users)) / 10 : 0;
    const voters = Number(item.voters || 0);
    const options = (item.options || []).map(option => {
      const votes = Number(option.votes || 0);
      const percent = voters ? Math.round(votes * 1000 / voters) / 10 : 0;
      return `<div class="broadcast-option-result"><span>${escapeHtml(option.label)}</span><b>${formatTokens(votes)} · ${percent.toLocaleString('ru-RU')}%</b><i><u style="width:${Math.min(100,percent)}%"></u></i></div>`;
    }).join('');
    const status = item.status === 'completed' ? 'Завершена' : item.status === 'sending' ? 'Отправляется' : 'В очереди';
    return `<article class="broadcast-campaign-card">
      <header><div><small>${item.kind === 'poll' ? 'Голосование' : item.destination === 'consultations' ? 'Предложение консультации' : 'Сообщение'} · ${formatDate(item.created_at)}</small><h3>${escapeHtml(item.title)}</h3></div><span class="broadcast-campaign-status ${escapeHtml(item.status)}">${status}</span></header>
      <p>${escapeHtml(item.body).replace(/\n/g,'<br>')}</p>
      <div class="broadcast-delivery-stats"><span><b>${formatTokens(item.recipient_users)}</b> пользователей</span><span><b>${formatTokens(sent)}</b> доставлено</span><span><b>${formatTokens(pending)}</b> ожидает</span><span><b>${formatTokens(failed)}</b> ошибок</span></div>
      ${item.kind === 'message'
        ? `<div class="broadcast-result-highlight"><strong>${formatTokens(uniqueClicks)}</strong><span>уникальных переходов · ${clickRate.toLocaleString('ru-RU')}% аудитории</span><small>Всего нажатий: ${formatTokens(item.total_clicks)}</small></div>`
        : `<div class="broadcast-result-highlight"><strong>${formatTokens(voters)}</strong><span>пользователей проголосовали</span></div><div class="broadcast-option-results">${options}</div>`}
      <footer>Отправок: ${formatTokens(deliveries)} · канал: ${item.provider_scope === 'all' ? 'Telegram и MAX' : item.provider_scope === 'telegram' ? 'Telegram' : 'MAX'}</footer>
    </article>`;
  }).join('');
}

async function loadBroadcasts() {
  const data = await adminFetch('/api/admin/broadcasts');
  renderBroadcasts(data);
}

async function submitBroadcast(event) {
  event.preventDefault();
  const payload = broadcastPayload();
  const optionsCount = payload.options.length;
  if (payload.kind === 'poll' && (optionsCount < 2 || optionsCount > 10)) {
    return showBroadcastStatus('Для голосования укажите от 2 до 10 вариантов.', true);
  }
  const audienceCount = payload.provider_scope === 'telegram'
    ? broadcastAudienceSnapshot.telegram
    : payload.provider_scope === 'max'
      ? broadcastAudienceSnapshot.max
      : broadcastAudienceSnapshot.users;
  const confirmation = prompt(
    `Массовая рассылка будет поставлена в очередь для ${formatTokens(audienceCount)} пользователей.\n\nЭто действие начнёт отправку сообщений. Для подтверждения введите слово ОТПРАВИТЬ`,
    '',
  );
  if (String(confirmation || '').trim().toUpperCase() !== 'ОТПРАВИТЬ') {
    showBroadcastStatus('Массовая рассылка отменена.');
    return;
  }
  payload.confirmation = 'ОТПРАВИТЬ';
  const button = $('#broadcastSendButton');
  button.disabled = true;
  showBroadcastStatus('Ставим рассылку в очередь…');
  try {
    const result = await adminFetch('/api/admin/broadcasts',undefined,{
      method:'POST',body:JSON.stringify(payload),
    });
    showBroadcastStatus(`Рассылка поставлена в очередь: ${formatTokens(result.users)} пользователей, ${formatTokens(result.recipients)} отправок.`);
    loadedAdminViews.delete('broadcasts');
    await loadBroadcasts();
  } catch (error) {
    showBroadcastStatus(error.message,true);
  } finally { button.disabled = false; }
}

async function sendBroadcastTest() {
  const chelId = $('#broadcastTestChelId').value.trim();
  if (!chelId) return showBroadcastStatus('Укажите chel_id для тестовой отправки.',true);
  const button = $('#broadcastTestButton');
  button.disabled = true;
  showBroadcastStatus('Отправляем тест…');
  try {
    const result = await adminFetch('/api/admin/broadcasts/test',undefined,{
      method:'POST',body:JSON.stringify({...broadcastPayload(),chel_id:chelId}),
    });
    showBroadcastStatus(`Тест поставлен в очередь: ${result.providers.join(' и ')}.`);
  } catch (error) {
    showBroadcastStatus(error.message,true);
  } finally { button.disabled = false; }
}

async function loadFavoriteSources() {
  const ids = [...favoriteAnalytics];
  const tasks = [];
  if (ids.some(id => id.startsWith('analytics-'))) tasks.push(loadAnalytics());
  if (ids.some(id => id.startsWith('cost-'))) tasks.push(loadCosts());
  for (const [id,key] of [
    ['dashboard-users','users'],
  ]) {
    if (favoriteAnalytics.has(id)) tasks.push(loadTable(key));
  }
  await withPanelLoading('#favoritesAdminView', () => Promise.all(tasks), 'Собираем избранную аналитику…');
  decorateFavoriteSources();
  renderFavorites();
}

function showMonitorStatus(message, error = false) {
  const status = $('#monitorFormStatus');
  status.textContent = message;
  status.classList.toggle('error', error);
  status.classList.toggle('hidden', !message);
}

function monitorPayload() {
  return {
    enabled:$('#monitorEnabled').checked,
    dialog_id:$('#monitorDialogId').value.trim(),
    send_time:$('#monitorSendTime').value,
    timezone:$('#monitorTimezone').value,
    period_days:Number($('#monitorPeriodDays').value),
    minimum_users:Number($('#monitorMinimumUsers').value),
    alert_threshold_pp:Number($('#monitorAlertThreshold').value),
    include_standard:$('#monitorStandard').checked,
    include_result:$('#monitorResult').checked,
    include_payments:$('#monitorPayments').checked,
    include_errors:$('#monitorErrors').checked,
  };
}

function renderFunnelMonitor(data) {
  const item = data.settings || {};
  $('#monitorEnabled').checked = Boolean(item.enabled);
  $('#monitorDialogId').value = item.dialog_id || '';
  $('#monitorSendTime').value = item.send_time || '09:00';
  $('#monitorTimezone').value = item.timezone || 'Europe/Moscow';
  $('#monitorPeriodDays').value = String(item.period_days || 1);
  $('#monitorMinimumUsers').value = String(item.minimum_users || 20);
  $('#monitorAlertThreshold').value = String(item.alert_threshold_pp || 10);
  $('#monitorStandard').checked = Boolean(item.include_standard);
  $('#monitorResult').checked = Boolean(item.include_result);
  $('#monitorPayments').checked = Boolean(item.include_payments);
  $('#monitorErrors').checked = Boolean(item.include_errors);
  const integration = $('#monitorIntegrationState');
  integration.textContent = data.integration_configured ? 'Connector настроен' : 'Нужны секреты интеграции';
  integration.classList.toggle('ready',Boolean(data.integration_configured));
  const statusLabels = {sent:'Последний отчёт передан',failed:'Последняя отправка завершилась ошибкой'};
  $('#monitorLastStatus').textContent = statusLabels[item.last_status] || 'Отчёты ещё не отправлялись';
  $('#monitorStatusDetails').innerHTML = [
    ['Последняя отправка',formatDate(item.last_sent_at)],
    ['Последняя попытка',formatDate(item.last_attempt_at)],
    ['Дата отчёта',item.last_sent_date || '—'],
    ['Ошибка',item.last_error || '—'],
  ].map(([label,value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join('');
}

async function loadFunnelMonitor() {
  const data = await adminFetch('/api/admin/funnel-monitor');
  renderFunnelMonitor(data);
}

async function saveFunnelMonitor(event = null, {silent = false} = {}) {
  event?.preventDefault();
  showMonitorStatus('');
  try {
    const data = await adminFetch('/api/admin/funnel-monitor/settings',undefined,{
      method:'POST',body:JSON.stringify(monitorPayload()),
    });
    renderFunnelMonitor(data);
    if (!silent) showMonitorStatus('Настройки мониторинга сохранены.');
    loadedAdminViews.add('monitor');
    return data;
  } catch (error) {
    showMonitorStatus(error.message,true);
    throw error;
  }
}

async function previewFunnelMonitor() {
  await saveFunnelMonitor(null,{silent:true});
  const report = await adminFetch('/api/admin/funnel-monitor/preview');
  $('#monitorPreview').textContent = JSON.stringify(report,null,2);
  $('#monitorPreviewPanel').classList.remove('hidden');
  showMonitorStatus('Предпросмотр сформирован. Данные ещё не отправлены.');
}

function showExperimentStatus(message = '', error = false) {
  const node = $('#experimentStatus');
  node.textContent = message;
  node.classList.toggle('error', error);
}

function fillExperimentSettings(item = {}) {
  $('#experimentEnabled').checked = Boolean(item.enabled);
  $('#experimentName').value = item.name || '';
  $('#experimentKey').value = item.experiment_key || '';
  $('#experimentPercent').value = Number(item.marketer_percent ?? 25);
  $('#experimentControlVersion').value = item.control_version || 'main_v1';
  $('#experimentMarketerVersion').value = item.marketer_version || 'marketer_v1';
  $('#experimentYandexEnabled').checked = Boolean(item.yandex_enabled);
  $('#experimentYandexPrefix').value = item.yandex_goal_prefix || 'consilium_marketer';
  $('#experimentState').textContent = item.enabled ? 'Запущен' : 'Выключен';
  $('#experimentState').classList.toggle('active',Boolean(item.enabled));
}

function renderExperimentReport(data) {
  fillExperimentSettings(data.settings || {});
  $('#experimentYandexGoal').textContent = data.yandex_goal || 'consilium_marketer_event';
  $('#experimentCounterStatus').textContent = data.yandex_marketer_counter_configured
    ? 'Оба варианта A/B пишутся в отдельный маркетинговый счётчик Метрики. В событиях передаётся параметр experiment.variant.'
    : 'Отдельный счётчик для ветки «маркетолог» не настроен — обе ветки пишутся в общий счётчик, отличить их можно только параметром experiment.variant.';
  const variants = Object.fromEntries((data.variants || []).map(item => [item.variant,item]));
  $('#experimentSummary').innerHTML = `
    <article><span>Всего участников</span><strong>${Number(data.total_users || 0).toLocaleString('ru-RU')}</strong><small>назначены за выбранный период</small></article>
    <article><span>Основная воронка</span><strong>${Number(variants.control?.users || 0).toLocaleString('ru-RU')}</strong><small>${escapeHtml(variants.control?.version || '')}</small></article>
    <article><span>Воронка маркетолога</span><strong>${Number(variants.marketer?.users || 0).toLocaleString('ru-RU')}</strong><small>${escapeHtml(variants.marketer?.version || '')}</small></article>`;
  $('#experimentVariants').innerHTML = (data.variants || []).map(variant => `
    <section class="experiment-variant">
      <header><div><b>${escapeHtml(variant.label)}</b><small>${escapeHtml(variant.version)}</small></div><strong>${Number(variant.users || 0).toLocaleString('ru-RU')} чел.</strong></header>
      ${(variant.stages || []).map(stage => `<div class="experiment-stage"><b>${escapeHtml(stage.label)}</b><strong>${Number(stage.users || 0).toLocaleString('ru-RU')}</strong><small>${Number(stage.percent || 0).toLocaleString('ru-RU')}% от назначенных</small><span class="experiment-stage-track"><i style="width:${Math.min(100,Number(stage.percent || 0))}%"></i></span></div>`).join('')}
      <div class="experiment-money-summary">
        <div><span>Выбрано допобследований на сумму</span><strong>${escapeHtml(formatRublesFromKopecks(variant.selected_amount_kopecks))}</strong></div>
        <div><span>Оплачено онлайн</span><strong>${escapeHtml(formatRublesFromKopecks(variant.online_paid_amount_kopecks))}</strong></div>
      </div>
    </section>`).join('');
}

async function loadExperiments() {
  return withPanelLoading('#experimentsAdminView', async () => {
    const period = $('#experimentPeriod').value || '30';
    const data = await adminFetch(`/api/admin/experiments?period=${encodeURIComponent(period)}`);
    renderExperimentReport(data);
  }, 'Считаем показатели эксперимента…');
}

async function saveExperiment(event) {
  event?.preventDefault();
  showExperimentStatus('Сохраняем…');
  try {
    const result = await adminFetch('/api/admin/experiments/settings',undefined,{
      method:'POST',body:JSON.stringify({
        enabled:$('#experimentEnabled').checked,
        name:$('#experimentName').value.trim(),
        experiment_key:$('#experimentKey').value.trim(),
        marketer_percent:Number($('#experimentPercent').value),
        control_version:$('#experimentControlVersion').value.trim(),
        marketer_version:$('#experimentMarketerVersion').value.trim(),
        yandex_enabled:$('#experimentYandexEnabled').checked,
        yandex_goal_prefix:$('#experimentYandexPrefix').value.trim(),
      }),
    });
    fillExperimentSettings(result.settings || {});
    loadedAdminViews.delete('experiments');
    await loadExperiments();
    loadedAdminViews.add('experiments');
    showExperimentStatus('Настройки сохранены. Уже назначенные пользователи сохранят свой вариант.');
  } catch (error) {
    showExperimentStatus(error.message,true);
  }
}

const personalityFields = [
  'formality','warmth','sociability','supportiveness','humor','emoji','initiative',
];

function personalityValues() {
  const values = {
    profile_key:activePersonalityProfile,
    provider:$('#personalityProvider').value,
    openai_model:$('#personalityOpenAIModel').value,
    address_mode:$('#personalityAddressMode').value,
    ...Object.fromEntries(personalityFields.map(name => [
    name, Number($(`#personality${name[0].toUpperCase()}${name.slice(1)}`).value),
  ]))};
  if (activePersonalityProfile === 'masterclass_psychology') {
    Object.assign(values, {
      duration_trigger_days:Number($('#personalityDurationTriggerDays').value),
      impact_trigger_score:Number($('#personalityImpactTriggerScore').value),
      technique_shift_trigger:Number($('#personalityTechniqueShiftTrigger').value),
      max_messages_before_offer:Number($('#personalityMaxMessagesBeforeOffer').value),
      offer_cooldown_messages:Number($('#personalityOfferCooldownMessages').value),
    });
  }
  return values;
}

function ensureDifferentPersonalityModels() {
  const primary = $('#personalityTestBranchModel');
  const fallback = $('#personalityTestBranchFallbackModel');
  if (primary.value !== fallback.value) return;
  const replacement = [...fallback.options].find(option => option.value !== primary.value);
  if (replacement) fallback.value = replacement.value;
}

function renderPersonalitySettings() {
  const values = personalityValues();
  const directOpenAI = values.provider === 'openai';
  $('#personalityOpenAIModelField').classList.toggle('hidden',!directOpenAI);
  $('#personalityOpenAIModel').disabled = !directOpenAI;
  $('#personalityPsychologyThresholds').classList.toggle(
    'hidden', activePersonalityProfile !== 'masterclass_psychology',
  );
  $('#personalityProviderHint').textContent = directOpenAI
    ? 'Запросы этого диалога идут напрямую в OpenAI на выбранную ниже модель.'
    : `Запросы этого диалога идут через Yandex AI Studio: ${$('#personalityTestBranchModel').selectedOptions[0]?.textContent || 'основная модель'} → ${$('#personalityTestBranchFallbackModel').selectedOptions[0]?.textContent || 'резервная модель'}.`;
  for (const name of personalityFields) {
    $(`#personality${name[0].toUpperCase()}${name.slice(1)}Value`).textContent = String(values[name]);
  }
  document.querySelectorAll('[data-personality-preset]').forEach(button => {
    button.classList.toggle('active',button.dataset.personalityPreset === personalityPreset);
  });
  const veryWarm = values.warmth >= 75 && values.supportiveness >= 75;
  const conversational = values.sociability >= 65 && values.formality <= 45;
  const informal = values.address_mode === 'informal';
  const humor = values.humor >= 60;
  const emoji = values.emoji >= 40 ? ' 🙂' : '';
  $('#personalityPreviewName').textContent = activePersonalityProfile === 'masterclass_psychology'
    ? 'Вита' : 'Ольга';
  $('#personalityPreviewNote').textContent = activePersonalityProfile === 'masterclass_psychology'
    ? 'Это пример интонации, а не готовый психологический ответ. Вита по-прежнему подстраивается под контекст и стиль пользователя.'
    : 'Это пример интонации, а не готовый медицинский ответ. Ольга по-прежнему подстраивается под контекст и стиль пользователя.';
  $('#personalityPreviewText').textContent = veryWarm && conversational && humor
    ? `${informal ? 'Спасибо, что делишься' : 'Спасибо, что делитесь'}. Давай${informal ? '' : 'те'} разберёмся спокойно и без медицинского квеста с тремя неизвестными: сначала выделим главное, затем выберем небольшой следующий шаг.${emoji}`
    : veryWarm && conversational
      ? `${informal ? 'Спасибо, что делишься' : 'Спасибо, что делитесь'}. Давай${informal ? '' : 'те'} без спешки разберёмся, что сейчас беспокоит больше всего и какой небольшой шаг может помочь.${emoji}`
    : veryWarm
      ? `${informal ? 'Спасибо, что говоришь об этом' : 'Спасибо, что рассказали'}. Я постараюсь бережно помочь ${informal ? 'тебе' : 'вам'} разобраться и выбрать понятный следующий шаг.${emoji}`
      : values.formality >= 65
        ? 'Спасибо за информацию. Уточним ключевые обстоятельства и определим наиболее безопасный следующий шаг.'
        : `${informal ? 'Поняла тебя. Давай' : 'Поняла вас. Давайте'} разберём главное и решим, что можно сделать дальше.`;
  const presetLabels = {professional:'Деловой',balanced:'Сбалансированный',friendly:'Тёплый',companion:'По-дружески',custom:'Своя настройка'};
  const providerLabel = directOpenAI ? 'OpenAI напрямую' : 'Yandex AI Studio';
  const modelLabel = directOpenAI
    ? ($('#personalityOpenAIModel').selectedOptions[0]?.textContent || values.openai_model)
    : ($('#personalityTestBranchModel').selectedOptions[0]?.textContent || 'основная модель Яндекса');
  const profileLabels = {general:'Обычный чат',weight_control:'Контроль веса',masterclass_psychology:'Психологический'};
  $('#personalityState').textContent = `${profileLabels[activePersonalityProfile]} · ${providerLabel} · ${modelLabel} · ${presetLabels[personalityPreset] || presetLabels.custom}`;
  document.querySelectorAll('[data-personality-profile]').forEach(button => {
    button.classList.toggle('active',button.dataset.personalityProfile === activePersonalityProfile);
  });
}

function applyPersonalityPreset(name) {
  const values = personalityPresets[name];
  if (!values) return;
  personalityPreset = name;
  $('#personalityAddressMode').value = values.address_mode || 'formal';
  for (const field of personalityFields) {
    $(`#personality${field[0].toUpperCase()}${field.slice(1)}`).value = values[field];
  }
  renderPersonalitySettings();
}

function fillActivePersonalityProfile() {
  const item = personalityProfiles[activePersonalityProfile] || personalityProfiles.general || {};
  personalityPreset = item.preset || 'balanced';
  $('#personalityProvider').value = item.provider || 'openai';
  $('#personalityOpenAIModel').value = item.openai_model || 'gpt-5.6-sol';
  $('#personalityAddressMode').value = item.address_mode || personalityPresets.balanced.address_mode;
  for (const field of personalityFields) {
    const fallback = personalityPresets.balanced[field];
    $(`#personality${field[0].toUpperCase()}${field.slice(1)}`).value = Number(item[field] ?? fallback);
  }
  $('#personalityDurationTriggerDays').value = Number(item.duration_trigger_days ?? 14);
  $('#personalityImpactTriggerScore').value = Number(item.impact_trigger_score ?? 6);
  $('#personalityTechniqueShiftTrigger').value = Number(item.technique_shift_trigger ?? 2);
  $('#personalityMaxMessagesBeforeOffer').value = Number(item.max_messages_before_offer ?? 10);
  $('#personalityOfferCooldownMessages').value = Number(item.offer_cooldown_messages ?? 3);
  const hints = {
    general:'Настройки ниже влияют только на обычные медицинские и общие диалоги.',
    weight_control:'Настройки ниже задают базовый характер чата «Контроль веса». Выбор самого пользователя в меню чата уточняет этот стиль.',
    masterclass_psychology:'Настройки ниже влияют только на психологический чат после мастер-класса.',
  };
  $('#personalityProfileHint').textContent = hints[activePersonalityProfile];
  renderPersonalitySettings();
}

function fillPersonalitySettings(item = {}, presets = {}, profiles = {}) {
  personalityPresets = {...personalityPresets,...presets};
  personalityProfiles = Object.keys(profiles).length ? profiles : {general:item};
  if (!personalityProfiles.general) personalityProfiles.general = item;
  $('#personalityTestBranchModel').value = item.test_branch_model || 'deepseek-v4.1-flash';
  $('#personalityTestBranchFallbackModel').value = item.test_branch_fallback_model || 'qwen3.6-35b-a3b';
  ensureDifferentPersonalityModels();
  fillActivePersonalityProfile();
}

function showPersonalityStatus(message = '', error = false) {
  const node = $('#personalityStatus');
  node.textContent = message;
  node.classList.toggle('hidden',!message);
  node.classList.toggle('error',error);
}

function showPersonalityYandexStatus(message = '', error = false) {
  const node = $('#personalityYandexStatus');
  node.textContent = message;
  node.classList.toggle('hidden',!message);
  node.classList.toggle('error',error);
}

async function savePersonalityYandex(event) {
  event?.preventDefault();
  ensureDifferentPersonalityModels();
  const button = $('#personalityYandexForm').querySelector('button[type="submit"]');
  button.disabled = true;
  showPersonalityYandexStatus('Сохраняем…');
  try {
    const result = await adminFetch('/api/admin/assistant-personality',undefined,{
      method:'POST',body:JSON.stringify({
        settings_scope:'yandex',
        test_branch_model:$('#personalityTestBranchModel').value,
        test_branch_fallback_model:$('#personalityTestBranchFallbackModel').value,
      }),
    });
    personalityProfiles = result.profiles || personalityProfiles;
    showPersonalityYandexStatus('Основная и резервная модели Яндекса сохранены.');
    renderPersonalitySettings();
  } catch (error) {
    showPersonalityYandexStatus(error.message,true);
  } finally {
    button.disabled = false;
  }
}

async function loadPersonality() {
  return withPanelLoading('#personalityAdminView', async () => {
    const data = await adminFetch('/api/admin/assistant-personality');
    fillPersonalitySettings(data.settings || {},data.presets || {},data.profiles || {});
  }, 'Загружаем характер Ольги…');
}

async function savePersonality(event) {
  event?.preventDefault();
  clearTimeout(personalitySaveTimer);
  personalitySaveTimer = null;
  if (personalitySaveInFlight) {
    personalitySaveQueued = true;
    return;
  }
  personalitySaveInFlight = true;
  const button = $('#personalityForm').querySelector('button[type="submit"]');
  button.disabled = true;
  showPersonalityStatus('Сохраняем…');
  try {
    const result = await adminFetch('/api/admin/assistant-personality',undefined,{
      method:'POST',body:JSON.stringify({preset:personalityPreset,...personalityValues()}),
    });
    personalityProfiles = result.profiles || personalityProfiles;
    personalityProfiles[activePersonalityProfile] = result.settings || personalityProfiles[activePersonalityProfile];
    const profileLabels = {general:'обычного чата',weight_control:'«Контроля веса»',masterclass_psychology:'психологического чата'};
    const provider = result.settings?.provider === 'yandex' ? 'Yandex AI Studio' : 'OpenAI напрямую';
    showPersonalityStatus(`Настройки ${profileLabels[activePersonalityProfile]} сохранены. Провайдер: ${provider}.`);
  } catch (error) {
    showPersonalityStatus(error.message,true);
  } finally {
    personalitySaveInFlight = false;
    button.disabled = false;
    if (personalitySaveQueued) {
      personalitySaveQueued = false;
      savePersonality();
    }
  }
}

function schedulePersonalitySave() {
  clearTimeout(personalitySaveTimer);
  showPersonalityStatus('Сохраняем изменения…');
  personalitySaveTimer = setTimeout(() => savePersonality(),600);
}

async function switchPersonalityProfile(profileKey) {
  if (!personalityProfiles[profileKey] || profileKey === activePersonalityProfile) return;
  clearTimeout(personalitySaveTimer);
  personalitySaveTimer = null;
  await savePersonality();
  activePersonalityProfile = profileKey;
  fillActivePersonalityProfile();
  showPersonalityStatus('');
}

function showContentTextsStatus(message = '', error = false) {
  const node = $('#contentTextsStatus');
  node.textContent = message;
  node.classList.toggle('hidden', !message);
  node.classList.toggle('error', error);
}

function ensureMarketerResultRuleFields() {
  const root = $('#marketerResultRulesFields');
  if (!root || root.childElementCount) return;
  const rowsRoot = $('#marketerResultRowsFields');
  const rowIds = ['M1','M2','M3','M4','M5','M6','M7','M8','M9','M10','D1','D3','D4','D5','D6','D7','D8','D9','D10','D11','D12','D13','D14','D15','D16'];
  if (rowsRoot && !rowsRoot.childElementCount) {
    rowsRoot.innerHTML = `<section class="content-result-rule"><h3>Справочник строк сравнения</h3><p>Формат: название | пояснение | форма слова для итоговой фразы.</p>${rowIds.map(id => `<label>${id}<input type="text" maxlength="1000" data-text-key="result_row_${id}" required></label>`).join('')}</section>`;
  }
  const labels = [
    'Усталость у женщины','Усталость у мужчины','Повышенное или нестабильное давление',
    'ИМТ от 30','Алкоголь чаще раза в неделю','Боли или отёчность суставов',
    'Женщина от 45 лет','Мужчина от 40 лет','Жалобы в свободном поле','Профилактический сценарий',
  ];
  root.innerHTML = labels.map((label,index) => {
    const rule = index + 1;
    return `<section class="content-result-rule"><h3>${rule}. ${escapeHtml(label)}</h3>
      <label>Заголовок рекомендации<input type="text" maxlength="1000" data-text-key="result_rule_${rule}_title" required></label>
      <label>Причина<textarea rows="3" maxlength="2000" data-text-key="result_rule_${rule}_reason" required></textarea></label>
      <label>Итоговая фраза<textarea rows="2" maxlength="2000" data-text-key="result_rule_${rule}_ending" required></textarea></label>
      <label>Строки стандартного медосмотра<input type="text" maxlength="500" data-text-key="result_rule_${rule}_medical_rows"><small>ID через запятую; для правил 5 и 9 поле может быть пустым.</small></label>
      <label>Дополнительные строки<input type="text" maxlength="500" data-text-key="result_rule_${rule}_additional_rows"><small>ID через запятую; для динамического правила 9 поле может быть пустым.</small></label>
      <label>Фраза о разнице<textarea rows="2" maxlength="2000" data-text-key="result_rule_${rule}_gap" required></textarea></label>
      <label>Пакеты по порядку<input type="text" maxlength="500" data-text-key="result_rule_${rule}_packages" required><small>ID пакетов через запятую; для правила 9 — dynamic.</small></label>
      <label>Плашка<input type="text" maxlength="500" data-text-key="result_rule_${rule}_chip" required></label>
      <label>Объяснение<textarea rows="3" maxlength="2000" data-text-key="result_rule_${rule}_explanation" required></textarea></label>
      <label>Что проверить<textarea rows="3" maxlength="2000" data-text-key="result_rule_${rule}_checks" required></textarea><small>Каждый пункт с новой строки.</small></label>
      <label>Фраза на экране выбора<input type="text" maxlength="1000" data-text-key="result_rule_${rule}_phrase" required></label>
      ${rule === 10 ? '<label>Чип «давление в норме»<input type="text" maxlength="500" data-text-key="result_rule_10_chip_pressure" required></label><label>Чип «не курите»<input type="text" maxlength="500" data-text-key="result_rule_10_chip_no_smoking" required></label>' : ''}
    </section>`;
  }).join('');
}

function fillContentTexts(values = {}) {
  document.querySelectorAll('#marketerExaminationTextsForm [data-text-key]').forEach(input => {
    const value = values[input.dataset.textKey];
    input.value = value == null ? '' : String(value);
  });
  renderContentTextPreview();
}

function contentTextDraftValues() {
  const values = {};
  document.querySelectorAll('#marketerExaminationTextsForm [data-text-key]').forEach(input => {
    values[input.dataset.textKey] = input.type === 'number' ? Number(input.value || 0) : input.value;
  });
  return values;
}

function renderContentTextPreview(values = contentTextDraftValues()) {
  const preview = $('#contentTextPreviewPhone');
  if (!preview) return;
  const retention = activeContentTextPanel === 'retention';
  const result = activeContentTextPanel === 'result';
  const ruleId = Number($('#contentTextPreviewRule')?.value || 10);
  const screen = {
    kind: retention ? 'exam_objection_marketer' : result ? 'questionnaire_results_c' : 'exam_selection_marketer',
    stage: String(values.stage_label || 'Обследования'),
    title: retention ? 'Удержание после отказа' : result ? 'Рекомендации по ответам' : 'Новое предложение чек-апов',
  };
  preview.innerHTML = metric2PreviewMarkup(screen,true,{
    examinations: contentTextPreviewExaminations,
    marketer_examination_texts: values,
    marketer_preview_rule_id: ruleId,
  });
  const title = $('#contentTextPreviewTitle');
  if (title) title.textContent = retention ? 'Экран удержания' : result ? 'Рекомендации C' : 'Экран дополнительных обследований';
  $('#contentTextPreviewRuleWrap')?.classList.toggle('hidden',retention);
}

function syncContentTextPreviewRules(panelId = activeContentTextPanel) {
  const select = $('#contentTextPreviewRule');
  if (!select) return;
  const previous = Number(select.value || 10);
  const resultRules = [
    [1,'Усталость у женщины'],[2,'Усталость у мужчины'],[3,'Повышенное или нестабильное давление'],
    [4,'ИМТ от 30'],[5,'Алкоголь чаще раза в неделю'],[6,'Боли или отёчность суставов'],
    [7,'Женщина от 45 лет'],[8,'Мужчина от 40 лет'],[9,'Жалобы в свободном поле'],
    [10,'Профилактический сценарий'],
  ];
  const offerRules = [
    [2,'Повышенное или нестабильное давление'],[3,'ИМТ от 30'],[4,'Алкоголь чаще раза в неделю'],
    [5,'Усталость у женщины'],[6,'Усталость у мужчины'],[7,'Боли в суставах'],
    [8,'Женщина от 45 лет'],[9,'Мужчина от 40 лет'],[10,'Профилактический вариант'],
  ];
  const rules = panelId === 'result' ? resultRules : offerRules;
  select.innerHTML = rules.map(([value,label]) => `<option value="${value}">${escapeHtml(label)}</option>`).join('');
  select.value = String(rules.some(([value]) => value === previous) ? previous : 10);
}

function selectContentTextPanel(panelId = 'offer') {
  const activeId = ['offer','result','retention'].includes(panelId) ? panelId : 'offer';
  activeContentTextPanel = activeId;
  document.querySelectorAll('[data-content-text-tab]').forEach(button => {
    const active = button.dataset.contentTextTab === activeId;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('[data-content-text-panel]').forEach(panel => {
    panel.classList.toggle('hidden', panel.dataset.contentTextPanel !== activeId);
  });
  const title = $('#contentTextsScreenTitle');
  if (title) title.textContent = activeId === 'retention' ? 'Удержание после отказа' : activeId === 'result' ? 'Результаты анкеты — вариант C' : 'Предложение после анкеты';
  syncContentTextPreviewRules(activeId);
  renderContentTextPreview();
}

async function loadContentTexts() {
  ensureMarketerResultRuleFields();
  syncContentTextPreviewRules();
  return withPanelLoading('#contentTextsAdminView', async () => {
    const data = await adminFetch('/api/admin/content-texts');
    const section = (data.sections || []).find(item => item.id === 'marketer_examinations');
    contentTextPreviewExaminations = data.examinations || [];
    fillContentTexts(section?.values || {});
    showContentTextsStatus('');
  }, 'Загружаем тексты экрана…');
}

async function saveContentTexts(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  const payload = contentTextDraftValues();
  for (const [key,value] of Object.entries(payload)) {
    if (typeof value === 'string') payload[key] = value.trim();
  }
  button.disabled = true;
  showContentTextsStatus('Сохраняем…');
  try {
    const result = await adminFetch('/api/admin/content-texts/marketer-examinations',undefined,{
      method:'POST',body:JSON.stringify(payload),
    });
    fillContentTexts(result.values || {});
    loadedAdminViews.add('content_texts');
    showContentTextsStatus('Тексты сохранены. Новые открытия экрана получат обновлённую версию.');
  } catch (error) {
    showContentTextsStatus(error.message,true);
  } finally {
    button.disabled = false;
  }
}

async function testFunnelMonitor(analysis = 'all', button = null) {
  const previousText = button?.textContent;
  if (button) { button.disabled = true; button.textContent = 'Отправляем…'; }
  try {
    await saveFunnelMonitor(null,{silent:true});
    const result = await adminFetch('/api/admin/funnel-monitor/test',undefined,{
      method:'POST',body:JSON.stringify({analysis}),
    });
    showMonitorStatus(`${result.analysis_label} — отчёт поставлен в очередь Bitrix24.`);
  } finally {
    if (button) { button.disabled = false; button.textContent = previousText; }
  }
}

function showAdminView(view) {
  activeAdminView = ['favorites','retention','analytics','service_results','schedule_revenue','experiments','metric2','broadcasts','content_texts','personality','monitor','ikp','managers','examinations','costs'].includes(view) ? view : 'dashboard';
  const favoritesVisible = activeAdminView === 'favorites';
  const retentionVisible = activeAdminView === 'retention';
  const analyticsVisible = activeAdminView === 'analytics';
  const serviceResultsVisible = activeAdminView === 'service_results';
  const scheduleRevenueVisible = activeAdminView === 'schedule_revenue';
  const experimentsVisible = activeAdminView === 'experiments';
  const metric2Visible = activeAdminView === 'metric2';
  const broadcastsVisible = activeAdminView === 'broadcasts';
  const contentTextsVisible = activeAdminView === 'content_texts';
  const personalityVisible = activeAdminView === 'personality';
  const monitorVisible = activeAdminView === 'monitor';
  const ikpVisible = activeAdminView === 'ikp';
  const managersVisible = activeAdminView === 'managers';
  const examinationsVisible = activeAdminView === 'examinations';
  const costsVisible = activeAdminView === 'costs';
  $('#dashboard').classList.toggle('show-managers', managersVisible);
  $('#dashboard').classList.toggle('show-examinations', examinationsVisible);
  $('#dashboard').classList.toggle('show-costs', costsVisible);
  $('#dashboard').classList.toggle('show-retention', retentionVisible);
  $('#dashboard').classList.toggle('show-analytics', analyticsVisible);
  $('#dashboard').classList.toggle('show-service-results', serviceResultsVisible);
  $('#dashboard').classList.toggle('show-schedule-revenue', scheduleRevenueVisible);
  $('#dashboard').classList.toggle('show-experiments', experimentsVisible);
  $('#dashboard').classList.toggle('show-metric2', metric2Visible);
  $('#dashboard').classList.toggle('show-broadcasts', broadcastsVisible);
  $('#dashboard').classList.toggle('show-content-texts', contentTextsVisible);
  $('#dashboard').classList.toggle('show-personality', personalityVisible);
  $('#dashboard').classList.toggle('show-monitor', monitorVisible);
  $('#dashboard').classList.toggle('show-ikp', ikpVisible);
  $('#dashboard').classList.toggle('show-favorites', favoritesVisible);
  $('#favoritesAdminView').classList.toggle('hidden', !favoritesVisible);
  $('#retentionAdminView').classList.toggle('hidden', !retentionVisible);
  $('#analyticsAdminView').classList.toggle('hidden', !analyticsVisible);
  $('#serviceResultsAdminView').classList.toggle('hidden', !serviceResultsVisible);
  $('#scheduleRevenueAdminView').classList.toggle('hidden', !scheduleRevenueVisible);
  $('#experimentsAdminView').classList.toggle('hidden', !experimentsVisible);
  $('#metric2AdminView').classList.toggle('hidden', !metric2Visible);
  $('#broadcastsAdminView').classList.toggle('hidden', !broadcastsVisible);
  $('#contentTextsAdminView').classList.toggle('hidden', !contentTextsVisible);
  $('#personalityAdminView').classList.toggle('hidden', !personalityVisible);
  $('#monitorAdminView').classList.toggle('hidden', !monitorVisible);
  $('#ikpAdminView').classList.toggle('hidden', !ikpVisible);
  $('#managerAdminView').classList.toggle('hidden', !managersVisible);
  $('#examinationAdminView').classList.toggle('hidden', !examinationsVisible);
  $('#costsAdminView').classList.toggle('hidden', !costsVisible);
  $('#dashboardTab').classList.toggle('active', activeAdminView === 'dashboard');
  $('#favoritesTab').classList.toggle('active', favoritesVisible);
  $('#retentionTab').classList.toggle('active', retentionVisible);
  $('#analyticsTab').classList.toggle('active', analyticsVisible);
  $('#serviceResultsTab').classList.toggle('active', serviceResultsVisible);
  $('#scheduleRevenueTab').classList.toggle('active', scheduleRevenueVisible);
  $('#experimentsTab').classList.toggle('active', experimentsVisible);
  $('#metric2Tab').classList.toggle('active', metric2Visible);
  $('#broadcastsTab').classList.toggle('active', broadcastsVisible);
  $('#contentTextsTab').classList.toggle('active', contentTextsVisible);
  $('#personalityTab').classList.toggle('active', personalityVisible);
  $('#monitorTab').classList.toggle('active', monitorVisible);
  $('#ikpTab').classList.toggle('active', ikpVisible);
  $('#managersTab').classList.toggle('active', managersVisible);
  $('#examinationsTab').classList.toggle('active', examinationsVisible);
  $('#costsTab').classList.toggle('active', costsVisible);
  // На экране входа токена ещё нет: запросы к защищённым таблицам в этот
  // момент не запускаем, иначе каждый ответ 401 снова откроет форму входа.
  if (sessionStorage.getItem(TOKEN_KEY)) {
    loadAdminViewData(activeAdminView).catch(showDashboardError);
  }
}

async function loadAdminViewData(view = activeAdminView, {force = false} = {}) {
  if (!force && loadedAdminViews.has(view)) return;
  let request;
  if (view === 'dashboard') request = loadAllTables();
  else if (view === 'favorites') request = loadFavoriteSources();
  else if (view === 'retention') request = loadRetention();
  else if (view === 'managers') request = loadStaff();
  else if (view === 'examinations') request = loadExaminations();
  else if (view === 'costs') request = loadCosts();
  else if (view === 'analytics') request = loadAnalytics();
  else if (view === 'service_results') request = loadServiceResults();
  else if (view === 'schedule_revenue') request = loadScheduleRevenueView();
  else if (view === 'experiments') request = loadExperiments();
  else if (view === 'metric2') request = loadMetric2();
  else if (view === 'broadcasts') request = loadBroadcasts();
  else if (view === 'content_texts') request = loadContentTexts();
  else if (view === 'personality') request = loadPersonality();
  else if (view === 'monitor') request = loadFunnelMonitor();
  else if (view === 'ikp') request = loadIkp();
  else return;
  await request;
  loadedAdminViews.add(view);
}

async function createManager(event) {
  event.preventDefault();
  showManagerStatus('');
  const form = $('#managerCreateForm');
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await adminFetch('/api/admin/managers', undefined, {
      method:'POST',
      body:JSON.stringify({
        display_name:$('#staffDisplayName').value.trim(),
        login:$('#staffLogin').value.trim(),
        password:$('#staffPassword').value,
        telegram_id:$('#staffTelegramId').value.trim(),
        max_id:$('#staffMaxId').value.trim(),
        role:$('#staffRole').value,
        notify_new_requests:$('#staffNotifyRequests').checked,
        notify_new_messages:$('#staffNotifyMessages').checked,
        notify_successful_payments:$('#staffNotifyPayments').checked,
      }),
    });
    form.reset();
    updateStaffNotificationLabels();
    showManagerStatus('Сотрудник создан. Теперь он может войти на странице /manager.');
    await loadStaff();
  } catch (error) {
    showManagerStatus(error.message, true);
  } finally {
    button.disabled = false;
  }
}

async function updateManager(event) {
  const button = event.target.closest('[data-staff-action]');
  if (!button) return;
  const card = button.closest('[data-staff-id]');
  const manager = staffItems.find(item => item.id === Number(card?.dataset.staffId));
  if (!manager) return;
  const action = button.dataset.staffAction;
  const payload = {};
  if (action === 'telegram-link' || action === 'max-link') {
    button.disabled = true;
    try {
      const provider = action === 'telegram-link' ? 'telegram' : 'max';
      const result = await adminFetch(`/api/admin/managers/${manager.id}/messenger-link`, undefined, {
        method:'POST', body:JSON.stringify({provider}),
      });
      window.prompt(`Отправьте эту одноразовую ссылку сотруднику ${manager.display_name}. Она действует 7 дней:`, result.bot_url);
      showManagerStatus(`Ссылка для привязки ${provider === 'telegram' ? 'Telegram' : 'MAX'} создана.`);
    } catch (error) {
      showManagerStatus(error.message, true);
    } finally {
      button.disabled = false;
    }
    return;
  } else if (action === 'messenger-ids') {
    const telegramId = window.prompt('Telegram ID (оставьте пустым, чтобы отвязать)', manager.telegram_id || '');
    if (telegramId === null) return;
    const maxId = window.prompt('MAX ID (оставьте пустым, чтобы отвязать)', manager.max_id || '');
    if (maxId === null) return;
    payload.telegram_id = telegramId.trim();
    payload.max_id = maxId.trim();
  } else if (action === 'requests') {
    payload.notify_new_requests = !manager.notify_new_requests;
  } else if (action === 'messages') {
    payload.notify_new_messages = !manager.notify_new_messages;
  } else if (action === 'payments') {
    payload.notify_successful_payments = !manager.notify_successful_payments;
  } else if (action === 'name') {
    const displayName = window.prompt('Новое имя сотрудника', manager.display_name);
    if (displayName === null) return;
    payload.display_name = displayName.trim();
  } else if (action === 'role') {
    const role = window.prompt('Роль: manager — менеджер, doctor — врач-специалист, psychologist — психолог', manager.role || 'manager');
    if (role === null) return;
    payload.role = role.trim().toLowerCase();
  } else if (action === 'password') {
    const password = window.prompt('Новый пароль (не короче 6 символов)');
    if (password === null) return;
    payload.password = password;
  } else if (action === 'toggle') {
    if (manager.is_active && !window.confirm(`Отключить доступ для ${manager.display_name}? Его активные сеансы будут завершены.`)) return;
    payload.is_active = !manager.is_active;
  } else if (action === 'delete') {
    if (!window.confirm(
      `Удалить сотрудника ${manager.display_name} (${manager.login}) навсегда? ` +
      'Его активные сеансы будут завершены. История ответов в диалогах сохранится.'
    )) return;
  }
  button.disabled = true;
  showManagerStatus('');
  try {
    if (action === 'delete') {
      await adminFetch(`/api/admin/managers/${manager.id}`, undefined, {method:'DELETE'});
      showManagerStatus('Сотрудник удалён. История его ответов в пользовательских диалогах сохранена.');
    } else {
      await adminFetch(`/api/admin/managers/${manager.id}`, undefined, {
        method:'POST',
        body:JSON.stringify(payload),
      });
      showManagerStatus(action === 'password'
        ? 'Пароль изменён. Все прежние сеансы сотрудника завершены.'
        : 'Данные сотрудника обновлены.');
    }
    await loadStaff();
  } catch (error) {
    showManagerStatus(error.message, true);
  } finally {
    button.disabled = false;
  }
}

async function saveExamination(event) {
  event.preventDefault();
  const examinationId = $('#examinationId').value;
  const button = $('#saveExaminationButton');
  button.disabled = true;
  showExaminationStatus('');
  const payload = {
    name:$('#examinationName').value.trim(),
    default_name:$('#examinationDefaultName').value.trim(),
    description:$('#examinationDescription').value.trim(),
    includes:$('#examinationIncludes').value.trim(),
    price:$('#examinationPrice').value,
    competitor_price:$('#examinationCompetitorPrice').value,
    price_without_discount:$('#examinationPriceWithoutDiscount').value,
    competitor_label:$('#examinationCompetitorLabel').value.trim(),
    retail_price_label:$('#examinationRetailPriceLabel').value.trim(),
    discount_price_label:$('#examinationDiscountPriceLabel').value.trim(),
    show_competitor_price:$('#showExaminationCompetitorPrice').checked,
    show_retail_price:$('#showExaminationRetailPrice').checked,
    show_discount_price:$('#showExaminationDiscountPrice').checked,
  };
  try {
    await adminFetch(
      examinationId
        ? `/api/admin/examinations/${encodeURIComponent(examinationId)}`
        : '/api/admin/examinations',
      undefined,
      {method:'POST',body:JSON.stringify(payload)},
    );
    showExaminationStatus(
      examinationId ? 'Обследование обновлено.' : 'Обследование добавлено в каталог.',
    );
    resetExaminationForm();
    await loadExaminations();
  } catch (error) {
    showExaminationStatus(error.message, true);
  } finally {
    button.disabled = false;
  }
}

async function manageExamination(event) {
  const button = event.target.closest('[data-examination-action]');
  if (!button) return;
  const card = button.closest('[data-examination-id]');
  const item = examinationItems.find(
    examination => examination.id === card?.dataset.examinationId,
  );
  if (!item) return;
  if (button.dataset.examinationAction === 'edit') {
    $('#examinationId').value = item.id;
    $('#examinationName').value = item.name;
    $('#examinationDefaultName').value = item.default_name || item.name;
    $('#examinationDescription').value = item.description;
    $('#examinationIncludes').value = item.includes || '';
    $('#examinationPrice').value = item.price;
    $('#examinationCompetitorPrice').value = Number(item.competitor_price || 0) || '';
    $('#examinationPriceWithoutDiscount').value = Number(item.price_without_discount || 0) || '';
    $('#examinationCompetitorLabel').value = item.competitor_label || 'У конкурентов';
    $('#examinationRetailPriceLabel').value = item.retail_price_label || 'Розничная цена';
    $('#examinationDiscountPriceLabel').value = item.discount_price_label || 'С учётом вашей скидки';
    $('#showExaminationCompetitorPrice').checked = examinationPriceSettingEnabled(item, 'show_competitor_price');
    $('#showExaminationRetailPrice').checked = examinationPriceSettingEnabled(item, 'show_retail_price');
    $('#showExaminationDiscountPrice').checked = examinationPriceSettingEnabled(item, 'show_discount_price');
    $('#examinationFormTitle').textContent = 'Изменить обследование';
    $('#saveExaminationButton').textContent = 'Сохранить изменения';
    $('#cancelExaminationEdit').classList.remove('hidden');
    showExaminationStatus('');
    $('#examinationForm').scrollIntoView({behavior:'smooth',block:'start'});
    return;
  }
  if (!window.confirm(
    `Удалить обследование «${item.name}»? Оно исчезнет из выбора пользователей.`
  )) return;
  button.disabled = true;
  try {
    await adminFetch(
      `/api/admin/examinations/${encodeURIComponent(item.id)}`,
      undefined,
      {method:'DELETE'},
    );
    if ($('#examinationId').value === item.id) resetExaminationForm();
    showExaminationStatus('Обследование удалено из каталога.');
    await loadExaminations();
  } catch (error) {
    showExaminationStatus(error.message, true);
    button.disabled = false;
  }
}

function renderTablePage(state) {
  const page = Math.floor(state.offset / state.limit) + 1;
  const pages = Math.max(1,Math.ceil(state.total / state.limit));
  $(`#${state.prefix}Page`).textContent = `Страница ${page} из ${pages}`;
  $(`#${state.prefix}Prev`).disabled = state.offset <= 0;
  $(`#${state.prefix}Next`).disabled = state.offset + state.limit >= state.total;
}

function updateTableSortIndicators(state) {
  const table = $(`#${state.prefix}Table`)?.closest('table');
  if (!table) return;
  table.querySelectorAll('[data-table-sort]').forEach(button => {
    const active = button.dataset.tableSort === state.sort;
    button.classList.toggle('active',active);
    button.setAttribute('aria-pressed',String(active));
    button.title = active
      ? `Сортировка ${state.order === 'asc' ? 'по возрастанию' : 'по убыванию'}. Нажмите, чтобы изменить направление.`
      : 'Сортировать по этому столбцу';
    const icon = button.querySelector('i');
    if (icon) icon.textContent = active ? (state.order === 'asc' ? '↑' : '↓') : '↕';
  });
}

async function loadTable(key, reset = false) {
  const state = tableStates[key];
  if (reset) state.offset = 0;
  const input = $(`#${state.prefix}Search`);
  state.query = input.value.trim();
  const apiQuery = searchAliases[state.query.toLocaleLowerCase('ru-RU')] || state.query;
  const params = new URLSearchParams({
    name:state.apiName,query:apiQuery,
    limit:String(state.limit),offset:String(state.offset),
    sort:state.sort,order:state.order,
  });
  if (key === 'users') {
    state.createdFrom = $('#usersDateFrom').value;
    state.createdTo = $('#usersDateTo').value;
    if (state.createdFrom) params.set('created_from',state.createdFrom);
    if (state.createdTo) params.set('created_to',state.createdTo);
  }
  const panel = $(`#${state.prefix}Table`)?.closest('.table-panel');
  return withPanelLoading(panel, async () => {
    const data = await adminFetch(`/api/admin/table?${params}`);
    state.total = data.total;
    state.offset = data.offset;
    state.sort = data.sort || state.sort;
    state.order = data.order || state.order;
    if (key === 'users') renderUsers(data.rows,data.total,{
      overallTotal:data.overall_total,
      periodTotal:data.period_total,
      filterActive:Boolean(state.query || state.createdFrom || state.createdTo),
    });
    else if (key === 'devices') renderDevices(data.rows,data.total);
    else if (key === 'conversations') renderConversations(data.rows,data.total);
    else renderRequests(data.rows,data.total);
    renderTablePage(state);
    updateTableSortIndicators(state);
  }, 'Загружаем таблицу…');
}

async function loadAllTables() {
  await Promise.all(Object.keys(tableStates).map(key => loadTable(key)));
}

function bindTableControls(key) {
  const state = tableStates[key];
  const input = $(`#${state.prefix}Search`);
  let debounce;
  input.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => loadTable(key,true).catch(showDashboardError),300);
  });
  $(`#${state.prefix}Clear`).addEventListener('click', () => {
    input.value = '';
    if (key === 'users') resetUserPeriod();
    loadTable(key,true).catch(showDashboardError);
    input.focus();
  });
  $(`#${state.prefix}Prev`).addEventListener('click', () => {
    state.offset = Math.max(0,state.offset-state.limit);
    loadTable(key).catch(showDashboardError);
  });
  $(`#${state.prefix}Next`).addEventListener('click', () => {
    if (state.offset + state.limit < state.total) state.offset += state.limit;
    loadTable(key).catch(showDashboardError);
  });
  input.closest('.table-panel').querySelector('thead').addEventListener('click', event => {
    const button = event.target.closest('[data-table-sort]');
    if (!button) return;
    const nextSort = button.dataset.tableSort;
    state.order = state.sort === nextSort && state.order === 'desc' ? 'asc' : 'desc';
    state.sort = nextSort;
    state.offset = 0;
    loadTable(key).catch(showDashboardError);
  });
  updateTableSortIndicators(state);
}

function inputDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth()+1).padStart(2,'0');
  const day = String(date.getDate()).padStart(2,'0');
  return `${year}-${month}-${day}`;
}

function setUserPeriod(value) {
  const custom = value === 'custom';
  $('#usersCustomPeriod').classList.toggle('hidden',!custom);
  if (custom) return;
  const from = $('#usersDateFrom');
  const to = $('#usersDateTo');
  if (value === 'all') {
    from.value = '';
    to.value = '';
    return;
  }
  const today = new Date();
  const first = new Date(today);
  if (value !== 'today') first.setDate(first.getDate()-(Number(value)-1));
  from.value = inputDate(first);
  to.value = inputDate(today);
}

function resetUserPeriod() {
  $('#usersPeriod').value = 'all';
  setUserPeriod('all');
}

function showDashboardError(error) {
  if (error.status === 401) {
    sessionStorage.removeItem(TOKEN_KEY);
    return showLogin(error.message);
  }
  $('#dashboardError').textContent = error.message;
  $('#dashboardError').classList.remove('hidden');
}

function showLogin(message = '') {
  topProgressRequests = 0;
  loadedAdminViews.clear();
  $('#adminTopProgress')?.classList.add('hidden');
  $('#dashboard').classList.add('hidden');
  showAdminView('dashboard');
  $('#loginPanel').classList.remove('hidden');
  $('#loginError').textContent = message;
  $('#loginError').classList.toggle('hidden',!message);
  requestAnimationFrame(() => $('#adminToken').focus());
}

function showDashboard() {
  $('#loginPanel').classList.add('hidden');
  $('#dashboard').classList.remove('hidden');
}

async function loadDashboard(token = sessionStorage.getItem(TOKEN_KEY)) {
  if (!token) return showLogin();
  if (dashboardLoading) return;
  // Дочерние панели используют токен из sessionStorage. Сохраняем его до
  // начала параллельных запросов; при отказе авторизации блок catch удалит его.
  sessionStorage.setItem(TOKEN_KEY,token);
  dashboardLoading = true;
  const button = $('#refreshButton');
  button.disabled = true;
  button.classList.add('is-loading');
  $('#dashboardError').classList.add('hidden');
  setPanelLoading('#summaryGrid', true, 'Обновляем сводку…');
  setPanelLoading($('.analytics-grid'), true, 'Обновляем графики…');
  try {
    // Запускаем содержимое текущей вкладки одновременно со сводкой. Ошибку
    // превращаем в значение сразу, чтобы отклонённый промис не оставался
    // необработанным, пока основной запрос ещё выполняется.
    const detailPromise = loadAdminViewData(activeAdminView, {force:true}).then(
      () => null,
      error => error,
    );
    const data = await adminFetch('/api/admin/dashboard',token);
    sessionStorage.setItem(TOKEN_KEY,token);
    showDashboard();
    renderDashboard(data);
    const detailError = await detailPromise;
    if (detailError) throw detailError;
  } catch (error) {
    if (error.status === 401) {
      sessionStorage.removeItem(TOKEN_KEY);
      return showLogin(error.message);
    }
    if ($('#dashboard').classList.contains('hidden')) showLogin(error.message);
    else showDashboardError(error);
  } finally {
    dashboardLoading = false;
    button.disabled = false;
    button.classList.remove('is-loading');
    setPanelLoading('#summaryGrid', false);
    setPanelLoading($('.analytics-grid'), false);
  }
}

$('#loginForm').addEventListener('submit', event => {
  event.preventDefault();
  const token = $('#adminToken').value.trim();
  if (token) loadDashboard(token);
});
$('#refreshButton').addEventListener('click', () => loadDashboard());
$('#logoutButton').addEventListener('click', () => {
  sessionStorage.removeItem(TOKEN_KEY);
  $('#adminToken').value = '';
  showLogin();
});
$('#dashboardTab').addEventListener('click', () => showAdminView('dashboard'));
$('#favoritesTab').addEventListener('click', () => showAdminView('favorites'));
$('#retentionTab').addEventListener('click', () => showAdminView('retention'));
$('#analyticsTab').addEventListener('click', () => showAdminView('analytics'));
$('#serviceResultsTab').addEventListener('click', () => showAdminView('service_results'));
$('#scheduleRevenueTab').addEventListener('click', () => showAdminView('schedule_revenue'));
$('#scheduleRevenueApply').addEventListener('click', () => loadScheduleRevenue().catch(showDashboardError));
$('#salesDynamicsGranularity').addEventListener('change', () => loadSalesDynamics().catch(showDashboardError));
$('#experimentsTab').addEventListener('click', () => showAdminView('experiments'));
$('#metric2Tab').addEventListener('click', () => showAdminView('metric2'));
$('#broadcastsTab').addEventListener('click', () => showAdminView('broadcasts'));
$('#contentTextsTab').addEventListener('click', () => showAdminView('content_texts'));
$('#personalityTab').addEventListener('click', () => showAdminView('personality'));
$('#personalityYandexForm').addEventListener('submit', savePersonalityYandex);
$('#personalityForm').addEventListener('submit', savePersonality);
document.querySelectorAll('[data-personality-profile]').forEach(button => {
  button.addEventListener('click', () => switchPersonalityProfile(button.dataset.personalityProfile));
});
document.querySelectorAll('[data-personality-preset]').forEach(button => {
  button.addEventListener('click', () => {
    applyPersonalityPreset(button.dataset.personalityPreset);
    schedulePersonalitySave();
  });
});
document.querySelectorAll('#personalityForm input[type="range"]').forEach(input => {
  input.addEventListener('input', () => { personalityPreset = 'custom'; renderPersonalitySettings(); });
  input.addEventListener('change', schedulePersonalitySave);
});
document.querySelectorAll('#personalityPsychologyThresholds input').forEach(input => {
  input.addEventListener('change', schedulePersonalitySave);
});
$('#personalityAddressMode').addEventListener('change', () => { personalityPreset = 'custom'; renderPersonalitySettings(); schedulePersonalitySave(); });
$('#personalityProvider').addEventListener('change', () => { renderPersonalitySettings(); schedulePersonalitySave(); });
$('#personalityOpenAIModel').addEventListener('change', () => { renderPersonalitySettings(); schedulePersonalitySave(); });
$('#personalityTestBranchModel').addEventListener('change', () => { ensureDifferentPersonalityModels(); renderPersonalitySettings(); showPersonalityYandexStatus('Есть несохранённые изменения.'); });
$('#personalityTestBranchFallbackModel').addEventListener('change', () => { ensureDifferentPersonalityModels(); renderPersonalitySettings(); showPersonalityYandexStatus('Есть несохранённые изменения.'); });
$('#personalityReset').addEventListener('click', () => { applyPersonalityPreset('balanced'); schedulePersonalitySave(); });
document.querySelectorAll('[data-content-text-tab]').forEach(button => {
  button.addEventListener('click', () => selectContentTextPanel(button.dataset.contentTextTab));
});
$('#monitorTab').addEventListener('click', () => showAdminView('monitor'));
$('#ikpTab').addEventListener('click', () => showAdminView('ikp'));
$('#managersTab').addEventListener('click', () => showAdminView('managers'));
$('#examinationsTab').addEventListener('click', () => showAdminView('examinations'));
$('#costsTab').addEventListener('click', () => showAdminView('costs'));
$('#experimentForm').addEventListener('submit', event => saveExperiment(event));
$('#marketerExaminationTextsForm').addEventListener('submit', saveContentTexts);
$('#marketerExaminationTextsForm').addEventListener('input', event => {
  if (event.target.matches('[data-text-key]')) renderContentTextPreview();
});
$('#contentTextPreviewRule').addEventListener('change', () => renderContentTextPreview());
$('#experimentPeriod').addEventListener('change', () => loadExperiments().catch(showDashboardError));
$('#monitorForm').addEventListener('submit', event => saveFunnelMonitor(event).catch(() => {}));
$('#monitorPreviewButton').addEventListener('click', () => previewFunnelMonitor().catch(error => showMonitorStatus(error.message,true)));
document.querySelectorAll('[data-monitor-analysis]').forEach(button => button.addEventListener('click', () => {
  testFunnelMonitor(button.dataset.monitorAnalysis,button).catch(error => showMonitorStatus(error.message,true));
}));
$('#metric2Apply').addEventListener('click', () => loadMetric2().catch(showDashboardError));
$('#broadcastForm').addEventListener('submit', submitBroadcast);
$('#broadcastTestButton').addEventListener('click', sendBroadcastTest);
$('#broadcastRefresh').addEventListener('click', () => loadBroadcasts().catch(showDashboardError));
$('#broadcastKind').addEventListener('change', handleBroadcastKindChange);
$('#broadcastProvider').addEventListener('change', renderBroadcastPreview);
$('#broadcastTitle').addEventListener('input', renderBroadcastPreview);
$('#broadcastBody').addEventListener('input', renderBroadcastPreview);
$('#broadcastButtonLabel').addEventListener('input', renderBroadcastPreview);
$('#broadcastOptions').addEventListener('input', renderBroadcastPreview);
renderBroadcastPreview();
['#metric2Period','#metric2DateFrom','#metric2DateTo'].forEach(selector => {
  $(selector).addEventListener('change', showMetric2PeriodPrompt);
});
$('#metric2StandardFlow').addEventListener('click', () => {
  if (metric2ActiveFlow !== 'standard') loadMetric2('standard').catch(showDashboardError);
});
$('#metric2ResultFlow').addEventListener('click', () => {
  if (metric2ActiveFlow !== 'result') loadMetric2('result').catch(showDashboardError);
});
$('#metric2MasterclassFlow').addEventListener('click', () => {
  if (metric2ActiveFlow !== 'masterclass') loadMetric2('masterclass').catch(showDashboardError);
});
$('#metric2ExperimentFlow').addEventListener('click', () => {
  if (metric2ActiveFlow !== 'marketer_b') loadMetric2('marketer_b').catch(showDashboardError);
});
$('#metric2MarketerCFlow').addEventListener('click', () => {
  if (metric2ActiveFlow !== 'marketer_c') loadMetric2('marketer_c').catch(showDashboardError);
});
$('#metric2ExperimentLinkCopy').addEventListener('click', async () => {
  const link = $('#metric2ExperimentLink').dataset.link || '';
  const button = $('#metric2ExperimentLinkCopy');
  try {
    await navigator.clipboard.writeText(link);
    const previousText = button.textContent;
    button.textContent = 'Скопировано';
    setTimeout(() => { button.textContent = previousText; }, 1500);
  } catch {}
});
$('#metric2StandardTestLinkCopy').addEventListener('click', async () => {
  const link = $('#metric2StandardTestLink').dataset.link || '';
  const button = $('#metric2StandardTestLinkCopy');
  if (!link) return;
  try {
    await navigator.clipboard.writeText(link);
    const previousText = button.textContent;
    button.textContent = 'Скопировано';
    setTimeout(() => { button.textContent = previousText; }, 1500);
  } catch {}
});
$('#metric2MasterclassTestLinkCopy').addEventListener('click', async () => {
  const link = $('#metric2MasterclassTestLink').dataset.link || '';
  const button = $('#metric2MasterclassTestLinkCopy');
  if (!link) return;
  try {
    await navigator.clipboard.writeText(link);
    const previousText = button.textContent;
    button.textContent = 'Скопировано';
    setTimeout(() => { button.textContent = previousText; }, 1500);
  } catch {}
});
$('#metric2Flow').addEventListener('click', event => {
  const target = event.target.closest('[data-metric2-screen]');
  if (target) openMetric2Screen(target.dataset.metric2Screen);
});
$('#metric2Modal').addEventListener('click', event => {
  const screenLink = event.target.closest('[data-metric2-screen]');
  if (screenLink) {
    openMetric2Screen(screenLink.dataset.metric2Screen);
    return;
  }
  if (event.target.closest('[data-metric2-close]')) closeMetric2Modal();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !$('#metric2Modal').classList.contains('hidden')) closeMetric2Modal();
});
document.addEventListener('click', event => {
  const toggle = event.target.closest('[data-favorite-toggle]');
  if (toggle) {
    const id = toggle.dataset.favoriteToggle;
    if (favoriteAnalytics.has(id)) favoriteAnalytics.delete(id);
    else favoriteAnalytics.add(id);
    saveFavoriteAnalytics();
    return;
  }
  const open = event.target.closest('[data-favorite-open]');
  if (!open) return;
  showAdminView(open.dataset.favoriteOpen);
  requestAnimationFrame(() => {
    const source = findFavoriteSource(open.dataset.favoriteTarget);
    source?.scrollIntoView({behavior:'smooth',block:'center'});
    source?.classList.add('favorite-highlight');
    setTimeout(() => source?.classList.remove('favorite-highlight'),1400);
  });
});
$('#managerCreateForm').addEventListener('submit', createManager);
$('#staffRole').addEventListener('change', updateStaffNotificationLabels);
updateStaffNotificationLabels();
$('#userDataCleanupForm').addEventListener('submit', deleteUserData);
$('#staffList').addEventListener('click', updateManager);
$('#examinationForm').addEventListener('submit', saveExamination);
$('#examinationList').addEventListener('click', manageExamination);
$('#cancelExaminationEdit').addEventListener('click', () => {
  resetExaminationForm();
  showExaminationStatus('');
});
$('#costsPeriod').addEventListener('change', () => loadCosts().catch(showDashboardError));
$('#retentionApply').addEventListener('click', () => {
  loadRetention().catch(showDashboardError);
});
$('#analyticsApply').addEventListener('click', () => {
  analyticsRecentPage = 1;
  loadAnalytics().catch(showDashboardError);
});
$('#serviceResultsApply').addEventListener('click', () => {
  loadServiceResults().catch(showDashboardError);
});
$('#metric2ReofferFlow').addEventListener('click', () => {
  if (metric2ActiveFlow !== 'reoffer') loadMetric2('reoffer').catch(showDashboardError);
});
$('#reofferRefreshDiagnostics').addEventListener('click', () => {
  showReofferDiagnosticStatus('Проверяем систему…');
  loadCheckupReofferDiagnostics()
    .then(() => showReofferDiagnosticStatus('Диагностика обновлена.'))
    .catch(error => showReofferDiagnosticStatus(error.message, true));
});
$('#reofferSaveSettings').addEventListener('click', () => {
  saveCheckupReofferSettings().catch(error => showReofferDiagnosticStatus(error.message, true));
});
$('#reofferCheckSchedule').addEventListener('click', () => {
  checkExaminationSchedule().catch(error => showReofferDiagnosticStatus(error.message, true));
});
$('#reofferTestSend').addEventListener('click', () => {
  sendCheckupReofferTest().catch(error => showReofferDiagnosticStatus(error.message, true));
});
$('#serviceResultsDateBasis').addEventListener('change', updateServiceResultsDateNote);
$('#funnelFromStart').addEventListener('click', () => {
  analyticsFunnelMode = 'start';
  renderAnalyticsFunnel(latestAnalyticsData?.funnel || []);
});
$('#funnelFromPrevious').addEventListener('click', () => {
  analyticsFunnelMode = 'previous';
  renderAnalyticsFunnel(latestAnalyticsData?.funnel || []);
});
$('#analyticsRecentPrev').addEventListener('click', () => {
  if (analyticsRecentPage <= 1) return;
  analyticsRecentPage -= 1;
  loadAnalytics().catch(showDashboardError);
});
$('#analyticsRecentNext').addEventListener('click', () => {
  analyticsRecentPage += 1;
  loadAnalytics().catch(showDashboardError);
});

$('#usersPeriod').addEventListener('change', event => {
  setUserPeriod(event.target.value);
  if (event.target.value !== 'custom') loadTable('users',true).catch(showDashboardError);
});
for (const selector of ['#usersDateFrom','#usersDateTo']) {
  $(selector).addEventListener('change', () => {
    $('#usersPeriod').value = 'custom';
    $('#usersCustomPeriod').classList.remove('hidden');
    loadTable('users',true).catch(showDashboardError);
  });
}

Object.keys(tableStates).forEach(bindTableControls);
decorateFavoriteSources();
setUserPeriod('today');
loadDashboard();
