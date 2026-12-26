/* Life & DevOps AI Tracker — Private Vault Edition
 * - 0 bytes of personal data in public repo / Pages bundle
 * - Reads & writes directly to private GitHub Vault repo (or local dev vault on 127.0.0.1)
 * - Full calendar scheduling for past/today/future days with time intervals
 */

const LS_AUTH = "lt_vault_auth_v2";
const LS_CACHE = "lt_vault_cache_v2";

let state = null;
let stateSha = null;
let feed = { posts: [], totalInSavebot: 0, exportedCount: 0, syncedAt: null };
let reviews = { latest: null, history: [] };

let selectedDate = localDateIso(new Date());
let currentFilter = "current-week";
let searchQuery = "";
let plan60Mode = "upcoming"; // "upcoming" | "all"
let phoneOnlyFilter = false; // По умолчанию false: при открытии сайта всегда показаны ВСЕ задачи
let taskPhoneManual = false;
let dirty = false;
let savingInFlight = false;
let pendingSaveAfterFlight = false;
let autoSaveTimer = null;
let authMode = "github"; // "github" | "local"

const $ = (id) => document.getElementById(id);

/* ---------- DATE & ENCODING HELPERS (BUG-FREE LOCAL TIME & UTF-8) ---------- */

function localDateIso(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function parseIsoLocal(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d);
}

function addDaysIso(iso, delta) {
  const dt = parseIsoLocal(iso);
  dt.setDate(dt.getDate() + delta);
  return localDateIso(dt);
}

const DOW_SHORT = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];
const DOW_FULL = ["Воскресенье", "Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота"];
const MONTHS_SHORT = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];

function formatHumanDate(iso) {
  const dt = parseIsoLocal(iso);
  const today = localDateIso();
  let rel = "";
  if (iso === today) rel = " • Сегодня";
  else if (iso === addDaysIso(today, 1)) rel = " • Завтра";
  else if (iso === addDaysIso(today, -1)) rel = " • Вчера";
  return `${DOW_FULL[dt.getDay()]}, ${dt.getDate()} ${MONTHS_SHORT[dt.getMonth()]} ${dt.getFullYear()}${rel}`;
}

