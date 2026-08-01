
const els = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element]));
const STORAGE_KEY = "wordloom-progress-v1";
const ACTIVE_SESSION_KEY = "wordloom-active-session-v1";
const DELETED_WORDS_KEY = "wordloom-deleted-words-v1";
const CUSTOM_WORDS_KEY = "wordloom-custom-words-v1";
const CLOUD_META_KEY = "wordloom-cloud-meta-v1";
const CAMBRIDGE_CACHE_KEY = "wordloom-cambridge-dictionary-v4";
const PRONUNCIATION_CACHE_KEY = "wordloom-human-pronunciation-v4";
const STAGE_NAMES = ["10 分钟巩固", "1 天复习", "3 天复习", "7 天复习", "14 天复习", "30 天复习", "60 天复习"];
const ERROR_REASON_ADVICE = {
  "拼写错误": "重点观察字母顺序、双写字母和词尾变化，并重新默写 2-3 遍。",
  "词义混淆": "重点对比核心含义、使用场景和同义替换。",
  "完全不会": "先看中文释义、例句和使用场景，再重新默写。",
  "搭配不会": "重点记住常用搭配和例句。",
  "发音不熟": "先跟读发音，再根据中文释义重新默写。",
  "一时想不起来": "缩短复习间隔，连续几天快速默写。",
};
const PAGE_SIZE = 20;
const baseWords = window.WORDS || [];
let canonicalProgressIds = new Map();
let customWords = loadCustomWords();
let allWords = combinedWords();
const study = window.WORD_STUDY || {};
let progress = loadProgress();
rebuildCanonicalProgressIds(allWords);
consolidateDuplicateProgress(allWords);
let deletedIds = loadDeletedIds();
let words = availableWords();
let view = ["all", "wrong", "due", "deleted"].includes(new URLSearchParams(window.location.search).get("view"))
  ? new URLSearchParams(window.location.search).get("view")
  : "all";
let page = 1;
let highlightedWordId = null;

function loadProgress() {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY)) || { words: {}, sessions: [] };
    stored.words = stored.words && typeof stored.words === "object" ? stored.words : {};
    stored.sessions = Array.isArray(stored.sessions) ? stored.sessions : [];
    return stored;
  } catch {
    return { words: {}, sessions: [] };
  }
}

function loadDeletedIds() {
  try {
    const stored = JSON.parse(localStorage.getItem(DELETED_WORDS_KEY));
    return new Set(Array.isArray(stored) ? stored.map(Number) : []);
  } catch {
    return new Set();
  }
}

function loadCustomWords() {
  try {
    const stored = JSON.parse(localStorage.getItem(CUSTOM_WORDS_KEY));
    return Array.isArray(stored) ? stored : [];
  } catch {
    return [];
  }
}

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
  const pending = states.filter((state) => !state?.mastered && state?.nextReview).map((state) => Number(state.nextReview)).filter(Number.isFinite);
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
    const ids = groups.get(canonicalId) || [];
    ids.push(item.id);
    groups.set(canonicalId, ids);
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

function stableCustomId(word, items = allWords) {
  let hash = 2166136261;
  for (const character of wordIdentity(word)) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  let id = 10000 + ((hash >>> 0) % 900000);
  const occupied = new Map(items.map((item) => [item.id, wordIdentity(item.word)]));
  while (occupied.has(id) && occupied.get(id) !== wordIdentity(word)) id += 1;
  return id;
}

function combinedWords() {
  return [...baseWords, ...customWords].sort((a, b) => a.id - b.id);
}

function saveCustomWords() {
  localStorage.setItem(CUSTOM_WORDS_KEY, JSON.stringify(customWords));
  window.wordloomSyncSave?.(CUSTOM_WORDS_KEY);
}

function availableWords() {
  return allWords.filter((item) => !deletedIds.has(item.id));
}

function saveProgress() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(progress));
  window.wordloomSyncSave?.(STORAGE_KEY);
}

function saveDeletedIds() {
  localStorage.setItem(DELETED_WORDS_KEY, JSON.stringify([...deletedIds].sort((a, b) => a - b)));
  window.wordloomSyncSave?.(DELETED_WORDS_KEY);
}

