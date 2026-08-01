
(() => {
  const KEYS = {
    progress: "wordloom-progress-v1",
    deleted: "wordloom-deleted-words-v1",
    custom: "wordloom-custom-words-v1",
  };
  const META_KEY = "wordloom-cloud-meta-v1";
  const entry = document.currentScript?.dataset.entry;
  const config = window.WORDLOOM_SUPABASE || {};
  let applying = false;
  let inFlight = null;
  let retryTimer = null;
  let retryDelay = 3000;
  let dirty = false;

  function configured() {
    return /^https:\/\/.+\.supabase\.co$/i.test(config.url || "")
      && String(config.anonKey || "").length > 40
      && String(config.syncId || "").length >= 16;
  }

  function status(state, message) {
    document.documentElement.dataset.sync = state;
    let indicator = document.querySelector(".sync-status");
    if (!indicator) {
      indicator = document.createElement("button");
      indicator.type = "button";
      indicator.className = "sync-status";
      indicator.setAttribute("aria-live", "polite");
      indicator.addEventListener("click", () => syncNow());
      document.body.appendChild(indicator);
    }
    indicator.textContent = message;
    indicator.title = state === "online" ? "点击立即同步" : "点击重试云端同步";
  }

  function read(key, fallback) {
    try {
      const value = JSON.parse(localStorage.getItem(key));
      return value ?? fallback;
    } catch {
      return fallback;
    }
  }

  function meta() {
    return read(META_KEY, {});
  }

  function markChanged(key) {
    const value = meta();
    value[key] = Date.now();
    localStorage.setItem(META_KEY, JSON.stringify(value));
  }

  function mergeWordStates(localState, cloudState) {
    if (!localState) return cloudState;
    if (!cloudState) return localState;
    const latest = (localState?.lastAttempt || 0) >= (cloudState?.lastAttempt || 0) ? localState : cloudState;
    const other = latest === localState ? cloudState : localState;
    const merged = { ...other, ...latest };
    ["attempts", "correct", "wrong", "lapses", "assisted"].forEach((field) => {
      merged[field] = Math.max(Number(localState?.[field]) || 0, Number(cloudState?.[field]) || 0);
    });
    merged.lastAttempt = Math.max(Number(localState?.lastAttempt) || 0, Number(cloudState?.lastAttempt) || 0);
    merged.lastWrongAt = Math.max(Number(localState?.lastWrongAt) || 0, Number(cloudState?.lastWrongAt) || 0) || undefined;
    merged.errorReasons = {};
    const reasons = new Set([...Object.keys(cloudState?.errorReasons || {}), ...Object.keys(localState?.errorReasons || {})]);
    reasons.forEach((reason) => {
      merged.errorReasons[reason] = Math.max(Number(cloudState?.errorReasons?.[reason]) || 0, Number(localState?.errorReasons?.[reason]) || 0);
    });
    const history = [...(cloudState?.errorReasonHistory || []), ...(localState?.errorReasonHistory || [])];
    merged.errorReasonHistory = [...new Map(history.map((entry) => [`${entry?.attemptKey || ""}:${entry?.reason || ""}:${entry?.at || ""}`, entry])).values()]
      .sort((a, b) => (a?.at || 0) - (b?.at || 0))
      .slice(-50);
    const latestReasonState = (localState?.lastErrorReasonAt || 0) >= (cloudState?.lastErrorReasonAt || 0) ? localState : cloudState;
    if (latestReasonState?.lastErrorReason) {
      merged.lastErrorReason = latestReasonState.lastErrorReason;
      merged.lastErrorReasonAt = latestReasonState.lastErrorReasonAt;
      merged.lastErrorReasonAttemptKey = latestReasonState.lastErrorReasonAttemptKey;
    }
    return merged;
  }

  function mergeProgress(local, cloud) {
    const result = { ...(cloud || {}), ...(local || {}) };
    const words = { ...(cloud?.words || {}) };
    for (const [id, state] of Object.entries(local?.words || {})) {
      const existing = words[id];
      if (!existing) {
        words[id] = state;
        continue;
      }
      if (state?.mergedInto || existing?.mergedInto) {
        const target = state?.mergedInto || existing.mergedInto;
        const pendingState = state?.mergedInto ? existing : state;
        if (pendingState && !pendingState.mergedInto) words[target] = mergeWordStates(pendingState, words[target]);
        words[id] = { mergedInto: target };
        continue;
      }
      words[id] = mergeWordStates(state, existing);
    }
    const sessions = [];
    const seen = new Set();
    for (const session of [...(cloud?.sessions || []), ...(local?.sessions || [])]) {
      const marker = session?.id || JSON.stringify(session);
      if (!seen.has(marker)) {
        seen.add(marker);
        sessions.push(session);
      }
    }
    result.words = words;
    result.sessions = sessions.slice(-500);
    return result;
  }

  function mergeCustom(local, cloud) {
    const merged = new Map();
    for (const item of [...(cloud || []), ...(local || [])]) {
      if (item?.word) merged.set(item.word.trim().toLowerCase(), item);
    }
    return [...merged.values()].sort((a, b) => a.id - b.id);
  }

  function localPayload() {
    return {
      progress: read(KEYS.progress, null),
      deleted: read(KEYS.deleted, null),
      custom: read(KEYS.custom, null),
      meta: meta(),
    };
  }

  function mergePayload(local, cloud) {
    const cloudMeta = cloud?.meta || {};
    const localMeta = local?.meta || {};
    const localProgressTime = localMeta.progress || 0;
    const cloudProgressTime = cloudMeta.progress || 0;
    const latestProgressReset = Math.max(localMeta.progressReset || 0, cloudMeta.progressReset || 0);
    const localProgress = latestProgressReset && latestProgressReset >= localProgressTime ? null : local?.progress;
    const cloudProgress = latestProgressReset && latestProgressReset >= cloudProgressTime ? null : cloud?.progress;
    const progress = localProgress == null && localProgressTime > cloudProgressTime
      ? null
      : cloudProgress == null && cloudProgressTime > localProgressTime
        ? null
        : mergeProgress(localProgress, cloudProgress);
    const deleted = local?.deleted == null
      ? cloud?.deleted
      : cloud?.deleted == null
        ? local.deleted
        : (localMeta.deleted || 0) >= (cloudMeta.deleted || 0) ? local.deleted : cloud.deleted;
    return {
      progress,
      deleted,
      custom: mergeCustom(local?.custom, cloud?.custom),
      meta: {
        progress: Math.max(localMeta.progress || 0, cloudMeta.progress || 0),
        progressReset: latestProgressReset,
        deleted: Math.max(localMeta.deleted || 0, cloudMeta.deleted || 0),
        custom: Math.max(localMeta.custom || 0, cloudMeta.custom || 0),
      },
    };
  }

  function apply(payload) {
    applying = true;
    for (const [name, key] of Object.entries(KEYS)) {
      const value = payload?.[name];
      const previous = localStorage.getItem(key);
      const next = value == null ? null : JSON.stringify(value);
      if (previous !== next) {
        if (next == null) localStorage.removeItem(key);
        else localStorage.setItem(key, next);
        window.dispatchEvent(new StorageEvent("storage", { key, oldValue: previous, newValue: next }));
      }
    }
    localStorage.setItem(META_KEY, JSON.stringify(payload?.meta || {}));
    applying = false;
  }

  function headers(extra = {}) {
    const result = {
      apikey: config.anonKey,
      Authorization: `Bearer ${config.anonKey}`,
      "x-sync-id": config.syncId,
      "Content-Type": "application/json",
      ...extra,
    };
    return result;
  }

  async function request(url, options = {}) {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 12000);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      window.clearTimeout(timeout);
    }
  }

  async function cloudRead() {
    const url = `${config.url}/rest/v1/wordloom_sync?sync_id=eq.${encodeURIComponent(config.syncId)}&select=data`;
    const response = await request(url, { headers: headers() });
    if (!response.ok) throw Object.assign(new Error(`Supabase HTTP ${response.status}`), { status: response.status });
    return (await response.json())[0]?.data || {};
  }

  async function cloudWrite(data) {
    const response = await request(`${config.url}/rest/v1/wordloom_sync`, {
      method: "POST",
      headers: headers({ Prefer: "resolution=merge-duplicates,return=minimal" }),
      body: JSON.stringify({ sync_id: config.syncId, data, updated_at: new Date().toISOString() }),
    });
    if (!response.ok) throw Object.assign(new Error(`Supabase HTTP ${response.status}`), { status: response.status });
  }

  function failureMessage(error) {
    if (!navigator.onLine || error?.name === "TypeError") return "当前无法连接云端，记录已保存在本机";
    if (error?.name === "AbortError") return "云端响应较慢，记录已保存在本机";
    if ([401, 403].includes(error?.status)) return "云端同步权限失效，记录已保存在本机";
    if (error?.status === 540) return "云端项目正在恢复，记录已保存在本机";
    if (error?.status >= 500) return "云端服务暂不可用，记录已保存在本机";
    return "云端同步暂未完成，记录已保存在本机";
  }

  function scheduleSync(delay = 800) {
    window.clearTimeout(retryTimer);
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      syncNow();
    }, delay);
  }

  async function syncNow() {
    if (!configured()) {
      status("offline", "云端同步未配置");
      return false;
    }
    if (!navigator.onLine) {
      dirty = true;
      status("offline", "当前离线，记录已保存在本机");
      return false;
    }
    if (inFlight) return inFlight;
    status("syncing", "正在同步学习记录…");
    dirty = false;
    inFlight = (async () => {
      const merged = mergePayload(localPayload(), await cloudRead());
      await cloudWrite(merged);
      apply(merged);
      retryDelay = 3000;
      status("online", "同步成功，已保存最新进度 · 已同步到云端");
      return true;
    })().catch((error) => {
      dirty = true;
      status("offline", failureMessage(error));
      scheduleSync(retryDelay);
      retryDelay = Math.min(retryDelay * 2, 120000);
      return false;
    }).finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  function save(key) {
    if (applying) return;
    const name = Object.entries(KEYS).find(([, value]) => value === key)?.[0];
    if (name) markChanged(name);
    dirty = true;
    scheduleSync();
  }

  async function clearProgress() {
    if (inFlight) await inFlight;
    const value = meta();
    const changedAt = Date.now();
    value.progress = changedAt;
    value.progressReset = changedAt;
    localStorage.setItem(KEYS.progress, JSON.stringify({ protocolVersion: 3, words: {}, sessions: [] }));
    localStorage.setItem(META_KEY, JSON.stringify(value));
    return syncNow();
  }

  window.wordloomSyncSave = save;
  window.wordloomSyncClearProgress = clearProgress;
  window.wordloomSyncNow = syncNow;
  window.wordloomSyncReady = syncNow();

  Promise.resolve(window.wordloomSyncReady).finally(() => {
    if (entry) {
      const script = document.createElement("script");
      script.src = entry;
      document.body.appendChild(script);
    }
    window.addEventListener("online", () => scheduleSync(0));
    window.addEventListener("focus", () => scheduleSync(0));
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) scheduleSync(0);
    });
  });
})();
