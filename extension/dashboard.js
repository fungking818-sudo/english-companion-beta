import {
  EXT_VERSION,
  LVL1_MIN_DURATION_MIN,
  getStudyDateString,
  getStudyWeekId,
  getMonthlyTicketQuota,
  isValidTimestampMmss,
  deriveEpisodeTitleFromUrl,
  deriveEpisodeId,
  countLvl1SavedSteps,
  makeCheckoutItemKey,
  getCheckoutReference,
  buildCoachSkillInstructions,
  buildEpisodeReviewPrompt,
  buildWeeklyReviewPrompt,
  parseJsonFromAiText,
  evaluateCheckoutAnswer,
  generateWeeklySummaryMarkdown,
  buildYouGlishUrl,
  buildCambridgeUrl,
  validatePlanSchema
} from './utils.js';
import { isLessonLevel, lessonSteps, localCompletedSteps, reviewSegmentWork, mediaFileKey, WATCH_READY_RATIO, watchPlayedVideo } from './lesson.js';
import { GEMINI_ORIGIN, findOrOpenTab, geminiUrl, grantBridge, loadTabScript } from './web-bridge.js';
import './appearance.js';
import { canWatchLink, openTrackedWatch } from './dashboard-watch.js';
import { mountDifficulty } from './difficulty.js';

const DAY_NAMES_VI = {
  0: 'Chủ nhật',
  1: 'Thứ 2',
  2: 'Thứ 3',
  3: 'Thứ 4',
  4: 'Thứ 5',
  5: 'Thứ 6',
  6: 'Thứ 7'
};

const ERROR_TYPE_LABELS = {
  elision: 'elision (nuốt/nối âm)',
  slang: 'slang (lóng/thành ngữ)',
  vocab: 'vocab (từ mới)',
  grammar: 'grammar (ngữ pháp)',
  speed: 'speed (nói nhanh)'
};

const DEFAULT_GEMINI_URL = 'https://gemini.google.com/app';

let appState = null;
const pageParams = new URLSearchParams(location.search);
const requestedLevel = Number(pageParams.get('level'));
const demoLocal = pageParams.get('demo') === 'local';
let selectedLevel = isLessonLevel(requestedLevel) ? requestedLevel : 1;
const renderDifficulty = mountDifficulty(document.getElementById('episode-difficulty'), level => {
  selectedLevel = level;
  renderSourceChoice();
});
const wizardPassFields = ['pass1_vietsub_done', 'pass2_engsub_done', 'pass3_nosub_done'];
let watchJob;

async function trackPlayback({ statusId, connect, valid, complete }) {
  const job = {};
  watchJob = job;
  const status = document.getElementById(statusId);
  if (status) status.textContent = 'Đang kết nối trình phát…';
  async function poll(readRatio) {
    if (watchJob !== job || !valid()) return;
    try {
      const ratio = await readRatio();
      if (watchJob !== job || !valid()) return;
      if (status) status.textContent = `Đã phát ${Math.floor(ratio * 100)}% · tự lưu khi đủ ${WATCH_READY_RATIO * 100}%.`;
      if (ratio >= WATCH_READY_RATIO) {
        await complete(ratio);
        return;
      }
      setTimeout(() => poll(readRatio), 900);
    } catch (error) {
      if (watchJob === job && status) status.textContent = error.message;
    }
  }
  try {
    const readRatio = await connect();
    await poll(readRatio);
  } catch (error) {
    if (watchJob === job && status) status.textContent = error.message;
  }
}

function trackCheckoutWatch(episode, file) {
  const { date, episode_id: episodeId, episode_url: url } = episode;
  const week = appState.weekSummary?.weekId;
  const key = `checkout:${date}:${episodeId}`;
  const wrap = document.getElementById('checkout-video-wrap');
  if (wrap.dataset.videoUrl) URL.revokeObjectURL(wrap.dataset.videoUrl);
  wrap.replaceChildren();
  return trackPlayback({
    statusId: 'checkout-watch-status',
    valid: () => appState.weekSummary?.weekId === week,
    async connect() {
      if (!file) return openTrackedWatch(url, key);
      if (await mediaFileKey(file) !== episode.local_media.key) throw new Error('Chọn đúng tệp video bạn đã học.');
      const video = document.createElement('video');
      video.controls = true;
      video.preload = 'metadata';
      video.setAttribute('aria-label', 'Video xem lại');
      wrap.dataset.videoUrl = URL.createObjectURL(file);
      video.src = wrap.dataset.videoUrl;
      wrap.replaceChildren(video);
      const coverage = watchPlayedVideo();
      coverage.configure(video, key, true);
      return () => coverage.ratio();
    },
    async complete(ratio) {
      const res = await sendMessageToBg({ type: 'SAVE_CHECKOUT_REWATCH', date, episodeId, ratio });
      if (!res?.ok) throw new Error(res?.error || 'Không ghi nhận được lượt xem lại.');
      await refreshState();
      const status = document.getElementById('checkout-watch-status');
      if (status) status.textContent = 'Đã ghi nhận xem lại tập này.';
    }
  });
}

function wizardPasses() {
  const episode = getCurrentEpisodeProgressFromState(appState);
  return wizardPassFields.map(key => Boolean(episode?.[key]));
}
let currentWizardStep = 1;
let hydratedSessionKey = null;
let episodeErrorTable = [];
let editingErrorId = null;
let noteSaveTimer = null;
let isSavingLocalDraft = false;

// Weekend checkout view controls
let weekendPreviewOverride = null; // null = auto on Sat/Sun, true/false = manual toggle
let weekendSectionView = null; // 'SAT' | 'SUN' | null (auto)
let satQuizState = {};
let sunQuizState = {};

// Active generated prompt cache in Review tab
let activeGeneratedRequest = null;
let activeGeneratedPromptText = '';
let lastCompletedRequestIdInUi = null;

function clearPendingNoteSave() {
  if (noteSaveTimer) {
    clearTimeout(noteSaveTimer);
    noteSaveTimer = null;
  }
}

function isUserTypingInTextField() {
  const el = document.activeElement;
  if (!el) return false;
  const tag = String(el.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const t = String(el.type || 'text').toLowerCase();
    return ['text', 'url', 'number', 'search'].includes(t);
  }
  return false;
}

function quizItemKey(item) {
  if (item && item.item_key) return String(item.item_key).trim();
  return makeCheckoutItemKey(item && item.date, item && (item.episode_id || item.episodeId), item && item.id);
}

function matchSavedCheckoutResultToItems(r, pool) {
  if (!r || !Array.isArray(pool) || !pool.length) return [];
  if (typeof r.item_key === 'string' && r.item_key.trim()) {
    const k = r.item_key.trim();
    const m = pool.filter((it) => quizItemKey(it) === k);
    if (m.length) return m;
  }
  const rDate = String(r.date || '').trim();
  const rEp = String(r.episode_id || r.episodeId || '').trim();
  const rId = String(r.id || r.item_id || '').trim();
  if (rDate || rEp) {
    const m = pool.filter((it) => (!rDate || it.date === rDate) && (!rEp || it.episode_id === rEp) && it.id === rId);
    return m.length === 1 ? m : [];
  }
  if (!rId) return [];
  const byKeyInId = pool.filter((it) => quizItemKey(it) === rId);
  if (byKeyInId.length === 1) return byKeyInId;
  const byId = pool.filter((it) => it.id === rId);
  return byId.length === 1 ? byId : [];
}

// ==================== MESSAGING & COMMON HELPERS ====================

function sendMessageToBg(message) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(response || { ok: false, error: 'Không nhận được phản hồi từ nền.' });
      });
    } catch (err) {
      resolve({ ok: false, error: err && err.message ? err.message : 'Lỗi kết nối extension.' });
    }
  });
}

function showFeedback(elementId, text, tone = 'ok') {
  const el = document.getElementById(elementId);
  if (!el) return;
  el.textContent = text;
  const cls = tone === 'err' ? 'feedback-err' : (tone === 'warn' ? 'feedback-warn' : 'feedback-ok');
  el.className = `feedback-msg ${cls}`;
  el.classList.remove('hidden');
}

function hideFeedback(elementId) {
  const el = document.getElementById(elementId);
  if (el) el.classList.add('hidden');
}

function setPill(elementId, text, toneClass = '') {
  const el = document.getElementById(elementId);
  if (!el) return;
  el.textContent = text;
  el.className = 'pill' + (toneClass ? ` ${toneClass}` : '');
}