function csvCell(value) {
  return `"${String(value ?? "").replace(/"/g, '""')}"`;
}

function downloadCsv(rows, filename) {
  const csv = rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
  const blob = new Blob([`\uFEFF${csv}`], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

function readStorageJson(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function downloadJson(value, filename) {
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

function exportLearningBackup() {
  const backup = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    app: "IELTS Core Vocabulary · WordLoom",
    data: {
      progress: readStorageJson(STORAGE_KEY, { protocolVersion: 3, words: {}, sessions: [] }),
      activeSession: readStorageJson(ACTIVE_SESSION_KEY, null),
      deletedWords: readStorageJson(DELETED_WORDS_KEY, []),
      customWords: readStorageJson(CUSTOM_WORDS_KEY, []),
      cloudMeta: readStorageJson(CLOUD_META_KEY, {}),
      cambridge: readStorageJson(CAMBRIDGE_CACHE_KEY, {}),
      pronunciation: readStorageJson(PRONUNCIATION_CACHE_KEY, {}),
    },
  };
  downloadJson(backup, `wordloom-learning-backup-${new Date().toISOString().slice(0, 10)}.json`);
  els.librarySummary.textContent = "已导出完整学习备份（进度、错词、复习计划、剑桥释义/例句与发音缓存）。";
}

function exportNewWords() {
  const newWords = words.filter((item) => !wordState(item.id));
  if (!newWords.length) {
    els.librarySummary.textContent = "当前没有可导出的新单词。";
    return;
  }
  const rows = [
    ["序号", "单词", "剑桥 CEFR 等级", "中文释义"],
    ...newWords.map((item) => [item.id, item.word, window.wordCefrLabel(item), item.meaning]),
  ];
  downloadCsv(rows, `wordloom-new-words-${new Date().toISOString().slice(0, 10)}.csv`);
  els.librarySummary.textContent = `已导出 ${newWords.length} 个尚未学习的新单词。`;
}

function exportLibrary() {
  const rows = [
    ["单词", "中文释义", "雅思场景", "常用搭配", "例句", "同义替换", "剑桥 CEFR 等级"],
    ...words.map((item) => [item.word, item.meaning, item.scene, item.collocation, item.example, item.synonyms, window.wordCefrLabel(item)]),
  ];
  downloadCsv(rows, `ielts-vocabulary-library-${new Date().toISOString().slice(0, 10)}.csv`);
  els.librarySummary.textContent = `已导出 ${words.length} 个可见单词。`;
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '"' && quoted && text[index + 1] === '"') {
      cell += '"';
      index += 1;
    } else if (character === '"') quoted = !quoted;
    else if (character === "," && !quoted) {
      row.push(cell);
      cell = "";
    } else if ((character === "\n" || character === "\r") && !quoted) {
      if (character === "\r" && text[index + 1] === "\n") index += 1;
      row.push(cell);
      if (row.some((value) => value.trim())) rows.push(row);
      row = [];
      cell = "";
    } else cell += character;
  }
  row.push(cell);
  if (row.some((value) => value.trim())) rows.push(row);
  return rows;
}

async function importLibraryFile(event) {
  const file = event.target.files?.[0];
  if (!file) return;
  const rows = parseCsv((await file.text()).replace(/^\uFEFF/, ""));
  const headers = (rows.shift() || []).map((value) => value.trim());
  const indexOf = (...names) => names.map((name) => headers.indexOf(name)).find((index) => index >= 0) ?? -1;
  const wordIndex = indexOf("单词", "英文单词", "word");
  const meaningIndex = indexOf("中文释义", "释义", "meaning");
  if (wordIndex < 0 || meaningIndex < 0) {
    els.librarySummary.textContent = "导入失败：表格必须包含“单词”和“中文释义”列。";
    event.target.value = "";
    return;
  }
  const fieldIndexes = {
    scene: indexOf("雅思场景"),
    collocation: indexOf("常用搭配"),
    example: indexOf("例句"),
    synonyms: indexOf("同义替换"),
  };
  const known = new Set(allWords.map((item) => item.word.toLowerCase()));
  let added = 0;
  rows.forEach((row) => {
    const word = (row[wordIndex] || "").trim().toLowerCase().replace(/\s+/g, " ");
    const meaning = (row[meaningIndex] || "").trim();
    if (!word || !meaning || known.has(word)) return;
    const id = stableCustomId(word, [...allWords, ...customWords]);
    customWords.push({
      id,
      page: null,
      word,
      meaning,
      custom: true,
      scene: fieldIndexes.scene >= 0 ? (row[fieldIndexes.scene] || "").trim() : "",
      collocation: fieldIndexes.collocation >= 0 ? (row[fieldIndexes.collocation] || "").trim() : "",
      example: fieldIndexes.example >= 0 ? (row[fieldIndexes.example] || "").trim() : "",
      synonyms: fieldIndexes.synonyms >= 0 ? (row[fieldIndexes.synonyms] || "").trim() : "",
    });
    known.add(word);
    added += 1;
  });
  saveCustomWords();
  allWords = combinedWords();
  rebuildCanonicalProgressIds(allWords);
  words = availableWords();
  els.libraryEnd.max = Math.max(...allWords.map((item) => item.id));
  els.libraryEnd.value = els.libraryEnd.max;
  event.target.value = "";
  render();
  els.librarySummary.textContent = added ? `已导入 ${added} 个新单词；重复单词已跳过。` : "未导入新单词：表格内容为空或单词均已存在。";
}

function clearLibraryFilters() {
  view = "all";
  page = 1;
  els.librarySearch.value = "";
  els.libraryStart.value = 1;
  els.libraryEnd.value = Math.max(...allWords.map((item) => item.id));
  els.wrongReasonFilter.value = "all";
  document.querySelectorAll(".library-tab").forEach((button) => button.classList.toggle("active", button.dataset.libraryView === "all"));
  render();
}

function removeFromActiveSession(id) {
  try {
    const active = JSON.parse(localStorage.getItem(ACTIVE_SESSION_KEY));
    if (active?.wordIds?.includes(id)) localStorage.removeItem(ACTIVE_SESSION_KEY);
  } catch {
    localStorage.removeItem(ACTIVE_SESSION_KEY);
  }
}

function deleteWord(id) {
  const item = allWords.find((word) => word.id === id);
  if (!item || !window.confirm(`确认隐藏单词 “${item.word}” 吗？\n\n该词将不再显示或进入学习计划，但已有学习记录会完整保留，可在“已删除单词”列表恢复。`)) return;
  deletedIds.add(id);
  saveDeletedIds();
  removeFromActiveSession(id);
  words = availableWords();
  highlightedWordId = null;
  render();
  els.librarySummary.textContent = `已隐藏单词 “${item.word}”，学习记录仍然保留。`;
}

function restoreWord(id) {
  const item = allWords.find((word) => word.id === id);
  if (!item) return;
  deletedIds.delete(id);
  saveDeletedIds();
  words = availableWords();
  render();
  els.librarySummary.textContent = `已恢复单词 “${item.word}”。`;
}

function openAddWordDialog() {
  els.addWordForm.reset();
  els.addWordMessage.textContent = "";
  els.addWordDialog.showModal();
  els.newWordText.focus();
}

function closeAddWordDialog() {
  els.addWordDialog.close();
}

function addCustomWord(event) {
  event.preventDefault();
  const word = els.newWordText.value.trim().toLowerCase().replace(/\s+/g, " ");
  const meaning = els.newWordMeaning.value.trim();
  if (!word || !meaning) return;
  if (allWords.some((item) => item.word.toLowerCase() === word)) {
    els.addWordMessage.textContent = "该单词已存在于词库中。";
    return;
  }
  const id = stableCustomId(word);
  const item = {
    id, page: null, word, meaning, custom: true,
    scene: els.newWordScene.value.trim(),
    collocation: els.newWordCollocation.value.trim(),
    example: els.newWordExample.value.trim(),
    synonyms: els.newWordSynonyms.value.trim(),
  };
  customWords.push(item);
  saveCustomWords();
  allWords = combinedWords();
  rebuildCanonicalProgressIds(allWords);
  words = availableWords();
  els.libraryEnd.max = Math.max(...allWords.map((wordItem) => wordItem.id));
  els.libraryEnd.value = els.libraryEnd.max;
  closeAddWordDialog();
  view = "all";
  document.querySelectorAll(".library-tab").forEach((button) => button.classList.toggle("active", button.dataset.libraryView === "all"));
  els.librarySearch.value = word;
  page = 1;
  render();
  els.librarySummary.textContent = `已新增单词 “${word}”，可立即进入新词学习。`;
}

function wordState(id) {
  const state = progress.words?.[progressIdFor(id)];
  if (!state) return null;
  if (typeof state.stage !== "number") state.stage = -1;
  return state;
}

function relativeTime(timestamp) {
  if (!timestamp) return "—";
  const minutes = Math.max(0, Math.ceil((timestamp - Date.now()) / 60000));
  if (minutes <= 0) return "现在";
  if (minutes < 60) return `${minutes} 分钟后`;
  const hours = Math.ceil(minutes / 60);
  if (hours < 24) return `${hours} 小时后`;
  return `${Math.ceil(hours / 24)} 天后`;
}

function stageLabel(state) {
  if (!state) return "首次学习";
  if (state.mastered) return "长期掌握";
  if (state.assistedReview) return "纠错巩固 · 10 分钟复习";
  if (state.relearning) return state.nextReview > Date.now() ? "错词重学 · 10 分钟" : "错词回炉 · 待重答";
  if (state.recovery) return "错词重学 · 10 分钟";
  if (state.stage < 0) return "首次学习";
  const interval = state.intervalMs || [10 * 60e3, 864e5, 3 * 864e5, 7 * 864e5, 14 * 864e5, 30 * 864e5, 60 * 864e5][state.stage];
  const label = interval < 3600e3 ? `${Math.max(1, Math.round(interval / 60e3))} 分钟` : interval < 864e5 ? `${Math.max(1, Math.round(interval / 3600e3))} 小时` : `${Math.max(1, Math.round(interval / 864e5))} 天`;
  return `自适应复习 · ${label}`;
}

function isDue(state) {
  return Boolean(state && !state.mastered && state.nextReview && state.nextReview <= Date.now());
}

function matchesView(item) {
  const state = wordState(item.id);
  if (view === "deleted") return deletedIds.has(item.id);
  if (view === "wrong") return state?.wrong > 0;
  if (view === "due") return isDue(state);
  return true;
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

function results() {
  const query = els.librarySearch.value.trim().toLowerCase();
  const start = Math.min(Number(els.libraryStart.value) || 1, Number(els.libraryEnd.value) || words.length);
  const end = Math.max(Number(els.libraryStart.value) || 1, Number(els.libraryEnd.value) || words.length);
  const sourceWords = view === "deleted" ? allWords : words;
  let filtered = sourceWords.filter((item) => {
    const pdfStudy = study[item.id];
    const studyText = pdfStudy ? [...pdfStudy.examples, ...pdfStudy.related, pdfStudy.parent].join(" ").toLowerCase() : "";
    const customText = [item.scene, item.collocation, item.example, item.synonyms].filter(Boolean).join(" ").toLowerCase();
    const matchesQuery = !query || item.word.toLowerCase().includes(query) || item.meaning.toLowerCase().includes(query) || studyText.includes(query) || customText.includes(query) || String(item.id) === query;
    const state = wordState(item.id);
    const reasonFilter = els.wrongReasonFilter.value;
    const reasons = errorReasonsFor(state);
    const matchesReason = view !== "wrong"
      || reasonFilter === "all"
      || (reasonFilter === "unmarked" ? reasons.length === 0 : reasons.includes(reasonFilter));
    return item.id >= start && item.id <= end && matchesQuery && matchesReason && matchesView(item);
  });
  if (view === "wrong" || view === "due") filtered = uniqueLearningWords(filtered);
  if (view === "wrong") {
    filtered.sort((a, b) => {
      const aState = wordState(a.id);
      const bState = wordState(b.id);
      if (els.wrongSort.value === "recent") return (bState.lastAttempt || 0) - (aState.lastAttempt || 0);
      if (els.wrongSort.value === "id") return a.id - b.id;
      return (bState.wrong || 0) - (aState.wrong || 0) || a.id - b.id;
    });
  } else if (view === "due") {
    filtered.sort((a, b) => wordState(a.id).nextReview - wordState(b.id).nextReview || a.id - b.id);
  }
  return filtered;
}

function detailBlock(label, value) {
  return value ? `<div class="study-block"><b>${label}</b><p>${escapeHtml(value)}</p></div>` : "";
}

function errorReasonsFor(state) {
  const reasons = Object.entries(state?.errorReasons || {})
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([reason]) => reason);
  return reasons.length || !state?.lastErrorReason ? reasons : [state.lastErrorReason];
}

function studyCell(item) {
  const content = study[item.id];
  const examples = item.example
    ? [item.example]
    : content?.examples || [];
  const collocationContent = [
    detailBlock("常用搭配", item.collocation),
    examples.length ? `<div class="study-block"><b>例句</b>${examples.map((example) => `<div class="study-example"><p>${escapeHtml(example)}</p></div>`).join("")}</div>` : "",
    `<div class="cambridge-examples-inline" data-cambridge-examples="${escapeHtml(item.word)}"><b>剑桥例句</b><span>正在加载剑桥例句…</span></div>`,
    detailBlock("同义替换", item.synonyms || content?.related?.join("、")),
  ].filter(Boolean).join("");
  let bookContent = '<span class="study-empty">暂无雅思词汇书匹配内容</span>';
  if (content) {
    bookContent = `<span class="study-source">雅思词汇书第 ${content.pdfPage} 页</span>`;
    if (content.type === "related") {
      bookContent += `<p>作为 <b>${escapeHtml(content.parent)}</b> 的派生词或相关词出现。</p>`;
    } else {
      bookContent += `<p>该单词已匹配雅思词汇书学习内容。</p>`;
    }
  }
  return `<div class="study-detail-list">
    <details class="study-details"><summary>查看搭配例句</summary><div class="study-content">${collocationContent || '<span class="study-empty">暂无搭配例句内容</span>'}</div></details>
    <details class="study-details"><summary>查看词汇书匹配</summary><div class="study-content">${bookContent}</div></details>
  </div>`;
}

function cambridgeDefinitionMarkup(data) {
  const definitions = (data.senses || []).slice(0, 2);
  if (!definitions.length) return '<span>该词暂无可用的剑桥英文解释。</span>';
  return `<b>剑桥英文解释</b>${definitions.map((sense) => `<div class="cambridge-definition-line"><small>${escapeHtml([sense.part, sense.level].filter(Boolean).join(" · "))}</small><p>${escapeHtml(sense.definition)}</p></div>`).join("")}`;
}

function cambridgeExamplesMarkup(data) {
  const examples = (data.examples || []).slice(0, 2);
  if (!examples.length) return '<b>剑桥例句</b><span>该词暂无可用的剑桥例句。</span>';
  return `<b>剑桥例句</b>${examples.map((example) => `<div class="cambridge-example-line"><p>${escapeHtml(example.english)}</p><small>${escapeHtml(example.chinese)}</small></div>`).join("")}`;
}

function setCambridgeSlots(word, markup, type) {
  const attribute = type === "definition" ? "data-cambridge-definition" : "data-cambridge-examples";
  document.querySelectorAll(`[${attribute}]`).forEach((element) => {
    if (element.getAttribute(attribute) === word) element.innerHTML = markup;
  });
}

async function loadCambridgeInline(item, force = false) {
  const word = item?.word;
  if (!word || !window.CambridgeDictionary) return;
  setCambridgeSlots(word, "<span>正在加载剑桥内容…</span>", "definition");
  setCambridgeSlots(word, "<b>剑桥例句</b><span>正在加载剑桥例句…</span>", "examples");
  try {
    const data = await window.CambridgeDictionary.lookup(word, { force });
    setCambridgeSlots(word, cambridgeDefinitionMarkup(data), "definition");
    setCambridgeSlots(word, cambridgeExamplesMarkup(data), "examples");
  } catch {
    const retry = '<span class="cambridge-inline-error">内容未通过校验；请使用右侧“打开剑桥”查看原词典。</span>';
    setCambridgeSlots(word, retry, "definition");
    setCambridgeSlots(word, `<b>剑桥例句</b>${retry}`, "examples");
  }
}

function loadVisibleCambridgeInline(items) {
  const queue = [...items];
  const worker = async () => {
    while (queue.length) await loadCambridgeInline(queue.shift());
  };
  Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker));
}

