const els = Object.fromEntries(
  [...document.querySelectorAll("[id]")].map((element) => [element.id, element]),
);

const REVIEW_INTERVALS = [10 * 60e3, 864e5, 3 * 864e5, 7 * 864e5, 14 * 864e5, 30 * 864e5, 60 * 864e5];
const STAGE_NAMES = ["10 分钟巩固", "1 天复习", "3 天复习", "7 天复习", "14 天复习", "30 天复习", "60 天复习"];
const STORAGE_KEY = "wordloom-progress-v1";
const ACTIVE_SESSION_KEY = "wordloom-active-session-v1";
const CLOUD_META_KEY = "wordloom-cloud-meta-v1";
const DELETED_WORDS_KEY = "wordloom-deleted-words-v1";
const CUSTOM_WORDS_KEY = "wordloom-custom-words-v1";
const DAILY_CHECKIN_GOAL = 60;
const SPELLING_EQUIVALENT_GROUPS = [
  ["generalization", "generalisation"],
  ["specialization", "specialisation"],
  ["urbanization", "urbanisation"],
  ["marvelous", "marvellous"],
  ["inquiry", "enquiry"],
  ["maneuver", "manoeuvre"],
  ["utilization", "utilisation"],
  ["acclimatize", "acclimatise"],
];
const SPELLING_EQUIVALENTS = new Map(
  SPELLING_EQUIVALENT_GROUPS.flatMap((group) => group.map((word) => [word, group])),
);
let words = [];
let source = "smart";
let mode = "random";
let session = [];
let current = 0;
let checked = false;
let correct = 0;
let assisted = 0;
let mistakes = 0;
let usedPronunciationHint = false;
let initialTotal = 0;
let startedAt = 0;
let sessionMisses = new Map();
let sessionOrigins = new Map();
let canonicalProgressIds = new Map();
let progress = loadProgress();
const study = window.WORD_STUDY || {};

function wordIdentity(value) {
  return String(value || "").trim().toLowerCase().replace(/[’]/g, "'").replace(/\s+/g, " ");
}

function rebuildCanonicalProgressIds(items) {
  canonicalProgressIds = new Map();
  const firstIds = new Map();
  items.forEach((item) => {
    const identity = wordIdentity(item.word);
    if (!firstIds.has(identity)) firstIds.set(identity, item.id);
    canonicalProgressIds.set(String(item.id), firstIds.get(identity));
  });
}

function progressIdFor(itemOrId) {
  const id = typeof itemOrId === "object" ? itemOrId?.id : itemOrId;
  return canonicalProgressIds.get(String(id)) ?? id;
}

function uniqueLearningWords(items) {
  const seen = new Set();
  return items.filter((item) => {
    const id = String(progressIdFor(item));
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function mergeHistoricalStates(states) {
  const latest = states.reduce((chosen, state) => (
    (state?.lastAttempt || 0) >= (chosen?.lastAttempt || 0) ? state : chosen
  ), {});
  const merged = { ...latest };
  ["attempts", "correct", "wrong", "lapses", "assisted"].forEach((field) => {
    merged[field] = states.reduce((sum, state) => sum + (Number(state?.[field]) || 0), 0);
  });
  merged.lastAttempt = Math.max(0, ...states.map((state) => Number(state?.lastAttempt) || 0));
  merged.lastWrongAt = Math.max(0, ...states.map((state) => Number(state?.lastWrongAt) || 0)) || undefined;
  merged.errorReasons = {};
  states.forEach((state) => {
    Object.entries(state?.errorReasons || {}).forEach(([reason, count]) => {
      merged.errorReasons[reason] = (merged.errorReasons[reason] || 0) + (Number(count) || 0);
    });
  });
  const history = states.flatMap((state) => Array.isArray(state?.errorReasonHistory) ? state.errorReasonHistory : []);
  merged.errorReasonHistory = [...new Map(history.map((entry) => [`${entry?.attemptKey || ""}:${entry?.reason || ""}:${entry?.at || ""}`, entry])).values()]
    .sort((a, b) => (a?.at || 0) - (b?.at || 0))
    .slice(-50);
  const pending = states
    .filter((state) => !state?.mastered && state?.nextReview)
    .map((state) => Number(state.nextReview))
    .filter(Number.isFinite);
  if (pending.length) {
    merged.mastered = false;
    merged.nextReview = Math.min(...pending);
  }
  return merged;
}

function consolidateDuplicateProgress(items) {
  const groups = new Map();
  items.forEach((item) => {
    const canonicalId = progressIdFor(item);
    const group = groups.get(canonicalId) || [];
    group.push(item.id);
    groups.set(canonicalId, group);
  });
  let changed = false;
  groups.forEach((ids, canonicalId) => {
    const states = ids.map((id) => progress.words[id]).filter((state) => state && !state.mergedInto);
    if (!states.length) return;
    if (states.length > 1 || !progress.words[canonicalId]) {
      progress.words[canonicalId] = mergeHistoricalStates(states);
      changed = true;
    }
    ids.forEach((id) => {
      if (String(id) !== String(canonicalId) && progress.words[id]?.mergedInto !== canonicalId) {
        progress.words[id] = { mergedInto: canonicalId };
        changed = true;
      }
    });
  });
  if (changed) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(progress));
    window.wordloomSyncSave?.(STORAGE_KEY);
  }
}

function loadProgress() {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY)) || { words: {}, sessions: [] };
    stored.words = stored.words && typeof stored.words === "object" ? stored.words : {};
    stored.sessions = Array.isArray(stored.sessions) ? stored.sessions : [];
    if (stored.protocolVersion !== 3) {
      Object.values(stored.words || {}).forEach((state) => {
        state.stage = typeof state.stage === "number" ? Math.max(-1, Math.min(state.stage, REVIEW_INTERVALS.length - 1)) : -1;
        state.relearning = false;
        state.recovery = false;
        state.resumeStage = null;
      });
      stored.protocolVersion = 3;
    }
    return stored;
  } catch {
    return { protocolVersion: 3, words: {}, sessions: [] };
  }
}

function saveProgress() {
  let saved = true;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(progress));
  } catch {
    saved = false;
  }
  window.wordloomSyncSave?.(STORAGE_KEY);
  updateStats();
  if (!saved) els.protocolMessage.textContent = "学习记录保存失败，请检查浏览器是否允许本地存储。";
}

function activeSessionSnapshot(nextCurrent = current) {
  return {
    version: 1,
    savedAt: Date.now(),
    source,
    mode,
    wordIds: session.map((item) => item.id),
    current: nextCurrent,
    correct,
    assisted,
    mistakes,
    initialTotal,
    startedAt,
    sessionMisses: Object.fromEntries(sessionMisses),
    sessionOrigins: Object.fromEntries(sessionOrigins),
  };
}

function saveActiveSession(nextCurrent = current) {
  if (!session.length) return;
  try {
    localStorage.setItem(ACTIVE_SESSION_KEY, JSON.stringify(activeSessionSnapshot(nextCurrent)));
  } catch {
    els.protocolMessage.textContent = "当前练习保存失败，请避免刷新页面。";
  }
}

function clearActiveSession() {
  localStorage.removeItem(ACTIVE_SESSION_KEY);
}

function readActiveSession() {
  try {
    const stored = JSON.parse(localStorage.getItem(ACTIVE_SESSION_KEY));
    const progressReset = Number(JSON.parse(localStorage.getItem(CLOUD_META_KEY))?.progressReset) || 0;
    if (stored?.savedAt && progressReset >= stored.savedAt) {
      clearActiveSession();
      return null;
    }
    return stored && Array.isArray(stored.wordIds) ? stored : null;
  } catch {
    return null;
  }
}