function isValidHttpUrl(str) {
  if (typeof str !== 'string' || !str.trim()) return false;
  try {
    const u = new URL(str.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function openExternalUrl(url) {
  if (!isValidHttpUrl(url)) return;
  if (chrome.tabs && chrome.tabs.create) {
    chrome.tabs.create({ url });
  } else {
    window.open(url, '_blank', 'noopener');
  }
}

async function copyTextToClipboard(text) {
  const str = String(text || '');
  if (!str) return false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(str);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = str;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function downloadJsonFile(filename, dataObj) {
  const blob = new Blob([JSON.stringify(dataObj, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function getLogsArray(allLogsObj) {
  if (!allLogsObj || typeof allLogsObj !== 'object') return [];
  return Object.keys(allLogsObj)
    .sort((a, b) => a.localeCompare(b))
    .map((dateKey) => ({ date: dateKey, ...(allLogsObj[dateKey] || {}) }));
}

function countExcusedTicketsInMonth(allLogsObj, studyDateStr) {
  if (!allLogsObj || typeof allLogsObj !== 'object') return 0;
  const monthPrefix = String(studyDateStr || getStudyDateString()).slice(0, 7);
  let count = 0;
  for (const [dateKey, log] of Object.entries(allLogsObj)) {
    if (dateKey.startsWith(monthPrefix) && log && log.main_task && log.main_task.status === 'EXCUSED_TICKET') {
      count += 1;
    }
  }
  return count;
}

function switchTab(tabId) {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    const selected = btn.dataset.tab === tabId;
    btn.classList.toggle('active', selected);
    if (btn.hasAttribute('aria-pressed')) btn.setAttribute('aria-pressed', String(selected));
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === tabId);
  });
}

function getGeminiChatUrl() {
  const cfgUrl = appState && appState.aiCoachConfig && appState.aiCoachConfig.geminiChatUrl;
  return isValidHttpUrl(cfgUrl) ? cfgUrl : DEFAULT_GEMINI_URL;
}

async function openAndFillGemini(record, prompt, statusId) {
  const fresh = appState?.reviewRequests?.[record?.request_id] || record;
  if (!fresh || fresh.status !== 'PENDING' || !prompt) {
    showFeedback(statusId, 'Tạo hoặc chọn yêu cầu Review đang chờ trước.', 'warn');
    return;
  }
  const allowed = geminiUrl(getGeminiChatUrl());
  if (!allowed) {
    showFeedback(statusId, 'Hãy lưu địa chỉ chat gemini.google.com trong cấu hình Coach.', 'warn');
    return;
  }
  try {
    await grantBridge(GEMINI_ORIGIN);
    const url = new URL(allowed);
    const tab = await findOrOpenTab(url, candidate => geminiUrl(candidate) === allowed);
    await loadTabScript(tab, 'gemini-content.js', 'gemini:fill', {
      prompt,
      context: {
        requestId: fresh.request_id, requestType: fresh.request_type,
        episodeId: fresh.episode_id, weekId: fresh.week_id
      }
    }, 16);
    showFeedback(statusId, 'Đã điền prompt. Kiểm tra Skill rồi nhấn Enter trong Gemini.');
  } catch (error) {
    const msgText = String(error?.message || '');
    const hint = msgText.includes('luồng thủ công') ? msgText : `${msgText} Bạn vẫn có thể sao chép prompt và dán JSON.`;
    showFeedback(statusId, hint, 'warn');
  }
}

function renderDiffTokensInto(containerEl, diffResult) {
  if (!containerEl) return;
  containerEl.textContent = '';
  const tokens = Array.isArray(diffResult && diffResult.tokens) ? diffResult.tokens : [];
  for (const tok of tokens) {
    const span = document.createElement('span');
    if (tok.status === 'match') {
      span.className = 'diff-token diff-match';
      span.textContent = tok.word;
    } else if (tok.status === 'wrong') {
      span.className = 'diff-token diff-wrong';
      span.textContent = tok.word;
      if (tok.expected) {
        const exp = document.createElement('span');
        exp.className = 'diff-expected';
        exp.textContent = `-> ${tok.expected}`;
        span.appendChild(exp);
      }
    } else {
      span.className = 'diff-token diff-missing';
      span.textContent = tok.word;
    }
    containerEl.appendChild(span);
    containerEl.appendChild(document.createTextNode(' '));
  }
}

// ==================== HEADER & BANNERS ====================

function updateSavedStepsPill(epProgress, mainTask) {
  const counts = countLvl1SavedSteps(epProgress, mainTask);
  if (epProgress?.local_media) {
    counts.saved = localCompletedSteps(epProgress, epProgress.level);
    counts.total = lessonSteps(epProgress.level).length;
  }
  const tone = counts.saved >= counts.total ? 'pill-emerald' : (counts.saved > 0 ? 'pill-info' : '');
  setPill('hdr-saved-steps-pill', `Đã lưu: ${counts.saved}/${counts.total} bước`, tone);
}

function renderHeaderAndBanners(state) {
  const todayDate = state.todayDate || getStudyDateString();
  const dow = typeof state.dayOfWeek === 'number' ? state.dayOfWeek : 1;
  const { epProgress, matchedMain } = getCurrentEpisodeAndMainTask(state);

  setPill('hdr-date-pill', `${todayDate} • Mốc 05:00`);
  setPill(
    'hdr-day-pill',
    DAY_NAMES_VI[dow] || 'Ngày học',
    dow === 6 ? 'pill-info' : (dow === 0 ? 'pill-emerald' : '')
  );
  updateSavedStepsPill(epProgress, matchedMain);

  // Pending Plan Banner
  const pendingBanner = document.getElementById('pending-plan-banner');
  const pendingVersions = document.getElementById('pending-plan-versions');
  if (pendingBanner && pendingVersions) {
    if (state.pendingPlan && state.pendingPlan.plan_version) {
      const curVer = (state.activePlan && state.activePlan.plan_version) || '--';
      pendingVersions.textContent = `${curVer} -> ${state.pendingPlan.plan_version}`;
      pendingBanner.classList.remove('hidden');
    } else {
      pendingBanner.classList.add('hidden');
    }
  }

  // Weekend Banner
  const weekendBanner = document.getElementById('weekend-banner');
  const weekendText = document.getElementById('weekend-banner-text');
  if (weekendBanner && weekendText) {
    if (dow === 6) {
      weekendText.textContent = 'Thứ 7 Checkout tuần: Xem lại 1 lượt phim trong tuần & trả bài 100% lỗi xy:zt để mở khóa Chủ nhật nghỉ!';
      weekendBanner.className = 'banner banner-info';
      weekendBanner.classList.remove('hidden');
    } else if (dow === 0) {
      const unlocked = Boolean(state.weekSummary && state.weekSummary.sundayRestUnlocked);
      weekendText.textContent = unlocked
        ? 'Chủ nhật Nghỉ ngơi trọn vẹn! Tuần này bạn đã hoàn thành 100% Checkout.'
        : 'Chủ nhật: Trả nợ nốt các mốc lỗi xy:zt còn lại để mở khóa nghỉ ngơi.';
      weekendBanner.className = `banner ${unlocked ? 'banner-emerald' : 'banner-warn'}`;
      weekendBanner.classList.remove('hidden');
    } else {
      weekendBanner.classList.add('hidden');
    }
  }
}

// ==================== LVL 1 WIZARD & EPISODE SESSION ====================

function getCurrentEpisodeAndMainTask(state) {
  if (!state) return { epProgress: null, matchedMain: null };
  const active = state.activeSession || null;
  let epProgress = null;
  let rawMain = null;

  if (active && active.date) {
    const pinnedLog =
      (state.allLogs && state.allLogs[active.date]) ||
      (active.date === state.todayDate ? state.todayLog : null);
    if (pinnedLog) {
      if (active.episodeId && pinnedLog.episodes_by_id && pinnedLog.episodes_by_id[active.episodeId]) {
        epProgress = pinnedLog.episodes_by_id[active.episodeId];
      } else if (pinnedLog.episode_progress) {
        epProgress = pinnedLog.episode_progress;
      }
      rawMain = pinnedLog.main_task || null;
    }
  } else if (state.todayLog) {
    epProgress = state.todayLog.episode_progress || null;
    rawMain = state.todayLog.main_task || null;
  }

  const matchedMain =
    rawMain && epProgress && (!rawMain.episode_id || rawMain.episode_id === epProgress.episode_id)
      ? rawMain
      : (rawMain && !epProgress && !active ? rawMain : null);

  return { epProgress, matchedMain };
}

function getCurrentEpisodeProgressFromState(state) {
  return getCurrentEpisodeAndMainTask(state).epProgress;
}

function normalizeErrorRow(item, dateStr, idx) {
  const mmss = String(item.timestamp_mmss || item.mmss || '00:00').trim();
  const issueType = item.issue_type || item.error_type || 'elision';
  return {
    id: item.id || `err_${dateStr || 'day'}_${mmss.replace(/:/g, '')}_${idx + 1}`,
    timestamp_mmss: mmss,
    heard: String(item.heard || '').trim(),
    actual: getCheckoutReference(item),
    issue_type: issueType,
    error_type: issueType,
    note: String(item.note || '').trim()
  };
}

function readEpisodeDraftFromDom() {
  const url = (document.getElementById('ep-url-input')?.value || '').trim();
  const rawDur = Number(document.getElementById('ep-duration-input')?.value || LVL1_MIN_DURATION_MIN);
  const durationMin = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : LVL1_MIN_DURATION_MIN;
  const [pass1, pass2, pass3] = wizardPasses();
  const pass2Tool = document.getElementById('pass2-tool')?.value || 'Eng-sub gốc';
  const pass3Pct = Number(document.getElementById('pass3-comprehension')?.value ?? 70);
  const note = String(document.getElementById('ep-note-input')?.value || '');
  const active = appState && appState.activeSession;

  return {
    ...(active && active.episodeId ? { episode_id: active.episodeId } : {}),
    episode_url: url,
    episode_title: (active && active.episodeTitle) || deriveEpisodeTitleFromUrl(url),
    duration_min_self_reported: durationMin,
    verification_source: 'learner_self_reported',
    current_step: currentWizardStep,
    pass1_vietsub_done: pass1,
    pass2_engsub_done: pass2,
    pass2_tool: pass2Tool,
    pass3_nosub_done: pass3,
    pass3_comprehension_pct: pass3Pct,
    note,
    step4_saved: Boolean(note.trim()),
    error_table: episodeErrorTable.map((row) => ({ ...row }))
  };
}

function updateWizardStepUI() {
  const missing = wizardPasses().indexOf(false);
  const furthest = missing < 0 ? 4 : missing + 1;
  for (let step = 1; step <= 4; step++) {
    const pane = document.getElementById(`lvl1-step-${step}`);
    if (pane) pane.classList.toggle('hidden', step !== currentWizardStep);

    const dotBtn = document.getElementById(`btn-step-dot-${step}`);
    if (dotBtn) {
      dotBtn.disabled = step > furthest && step !== currentWizardStep;
      dotBtn.classList.toggle('active', step === currentWizardStep);
      dotBtn.setAttribute('aria-selected', step === currentWizardStep ? 'true' : 'false');
    }
  }

  const counterEl = document.getElementById('wizard-step-counter');
  if (counterEl) counterEl.textContent = `Bước ${currentWizardStep} / 4`;

  const prevBtn = document.getElementById('btn-step-prev');
  const nextBtn = document.getElementById('btn-step-next');
  if (prevBtn) prevBtn.disabled = currentWizardStep <= 1;
  if (nextBtn) {
    nextBtn.disabled = currentWizardStep >= Math.min(4, furthest);
    nextBtn.classList.toggle('hidden', currentWizardStep >= 4);
  }

  updateStepDoneIndicators();
}

function updateStepDoneIndicators() {
  const { epProgress, matchedMain } = getCurrentEpisodeAndMainTask(appState);
  const src = appState?.activeSession?.source || epProgress?.source || matchedMain?.source;
  if (['local', 'youtube'].includes(src) || Boolean(epProgress?.local_media)) return;
  const [p1, p2, p3] = wizardPasses();
  const watched = [p1, p2, p3][currentWizardStep - 1];
  const watchStatus = document.getElementById('wizard-watch-status');
  if (watchStatus) watchStatus.textContent = currentWizardStep === 4 ? '' : watched
    ? 'Đã tự lưu lượt xem.' : 'Bấm Mở phim để extension tự ghi nhận lượt xem.';
  const noteVal = (document.getElementById('ep-note-input')?.value || '').trim();
  const isCompletedCurrentEp = Boolean(
    (matchedMain && matchedMain.status === 'COMPLETED') ||
    (epProgress && epProgress.status === 'COMPLETED')
  );
  const p4 = isCompletedCurrentEp || Boolean(noteVal);

  const states = [p1, p2, p3, p4];
  states.forEach((done, idx) => {
    const dot = document.getElementById(`btn-step-dot-${idx + 1}`);
    if (dot) {
      dot.classList.toggle('done', done);
      const numEl = dot.querySelector('.step-dot-num');
      if (numEl) numEl.textContent = String(idx + 1);
    }
  });

  updateSavedStepsPill(
    {
      ...(epProgress && epProgress.episode_id ? { episode_id: epProgress.episode_id } : {}),
      pass1_vietsub_done: p1,
      pass2_engsub_done: p2,
      pass3_nosub_done: p3,
      step4_saved: Boolean(noteVal),
      note: noteVal
    },
    matchedMain
  );
}

async function setWizardStep(stepNum, persist = true) {
  const clamped = Math.max(1, Math.min(4, Number(stepNum) || 1));
  currentWizardStep = clamped;
  updateWizardStepUI();
  if (persist && appState && appState.activeSession) {
    await saveEpisodeDraft(true);
  }
}

async function saveEpisodeDraft(quiet = true, watchedField) {
  clearPendingNoteSave();
  const draft = readEpisodeDraftFromDom();
  if (watchedField) draft[watchedField] = true;
  const active = appState && appState.activeSession;
  const msg = {
    type: 'SAVE_EPISODE_DRAFT',
    currentStep: currentWizardStep,
    draft
  };
  if (active && active.sessionId) {
    msg.sessionId = active.sessionId;
  }

  setPill('wizard-autosave-status', 'Đang lưu...', 'pill-info');
  isSavingLocalDraft = true;
  let res;
  try {
    res = await sendMessageToBg(msg);
  } finally {
    setTimeout(() => {
      isSavingLocalDraft = false;
    }, 120);
  }

  if (!res || !res.ok) {
    setPill('wizard-autosave-status', 'Lỗi lưu nháp', 'pill-danger');
    if (!quiet) {
      showFeedback('main-task-feedback', (res && res.error) || 'Không lưu được nháp.', 'err');
    }
    return res;
  }

  setPill('wizard-autosave-status', 'Đã lưu cục bộ', 'pill-emerald');
  if (appState) {
    if (appState.activeSession) appState.activeSession.currentStep = currentWizardStep;
    const pinnedDate = (res.data && res.data.studyDate) || appState.todayDate;
    if (res.data && res.data.episodeProgress && pinnedDate) {
      if (!appState.allLogs) appState.allLogs = {};
      if (!appState.allLogs[pinnedDate]) appState.allLogs[pinnedDate] = { date: pinnedDate };
      appState.allLogs[pinnedDate].episode_progress = res.data.episodeProgress;
      const savedEpId = res.data.episodeId || res.data.episodeProgress.episode_id;
      if (savedEpId) {
        if (!appState.allLogs[pinnedDate].episodes_by_id) appState.allLogs[pinnedDate].episodes_by_id = {};
        appState.allLogs[pinnedDate].episodes_by_id[savedEpId] = res.data.episodeProgress;
      }
      if (pinnedDate === appState.todayDate) {
        appState.todayLog = appState.allLogs[pinnedDate];
      }
      const { epProgress, matchedMain } = getCurrentEpisodeAndMainTask(appState);
      updateSavedStepsPill(epProgress, matchedMain);
    }
  }
  return res;
}

function updateDerivedTitlePreview() {
  const urlEl = document.getElementById('ep-url-input');
  const titleEl = document.getElementById('ep-derived-title-display');
  if (!titleEl) return;
  if (['local', 'youtube'].includes(appState?.activeSession?.source)) {
    titleEl.textContent = appState.activeSession.episodeTitle;
    return;
  }
  const urlVal = (urlEl ? urlEl.value : '').trim();
  if (!urlVal) {
    titleEl.textContent = 'Chưa chọn tập phim';
    return;
  }
  titleEl.textContent = `Tập phim: ${deriveEpisodeTitleFromUrl(urlVal)}`;
}

function renderSourceChoice() {
  const active = appState?.activeSession;
  const openYoutube = document.getElementById('btn-ep-open-youtube');
  if (active) selectedLevel = active.level || 1;
  renderDifficulty(selectedLevel, Boolean(active));
  const local = active?.source === 'local';
  const remote = active?.source === 'youtube';
  const link = Boolean(active && !local && !remote);
  if (openYoutube) {
    openYoutube.disabled = link;
    openYoutube.textContent = local ? 'Tiếp tục phiên demo' : remote ? 'Tiếp tục YouTube' : 'Khám phá phim';
  }
  document.getElementById('episode-link-source')?.classList.toggle('hidden', !link);
  document.getElementById('lvl1-wizard-card')?.classList.toggle('hidden', !link || !active);
  const quickNote = document.getElementById('episode-quick-note');
  if (quickNote) {
    quickNote.classList.toggle('hidden', !active);
    if (!active) quickNote.open = false;
  }
}

function hydrateEpisodeFromState(state) {
  const todayDate = state.todayDate || getStudyDateString();
  const active = state.activeSession || null;
  const epProgress = getCurrentEpisodeProgressFromState(state);
  const todayMain = state.todayLog && state.todayLog.main_task ? state.todayLog.main_task : null;

  const sessionKey = active
    ? `active:${active.sessionId}`
    : `idle:${todayDate}:${(epProgress && epProgress.episode_id) || 'none'}:${(todayMain && todayMain.status) || 'none'}`;

  const urlEl = document.getElementById('ep-url-input');
  const durEl = document.getElementById('ep-duration-input');
  const btnStart = document.getElementById('btn-ep-start');
  const activeBanner = document.getElementById('active-session-banner');
  const activeLabel = document.getElementById('active-session-label');

  if (hydratedSessionKey !== sessionKey) {
    hydratedSessionKey = sessionKey;

    if (urlEl) {
      urlEl.value =
        (active && (active.episodeUrl || active.episode_url)) ||
        (epProgress && epProgress.episode_url) ||
        '';
    }
    if (durEl) {
      const dur =
        (active && active.durationMin) ||
        (epProgress && epProgress.duration_min_self_reported) ||
        LVL1_MIN_DURATION_MIN;
      durEl.value = String(dur);
    }

    const p2Tool = document.getElementById('pass2-tool');
    const p3Range = document.getElementById('pass3-comprehension');
    const p3Val = document.getElementById('pass3-comprehension-val');
    const noteEl = document.getElementById('ep-note-input');

    if (p2Tool) p2Tool.value = (epProgress && epProgress.pass2_tool) || 'Eng-sub gốc';
    const pct = epProgress && typeof epProgress.pass3_comprehension_pct === 'number'
      ? epProgress.pass3_comprehension_pct
      : 70;
    if (p3Range) p3Range.value = String(pct);
    if (p3Val) p3Val.textContent = `${pct}%`;
    if (noteEl) noteEl.value = (epProgress && epProgress.note) || '';

    episodeErrorTable = epProgress && Array.isArray(epProgress.error_table)
      ? epProgress.error_table.map((row, idx) => normalizeErrorRow(row, (active && active.date) || todayDate, idx))
      : [];

    const savedStep = Number(
      (active && active.currentStep) ||
      (epProgress && epProgress.current_step) ||
      1
    );
    currentWizardStep = savedStep >= 1 && savedStep <= 4 ? savedStep : 1;
  }

  // Lock URL & duration inputs when activeSession is running
  if (active) {
    if (urlEl) {
      if (active.episodeUrl) urlEl.value = active.episodeUrl;
      urlEl.disabled = true;
    }
    if (durEl) {
      if (active.durationMin) durEl.value = String(active.durationMin);
      durEl.disabled = true;
    }
    if (btnStart) {
      btnStart.disabled = true;
      btnStart.textContent = 'Đang học phiên này';
    }
    setPill('ep-lock-badge', 'Đã khóa phiên', 'pill-emerald');
    setPill('main-task-status-pill', `LVL ${active.level || 1} · Bước ${active.currentStep || 1}/${lessonSteps(active.level || 1).length}`, 'pill-info');
    if (activeBanner && activeLabel) {
      const title = active.episodeTitle || deriveEpisodeTitleFromUrl(active.episodeUrl || '');
      activeLabel.textContent = `${title} (${Number(active.durationMin || LVL1_MIN_DURATION_MIN).toFixed(1)} phút · ${active.date})`;
      activeBanner.classList.remove('hidden');
    }
  } else {
    if (urlEl) urlEl.disabled = false;
    if (durEl) durEl.disabled = false;
    if (btnStart) {
      btnStart.disabled = false;
      btnStart.textContent = 'Bắt đầu phiên';
    }
    if (activeBanner) activeBanner.classList.add('hidden');
    if (todayMain && todayMain.status === 'COMPLETED') {
      setPill('main-task-status-pill', 'Đã hoàn thành', 'pill-emerald');
      setPill('ep-lock-badge', 'Xong hôm nay', 'pill-emerald');
    } else if (todayMain && todayMain.status === 'EXCUSED_TICKET') {
      setPill('main-task-status-pill', 'Đã dùng Vé bận', 'pill-warn');
      setPill('ep-lock-badge', 'Vé bận', 'pill-warn');
    } else if (todayMain && todayMain.status === 'STOPPED_EARLY') {
      setPill('main-task-status-pill', 'Dừng sớm', 'pill-warn');
      setPill('ep-lock-badge', 'Chưa khóa', '');
    } else if (todayMain && todayMain.status === 'CRASHED') {
      setPill('main-task-status-pill', 'Gián đoạn', 'pill-danger');
      setPill('ep-lock-badge', 'Chưa khóa', '');
    } else {
      setPill('main-task-status-pill', 'Chưa bắt đầu', '');
      setPill('ep-lock-badge', 'Chưa khóa', '');
    }
  }

  updateDerivedTitlePreview();
  updateWizardStepUI();
  renderSourceChoice();
  renderEpisodeErrorTable();
  renderPostDoneReviewCard(state);
}

function renderEpisodeErrorTable() {
  const container = document.getElementById('ep-error-table-list');
  const countText = `${episodeErrorTable.length} lỗi`;
  setPill('ep-error-count-pill', countText, episodeErrorTable.length ? 'pill-info' : '');
  setPill('step4-error-count-pill', countText, episodeErrorTable.length ? 'pill-info' : '');
  if (!container) return;
  container.textContent = '';

  if (!episodeErrorTable.length) {
    const empty = document.createElement('div');
    empty.className = 'chunk-meta';
    empty.textContent = 'Chưa có mốc lỗi xy:zt nào cho tập này. Bạn có thể ghi nhanh ở Bước 3.';
    container.appendChild(empty);
    return;
  }

  for (const row of episodeErrorTable) {
    const card = document.createElement('div');
    card.className = 'error-row-card';

    const top = document.createElement('div');
    top.className = 'error-row-top';

    const left = document.createElement('div');
    left.className = 'btn-row';
    const ts = document.createElement('span');
    ts.className = 'ts-chip';
    ts.textContent = row.timestamp_mmss;
    const typePill = document.createElement('span');
    typePill.className = 'pill pill-warn';
    typePill.textContent = ERROR_TYPE_LABELS[row.error_type] || row.error_type;
    left.appendChild(ts);
    left.appendChild(typePill);

    const actions = document.createElement('div');
    actions.className = 'btn-row';
    const lookup = row.actual || row.heard || 'english';

    const btnYg = document.createElement('button');
    btnYg.type = 'button';
    btnYg.className = 'btn btn-secondary btn-xs';
    btnYg.textContent = 'YouGlish';
    btnYg.addEventListener('click', () => openExternalUrl(buildYouGlishUrl(lookup)));

    const btnCb = document.createElement('button');
    btnCb.type = 'button';
    btnCb.className = 'btn btn-secondary btn-xs';
    btnCb.textContent = 'Cambridge';
    btnCb.addEventListener('click', () => openExternalUrl(buildCambridgeUrl(lookup)));

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'btn btn-danger btn-xs';
    btnDel.textContent = 'Xóa';
    btnDel.addEventListener('click', async () => {
      episodeErrorTable = episodeErrorTable.filter((x) => x.id !== row.id);
      if (editingErrorId === row.id) editingErrorId = null;
      renderEpisodeErrorTable();
      await saveEpisodeDraft(true);
    });

    actions.appendChild(btnYg);
    actions.appendChild(btnCb);
    actions.appendChild(btnDel);

    top.appendChild(left);
    top.appendChild(actions);

    const body = document.createElement('div');
    body.className = 'error-row-body';
    if (row.heard) {
      const d = document.createElement('div');
      d.textContent = `Nghe ra: "${row.heard}"`;
      body.appendChild(d);
    }
    if (row.actual) {
      const d = document.createElement('div');
      d.textContent = `Eng-sub: "${row.actual}"`;
      body.appendChild(d);
    }
    if (row.note) {
      const d = document.createElement('div');
      d.className = 'chunk-meta';
      d.textContent = `Ghi chú: ${row.note}`;
      body.appendChild(d);
    }

    card.appendChild(top);
    card.appendChild(body);
    container.appendChild(card);
  }
}

// ==================== POST-DONE QUICK REVIEW CARD ====================

function findEpisodeRecordById(state, episodeId) {
  if (!state || !state.allLogs || !episodeId) return null;
  const dates = Object.keys(state.allLogs).sort((a, b) => b.localeCompare(a));
  for (const d of dates) {
    const log = state.allLogs[d];
    if (!log) continue;
    if (log.episodes_by_id && log.episodes_by_id[episodeId]) {
      return { dateStr: d, ep: log.episodes_by_id[episodeId] };
    }
    if (log.episode_progress) {
      const ep = log.episode_progress;
      const derivedId = ep.episode_id || (ep.episode_url ? deriveEpisodeId(ep.episode_url, d) : '');
      if (derivedId === episodeId) {
        return { dateStr: d, ep };
      }
    }
  }
  return null;
}

function buildPromptForRequestRecord(state, reqRecord) {
  if (!reqRecord) return '';
  if (reqRecord.request_type === 'episode_review') {
    const found = findEpisodeRecordById(state, reqRecord.episode_id);
    const ep = (found && found.ep) || (state.todayLog && state.todayLog.episode_progress) || {};
    const dateStr = (found && found.dateStr) || reqRecord.study_date || state.todayDate || getStudyDateString();
    return buildEpisodeReviewPrompt({
      requestId: reqRecord.request_id,
      episodeId: reqRecord.episode_id,
      weekId: reqRecord.week_id || state.studyWeekId,
      studyDate: dateStr,
      episodeTitle: ep.episode_title || reqRecord.episode_title || deriveEpisodeTitleFromUrl(ep.episode_url || ''),
      episodeUrl: ep.episode_url || '',
      durationMin: Number(ep.duration_min_self_reported || LVL1_MIN_DURATION_MIN),
      pass3ComprehensionPct: Number(ep.pass3_comprehension_pct ?? 0),
      note: ep.note || '',
      errorTable: Array.isArray(ep.error_table) ? ep.error_table : [],
      level: ep.level,
      segmentAnswers: reviewSegmentWork(ep)
    });
  }

  const targetWeekId = reqRecord.week_id || state.studyWeekId;
  const weekSummary = (state && state.weekSummary) || { episodes: [], errorItems: [] };
  const notes = [];
  if (state && state.allLogs) {
    for (const d of Object.keys(state.allLogs).sort()) {
      if (targetWeekId && getStudyWeekId(d) !== targetWeekId) continue;
      const log = state.allLogs[d];
      if (log && Array.isArray(log.notes)) notes.push(...log.notes);
    }
  }
  return buildWeeklyReviewPrompt({
    requestId: reqRecord.request_id,
    weekId: reqRecord.week_id || state.studyWeekId,
    episodes: weekSummary.episodes || [],
    errorItems: weekSummary.errorItems || [],
    notes: notes.slice(-15)
  });
}

function renderPostDoneReviewCard(state) {
  const card = document.getElementById('post-done-review-card');
  if (!card) return;
  if (state.activeSession) {
    card.classList.add('hidden');
    return;
  }

  const todayMain = state.todayLog && state.todayLog.main_task;
  const latestEpReq = state.latestEpisodeRequest || null;
  const found = latestEpReq && latestEpReq.episode_id
    ? findEpisodeRecordById(state, latestEpReq.episode_id)
    : null;
  const reqEpCompleted = Boolean(
    latestEpReq && (
      (found && found.ep && found.ep.status === 'COMPLETED') ||
      (todayMain && todayMain.status === 'COMPLETED' && (!todayMain.episode_id || todayMain.episode_id === latestEpReq.episode_id))
    )
  );
  const shouldShow = Boolean(
    latestEpReq &&
    latestEpReq.request_id &&
    reqEpCompleted &&
    (
      latestEpReq.status === 'PENDING' ||
      latestEpReq.study_date === state.todayDate ||
      (found && found.dateStr === state.todayDate) ||
      latestEpReq.request_id === lastCompletedRequestIdInUi
    )
  );

  if (shouldShow) {
    card.classList.remove('hidden');
    const reqEl = document.getElementById('post-done-req-id');
    const epEl = document.getElementById('post-done-ep-id');
    const wkEl = document.getElementById('post-done-week-id');
    if (reqEl) reqEl.textContent = latestEpReq.request_id;
    if (epEl) epEl.textContent = latestEpReq.episode_id || '--';
    if (wkEl) wkEl.textContent = latestEpReq.week_id || state.studyWeekId || '--';

    const status = latestEpReq.status || 'PENDING';
    setPill(
      'post-done-status-pill',
      status === 'IMPORTED' ? 'Đã nhập Review' : 'Chờ Review Gemini',
      status === 'IMPORTED' ? 'pill-emerald' : 'pill-info'
    );
  } else {
    card.classList.add('hidden');
  }
}

// ==================== WEEKEND CHECKOUT (SATURDAY & SUNDAY) ====================

function renderWeekendCheckout(state) {
  const panel = document.getElementById('weekend-checkout-panel');
  if (!panel) return;

  const dow = typeof state.dayOfWeek === 'number' ? state.dayOfWeek : 1;
  const isWeekend = dow === 6 || dow === 0;
  const shouldShow = weekendPreviewOverride !== null ? weekendPreviewOverride : isWeekend;
  panel.classList.toggle('hidden', !shouldShow);
  for (const id of ['btn-preview-weekend', 'btn-toggle-weekend-panel']) {
    const button = document.getElementById(id);
    if (button?.hasAttribute('aria-expanded')) button.setAttribute('aria-expanded', String(shouldShow));
  }
  if (!shouldShow) return;

  const summary = state.weekSummary || {};
  const episodes = Array.isArray(summary.episodes) ? summary.episodes : [];
  const errorItems = Array.isArray(summary.errorItems) ? summary.errorItems : [];
  const satCheckout = summary.saturdayCheckout || null;
  const sunCheckout = summary.sundayCheckout || null;
  const unlocked = Boolean(summary.sundayRestUnlocked);
  const remainingIds = Array.isArray(summary.remainingFailedIds) ? summary.remainingFailedIds : [];

  const viewMode = weekendSectionView || (dow === 0 ? 'SUN' : 'SAT');
  const canSaveSat = dow === 6;
  const canSaveSun = dow === 0;
  const satSec = document.getElementById('sat-checkout-section');
  const sunSec = document.getElementById('sun-checkout-section');
  if (satSec) satSec.classList.toggle('hidden', viewMode !== 'SAT');
  if (sunSec) sunSec.classList.toggle('hidden', viewMode !== 'SUN');

  const btnSatSwitch = document.getElementById('btn-switch-sat-view');
  const btnSunSwitch = document.getElementById('btn-switch-sun-view');
  if (btnSatSwitch) {
    btnSatSwitch.setAttribute('aria-pressed', String(viewMode === 'SAT'));
  }
  if (btnSunSwitch) {
    btnSunSwitch.setAttribute('aria-pressed', String(viewMode === 'SUN'));
  }
  const preview = viewMode === 'SAT' ? !canSaveSat : !canSaveSun;
  const previewText = document.getElementById('checkout-preview-notice');
  if (previewText) {
    previewText.classList.toggle('hidden', !preview);
    previewText.textContent = viewMode === 'SAT'
      ? 'Xem trước. Mở lưu vào Thứ 7 lúc 05:00.'
      : 'Xem trước. Mở lưu vào Chủ nhật lúc 05:00.';
  }
  for (const id of ['sat-checkout-notes', 'btn-save-sat-checkout']) {
    const el = document.getElementById(id);
    if (el) el.disabled = !canSaveSat;
  }
  for (const id of ['sun-checkout-notes', 'btn-save-sun-checkout']) {
    const el = document.getElementById(id);
    if (el) el.disabled = !canSaveSun;
  }

  panel.classList.remove('sunday-unlocked', 'sunday-locked');
  if (viewMode === 'SUN') {
    panel.classList.add(unlocked ? 'sunday-unlocked' : 'sunday-locked');
    setPill('weekend-day-badge', unlocked ? 'Đã mở nghỉ' : 'Còn câu cần ôn', unlocked ? 'pill-emerald' : 'pill-warn');
  } else {
    setPill('weekend-day-badge', satCheckout?.sunday_rest_unlocked && unlocked ? 'Đã hoàn tất' : 'Checkout Thứ 7', 'pill-info');
  }

  // Saturday episode list
  const satEpList = document.getElementById('sat-episodes-list');
  if (satEpList) {
    satEpList.textContent = '';
    if (!episodes.length) {
      const empty = document.createElement('div');
      empty.className = 'chunk-meta';
      empty.textContent = 'Chưa có tập phim nào ghi nhận trong tuần này.';
      satEpList.appendChild(empty);
    } else {
      for (const ep of episodes) {
        const item = document.createElement('div');
        item.className = 'chunk-item';
        const row = document.createElement('div');
        row.className = 'error-row-top';
        const title = document.createElement('span');
        title.className = 'chunk-phrase';
        title.textContent = `${ep.date}: ${ep.episode_title || 'Tập phim'}`;
        const pill = document.createElement('span');
        pill.className = `pill ${ep.rewatched ? 'pill-emerald' : 'pill-info'}`;
        pill.textContent = ep.rewatched ? 'Đã xem lại' : 'Chưa xem lại';
        row.appendChild(title);
        row.appendChild(pill);
        item.appendChild(row);
        if (canWatchLink(ep.episode_url)) {
          const btnOpen = document.createElement('button');
          btnOpen.type = 'button';
          btnOpen.className = 'btn btn-secondary btn-xs spacer-sm';
          btnOpen.textContent = 'Xem lại';
          btnOpen.addEventListener('click', () => trackCheckoutWatch(ep));
          item.appendChild(btnOpen);
        } else if (ep.local_media?.key && ep.source === 'local') {
          if (demoLocal) {
            const input = document.createElement('input');
            input.type = 'file';
            input.accept = 'video/*';
            input.setAttribute('aria-label', 'Chọn tệp để xem lại ' + ep.episode_title);
            input.addEventListener('change', () => { if (input.files[0]) trackCheckoutWatch(ep, input.files[0]); });
            item.appendChild(input);
          } else {
            const link = document.createElement('a');
            link.href = 'dashboard.html?view=checkout&demo=local';
            link.className = 'btn btn-secondary btn-xs spacer-sm';
            link.textContent = 'Xem lại tập demo';
            item.appendChild(link);
          }
        } else if (!ep.rewatched) {
          const info = document.createElement('p');
          info.className = 'card-desc';
          info.textContent = 'Trình phát của link cũ chưa hỗ trợ ghi nhận xem lại.';
          item.appendChild(info);
        }
        satEpList.appendChild(item);
      }
    }
  }

  const satNotesEl = document.getElementById('sat-checkout-notes');
  if (satNotesEl && satCheckout && satCheckout.notes && !satNotesEl.value) {
    satNotesEl.value = satCheckout.notes;
  }

  // Hydrate previously saved Saturday results using composite key
  if (satCheckout && Array.isArray(satCheckout.results)) {
    for (const r of satCheckout.results) {
      if (!r || (!r.id && !r.item_key)) continue;
      const matches = matchSavedCheckoutResultToItems(r, errorItems);
      for (const it of matches) {
        const key = quizItemKey(it);
          if (it.target_sentence && !satQuizState[key]) {
          satQuizState[key] = {
            submittedText: r.submitted_text ?? null,
            passed: Boolean(r.passed),
            accuracyPct: savedCheckoutAccuracy(r),
            tokens: null
          };
        }
      }
    }
  }
  renderQuizList('sat-checkout-quiz-list', errorItems, satQuizState, {
    dayType: 'SATURDAY', canEdit: canSaveSat, studyDate: state.todayDate, onUpdate: updateSatQuizSummaryPill
  });
  updateSatQuizSummaryPill(errorItems);

  // Sunday section
  const sunUnlockedBanner = document.getElementById('sun-unlocked-banner');
  const sunLockedBanner = document.getElementById('sun-locked-banner');
  const sunLockedDetail = document.getElementById('sun-locked-detail');
  const sunControls = document.getElementById('sun-retest-controls');
  const rewatched = Boolean(summary.rewatchedAll || satCheckout?.rewatched_all || sunCheckout?.rewatched_all);

  if (unlocked) {
    if (sunUnlockedBanner) sunUnlockedBanner.classList.remove('hidden');
    if (sunLockedBanner) sunLockedBanner.classList.add('hidden');
    if (sunControls) sunControls.classList.add('hidden');
    const sunList = document.getElementById('sun-retest-quiz-list');
    if (sunList) sunList.textContent = '';
  } else {
    if (sunUnlockedBanner) sunUnlockedBanner.classList.add('hidden');
    if (sunLockedBanner) sunLockedBanner.classList.remove('hidden');
    const remainingKeys = Array.isArray(summary.remainingFailedKeys) ? summary.remainingFailedKeys : null;
    const remainingItems = remainingKeys
      ? errorItems.filter((it) => remainingKeys.includes(quizItemKey(it)))
      : errorItems.filter((it) => remainingIds.includes(it.id) || remainingIds.includes(quizItemKey(it)));
    if (sunLockedDetail) {
      if (episodes.length === 0 && errorItems.length === 0) {
        sunLockedDetail.textContent = 'Tuần này chưa ghi nhận tập phim nào. Hãy học ít nhất 1 tập để hoàn thành Checkout tuần.';
      } else if (!rewatched && !remainingItems.length) {
        sunLockedDetail.textContent = 'Xem lại các tập trong danh sách. Extension tự ghi nhận lượt phát.';
      } else {
        const missing = remainingItems.filter(item => !item.target_sentence).length;
        sunLockedDetail.textContent = `Còn ${remainingItems.length} câu cần ôn${missing ? ` · ${missing} câu thiếu câu gốc` : ''}.`;
      }
    }
    if (sunControls) sunControls.classList.remove('hidden');

    if (sunCheckout && Array.isArray(sunCheckout.results)) {
      for (const r of sunCheckout.results) {
        if (!r || (!r.id && !r.item_key)) continue;
        const matches = matchSavedCheckoutResultToItems(r, remainingItems);
        for (const it of matches) {
          const key = quizItemKey(it);
          if (it.target_sentence && !sunQuizState[key]) {
            sunQuizState[key] = {
              submittedText: r.submitted_text ?? null,
              passed: Boolean(r.passed),
              accuracyPct: savedCheckoutAccuracy(r),
              tokens: null
            };
          }
        }
      }
    }
    renderQuizList('sun-retest-quiz-list', remainingItems, sunQuizState, {
      dayType: 'SUNDAY', canEdit: canSaveSun, studyDate: state.todayDate
    });
  }
}

function savedCheckoutAccuracy(result) {
  if (result.accuracy_pct != null) return Number(result.accuracy_pct);
  if (result.passed) return 100;
  return typeof result.submitted_text === 'string' ? 0 : null;
}

function updateSatQuizSummaryPill(errorItems) {
  const total = Array.isArray(errorItems) ? errorItems.length : 0;
  let passed = 0;
  for (const it of (errorItems || [])) {
    const key = quizItemKey(it);
    if (satQuizState[key] && satQuizState[key].passed) passed += 1;
  }
  const tone = total > 0 && passed === total ? 'pill-emerald' : (passed > 0 ? 'pill-info' : '');
  const missing = errorItems.filter(item => !item.target_sentence).length;
  setPill('sat-quiz-summary-pill', `${passed}/${total} đạt${missing ? ` · ${missing} thiếu câu gốc` : ''}`, tone);
}

function renderQuizList(containerId, items, stateMap, { dayType, canEdit, studyDate, onUpdate }) {
  const container = document.getElementById(containerId);
  if (!container) return;
  container.textContent = '';

  if (!items || !items.length) {
    const empty = document.createElement('div');
    empty.className = 'chunk-meta';
    empty.textContent = 'Không có câu lỗi xy:zt nào cần trả bài.';
    container.appendChild(empty);
    return;
  }

  for (const item of items) {
    const itemKey = quizItemKey(item);
    const target = String(item.target_sentence || '').trim();
    const cur = (target && stateMap[itemKey]) || { submittedText: '', passed: false, accuracyPct: null, tokens: null };
    const card = document.createElement('div');
    card.dataset.quizKey = itemKey;
    card.className = 'quiz-card' + (target
      ? (cur.accuracyPct !== null ? (cur.passed ? ' quiz-passed' : ' quiz-failed') : '')
      : ' quiz-needs-reference');

    const top = document.createElement('div');
    top.className = 'error-row-top';
    const left = document.createElement('div');
    left.className = 'btn-row';
    const ts = document.createElement('span');
    ts.className = 'ts-chip';
    ts.textContent = item.timestamp_mmss || '00:00';
    const ep = document.createElement('span');
    ep.className = 'chunk-meta';
    ep.textContent = `${item.date || ''} • ${item.episode_title || 'Tập phim'}`;
    left.appendChild(ts);
    left.appendChild(ep);

    const statusPill = document.createElement('span');
    statusPill.className = 'pill' + (!target ? ' pill-warn' :
      (cur.accuracyPct !== null ? (cur.passed ? ' pill-emerald' : ' pill-danger') : ''));
    statusPill.setAttribute('role', 'status');
    statusPill.textContent =
      !target ? 'Thiếu câu gốc' : cur.accuracyPct !== null
        ? (cur.passed ? `Đạt (${cur.accuracyPct}%)` : `Chưa đạt (${cur.accuracyPct}%)`)
        : 'Chưa chấm';

    top.appendChild(left);
    top.appendChild(statusPill);

    const hint = document.createElement('div');
    hint.className = 'chunk-meta';
    hint.textContent = item.note
      ? `Gợi ý: ${item.note}`
      : (item.heard ? `Lúc trước nghe thành: "${item.heard}"` : 'Nghe lại đúng mốc phim và gõ chuẩn câu tiếng Anh.');

    card.append(top, hint);
    if (!target) {
      if (canEdit) {
        const form = document.createElement('form');
        form.className = 'checkout-reference-form';
        const label = document.createElement('label');
        label.textContent = 'Câu gốc từ phụ đề tiếng Anh';
        const reference = document.createElement('input');
        reference.type = 'text';
        reference.required = true;
        reference.maxLength = 1000;
        reference.placeholder = 'Nhập câu Eng-sub tại mốc này';
        label.appendChild(reference);
        const save = document.createElement('button');
        save.type = 'submit';
        save.className = 'btn btn-secondary btn-xs';
        save.textContent = 'Lưu câu gốc';
        const feedback = document.createElement('span');
        feedback.className = 'checkout-reference-feedback';
        feedback.setAttribute('role', 'status');
        form.append(label, save, feedback);
        form.addEventListener('submit', async event => {
          event.preventDefault();
          save.disabled = true;
          const res = await sendMessageToBg({
            type: 'SAVE_CHECKOUT_REFERENCE', dayType, studyDate, itemKey, reference: reference.value
          });
          if (!res?.ok) {
            weekendSectionView = dayType === 'SATURDAY' ? 'SAT' : 'SUN';
            weekendPreviewOverride = true;
            await refreshState();
            const updated = Array.from(container.children).find(child => child.dataset.quizKey === itemKey);
            const field = updated?.querySelector('.checkout-reference-form input');
            const notice = updated?.querySelector('.checkout-reference-feedback');
            const message = res?.error || 'Chưa lưu được câu gốc.';
            if (field) field.value = reference.value;
            if (notice) notice.textContent = message;
            else showFeedback(dayType === 'SATURDAY' ? 'sat-checkout-feedback' : 'sun-checkout-feedback', message, 'err');
            if (save.isConnected) save.disabled = false;
            return;
          }
          delete stateMap[itemKey];
          await refreshState();
          const updated = Array.from(container.children).find(child => child.dataset.quizKey === itemKey);
          updated?.querySelector('input')?.focus();
        });
        card.appendChild(form);
      }
      if (item.episode_url) {
        const film = document.createElement('button');
        film.type = 'button';
        film.className = 'btn btn-secondary btn-xs';
        film.textContent = 'Mở phim';
        film.addEventListener('click', () => openExternalUrl(item.episode_url));
        card.appendChild(film);
      }
      container.appendChild(card);
      continue;
    }

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'spacer-sm';
    input.placeholder = 'Gõ lại câu tiếng Anh chuẩn tại mốc này...';
    input.value = cur.submittedText || '';
    input.setAttribute('aria-label', `Câu trả lời tại ${item.timestamp_mmss}`);
    input.disabled = !canEdit;

    const diffBox = document.createElement('div');
    diffBox.className = 'diff-box' + (cur.tokens ? '' : ' hidden');
    if (cur.tokens) renderDiffTokensInto(diffBox, { tokens: cur.tokens });

    const btnRow = document.createElement('div');
    btnRow.className = 'btn-row spacer-sm';

    const btnCheck = document.createElement('button');
    btnCheck.type = 'button';
    btnCheck.className = 'btn btn-primary btn-xs';
    btnCheck.textContent = 'Chấm câu này';
    btnCheck.disabled = !canEdit;
    input.addEventListener('input', () => {
      stateMap[itemKey] = { submittedText: input.value, passed: false, accuracyPct: null, tokens: null };
      card.className = 'quiz-card';
      statusPill.className = 'pill';
      statusPill.textContent = 'Chưa chấm';
      diffBox.classList.add('hidden');
      onUpdate?.(items);
    });
    btnCheck.addEventListener('click', () => {
      const evalRes = evaluateCheckoutAnswer(input.value, target, 85);
      stateMap[itemKey] = {
        submittedText: input.value.trim(),
        passed: evalRes.passed,
        accuracyPct: evalRes.accuracyPct,
        tokens: evalRes.tokens
      };
      card.className = `quiz-card ${evalRes.passed ? 'quiz-passed' : 'quiz-failed'}`;
      statusPill.className = `pill ${evalRes.passed ? 'pill-emerald' : 'pill-danger'}`;
      statusPill.textContent = evalRes.passed
        ? `Đạt (${evalRes.accuracyPct}%)`
        : `Chưa đạt (${evalRes.accuracyPct}%)`;
      diffBox.classList.remove('hidden');
      renderDiffTokensInto(diffBox, evalRes);
      onUpdate?.(items);
    });

    btnRow.appendChild(btnCheck);

    if (item.episode_url) {
      const btnFilm = document.createElement('button');
      btnFilm.type = 'button';
      btnFilm.className = 'btn btn-secondary btn-xs';
      btnFilm.textContent = 'Mở phim';
      btnFilm.addEventListener('click', () => openExternalUrl(item.episode_url));
      btnRow.appendChild(btnFilm);
    }

    card.appendChild(input);
    card.appendChild(btnRow);
    card.appendChild(diffBox);
    container.appendChild(card);
  }
}

// ==================== TAB 2: REVIEW AI & TUẦN ====================

function collectAllEpisodesForSelect(state) {
  const result = [];
  const seen = new Set();
  const logs = state && state.allLogs ? state.allLogs : {};
  const dates = Object.keys(logs).sort((a, b) => b.localeCompare(a));

  for (const d of dates) {
    const log = logs[d];
    if (!log) continue;
    if (log.episodes_by_id && typeof log.episodes_by_id === 'object') {
      for (const [epKey, ep] of Object.entries(log.episodes_by_id)) {
        if (!ep || typeof ep !== 'object') continue;
        const epId = ep.episode_id || epKey;
        if (seen.has(epId)) continue;
        seen.add(epId);
        result.push({
          episode_id: epId,
          date: d,
          title: ep.episode_title || deriveEpisodeTitleFromUrl(ep.episode_url || ''),
          status: ep.status || 'IN_PROGRESS'
        });
      }
    } else if (log.episode_progress && typeof log.episode_progress === 'object') {
      const ep = log.episode_progress;
      const epUrl = ep.episode_url || ep.episodeUrl || '';
      const epId = ep.episode_id || (epUrl ? deriveEpisodeId(epUrl, d) : '');
      if (epId && !seen.has(epId)) {
        seen.add(epId);
        result.push({
          episode_id: epId,
          date: d,
          title: ep.episode_title || deriveEpisodeTitleFromUrl(epUrl),
          status: (log.main_task && log.main_task.status) || 'IN_PROGRESS'
        });
      }
    }
  }
  return result;
}

function renderCoachConfigAndInstructions(state) {
  const urlInput = document.getElementById('coach-gemini-url');
  const skillInput = document.getElementById('coach-skill-name');
  const cfg = (state && state.aiCoachConfig) || {};
  if (urlInput && !urlInput.dataset.dirty) {
    urlInput.value = cfg.geminiChatUrl || DEFAULT_GEMINI_URL;
  }
  if (skillInput && !skillInput.dataset.dirty) {
    skillInput.value = cfg.skillName || 'English Companion Coach';
  }
  const pre = document.getElementById('coach-skill-instructions-text');
  if (pre && !pre.textContent) {
    pre.textContent = buildCoachSkillInstructions();
  }
}

function renderReviewGeneratorControls(state) {
  const typeSel = document.getElementById('review-prompt-type');
  const epWrap = document.getElementById('review-episode-select-wrap');
  const epSel = document.getElementById('review-episode-select');
  const reqType = typeSel ? typeSel.value : 'episode_review';

  if (epWrap) epWrap.classList.toggle('hidden', reqType === 'weekly_review');

  if (epSel) {
    const prevVal = epSel.value;
    const episodes = collectAllEpisodesForSelect(state);
    epSel.textContent = '';
    if (!episodes.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '-- Chưa có tập phim nào --';
      epSel.appendChild(opt);
    } else {
      for (const ep of episodes) {
        const opt = document.createElement('option');
        opt.value = ep.episode_id;
        opt.textContent = `${ep.date} • ${ep.title} [${ep.status}]`;
        epSel.appendChild(opt);
      }
      if (prevVal && episodes.some((e) => e.episode_id === prevVal)) {
        epSel.value = prevVal;
      }
    }
  }

  // Show latest active request in preview if user hasn't explicitly generated one in this session
  if (!activeGeneratedRequest) {
    const latest = reqType === 'weekly_review' ? state.latestWeeklyRequest : state.latestEpisodeRequest;
    if (latest) {
      showActiveReviewRequest(latest, buildPromptForRequestRecord(state, latest));
    } else {
      showActiveReviewRequest(null, '');
    }
  }
}

function showActiveReviewRequest(requestRecord, promptText) {
  activeGeneratedRequest = requestRecord || null;
  activeGeneratedPromptText = promptText || '';

  const metaBox = document.getElementById('active-review-meta');
  const reqIdEl = document.getElementById('active-req-id-display');
  const targetEl = document.getElementById('active-req-target-display');
  const previewEl = document.getElementById('review-prompt-preview');

  if (!requestRecord) {
    if (metaBox) metaBox.classList.add('hidden');
    if (previewEl) previewEl.value = '';
    return;
  }

  if (metaBox) metaBox.classList.remove('hidden');
  if (reqIdEl) reqIdEl.textContent = requestRecord.request_id || '--';
  if (targetEl) {
    targetEl.textContent =
      requestRecord.request_type === 'episode_review'
        ? `episode_id: ${requestRecord.episode_id || '--'} (${requestRecord.week_id || '--'})`
        : `week_id: ${requestRecord.week_id || '--'}`;
  }
  const st = requestRecord.status || 'PENDING';
  setPill(
    'active-req-status-pill',
    st,
    st === 'IMPORTED' ? 'pill-emerald' : (st === 'SUPERSEDED' ? 'pill-warn' : 'pill-info')
  );
  if (previewEl) previewEl.value = activeGeneratedPromptText;
}

function buildReviewDetailBlock(review, headingTitle) {
  const wrap = document.createElement('div');
  wrap.className = 'spacer-sm';

  const hdr = document.createElement('div');
  hdr.className = 'card-header';
  const h = document.createElement('strong');
  h.textContent = headingTitle;
  const metaPill = document.createElement('span');
  metaPill.className = 'pill pill-emerald';
  metaPill.textContent = review.response_type === 'episode_review'
    ? (review.episode_id || 'episode_review')
    : (review.week_id || 'weekly_review');
  hdr.appendChild(h);
  hdr.appendChild(metaPill);
  wrap.appendChild(hdr);

  const grid = document.createElement('div');
  grid.className = 'review-section-grid';

  const strBox = document.createElement('div');
  strBox.className = 'review-box';
  const strTitle = document.createElement('strong');
  strTitle.textContent = 'Điểm mạnh';
  strBox.appendChild(strTitle);
  const ulStr = document.createElement('ul');
  for (const s of (Array.isArray(review.overall_strengths) ? review.overall_strengths : [])) {
    const li = document.createElement('li');
    li.textContent = s;
    ulStr.appendChild(li);
  }
  strBox.appendChild(ulStr);

  const wkBox = document.createElement('div');
  wkBox.className = 'review-box';
  const wkTitle = document.createElement('strong');
  wkTitle.textContent = 'Điểm cần cải thiện';
  wkBox.appendChild(wkTitle);
  const ulWk = document.createElement('ul');
  for (const w of (Array.isArray(review.overall_weaknesses) ? review.overall_weaknesses : [])) {
    const li = document.createElement('li');
    li.textContent = w;
    ulWk.appendChild(li);
  }
  wkBox.appendChild(ulWk);

  grid.appendChild(strBox);
  grid.appendChild(wkBox);
  wrap.appendChild(grid);

  if (Array.isArray(review.missing_vocab) && review.missing_vocab.length) {
    const vocabBox = document.createElement('div');
    vocabBox.className = 'review-box';
    const vt = document.createElement('strong');
    vt.textContent = 'Từ / cụm cần bổ sung';
    vocabBox.appendChild(vt);
    const tags = document.createElement('div');
    tags.className = 'vocab-tags';
    for (const v of review.missing_vocab) {
      const chip = document.createElement('span');
      chip.className = 'pill pill-warn';
      chip.textContent = v;
      tags.appendChild(chip);
    }
    vocabBox.appendChild(tags);
    wrap.appendChild(vocabBox);
  }

  const items = Array.isArray(review.items) ? review.items : [];
  if (items.length) {
    const list = document.createElement('div');
    list.className = 'error-row-list spacer-sm';
    for (const item of items) {
      const card = document.createElement('div');
      card.className = 'error-row-card';

      const top = document.createElement('div');
      top.className = 'error-row-top';
      const left = document.createElement('div');
      left.className = 'btn-row';
      const ts = document.createElement('span');
      ts.className = 'ts-chip';
      ts.textContent = item.timestamp_mmss || '--:--';
      left.appendChild(ts);
      if (item.issue_type) {
        const tp = document.createElement('span');
        tp.className = 'pill pill-info';
        tp.textContent = item.issue_type;
        left.appendChild(tp);
      }

      const actions = document.createElement('div');
      actions.className = 'btn-row';
      const sentence = item.target_sentence || '';
      const btnYg = document.createElement('button');
      btnYg.type = 'button';
      btnYg.className = 'btn btn-secondary btn-xs';
      btnYg.textContent = 'YouGlish';
      btnYg.addEventListener('click', () => openExternalUrl(buildYouGlishUrl(sentence || 'english')));
      const btnCb = document.createElement('button');
      btnCb.type = 'button';
      btnCb.className = 'btn btn-secondary btn-xs';
      btnCb.textContent = 'Cambridge';
      btnCb.addEventListener('click', () => openExternalUrl(buildCambridgeUrl(sentence || 'english')));
      actions.appendChild(btnYg);
      actions.appendChild(btnCb);

      top.appendChild(left);
      top.appendChild(actions);

      const body = document.createElement('div');
      body.className = 'error-row-body';
      if (sentence) {
        const d = document.createElement('div');
        const b = document.createElement('strong');
        b.textContent = sentence;
        d.appendChild(b);
        body.appendChild(d);
      }
      if (item.ipa) {
        const d = document.createElement('div');
        d.textContent = `IPA: ${item.ipa}`;
        body.appendChild(d);
      }
      if (item.smooth_reading_vi) {
        const d = document.createElement('div');
        d.textContent = `Đọc thuận mồm: ${item.smooth_reading_vi}`;
        body.appendChild(d);
      }
      if (item.slang_note) {
        const d = document.createElement('div');
        d.textContent = `Slang / nối âm: ${item.slang_note}`;
        body.appendChild(d);
      }
      if (item.explanation_vi) {
        const d = document.createElement('div');
        d.className = 'chunk-meta';
        d.textContent = item.explanation_vi;
        body.appendChild(d);
      }

      card.appendChild(top);
      card.appendChild(body);
      list.appendChild(card);
    }
    wrap.appendChild(list);
  }

  return wrap;
}

function renderSavedReviewsAndSummary(state) {
  setPill('review-week-label', `Tuần: ${state.studyWeekId || '--'}`, 'pill-info');

  const epContainer = document.getElementById('episode-reviews-display');
  if (epContainer) {
    epContainer.textContent = '';
    const epReviewsMap = state.episodeReviews && typeof state.episodeReviews === 'object' ? state.episodeReviews : {};
    const epReviews = Object.values(epReviewsMap)
      .filter((r) => r && typeof r === 'object')
      .sort((a, b) => String(b.imported_at || b.generated_at || '').localeCompare(String(a.imported_at || a.generated_at || '')));

    if (!epReviews.length) {
      const empty = document.createElement('div');
      empty.className = 'chunk-meta';
      empty.textContent = 'Chưa có bài Review từng tập nào được nhập.';
      epContainer.appendChild(empty);
    } else {
      for (const rev of epReviews.slice(0, 5)) {
        const title = `Review tập: ${rev.episode_title || rev.episode_id || 'Tập phim'}`;
        epContainer.appendChild(buildReviewDetailBlock(rev, title));
      }
    }
  }

  const wkContainer = document.getElementById('weekly-review-display');
  if (wkContainer) {
    wkContainer.textContent = '';
    const wkRev = state.weeklyReview || null;
    if (!wkRev) {
      const empty = document.createElement('div');
      empty.className = 'chunk-meta';
      empty.textContent = `Chưa có bài Review tổng kết cho tuần ${state.studyWeekId || '--'}.`;
      wkContainer.appendChild(empty);
    } else {
      wkContainer.appendChild(buildReviewDetailBlock(wkRev, `Review Tuần ${wkRev.week_id || state.studyWeekId}`));
    }
  }

  const mdPreview = document.getElementById('weekly-markdown-preview');
  if (mdPreview) {
    const logsArr = getLogsArray(state.allLogs).slice(-7);
    mdPreview.textContent = generateWeeklySummaryMarkdown(logsArr, state.activePlan);
  }
}

// ==================== TAB 3: SỔ LỖI & NOTE ====================

function renderNotesTab(state) {
  const searchVal = (document.getElementById('notes-search-input')?.value || '').trim().toLowerCase();

  // Error notebook of the week
  const errContainer = document.getElementById('error-log-container');
  if (errContainer) {
    errContainer.textContent = '';
    const allErrors = (state.weekSummary && Array.isArray(state.weekSummary.errorItems))
      ? state.weekSummary.errorItems
      : [];
    const filtered = allErrors.filter((row) => {
      if (!searchVal) return true;
      const hay = `${row.timestamp_mmss} ${row.heard} ${row.actual} ${row.issue_type} ${row.note} ${row.episode_title}`.toLowerCase();
      return hay.includes(searchVal);
    });

    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'chunk-meta';
      empty.textContent = searchVal
        ? 'Không tìm thấy mốc lỗi phù hợp.'
        : 'Chưa có mốc lỗi xy:zt nào trong tuần này.';
      errContainer.appendChild(empty);
    } else {
      for (const row of filtered) {
        const card = document.createElement('div');
        card.className = 'error-row-card';

        const top = document.createElement('div');
        top.className = 'error-row-top';
        const left = document.createElement('div');
        left.className = 'btn-row';
        const ts = document.createElement('span');
        ts.className = 'ts-chip';
        ts.textContent = row.timestamp_mmss || '00:00';
        const tp = document.createElement('span');
        tp.className = 'pill pill-warn';
        tp.textContent = row.issue_type || 'vocab';
        const epSpan = document.createElement('span');
        epSpan.className = 'chunk-meta';
        epSpan.textContent = `${row.date || ''} • ${row.episode_title || ''}`;
        left.appendChild(ts);
        left.appendChild(tp);
        left.appendChild(epSpan);

        const actions = document.createElement('div');
        actions.className = 'btn-row';
        const lookup = row.actual || row.heard || 'english';
        const btnYg = document.createElement('button');
        btnYg.type = 'button';
        btnYg.className = 'btn btn-secondary btn-xs';
        btnYg.textContent = 'YouGlish';
        btnYg.addEventListener('click', () => openExternalUrl(buildYouGlishUrl(lookup)));
        const btnCb = document.createElement('button');
        btnCb.type = 'button';
        btnCb.className = 'btn btn-secondary btn-xs';
        btnCb.textContent = 'Cambridge';
        btnCb.addEventListener('click', () => openExternalUrl(buildCambridgeUrl(lookup)));
        actions.appendChild(btnYg);
        actions.appendChild(btnCb);

        top.appendChild(left);
        top.appendChild(actions);

        const body = document.createElement('div');
        body.className = 'error-row-body';
        if (row.heard) {
          const d = document.createElement('div');
          d.textContent = `Nghe ra: "${row.heard}"`;
          body.appendChild(d);
        }
        if (row.actual) {
          const d = document.createElement('div');
          d.textContent = `Eng-sub: "${row.actual}"`;
          body.appendChild(d);
        }
        if (row.note) {
          const d = document.createElement('div');
          d.className = 'chunk-meta';
          d.textContent = `Ghi chú: ${row.note}`;
          body.appendChild(d);
        }

        card.appendChild(top);
        card.appendChild(body);
        errContainer.appendChild(card);
      }
    }
  }

  // All Chill Notes
  const notesContainer = document.getElementById('all-notes-container');
  if (notesContainer) {
    notesContainer.textContent = '';
    const notes = [];
    const seen = new Set();
    const logsArr = getLogsArray(state.allLogs).reverse();
    for (const log of logsArr) {
      if (!Array.isArray(log.notes)) continue;
      for (let i = log.notes.length - 1; i >= 0; i--) {
        const n = log.notes[i];
        if (!n || !n.phrase) continue;
        const key = `${n.phrase}|${n.saved_at || log.date}`;
        if (seen.has(key)) continue;
        seen.add(key);
        notes.push({ phrase: n.phrase, context: n.context || '', date: n.date || log.date });
      }
    }

    const filteredNotes = notes.filter((n) => {
      if (!searchVal) return true;
      return `${n.phrase} ${n.context} ${n.date}`.toLowerCase().includes(searchVal);
    });

    if (!filteredNotes.length) {
      const empty = document.createElement('div');
      empty.className = 'chunk-meta';
      empty.textContent = searchVal ? 'Không có cụm hay nào khớp tìm kiếm.' : 'Chưa có cụm hay nào được lưu.';
      notesContainer.appendChild(empty);
    } else {
      for (const n of filteredNotes) {
        const card = document.createElement('div');
        card.className = 'error-row-card';
        const top = document.createElement('div');
        top.className = 'error-row-top';
        const phraseEl = document.createElement('strong');
        phraseEl.className = 'chunk-phrase';
        phraseEl.textContent = n.phrase;

        const actions = document.createElement('div');
        actions.className = 'btn-row';
        const btnYg = document.createElement('button');
        btnYg.type = 'button';
        btnYg.className = 'btn btn-secondary btn-xs';
        btnYg.textContent = 'YouGlish';
        btnYg.addEventListener('click', () => openExternalUrl(buildYouGlishUrl(n.phrase)));
        const btnCb = document.createElement('button');
        btnCb.type = 'button';
        btnCb.className = 'btn btn-secondary btn-xs';
        btnCb.textContent = 'Cambridge';
        btnCb.addEventListener('click', () => openExternalUrl(buildCambridgeUrl(n.phrase)));
        actions.appendChild(btnYg);
        actions.appendChild(btnCb);

        top.appendChild(phraseEl);
        top.appendChild(actions);

        const meta = document.createElement('div');
        meta.className = 'chunk-meta';
        meta.textContent = `${n.date}${n.context ? ` • ${n.context}` : ''}`;

        card.appendChild(top);
        card.appendChild(meta);
        notesContainer.appendChild(card);
      }
    }
  }
}

// ==================== TAB 4: CÀI ĐẶT & VÉ ====================

function renderSettingsTab(state) {
  const todayDate = state.todayDate || getStudyDateString();
  const quota = Number.isInteger(state.monthlyTicketQuota)
    ? state.monthlyTicketQuota
    : getMonthlyTicketQuota(todayDate, state.activePlan);
  const used = countExcusedTicketsInMonth(state.allLogs, todayDate);
  setPill('ticket-quota-badge', `Vé tháng: ${used} / ${quota}`, used > 0 ? 'pill-warn' : '');

  const planInfo = document.getElementById('settings-plan-info');
  if (planInfo) {
    const p = state.activePlan || {};
    planInfo.textContent = `Plan hiện tại: ${p.plan_version || '2026-W49-v2'} • Chế độ: ${p.workflow_mode || 'MOVIE_LVL1'}`;
  }

  const devInfo = document.getElementById('settings-device-info');
  if (devInfo) {
    devInfo.textContent = `English Companion v${state.extVersion || EXT_VERSION} • Thiết bị: ${state.deviceId || '--'} • Lưu trữ 100% cục bộ`;
  }
}

// ==================== STATE REFRESH ====================

async function refreshState() {
  const res = await sendMessageToBg({ type: 'GET_STATE' });
  if (!res || !res.ok || !res.data) {
    showFeedback('main-task-feedback', (res && res.error) || 'Không tải được dữ liệu từ nền.', 'err');
    return null;
  }
  appState = res.data;
  renderHeaderAndBanners(appState);
  hydrateEpisodeFromState(appState);
  renderWeekendCheckout(appState);
  renderCoachConfigAndInstructions(appState);
  renderReviewGeneratorControls(appState);
  renderSavedReviewsAndSummary(appState);
  renderNotesTab(appState);
  renderSettingsTab(appState);
  return appState;
}

// ==================== EVENT LISTENERS ====================

async function stopDashboardSession(sessionId, reason) {
  const active = appState?.activeSession;
  if (!active || active.sessionId !== sessionId) throw new Error('Phiên học đã thay đổi. Hãy tải lại để tiếp tục.');
  if (reason.length < 5) throw new Error('Lý do dừng sớm phải có tối thiểu 5 ký tự.');
  const isLinkLesson = !['local', 'youtube'].includes(active.source);
  const payload = { type: 'END_SESSION', sessionId, status: 'STOPPED_EARLY', stopReason: reason };
  if (isLinkLesson) {
    clearPendingNoteSave();
    const draft = readEpisodeDraftFromDom();
    Object.assign(payload, { draft, outputData: { ...draft, stop_reason: reason } });
  }
  const result = await sendMessageToBg(payload);
  if (!result?.ok) throw new Error(result?.error || 'Không lưu được tiến độ tập.');
  hydratedSessionKey = null;
  await refreshState();
}

function bindListeners() {
  const changeDialog = document.getElementById('change-episode-dialog');
  const changeForm = document.getElementById('change-episode-form');
  const changeReason = document.getElementById('change-episode-reason');
  const changeSubmit = document.getElementById('change-episode-submit');
  let sessionToChange;
  document.getElementById('btn-change-episode')?.addEventListener('click', () => {
    sessionToChange = appState?.activeSession?.sessionId;
    if (!sessionToChange || changeDialog.open) return;
    changeForm.reset();
    hideFeedback('change-episode-error');
    changeDialog.showModal();
  });
  document.getElementById('change-episode-cancel')?.addEventListener('click', () => changeDialog.close());
  changeForm?.addEventListener('submit', async event => {
    event.preventDefault();
    if (changeSubmit.disabled) return;
    changeSubmit.disabled = true;
    try {
      await stopDashboardSession(sessionToChange, changeReason.value.trim());
      changeDialog.close();
      document.getElementById('btn-ep-open-youtube').click();
    } catch (error) {
      showFeedback('change-episode-error', error.message, 'err');
    } finally {
      changeSubmit.disabled = false;
    }
  });
  // Open full tab from Side Panel
  const btnFullTab = document.getElementById('btn-open-full-tab');
  if (btnFullTab) {
    btnFullTab.addEventListener('click', () => {
      const url = chrome.runtime.getURL('dashboard.html');
      if (chrome.tabs && chrome.tabs.create) {
        chrome.tabs.create({ url });
      } else {
        window.open(url, '_blank', 'noopener');
      }
    });
  }

  // Main navigation tabs
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.tab) switchTab(btn.dataset.tab);
    });
  });

  // Pending Plan buttons
  document.getElementById('btn-confirm-pending-plan')?.addEventListener('click', async () => {
    const res = await sendMessageToBg({ type: 'CONFIRM_PENDING_PLAN' });
    if (!res || !res.ok) {
      showFeedback('main-task-feedback', (res && res.error) || 'Không áp dụng được Plan.', 'err');
      return;
    }
    await refreshState();
  });

  document.getElementById('btn-dismiss-pending-plan')?.addEventListener('click', async () => {
    await sendMessageToBg({ type: 'DISMISS_PENDING_PLAN' });
    await refreshState();
  });

  // Weekend toggle & view switching
  const toggleWeekend = () => {
    const panel = document.getElementById('weekend-checkout-panel');
    const isCurrentlyHidden = panel ? panel.classList.contains('hidden') : true;
    weekendPreviewOverride = isCurrentlyHidden;
    if (appState) renderWeekendCheckout(appState);
    if (panel?.classList.contains('dashboard-weekend') && !panel.classList.contains('hidden')) {
      switchTab('tab-today');
      panel.scrollIntoView({ block: 'nearest' });
      panel.focus({ preventScroll: true });
    }
  };
  document.getElementById('btn-toggle-weekend-panel')?.addEventListener('click', toggleWeekend);
  document.getElementById('btn-preview-weekend')?.addEventListener('click', toggleWeekend);

  document.getElementById('btn-switch-sat-view')?.addEventListener('click', () => {
    weekendSectionView = 'SAT';
    if (appState) renderWeekendCheckout(appState);
  });
  document.getElementById('btn-switch-sun-view')?.addEventListener('click', () => {
    weekendSectionView = 'SUN';
    if (appState) renderWeekendCheckout(appState);
  });

  // Save Saturday Checkout
  document.getElementById('btn-save-sat-checkout')?.addEventListener('click', async () => {
    const summary = (appState && appState.weekSummary) || {};
    const episodes = Array.isArray(summary.episodes) ? summary.episodes : [];
    const errorItems = Array.isArray(summary.errorItems) ? summary.errorItems : [];
    const results = [];
    const seenKeys = new Set();
    for (const item of errorItems) {
      const key = quizItemKey(item);
      const st = satQuizState[key];
      if (st && st.accuracyPct !== null && typeof st.submittedText === 'string' && !seenKeys.has(key)) {
        seenKeys.add(key);
        results.push({
          item_key: key,
          date: item.date || '',
          episode_id: item.episode_id || '',
          id: item.id,
          passed: Boolean(st.passed),
          accuracy_pct: st.accuracyPct,
          submitted_text: st.submittedText || ''
        });
      }
    }
    const notes = (document.getElementById('sat-checkout-notes')?.value || '').trim();

    const res = await sendMessageToBg({
      type: 'SAVE_WEEKEND_CHECKOUT',
      dayType: 'SATURDAY',
      studyDate: appState?.todayDate,
      results,
      notes
    });
    if (!res || !res.ok) {
      weekendSectionView = 'SAT';
      weekendPreviewOverride = true;
      await refreshState();
      showFeedback('sat-checkout-feedback', (res && res.error) || 'Không lưu được Checkout Thứ 7.', 'err');
      return;
    }
    const unlocked = Boolean(res.data && res.data.weekendCheckout && res.data.weekendCheckout.sunday_rest_unlocked);
    const failedCount = (res.data && res.data.weekendCheckout && Array.isArray(res.data.weekendCheckout.failed_item_ids))
      ? res.data.weekendCheckout.failed_item_ids.length
      : 0;
    let msg;
    if (unlocked) {
      msg = 'Tuyệt vời! Đã vượt qua 100% Checkout Thứ 7 — mở khóa Chủ nhật nghỉ ngơi!';
    } else if (episodes.length === 0 && errorItems.length === 0) {
      msg = 'Tuần này chưa có tập phim nào được ghi nhận nên chưa thể mở khóa Chủ nhật nghỉ.';
    } else {
      msg = `Đã lưu Checkout Thứ 7 · ${failedCount} mục chưa đạt${res.data.weekendCheckout.rewatched_all ? '' : ' · còn tập chưa ghi nhận xem lại'}.`;
    }
    showFeedback('sat-checkout-feedback', msg, unlocked ? 'ok' : 'warn');
    await refreshState();
  });

  // Save Sunday Checkout
  document.getElementById('btn-save-sun-checkout')?.addEventListener('click', async () => {
    const summary = (appState && appState.weekSummary) || {};
    const episodes = Array.isArray(summary.episodes) ? summary.episodes : [];
    const errorItems = Array.isArray(summary.errorItems) ? summary.errorItems : [];
    const remainingKeys = Array.isArray(summary.remainingFailedKeys) ? summary.remainingFailedKeys : null;
    const remainingIds = Array.isArray(summary.remainingFailedIds) ? summary.remainingFailedIds : [];
    const remainingItems = remainingKeys
      ? errorItems.filter((it) => remainingKeys.includes(quizItemKey(it)))
      : errorItems.filter((it) => remainingIds.includes(it.id) || remainingIds.includes(quizItemKey(it)));
    const results = [];
    const seenKeys = new Set();
    for (const item of remainingItems) {
      const key = quizItemKey(item);
      const st = sunQuizState[key];
      if (st && st.accuracyPct !== null && typeof st.submittedText === 'string' && !seenKeys.has(key)) {
        seenKeys.add(key);
        results.push({
          item_key: key,
          date: item.date || '',
          episode_id: item.episode_id || '',
          id: item.id,
          passed: Boolean(st.passed),
          accuracy_pct: st.accuracyPct,
          submitted_text: st.submittedText || ''
        });
      }
    }
    const notes = (document.getElementById('sun-checkout-notes')?.value || '').trim();

    const res = await sendMessageToBg({
      type: 'SAVE_WEEKEND_CHECKOUT',
      dayType: 'SUNDAY',
      studyDate: appState?.todayDate,
      results,
      notes
    });
    if (!res || !res.ok) {
      weekendSectionView = 'SUN';
      weekendPreviewOverride = true;
      await refreshState();
      showFeedback('sun-checkout-feedback', (res && res.error) || 'Không lưu được Kết quả Chủ nhật.', 'err');
      return;
    }
    const unlocked = Boolean(res.data && res.data.weekendCheckout && res.data.weekendCheckout.sunday_rest_unlocked);
    let msg;
    if (unlocked) {
      msg = 'Chúc mừng! Đã trả nợ sạch lỗi và mở khóa Chủ nhật nghỉ ngơi!';
    } else if (episodes.length === 0 && errorItems.length === 0) {
      msg = 'Tuần này chưa có tập phim nào được ghi nhận nên chưa thể mở khóa Chủ nhật nghỉ.';
    } else {
      msg = 'Đã lưu kết quả. Hãy hoàn thành nốt các câu còn lại để đạt 100%.';
    }
    showFeedback('sun-checkout-feedback', msg, unlocked ? 'ok' : 'warn');
    await refreshState();
  });

  // Episode URL preview + Open film link + Start Session
  document.getElementById('ep-url-input')?.addEventListener('input', updateDerivedTitlePreview);
  document.getElementById('btn-ep-open-youtube')?.addEventListener('click', () => {
    const params = new URLSearchParams({ source: 'youtube' });
    if (appState?.activeSession?.source === 'local') {
      params.delete('source');
      params.set('demo', 'local');
    }
    if (isLessonLevel(selectedLevel)) params.set('level', selectedLevel);
    const url = chrome.runtime.getURL('player.html?' + params);
    if (document.body.classList.contains('dashboard-body')) location.assign(url);
    else chrome.tabs.create({ url });
  });

  document.getElementById('btn-ep-open-link')?.addEventListener('click', () => {
    const url = (document.getElementById('ep-url-input')?.value || '').trim();
    if (!isValidHttpUrl(url)) {
      showFeedback('main-task-feedback', 'Vui lòng nhập link phim hợp lệ (http:// hoặc https://) trước khi mở.', 'err');
      return;
    }
    hideFeedback('main-task-feedback');
    const active = appState?.activeSession;
    const number = currentWizardStep;
    const field = wizardPassFields[number - 1];
    if (!active || !field || wizardPasses()[number - 1]) {
      openExternalUrl(url);
      return;
    }
    trackPlayback({
      statusId: 'wizard-watch-status',
      valid: () => appState?.activeSession?.sessionId === active.sessionId && currentWizardStep === number,
      connect: () => openTrackedWatch(url, `lesson:${active.sessionId}:${number}`),
      async complete() {
        const result = await saveEpisodeDraft(true, field);
        if (!result?.ok) throw new Error(result?.error || 'Chưa lưu được lượt xem.');
        updateWizardStepUI();
      }
    });
  });

  document.getElementById('btn-ep-start')?.addEventListener('click', async () => {
    if (selectedLevel !== 1) return;
    const url = (document.getElementById('ep-url-input')?.value || '').trim();
    const rawDurStr = String(document.getElementById('ep-duration-input')?.value || '').trim();
    const durationMin = rawDurStr === '' ? 0 : (Number(rawDurStr) || 0);
    if (!isValidHttpUrl(url)) {
      showFeedback('main-task-feedback', 'Link tập phim chưa hợp lệ (cần bắt đầu bằng http:// hoặc https://).', 'err');
      return;
    }
    if (!canWatchLink(url)) {
      showFeedback('main-task-feedback', 'Chọn link YouTube, trang phim được hỗ trợ hoặc video trên máy để tự ghi nhận lượt xem.', 'err');
      return;
    }
    if (!Number.isFinite(durationMin) || durationMin <= 0) {
      showFeedback('main-task-feedback', `Nhập thời lượng lớn hơn 0 phút.`, 'err');
      return;
    }

    const res = await sendMessageToBg({
      type: 'START_SESSION',
      level: 1,
      taskId: 'lvl1_episode',
      mode: 'MOVIE_LVL1',
      episodeUrl: url,
      episodeTitle: deriveEpisodeTitleFromUrl(url),
      durationMin
    });
    if (!res || !res.ok) {
      showFeedback('main-task-feedback', (res && res.error) || 'Không bắt đầu được phiên học.', 'err');
      return;
    }
    hydratedSessionKey = null;
    lastCompletedRequestIdInUi = null;
    showFeedback('main-task-feedback', 'Đã khóa tập phim & bắt đầu phiên học LVL 1! Hãy bắt đầu từ Bước 1 (Vietsub).');
    await refreshState();
  });

  // Wizard Stepper Navigation
  for (let step = 1; step <= 4; step++) {
    document.getElementById(`btn-step-dot-${step}`)?.addEventListener('click', () => {
      setWizardStep(step, true);
    });
  }
  document.getElementById('btn-step-prev')?.addEventListener('click', () => {
    if (currentWizardStep > 1) setWizardStep(currentWizardStep - 1, true);
  });
  document.getElementById('btn-step-next')?.addEventListener('click', () => {
    if (currentWizardStep < 4) setWizardStep(currentWizardStep + 1, true);
  });

  // Auto-save draft on Step 1, 2, 3, 4 changes
  document.getElementById('pass2-tool')?.addEventListener('change', async () => {
    await saveEpisodeDraft(true);
  });
  document.getElementById('pass3-comprehension')?.addEventListener('input', (e) => {
    const valEl = document.getElementById('pass3-comprehension-val');
    if (valEl) valEl.textContent = `${e.target.value}%`;
  });
  document.getElementById('pass3-comprehension')?.addEventListener('change', async () => {
    await saveEpisodeDraft(true);
  });
  document.getElementById('ep-note-input')?.addEventListener('input', () => {
    updateStepDoneIndicators();
    if (noteSaveTimer) clearTimeout(noteSaveTimer);
    noteSaveTimer = setTimeout(() => {
      saveEpisodeDraft(true);
    }, 550);
  });

  // Add xy:zt listening error row (Step 3 collapsible)
  document.getElementById('btn-add-error-row')?.addEventListener('click', async () => {
    const mmssEl = document.getElementById('err-mmss-input');
    const typeEl = document.getElementById('err-type-select');
    const heardEl = document.getElementById('err-heard-input');
    const actualEl = document.getElementById('err-actual-input');
    const noteEl = document.getElementById('err-note-input');

    const mmss = (mmssEl?.value || '').trim();
    const issueType = typeEl?.value || 'elision';
    const heard = (heardEl?.value || '').trim();
    const actual = (actualEl?.value || '').trim();
    const note = (noteEl?.value || '').trim();

    if (!isValidTimestampMmss(mmss)) {
      showFeedback('err-form-feedback', 'Mốc thời gian phải đúng dạng mm:ss (vd: 04:15, giây < 60).', 'err');
      return;
    }
    if (!heard && !actual) {
      showFeedback('err-form-feedback', 'Hãy nhập ít nhất "Bạn nghe ra gì" hoặc "Eng-sub thật".', 'err');
      return;
    }

    const studyDate = (appState && appState.activeSession && appState.activeSession.date) ||
      (appState && appState.todayDate) || getStudyDateString();
    const activeEpId = (appState && appState.activeSession && appState.activeSession.episodeId) || '';
    const epTag = activeEpId ? activeEpId.slice(-6) : 'ep';
    const rowId = editingErrorId || `err_${studyDate}_${epTag}_${mmss.replace(/:/g, '')}_${Date.now().toString(36).slice(-4)}`;
    const row = {
      id: rowId,
      ...(activeEpId ? { episode_id: activeEpId } : {}),
      timestamp_mmss: mmss,
      heard,
      actual,
      issue_type: issueType,
      error_type: issueType,
      note
    };

    if (editingErrorId) {
      episodeErrorTable = episodeErrorTable.map((x) => (x.id === editingErrorId ? row : x));
      editingErrorId = null;
    } else {
      episodeErrorTable.push(row);
    }

    if (mmssEl) mmssEl.value = '';
    if (heardEl) heardEl.value = '';
    if (actualEl) actualEl.value = '';
    if (noteEl) noteEl.value = '';

    renderEpisodeErrorTable();
    await saveEpisodeDraft(true);
    showFeedback('err-form-feedback', `Đã lưu mốc lỗi ${mmss}!`);
  });

  // Step 4: Done Task (COMPLETED)
  document.getElementById('btn-ep-complete')?.addEventListener('click', async () => {
    clearPendingNoteSave();
    if (!appState || !appState.activeSession) {
      showFeedback('main-task-feedback', 'Hãy bấm "Bắt đầu phiên" ở thẻ trên trước khi bấm Done Task.', 'err');
      return;
    }

    const draft = readEpisodeDraftFromDom();
    if (!draft.pass1_vietsub_done || !draft.pass2_engsub_done || !draft.pass3_nosub_done) {
      showFeedback('main-task-feedback', 'Vui lòng xác nhận đủ Bước 1 (Vietsub), Bước 2 (Eng-sub) và Bước 3 (Không sub) trước khi Done Task!', 'err');
      return;
    }
    if (!String(draft.note || '').trim()) {
      showFeedback('main-task-feedback', 'Bắt buộc viết NOTE cuối buổi trước khi Done Task!', 'err');
      return;
    }

    const btnComplete = document.getElementById('btn-ep-complete');
    if (btnComplete) btnComplete.disabled = true;

    const res = await sendMessageToBg({
      type: 'END_SESSION',
      sessionId: appState.activeSession.sessionId,
      status: 'COMPLETED',
      draft,
      outputData: draft
    });
    if (btnComplete) btnComplete.disabled = false;

    if (!res || !res.ok) {
      showFeedback('main-task-feedback', (res && res.error) || 'Không thể hoàn thành phiên học.', 'err');
      return;
    }

    hydratedSessionKey = null;
    activeGeneratedRequest = null;
    lastCompletedRequestIdInUi = (res.data && res.data.reviewRequest && res.data.reviewRequest.request_id) || null;
    showFeedback('main-task-feedback', 'Hoàn thành xuất sắc LVL 1! Bạn có thể Review ngay với Gemini Coach bên dưới.');
    await refreshState();

    const postCard = document.getElementById('post-done-review-card');
    if (postCard && !postCard.classList.contains('hidden')) {
      postCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  });

  // Step 4: Stop Early flow
  document.getElementById('btn-ep-stop-early')?.addEventListener('click', () => {
    if (!appState || !appState.activeSession) {
      showFeedback('main-task-feedback', 'Hiện không có phiên học đang mở để dừng sớm.', 'warn');
      return;
    }
    const box = document.getElementById('stop-reason-box');
    if (box) box.classList.toggle('hidden');
  });

  document.getElementById('btn-cancel-stop-early')?.addEventListener('click', () => {
    const box = document.getElementById('stop-reason-box');
    if (box) box.classList.add('hidden');
    hideFeedback('stop-reason-feedback');
  });

  document.getElementById('btn-confirm-stop-early')?.addEventListener('click', async () => {
    if (!appState || !appState.activeSession) {
      showFeedback('stop-reason-feedback', 'Không có phiên học đang mở.', 'err');
      return;
    }
    const reason = (document.getElementById('stop-reason-input')?.value || '').trim();
    if (reason.length < 5) {
      showFeedback('stop-reason-feedback', 'Lý do dừng sớm phải có tối thiểu 5 ký tự.', 'err');
      return;
    }

    try {
      await stopDashboardSession(appState.activeSession.sessionId, reason);
    } catch (error) {
      showFeedback('stop-reason-feedback', error.message, 'err');
      return;
    }

    const inputEl = document.getElementById('stop-reason-input');
    if (inputEl) inputEl.value = '';
    document.getElementById('stop-reason-box')?.classList.add('hidden');
    showFeedback('main-task-feedback', 'Đã ghi nhận dừng sớm (STOPPED_EARLY). Nghỉ ngơi rồi học tiếp trọn tập nhé!', 'warn');
  });

  // Post-Done Quick Review Card actions
  document.getElementById('btn-copy-ep-prompt')?.addEventListener('click', async () => {
    const latestReq = appState && appState.latestEpisodeRequest;
    if (!latestReq) {
      showFeedback('post-done-feedback', 'Chưa tìm thấy yêu cầu Review cho tập này.', 'err');
      return;
    }
    const prompt = buildPromptForRequestRecord(appState, latestReq);
    const ok = await copyTextToClipboard(prompt);
    showFeedback(
      'post-done-feedback',
      ok ? `Đã sao chép Prompt Review (${latestReq.request_id})! Hãy dán vào Gemini Coach.` : 'Không sao chép được tự động, hãy mở tab Review AI.',
      ok ? 'ok' : 'warn'
    );
  });

  document.getElementById('btn-open-gemini-chat')?.addEventListener('click', () => {
    openExternalUrl(getGeminiChatUrl());
  });
  document.getElementById('btn-fill-gemini-post')?.addEventListener('click', () => {
    const record = appState?.latestEpisodeRequest;
    openAndFillGemini(record, record ? buildPromptForRequestRecord(appState, record) : '', 'post-done-feedback');
  });

  document.getElementById('btn-jump-to-import-review')?.addEventListener('click', () => {
    switchTab('tab-review');
    const ta = document.getElementById('import-review-textarea');
    if (ta) {
      ta.scrollIntoView({ behavior: 'smooth', block: 'center' });
      ta.focus();
    }
  });

  // Quick lesson note
  document.getElementById('btn-quick-chill-save')?.addEventListener('click', async () => {
    const phraseEl = document.getElementById('quick-chill-phrase');
    const ctxEl = document.getElementById('quick-chill-context');
    const phrase = (phraseEl?.value || '').trim();
    const context = (ctxEl?.value || '').trim();
    if (!phrase) {
      showFeedback('quick-chill-feedback', 'Vui lòng nhập cụm từ muốn lưu.', 'err');
      return;
    }
    const res = await sendMessageToBg({ type: 'ADD_CHILL_NOTE', phrase, context });
    if (!res || !res.ok) {
      showFeedback('quick-chill-feedback', (res && res.error) || 'Không lưu được cụm từ.', 'err');
      return;
    }
    if (phraseEl) phraseEl.value = '';
    if (ctxEl) ctxEl.value = '';
    showFeedback('quick-chill-feedback', 'Đã lưu cụm vào Sổ tay!');
    await refreshState();
  });

  // ==================== TAB 2: REVIEW AI LISTENERS ====================

  document.getElementById('coach-gemini-url')?.addEventListener('input', (e) => {
    e.target.dataset.dirty = '1';
  });
  document.getElementById('coach-skill-name')?.addEventListener('input', (e) => {
    e.target.dataset.dirty = '1';
  });

  document.getElementById('btn-save-coach-cfg')?.addEventListener('click', async () => {
    const urlEl = document.getElementById('coach-gemini-url');
    const nameEl = document.getElementById('coach-skill-name');
    const geminiChatUrl = (urlEl?.value || '').trim() || DEFAULT_GEMINI_URL;
    const skillName = (nameEl?.value || '').trim() || 'English Companion Coach';

    const res = await sendMessageToBg({
      type: 'SAVE_AI_COACH_CONFIG',
      geminiChatUrl,
      skillName
    });
    if (!res || !res.ok) {
      showFeedback('coach-cfg-feedback', (res && res.error) || 'Không lưu được cấu hình.', 'err');
      return;
    }
    if (urlEl) delete urlEl.dataset.dirty;
    if (nameEl) delete nameEl.dataset.dirty;
    showFeedback('coach-cfg-feedback', 'Đã lưu cấu hình Gemini Skill Coach!');
    await refreshState();
  });

  document.getElementById('btn-copy-skill-instructions')?.addEventListener('click', async () => {
    const ok = await copyTextToClipboard(buildCoachSkillInstructions());
    showFeedback('copy-skill-feedback', ok ? 'Đã sao chép hướng dẫn tạo Skill!' : 'Sao chép thất bại.', ok ? 'ok' : 'err');
  });

  document.getElementById('review-prompt-type')?.addEventListener('change', () => {
    activeGeneratedRequest = null;
    if (appState) renderReviewGeneratorControls(appState);
  });

  document.getElementById('btn-generate-review-request')?.addEventListener('click', async () => {
    const reqType = document.getElementById('review-prompt-type')?.value || 'episode_review';
    const episodeId = document.getElementById('review-episode-select')?.value || '';
    const weekId = (appState && appState.studyWeekId) || undefined;

    const res = await sendMessageToBg({
      type: 'CREATE_REVIEW_REQUEST',
      requestType: reqType,
      ...(reqType === 'episode_review' && episodeId ? { episodeId } : {}),
      weekId
    });
    if (!res || !res.ok || !res.data) {
      showFeedback('review-gen-feedback', (res && res.error) || 'Không tạo được yêu cầu Review.', 'err');
      return;
    }

    showActiveReviewRequest(res.data.requestRecord, res.data.promptText);
    const copied = await copyTextToClipboard(res.data.promptText || '');
    showFeedback(
      'review-gen-feedback',
      copied
        ? `Đã tạo yêu cầu ${res.data.requestRecord.request_id} & tự động sao chép Prompt!`
        : `Đã tạo yêu cầu ${res.data.requestRecord.request_id}. Bấm "Sao chép Prompt" để dán vào Gemini.`
    );
    await refreshState();
  });

  document.getElementById('btn-copy-active-prompt')?.addEventListener('click', async () => {
    const text = document.getElementById('review-prompt-preview')?.value || activeGeneratedPromptText;
    if (!text) {
      showFeedback('review-gen-feedback', 'Hãy bấm "Tạo yêu cầu & Prompt" trước.', 'warn');
      return;
    }
    const ok = await copyTextToClipboard(text);
    showFeedback('review-gen-feedback', ok ? 'Đã sao chép Prompt Review!' : 'Không sao chép được.', ok ? 'ok' : 'err');
  });

  document.getElementById('btn-open-gemini-from-review')?.addEventListener('click', () => {
    openExternalUrl(getGeminiChatUrl());
  });
  document.getElementById('btn-fill-gemini-review')?.addEventListener('click', () => {
    openAndFillGemini(activeGeneratedRequest, activeGeneratedPromptText, 'review-gen-feedback');
  });
  document.getElementById('btn-new-gemini-chat')?.addEventListener('click', () => {
    openExternalUrl(DEFAULT_GEMINI_URL);
  });

  // File picker populates import textarea
  document.getElementById('import-review-file')?.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const ta = document.getElementById('import-review-textarea');
      if (ta) ta.value = String(reader.result || '');
      showFeedback('import-review-feedback', `Đã đọc file ${file.name}. Bấm "Nhập JSON Review" để xác thực và lưu.`, 'ok');
    };
    reader.readAsText(file, 'utf-8');
  });

  document.getElementById('btn-import-review')?.addEventListener('click', async () => {
    const rawText = (document.getElementById('import-review-textarea')?.value || '').trim();
    if (!rawText) {
      showFeedback('import-review-feedback', 'Vui lòng dán khối JSON từ Gemini hoặc chọn file .json.', 'err');
      return;
    }

    let parsedJson;
    try {
      parsedJson = parseJsonFromAiText(rawText);
    } catch (err) {
      showFeedback('import-review-feedback', err.message || 'JSON không hợp lệ.', 'err');
      return;
    }

    const res = await sendMessageToBg({
      type: 'IMPORT_AI_REVIEW',
      rawText,
      parsedJson
    });
    if (!res || !res.ok) {
      showFeedback('import-review-feedback', (res && res.error) || 'Nhập Review thất bại.', 'err');
      return;
    }

    const ta = document.getElementById('import-review-textarea');
    if (ta) ta.value = '';
    const fileEl = document.getElementById('import-review-file');
    if (fileEl) fileEl.value = '';

    const rev = res.data && res.data.review;
    if (rev && rev.response_type === 'episode_review' && rev.request_id) {
      lastCompletedRequestIdInUi = rev.request_id;
    }
    const label = rev && rev.response_type === 'weekly_review'
      ? `Review tuần ${rev.week_id}`
      : `Review tập ${rev && rev.episode_id}`;
    showFeedback('import-review-feedback', `Đã nhập thành công ${label}! (request_id: ${rev && rev.request_id})`);
    activeGeneratedRequest = null;
    await refreshState();
  });

  // Summary & Export buttons
  document.getElementById('btn-copy-weekly-md')?.addEventListener('click', async () => {
    const text = document.getElementById('weekly-markdown-preview')?.textContent || '';
    const ok = await copyTextToClipboard(text);
    showFeedback('summary-feedback', ok ? 'Đã sao chép Markdown tóm tắt tuần!' : 'Không sao chép được.', ok ? 'ok' : 'err');
  });

  document.getElementById('btn-download-today-json')?.addEventListener('click', () => {
    const todayDate = (appState && appState.todayDate) || getStudyDateString();
    const todayLog = (appState && appState.todayLog) || { date: todayDate };
    downloadJsonFile(`english-companion-log-${todayDate}.json`, todayLog);
    showFeedback('summary-feedback', `Đã tải log ngày ${todayDate}!`);
  });

  const handleExportAllBackup = async (feedbackId) => {
    const res = await sendMessageToBg({ type: 'EXPORT_ALL_LOGS' });
    if (!res || !res.ok || !res.data) {
      showFeedback(feedbackId, (res && res.error) || 'Không xuất được backup.', 'err');
      return;
    }
    const todayDate = (appState && appState.todayDate) || getStudyDateString();
    downloadJsonFile(`english-companion-backup-${todayDate}.json`, res.data);
    showFeedback(feedbackId, 'Đã xuất toàn bộ dữ liệu sao lưu (.json)!');
  };

  document.getElementById('btn-download-all-json')?.addEventListener('click', () => {
    handleExportAllBackup('summary-feedback');
  });

  // ==================== TAB 3: NOTES LISTENERS ====================

  document.getElementById('notes-search-input')?.addEventListener('input', () => {
    if (appState) renderNotesTab(appState);
  });

  document.getElementById('btn-tab-add-note')?.addEventListener('click', async () => {
    const phraseEl = document.getElementById('tab-note-phrase');
    const ctxEl = document.getElementById('tab-note-context');
    const phrase = (phraseEl?.value || '').trim();
    const context = (ctxEl?.value || '').trim();
    if (!phrase) {
      showFeedback('tab-note-feedback', 'Vui lòng nhập cụm từ muốn lưu.', 'err');
      return;
    }
    const res = await sendMessageToBg({ type: 'ADD_CHILL_NOTE', phrase, context });
    if (!res || !res.ok) {
      showFeedback('tab-note-feedback', (res && res.error) || 'Không lưu được cụm mới.', 'err');
      return;
    }
    if (phraseEl) phraseEl.value = '';
    if (ctxEl) ctxEl.value = '';
    showFeedback('tab-note-feedback', 'Đã lưu cụm mới!');
    await refreshState();
  });

  // ==================== TAB 4: SETTINGS LISTENERS ====================

  document.getElementById('btn-confirm-ticket')?.addEventListener('click', async () => {
    const reasonEl = document.getElementById('ticket-reason-input');
    const reason = (reasonEl?.value || '').trim();
    if (!reason) {
      showFeedback('ticket-feedback', 'Bắt buộc nhập lý do trước khi dùng Vé Bận.', 'err');
      return;
    }
    const res = await sendMessageToBg({ type: 'SAVE_EXCUSED_TICKET', reason });
    if (!res || !res.ok) {
      showFeedback('ticket-feedback', (res && res.error) || 'Không lưu được Vé Bận.', 'err');
      return;
    }
    if (reasonEl) reasonEl.value = '';
    showFeedback('ticket-feedback', 'Đã ghi nhận Vé Bận hôm nay (EXCUSED_TICKET).');
    await refreshState();
  });

  document.getElementById('local-plan-file')?.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const ta = document.getElementById('local-plan-textarea');
      if (ta) ta.value = String(reader.result || '');
      showFeedback('plan-import-feedback', `Đã nạp nội dung ${file.name}. Bấm "Nhập Plan cục bộ" để áp dụng.`);
    };
    reader.readAsText(file, 'utf-8');
  });

  document.getElementById('btn-import-local-plan')?.addEventListener('click', async () => {
    const raw = (document.getElementById('local-plan-textarea')?.value || '').trim();
    if (!raw) {
      showFeedback('plan-import-feedback', 'Vui lòng chọn file hoặc dán JSON Plan.', 'err');
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      showFeedback('plan-import-feedback', `JSON Plan không hợp lệ: ${err.message}`, 'err');
      return;
    }
    const check = validatePlanSchema(parsed);
    if (!check.valid) {
      showFeedback('plan-import-feedback', `Plan sai cấu trúc: ${check.error}`, 'err');
      return;
    }
    const res = await sendMessageToBg({ type: 'IMPORT_LOCAL_PLAN', plan: parsed });
    if (!res || !res.ok) {
      showFeedback('plan-import-feedback', (res && res.error) || 'Không nhập được Plan.', 'err');
      return;
    }
    showFeedback('plan-import-feedback', `Đã áp dụng Plan ${parsed.plan_version}!`);
    await refreshState();
  });

  document.getElementById('btn-settings-export-backup')?.addEventListener('click', () => {
    handleExportAllBackup('settings-reset-feedback');
  });

  document.getElementById('btn-reset-session')?.addEventListener('click', async () => {
    clearPendingNoteSave();
    const res = await sendMessageToBg({ type: 'RESET_LOCAL_DATA', scope: 'session' });
    if (!res || !res.ok) {
      showFeedback('settings-reset-feedback', (res && res.error) || 'Không hủy được phiên đang mở.', 'err');
      return;
    }
    hydratedSessionKey = null;
    showFeedback('settings-reset-feedback', 'Đã hủy phiên đang mở (giữ nguyên toàn bộ log đã lưu).');
    await refreshState();
  });

  document.getElementById('btn-reset-logs')?.addEventListener('click', async () => {
    clearPendingNoteSave();
    const confirmed = window.confirm('Bạn chắc chắn muốn xóa toàn bộ log học tập cục bộ? Hãy xuất Backup JSON trước nếu cần giữ lại.');
    if (!confirmed) return;
    const res = await sendMessageToBg({ type: 'RESET_LOCAL_DATA', scope: 'logs' });
    if (!res || !res.ok) {
      showFeedback('settings-reset-feedback', (res && res.error) || 'Không xóa được log cục bộ.', 'err');
      return;
    }
    hydratedSessionKey = null;
    activeGeneratedRequest = null;
    lastCompletedRequestIdInUi = null;
    episodeErrorTable = [];
    satQuizState = {};
    sunQuizState = {};
    showFeedback('settings-reset-feedback', 'Đã xóa sạch log học tập cục bộ.', 'warn');
    await refreshState();
  });

  // Multi-window synchronization (Side Panel <-> Dashboard tab)
  const SYNC_STORAGE_KEYS = [
    'active_session',
    'daily_logs',
    'review_requests',
    'episode_reviews',
    'weekly_reviews',
    'ai_coach_config'
  ];

  if (chrome.storage && chrome.storage.onChanged && chrome.storage.onChanged.addListener) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes || isSavingLocalDraft) return;
      const touched = Object.keys(changes).some((k) => SYNC_STORAGE_KEYS.includes(k));
      if (!touched) return;
      const sessionChanged = Object.prototype.hasOwnProperty.call(changes, 'active_session');
      if (!sessionChanged && isUserTypingInTextField()) return;
      hydratedSessionKey = null;
      refreshState();
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden || isSavingLocalDraft || isUserTypingInTextField()) return;
    hydratedSessionKey = null;
    refreshState();
  });
}

document.addEventListener('DOMContentLoaded', () => {
  bindListeners();
  const view = new URLSearchParams(location.search).get('view');
  if (view === 'review') switchTab('tab-review');
  if (view === 'checkout') weekendPreviewOverride = true;
  refreshState();
});