function wrongReasonCell(state) {
  const reasons = errorReasonsFor(state);
  const reasonLabel = reasons.length > 1
    ? `常见错误原因：${reasons.join(" / ")}`
    : `错误原因：${reasons[0] || "未标记"}`;
  const primaryReason = state?.lastErrorReason || reasons[0];
  const advice = ERROR_REASON_ADVICE[primaryReason] || "建议下次答错时选择错误原因，方便系统安排复习。";
  return `<div class="wrong-reason-card">
    <strong>${escapeHtml(reasonLabel)}</strong>
    <p>${escapeHtml(advice)}</p>
  </div>`;
}

function renderWrongReasonStats() {
  const wrongWords = uniqueLearningWords(words).filter((item) => wordState(item.id)?.wrong > 0);
  const reasons = Object.keys(ERROR_REASON_ADVICE);
  const counts = Object.fromEntries(reasons.map((reason) => [reason, 0]));
  let unmarked = 0;
  wrongWords.forEach((item) => {
    const marked = errorReasonsFor(wordState(item.id));
    if (!marked.length) unmarked += 1;
    marked.forEach((reason) => {
      if (reason in counts) counts[reason] += 1;
    });
  });
  els.wrongReasonStatGrid.innerHTML = wrongWords.length
    ? [["错词总数", wrongWords.length], ...reasons.map((reason) => [reason, counts[reason]]), ["未标记", unmarked]]
      .map(([label, count]) => `<div><span>${escapeHtml(label)}</span><strong>${count} 个</strong></div>`).join("")
    : "<p>暂无错词统计。完成默写并标记错误原因后，这里会自动生成分析结果。</p>";
}