function restoreActiveSession() {
  const stored = readActiveSession();
  if (!stored) return false;
  const wordsById = new Map(words.map((item) => [item.id, item]));
  const restoredWords = stored.wordIds.map((id) => wordsById.get(id)).filter(Boolean);
  if (!restoredWords.length || restoredWords.length !== stored.wordIds.length) {
    clearActiveSession();
    return false;
  }
  source = stored.source || "smart";
  mode = stored.mode || "random";
  session = restoredWords;
  current = Math.max(0, Math.min(Number(stored.current) || 0, session.length));
  correct = Number(stored.correct) || 0;
  assisted = Number(stored.assisted) || 0;
  mistakes = Number(stored.mistakes) || 0;
  initialTotal = Number(stored.initialTotal) || session.length;
  startedAt = Number(stored.startedAt) || Date.now();
  sessionMisses = new Map(Object.entries(stored.sessionMisses || {}).map(([id, count]) => [id, Number(count) || 0]));
  sessionOrigins = new Map(Object.entries(stored.sessionOrigins || {}));
  checked = false;
  usedPronunciationHint = false;
  els.emptyState.classList.add("hidden");
  els.result.classList.add("hidden");
  if (current >= session.length) {
    finishSession();
  } else {
    els.quiz.classList.remove("hidden");
    renderQuestion();
    els.protocolMessage.textContent = `已恢复未完成练习：继续第 ${current + 1} 题，共 ${session.length} 题。`;
  }
  return true;
}

function deletedWordIds() {
  try {
    const stored = JSON.parse(localStorage.getItem(DELETED_WORDS_KEY));
    return new Set(Array.isArray(stored) ? stored.map(Number) : []);
  } catch {
    return new Set();
  }
}

function customWords() {
  try {
    const stored = JSON.parse(localStorage.getItem(CUSTOM_WORDS_KEY));
    return Array.isArray(stored) ? stored : [];
  } catch {
    return [];
  }
}

function dayKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function wordState(id) {
  const state = progress.words[progressIdFor(id)];
  if (!state) return null;
  if (typeof state.stage !== "number") state.stage = -1;
  state.mastered = Boolean(state.mastered);
  state.relearning = Boolean(state.relearning);
  state.recovery = Boolean(state.recovery);
  state.assistedReview = Boolean(state.assistedReview);
  return state;
}

function relativeTime(timestamp) {
  if (!timestamp) return "—";
  const diff = timestamp - Date.now();
  const abs = Math.abs(diff);
  if (abs < 60e3) return diff <= 0 ? "现在" : "1 分钟内";
  if (abs < 3600e3) return `${Math.ceil(abs / 60e3)} 分钟${diff <= 0 ? "前" : "后"}`;
  if (abs < 864e5) return `${Math.ceil(abs / 3600e3)} 小时${diff <= 0 ? "前" : "后"}`;
  return `${Math.ceil(abs / 864e5)} 天${diff <= 0 ? "前" : "后"}`;
}

function stageLabel(state) {
  if (!state) return "首次学习";
  if (state.mastered) return "长期掌握";
  if (state.assistedReview) return "纠错巩固 · 10 分钟复习";
  if (state.relearning) return state.nextReview > Date.now() ? "错词重学 · 10 分钟" : "错词回炉 · 待重答";
  if (state.recovery) return "错词重学 · 10 分钟";
  if (state.stage < 0) return "首次学习";
  return `自适应复习 · ${formatInterval(state.intervalMs || REVIEW_INTERVALS[state.stage])}`;
}

function formatInterval(milliseconds) {
  if (milliseconds < 3600e3) return `${Math.max(1, Math.round(milliseconds / 60e3))} 分钟`;
  if (milliseconds < 864e5) return `${Math.max(1, Math.round(milliseconds / 3600e3))} 小时`;
  return `${Math.max(1, Math.round(milliseconds / 864e5))} 天`;
}

function adaptiveInterval(state, stage) {
  const base = REVIEW_INTERVALS[Math.max(0, Math.min(stage, REVIEW_INTERVALS.length - 1))];
  const attempts = Math.max(1, Number(state.attempts) || 1);
  const accuracy = (Number(state.correct) || 0) / attempts;
  const stability = Math.max(.65, Math.min(2.1,
    .78 + accuracy * .72 + Math.min(8, Number(state.correct) || 0) * .035
      - Math.min(6, Number(state.lapses) || 0) * .16 - Math.min(4, Number(state.assisted) || 0) * .08,
  ));
  return Math.max(REVIEW_INTERVALS[0], Math.round(base * stability));
}

function todayCompletedCount() {
  return progress.sessions
    .filter((item) => item.date === dayKey())
    .reduce((sum, item) => sum + (Number(item.total) || 0), 0);
}

function renderIntegratedLearningPlan() {
  if (!els.adaptiveReviewLabel) return;
  const todayDone = todayCompletedCount();
  const remaining = Math.max(0, DAILY_CHECKIN_GOAL - todayDone);
  const states = Object.values(progress.words).filter((state) => state && !state.mergedInto);
  const due = states.filter((state) => !state.mastered && state.nextReview && state.nextReview <= Date.now()).length;
  els.adaptiveReviewLabel.textContent = "已启用";
  els.adaptiveReviewSummary.textContent = "独立答对会延长间隔；错题与拼写提示会缩短间隔并优先回炉。听读音不影响正确率。";
  els.dailyWorkloadLabel.textContent = remaining ? `还可安排 ${remaining} 词` : "今日建议已完成";
  els.dailyWorkloadSummary.textContent = due
    ? `当前有 ${due} 个到期复习；智能计划会先安排它们，再补充新词。`
    : "当前没有到期复习；智能计划会在每日建议量内补充新词。";
}