function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToUtf8(b64) {
  const clean = b64.replace(/\s+/g, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder("utf-8").decode(bytes);
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttr(s) {
  return escapeHtml(s).replace(/'/g, "&#39;");
}

function toast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(() => el.classList.remove("show"), 3200);
}

/* ---------- AUTH & VAULT STORAGE ---------- */

function getAuthCfg() {
  try {
    return JSON.parse(localStorage.getItem(LS_AUTH) || "{}");
  } catch {
    return {};
  }
}

function setAuthCfg(cfg) {
  localStorage.setItem(LS_AUTH, JSON.stringify(cfg));
}

function isLocalhost() {
  return location.hostname === "localhost" || location.hostname === "127.0.0.1";
}

async function ghFetchContentsMeta(cfg, path) {
  const branch = cfg.branch || "main";
  const url = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${path}?ref=${encodeURIComponent(branch)}`;
  const res = await fetch(url, {
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      Accept: "application/vnd.github+json",
    },
  });
  if (res.status === 401 || res.status === 403) {
    throw new Error("Токен не подходит или нет доступа к приватному репозиторию " + cfg.repo);
  }
  if (res.status === 404) {
    return null;
  }
  if (!res.ok) {
    throw new Error(`GitHub API HTTP ${res.status}`);
  }
  const meta = await res.json();
  if (meta.content) {
    return { sha: meta.sha, json: JSON.parse(base64ToUtf8(meta.content)) };
  }
  // Для файлов > 1 МБ запрашиваем raw
  const rawJson = await ghFetchRawJson(cfg, path);
  return { sha: meta.sha, json: rawJson };
}

async function ghFetchRawJson(cfg, path) {
  const branch = cfg.branch || "main";
  const url = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${path}?ref=${encodeURIComponent(branch)}`;
  const res = await fetch(url, {
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      Accept: "application/vnd.github.raw+json",
    },
  });
  if (!res.ok) return null;
  return res.json();
}

async function loadFromGithubVault(cfg) {
  const stateData = await ghFetchContentsMeta(cfg, "data/state.json");
  if (!stateData || !stateData.json) {
    throw new Error(`В репозитории ${cfg.owner}/${cfg.repo} не найден data/state.json`);
  }
  stateSha = stateData.sha;
  let remoteState = stateData.json;

  // Проверяем локальный несохранённый черновик этого устройства
  let restoredLocalDraft = false;
  try {
    const cached = JSON.parse(localStorage.getItem(LS_CACHE) || "null");
    if (cached && cached.dirty && cached.state) {
      const cTime = Date.parse(cached.state.meta?.updatedAt || 0);
      const rTime = Date.parse(remoteState.meta?.updatedAt || 0);
      if (cTime > rTime) {
        remoteState = cached.state;
        dirty = true;
        restoredLocalDraft = true;
      }
    }
  } catch {}

  state = normalizeState(remoteState);

  const [feedJson, reviewsJson] = await Promise.all([
    ghFetchRawJson(cfg, "data/savebot_feed.json").catch(() => null),
    ghFetchRawJson(cfg, "data/ai_reviews.json").catch(() => null),
  ]);
  if (feedJson) feed = feedJson;
  if (reviewsJson) reviews = reviewsJson;
  authMode = "github";

  // Если восстановили несохранённый локальный черновик (например, закрыли вкладку до автосохранения) — сразу доотправляем в GitHub
  if (restoredLocalDraft && cfg.autoSave !== false) {
    clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(() => {
      saveStateNow(true);
    }, 300);
  }
}

async function loadFromLocalDevServer() {
  const res = await fetch("/local-vault/data/state.json?t=" + Date.now(), { cache: "no-store" });
  if (!res.ok) throw new Error("Локальный сервер хранилища не запущен (используй serve_local.bat)");
  state = normalizeState(await res.json());
  try {
    const fRes = await fetch("/local-vault/data/savebot_feed.json?t=" + Date.now(), { cache: "no-store" });
    if (fRes.ok) feed = await fRes.json();
  } catch {}
  try {
    const rRes = await fetch("/local-vault/data/ai_reviews.json?t=" + Date.now(), { cache: "no-store" });
    if (rRes.ok) reviews = await rRes.json();
  } catch {}
  authMode = "local";
  dirty = false;
}

function normalizeState(s) {
  s = s || {};
  s.meta = s.meta || {
    goalDate: "2027-09-01",
    savedEur: 0,
    targetSavedEur: 10000,
    selectedLanguage: "Выберу в январе (DE / ES)",
    currentDevopsWeek: 1,
  };
  s.deadlines = Array.isArray(s.deadlines) ? s.deadlines : [];
  s.devopsWeeks = Array.isArray(s.devopsWeeks) ? s.devopsWeeks : [];
  s.dailyLogs = Array.isArray(s.dailyLogs) ? s.dailyLogs : [];
  s.interviews = Array.isArray(s.interviews) ? s.interviews : [];
  s.readPostIds = Array.isArray(s.readPostIds) ? s.readPostIds : [];
  s.activeCourses = Array.isArray(s.activeCourses) ? s.activeCourses : [];
  s.aiChatHistory = Array.isArray(s.aiChatHistory) ? s.aiChatHistory : [];
  s.scheduledTasks = s.scheduledTasks && typeof s.scheduledTasks === "object" ? s.scheduledTasks : {};
  return s;
}

function markDirty(delayMs = 2500) {
  dirty = true;
  state.meta.updatedAt = new Date().toISOString();
  localStorage.setItem(LS_CACHE, JSON.stringify({ dirty: true, state }));
  updateSyncPill();

  const cfg = getAuthCfg();
  const autoSave = cfg.autoSave !== false;
  if (autoSave && (authMode === "local" || (cfg.owner && cfg.repo && cfg.token))) {
    clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(() => {
      saveStateNow(true);
    }, delayMs);
  }
}

function updateSyncPill() {
  const pill = $("sync-status");
  if (savingInFlight) {
    pill.textContent = "Сохранение…";
    pill.className = "pill pill-warn";
    return;
  }
  if (authMode === "local") {
    pill.textContent = dirty ? "Локально (не сохранено)" : "💻 Локальный Vault";
    pill.className = "pill " + (dirty ? "pill-warn" : "pill-ok");
    return;
  }
  if (dirty) {
    pill.textContent = "Есть несохранённые правки";
    pill.className = "pill pill-warn";
  } else {
    pill.textContent = "🔒 Vault синхронизирован";
    pill.className = "pill pill-ok";
  }
}

async function saveStateNow(silent = false) {
  if (!state) return;
  if (savingInFlight) {
    pendingSaveAfterFlight = true;
    return;
  }
  clearTimeout(autoSaveTimer);
  const snapshotUpdatedAt = state.meta?.updatedAt;

  if (authMode === "local") {
    savingInFlight = true;
    updateSyncPill();
    try {
      const res = await fetch("/local-vault/save-state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(state, null, 2),
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      if (state.meta?.updatedAt === snapshotUpdatedAt) {
        dirty = false;
        localStorage.setItem(LS_CACHE, JSON.stringify({ dirty: false, state }));
      } else {
        pendingSaveAfterFlight = true;
      }
      if (!silent) toast("Сохранено в F:\\life-tracker-vault!");
    } catch (e) {
      if (!silent) toast("Ошибка локального сохранения: " + e.message);
    } finally {
      savingInFlight = false;
      updateSyncPill();
      if (pendingSaveAfterFlight) {
        pendingSaveAfterFlight = false;
        saveStateNow(true);
      }
    }
    return;
  }

  const cfg = getAuthCfg();
  if (!cfg.owner || !cfg.repo || !cfg.token) {
    switchTab("settings");
    toast("Укажи токен приватного хранилища в Настройках");
    return;
  }

  savingInFlight = true;
  updateSyncPill();
  const btn = $("btn-sync-gh");
  btn.disabled = true;

  try {
    const branch = cfg.branch || "main";
    const path = "data/state.json";
    if (!stateSha) {
      const cur = await ghFetchContentsMeta(cfg, path);
      stateSha = cur?.sha || null;
    }

    const doPut = async (sha) => {
      const b64 = utf8ToBase64(JSON.stringify(state, null, 2));
      return fetch(
        `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${path}`,
        {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${cfg.token}`,
            Accept: "application/vnd.github+json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            message: `vault: update progress (${localDateIso()})`,
            content: b64,
            branch,
            ...(sha ? { sha } : {}),
          }),
        }
      );
    };

    let res = await doPut(stateSha);
    // При 409 Conflict НИКОГДА не перезатираем облако старой вкладкой — подтягиваем свежую версию!
    if (res.status === 409) {
      const latest = await ghFetchContentsMeta(cfg, path);
      if (latest?.sha) stateSha = latest.sha;
      if (latest?.json) {
        state = normalizeState(latest.json);
        dirty = false;
        localStorage.setItem(LS_CACHE, JSON.stringify({ dirty: false, state }));
        renderAll();
      }
      toast("🔄 В облаке была более новая версия — трекер обновлён, повтори последнее действие");
      return;
    }

    if (!res.ok) {
      const errTxt = await res.text();
      throw new Error(`${res.status}: ${errTxt.slice(0, 120)}`);
    }

    const out = await res.json();
    if (out?.content?.sha) stateSha = out.content.sha;

    if (state.meta?.updatedAt === snapshotUpdatedAt) {
      dirty = false;
      localStorage.setItem(LS_CACHE, JSON.stringify({ dirty: false, state }));
    } else {
      pendingSaveAfterFlight = true;
    }
    if (!silent) toast("🔒 Прогресс сохранён в приватный Vault!");
  } catch (e) {
    toast("Ошибка сохранения: " + e.message);
  } finally {
    savingInFlight = false;
    btn.disabled = false;
    updateSyncPill();
    if (pendingSaveAfterFlight) {
      pendingSaveAfterFlight = false;
      saveStateNow(true);
    }
  }
}

async function triggerNightlyReplanWorkflow() {
  if (authMode === "local" || (isLocalhost() && !getAuthCfg().token)) {
    toast("🌙 Запускаю ночной ИИ-пересчёт локально через agy…");
    try {
      const res = await fetch("/local-vault/run-nightly-replan", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      await loadFromLocalDevServer();
      renderAll();
      toast("🌙 Ночной ИИ-пересчёт завершён и загружен!");
    } catch (e) {
      toast("Ошибка локального пересчёта: " + e.message);
    }
    return;
  }
  const cfg = getAuthCfg();
  if (authMode !== "github" || !cfg.owner || !cfg.repo || !cfg.token) {
    toast("Войди через GitHub Token (или запусти локально: python F:\\life-tracker-vault\\scripts\\nightly_replan.py)");
    return;
  }
  const branch = cfg.branch || "main";
  try {
    const res = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/actions/workflows/nightly-replan.yml/dispatches`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ref: branch, inputs: { force: "true" } }),
      }
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    toast("🌙 Ночной ИИ-пересчёт запущен в GitHub Actions! Обнови страницу через ~1 мин.");
  } catch (e) {
    toast("Не удалось запустить ночной пересчёт: " + e.message);
  }
}

async function triggerAiWorkflow() {
  if (authMode === "local" || (isLocalhost() && !getAuthCfg().token)) {
    toast("🤖 Генерирую ИИ-обзор недели локально через agy…");
    try {
      const res = await fetch("/local-vault/run-ai-review", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      await loadFromLocalDevServer();
      renderAll();
      toast("✅ ИИ-обзор недели обновлён!");
    } catch (e) {
      toast("Ошибка локального ИИ-обзора: " + e.message);
    }
    return;
  }
  const cfg = getAuthCfg();
  if (authMode !== "github" || !cfg.owner || !cfg.repo || !cfg.token) {
    toast("Локально запусти F:\\life-tracker-vault\\sync.bat, либо войди через GitHub Token");
    return;
  }
  const branch = cfg.branch || "main";
  try {
    const res = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/actions/workflows/ai-review.yml/dispatches`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ref: branch }),
      }
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    toast("ИИ-обзор запущен в приватном репозитории! Нажми «Подтянуть данные» через ~1 мин.");
  } catch (e) {
    toast("Не удалось запустить workflow: " + e.message);
  }
}

/* ---------- SCHEDULE & TIME INTERVAL HELPERS ---------- */

const PRIORITY_ORDER = { high: 0, focus: 1, normal: 2 };
const PRIORITY_META = {
  high: { badge: "🔥 Сделать первым", cls: "prio-high", rowCls: "prio-high-row", icon: "🔥" },
  focus: { badge: "🎯 Больше внимания", cls: "prio-focus", rowCls: "prio-focus-row", icon: "🎯" },
  normal: { badge: "", cls: "", rowCls: "", icon: "⚪" },
};

function getTaskPriority(task) {
  if (!task) return "normal";
  if (task.priority === "high" || task.priority === "focus" || task.priority === "normal") {
    return task.priority;
  }
  const title = String(task.title || "");
  if (task.fixedDate && !task.coursePostId) return "high";
  if (/заявлен|экзамен|сочинен|дедлайн|собес|оффер|резюме|критичн|первым/i.test(title)) return "high";
  if (/практика|лаба|тренажёр|killercoda|sadservers|dockerfile|docker-compose|terraform|ansible|kubernetes|helm|nginx|systemd|пайплайн|курс/i.test(title)) {
    return "focus";
  }
  return "normal";
}

function cycleTaskPriority(current) {
  if (current === "high") return "focus";
  if (current === "focus") return "normal";
  return "high";
}

function getTasksForDate(iso) {
  const arr = state.scheduledTasks?.[iso] || [];
  return [...arr].sort((a, b) => {
    const aKey = a.allDay ? "00:00" : a.startTime || "99:99";
    const bKey = b.allDay ? "00:00" : b.startTime || "99:99";
    const cmp = aKey.localeCompare(bKey);
    if (cmp !== 0) return cmp;
    return PRIORITY_ORDER[getTaskPriority(a)] - PRIORITY_ORDER[getTaskPriority(b)];
  });
}

function setTasksForDate(iso, arr) {
  state.scheduledTasks = state.scheduledTasks || {};
  if (!arr || arr.length === 0) {
    delete state.scheduledTasks[iso];
  } else {
    state.scheduledTasks[iso] = arr;
  }
}

function calcMinutes(startTime, endTime) {
  if (!startTime || !endTime) return 0;
  const [sh, sm] = startTime.split(":").map(Number);
  const [eh, em] = endTime.split(":").map(Number);
  const diff = eh * 60 + em - (sh * 60 + sm);
  return diff > 0 ? diff : 0;
}

function formatDuration(mins) {
  if (mins <= 0) return "⏱ Без тайминга";
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h > 0 && m > 0) return `⏱ ${h} ч ${m} мин`;
  if (h > 0) return `⏱ ${h} ч`;
  return `⏱ ${m} мин`;
}

const CAT_LABELS = {
  devops: "DevOps",
  ege: "ЕГЭ / Сочинение",
  career: "Карьера",
  life: "Жизнь / Отдых",
};

function isRoutineTask(task) {
  return /^(vit-|sport-)/.test(String(task?.id || ""));
}

function isPhoneFriendlyTask(task) {
  if (!task) return false;
  if (typeof task.phoneFriendly === "boolean") return task.phoneFriendly;
  const url = String(task.url || "");
  if (url.toLowerCase().startsWith("lifecourse://")) return false;
  const resAndTitle = `${task.resource || ""} ${task.title || ""}`;
  if (/f:\\courses|lifecourse:\/\//i.test(resAndTitle)) return false;
  const title = String(task.title || "");
  if (/^\s*(практика|лаба|тренажёр)\b/i.test(title)) return false;
  if (
    /поднять ubuntu|wsl2|\bvm\b|minikube|k3s|killercoda|sadservers|переписать dockerfile|docker-compose|добавить в пайплайн|довести пайплайн|helm-чарт|terraform apply|ansible-роль|kube-prometheus|скрипт парсинга|распаковать/i.test(
      title
    )
  ) {
    return false;
  }
  return true;
}

/* ---------- RENDERING ---------- */

function calcStreak() {
  const activeDates = new Set((state.dailyLogs || []).map((l) => l.date));
  // Также засчитываем день в серию, если в этот день выполнена хотя бы 1 запланированная задача
  for (const [dt, tasks] of Object.entries(state.scheduledTasks || {})) {
    if (tasks.some((t) => t.done)) activeDates.add(dt);
  }
  let streak = 0;
  let curIso = localDateIso();
  for (let i = 0; i < 365; i++) {
    if (activeDates.has(curIso)) {
      streak++;
    } else if (i > 0) {
      break;
    }
    curIso = addDaysIso(curIso, -1);
  }
  return streak;
}

function renderAll() {
  if (!state) return;
  renderHeaderAndKpis();
  renderDateNavigator();
  renderSelectedDaySchedule();
  renderSelectedDayHabitsAndLogs();
  renderWeeklyCourses();
  renderSelectedDayPosts();
  renderDeadlines();
  renderPlan60Overview();
  renderDevops();
  renderSavebot();
  renderAiReviews();
  renderAiChat();
  renderInterviews();
  renderSettings();
  updateSyncPill();
}

function renderHeaderAndKpis() {
  const goal = parseIsoLocal(state.meta.goalDate || "2027-09-01");
  const now = parseIsoLocal(localDateIso());
  const daysLeft = Math.max(0, Math.round((goal - now) / 86400000));
  $("days-left-badge").textContent = `осталось ${daysLeft} дн.`;

  const allTopics = state.devopsWeeks.flatMap((w) => w.topics);
  const doneTopics = allTopics.filter((t) => t.done).length;
  const pct = allTopics.length ? Math.round((doneTopics / allTopics.length) * 100) : 0;
  $("kpi-devops").textContent = `${pct}%`;
  $("kpi-devops-bar").style.width = `${pct}%`;
  $("kpi-devops-sub").textContent = `${doneTopics}/${allTopics.length} тем • Неделя ${state.meta.currentDevopsWeek}`;

  const allSched = Object.values(state.scheduledTasks || {}).flat();
  const doneSched = allSched.filter((t) => t.done).length;
  const schedPct = allSched.length ? Math.round((doneSched / allSched.length) * 100) : 0;
  $("kpi-sched").textContent = `${doneSched}/${allSched.length}`;
  $("kpi-sched-bar").style.width = `${schedPct}%`;
  $("kpi-sched-sub").textContent = `План по дням (${schedPct}%)`;

  const saved = Number(state.meta.savedEur || 0);
  const target = Number(state.meta.targetSavedEur || 10000);
  const eurPct = target > 0 ? Math.min(100, Math.round((saved / target) * 100)) : 0;
  $("kpi-eur").textContent = `€${saved.toLocaleString("ru-RU")}`;
  $("kpi-eur-bar").style.width = `${eurPct}%`;
  $("kpi-eur-sub").textContent = `Цель €${target.toLocaleString("ru-RU")} (${eurPct}%)`;

  const ivs = state.interviews || [];
  const offers = ivs.filter((i) => i.stage === "Оффер").length;
  $("badge-interviews").textContent = ivs.length;
  $("kpi-streak").textContent = `${calcStreak()} дн`;
  $("kpi-interviews-sub").textContent = `Собесов: ${ivs.length} • Офферов: ${offers}`;
  $("badge-savebot").textContent = feed.exportedCount || feed.posts?.length || 0;
}

function renderDateNavigator() {
  $("selected-date-picker").value = selectedDate;
  const today = localDateIso();

  // Строим 7 дней вокруг выбранной даты (-2 .. +4)
  const strip = $("week-strip");
  const cells = [];
  for (let offset = -2; offset <= 4; offset++) {
    const iso = addDaysIso(selectedDate, offset);
    const dt = parseIsoLocal(iso);
    const tasks = getTasksForDate(iso);
    const doneCnt = tasks.filter((t) => t.done).length;
    const isSel = iso === selectedDate;
    const isToday = iso === today;
    const allDone = tasks.length > 0 && doneCnt === tasks.length;

    cells.push(`<div class="day-pill ${isSel ? "selected" : ""} ${isToday ? "today" : ""}" data-pick-date="${iso}">
      <div class="day-pill-dow">${DOW_SHORT[dt.getDay()]}${isToday ? " • сег" : ""}</div>
      <div class="day-pill-num">${dt.getDate()} ${MONTHS_SHORT[dt.getMonth()]}</div>
      <div class="day-pill-cnt ${allDone ? "all-done" : ""}">
        ${tasks.length ? `${doneCnt}/${tasks.length} задач` : "свободно"}
      </div>
    </div>`);
  }
  strip.innerHTML = cells.join("");

  strip.querySelectorAll("[data-pick-date]").forEach((el) => {
    el.addEventListener("click", () => {
      selectedDate = el.dataset.pickDate;
      renderAll();
    });
  });
}

function renderSelectedDaySchedule() {
  $("selected-day-heading").textContent = formatHumanDate(selectedDate);
  const dt = parseIsoLocal(selectedDate);
  const dow = dt.getDay();
  if (dow === 0) {
    $("selected-day-subtitle").textContent = "Воскресенье: курьерка 09:00–16:00 • Вечером отдых и 15 мин на план недели";
  } else if (dow === 6) {
    $("selected-day-subtitle").textContent = "Суббота: курьерка 09:00–16:00 • Вечером максимум 40 мин лёгкого чтения/откликов";
  } else if (dow === 5) {
    $("selected-day-subtitle").textContent = "Пятница разгрузки: повторение недели вслух до 17:00 без перегруза новой теорией";
  } else {
    $("selected-day-subtitle").textContent = "Будни: свободное окно до 17:00 (оптимум 2–2.5 ч фокуса, вечером после курьерки — отдых)";
  }

  const tasks = getTasksForDate(selectedDate);
  const phoneTasksCount = tasks.filter((t) => isPhoneFriendlyTask(t)).length;
  const toggleBtn = $("btn-toggle-phone-only");
  if (toggleBtn) {
    toggleBtn.classList.toggle("active", phoneOnlyFilter);
    toggleBtn.textContent = phoneOnlyFilter
      ? `📱 Только с телефона: Вкл (${phoneTasksCount}/${tasks.length})`
      : `📱 Только с телефона: Выкл (все ${tasks.length})`;
  }

  const studyMins = tasks
    .filter((t) => !isRoutineTask(t))
    .reduce((acc, t) => acc + calcMinutes(t.startTime, t.endTime), 0);
  const durBadge = $("day-duration-badge");
  const isOverloaded = (dow >= 1 && dow <= 5 && studyMins > 240) || ((dow === 0 || dow === 6) && studyMins > 90);
  durBadge.textContent =
    studyMins > 0
      ? formatDuration(studyMins) + (isOverloaded ? " (многовато!)" : "")
      : tasks.length
      ? "⏱ Режим / отдых"
      : "⏱ Без тайминга";
  durBadge.className = "pill " + (isOverloaded ? "pill-warn" : studyMins > 0 ? "pill-ok" : "pill-muted");

  const box = $("day-schedule-list");
  const visibleTasks = phoneOnlyFilter ? tasks.filter((t) => isPhoneFriendlyTask(t)) : tasks;

  if (!tasks.length) {
    box.innerHTML = `<div class="log-card"><span class="muted">На этот день пока нет задач по времени. Добавь слот ниже!</span></div>`;
    return;
  }

  if (!visibleTasks.length && phoneOnlyFilter) {
    box.innerHTML = `<div class="log-card row-between wrap">
      <span class="muted">На этот день нет задач «с телефона» (скрыто ПК-задач: ${tasks.length}).</span>
      <button type="button" class="btn btn-sm btn-ghost" id="btn-show-all-day-inline">Показать все (${tasks.length})</button>
    </div>`;
    const inlineBtn = $("btn-show-all-day-inline");
    if (inlineBtn) {
      inlineBtn.addEventListener("click", () => {
        phoneOnlyFilter = false;
        renderSelectedDaySchedule();
      });
    }
    return;
  }

  box.innerHTML = visibleTasks
    .map((t) => {
      const timeLabel = t.allDay
        ? "🗓 Весь день"
        : t.startTime && t.endTime
        ? `${t.startTime} – ${t.endTime}`
        : t.startTime
        ? `с ${t.startTime}`
        : "В любое время";
      const catClass = `cat-${t.category || "devops"}`;
      const isPhone = isPhoneFriendlyTask(t);
      const prio = getTaskPriority(t);
      const prioMeta = PRIORITY_META[prio];
      const prioHtml = prioMeta.badge
        ? `<span class="prio-badge ${prioMeta.cls}">${prioMeta.badge}</span>`
        : "";
      const resHtml = t.resource
        ? t.url
          ? t.url.startsWith("lifecourse://")
            ? `<a href="${escapeAttr(t.url)}" class="tag" style="text-decoration:none;" title="Открыть папку курса в Проводнике">📂 ${escapeHtml(t.resource)}</a>`
            : `<a href="${escapeAttr(t.url)}" target="_blank" rel="noopener" class="tag" style="text-decoration:none;">🎓 ${escapeHtml(t.resource)} ↗</a>`
          : `<span class="tag">🎓 ${escapeHtml(t.resource)}</span>`
        : "";
      return `<div class="task-row ${t.done ? "done" : ""} ${t.allDay ? "all-day-task" : ""} ${!t.done ? prioMeta.rowCls : ""}">
        <label class="task-left">
          <input type="checkbox" ${t.done ? "checked" : ""} data-toggle-task="${escapeAttr(t.id)}" />
          <div>
            <div class="task-badges">
              <span class="time-badge ${t.allDay ? "all-day" : ""}">${escapeHtml(timeLabel)}</span>
              ${prioHtml}
              <span class="cat-badge ${catClass}">${escapeHtml(CAT_LABELS[t.category] || "Дело")}</span>
              ${isPhone ? `<span class="tag" title="Показывается на виджете iPhone">📱 С телефона</span>` : ""}
              ${resHtml}
            </div>
            <div class="task-text">${escapeHtml(t.title)}</div>
            ${t.focusNote ? `<div class="task-focus-note">💡 ${escapeHtml(t.focusNote)}</div>` : ""}
          </div>
        </label>
        <div class="task-actions">
          <button type="button" class="icon-btn" data-prio-task="${escapeAttr(t.id)}" title="Переключить приоритет: 🔥 Сделать первым → 🎯 Больше внимания → ⚪ Обычная">${prioMeta.icon}</button>
          <button type="button" class="icon-btn" data-phone-task="${escapeAttr(t.id)}" title="${isPhone ? "Убрать с виджета iPhone" : "Показать на виджете iPhone"}">📱</button>
          <button type="button" class="icon-btn" data-edit-task="${escapeAttr(t.id)}" title="Изменить время или текст">✏️</button>
          <button type="button" class="icon-btn" data-shift-task="${escapeAttr(t.id)}" title="Перенести на следующий день">→</button>
          <button type="button" class="icon-btn" data-del-task="${escapeAttr(t.id)}" title="Удалить">✕</button>
        </div>
      </div>`;
    })
    .join("");

  box.querySelectorAll("[data-toggle-task]").forEach((cb) => {
    cb.addEventListener("change", () => {
      const list = state.scheduledTasks[selectedDate] || [];
      const item = list.find((x) => x.id === cb.dataset.toggleTask);
      if (item) {
        item.done = cb.checked;
        if (item.coursePostId) syncCourseProgressFromSchedule(item.coursePostId);
        markDirty(400);
        renderHeaderAndKpis();
        renderDateNavigator();
        renderSelectedDaySchedule();
        renderWeeklyCourses();
        renderPlan60Overview();
      }
    });
  });

  box.querySelectorAll("[data-prio-task]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const list = state.scheduledTasks[selectedDate] || [];
      const item = list.find((x) => x.id === btn.dataset.prioTask);
      if (!item) return;
      const next = cycleTaskPriority(getTaskPriority(item));
      item.priority = next;
      markDirty();
      renderSelectedDaySchedule();
      renderPlan60Overview();
      toast(
        next === "high"
          ? "🔥 Помечено: Сделать первым"
          : next === "focus"
          ? "🎯 Помечено: Уделить больше внимания"
          : "⚪ Обычный приоритет"
      );
    });
  });

  box.querySelectorAll("[data-phone-task]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const list = state.scheduledTasks[selectedDate] || [];
      const item = list.find((x) => x.id === btn.dataset.phoneTask);
      if (!item) return;
      item.phoneFriendly = !isPhoneFriendlyTask(item);
      markDirty();
      renderSelectedDaySchedule();
      toast(item.phoneFriendly ? "📱 Задача добавлена в виджет iPhone" : "💻 Задача скрыта с виджета iPhone (только ПК)");
    });
  });

  box.querySelectorAll("[data-edit-task]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const list = state.scheduledTasks[selectedDate] || [];
      const item = list.find((x) => x.id === btn.dataset.editTask);
      if (!item) return;
      const newStart = prompt("Время начала (ЧЧ:ММ, можно пусто):", item.startTime || "");
      if (newStart === null) return;
      const newEnd = prompt("Время окончания (ЧЧ:ММ, можно пусто):", item.endTime || "");
      if (newEnd === null) return;
      const newTitle = prompt("Текст задачи:", item.title);
      if (newTitle === null || !newTitle.trim()) return;
      item.startTime = newStart.trim();
      item.endTime = newEnd.trim();
      item.title = newTitle.trim();
      markDirty();
      renderSelectedDaySchedule();
      renderSelectedDayPosts();
      renderPlan60Overview();
    });
  });

  box.querySelectorAll("[data-shift-task]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const list = state.scheduledTasks[selectedDate] || [];
      const idx = list.findIndex((x) => x.id === btn.dataset.shiftTask);
      if (idx < 0) return;
      const [moved] = list.splice(idx, 1);
      setTasksForDate(selectedDate, list);
      let nextIso = addDaysIso(selectedDate, 1);
  for (let hop = 0; hop < 14 && isFixedHolidayOrWeekend(nextIso); hop++) {
    nextIso = addDaysIso(nextIso, 1);
  }
      const nextList = state.scheduledTasks[nextIso] || [];
      nextList.push(moved);
      setTasksForDate(nextIso, nextList);
      markDirty();
      renderAll();
      toast(`Перенесено на ${nextIso}`);
    });
  });

  box.querySelectorAll("[data-del-task]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const list = (state.scheduledTasks[selectedDate] || []).filter((x) => x.id !== btn.dataset.delTask);
      setTasksForDate(selectedDate, list);
      markDirty();
      renderAll();
    });
  });
}

function renderSelectedDayHabitsAndLogs() {
  $("habit-date-label").textContent = selectedDate === localDateIso() ? "сегодня" : selectedDate;
  const existing = (state.dailyLogs || []).find((l) => l.date === selectedDate);
  $("h-devops").checked = !!existing?.habits?.devops;
  $("h-jobs").checked = !!existing?.habits?.jobs;
  $("h-ege").checked = !!existing?.habits?.ege;
  $("day-fact").value = existing?.fact || "";

  const logs = [...(state.dailyLogs || [])]
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 6);
  const box = $("recent-logs");
  if (!logs.length) {
    box.innerHTML = `<p class="muted">Пока нет итогов дня. Вечером перед курьеркой запиши 1 короткий факт дня!</p>`;
    return;
  }
  box.innerHTML = logs
    .map((l) => {
      const h = [
        l.habits?.devops ? "DevOps" : null,
        l.habits?.jobs ? "Карьера" : null,
        l.habits?.ege ? "ЕГЭ/Язык" : null,
      ].filter(Boolean);
      return `<div class="log-card" style="cursor:pointer;" data-open-log-date="${escapeAttr(l.date)}">
        <div class="row-between">
          <strong>${escapeHtml(l.date)}</strong>
          <span class="muted">${h.join(" • ") || "Заметка"}</span>
        </div>
        ${l.fact ? `<div style="margin-top:4px;">💡 ${escapeHtml(l.fact)}</div>` : ""}
      </div>`;
    })
    .join("");

  box.querySelectorAll("[data-open-log-date]").forEach((el) => {
    el.addEventListener("click", () => {
      selectedDate = el.dataset.openLogDate;
      renderAll();
    });
  });
}

function matchesTopicTerm(text, term) {
  if (!text || !term) return false;
  if (term === "сеть" || term === "сети") {
    return /(^|[^а-яё])сет(ь|и|ей|евой|евые|евая)(?=$|[^а-яё])/i.test(text);
  }
  if (term === "логи") {
    return /(^|[^а-яё])лог(и|ов|ам|ирован)/i.test(text);
  }
  if (term.length <= 4 || /^[a-z0-9/_-]+$/i.test(term)) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^a-zа-яё0-9_])${escaped}(?=$|[^a-zа-яё0-9_])`, "i").test(text);
  }
  return text.includes(term);
}

const TOPIC_SYNONYMS = {
  kubernetes: ["kubernetes", "k8s", "кубер", "helm", "pod", "ingress", "kubectl", "кластер", "minikube", "k3s"],
  docker: ["docker", "докер", "контейнер", "dockerfile", "compose", "cgroups", "namespaces"],
  linux: ["linux", "линукс", "bash", "systemd", "ubuntu", "ssh", "inode", "oom", "lsof", "iostat", "journalctl"],
  network: ["сеть", "сети", "nginx", "dns", "tcp", "http", "https", "tls", "sni", "vpn", "proxy", "502", "504", "tcpdump"],
  cicd: ["ci/cd", "cicd", "gitlab", "github", "actions", "пайплайн", "деплой", "git", "rebase", "canary"],
  iac: ["terraform", "терраформ", "tfstate", "ansible", "ансибл", "iac", "облак", "aws"],
  monitoring: ["prometheus", "grafana", "loki", "elk", "мониторинг", "логи", "postgres", "pg_dump"],
  career: ["собес", "собеседован", "резюме", "оффер", "отклик", "hr", "карьер", "star"],
  ai: ["ии", "ai", "claude", "gemini", "gpt", "агент", "промпт", "mcp", "нейросет"],
  life: ["привычк", "продуктивн", "фокус", "финанс", "переезд", "европ", "немецк", "испанск", "егэ", "сочинен"],
};

const COURSE_TAGS_FALLBACK = new Set([
  "курс", "курсы", "видеокурс", "интенсив", "практикум", "буткамп", "архив",
]);
const COURSE_RE_FALLBACK = /(полный курс|бесплатный курс|видеокурс|программа\s+(?:учебного\s+)?курса|чему вы научитесь|курс\s+[«"']|курс\s+по\s+|курс\s+skillbox|курс\s+slurm|многотомный.*архив|7z-архив|\bbootcamp\b|\d+-недельн\w+.*курс|суммарный размер.*\d+[.,]?\d*\s*гб|\b\d+[.,]?\d*\s*гб\b)/i;

function isCoursePost(post) {
  if (!post) return false;
  if (typeof post.isCourse === "boolean") return post.isCourse;
  const tags = (post.tags || []).map((t) => String(t).toLowerCase().trim());
  if (tags.some((t) => COURSE_TAGS_FALLBACK.has(t))) return true;
  return COURSE_RE_FALLBACK.test(`${post.title || ""} ${post.summary || ""}`);
}

function formatShortDate(iso) {
  if (!iso) return "";
  const dt = parseIsoLocal(iso);
  return `${dt.getDate()} ${MONTHS_SHORT[dt.getMonth()]}`;
}

function shortCourseTitle(title, maxLen = 84) {
  const s = String(title || "").replace(/\s+/g, " ").trim();
  return s.length <= maxLen ? s : s.slice(0, maxLen - 1).trim() + "…";
}

function mapPostCatToTaskCat(cat) {
  if (cat === "career") return "career";
  if (cat === "life") return "life";
  return "devops";
}

function syncCourseProgressFromSchedule(postId) {
  const course = (state.activeCourses || []).find((c) => c.postId === postId);
  if (!course) return;
  let doneCnt = 0;
  for (const tasks of Object.values(state.scheduledTasks || {})) {
    for (const t of tasks) {
      if (t.coursePostId === postId && t.done) doneCnt++;
    }
  }
  course.daysDone = Math.max(doneCnt, Math.min(course.daysDone || 0, course.totalDays || 7));
  if (doneCnt > 0) course.daysDone = doneCnt;
}

function scheduleCourseForRange(course, rangeStartIso, daysCount, startDayNumber = 1) {
  const total = Number(course.totalDays || daysCount || 7);
  const taskCat = mapPostCatToTaskCat(course.category);
  let added = 0;
  for (let i = 0; i < daysCount; i++) {
    const iso = addDaysIso(rangeStartIso, i);
    const list = state.scheduledTasks[iso] || [];
    if (!list.some((t) => t.coursePostId === course.postId)) {
      const dayNum = startDayNumber + i;
      list.push({
        id: `course-${course.postId}-${iso}`,
        startTime: "",
        endTime: "",
        allDay: true,
        fixedDate: true,
        coursePostId: course.postId,
        title: `🎓 Курс (день ${dayNum}/${total}): ${shortCourseTitle(course.title, 82)}`,
        category: taskCat,
        resource: `Savebot #${course.postId}`,
        url: course.url || "",
        phoneFriendly: true,
        done: false,
      });
      setTasksForDate(iso, list);
      added++;
    }
  }
  return added;
}

function removeFutureCourseTasks(postId, fromIso) {
  for (const [iso, tasks] of Object.entries(state.scheduledTasks || {})) {
    if (iso < fromIso) continue;
    const kept = tasks.filter((t) => !(t.coursePostId === postId && !t.done));
    if (kept.length !== tasks.length) {
      setTasksForDate(iso, kept);
    }
  }
}

function pinCourseForWeek(post, scheduleAllDay = true) {
  state.activeCourses = state.activeCourses || [];
  let course = state.activeCourses.find((c) => c.postId === post.id);
  const startIso = selectedDate || localDateIso();
  if (!course) {
    course = {
      postId: post.id,
      title: post.title || `Курс #${post.id}`,
      url: post.url || "",
      category: post.category || "devops",
      tags: (post.tags || []).slice(0, 3),
      startDate: startIso,
      endDate: addDaysIso(startIso, 6),
      daysDone: 0,
      totalDays: 7,
    };
    state.activeCourses.unshift(course);
  }
  let added = 0;
  if (scheduleAllDay) {
    added = scheduleCourseForRange(course, course.startDate, course.totalDays || 7, 1);
  }
  markDirty();
  renderAll();
  if (scheduleAllDay) {
    toast(
      added > 0
        ? `🎓 Курс закреплён на неделю (${formatShortDate(course.startDate)}–${formatShortDate(course.endDate)}) и добавлен как «Весь день» на ${added} дн.`
        : `🎓 Курс уже закреплён на неделю в расписании!`
    );
  } else {
    toast(`📌 Курс сохранён на неделю (${formatShortDate(course.startDate)}–${formatShortDate(course.endDate)})`);
  }
}

function renderWeeklyCourses() {
  const box = $("weekly-courses-list");
  const hint = $("weekly-courses-hint");
  if (!box) return;

  const active = state.activeCourses || [];
  const readSet = new Set(state.readPostIds || []);
  const activeIds = new Set(active.map((c) => c.postId));
  const today = localDateIso();
  const curW = state.meta.currentDevopsWeek;

  const allCoursePosts = (feed.posts || []).filter((p) => isCoursePost(p) && !readSet.has(p.id) && !activeIds.has(p.id));
  const weekCourses = allCoursePosts.filter((p) => (p.weeks || []).includes(curW));
  const suggested = (weekCourses.length >= 2 ? weekCourses : [...weekCourses, ...allCoursePosts])
    .filter((p, idx, arr) => arr.findIndex((x) => x.id === p.id) === idx)
    .slice(0, active.length > 0 ? 2 : 3);

  if (hint) {
    hint.textContent = active.length
      ? `В работе на неделю: ${active.length} • Большие курсы идут фоном («Весь день») и не пропадают на следующий день`
      : `Курсы из Savebot под Неделю ${curW} — закрепи на 7 дней, чтобы проходить по кусочкам без спешки`;
  }

  const parts = [];

  if (active.length) {
    parts.push(
      active
        .map((c) => {
          const total = Math.max(1, Number(c.totalDays || 7));
          const done = Math.min(total, Math.max(0, Number(c.daysDone || 0)));
          const pct = Math.round((done / total) * 100);
          const isExpired = c.endDate && today > c.endDate;
          return `<div class="course-active-card ${isExpired ? "expired" : ""}">
            <div class="row-between wrap" style="gap:6px;">
              <strong style="font-size:0.86rem;">🎓 ${escapeHtml(c.title)}</strong>
              ${
                isExpired
                  ? `<span class="pill pill-danger">Срок вышел</span>`
                  : `<span class="pill pill-warn">${formatShortDate(c.startDate)} – ${formatShortDate(c.endDate)}</span>`
              }
            </div>
            <div class="row-between" style="margin-top:6px;font-size:0.78rem;">
              <span class="muted">Прогресс недели: ${done}/${total} дн. (${pct}%)</span>
              ${c.url ? `<a href="${escapeAttr(c.url)}" target="_blank" rel="noopener">Открыть ↗</a>` : `<span class="muted">Savebot #${c.postId}</span>`}
            </div>
            <div class="progress-bar" style="margin-top:5px;"><div class="progress-fill" style="width:${pct}%"></div></div>
            <div class="course-actions">
              <button type="button" class="btn btn-sm btn-primary" data-course-step="${c.postId}">+1 день</button>
              <button type="button" class="btn btn-sm btn-ghost" data-course-schedule="${c.postId}" title="Поставить в план на 7 дней как задачу «Весь день»">🗓 В план (весь день)</button>
              <button type="button" class="btn btn-sm btn-ghost" data-course-extend="${c.postId}" title="Продлить курс ещё на 7 дней">+7 дн</button>
              <button type="button" class="btn btn-sm btn-ghost" data-course-done="${c.postId}">Завершил ✓</button>
              <button type="button" class="btn btn-sm btn-ghost" data-course-remove="${c.postId}" title="Убрать из активных">✕</button>
            </div>
          </div>`;
        })
        .join("")
    );
  }

  if (suggested.length) {
    parts.push(
      `<div class="muted" style="font-size:0.78rem;margin-top:${active.length ? "4px" : "0"};">
        Подборка курсов из Savebot на Неделю ${curW}:
      </div>` +
        suggested
          .map(
            (p) => `<div class="log-card">
              <strong style="font-size:0.85rem;display:block;">${p.isNew ? "✨ " : ""}🎓 ${escapeHtml(p.title)}</strong>
              <div class="row-between wrap" style="margin-top:6px;">
                <div class="tags-row">
                  <span class="tag tag-course">Курс</span>
                  ${(p.tags || []).slice(0, 2).map((t) => `<span class="tag">#${escapeHtml(t)}</span>`).join("")}
                </div>
                <div class="row-gap wrap">
                  ${p.url ? `<a href="${escapeAttr(p.url)}" target="_blank" rel="noopener" style="font-size:0.8rem;">Открыть ↗</a>` : ""}
                  <button type="button" class="btn btn-sm btn-primary" data-pin-course-sched="${p.id}" title="Сохранить на неделю и поставить «Весь день» на 7 дней">🗓 На неделю (весь день)</button>
                  <button type="button" class="btn btn-sm btn-ghost" data-pin-course-only="${p.id}" title="Просто закрепить на неделю без добавления в расписание">📌 Закрепить</button>
                </div>
              </div>
            </div>`
          )
          .join("")
    );
  }

  if (!parts.length) {
    box.innerHTML = `<p class="muted">Все курсы Savebot уже пройдены или база пуста.</p>`;
    return;
  }

  box.innerHTML = parts.join("");

  box.querySelectorAll("[data-pin-course-sched]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const post = (feed.posts || []).find((p) => p.id === Number(btn.dataset.pinCourseSched));
      if (post) pinCourseForWeek(post, true);
    });
  });

  box.querySelectorAll("[data-pin-course-only]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const post = (feed.posts || []).find((p) => p.id === Number(btn.dataset.pinCourseOnly));
      if (post) pinCourseForWeek(post, false);
    });
  });

  box.querySelectorAll("[data-course-step]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = Number(btn.dataset.courseStep);
      const c = (state.activeCourses || []).find((x) => x.postId === pid);
      if (!c) return;
      c.daysDone = Math.min(Number(c.totalDays || 7), Number(c.daysDone || 0) + 1);
      // Если на выбранный день есть задача этого курса — тоже отметим её выполненной
      const dayTask = (state.scheduledTasks[selectedDate] || []).find((t) => t.coursePostId === pid && !t.done);
      if (dayTask) dayTask.done = true;
      markDirty();
      renderAll();
      toast(`Прогресс курса: ${c.daysDone}/${c.totalDays || 7} дн.`);
    });
  });

  box.querySelectorAll("[data-course-schedule]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = Number(btn.dataset.courseSchedule);
      const c = (state.activeCourses || []).find((x) => x.postId === pid);
      if (!c) return;
      const added = scheduleCourseForRange(c, c.startDate || selectedDate, c.totalDays || 7, 1);
      markDirty();
      renderAll();
      toast(added > 0 ? `🗓 Курс поставлен «Весь день» на ${added} дн.` : "Курс уже стоит в расписании на все дни недели!");
    });
  });

  box.querySelectorAll("[data-course-extend]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = Number(btn.dataset.courseExtend);
      const c = (state.activeCourses || []).find((x) => x.postId === pid);
      if (!c) return;
      const prevTotal = Number(c.totalDays || 7);
      const nextStart = addDaysIso(c.endDate || selectedDate, 1);
      c.endDate = addDaysIso(nextStart, 6);
      c.totalDays = prevTotal + 7;
      const added = scheduleCourseForRange(c, nextStart, 7, prevTotal + 1);
      markDirty();
      renderAll();
      toast(`Курс продлён ещё на неделю (до ${formatShortDate(c.endDate)}, +${added} дн. в план)`);
    });
  });

  box.querySelectorAll("[data-course-done]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = Number(btn.dataset.courseDone);
      if (!state.readPostIds.includes(pid)) state.readPostIds.push(pid);
      state.activeCourses = (state.activeCourses || []).filter((x) => x.postId !== pid);
      removeFutureCourseTasks(pid, addDaysIso(selectedDate, 1));
      markDirty();
      renderAll();
      toast("🎉 Курс завершён и отмечен изученным!");
    });
  });

  box.querySelectorAll("[data-course-remove]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = Number(btn.dataset.courseRemove);
      state.activeCourses = (state.activeCourses || []).filter((x) => x.postId !== pid);
      removeFutureCourseTasks(pid, selectedDate);
      markDirty();
      renderAll();
      toast("Курс убран из активной недели");
    });
  });
}

function renderSelectedDayPosts() {
  const box = $("today-posts-list");
  const hint = $("today-posts-hint");
  const allPosts = feed.posts || [];
  if (!allPosts.length) {
    box.innerHTML = `<p class="muted">База постов пуста. Запусти F:\\life-tracker-vault\\sync.bat на ПК.</p>`;
    return;
  }

  // В блок «на этот день» попадают только короткие посты/статьи/шпаргалки (большие курсы — в блоке «Курсы на неделю»)
  const posts = allPosts.filter((p) => !isCoursePost(p));
  const readSet = new Set(state.readPostIds || []);
  const unread = posts.filter((p) => !readSet.has(p.id));
  const pool = unread.length >= 5 ? unread : posts;

  const dayTasksText = getTasksForDate(selectedDate)
    .map((t) => t.title)
    .join(" ");
  const draftInput = $("task-title")?.value || "";
  const factText = $("day-fact")?.value || "";
  const queryText = `${dayTasksText} ${draftInput} ${factText}`.toLowerCase();

  const matchedTerms = new Set();
  for (const [, syns] of Object.entries(TOPIC_SYNONYMS)) {
    if (syns.some((s) => matchesTopicTerm(queryText, s))) {
      syns.forEach((s) => matchedTerms.add(s));
    }
  }
  queryText
    .split(/[^a-zа-яё0-9+#/_-]+/i)
    .filter((w) => w.length >= 4)
    .forEach((w) => matchedTerms.add(w));

  let picks = [];
  if (matchedTerms.size > 0) {
    const scored = pool
      .map((p) => {
        const blob = `${p.title} ${p.summary} ${(p.tags || []).join(" ")}`.toLowerCase();
        let hits = 0;
        for (const term of matchedTerms) {
          if (matchesTopicTerm(blob, term)) hits++;
        }
        return { p, hits };
      })
      .filter((x) => x.hits > 0)
      .sort((a, b) => b.hits - a.hits || (b.p.isNew ? 1 : 0) - (a.p.isNew ? 1 : 0) || b.p.score - a.p.score);
    picks = scored.slice(0, 5).map((x) => x.p);
  }

  if (picks.length > 0) {
    hint.textContent = `Подобрано из Savebot под план на ${selectedDate}:`;
  } else {
    const curW = state.meta.currentDevopsWeek;
    hint.textContent = `Универсальный микс (Неделя ${curW} DevOps + карьера + ИИ/жизнь):`;
    const used = new Set();
    const take = (arr, n) => {
      for (const item of arr) {
        if (picks.length >= 5) break;
        if (!used.has(item.id)) {
          used.add(item.id);
          picks.push(item);
          if (--n <= 0) break;
        }
      }
    };
    take(pool.filter((p) => (p.weeks || []).includes(curW)), 2);
    take(pool.filter((p) => p.category === "career"), 1);
    take(pool.filter((p) => p.category === "ai"), 1);
    take(pool.filter((p) => p.category === "life" || p.isNew), 1);
    take(pool, 5 - picks.length);
  }

  const catLabels = { devops: "DevOps", career: "Карьера", ai: "ИИ", life: "Жизнь" };
  box.innerHTML = picks
    .map(
      (p) => `<div class="log-card">
        <strong style="font-size:0.86rem;display:block;">${p.isNew ? "✨ " : ""}${escapeHtml(p.title)}</strong>
        <div class="row-between wrap" style="margin-top:6px;">
          <div class="tags-row">
            <span class="tag">${catLabels[p.category] || p.category}</span>
            ${(p.tags || []).slice(0, 2).map((t) => `<span class="tag">#${escapeHtml(t)}</span>`).join("")}
          </div>
          <div class="row-gap">
            ${p.url ? `<a href="${escapeAttr(p.url)}" target="_blank" rel="noopener" style="font-size:0.8rem;">Открыть ↗</a>` : ""}
            <button type="button" class="btn btn-sm btn-ghost" data-today-read="${p.id}">Изучил ✓</button>
          </div>
        </div>
      </div>`
    )
    .join("");

  box.querySelectorAll("button[data-today-read]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = Number(btn.dataset.todayRead);
      if (!state.readPostIds.includes(pid)) state.readPostIds.push(pid);
      markDirty();
      renderSelectedDayPosts();
      renderSavebot();
      toast("Пост отмечен изученным!");
    });
  });
}

function renderPlan60Overview() {
  const box = $("plan60-list");
  const today = localDateIso();
  const dates = Object.keys(state.scheduledTasks || {}).sort();
  const filtered = plan60Mode === "upcoming" ? dates.filter((d) => d >= today) : dates;

  if (!filtered.length) {
    box.innerHTML = `<div class="card"><p class="muted">Нет запланированных дней в выбранном диапазоне.</p></div>`;
    return;
  }

  box.innerHTML = filtered
    .map((iso) => {
      const tasks = getTasksForDate(iso);
      const done = tasks.filter((t) => t.done).length;
      const mins = tasks.filter((t) => !isRoutineTask(t)).reduce((a, t) => a + calcMinutes(t.startTime, t.endTime), 0);
      return `<div class="plan60-day ${iso === today ? "is-today" : ""}" data-jump-date="${iso}">
        <div class="row-between wrap" style="margin-bottom:6px;">
          <strong>${escapeHtml(formatHumanDate(iso))}</strong>
          <div class="row-gap">
            <span class="muted">${formatDuration(mins)}</span>
            <span class="pill ${done === tasks.length ? "pill-ok" : "pill-muted"}">${done}/${tasks.length}</span>
          </div>
        </div>
        <div class="stack-sm">
          ${tasks
            .map(
              (t) => {
                const p = getTaskPriority(t);
                const pIcon = p === "high" ? "🔥 " : p === "focus" ? "🎯 " : "";
                return `<div class="muted" style="font-size:0.84rem;${t.done ? "text-decoration:line-through;" : ""}">
                <code>${escapeHtml(t.allDay ? "Весь день" : t.startTime ? `${t.startTime}–${t.endTime || ""}` : "•")}</code>
                ${pIcon}${escapeHtml(t.title)}
              </div>`;
              }
            )
            .join("")}
        </div>
      </div>`;
    })
    .join("");

  box.querySelectorAll("[data-jump-date]").forEach((el) => {
    el.addEventListener("click", () => {
      selectedDate = el.dataset.jumpDate;
      renderAll();
      switchTab("dashboard");
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  });
}

function renderDeadlines() {
  const box = $("deadlines-list");
  box.innerHTML = (state.deadlines || [])
    .map(
      (d) => `<label class="check-item ${d.done ? "done" : ""}">
        <input type="checkbox" ${d.done ? "checked" : ""} data-dl="${escapeAttr(d.id)}" />
        <div>
          <div class="check-title">${escapeHtml(d.title)}</div>
          <div class="check-meta">
            ${escapeHtml(d.date)} ${d.critical && !d.done ? `<span class="pill pill-danger" style="margin-left:6px;">Важно</span>` : ""}
          </div>
        </div>
      </label>`
    )
    .join("");

  box.querySelectorAll("input[data-dl]").forEach((cb) => {
    cb.addEventListener("change", () => {
      const dl = state.deadlines.find((x) => x.id === cb.dataset.dl);
      if (dl) {
        dl.done = cb.checked;
        markDirty();
        renderDeadlines();
      }
    });
  });
}

function renderDevops() {
  const cBox = $("courses-stack-list");
  if (cBox) {
    const stack = state.coursesStack || [];
    cBox.innerHTML = stack.length
      ? stack
          .map(
            (c) => `<div class="log-card">
              <div class="row-between wrap">
                <strong>${escapeHtml(c.weeks)}</strong>
                ${c.url ? `<a href="${escapeAttr(c.url)}" target="_blank" rel="noopener" style="font-size:0.82rem;">Открыть ресурс ↗</a>` : ""}
              </div>
              <div style="margin-top:4px;font-size:0.86rem;">📹 <strong>Курс:</strong> ${escapeHtml(c.primary)}</div>
              <div class="muted" style="margin-top:2px;font-size:0.83rem;">🛠 <strong>Практика:</strong> ${escapeHtml(c.practice)}</div>
            </div>`
          )
          .join("")
      : `<p class="muted">Список курсов загружается из Vault.</p>`;
  }

  const sel = $("select-current-week");
  sel.innerHTML = state.devopsWeeks
    .map(
      (w) =>
        `<option value="${w.week}" ${w.week === state.meta.currentDevopsWeek ? "selected" : ""}>Неделя ${w.week}: ${escapeHtml(w.title)}</option>`
    )
    .join("");

  const box = $("devops-weeks-list");
  box.innerHTML = state.devopsWeeks
    .map((w) => {
      const done = w.topics.filter((t) => t.done).length;
      const pct = w.topics.length ? Math.round((done / w.topics.length) * 100) : 0;
      const isCur = w.week === state.meta.currentDevopsWeek;
      return `<div class="week-card ${isCur ? "current" : ""}">
        <div class="row-between wrap" style="margin-bottom:10px;">
          <div>
            <strong>Неделя ${w.week}: ${escapeHtml(w.title)}</strong>
            ${isCur ? `<span class="pill pill-ok" style="margin-left:8px;">Текущая</span>` : ""}
          </div>
          <div class="row-gap">
            <span class="muted">${done}/${w.topics.length} (${pct}%)</span>
            <button type="button" class="btn btn-sm btn-ghost" data-jump-week="${w.week}">Посты Savebot →</button>
          </div>
        </div>
        <div class="progress-bar" style="margin-bottom:10px;"><div class="progress-fill" style="width:${pct}%"></div></div>
        <div class="stack-sm">
          ${w.topics
            .map(
              (t) => `<label class="check-item ${t.done ? "done" : ""}">
                <input type="checkbox" ${t.done ? "checked" : ""} data-topic="${escapeAttr(t.id)}" />
                <span class="check-title">${escapeHtml(t.text)}</span>
              </label>`
            )
            .join("")}
        </div>
      </div>`;
    })
    .join("");

  box.querySelectorAll("input[data-topic]").forEach((cb) => {
    cb.addEventListener("change", () => {
      for (const w of state.devopsWeeks) {
        const t = w.topics.find((x) => x.id === cb.dataset.topic);
        if (t) {
          t.done = cb.checked;
          markDirty();
          renderHeaderAndKpis();
          renderDevops();
          break;
        }
      }
    });
  });

  box.querySelectorAll("button[data-jump-week]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.meta.currentDevopsWeek = Number(btn.dataset.jumpWeek);
      currentFilter = "current-week";
      $("savebot-filters").querySelectorAll(".chip").forEach((c) => {
        c.classList.toggle("active", c.dataset.filter === "current-week");
      });
      markDirty();
      renderAll();
      switchTab("savebot");
    });
  });
}

function renderSavebot() {
  const metaEl = $("savebot-meta");
  const curW = state.meta.currentDevopsWeek;
  metaEl.textContent = feed.syncedAt
    ? `Выгружено ${feed.exportedCount} из ${feed.totalInSavebot} постов • обновлено ${feed.syncedAt.slice(0, 16).replace("T", " ")}`
    : "Запусти F:\\life-tracker-vault\\sync.bat на ПК, чтобы обновить посты из Savebot";

  const readSet = new Set(state.readPostIds || []);
  const activeCourseIds = new Set((state.activeCourses || []).map((c) => c.postId));
  let list = feed.posts || [];

  if (currentFilter === "current-week") list = list.filter((p) => (p.weeks || []).includes(curW));
  else if (currentFilter === "new") list = list.filter((p) => p.isNew);
  else if (currentFilter === "courses") list = list.filter((p) => isCoursePost(p));
  else if (currentFilter === "quick") list = list.filter((p) => !isCoursePost(p));
  else if (currentFilter === "devops") list = list.filter((p) => p.category === "devops");
  else if (currentFilter === "career") list = list.filter((p) => p.category === "career");
  else if (currentFilter === "ai") list = list.filter((p) => p.category === "ai");
  else if (currentFilter === "life") list = list.filter((p) => p.category === "life");
  else if (currentFilter === "unread") list = list.filter((p) => !readSet.has(p.id));

  if (searchQuery.trim()) {
    const q = searchQuery.trim().toLowerCase();
    list = list.filter(
      (p) =>
        (p.title || "").toLowerCase().includes(q) ||
        (p.summary || "").toLowerCase().includes(q) ||
        (p.tags || []).some((t) => t.toLowerCase().includes(q))
    );
  }

  const box = $("savebot-list");
  if (!list.length) {
    box.innerHTML = `<div class="card"><p class="muted">По этому фильтру постов не найдено. Попробуй «DevOps» или «Все».</p></div>`;
    return;
  }

  box.innerHTML = list
    .slice(0, 80)
    .map((p) => {
      const isRead = readSet.has(p.id);
      const isCourse = isCoursePost(p);
      const isActiveCourse = activeCourseIds.has(p.id);
      return `<article class="post-card ${isRead ? "read" : ""}">
        <div>
          <div class="post-title">${p.isNew ? "✨ " : ""}${isCourse ? "🎓 " : ""}${escapeHtml(p.title)}</div>
          <p class="post-summary" style="margin:6px 0 8px;">${escapeHtml(p.summary)}</p>
          <div class="tags-row">
            ${isCourse ? `<span class="tag tag-course">Курс (на неделю)</span>` : ""}
            ${p.isNew ? `<span class="tag" style="color:#6ee7b7;border-color:rgba(16,185,129,.4);">Новое</span>` : ""}
            ${(p.weeks || []).map((w) => `<span class="tag">Нед ${w}</span>`).join("")}
            ${(p.tags || []).slice(0, 4).map((t) => `<span class="tag">#${escapeHtml(t)}</span>`).join("")}
          </div>
        </div>
        <div class="row-between wrap">
          ${p.url ? `<a href="${escapeAttr(p.url)}" target="_blank" rel="noopener">Открыть ссылку ↗</a>` : `<span class="muted">Savebot #${p.id}</span>`}
          <div class="row-gap wrap">
            ${
              isCourse
                ? `<button type="button" class="btn btn-sm ${isActiveCourse ? "btn-ghost" : "btn-primary"}" data-savebot-week-course="${p.id}">
                    ${isActiveCourse ? "📌 На неделе ✓" : "🗓 На неделю (весь день)"}
                  </button>`
                : ""
            }
            <button type="button" class="btn btn-sm ${isRead ? "btn-ghost" : isCourse ? "btn-ghost" : "btn-primary"}" data-read-post="${p.id}">
              ${isRead ? "Изучено ✓" : "Отметить изученным"}
            </button>
          </div>
        </div>
      </article>`;
    })
    .join("");

  box.querySelectorAll("button[data-savebot-week-course]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = Number(btn.dataset.savebotWeekCourse);
      const post = (feed.posts || []).find((x) => x.id === pid);
      if (post) pinCourseForWeek(post, true);
    });
  });

  box.querySelectorAll("button[data-read-post]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = Number(btn.dataset.readPost);
      if (state.readPostIds.includes(pid)) {
        state.readPostIds = state.readPostIds.filter((x) => x !== pid);
      } else {
        state.readPostIds.push(pid);
      }
      markDirty();
      renderSavebot();
      renderWeeklyCourses();
      renderSelectedDayPosts();
    });
  });
}

function renderAiReviews() {
  const nightlyBox = $("ai-nightly-replan");
  if (nightlyBox) {
    const nr = state?.meta?.lastNightlyReplan;
    if (nr && nr.date) {
      const carriedList = (nr.carriedTasks || [])
        .map((t) => `<li><code>${escapeHtml(t.fromDate || "")}</code> → ${escapeHtml(t.title || "")}</li>`)
        .join("");
      nightlyBox.innerHTML = `<div class="card">
        <div class="row-between wrap">
          <strong>🌙 Последний ночной ИИ-пересчёт (${escapeHtml(nr.date)})</strong>
          <span class="pill pill-ok">${escapeHtml(nr.provider || "auto")} • перенесено: ${nr.carriedCount || 0} • сдвинуто дней: ${nr.shiftedDays || 0}</span>
        </div>
        ${nr.headline ? `<div style="margin-top:8px;font-weight:600;">${escapeHtml(nr.headline)}</div>` : ""}
        ${nr.analysis ? `<p style="margin:6px 0 0;">${escapeHtml(nr.analysis)}</p>` : ""}
        ${nr.tomorrowFocus ? `<p class="muted" style="margin:6px 0 0;">🎯 ${escapeHtml(nr.tomorrowFocus)}</p>` : ""}
        ${carriedList ? `<ul class="ai-list" style="margin-top:8px;">${carriedList}</ul>` : ""}
      </div>`;
    } else {
      nightlyBox.innerHTML = `<div class="card"><p class="muted" style="margin:0;">🌙 Ночной ИИ-пересчёт настроен на <strong>03:05 / при старте ПК после 03:00 (локальный agy)</strong> с резервом в GitHub Actions в <strong>04:30 (Europe/Kaliningrad)</strong>. После первого запуска здесь появится отчёт о перенесённых задачах и правках.</p></div>`;
    }
  }

  const latestBox = $("ai-latest");
  const histBox = $("ai-history");
  const r = reviews?.latest;

  if (!r) {
    latestBox.innerHTML = `<div class="card"><p class="muted">ИИ-обзор ещё не сгенерирован. Запусти <code>F:\\life-tracker-vault\\sync.bat</code> или кнопку выше.</p></div>`;
    histBox.innerHTML = "";
    return;
  }

  latestBox.innerHTML = `<div class="ai-box">
    <div class="row-between wrap">
      <h2 style="margin:0;">${escapeHtml(r.headline || "Обзор недели")}</h2>
      <span class="pill pill-ok">${escapeHtml(r.provider || "ai")} • ${(r.generatedAt || "").slice(0, 10)}</span>
    </div>
    <p style="margin:10px 0 12px;">${escapeHtml(r.summary || "")}</p>

    <h3>Фокус на ближайшие 7 дней</h3>
    <ul class="ai-list">
      ${(r.focusNext7Days || []).map((x) => `<li>${escapeHtml(x)}</li>`).join("")}
    </ul>

    <div class="two-col" style="margin-top:14px;">
      <div class="log-card">
        <strong>🎯 Совет по собесам</strong>
        <p style="margin:6px 0 0;">${escapeHtml(r.interviewTip || "")}</p>
      </div>
      <div class="log-card">
        <strong>⚠️ Главный риск недели</strong>
        <p style="margin:6px 0 0;">${escapeHtml(r.riskAlert || "")}</p>
      </div>
    </div>

    ${
      (r.recommendedPosts || []).length
        ? `<div style="margin-top:16px;">
            <h3>📚 ИИ рекомендует изучить из Savebot на этой неделе</h3>
            <div class="stack-sm" style="margin-top:8px;">
              ${r.recommendedPosts
                .map(
                  (p) => `<div class="log-card">
                    <div class="row-between wrap">
                      <strong>${escapeHtml(p.title)}</strong>
                      ${p.url ? `<a href="${escapeAttr(p.url)}" target="_blank" rel="noopener">Открыть ↗</a>` : ""}
                    </div>
                    <div class="muted" style="margin-top:4px;">${escapeHtml(p.why || "")}</div>
                  </div>`
                )
                .join("")}
            </div>
          </div>`
        : ""
    }
  </div>`;

  const past = (reviews.history || []).slice(1);
  histBox.innerHTML = past.length
    ? `<h3>Прошлые обзоры</h3>` +
      past
        .map(
          (h) => `<div class="card">
            <div class="row-between"><strong>${escapeHtml(h.headline)}</strong><span class="muted">${(h.generatedAt || "").slice(0, 10)}</span></div>
            <p class="muted" style="margin-top:6px;">${escapeHtml(h.summary)}</p>
          </div>`
        )
        .join("")
    : "";
}

function renderInterviews() {
  const box = $("interviews-list");
  const list = [...(state.interviews || [])].reverse();
  if (!list.length) {
    box.innerHTML = `<div class="card"><p class="muted">Воронка пока пуста. Первые тестовые отклики стоят в твоём плане на первую неделю января!</p></div>`;
    return;
  }
  box.innerHTML = list
    .map(
      (iv) => `<div class="card">
        <div class="row-between wrap">
          <div>
            <strong>${escapeHtml(iv.company)}</strong>
            ${iv.salary ? `<span class="muted" style="margin-left:8px;">${escapeHtml(iv.salary)}</span>` : ""}
            <span class="muted" style="margin-left:8px;">(${escapeHtml(iv.date)})</span>
          </div>
          <div class="row-gap">
            <select data-iv-stage="${escapeAttr(iv.id)}" style="width:auto;padding:4px 8px;font-size:0.82rem;">
              ${["HR", "Техсобес", "Финал", "Оффер", "Отказ"]
                .map((s) => `<option value="${s}" ${iv.stage === s ? "selected" : ""}>${s}</option>`)
                .join("")}
            </select>
            <button type="button" class="btn btn-sm btn-ghost" data-iv-del="${escapeAttr(iv.id)}">✕</button>
          </div>
        </div>
        ${iv.notes ? `<p class="muted" style="margin-top:8px;">📝 ${escapeHtml(iv.notes)}</p>` : ""}
      </div>`
    )
    .join("");

  box.querySelectorAll("select[data-iv-stage]").forEach((sel) => {
    sel.addEventListener("change", () => {
      const iv = state.interviews.find((x) => x.id === sel.dataset.ivStage);
      if (iv) {
        iv.stage = sel.value;
        markDirty();
        renderHeaderAndKpis();
      }
    });
  });

  box.querySelectorAll("button[data-iv-del]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.interviews = state.interviews.filter((x) => x.id !== btn.dataset.ivDel);
      markDirty();
      renderHeaderAndKpis();
      renderInterviews();
    });
  });
}

function renderSettings() {
  const cfg = getAuthCfg();
  $("gh-owner").value = cfg.owner || "Rimelaa";
  $("gh-repo").value = cfg.repo || "life-tracker-vault";
  $("gh-branch").value = cfg.branch || "main";
  $("gh-token").value = cfg.token || "";
  if ($("ai-gemini-key")) $("ai-gemini-key").value = cfg.geminiKey || "";
  $("gh-autosave").checked = cfg.autoSave !== false;

  $("cfg-saved-eur").value = state.meta.savedEur || 0;
  $("cfg-target-eur").value = state.meta.targetSavedEur || 10000;
  $("cfg-language").value = state.meta.selectedLanguage || "Выберу в январе (DE / ES)";
}

/* ---------- EVENING AI CHAT (LIGHTEST MODEL + PLAN ADJUSTMENT) ---------- */

const LIGHT_GEMINI_MODEL = "gemini-2.5-flash-lite";
let chatSending = false;

function extractJsonFromAi(raw) {
  const text = String(raw || "").trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;
  const match = candidate.match(/\{[\s\S]*\}/);
  if (!match) {
    return { reply: text || "Не удалось разобрать ответ ИИ.", planChanges: [] };
  }
  try {
    const parsed = JSON.parse(match[0]);
    return {
      reply: String(parsed.reply || text),
      factOfDay: parsed.factOfDay ? String(parsed.factOfDay) : "",
      habits: parsed.habits && typeof parsed.habits === "object" ? parsed.habits : null,
      planChanges: Array.isArray(parsed.planChanges) ? parsed.planChanges : [],
    };
  } catch {
    return { reply: text, planChanges: [] };
  }
}

function buildAiChatPrompt(userText) {
  const curW = state.meta.currentDevopsWeek || 1;
  const weekObj = (state.devopsWeeks || []).find((w) => w.week === curW) || {};
  const pendingTopics = (weekObj.topics || []).filter((t) => !t.done).map((t) => t.text);

  const scheduleWindow = {};
  for (let offset = 0; offset <= 7; offset++) {
    const iso = addDaysIso(selectedDate, offset);
    const tasks = getTasksForDate(iso).map((t) => ({
      id: t.id,
      time: t.allDay ? "Весь день" : t.startTime ? `${t.startTime}-${t.endTime || ""}` : "",
      title: t.title,
      cat: t.category || "devops",
      prio: getTaskPriority(t),
      done: !!t.done,
      fixed: !!t.fixedDate,
    }));
    scheduleWindow[iso] = tasks;
  }

  const activeCourses = (state.activeCourses || []).map((c) => ({
    title: c.title,
    until: c.endDate,
    progress: `${c.daysDone || 0}/${c.totalDays || 7}`,
  }));

  const recentMsgs = (state.aiChatHistory || []).slice(-4).map((m) => ({
    role: m.role,
    text: String(m.text || "").slice(0, 260),
  }));

  return `Ты — персональный ИИ-коуч в трекере. Пользователь вечером пишет, что сделал за день и как себя чувствует.
Твоя задача: коротко поддержать/разобрать день, и при необходимости скорректировать его план на сегодня (${selectedDate}) и ближайшие 7 дней, расставив приоритеты:
- priority="high" (🔥 Сделать первым — главная задача дня, делается первой на свежую голову)
- priority="focus" (🎯 Больше внимания — сложная практика/лаба/курс, где нужно больше времени и фокуса)
- priority="normal" (обычная/лёгкая задача)

ПРАВИЛА ГРАФИКА:
- Будни (Пн–Пт): свободное окно до 17:00 (оптимум 2–2.5 ч фокуса, вечером курьерка и отдых).
- Выходные (Сб–Вс): курьерка 09:00–16:00, нагрузка минимальная (Вс — без зубрёжки).
- НИКОГДА не удаляй и не двигай задачи с "fixed": true (экзамены, дедлайны, закреплённые курсы).
- Если пользователь говорит, что сделал задачу — верни action "mark_done".
- Если не успел или устал — мягко перенеси на завтра/ближайший будний день ("move") и разгрузи.
- Если просит расставить приоритеты — верни "set_priority" с коротким focusNote (до 70 символов).

КОНТЕКСТ:
- Выбранная дата (сегодня): ${selectedDate} (${formatHumanDate(selectedDate)})
- Текущая неделя DevOps: Неделя ${curW} — ${weekObj.title || ""}
- Нерешённые темы недели: ${JSON.stringify(pendingTopics)}
- Активные курсы на неделю: ${JSON.stringify(activeCourses)}
- План на 8 дней (сегодня + 7 дней): ${JSON.stringify(scheduleWindow)}
- Недавний контекст чата: ${JSON.stringify(recentMsgs)}

СООБЩЕНИЕ ПОЛЬЗОВАТЕЛЯ:
${userText}

Верни СТРОГО валидный JSON без markdown и лишнего текста:
{
  "reply": "Живой, конкретный и краткий ответ (2–4 предложения) с разбором дня и объяснением правок",
  "factOfDay": "Короткий факт дня (1 предложение) если пользователь описал, что сделал сегодня, иначе пустая строка",
  "habits": { "devops": false, "jobs": false, "ege": false },
  "planChanges": [
    {
      "action": "mark_done | move | set_priority | update | add | remove",
      "date": "YYYY-MM-DD",
      "fromDate": "YYYY-MM-DD (только для move)",
      "toDate": "YYYY-MM-DD (только для move)",
      "taskId": "существующий id задачи (для mark_done/move/set_priority/update/remove)",
      "title": "название задачи (для add или update)",
      "startTime": "11:00",
      "endTime": "12:15",
      "allDay": false,
      "category": "devops | ege | career | life",
      "priority": "high | focus | normal",
      "focusNote": "короткая подсказка, почему это важно или чему уделить внимание",
      "phoneFriendly": true,
      "reason": "короткая причина правки"
    }
  ]
}`;
}

async function callLightAiModel(prompt) {
  const cfg = getAuthCfg();

  // 1. Локально на ПК (127.0.0.1:8080) — используем agy с самой лёгкой моделью без ключей
  if (isLocalhost()) {
    const res = await fetch("/local-vault/ai-chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return { provider: data.provider || "agy (gemini-4-hydrogen-low)", raw: data.raw || "" };
  }

  // 2. Если задан Gemini API Key в Настройках — вызываем самую лёгкую модель gemini-2.5-flash-lite (работает и на iPhone!)
  if (cfg.geminiKey) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${LIGHT_GEMINI_MODEL}:generateContent?key=${encodeURIComponent(cfg.geminiKey)}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.35,
          responseMimeType: "application/json",
        },
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error?.message || `Gemini API HTTP ${res.status}`);
    }
    const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    return { provider: LIGHT_GEMINI_MODEL, raw };
  }

  // 3. Пробуем локальный agy-мост на ПК (если открыт сайт на GitHub Pages, но запущен serve_local.bat)
  try {
    const res = await fetch("http://127.0.0.1:8080/local-vault/ai-chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) {
      return { provider: data.provider || "agy (gemini-4-hydrogen-low)", raw: data.raw || "" };
    }
  } catch {}

  throw new Error(
    "Нет подключения к ИИ: на ПК запусти F:\\life-tracker\\serve_local.bat (работает через agy без ключей), либо вставь бесплатный Gemini API Key в Настройках (для работы с iPhone)."
  );
}

function describePlanChange(ch) {
  const act = ch.action;
  if (act === "mark_done") return `✅ Отметить выполненным (${ch.date || selectedDate})${ch.reason ? ` — ${ch.reason}` : ""}`;
  if (act === "move") return `➡️ Перенести ${ch.fromDate || "?"} → ${ch.toDate || "?"}${ch.startTime ? ` (${ch.startTime})` : ""}${ch.reason ? ` — ${ch.reason}` : ""}`;
  if (act === "set_priority") {
    const pTxt = ch.priority === "high" ? "🔥 Сделать первым" : ch.priority === "focus" ? "🎯 Больше внимания" : "⚪ Обычная";
    return `${pTxt} (${ch.date || selectedDate})${ch.focusNote ? `: ${ch.focusNote}` : ch.reason ? ` — ${ch.reason}` : ""}`;
  }
  if (act === "add") return `➕ Добавить на ${ch.date || selectedDate}: «${ch.title || "Задача"}»${ch.priority === "high" ? " 🔥" : ch.priority === "focus" ? " 🎯" : ""}`;
  if (act === "update") return `✏️ Обновить на ${ch.date || selectedDate}: «${ch.title || ch.focusNote || "задачу"}»`;
  if (act === "remove") return `🗑️ Убрать задачу на ${ch.date || selectedDate}${ch.reason ? ` — ${ch.reason}` : ""}`;
  return `• ${act}`;
}

function applyAiPlanChanges(msg) {
  if (!msg || msg.applied) return 0;
  let appliedCount = 0;

  for (const ch of msg.planChanges || []) {
    const act = ch.action;
    if (act === "mark_done") {
      const dt = ch.date || selectedDate;
      const list = state.scheduledTasks[dt] || [];
      const item = list.find((x) => x.id === ch.taskId) || (ch.title ? list.find((x) => x.title.toLowerCase().includes(String(ch.title).toLowerCase().slice(0, 18))) : null);
      if (item && !item.done) {
        item.done = true;
        if (item.coursePostId) syncCourseProgressFromSchedule(item.coursePostId);
        appliedCount++;
      }
    } else if (act === "move") {
      const from = ch.fromDate || ch.date || selectedDate;
      const to = ch.toDate;
      if (!to || from === to || isFixedHolidayOrWeekend(to)) continue;
      const fromList = state.scheduledTasks[from] || [];
      const idx = fromList.findIndex((x) => x.id === ch.taskId && !x.fixedDate && !x.done);
      if (idx >= 0) {
        const [moved] = fromList.splice(idx, 1);
        setTasksForDate(from, fromList);
        if (ch.startTime !== undefined) moved.startTime = ch.startTime;
        if (ch.endTime !== undefined) moved.endTime = ch.endTime;
        if (ch.priority) moved.priority = ch.priority;
        if (ch.focusNote) moved.focusNote = ch.focusNote;
        const toList = state.scheduledTasks[to] || [];
        toList.push(moved);
        setTasksForDate(to, toList);
        appliedCount++;
      }
    } else if (act === "set_priority") {
      const dt = ch.date || selectedDate;
      const list = state.scheduledTasks[dt] || [];
      const item = list.find((x) => x.id === ch.taskId);
      if (item) {
        if (ch.priority === "high" || ch.priority === "focus" || ch.priority === "normal") {
          item.priority = ch.priority;
        }
        if (ch.focusNote) item.focusNote = ch.focusNote;
        appliedCount++;
      }
    } else if (act === "update") {
      const dt = ch.date || selectedDate;
      const list = state.scheduledTasks[dt] || [];
      const item = list.find((x) => x.id === ch.taskId);
      if (item) {
        if (!item.fixedDate) {
          if (ch.title) item.title = ch.title;
          if (ch.startTime !== undefined) item.startTime = ch.startTime;
          if (ch.endTime !== undefined) item.endTime = ch.endTime;
        }
        if (ch.priority) item.priority = ch.priority;
        if (ch.focusNote) item.focusNote = ch.focusNote;
        appliedCount++;
      }
    } else if (act === "add") {
      const dt = ch.date || addDaysIso(selectedDate, 1);
      const title = String(ch.title || "").trim();
      if (!title) continue;
      const list = state.scheduledTasks[dt] || [];
      if (!list.some((x) => x.title.toLowerCase() === title.toLowerCase())) {
        list.push({
          id: "ai-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
          startTime: ch.allDay ? "" : ch.startTime || "11:00",
          endTime: ch.allDay ? "" : ch.endTime || "12:00",
          allDay: !!ch.allDay,
          title,
          category: ch.category || "devops",
          priority: ch.priority || "focus",
          focusNote: ch.focusNote || "",
          phoneFriendly: typeof ch.phoneFriendly === "boolean" ? ch.phoneFriendly : isPhoneFriendlyTask({ title }),
          done: false,
        });
        setTasksForDate(dt, list);
        appliedCount++;
      }
    } else if (act === "remove") {
      const dt = ch.date || selectedDate;
      const list = state.scheduledTasks[dt] || [];
      const kept = list.filter((x) => !(x.id === ch.taskId && !x.fixedDate && !x.done));
      if (kept.length !== list.length) {
        setTasksForDate(dt, kept);
        appliedCount++;
      }
    }
  }

  if (msg.factOfDay || msg.habits) {
    state.dailyLogs = state.dailyLogs || [];
    const dt = msg.date || selectedDate;
    const idx = state.dailyLogs.findIndex((l) => l.date === dt);
    const prev = idx >= 0 ? state.dailyLogs[idx] : { date: dt, habits: { devops: false, jobs: false, ege: false }, fact: "" };
    const updated = {
      date: dt,
      habits: {
        devops: !!(msg.habits?.devops || prev.habits?.devops),
        jobs: !!(msg.habits?.jobs || prev.habits?.jobs),
        ege: !!(msg.habits?.ege || prev.habits?.ege),
      },
      fact: msg.factOfDay || prev.fact || "",
    };
    if (idx >= 0) state.dailyLogs[idx] = updated;
    else state.dailyLogs.push(updated);
    appliedCount++;
  }

  msg.applied = true;
  markDirty();
  renderAll();
  toast(appliedCount > 0 ? `✅ План обновлён! Применено правок: ${appliedCount}` : "Изменений в задачах не потребовалось.");
  return appliedCount;
}

function renderAiChat() {
  const box = $("ai-chat-messages");
  const pill = $("ai-chat-model-pill");
  if (!box) return;

  const cfg = getAuthCfg();
  if (pill) {
    if (isLocalhost()) {
      pill.textContent = "⚡ agy • gemini-4-hydrogen-low";
      pill.className = "pill pill-ok";
    } else if (cfg.geminiKey) {
      pill.textContent = `⚡ ${LIGHT_GEMINI_MODEL}`;
      pill.className = "pill pill-ok";
    } else {
      pill.textContent = "⚡ Локальный agy / Gemini API";
      pill.className = "pill pill-muted";
    }
  }

  const history = state.aiChatHistory || [];
  if (!history.length) {
    box.innerHTML = `<div class="chat-bubble chat-bubble-ai">
      <div class="chat-meta">ИИ-коуч • лёгкая модель</div>
      Привет! Напиши вечером, что успел сделать за <strong>${escapeHtml(selectedDate)}</strong>, где застрял и сколько осталось сил. Я разберу день, обновлю расписание на ближайшие дни и расставлю пометки <strong>🔥 Сделать первым</strong> и <strong>🎯 Больше внимания</strong>.
    </div>`;
    return;
  }

  box.innerHTML = history
    .map((m) => {
      if (m.role === "user") {
        return `<div class="chat-bubble chat-bubble-user">
          <div class="chat-meta">Ты • ${escapeHtml(m.time || "")}</div>
          ${escapeHtml(m.text)}
        </div>`;
      }
      const hasChanges = (m.planChanges && m.planChanges.length > 0) || !!m.factOfDay;
      return `<div class="chat-bubble chat-bubble-ai">
        <div class="chat-meta">ИИ (${escapeHtml(m.provider || "light")}) • ${escapeHtml(m.time || "")}</div>
        <div>${escapeHtml(m.text)}</div>
        ${
          hasChanges
            ? `<div class="chat-changes-box">
                <strong style="font-size:0.8rem;">Предложенные правки плана:</strong>
                ${m.factOfDay ? `<div class="chat-change-item">💡 Факт дня: ${escapeHtml(m.factOfDay)}</div>` : ""}
                ${(m.planChanges || []).map((ch) => `<div class="chat-change-item">${escapeHtml(describePlanChange(ch))}</div>`).join("")}
                <div style="margin-top:4px;">
                  ${
                    m.applied
                      ? `<span class="pill pill-ok">✓ Применено к плану</span>`
                      : `<button type="button" class="btn btn-sm btn-primary" data-apply-chat-msg="${escapeAttr(m.id)}">✅ Применить правки к плану</button>`
                  }
                </div>
              </div>`
            : ""
        }
      </div>`;
    })
    .join("");

  box.scrollTop = box.scrollHeight;

  box.querySelectorAll("[data-apply-chat-msg]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const msg = (state.aiChatHistory || []).find((x) => x.id === btn.dataset.applyChatMsg);
      if (msg) applyAiPlanChanges(msg);
    });
  });
}

async function sendAiChatMessage(text) {
  if (chatSending || !text.trim()) return;
  chatSending = true;
  const sendBtn = $("btn-send-chat");
  if (sendBtn) {
    sendBtn.disabled = true;
    sendBtn.textContent = "Думаю…";
  }

  const nowStr = new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  state.aiChatHistory = state.aiChatHistory || [];
  state.aiChatHistory.push({
    id: "u-" + Date.now(),
    role: "user",
    date: selectedDate,
    time: nowStr,
    text: text.trim(),
  });
  state.aiChatHistory = state.aiChatHistory.slice(-30);
  renderAiChat();

  try {
    const prompt = buildAiChatPrompt(text.trim());
    const { provider, raw } = await callLightAiModel(prompt);
    const parsed = extractJsonFromAi(raw);
    const aiMsg = {
      id: "a-" + Date.now(),
      role: "ai",
      date: selectedDate,
      time: new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" }),
      provider,
      text: parsed.reply,
      factOfDay: parsed.factOfDay || "",
      habits: parsed.habits || null,
      planChanges: parsed.planChanges || [],
      applied: false,
    };
    state.aiChatHistory.push(aiMsg);
    state.aiChatHistory = state.aiChatHistory.slice(-30);

    const autoApply = $("ai-chat-autoapply")?.checked;
    if (autoApply && ((aiMsg.planChanges && aiMsg.planChanges.length > 0) || aiMsg.factOfDay)) {
      applyAiPlanChanges(aiMsg);
    } else {
      markDirty();
      renderAiChat();
    }
  } catch (e) {
    state.aiChatHistory.push({
      id: "err-" + Date.now(),
      role: "ai",
      date: selectedDate,
      time: new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" }),
      provider: "system",
      text: "⚠️ " + e.message,
      planChanges: [],
      applied: true,
    });
    renderAiChat();
    toast("Ошибка ИИ-чата: " + e.message);
  } finally {
    chatSending = false;
    if (sendBtn) {
      sendBtn.disabled = false;
      sendBtn.textContent = "Отправить ИИ →";
    }
  }
}

/* ---------- UI EVENTS ---------- */

function switchTab(name) {
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
  document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.id === "tab-" + name));
}

function unlockApp() {
  $("auth-screen").style.display = "none";
  $("app-main").style.display = "block";
  renderAll();
}

function lockApp() {
  if (!confirm("Выйти и очистить токен и кэш данных с этого устройства?")) return;
  localStorage.removeItem(LS_AUTH);
  localStorage.removeItem(LS_CACHE);
  state = null;
  stateSha = null;
  $("app-main").style.display = "none";
  $("auth-screen").style.display = "flex";
  $("login-token").value = "";
}

document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

$("btn-login-vault").addEventListener("click", async () => {
  const owner = $("login-owner").value.trim();
  const repo = $("login-repo").value.trim();
  const token = $("login-token").value.trim();
  const errEl = $("login-error");
  errEl.style.display = "none";

  if (!owner || !repo || !token) {
    errEl.textContent = "Заполни Owner, название приватного репозитория и Personal Access Token.";
    errEl.style.display = "block";
    return;
  }

  const btn = $("btn-login-vault");
  btn.disabled = true;
  btn.textContent = "Проверка доступа…";
  try {
    const cfg = { owner, repo, branch: "main", token, autoSave: true };
    await loadFromGithubVault(cfg);
    setAuthCfg(cfg);
    unlockApp();
    toast("🔓 Доступ к приватному хранилищу открыт!");
  } catch (e) {
    errEl.textContent = e.message;
    errEl.style.display = "block";
  } finally {
    btn.disabled = false;
    btn.textContent = "🔓 Войти и загрузить мои данные";
  }
});

$("btn-login-local").addEventListener("click", async () => {
  const errEl = $("login-error");
  errEl.style.display = "none";
  try {
    await loadFromLocalDevServer();
    unlockApp();
    toast("💻 Открыто локальное хранилище F:\\life-tracker-vault");
  } catch (e) {
    errEl.textContent = e.message;
    errEl.style.display = "block";
  }
});

$("btn-lock-app").addEventListener("click", lockApp);
$("btn-open-settings").addEventListener("click", () => switchTab("settings"));
$("btn-sync-gh").addEventListener("click", () => saveStateNow(false));
$("btn-trigger-ai").addEventListener("click", triggerAiWorkflow);
if ($("btn-trigger-nightly")) {
  $("btn-trigger-nightly").addEventListener("click", triggerNightlyReplanWorkflow);
}

$("btn-prev-day").addEventListener("click", () => {
  selectedDate = addDaysIso(selectedDate, -1);
  renderAll();
});
$("btn-next-day").addEventListener("click", () => {
  selectedDate = addDaysIso(selectedDate, 1);
  renderAll();
});
$("btn-go-today").addEventListener("click", () => {
  selectedDate = localDateIso();
  renderAll();
});
$("selected-date-picker").addEventListener("change", (e) => {
  if (e.target.value) {
    selectedDate = e.target.value;
    renderAll();
  }
});

const TECH_TOKENS = new Set([
  "systemd", "journalctl", "sigterm", "sigkill", "inodes", "lsof", "sadservers",
  "oom", "iostat", "vmstat", "bash", "grep", "awk", "sed", "tcp", "udp", "cidr",
  "nat", "dns", "dig", "tls", "sni", "nginx", "502", "504", "tcpdump", "docker",
  "dockerfile", "cgroups", "namespaces", "compose", "multi-stage", "git", "rebase",
  "gitlab", "github", "actions", "stepik", "canary", "blue-green", "kubernetes",
  "k8s", "kubectl", "apiserver", "etcd", "deployment", "statefulset", "daemonset",
  "ingress", "coredns", "configmap", "secret", "pvc", "helm", "killercoda",
  "liveness", "readiness", "prestop", "crashloopbackoff", "oomkilled", "terraform",
  "tfstate", "ansible", "prometheus", "grafana", "loki", "elk", "postgres",
  "postgresql", "pg_dump", "pgbouncer", "patroni", "созыкин", "семаев", "слёрм",
]);

function extractTokens(text) {
  const stop = new Set(["практика", "урок", "уроки", "курс", "день", "задача", "недели", "база", "свой", "свою", "свое", "через", "после", "перед", "сегодня", "завтра"]);
  return new Set(
    String(text || "")
      .toLowerCase()
      .split(/[^a-zа-яё0-9_-]+/i)
      .filter((w) => w.length >= 4 && !stop.has(w))
  );
}

function isFixedHolidayOrWeekend(iso) {
  const dow = parseIsoLocal(iso).getDay();
  if (dow === 0 || dow === 6) return true;
  // Новогодние выходные не заполняем учебными задачами автоматически
  if (iso >= "2026-12-31" && iso <= "2027-01-03") return true;
  // День экзамена не трогаем
  if (iso === "2027-02-03") return true;
  const arr = state.scheduledTasks?.[iso] || [];
  if (arr.some((t) => t.fixedDate && /экзамен/i.test(String(t.title || "")))) return true;
  return false;
}

function pullNextStudyTaskToDate(targetIso) {
  const futureDates = Object.keys(state.scheduledTasks || {})
    .filter((d) => d > targetIso)
    .sort();

  for (const d of futureDates) {
    const arr = state.scheduledTasks[d] || [];
    const idx = arr.findIndex((t) => !t.done && !t.fixedDate);
    if (idx >= 0) {
      const [pulled] = arr.splice(idx, 1);
      setTasksForDate(d, arr);
      const targetArr = state.scheduledTasks[targetIso] || [];
      targetArr.push(pulled);
      setTasksForDate(targetIso, targetArr);
      return { fromDate: d, task: pulled };
    }
  }
  return null;
}

function rebalanceUpcomingPlan(fromIso, factText) {
  const doneTodayText = (state.scheduledTasks[fromIso] || [])
    .filter((t) => t.done)
    .map((t) => t.title)
    .join(" ");
  const coveredTokens = extractTokens(`${doneTodayText} ${factText || ""}`);

  let deduped = 0;
  // 1. Убираем дубли на ближайшие 3 дня, если тема уже выполнена сегодня
  if (coveredTokens.size > 0) {
    for (let offset = 1; offset <= 3; offset++) {
      const checkIso = addDaysIso(fromIso, offset);
      const arr = state.scheduledTasks[checkIso];
      if (!arr || !arr.length) continue;
      const kept = [];
      for (const task of arr) {
        // Никогда не удаляем фиксированные задачи и задачи основной программы курсов (многодневные модули разделяют ключевые слова)
        const isCurriculumTask = /^d\d{4}-/.test(String(task.id || "")) || String(task.url || "").startsWith("lifecourse://");
        if (task.done || task.fixedDate || isCurriculumTask) {
          kept.push(task);
          continue;
        }
        const tTokens = extractTokens(task.title);
        if (!tTokens.size) {
          kept.push(task);
          continue;
        }
        let overlap = 0;
        for (const w of tTokens) {
          if (coveredTokens.has(w)) overlap++;
        }
        const ratio = overlap / tTokens.size;
        if (ratio >= 0.85) {
          deduped++;
        } else {
          kept.push(task);
        }
      }
      if (kept.length !== arr.length) {
        setTasksForDate(checkIso, kept);
      }
    }
  }

  // 2. Если следующий рабочий день остался без учебных задач (ты сделал его заранее!) — подтягиваем очередь вперёд
  let shiftedDays = 0;
  const allFutureWeekdays = [];
  let cursor = addDaysIso(fromIso, 1);
  for (let i = 0; i < 65; i++) {
    if (!isFixedHolidayOrWeekend(cursor)) allFutureWeekdays.push(cursor);
    cursor = addDaysIso(cursor, 1);
  }

  for (let i = 0; i < allFutureWeekdays.length - 1; i++) {
    const dayIso = allFutureWeekdays[i];
    const dayArr = state.scheduledTasks[dayIso] || [];
    const movableHere = dayArr.filter((t) => !t.done && !t.fixedDate);
    if (movableHere.length > 0) {
      // Как только встретили непустой учебный день — очередь дальше в порядке
      if (i === 0) break;
      continue;
    }
    // Ищем ближайший следующий будний день, где есть незавершённые переносимые задачи
    let donorIdx = -1;
    for (let j = i + 1; j < allFutureWeekdays.length; j++) {
      const dArr = state.scheduledTasks[allFutureWeekdays[j]] || [];
      if (dArr.some((t) => !t.done && !t.fixedDate)) {
        donorIdx = j;
        break;
      }
    }
    if (donorIdx < 0) break;

    const donorIso = allFutureWeekdays[donorIdx];
    const donorArr = state.scheduledTasks[donorIso] || [];
    const toMove = donorArr.filter((t) => !t.done && !t.fixedDate);
    const stayDonor = donorArr.filter((t) => t.done || t.fixedDate);

    setTasksForDate(donorIso, stayDonor);
    setTasksForDate(dayIso, [...dayArr, ...toMove]);
    shiftedDays++;
  }

  return { deduped, shiftedDays };
}

$("btn-pull-next-task").addEventListener("click", () => {
  const res = pullNextStudyTaskToDate(selectedDate);
  if (!res) return toast("В будущих днях больше нет свободных задач для переноса.");
  markDirty();
  renderAll();
  toast(`⚡ Задача с ${res.fromDate} перенесена на ${selectedDate} (без дубля!)`);
});

$("btn-carry-unfinished").addEventListener("click", () => {
  const list = state.scheduledTasks[selectedDate] || [];
  const unfinished = list.filter((t) => !t.done && !t.fixedDate);
  if (!unfinished.length) {
    return toast("Нет невыполненных переносимых задач (витамины, спорт и фиксированные дела остаются на месте).");
  }
  const remaining = list.filter((t) => t.done || t.fixedDate);
  setTasksForDate(selectedDate, remaining);
  let nextIso = addDaysIso(selectedDate, 1);
  for (let hop = 0; hop < 14 && isFixedHolidayOrWeekend(nextIso); hop++) {
    nextIso = addDaysIso(nextIso, 1);
  }
  const nextList = state.scheduledTasks[nextIso] || [];
  const existingIds = new Set(nextList.map((t) => t.id));
  for (const item of unfinished) {
    if (!existingIds.has(item.id)) nextList.push(item);
  }
  setTasksForDate(nextIso, nextList);
  markDirty();
  selectedDate = nextIso;
  renderAll();
  toast(`Перенесено задач на ${nextIso}: ${unfinished.length}`);
});

$("form-add-task").addEventListener("submit", (e) => {
  e.preventDefault();
  const title = $("task-title").value.trim();
  if (!title) return toast("Введи название задачи");
  const startTime = $("task-start").value.trim();
  const endTime = $("task-end").value.trim();
  const category = $("task-cat").value;
  const prioVal = $("task-priority") ? $("task-priority").value : "auto";

  const list = state.scheduledTasks[selectedDate] || [];
  const newTask = {
    id: "t-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
    startTime,
    endTime,
    title,
    category,
    phoneFriendly: $("task-phone").checked,
    done: false,
  };
  if (prioVal !== "auto") newTask.priority = prioVal;
  list.push(newTask);
  setTasksForDate(selectedDate, list);
  $("task-title").value = "";
  if ($("task-priority")) $("task-priority").value = "auto";
  taskPhoneManual = false;
  $("task-phone").checked = true;
  markDirty();
  renderAll();
  toast(`Добавлено в план на ${selectedDate}`);
});

$("btn-toggle-phone-only").addEventListener("click", () => {
  phoneOnlyFilter = !phoneOnlyFilter;
  renderSelectedDaySchedule();
});

$("task-phone").addEventListener("change", () => {
  taskPhoneManual = true;
});

$("task-title").addEventListener("input", () => {
  if (!taskPhoneManual) {
    $("task-phone").checked = isPhoneFriendlyTask({ title: $("task-title").value });
  }
  renderSelectedDayPosts();
});
$("day-fact").addEventListener("input", () => renderSelectedDayPosts());

$("btn-save-day").addEventListener("click", () => {
  const factVal = $("day-fact").value.trim();
  const entry = {
    date: selectedDate,
    habits: {
      devops: $("h-devops").checked,
      jobs: $("h-jobs").checked,
      ege: $("h-ege").checked,
    },
    fact: factVal,
  };
  state.dailyLogs = state.dailyLogs || [];
  const idx = state.dailyLogs.findIndex((l) => l.date === selectedDate);
  if (idx >= 0) state.dailyLogs[idx] = entry;
  else state.dailyLogs.push(entry);

  const { deduped, shiftedDays } = rebalanceUpcomingPlan(selectedDate, factVal);
  markDirty();
  renderAll();

  if (deduped > 0 || shiftedDays > 0) {
    toast(`Итог сохранён! План обновлён: дублей убрано ${deduped}, дней подтянуто вперёд ${shiftedDays}.`);
  } else {
    toast(`Итог за ${selectedDate} сохранён! План на завтра актуален.`);
  }
});

$("btn-filter-60-upcoming").addEventListener("click", () => {
  plan60Mode = "upcoming";
  $("btn-filter-60-upcoming").classList.add("active");
  $("btn-filter-60-all").classList.remove("active");
  renderPlan60Overview();
});
$("btn-filter-60-all").addEventListener("click", () => {
  plan60Mode = "all";
  $("btn-filter-60-all").classList.add("active");
  $("btn-filter-60-upcoming").classList.remove("active");
  renderPlan60Overview();
});

$("select-current-week").addEventListener("change", (e) => {
  state.meta.currentDevopsWeek = Number(e.target.value);
  markDirty();
  renderAll();
});

$("savebot-filters").querySelectorAll(".chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    $("savebot-filters").querySelectorAll(".chip").forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
    currentFilter = chip.dataset.filter;
    renderSavebot();
  });
});

$("savebot-search").addEventListener("input", (e) => {
  searchQuery = e.target.value;
  renderSavebot();
});

$("btn-add-interview").addEventListener("click", () => {
  const company = $("iv-company").value.trim();
  if (!company) return toast("Укажи название компании");
  state.interviews = state.interviews || [];
  state.interviews.push({
    id: "iv-" + Date.now(),
    date: localDateIso(),
    company,
    salary: $("iv-salary").value.trim(),
    stage: $("iv-stage").value,
    notes: $("iv-notes").value.trim(),
  });
  $("iv-company").value = "";
  $("iv-salary").value = "";
  $("iv-notes").value = "";
  markDirty();
  renderHeaderAndKpis();
  renderInterviews();
  toast("Добавлено в воронку");
});

$("btn-open-evening-chat")?.addEventListener("click", () => {
  switchTab("chat");
  $("ai-chat-input")?.focus();
});

$("form-ai-chat")?.addEventListener("submit", (e) => {
  e.preventDefault();
  const inp = $("ai-chat-input");
  const txt = inp?.value.trim() || "";
  if (!txt) return;
  inp.value = "";
  sendAiChatMessage(txt);
});

$("ai-chat-input")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    $("form-ai-chat")?.requestSubmit();
  }
});

$("ai-chat-quick-prompts")?.querySelectorAll("[data-quick-prompt]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const inp = $("ai-chat-input");
    if (!inp) return;
    const p = btn.dataset.quickPrompt || "";
    if (p.endsWith(": ")) {
      inp.value = p;
      inp.focus();
    } else {
      sendAiChatMessage(p);
    }
  });
});

$("btn-clear-chat")?.addEventListener("click", () => {
  if (!confirm("Очистить историю вечернего ИИ-чата?")) return;
  state.aiChatHistory = [];
  markDirty();
  renderAiChat();
});

$("btn-save-gh-cfg").addEventListener("click", async () => {
  const cfg = {
    owner: $("gh-owner").value.trim(),
    repo: $("gh-repo").value.trim(),
    branch: $("gh-branch").value.trim() || "main",
    token: $("gh-token").value.trim(),
    geminiKey: $("ai-gemini-key") ? $("ai-gemini-key").value.trim() : "",
    autoSave: $("gh-autosave").checked,
  };
  setAuthCfg(cfg);
  if (cfg.owner && cfg.repo && cfg.token) {
    try {
      await loadFromGithubVault(cfg);
      renderAll();
      toast("Подключено к приватному Vault!");
    } catch (e) {
      toast("Ошибка подключения: " + e.message);
    }
  } else {
    updateSyncPill();
    toast("Настройки сохранены");
  }
});

$("btn-reload-vault").addEventListener("click", async () => {
  try {
    if (authMode === "local") await loadFromLocalDevServer();
    else await loadFromGithubVault(getAuthCfg());
    dirty = false;
    renderAll();
    toast("Свежие данные загружены!");
  } catch (e) {
    toast("Ошибка обновления: " + e.message);
  }
});

$("btn-save-meta").addEventListener("click", () => {
  state.meta.savedEur = Number($("cfg-saved-eur").value || 0);
  state.meta.targetSavedEur = Number($("cfg-target-eur").value || 10000);
  state.meta.selectedLanguage = $("cfg-language").value;
  markDirty();
  renderHeaderAndKpis();
  toast("Цели обновлены");
});

$("btn-export-json").addEventListener("click", () => {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `life-tracker-vault-${localDateIso()}.json`;
  a.click();
});

$("input-import-json").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    state = normalizeState(JSON.parse(await file.text()));
    markDirty();
    renderAll();
    toast("JSON импортирован");
  } catch {
    toast("Ошибка чтения JSON");
  }
});

function buildScriptableWidgetCode(cfg) {
  const owner = JSON.stringify(cfg.owner || "Rimelaa");
  const repo = JSON.stringify(cfg.repo || "life-tracker-vault");
  const branch = JSON.stringify(cfg.branch || "main");
  const token = JSON.stringify(cfg.token || "PASTE_GITHUB_TOKEN_HERE");
  return `// Life & DevOps Tracker — iPhone 15 Pro Home Screen Widget (Scriptable)
// Показывает задачи с телефона; по тапу открывает полный трекер со всеми задачами.

const OWNER = ${owner};
const REPO = ${repo};
const BRANCH = ${branch};
const GITHUB_TOKEN = ${token};
const TRACKER_URL = "https://rimelaa.github.io/life-tracker/";

const CACHE_FILE = "life_tracker_state_cache.json";
const DOW_SHORT = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];
const MONTHS_SHORT = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];

function localDateIso(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return \`\${y}-\${m}-\${day}\`;
}

function addDaysIso(iso, delta) {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + delta);
  return localDateIso(dt);
}

function parseIsoLocal(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d);
}

const PRIORITY_ORDER = { high: 0, focus: 1, normal: 2 };

function getTaskPriority(task) {
  if (!task) return "normal";
  if (task.priority === "high" || task.priority === "focus" || task.priority === "normal") {
    return task.priority;
  }
  const title = String(task.title || "");
  if (task.fixedDate && !task.coursePostId) return "high";
  if (/заявлен|экзамен|сочинен|дедлайн|собес|оффер|резюме|критичн|первым/i.test(title)) return "high";
  if (/практика|лаба|тренажёр|killercoda|sadservers|dockerfile|docker-compose|terraform|ansible|kubernetes|helm|nginx|systemd|пайплайн|курс/i.test(title)) {
    return "focus";
  }
  return "normal";
}

function isPhoneFriendlyTask(task) {
  if (!task) return false;
  if (typeof task.phoneFriendly === "boolean") return task.phoneFriendly;
  const url = String(task.url || "");
  if (url.toLowerCase().startsWith("lifecourse://")) return false;
  const resAndTitle = \`\${task.resource || ""} \${task.title || ""}\`;
  if (/f:\\\\courses|lifecourse:\\/\\//i.test(resAndTitle)) return false;
  const title = String(task.title || "");
  if (/^\\s*(практика|лаба|тренажёр)\\b/i.test(title)) return false;
  if (/поднять ubuntu|wsl2|\\bvm\\b|minikube|k3s|killercoda|sadservers|переписать dockerfile|docker-compose|добавить в пайплайн|довести пайплайн|helm-чарт|terraform apply|ansible-роль|kube-prometheus|скрипт парсинга|распаковать/i.test(title)) {
    return false;
  }
  return true;
}

async function loadState() {
  const fm = FileManager.local();
  const cachePath = fm.joinPath(fm.documentsDirectory(), CACHE_FILE);

  if (GITHUB_TOKEN && GITHUB_TOKEN !== "PASTE_GITHUB_TOKEN_HERE") {
    try {
      const url = \`https://api.github.com/repos/\${encodeURIComponent(OWNER)}/\${encodeURIComponent(REPO)}/contents/data/state.json?ref=\${encodeURIComponent(BRANCH)}&_=\${Date.now()}\`;
      const req = new Request(url);
      req.timeoutInterval = 12;
      req.headers = {
        Authorization: \`Bearer \${GITHUB_TOKEN}\`,
        Accept: "application/vnd.github.raw+json",
        "User-Agent": "Scriptable-LifeTracker",
        "Cache-Control": "no-cache, no-store, max-age=0",
        Pragma: "no-cache",
      };
      const raw = await req.loadString();
      const parsed = JSON.parse(raw);
      if (parsed && parsed.meta) {
        fm.writeString(cachePath, raw);
        return { state: parsed, offline: false };
      }
    } catch (e) {}
  }

  if (fm.fileExists(cachePath)) {
    try {
      return { state: JSON.parse(fm.readString(cachePath)), offline: true };
    } catch (e) {}
  }
  return { state: null, offline: true };
}

function catMeta(cat) {
  if (cat === "ege") {
    return { label: "ЕГЭ", color: new Color("#f59e0b"), bg: new Color("#f59e0b", 0.16) };
  }
  if (cat === "career") {
    return { label: "Карьера", color: new Color("#38bdf8"), bg: new Color("#38bdf8", 0.16) };
  }
  if (cat === "life") {
    return { label: "Жизнь", color: new Color("#a78bfa"), bg: new Color("#a78bfa", 0.16) };
  }
  return { label: "DevOps", color: new Color("#10b981"), bg: new Color("#10b981", 0.16) };
}

function addSymbol(stack, name, size, color) {
  const sym = SFSymbol.named(name);
  if (!sym) return null;
  sym.applyFont(Font.semiboldSystemFont(size));
  const img = stack.addImage(sym.image);
  img.imageSize = new Size(size, size);
  img.tintColor = color;
  return img;
}

function formatTaskTime(task) {
  if (task.allDay) return "Весь день";
  if (task.startTime && task.endTime) return \`\${task.startTime}–\${task.endTime}\`;
  if (task.startTime) return task.startTime;
  return "";
}

function addFeaturedTaskCard(parent, task, isSmall) {
  const meta = catMeta(task.category);
  const card = parent.addStack();
  card.layoutVertically();
  card.backgroundColor = new Color("#1e293b", 0.72);
  card.borderWidth = 1;
  card.borderColor = new Color("#334155", 0.65);
  card.cornerRadius = 12;
  card.setPadding(isSmall ? 8 : 9, isSmall ? 9 : 11, isSmall ? 8 : 9, isSmall ? 9 : 11);

  const topRow = card.addStack();
  topRow.layoutHorizontally();
  topRow.centerAlignContent();
  topRow.spacing = 6;

  const badge = topRow.addStack();
  badge.layoutHorizontally();
  badge.centerAlignContent();
  badge.backgroundColor = meta.bg;
  badge.cornerRadius = 6;
  badge.setPadding(2, 6, 2, 6);
  const bTxt = badge.addText(meta.label);
  bTxt.font = Font.semiboldSystemFont(isSmall ? 9.5 : 10);
  bTxt.textColor = meta.color;
  bTxt.lineLimit = 1;

  const timeStr = isSmall ? (task.startTime || "") : formatTaskTime(task);
  if (timeStr) {
    const tm = topRow.addText(timeStr);
    tm.font = Font.semiboldMonospacedSystemFont(isSmall ? 10 : 10.5);
    tm.textColor = new Color("#38bdf8");
    tm.lineLimit = 1;
  }
  topRow.addSpacer();

  card.addSpacer(5);

  const prio = getTaskPriority(task);
  const prioPrefix = prio === "high" ? "🔥 " : prio === "focus" ? "🎯 " : "";
  const titleTxt = card.addText(prioPrefix + task.title);
  titleTxt.font = Font.mediumSystemFont(isSmall ? 11.5 : 12.5);
  titleTxt.textColor = new Color("#f8fafc");
  titleTxt.lineLimit = 4;
  titleTxt.minimumScaleFactor = isSmall ? 0.82 : 0.85;

  if (!isSmall && task.resource) {
    card.addSpacer(4);
    const resTxt = card.addText(\`🎓 \${task.resource}\`);
    resTxt.font = Font.systemFont(10);
    resTxt.textColor = new Color("#94a3b8");
    resTxt.lineLimit = 1;
  }
}

function addCompactTaskCard(parent, task, lineLimit) {
  const meta = catMeta(task.category);
  const card = parent.addStack();
  card.layoutHorizontally();
  card.topAlignContent();
  card.backgroundColor = new Color("#1e293b", 0.68);
  card.borderWidth = 1;
  card.borderColor = new Color("#334155", 0.55);
  card.cornerRadius = 10;
  card.setPadding(6, 9, 6, 9);
  card.spacing = 6;

  const dot = card.addText("●");
  dot.font = Font.systemFont(8);
  dot.textColor = meta.color;

  if (task.startTime) {
    const tm = card.addText(task.startTime);
    tm.font = Font.semiboldMonospacedSystemFont(10.5);
    tm.textColor = new Color("#38bdf8");
    tm.lineLimit = 1;
  }

  const prio = getTaskPriority(task);
  const prioPrefix = prio === "high" ? "🔥 " : prio === "focus" ? "🎯 " : "";
  const txt = card.addText(prioPrefix + task.title);
  txt.font = Font.mediumSystemFont(11.5);
  txt.textColor = new Color("#f1f5f9");
  txt.lineLimit = lineLimit;
  txt.minimumScaleFactor = 0.86;
}

function buildWidget(state, offline) {
  const family = config.widgetFamily || "medium";
  const isSmall = family === "small";
  const isLarge = family === "large";

  const w = new ListWidget();
  w.url = TRACKER_URL;
  w.setPadding(isSmall ? 11 : 12, isSmall ? 12 : 14, isSmall ? 10 : 11, isSmall ? 12 : 14);

  const grad = new LinearGradient();
  grad.startPoint = new Point(0, 0);
  grad.endPoint = new Point(1, 1);
  grad.locations = [0, 0.55, 1];
  grad.colors = [new Color("#080d18"), new Color("#0f172a"), new Color("#16243d")];
  w.backgroundGradient = grad;

  if (!state) {
    const errTitle = w.addText("🔒 Life Tracker");
    errTitle.font = Font.boldSystemFont(14);
    errTitle.textColor = new Color("#f8fafc");
    w.addSpacer(6);
    const errMsg = w.addText("Вставь GitHub Token в скрипт или проверь сеть. Тап → открыть трекер.");
    errMsg.font = Font.systemFont(11);
    errMsg.textColor = new Color("#94a3b8");
    return w;
  }

  const now = new Date();
  const today = localDateIso(now);
  const dt = parseIsoLocal(today);
  const dateLabel = isSmall
    ? \`\${dt.getDate()} \${MONTHS_SHORT[dt.getMonth()]}\`
    : \`\${DOW_SHORT[dt.getDay()]}, \${dt.getDate()} \${MONTHS_SHORT[dt.getMonth()]}\`;

  const allToday = [...(state.scheduledTasks?.[today] || [])].sort((a, b) => {
    const aKey = a.allDay ? "00:00" : a.startTime || "99:99";
    const bKey = b.allDay ? "00:00" : b.startTime || "99:99";
    const cmp = aKey.localeCompare(bKey);
    if (cmp !== 0) return cmp;
    return PRIORITY_ORDER[getTaskPriority(a)] - PRIORITY_ORDER[getTaskPriority(b)];
  });
  const doneToday = allToday.filter((t) => t.done);
  const phoneTodo = allToday.filter((t) => !t.done && isPhoneFriendlyTask(t));
  const pcTodo = allToday.filter((t) => !t.done && !isPhoneFriendlyTask(t));

  w.refreshAfterDate = new Date(now.getTime() + 5 * 60 * 1000);

  const allTopics = (state.devopsWeeks || []).flatMap((wk) => wk.topics || []);
  const doneTopics = allTopics.filter((t) => t.done).length;
  const devopsPct = allTopics.length ? Math.round((doneTopics / allTopics.length) * 100) : 0;

  const goalDate = parseIsoLocal(state.meta?.goalDate || "2027-09-01");
  const daysLeft = Math.max(0, Math.round((goalDate - dt) / 86400000));
  const nextDeadline =
    (state.deadlines || []).find((d) => !d.done && d.critical) ||
    (state.deadlines || []).find((d) => !d.done);

  const header = w.addStack();
  header.layoutHorizontally();
  header.centerAlignContent();
  header.spacing = 6;

  addSymbol(header, "iphone", isSmall ? 12 : 13, new Color("#38bdf8"));

  const leftTitle = header.addText(dateLabel);
  leftTitle.font = Font.boldSystemFont(isSmall ? 12.5 : 13.5);
  leftTitle.textColor = new Color("#f8fafc");
  leftTitle.lineLimit = 1;

  header.addSpacer();

  const pill = header.addStack();
  pill.layoutHorizontally();
  pill.centerAlignContent();
  pill.backgroundColor = new Color("#10b981", 0.16);
  pill.borderWidth = 1;
  pill.borderColor = new Color("#10b981", 0.35);
  pill.cornerRadius = 8;
  pill.setPadding(2.5, isSmall ? 6 : 8, 2.5, isSmall ? 6 : 8);

  const kpiText = isSmall
    ? \`\${devopsPct}%\`
    : \`DevOps \${devopsPct}% • \${daysLeft}д\${offline ? " • кэш" : ""}\`;
  const kpi = pill.addText(kpiText);
  kpi.font = Font.semiboldSystemFont(isSmall ? 10 : 10.5);
  kpi.textColor = new Color("#34d399");
  kpi.lineLimit = 1;

  w.addSpacer(8);

  const maxItems = isSmall ? 2 : isLarge ? 6 : 3;
  const visibleTasks = phoneTodo.slice(0, maxItems);
  const overflowCount = Math.max(0, phoneTodo.length - visibleTasks.length);

  if (visibleTasks.length > 0) {
    if (visibleTasks.length === 1 || (isLarge && visibleTasks.length === 2)) {
      for (let i = 0; i < visibleTasks.length; i++) {
        addFeaturedTaskCard(w, visibleTasks[i], isSmall);
        if (i < visibleTasks.length - 1) w.addSpacer(7);
      }
    } else if ((!isSmall && visibleTasks.length === 2) || (isLarge && visibleTasks.length <= 4)) {
      for (let i = 0; i < visibleTasks.length; i++) {
        addCompactTaskCard(w, visibleTasks[i], 2);
        if (i < visibleTasks.length - 1) w.addSpacer(5);
      }
    } else {
      const group = w.addStack();
      group.layoutVertically();
      group.backgroundColor = new Color("#1e293b", 0.65);
      group.borderWidth = 1;
      group.borderColor = new Color("#334155", 0.55);
      group.cornerRadius = 11;
      group.setPadding(isSmall ? 7 : 8, isSmall ? 8 : 10, isSmall ? 7 : 8, isSmall ? 8 : 10);
      group.spacing = 5;

      for (const task of visibleTasks) {
        const meta = catMeta(task.category);
        const row = group.addStack();
        row.layoutHorizontally();
        row.topAlignContent();
        row.spacing = 5;

        const dot = row.addText("●");
        dot.font = Font.systemFont(isSmall ? 7.5 : 8);
        dot.textColor = meta.color;

        if (task.startTime && !isSmall) {
          const tm = row.addText(task.startTime);
          tm.font = Font.semiboldMonospacedSystemFont(10.5);
          tm.textColor = new Color("#38bdf8");
          tm.lineLimit = 1;
        }

        const prio = getTaskPriority(task);
        const prioPrefix = prio === "high" ? "🔥 " : prio === "focus" ? "🎯 " : "";
        const txt = row.addText(prioPrefix + task.title);
        txt.font = Font.mediumSystemFont(isSmall ? 10.5 : 11.5);
        txt.textColor = new Color("#f1f5f9");
        txt.lineLimit = isSmall ? 2 : 1;
        txt.minimumScaleFactor = 0.86;
      }
    }
  } else {
    const doneCard = w.addStack();
    doneCard.layoutVertically();
    doneCard.backgroundColor = new Color("#10b981", 0.12);
    doneCard.borderWidth = 1;
    doneCard.borderColor = new Color("#10b981", 0.32);
    doneCard.cornerRadius = 12;
    doneCard.setPadding(isSmall ? 8 : 10, isSmall ? 9 : 12, isSmall ? 8 : 10, isSmall ? 9 : 12);
    doneCard.spacing = 5;

    const okRow = doneCard.addStack();
    okRow.layoutHorizontally();
    okRow.centerAlignContent();
    okRow.spacing = 6;
    addSymbol(okRow, "checkmark.circle.fill", isSmall ? 13 : 14, new Color("#34d399"));
    const okTxt = okRow.addText(isSmall ? "Всё закрыто!" : "Мобильные задачи закрыты!");
    okTxt.font = Font.semiboldSystemFont(isSmall ? 11.5 : 12.5);
    okTxt.textColor = new Color("#6ee7b7");
    okTxt.lineLimit = 1;

    if (pcTodo.length > 0) {
      const pcInfo = doneCard.addText(
        isSmall ? \`На ПК: \${pcTodo.length}\` : \`На ПК сегодня осталось: \${pcTodo.length} (тап → открыть всё)\`
      );
      pcInfo.font = Font.systemFont(isSmall ? 10.5 : 11);
      pcInfo.textColor = new Color("#cbd5e1");
      pcInfo.lineLimit = 2;
    } else if (nextDeadline) {
      const dlTxt = doneCard.addText(\`⚡ Дедлайн \${nextDeadline.date}: \${nextDeadline.title}\`);
      dlTxt.font = Font.systemFont(isSmall ? 10 : 11);
      dlTxt.textColor = new Color("#fcd34d");
      dlTxt.lineLimit = 2;
    }
  }

  if (isLarge && phoneTodo.length < 3) {
    const tomorrow = addDaysIso(today, 1);
    const tomorrowPhone = (state.scheduledTasks?.[tomorrow] || []).filter(
      (t) => !t.done && isPhoneFriendlyTask(t)
    );
    if (tomorrowPhone.length > 0) {
      w.addSpacer(10);
      const tHead = w.addText("Завтра с телефона");
      tHead.font = Font.semiboldSystemFont(11);
      tHead.textColor = new Color("#94a3b8");
      w.addSpacer(5);
      for (let i = 0; i < Math.min(2, tomorrowPhone.length); i++) {
        addCompactTaskCard(w, tomorrowPhone[i], 2);
        if (i === 0 && tomorrowPhone.length > 1) w.addSpacer(5);
      }
    }
  }

  w.addSpacer();

  const footer = w.addStack();
  footer.layoutHorizontally();
  footer.centerAlignContent();

  if (isSmall) {
    const fTxt = footer.addText(
      overflowCount > 0
        ? \`Все: \${doneToday.length}/\${allToday.length} (+\${overflowCount})\`
        : \`Все: \${doneToday.length}/\${allToday.length}\`
    );
    fTxt.font = Font.systemFont(10);
    fTxt.textColor = new Color("#94a3b8");
  } else {
    const parts = [\`Сегодня: \${doneToday.length}/\${allToday.length}\`];
    if (pcTodo.length > 0) parts.push(\`ПК: \${pcTodo.length}\`);
    if (overflowCount > 0) parts.push(\`+\${overflowCount} тел\`);

    const leftF = footer.addText(parts.join(" • "));
    leftF.font = Font.systemFont(10.5);
    leftF.textColor = new Color("#94a3b8");
    leftF.lineLimit = 1;

    footer.addSpacer();

    const refreshBtn = footer.addStack();
    refreshBtn.layoutHorizontally();
    refreshBtn.centerAlignContent();
    refreshBtn.spacing = 3;
    refreshBtn.setPadding(2, 6, 2, 6);
    refreshBtn.backgroundColor = new Color("#334155", 0.5);
    refreshBtn.cornerRadius = 6;
    refreshBtn.url = \`scriptable:///run/\${encodeURIComponent(Script.name())}?action=refresh\`;
    addSymbol(refreshBtn, "arrow.clockwise", 9.5, new Color("#cbd5e1"));
    const hhmm = \`\${String(now.getHours()).padStart(2, "0")}:\${String(now.getMinutes()).padStart(2, "0")}\`;
    const rTxt = refreshBtn.addText(hhmm);
    rTxt.font = Font.mediumMonospacedSystemFont(9.5);
    rTxt.textColor = new Color("#cbd5e1");

    footer.addSpacer(8);

    const cta = footer.addStack();
    cta.layoutHorizontally();
    cta.centerAlignContent();
    cta.spacing = 3;
    const rightF = cta.addText("Открыть");
    rightF.font = Font.semiboldSystemFont(10.5);
    rightF.textColor = new Color("#38bdf8");
    addSymbol(cta, "arrow.up.right", 10, new Color("#38bdf8"));
  }

  return w;
}

const { state, offline } = await loadState();
const widget = buildWidget(state, offline);
Script.setWidget(widget);
if (!config.runsInWidget && args.queryParameters?.action !== "refresh") {
  await widget.presentMedium();
}
Script.complete();
`;
}

async function copyTextSafe(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  const ok = document.execCommand("copy");
  document.body.removeChild(ta);
  return ok;
}

document.querySelectorAll("[data-copy-widget]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const cfg = getAuthCfg();
    const code = buildScriptableWidgetCode(cfg);
    const ok = await copyTextSafe(code);
    if (!cfg.token) {
      toast(ok ? "Код скопирован! Не забудь вставить свой GitHub Token вместо PASTE_GITHUB_TOKEN_HERE." : "Не удалось скопировать.");
    } else {
      toast(ok ? "📋 Готовый код виджета (с твоим токеном) скопирован! Вставь в Scriptable." : "Не удалось скопировать.");
    }
  });
});

document.querySelectorAll("[data-download-widget]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const cfg = getAuthCfg();
    const code = buildScriptableWidgetCode(cfg);
    const blob = new Blob([code], { type: "application/javascript;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "LifeTrackerWidget.js";
    a.click();
    toast("⬇️ Файл LifeTrackerWidget.js скачан!");
  });
});

// Открытие локальных папок курсов (lifecourse://) через скрытый iframe,
// чтобы браузер (Opera GX / Chrome) не закрывал и не уводил вкладку трекера.
document.addEventListener("click", (e) => {
  const link = e.target.closest('a[href^="lifecourse://"]');
  if (!link) return;
  e.preventDefault();
  e.stopPropagation();
  const uri = link.getAttribute("href");
  if (!uri) return;
  const iframe = document.createElement("iframe");
  iframe.style.display = "none";
  iframe.src = uri;
  document.body.appendChild(iframe);
  setTimeout(() => iframe.remove(), 1500);
});

document.addEventListener("visibilitychange", () => {
  if (dirty && !savingInFlight && state) {
    saveStateNow(true);
  }
});

window.addEventListener("pagehide", () => {
  if (dirty && !savingInFlight && state) {
    saveStateNow(true);
  }
});

window.addEventListener("beforeunload", (e) => {
  if (dirty) {
    e.preventDefault();
    e.returnValue = "";
  }
});

/* ---------- BOOTSTRAP ---------- */

(async function init() {
  if (isLocalhost()) {
    $("btn-login-local").style.display = "block";
  }

  const cfg = getAuthCfg();
  if (cfg.owner && cfg.repo && cfg.token) {
    $("login-owner").value = cfg.owner;
    $("login-repo").value = cfg.repo;
    $("login-token").value = cfg.token;
    try {
      await loadFromGithubVault(cfg);
      unlockApp();
      return;
    } catch (e) {
      const errEl = $("login-error");
      errEl.textContent = "Не удалось автоматически войти: " + e.message;
      errEl.style.display = "block";
    }
  } else if (isLocalhost()) {
    try {
      await loadFromLocalDevServer();
      unlockApp();
      return;
    } catch {}
  }
})();