function render() {
  const learningWords = uniqueLearningWords(words);
  const wrongCount = learningWords.filter((item) => wordState(item.id)?.wrong > 0).length;
  const dueCount = learningWords.filter((item) => isDue(wordState(item.id))).length;
  els.wrongLibraryCount.textContent = wrongCount;
  els.dueLibraryCount.textContent = dueCount;
  els.deletedLibraryCount.textContent = deletedIds.size;
  els.wrongSortField.classList.toggle("hidden", view !== "wrong");
  els.wrongReasonField.classList.toggle("hidden", view !== "wrong");
  els.wrongViewNote.classList.toggle("hidden", view !== "wrong");
  els.wrongReasonStats.classList.toggle("hidden", view !== "wrong");
  if (view === "wrong") renderWrongReasonStats();
  const filtered = results();
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  page = Math.min(page, pages);
  const visibleItems = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  els.wordTableBody.innerHTML = visibleItems.map((item) => {
    const state = wordState(item.id);
    const wrong = state?.wrong || 0;
    return `<tr data-word-id="${item.id}" class="${item.id === highlightedWordId ? "resume-highlight" : ""}"><td><span class="word-number">#${String(item.id).padStart(4, "0")}</span></td>
      <td><button class="word-speak" data-word="${escapeHtml(item.word)}">${escapeHtml(item.word)}<span class="ui-icon icon-play" aria-hidden="true"></span></button></td>
      <td><span class="cefr-badge ${window.wordCefrLevel(item) ? `level-${window.wordCefrLevel(item).toLowerCase()}` : "level-unmarked"}" title="剑桥词典不同释义可能对应多个 CEFR 等级">${window.wordCefrLabel(item)}</span></td>
      <td>${escapeHtml(item.meaning).replace(/\n/g, "<br>")}<div class="cambridge-definition-inline" data-cambridge-definition="${escapeHtml(item.word)}"><span>正在加载剑桥英文解释…</span></div></td>
      <td>${view === "wrong" ? wrongReasonCell(state) : ""}${studyCell(item)}</td>
      <td><span class="table-stage ${state?.mastered ? "mastered" : ""}">${stageLabel(state)}</span></td>
      <td><span class="${wrong ? "wrong-count" : "zero-count"}">${wrong}</span></td>
      <td>${state?.nextReview ? relativeTime(state.nextReview) : "—"}</td>
      <td><a class="dictionary-link compact" href="https://dictionary.cambridge.org/dictionary/english-chinese-simplified/${encodeURIComponent(item.word)}" target="_blank" rel="noopener noreferrer"><span>打开剑桥</span><i class="ui-icon icon-external" aria-hidden="true"></i></a></td>
      <td>${view === "deleted"
        ? `<button class="restore-word-button" type="button" data-restore-word="${item.id}">恢复显示</button>`
        : `<button class="delete-word-button" type="button" data-delete-word="${item.id}">删除单词</button>`}</td></tr>`;
  }).join("");
  visibleItems.slice(0, 8).forEach((item) => window.prepareHumanPronunciation?.(item.word));
  loadVisibleCambridgeInline(visibleItems);
  els.libraryEmpty.classList.toggle("hidden", filtered.length > 0);
  if (!filtered.length) {
    els.libraryEmpty.innerHTML = view === "wrong"
      ? els.wrongReasonFilter.value !== "all"
        ? "<strong>当前分类下暂无错词</strong><span>可以选择其他错误原因，或继续完成新的默写练习。</span>"
        : "<strong>目前没有错词</strong><span>继续保持，也可以开始学习一组新词。</span>"
      : view === "due"
        ? "<strong>今天没有到期复习任务</strong><span>你可以选择学习新词，或复盘之前的错词。</span>"
        : view === "deleted"
          ? "<strong>没有已隐藏单词</strong><span>当前词库中的单词均正常显示。</span>"
          : els.librarySearch.value.trim()
            ? "<strong>没有搜索结果</strong><span>没有找到符合条件的单词。请尝试更换关键词，或检查筛选条件。</span>"
            : "<strong>你的词库里还没有单词</strong><span>先添加一批雅思高频词，开始第一组默写吧。</span>";
  }
  els.librarySummary.textContent = view === "all"
    ? `找到 ${filtered.length} 个单词`
    : view === "due"
      ? `找到 ${filtered.length} 个到期复习单词，按到期时间排序`
      : view === "deleted"
        ? `找到 ${filtered.length} 个已隐藏单词；学习记录仍然保留`
      : `找到 ${filtered.length} 个默写错误单词${els.wrongReasonFilter.value === "all" ? "" : ` · 筛选：${els.wrongReasonFilter.options[els.wrongReasonFilter.selectedIndex].text}`}`;
  els.libraryPage.textContent = `第 ${page} / ${pages} 页`;
  els.libraryJumpPage.max = pages;
  els.libraryJumpPage.value = page;
  els.libraryPrev.disabled = page <= 1;
  els.libraryNext.disabled = page >= pages;
}