async function speakText(text, button = null) {
  const value = String(text || "").trim();
  if (/^[a-z]+(?:[-'][a-z]+)*$/i.test(value)) return window.playHumanPronunciation(value, button);
  return false;
}

function speakWord(word, button = null) {
  return speakText(word, button);
}

function openQuickDictionary(event) {
  event.preventDefault();
  const query = els.quickDictionaryInput.value.trim();
  if (!query) {
    els.quickDictionaryHint.textContent = "请先输入要查询的英文单词";
    els.quickDictionaryInput.focus();
    return;
  }
  els.quickDictionaryHint.textContent = `正在查询 ${query}`;
  openCambridgeDictionary(query);
}

function englishTextMarkup(text, className = "") {
  return `<p class="${className}">${escapeHtml(text)}</p>`;
}

function dictionaryMarkup(data) {
  const linkedExamples = new Set((data.senses || []).flatMap((item) => item.examples || []).map((item) => `${item.english}\u0000${item.chinese}`));
  const extraExamples = (data.examples || []).filter((item) => !linkedExamples.has(`${item.english}\u0000${item.chinese}`));
  const senses = data.senses?.length
    ? `<section class="dictionary-section"><h3>中英文释义</h3><div class="dictionary-senses">${data.senses.map((item) => `<article><div class="dictionary-sense-meta"><span>${escapeHtml(item.part || "释义")}</span>${item.level ? `<b>${escapeHtml(item.level)}</b>` : ""}</div>${englishTextMarkup(item.definition, "dictionary-definition-line")}<strong>${escapeHtml(item.translation)}</strong>${item.examples?.length ? `<div class="dictionary-sense-examples"><small>对应例句</small>${item.examples.map((example) => `${englishTextMarkup(example.english, "dictionary-example-line")}<span>${escapeHtml(example.chinese)}</span>`).join("")}</div>` : ""}</article>`).join("")}</div></section>`
    : "";
  const examples = extraExamples.length
    ? `<section class="dictionary-section"><h3>补充例句</h3><div class="dictionary-examples">${extraExamples.map((item) => `<article>${englishTextMarkup(item.english, "dictionary-example-line")}<span>${escapeHtml(item.chinese)}</span></article>`).join("")}</div></section>`
    : "";
  const notes = [
    data.forms?.length ? `<div><b>词形变化</b><span>${data.forms.map((item) => `${escapeHtml(item.label)} · ${escapeHtml(item.value)}`).join("；")}</span></div>` : "",
    data.phrases?.length ? `<div><b>短语／习语</b><span>${data.phrases.map(escapeHtml).join("；")}</span></div>` : "",
  ].filter(Boolean).join("");
  return `${senses}${examples || (!data.senses?.some((item) => item.examples?.length) ? '<section class="dictionary-section"><h3>剑桥例句</h3><p class="dictionary-empty">该词条暂未解析到例句。</p></section>' : "")}${notes ? `<section class="dictionary-section dictionary-learning-notes"><h3>词条补充</h3>${notes}</section>` : ""}`;
}

async function openCambridgeDictionary(query) {
  const word = String(query || "").trim();
  if (!word) return;
  els.dictionaryTitle.textContent = `剑桥词典 · ${word}`;
  els.dictionaryStatus.textContent = "正在从剑桥词典加载中英文释义、例句和发音…";
  els.dictionaryContent.innerHTML = "";
  els.dictionarySourceLink.classList.add("hidden");
  if (!els.dictionaryDialog.open) els.dictionaryDialog.showModal();
  try {
    const data = await window.CambridgeDictionary.lookup(word);
    els.dictionaryTitle.textContent = `剑桥词典 · ${data.word}`;
    els.dictionaryStatus.textContent = "内容来源：Cambridge Dictionary";
    els.dictionaryContent.innerHTML = dictionaryMarkup(data);
    els.dictionarySourceLink.href = data.sourceUrl;
    els.dictionarySourceLink.classList.remove("hidden");
    els.quickDictionaryHint.textContent = `已加载 ${data.word} 的剑桥释义`;
  } catch (error) {
    els.dictionaryStatus.textContent = "暂时无法加载词典内容，请稍后重试。";
    els.dictionaryContent.innerHTML = `<p class="dictionary-error">${escapeHtml(error?.message || "查询失败")}。你仍可前往剑桥词典网页查看。</p>`;
    els.dictionarySourceLink.href = `https://dictionary.cambridge.org/dictionary/english-chinese-simplified/${encodeURIComponent(word)}`;
    els.dictionarySourceLink.classList.remove("hidden");
    els.quickDictionaryHint.textContent = "查询失败，可打开剑桥词典网页重试";
  }
}

function closeCambridgeDictionary() {
  window.CambridgeDictionary?.stop();
  els.dictionaryDialog.close();
}

function updateCurrentDateTime() {
  const now = new Date();
  const date = new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "short",
  }).format(now);
  const time = new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(now);
  els.today.textContent = `${date} · ${time}`;
}

function openResetDialog() {
  const learnedWords = Object.values(progress.words).filter((state) => !state?.mergedInto).length;
  const sessions = progress.sessions.length;
  els.resetImpact.textContent = `即将清除：${learnedWords} 个已学习单词、${sessions} 组练习记录。`;
  els.resetConfirmInput.value = "";
  els.confirmReset.disabled = true;
  els.resetDialog.showModal();
  els.resetConfirmInput.focus();
}

function closeResetDialog() {
  els.resetDialog.close();
}

async function clearLearningRecords(event) {
  event.preventDefault();
  if (els.resetConfirmInput.value.trim() !== "清除") return;
  const emptyProgress = { protocolVersion: 3, words: {}, sessions: [] };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(emptyProgress));
  clearActiveSession();
  progress = emptyProgress;
  session = [];
  current = 0;
  checked = false;
  correct = 0;
  assisted = 0;
  mistakes = 0;
  usedPronunciationHint = false;
  initialTotal = 0;
  startedAt = 0;
  sessionMisses = new Map();
  sessionOrigins = new Map();
  window.stopHumanPronunciation?.();
  els.quiz.classList.add("hidden");
  els.result.classList.add("hidden");
  els.emptyState.classList.remove("hidden");
  closeResetDialog();
  updateStats();
  updateAvailable();
  els.protocolMessage.textContent = "正在清除本地与云端学习记录…";
  const cloudCleared = await window.wordloomSyncClearProgress?.();
  els.protocolMessage.textContent = cloudCleared === false
    ? "本地学习记录已清除，但云端同步失败；请联网后点击右下角同步状态重试。"
    : "学习记录已清除；词库内容仍然保留。";
}

function updateStats() {
  const attempts = progress.sessions.reduce((sum, item) => sum + (item.total || 0), 0);
  const hits = progress.sessions.reduce((sum, item) => sum + (item.correct || 0), 0);
  const now = Date.now();
  const states = Object.values(progress.words).filter((state) => !state?.mergedInto);
  const due = states.filter((item) => !item.mastered && item.nextReview && item.nextReview <= now);
  const overdue = due.filter((item) => now - item.nextReview >= 864e5);
  const learning = states.filter((item) => !item.mastered && item.attempts > 0);
  const mastered = states.filter((item) => item.mastered);
  const upcoming = states
    .filter((item) => !item.mastered && item.nextReview && item.nextReview > now)
    .sort((a, b) => a.nextReview - b.nextReview)[0];
  const nextTask = due.sort((a, b) => a.nextReview - b.nextReview)[0] || upcoming;
  const todaySessions = progress.sessions.filter((item) => item.date === dayKey());
  els.todayDone.textContent = todaySessions.reduce((sum, item) => sum + item.total, 0);
  els.accuracy.textContent = attempts ? `${Math.round((hits / attempts) * 100)}%` : "—";
  els.reviewCount.textContent = due.length;
  els.overdueCount.textContent = overdue.length;
  els.learningCount.textContent = learning.length;
  els.masteredCount.textContent = mastered.length;
  els.nextReviewTime.textContent = due.length ? "现在" : nextTask ? relativeTime(nextTask.nextReview) : "—";
  els.nextReviewStage.textContent = nextTask ? stageLabel(nextTask) : "暂无计划";
  els.protocolMessage.textContent = overdue.length
    ? `有 ${overdue.length} 个复习任务已逾期。系统建议先完成到期复习，再学习新词。`
    : due.length
      ? `有 ${due.length} 个单词已经到达最佳复习时间。`
      : upcoming
        ? `当前没有到期任务，下一次复习将在${relativeTime(upcoming.nextReview)}开始。`
        : "今天没有到期复习任务。你可以学习一组新词，或进入错词本进行巩固。";
  renderCheckin();
  renderIntegratedLearningPlan();
}