function jumpToPage() {
  const pages = Math.max(1, Math.ceil(results().length / PAGE_SIZE));
  page = Math.max(1, Math.min(Number(els.libraryJumpPage.value) || 1, pages));
  highlightedWordId = null;
  render();
  els.libraryCenter.scrollIntoView({ behavior: "smooth", block: "start" });
}

function resumeLastWord() {
  const candidates = words
    .filter((item) => wordState(item.id)?.lastAttempt && matchesView(item))
    .sort((a, b) => wordState(b.id).lastAttempt - wordState(a.id).lastAttempt);
  const lastWord = candidates[0];
  if (!lastWord) {
    els.resumeWord.classList.add("no-history");
    els.resumeWord.querySelector("b").textContent = "暂无学习记录";
    window.setTimeout(() => {
      els.resumeWord.classList.remove("no-history");
      els.resumeWord.querySelector("b").textContent = "跳至上次学习";
    }, 1800);
    return;
  }
  els.librarySearch.value = "";
  els.libraryStart.value = 1;
  els.libraryEnd.value = Math.max(...allWords.map((item) => item.id));
  const filtered = results();
  const index = filtered.findIndex((item) => item.id === lastWord.id);
  page = Math.floor(index / PAGE_SIZE) + 1;
  highlightedWordId = lastWord.id;
  render();
  requestAnimationFrame(() => {
    document.querySelector(`[data-word-id="${lastWord.id}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
  });
}

async function speak(word, button = null) {
  const value = String(word || "").trim();
  if (/^[a-z]+(?:[-'][a-z]+)*$/i.test(value)) return window.playHumanPronunciation(value, button);
  return false;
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

document.querySelectorAll(".library-tab").forEach((button) => button.addEventListener("click", () => {
  document.querySelectorAll(".library-tab").forEach((item) => item.classList.remove("active"));
  button.classList.add("active");
  view = button.dataset.libraryView;
  page = 1;
  render();
}));
[els.librarySearch, els.libraryStart, els.libraryEnd].forEach((input) => input.addEventListener("input", () => { page = 1; render(); }));
enhanceNumberInputs([els.libraryStart, els.libraryEnd, els.libraryJumpPage]);
els.wrongSort.addEventListener("change", () => { page = 1; render(); });
els.wrongReasonFilter.addEventListener("change", () => { page = 1; render(); });
els.libraryPrev.addEventListener("click", () => { page -= 1; render(); });
els.libraryNext.addEventListener("click", () => { page += 1; render(); });
els.libraryJumpButton.addEventListener("click", jumpToPage);
els.libraryJumpPage.addEventListener("keydown", (event) => {
  if (event.key === "Enter") jumpToPage();
});
els.resumeWord.addEventListener("click", resumeLastWord);
els.exportNewWords.addEventListener("click", exportNewWords);
els.exportLibrary.addEventListener("click", exportLibrary);
els.exportLearningBackup.addEventListener("click", exportLearningBackup);
els.importLibrary.addEventListener("click", () => els.importLibraryFile.click());
els.importLibraryFile.addEventListener("change", importLibraryFile);
els.clearLibraryFilters.addEventListener("click", clearLibraryFilters);
els.openAddWord.addEventListener("click", openAddWordDialog);
els.cancelAddWord.addEventListener("click", closeAddWordDialog);
els.addWordForm.addEventListener("submit", addCustomWord);
els.addWordDialog.addEventListener("click", (event) => {
  if (event.target === els.addWordDialog) closeAddWordDialog();
});
els.wordTableBody.addEventListener("click", (event) => {
  const restoreButton = event.target.closest("[data-restore-word]");
  if (restoreButton) {
    restoreWord(Number(restoreButton.dataset.restoreWord));
    return;
  }
  const deleteButton = event.target.closest("[data-delete-word]");
  if (deleteButton) {
    deleteWord(Number(deleteButton.dataset.deleteWord));
    return;
  }
  const studyButton = event.target.closest("[data-speak-text]");
  if (studyButton) {
    speak(studyButton.dataset.speakText, studyButton);
    return;
  }
  const wordButton = event.target.closest(".word-speak");
  if (wordButton) speak(wordButton.dataset.word, wordButton);
});
window.addEventListener("storage", (event) => {
  if (event.key === STORAGE_KEY) {
    progress = loadProgress();
    consolidateDuplicateProgress(allWords);
  }
  else if (event.key === DELETED_WORDS_KEY) {
    deletedIds = loadDeletedIds();
    words = availableWords();
  } else if (event.key === CUSTOM_WORDS_KEY) {
    customWords = loadCustomWords();
    allWords = combinedWords();
    rebuildCanonicalProgressIds(allWords);
    consolidateDuplicateProgress(allWords);
    words = availableWords();
    els.libraryEnd.max = Math.max(...allWords.map((item) => item.id));
  } else return;
  render();
});
els.libraryEnd.max = Math.max(...allWords.map((item) => item.id));
els.libraryEnd.value = els.libraryEnd.max;
document.querySelectorAll(".library-tab").forEach((button) => button.classList.toggle("active", button.dataset.libraryView === view));
render();

window.setInterval(render, 60e3);