function renderCheckin() {
  const dailyTotals = new Map();
  const dailyDetails = new Map();
  progress.sessions.forEach((item) => {
    dailyTotals.set(item.date, (dailyTotals.get(item.date) || 0) + (item.total || 0));
    const details = dailyDetails.get(item.date) || { newCount: 0, reviewCount: 0, wrongCount: 0, correct: 0, attempts: 0, seconds: 0 };
    details.newCount += item.newCount ?? 0;
    details.reviewCount += item.reviewCount ?? Math.max(0, (item.total || 0) - (item.newCount || 0));
    details.wrongCount += item.wrongCount ?? item.mistakes ?? 0;
    details.correct += item.correct || 0;
    details.attempts += item.total || 0;
    details.seconds += item.seconds || 0;
    dailyDetails.set(item.date, details);
  });
  const todayTotal = dailyTotals.get(dayKey()) || 0;
  let streak = 0;
  const cursor = new Date();
  if ((dailyTotals.get(dayKey(cursor)) || 0) < DAILY_CHECKIN_GOAL) cursor.setDate(cursor.getDate() - 1);
  while ((dailyTotals.get(dayKey(cursor)) || 0) >= DAILY_CHECKIN_GOAL) {
    streak += 1;
    cursor.setDate(cursor.getDate() - 1);
  }
  els.checkinStreak.textContent = `${streak} 天`;
  els.checkinTotal.textContent = [...dailyTotals.values()].reduce((sum, value) => sum + value, 0);
  els.checkinToday.textContent = `${Math.min(todayTotal, DAILY_CHECKIN_GOAL)} / ${DAILY_CHECKIN_GOAL}`;
  const rows = Array.from({ length: 7 }, (_, index) => {
    const date = new Date();
    date.setDate(date.getDate() - (6 - index));
    const total = dailyTotals.get(dayKey(date)) || 0;
    const details = dailyDetails.get(dayKey(date)) || { newCount: 0, reviewCount: 0, wrongCount: 0, correct: 0, attempts: 0, seconds: 0 };
    const complete = total >= DAILY_CHECKIN_GOAL;
    return `<tr class="${complete ? "complete" : ""}"><td>${date.getMonth() + 1}/${date.getDate()}</td><td>${details.newCount}</td><td>${details.reviewCount}</td><td>${details.wrongCount}</td><td>${details.attempts ? `${Math.round((details.correct / details.attempts) * 100)}%` : "—"}</td><td>${Math.round(details.seconds / 60)} 分钟</td><td>${complete ? "已完成" : "待完成"}</td></tr>`;
  }).join("");
  els.checkinHistory.innerHTML = `<table><thead><tr><th>日期</th><th>新词</th><th>复习</th><th>错词</th><th>独立正确率</th><th>学习用时</th><th>今日任务</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function updateEmptyStateForAvailability(count) {
  if (!els.quiz.classList.contains("hidden") || !els.result.classList.contains("hidden")) return;
  if (source === "wrong" && count === 0) {
    els.emptyStateTitle.textContent = "目前没有错词";
    els.emptyStateCopy.innerHTML = "<p>继续保持，也可以开始学习一组新词。</p>";
    return;
  }
  if ((source === "smart" || source === "review") && count === 0) {
    els.emptyStateTitle.textContent = "暂无今日任务";
    els.emptyStateCopy.innerHTML = "<p>今天没有到期复习任务。你可以学习一组新词，或进入错词本进行巩固。</p>";
    return;
  }
  els.emptyStateTitle.textContent = "今日任务";
  els.emptyStateCopy.innerHTML = "<p>今天建议完成：</p><ul><li>新词学习：60 个</li><li>到期复习：按系统提醒完成</li><li>错词强化：优先处理最近答错的单词</li></ul><p>先完成今日任务，再考虑额外加练。坚持比一次背很多更重要。</p>";
}

function poolForSource() {
  const start = Math.min(Number(els.wordStart.value) || 1, Number(els.wordEnd.value) || 1);
  const end = Math.max(Number(els.wordStart.value) || 1, Number(els.wordEnd.value) || 1);
  let pool = uniqueLearningWords(words.filter((item) => item.id >= start && item.id <= end));
  if (source === "all") pool = pool.filter((item) => !wordState(item.id));
  if (source === "wrong") pool = pool.filter((item) => wordState(item.id)?.wrong > 0 && !wordState(item.id)?.mastered);
  if (source === "review") {
    pool = pool
      .filter((item) => wordState(item.id)?.nextReview <= Date.now() && !wordState(item.id)?.mastered)
      .sort((a, b) => wordState(a.id).nextReview - wordState(b.id).nextReview);
  }
  return pool;
}

function smartPool(count) {
  const start = Math.min(Number(els.wordStart.value) || 1, Number(els.wordEnd.value) || 1);
  const end = Math.max(Number(els.wordStart.value) || 1, Number(els.wordEnd.value) || 1);
  const range = uniqueLearningWords(words.filter((item) => item.id >= start && item.id <= end));
  const due = range
    .filter((item) => wordState(item.id)?.nextReview <= Date.now() && !wordState(item.id)?.mastered)
    .sort((a, b) => {
      const wrongPriority = Number(wordState(b.id).wrong > 0) - Number(wordState(a.id).wrong > 0);
      return wrongPriority || wordState(a.id).nextReview - wordState(b.id).nextReview;
    });
  const fresh = range.filter((item) => !wordState(item.id));
  const chosen = [...due.slice(0, count)];
  const requestedNewLimit = Math.max(0, Number(els.smartNewLimit.value) || 0);
  const dailyCapacity = Math.max(0, DAILY_CHECKIN_GOAL - todayCompletedCount());
  const newLimit = Math.min(requestedNewLimit, Math.max(0, count - chosen.length), Math.max(0, dailyCapacity - chosen.length));
  const orderedFresh = mode === "random" ? shuffled(fresh) : fresh;
  chosen.push(...orderedFresh.slice(0, newLimit));
  return chosen.slice(0, count);
}

function updateAvailable() {
  if (!words.length) return;
  document.querySelectorAll(".mode-segment").forEach((button) => {
    button.disabled = source === "review";
  });
  const requestedCount = Math.max(1, Number(els.wordCount.value) || 1);
  const startLabels = {
    smart: "开始今日任务",
    all: "开始学习新词",
    review: "开始到期复习",
    wrong: "开始错词强化",
  };
  els.startButton.querySelector("span").textContent = startLabels[source];
  if (source === "smart") {
    const plan = smartPool(requestedCount);
    const dueWrong = plan.filter((item) => wordState(item.id)?.nextReview <= Date.now() && wordState(item.id)?.wrong > 0).length;
    const dueRegular = plan.filter((item) => wordState(item.id)?.nextReview <= Date.now() && !wordState(item.id)?.wrong).length;
    const fresh = plan.filter((item) => !wordState(item.id)).length;
    els.available.textContent = `智能计划 ${plan.length} 词：到期错词 ${dueWrong} · 其他到期 ${dueRegular} · 新词 ${fresh}`;
    els.startButton.disabled = plan.length === 0;
    els.startButton.style.opacity = plan.length === 0 ? ".45" : "1";
    updateEmptyStateForAvailability(plan.length);
    els.smartPlanPreview.classList.remove("hidden");
    els.smartNewLimitField.classList.remove("hidden");
    els.modeControls.classList.remove("field-disabled");
    els.wordCountLabel.textContent = "本组最多学习";
    els.quotaHint.textContent = "系统会优先复习，再按上限补充新词；新词填 0 可只复习";
    return;
  }
  els.smartPlanPreview.classList.add("hidden");
  els.smartNewLimitField.classList.add("hidden");
  els.modeControls.classList.toggle("field-disabled", source === "review");
  els.wordCountLabel.textContent = "本组最多学习";
  els.quotaHint.textContent = source === "review" ? "严格按照复习到期时间安排" : source === "wrong" ? "集中巩固尚未掌握的错词" : "从未学习的单词中安排本组任务";
  const count = poolForSource().length;
  const effectiveMode = source === "review" ? "sequential" : mode;
  const sessionCount = Math.min(count, requestedCount);
  els.available.textContent =
    source === "review"
      ? `严格按到期时间排序，本组练习 ${sessionCount} 个复习任务`
      : effectiveMode === "random"
      ? `当前范围有 ${count} 个词，本组随机抽取 ${sessionCount} 个`
      : `当前范围有 ${count} 个词，本组按序练习 ${sessionCount} 个`;
  els.startButton.disabled = count === 0;
  els.startButton.style.opacity = count === 0 ? ".45" : "1";
  updateEmptyStateForAvailability(count);
}

function shuffled(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function startSession() {
  const count = Math.max(1, Number(els.wordCount.value) || 1);
  if (source === "smart") session = smartPool(count);
  else {
  const pool = poolForSource();
  session = source === "review" ? pool.slice(0, count) : mode === "random" ? shuffled(pool).slice(0, count) : pool.slice(0, count);
  }
  if (!session.length) return;
  initialTotal = session.length;
  const now = Date.now();
  sessionOrigins = new Map(session.map((item) => {
    const state = wordState(item.id);
    const origin = !state
      ? "new"
      : source === "wrong" || (source === "smart" && state.wrong > 0 && state.nextReview <= now)
        ? "wrong"
        : "review";
    return [String(progressIdFor(item)), origin];
  }));
  current = 0;
  correct = 0;
  assisted = 0;
  mistakes = 0;
  sessionMisses = new Map();
  checked = false;
  usedPronunciationHint = false;
  startedAt = Date.now();
  els.emptyState.classList.add("hidden");
  els.result.classList.add("hidden");
  els.quiz.classList.remove("hidden");
  renderQuestion();
}

function renderQuestion() {
  const item = session[current];
  checked = false;
  usedPronunciationHint = false;
  els.quizProgress.textContent = `${String(current + 1).padStart(2, "0")} / ${String(session.length).padStart(2, "0")}`;
  els.progressBar.style.width = `${(current / session.length) * 100}%`;
  els.promptIndex.textContent = `当前单词 #${String(item.id).padStart(4, "0")}`;
  const cefr = window.wordCefrLevel(item);
  els.cefrBadge.textContent = cefr ? `剑桥 CEFR ${window.wordCefrLabel(item)}` : "剑桥 CEFR：未标注";
  els.cefrBadge.className = `cefr-badge${cefr ? ` level-${cefr.toLowerCase()}` : " level-unmarked"}`;
  els.cefrBadge.title = cefr ? "剑桥词典不同释义可能对应多个 CEFR 等级" : "剑桥词典当前词条未提供 CEFR 等级";
  els.stageBadge.textContent = stageLabel(wordState(item.id));
  els.cefrBadge.parentElement.classList.remove("hidden");
  els.meaning.textContent = item.meaning;
  applyRecallState("idle");
  els.speakButton.classList.remove("hidden");
  els.speakButton.classList.remove("hint-used");
  els.speakButton.classList.remove("pronunciation-missing");
  els.speakButton.classList.remove("pronunciation-ready", "pronunciation-loading", "pronunciation-playing", "pronunciation-paused");
  els.speakButton.title = "播放免费真人读音";
  // 剑桥释义与免费真人读音彼此独立预加载，避免词典成功时发音未准备好。
  window.CambridgeDictionary?.lookup(item.word).catch(() => null);
  window.prepareHumanPronunciation?.(item.word);
  els.answerInput.value = "";
  els.answerInput.disabled = false;
  els.checkButton.classList.remove("hidden");
  els.checkButton.textContent = "校验答案";
  els.feedback.className = "feedback";
  els.feedback.innerHTML = "";
  els.progressiveHint.innerHTML = "";
  els.questionNextButton.textContent = "下一个单词";
  els.nextReviewNotice.textContent = "";
  els.errorReasonPanel.querySelectorAll("button").forEach((button) => button.classList.remove("selected"));
  els.errorReasonFeedback.textContent = "";
  setElementVisible(els.errorReasonFeedback, false);
  saveActiveSession();
  els.answerInput.focus();
}

function setElementVisible(element, visible) {
  element.classList.toggle("hidden", !visible);
  element.hidden = !visible;
}

function applyRecallState(state) {
  els.quiz.dataset.recallState = state;

  const correctState = state === "correct";
  const thirdWrongState = state === "wrong_3";

  // The next/finish action shares one button and is unlocked only after recall.
  setElementVisible(els.questionNextButton, correctState);
  setElementVisible(els.nextReviewNotice, correctState);

  // Wrong-answer classification is available only after the third miss.
  setElementVisible(els.errorReasonPanel, thirdWrongState);
  setElementVisible(els.progressiveHint, state.startsWith("wrong_"));

  // Full answer and learning content live inside feedback and are created only
  // after a correct answer. Clear them for every non-correct state.
  if (!correctState) {
    els.feedback.innerHTML = "";
    els.feedback.className = "feedback recall-note";
  }
}

function normalize(value) {
  return value.trim().toLowerCase().replace(/[’]/g, "'").replace(/\s+/g, " ");
}

function isAcceptedAnswer(answer, target) {
  const normalizedTarget = normalize(target);
  const canonical = (value) => normalize(value).replace(/[-\s]+/g, "");
  return canonical(answer) === canonical(normalizedTarget)
    || SPELLING_EQUIVALENTS.get(normalizedTarget)?.some((variant) => canonical(variant) === canonical(answer));
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

function pdfStudyFeedback(item) {
  const content = study[item.id];
  const point = window.ieltsPointsFor(item, content);
  const examPoint = `<section class="answer-study-card ielts-point-card">
    <div class="answer-study-heading"><span>雅思真题考点</span><small>${escapeHtml(point.basis)}</small></div>
    <div class="ielts-point-meta"><span>${escapeHtml(point.topic)}</span><span>${escapeHtml(point.pos)}</span><span>${escapeHtml(point.level)}</span></div>
    <div class="answer-study-block"><strong>主要考法</strong><p>${escapeHtml(point.examUse)}</p></div>
    <div class="answer-study-block"><strong>答题注意</strong><p>${escapeHtml(point.caution)} ${escapeHtml(point.family)}</p></div>
  </section>`;
  if (!content) {
    return `${examPoint}<section class="answer-study-card answer-study-empty">
      <div class="answer-study-heading"><span>雅思词汇书学习内容</span><small>暂无匹配内容</small></div>
      <p>该单词暂未从雅思词汇书中匹配到清晰的学习内容。</p>
    </section>`;
  }
  if (content.type === "related") {
    return `${examPoint}<section class="answer-study-card">
      <div class="answer-study-heading"><span>雅思词汇书关联内容</span><small>第 ${content.pdfPage} 页</small></div>
      <p>该词作为 <b>${escapeHtml(content.parent)}</b> 的派生词或相关词出现。</p>
      <button type="button" class="study-speak-button" data-speak-text="${escapeHtml(content.parent)}"><span class="ui-icon icon-play" aria-hidden="true"></span>朗读关联词</button>
    </section>`;
  }
  const examples = content.examples.length
    ? `<div class="answer-study-block"><strong>例句</strong>${content.examples.map((example) => `
      <div class="answer-study-example"><p>${escapeHtml(example)}</p></div>`).join("")}</div>`
    : '<div class="answer-study-block"><strong>例句</strong><p>该词条未提取到清晰英文例句。</p></div>';
  const related = content.related.length
    ? `<div class="answer-study-block"><strong>派生／相关词</strong><div class="answer-study-related">${content.related.map((word) =>
      `<button type="button" class="study-related-word" data-speak-text="${escapeHtml(word)}">${escapeHtml(word)}<span class="ui-icon icon-play" aria-hidden="true"></span></button>`
    ).join("")}</div></div>`
    : "";
  return `${examPoint}<section class="answer-study-card">
    <div class="answer-study-heading"><span>雅思词汇书学习内容</span><small>第 ${content.pdfPage} 页</small></div>
    <button type="button" class="study-speak-button" data-speak-text="${escapeHtml(item.word)}"><span class="ui-icon icon-play" aria-hidden="true"></span>朗读单词</button>
    ${examples}${related}
  </section>`;
}

function completeStudyFeedback(item) {
  const content = study[item.id];
  const point = window.ieltsPointsFor(item, content);
  const examples = item.example
    ? item.example
    : content?.examples?.length
      ? content.examples.join("；")
      : "暂无匹配例句，可通过剑桥词典继续查询。";
  const collocations = item.collocation || content?.related?.join("、") || point.family || "暂无匹配搭配。";
  const synonyms = item.synonyms || content?.related?.join("、") || "暂无匹配同义替换。";
  return `<section class="complete-study-card">
    <div class="complete-study-heading"><span>单词学习内容</span><small>答对后解锁</small></div>
    <dl>
      <div><dt>正确单词</dt><dd class="correct-word">${escapeHtml(item.word)}</dd></div>
      <div><dt>中文释义</dt><dd>${escapeHtml(item.meaning)}<div class="cambridge-feedback-loading" data-cambridge-meaning="${escapeHtml(item.word)}">正在加载剑桥英文解释…</div></dd></div>
      <div><dt>词性</dt><dd>${escapeHtml(point.pos || "未标注")}</dd></div>
      <div><dt>剑桥等级</dt><dd>${escapeHtml(window.wordCefrLabel(item))}</dd></div>
      <div><dt>常用搭配</dt><dd>${escapeHtml(collocations)}</dd></div>
      <div><dt>例句</dt><dd>${escapeHtml(examples)}<div class="cambridge-feedback-loading" data-cambridge-examples="${escapeHtml(item.word)}">正在加载剑桥例句…</div></dd></div>
      <div><dt>同义替换</dt><dd>${escapeHtml(synonyms)}</dd></div>
    </dl>
  </section>`;
}

function cambridgeDefinitionsMarkup(data) {
  const senses = (data.senses || []).slice(0, 2);
  if (!senses.length) return '<span>暂无可用的剑桥英文解释。</span>';
  return `<b>剑桥英文解释</b>${senses.map((sense) => `<div class="cambridge-definition-line"><small>${escapeHtml([sense.part, sense.level].filter(Boolean).join(" · "))}</small><p>${escapeHtml(sense.definition)}</p></div>`).join("")}`;
}

function cambridgeExamplesMarkup(data) {
  const examples = (data.examples || []).slice(0, 2);
  if (!examples.length) return '<span>暂无可用的剑桥例句。</span>';
  return `<b>剑桥例句</b>${examples.map((example) => `<div class="cambridge-example-line"><p>${escapeHtml(example.english)}</p><small>${escapeHtml(example.chinese)}</small></div>`).join("")}`;
}

async function loadCambridgeStudyFeedback(word) {
  const matching = (selector) => [...els.feedback.querySelectorAll(selector)]
    .filter((element) => element.dataset.cambridgeMeaning === word || element.dataset.cambridgeExamples === word);
  const meaningSlots = matching("[data-cambridge-meaning]");
  const exampleSlots = matching("[data-cambridge-examples]");
  if (!meaningSlots.length && !exampleSlots.length) return;
  try {
    const data = await window.CambridgeDictionary.lookup(word);
    meaningSlots.forEach((slot) => { slot.innerHTML = cambridgeDefinitionsMarkup(data); });
    exampleSlots.forEach((slot) => { slot.innerHTML = cambridgeExamplesMarkup(data); });
  } catch {
    meaningSlots.forEach((slot) => { slot.textContent = "剑桥英文解释暂不可用。"; });
    exampleSlots.forEach((slot) => { slot.textContent = "剑桥例句暂不可用。"; });
  }
}

function progressiveHintFor(item, misses) {
  const letters = [...item.word].filter((character) => /[a-z]/i.test(character));
  const count = letters.length;
  if (misses === 1) return `<strong>还不对，再想一想。</strong><span>提示：这个单词共有 ${count} 个字母。</span>`;
  if (misses === 2) return `<strong>还是不对，注意词性和拼写。</strong><span>提示：首字母是 “${escapeHtml(letters[0] || item.word[0])}”，共有 ${count} 个字母。</span>`;
  return `<strong>这个单词还没有真正记住，请根据提示再默写一次。</strong><span>提示：首字母是 “${escapeHtml(letters[0] || item.word[0])}”，词尾是 “${escapeHtml(letters.at(-1) || item.word.at(-1))}”，共有 ${count} 个字母。</span>`;
}

function scheduleReview(item, isCorrect, deferRelearning = false, wasAssisted = false) {
  const state = wordState(item.id) || { attempts: 0, correct: 0, wrong: 0, stage: -1, mastered: false, lapses: 0, relearning: false, recovery: false, assistedReview: false };
  state.attempts += 1;
  if (isCorrect && wasAssisted) {
    state.assisted = (state.assisted || 0) + 1;
    state.assistedReview = true;
    state.mastered = false;
    state.intervalMs = REVIEW_INTERVALS[0];
    state.nextReview = Date.now() + state.intervalMs;
  } else if (isCorrect) {
    state.correct += 1;
    state.assistedReview = false;
    if (state.relearning) {
      state.relearning = false;
      state.recovery = true;
      state.stage = state.resumeStage ?? 0;
      state.intervalMs = REVIEW_INTERVALS[0];
      state.nextReview = Date.now() + state.intervalMs;
    } else if (state.recovery) {
      state.recovery = false;
      if (state.stage >= REVIEW_INTERVALS.length - 1) {
        state.mastered = true;
        state.nextReview = null;
      } else {
        state.stage += 1;
        state.intervalMs = adaptiveInterval(state, state.stage);
        state.nextReview = Date.now() + state.intervalMs;
      }
    } else if (state.stage >= REVIEW_INTERVALS.length - 1) {
      state.mastered = true;
      state.nextReview = null;
    } else {
      state.stage += 1;
      state.intervalMs = adaptiveInterval(state, state.stage);
      state.nextReview = Date.now() + state.intervalMs;
    }
  } else {
    state.wrong += 1;
    state.lapses = (state.lapses || 0) + 1;
    state.lastWrongAt = Date.now();
    state.assistedReview = false;
    state.resumeStage = Math.max(0, Math.floor(Math.max(0, state.stage) / 2));
    state.relearning = true;
    state.recovery = false;
    state.mastered = false;
    state.intervalMs = deferRelearning ? REVIEW_INTERVALS[0] : 0;
    state.nextReview = Date.now() + state.intervalMs;
  }
  state.lastAttempt = Date.now();
  progress.words[progressIdFor(item)] = state;
  saveProgress();
  return state;
}

function checkAnswer(event) {
  event.preventDefault();
  if (checked) {
    nextQuestion();
    return;
  }
  const item = session[current];
  const answer = normalize(els.answerInput.value);
  if (!answer) {
    applyRecallState("empty");
    els.feedback.textContent = "请先输入英文单词。";
    els.feedback.className = "feedback recall-note";
    els.answerInput.focus();
    return;
  }
  const isCorrect = isAcceptedAnswer(answer, item.word);
  const usedSpellingVariant = isCorrect && answer !== normalize(item.word);
  if (isCorrect) {
    checked = true;
    applyRecallState("correct");
    const itemKey = String(progressIdFor(item));
    const misses = sessionMisses.get(itemKey) || 0;
    const recallAssisted = misses > 0;
    if (recallAssisted) {
      assisted += 1;
      els.feedback.innerHTML = `<div class="answer-verdict">回答正确！现在可以查看这个单词的完整内容，并进入下一个单词。${usedSpellingVariant ? `（接受拼写变体：${escapeHtml(els.answerInput.value.trim())}）` : ""}</div>${completeStudyFeedback(item)}`;
      els.feedback.className = "feedback correct";
    } else {
      correct += 1;
      els.feedback.innerHTML = `<div class="answer-verdict">${current === session.length - 1 ? "回答正确！本组单词已经全部完成。" : "回答正确！现在可以查看这个单词的完整内容，并进入下一个单词。"}${usedSpellingVariant ? `（接受拼写变体：${escapeHtml(els.answerInput.value.trim())}）` : ""}</div>${completeStudyFeedback(item)}`;
      els.feedback.className = "feedback correct";
    }
    loadCambridgeStudyFeedback(item.word);
    els.answerInput.disabled = true;
    els.checkButton.classList.add("hidden");
    els.questionNextButton.textContent = current === session.length - 1 ? "完成本组练习" : "下一个单词";
    els.speakButton.classList.remove("hidden");
    const state = scheduleReview(item, true, false, recallAssisted);
    els.nextReviewNotice.textContent = state.mastered
      ? "已完成长期复习周期，进入长期掌握。"
      : recallAssisted
        ? "本题最终答对，但有错误尝试；已加入错词强化，并将在 10 分钟后再次复习。"
        : `下一阶段：${stageLabel(state)}，${relativeTime(state.nextReview)}到期。`;
    els.progressBar.style.width = `${((current + 1) / session.length) * 100}%`;
    saveActiveSession(current + 1);
    requestAnimationFrame(() => els.questionNextButton.focus());
  } else {
    mistakes += 1;
    const itemKey = String(progressIdFor(item));
    const misses = (sessionMisses.get(itemKey) || 0) + 1;
    sessionMisses.set(itemKey, misses);
    scheduleReview(item, false);
    applyRecallState(misses >= 3 ? "wrong_3" : `wrong_${misses}`);
    els.progressiveHint.innerHTML = progressiveHintFor(item, misses);
    els.answerInput.value = "";
    els.checkButton.textContent = "再次校验";
    saveActiveSession(current);
    requestAnimationFrame(() => els.answerInput.focus());
  }
}

function selectErrorReason(event) {
  const button = event.target.closest("[data-error-reason]");
  const item = session[current];
  if (!button || !item) return;
  const state = wordState(item.id);
  if (!state) return;
  const misses = sessionMisses.get(String(progressIdFor(item))) || 0;
  const attemptKey = `${startedAt}:${progressIdFor(item)}:${misses}`;
  const previousReason = state.lastErrorReasonAttemptKey === attemptKey ? state.lastErrorReason : null;
  state.errorReasons = state.errorReasons && typeof state.errorReasons === "object" ? state.errorReasons : {};
  if (previousReason && previousReason !== button.dataset.errorReason) {
    state.errorReasons[previousReason] = Math.max(0, (state.errorReasons[previousReason] || 0) - 1);
  }
  if (previousReason !== button.dataset.errorReason) {
    state.errorReasons[button.dataset.errorReason] = (state.errorReasons[button.dataset.errorReason] || 0) + 1;
  }
  state.lastErrorReason = button.dataset.errorReason;
  state.lastErrorReasonAttemptKey = attemptKey;
  state.lastErrorReasonAt = Date.now();
  state.errorReasonHistory = Array.isArray(state.errorReasonHistory) ? state.errorReasonHistory : [];
  state.errorReasonHistory = state.errorReasonHistory.filter((entry) => entry?.attemptKey !== attemptKey);
  state.errorReasonHistory.push({ reason: button.dataset.errorReason, at: Date.now(), attemptKey });
  state.errorReasonHistory = state.errorReasonHistory.slice(-50);
  state.lastWrongAt = state.lastWrongAt || Date.now();
  state.mastered = false;
  state.relearning = true;
  state.nextReview = Math.min(state.nextReview || Infinity, Date.now() + REVIEW_INTERVALS[0]);
  els.errorReasonPanel.querySelectorAll("button").forEach((itemButton) => itemButton.classList.toggle("selected", itemButton === button));
  els.errorReasonFeedback.innerHTML = `已记录错误原因：<strong>${escapeHtml(button.dataset.errorReason)}</strong><br>这个单词会进入错词强化，后续优先复习。`;
  setElementVisible(els.errorReasonFeedback, true);
  saveProgress();
}

function nextQuestion() {
  current += 1;
  if (current >= session.length) {
    finishSession();
  } else {
    renderQuestion();
  }
}

function finishSession() {
  const seconds = Math.round((Date.now() - startedAt) / 1000);
  clearActiveSession();
  const sourceCounts = session.slice(0, initialTotal).reduce((counts, item) => {
    const origin = sessionOrigins.get(String(progressIdFor(item))) || "review";
    if (origin === "new") counts.newCount += 1;
    else if (origin === "wrong") counts.wrongCount += 1;
    else counts.reviewCount += 1;
    return counts;
  }, { newCount: 0, reviewCount: 0, wrongCount: 0 });
  progress.sessions.push({ id: crypto.randomUUID?.() || `${Date.now()}-${Math.random()}`, date: dayKey(), total: initialTotal, correct, assisted, mistakes, seconds, source, ...sourceCounts });
  progress.sessions = progress.sessions.slice(-100);
  saveProgress();
  els.quiz.classList.add("hidden");
  els.result.classList.remove("hidden");
  els.resultScore.textContent = `${initialTotal ? Math.round((correct / initialTotal) * 100) : 0}%`;
  els.resultCorrect.textContent = correct;
  els.resultAssisted.textContent = assisted;
  els.resultWrong.textContent = mistakes;
  els.resultTime.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  const accuracy = initialTotal ? correct / initialTotal : 0;
  els.resultAdvice.textContent =
    mistakes === 0 && assisted === 0
      ? "本组全部通过。建议结束本轮，等待系统安排下一次间隔复习。"
      : mistakes === 0 && assisted > 0
        ? "本组已完成。曾答错的单词已保留在短间隔复习计划中。"
      : accuracy >= 0.8
        ? "整体记忆稳定。错词已进入短间隔重学，下次优先完成到期复习。"
        : "本组提取较吃力。建议暂不增加新词，下一组使用智能计划继续巩固。";
}

function downloadAnkiCsv(rows, filename) {
  const csv = rows.map((row) => row.map((value) => `"${String(value ?? "").replace(/"/g, '""')}"`).join(",")).join("\r\n");
  const blob = new Blob([`\uFEFF${csv}`], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

function exportAnkiCards() {
  const rows = [
    ["Front", "Back", "Tags"],
    ...words.map((item) => [
      item.word,
      `${item.meaning}<br><br>${item.example || ""}`,
      `ielts ${String(window.wordCefrLevel(item) || "unmarked").toLowerCase()}`,
    ]),
  ];
  downloadAnkiCsv(rows, `ielts-wordloom-anki-${dayKey()}.csv`);
  els.dailyWorkloadSummary.textContent = `已导出 ${words.length} 张基础卡片（本地释义与例句）。导入 Anki 时选择字段：Front、Back、Tags。`;
}

function exportCambridgeAnkiCards() {
  const cached = window.CambridgeDictionary?.cachedEntries?.() || [];
  const wordMap = new Map(words.map((item) => [String(item.word || "").trim().toLowerCase(), item]));
  const entries = cached.map((entry) => ({ ...entry, item: wordMap.get(String(entry.word || "").trim().toLowerCase()) }))
    .filter((entry) => entry.item && entry.data?.senses?.length);
  if (!entries.length) {
    els.dailyWorkloadSummary.textContent = "暂未找到可导出的剑桥卡片。请先在词库或学习页打开需要导出的单词，待剑桥内容加载完成后再导出。";
    return;
  }
  const rows = [
    ["Front", "Back", "Tags"],
    ...entries.map(({ item, data }) => {
      const pronunciation = (data.pronunciations || []).map((entry) => `${entry.type} ${entry.ipa || ""}`.trim()).join(" · ");
      const senses = data.senses.map((sense) => `${[sense.part, sense.level].filter(Boolean).join(" · ")}<br>${sense.definition}<br>${sense.translation}`).join("<br><br>");
      const examples = (data.examples || []).map((example) => `${example.english}<br><small>${example.chinese}</small>`).join("<br><br>");
      const source = data.sourceUrl ? `<br><br><a href="${data.sourceUrl}">Cambridge Dictionary source</a>` : "";
      const back = [
        `<b>本地释义</b><br>${item.meaning}`,
        pronunciation ? `<b>Cambridge pronunciation</b><br>${pronunciation}` : "",
        `<b>Cambridge definitions</b><br>${senses}`,
        examples ? `<b>Cambridge examples</b><br>${examples}` : "",
      ].filter(Boolean).join("<br><br>") + source;
      return [item.word, back, `ielts cambridge ${String(window.wordCefrLevel(item) || "unmarked").toLowerCase()}`];
    }),
  ];
  downloadAnkiCsv(rows, `ielts-wordloom-cambridge-anki-${dayKey()}.csv`);
  els.dailyWorkloadSummary.textContent = `已导出 ${entries.length} 张已加载的剑桥卡片。内容来自当前设备的词典缓存，未加载的词条不会包含在内。`;
}

function selectSource(nextSource, startImmediately = false) {
  source = nextSource;
  document.querySelectorAll(".segment").forEach((item) => item.classList.toggle("active", item.dataset.source === nextSource));
  updateAvailable();
  if (startImmediately && !els.startButton.disabled) startSession();
  else document.querySelector(".setup-panel")?.scrollIntoView({ behavior: "smooth", block: "start" });
}

function returnToHome() {
  els.quiz.classList.add("hidden");
  els.result.classList.add("hidden");
  els.emptyState.classList.remove("hidden");
  updateAvailable();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function speakCurrent() {
  if (!session[current]) return;
  const played = await speakWord(session[current].word, els.speakButton);
  if (!played) return;
  if (!checked) {
    usedPronunciationHint = true;
    els.speakButton.classList.add("hint-used");
    els.speakButton.title = "已播放免费真人读音；不会影响本次正确率";
  }
}

function enhanceNumberInputs(inputs) {
  inputs.forEach((input) => {
    input.dataset.defaultValue = input.value;
    input.classList.add("number-input");
    input.addEventListener("focus", () => {
      input.dataset.replaceReady = "true";
      requestAnimationFrame(() => input.select());
    });
    input.addEventListener("beforeinput", (event) => {
      if (input.dataset.replaceReady === "true" && event.inputType.startsWith("insert")) {
        input.value = "";
        input.dataset.replaceReady = "false";
      }
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        input.blur();
        return;
      }
      if (input.dataset.replaceReady === "true" && (event.key === "Backspace" || event.key === "Delete")) {
        event.preventDefault();
        input.value = "";
        input.dataset.replaceReady = "false";
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    input.addEventListener("click", () => {
      if (input.dataset.replaceReady === "true") input.select();
    });
    input.addEventListener("blur", () => {
      input.dataset.replaceReady = "false";
      const min = input.min === "" ? -Infinity : Number(input.min);
      const max = input.max === "" ? Infinity : Number(input.max);
      const value = input.value === "" ? Number(input.dataset.defaultValue) : Number(input.value);
      input.value = Math.min(max, Math.max(min, Number.isFinite(value) ? value : Number(input.dataset.defaultValue)));
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    input.addEventListener("wheel", (event) => {
      if (document.activeElement === input) {
        event.preventDefault();
        input.blur();
      }
    }, { passive: false });
  });
}

document.querySelectorAll(".segment").forEach((button) => {
  button.addEventListener("click", () => {
    document.querySelectorAll(".segment").forEach((item) => item.classList.remove("active"));
    button.classList.add("active");
    source = button.dataset.source;
    updateAvailable();
  });
});

document.querySelectorAll(".mode-segment").forEach((button) => {
  button.addEventListener("click", () => {
    document.querySelectorAll(".mode-segment").forEach((item) => item.classList.remove("active"));
    button.classList.add("active");
    mode = button.dataset.mode;
    updateAvailable();
  });
});

[els.wordStart, els.wordEnd].forEach((input) => input.addEventListener("input", updateAvailable));
els.wordCount.addEventListener("input", updateAvailable);
els.smartNewLimit.addEventListener("input", updateAvailable);
enhanceNumberInputs([els.wordStart, els.wordEnd, els.wordCount, els.smartNewLimit]);
els.startButton.addEventListener("click", startSession);
els.restartButton.addEventListener("click", startSession);
els.quickWrongButton.addEventListener("click", () => selectSource("wrong"));
els.resultWrongButton.addEventListener("click", () => selectSource("wrong", true));
els.returnHomeButton.addEventListener("click", returnToHome);
els.exportAnkiButton?.addEventListener("click", exportAnkiCards);
els.exportCambridgeAnkiButton?.addEventListener("click", exportCambridgeAnkiCards);
els.answerForm.addEventListener("submit", checkAnswer);
els.questionNextButton.addEventListener("click", nextQuestion);
els.speakButton.addEventListener("click", speakCurrent);
els.errorReasonPanel.addEventListener("click", selectErrorReason);
els.quickDictionaryForm.addEventListener("submit", openQuickDictionary);
els.closeDictionary.addEventListener("click", closeCambridgeDictionary);
els.dictionaryDialog.addEventListener("click", (event) => {
  if (event.target === els.dictionaryDialog) closeCambridgeDictionary();
});
els.feedback.addEventListener("click", (event) => {
  const button = event.target.closest("[data-speak-text]");
  if (button) speakText(button.dataset.speakText, button);
});
els.resetProgress.addEventListener("click", openResetDialog);
els.cancelReset.addEventListener("click", closeResetDialog);
els.resetConfirmInput.addEventListener("input", () => {
  els.confirmReset.disabled = els.resetConfirmInput.value.trim() !== "清除";
});
els.resetDialogForm.addEventListener("submit", clearLearningRecords);
els.resetDialog.addEventListener("click", (event) => {
  if (event.target === els.resetDialog) closeResetDialog();
});

updateCurrentDateTime();

const deletedIds = deletedWordIds();
const completeWords = [...(window.WORDS || []), ...customWords()];
rebuildCanonicalProgressIds(completeWords);
consolidateDuplicateProgress(completeWords);
words = completeWords.filter((item) => !deletedIds.has(item.id));
if (words.length) {
  els.wordEnd.max = Math.max(...completeWords.map((item) => item.id));
  els.wordStart.max = els.wordEnd.max;
  updateAvailable();
  updateStats();
  restoreActiveSession();
} else {
  els.emptyStateTitle.textContent = "暂无单词";
  els.emptyStateCopy.innerHTML = "<p>当前词库为空。你可以先新增单词，或导入一份雅思词汇表开始学习。</p>";
  els.available.textContent = (window.WORDS || []).length
    ? "当前没有可学习单词，请前往词库中心检查已删除单词。"
    : "词库读取失败，请确认 words.js 与网页在同一文件夹。";
}

window.addEventListener("storage", (event) => {
  if (event.key === STORAGE_KEY) {
    progress = loadProgress();
    updateStats();
    updateAvailable();
    return;
  }
  if (event.key === DELETED_WORDS_KEY || event.key === CUSTOM_WORDS_KEY) window.location.reload();
});

window.setInterval(() => {
  updateCurrentDateTime();
  updateStats();
  updateAvailable();
}, 60e3);

window.setInterval(updateCurrentDateTime, 1e3);
