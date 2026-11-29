import {
  EXT_VERSION,
  getStudyDateString,
  getMonthlyTicketQuota,
  countLvl1SavedSteps,
  buildYouGlishUrl,
  buildCambridgeUrl
} from './utils.js';
import { lessonSteps, localCompletedSteps } from './lesson.js';
import './appearance.js';

const DAY_LABELS = {
  0: 'Chủ nhật',
  1: 'Thứ 2',
  2: 'Thứ 3',
  3: 'Thứ 4',
  4: 'Thứ 5',
  5: 'Thứ 6',
  6: 'Thứ 7'
};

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

function setBadge(el, text, toneClass) {
  if (!el) return;
  el.textContent = text;
  el.className = 'pill' + (toneClass ? ` ${toneClass}` : '');
}

function showFeedbackEl(elId, text, isError = false) {
  const el = document.getElementById(elId);
  if (!el) return;
  el.textContent = text;
  el.className = `feedback-msg ${isError ? 'feedback-err' : 'feedback-ok'}`;
  el.classList.remove('hidden');
}

function countMonthlyTicketsUsed(allLogsObj, studyDateStr) {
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

function collectPreviousChunks(state) {
  const today = state.todayDate || '';
  const list = [];
  const seen = new Set();

  const candidates = Array.isArray(state.recentChunks)
    ? state.recentChunks
    : (Array.isArray(state.yesterdayNotes) ? state.yesterdayNotes : []);

  for (const item of candidates) {
    if (!item || !item.phrase) continue;
    if (item.date && today && item.date >= today) continue;
    const key = `${item.phrase}|${item.date || ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      list.push(item);
    }
    if (list.length >= 3) return list;
  }

  if (state.allLogs && typeof state.allLogs === 'object') {
    const dates = Object.keys(state.allLogs)
      .filter((d) => !today || d < today)
      .sort((a, b) => b.localeCompare(a));
    for (const d of dates) {
      const log = state.allLogs[d];
      const notes = log && Array.isArray(log.notes) ? log.notes : [];
      for (let i = notes.length - 1; i >= 0; i--) {
        const n = notes[i];
        if (!n || !n.phrase) continue;
        const key = `${n.phrase}|${d}`;
        if (!seen.has(key)) {
          seen.add(key);
          list.push({ phrase: n.phrase, context: n.context || '', date: d });
        }
        if (list.length >= 3) return list;
      }
    }
  }

  return list;
}

function renderYesterdayChunks(state) {
  const container = document.getElementById('yesterday-chunks-list');
  if (!container) return;
  container.textContent = '';

  const chunks = collectPreviousChunks(state);
  if (!chunks.length) {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'chunk-meta';
    emptyEl.textContent = 'Chưa có cụm lưu từ những ngày trước.';
    container.appendChild(emptyEl);
    return;
  }

  for (const chunk of chunks) {
    const item = document.createElement('div');
    item.className = 'chunk-item';

    const phraseRow = document.createElement('div');
    phraseRow.className = 'chunk-phrase';
    phraseRow.textContent = chunk.phrase;

    const metaRow = document.createElement('div');
    metaRow.className = 'chunk-meta';
    metaRow.textContent = chunk.date ? `Ngày ${chunk.date} • Bấm mở ngữ cảnh` : 'Bấm mở ngữ cảnh';

    const ctxRow = document.createElement('div');
    ctxRow.className = 'chunk-context hidden';
    ctxRow.textContent = chunk.context ? `Ngữ cảnh: ${chunk.context}` : 'Không có ghi chú ngữ cảnh.';

    item.addEventListener('click', () => {
      ctxRow.classList.toggle('hidden');
    });

    item.appendChild(phraseRow);
    item.appendChild(metaRow);
    item.appendChild(ctxRow);
    container.appendChild(item);
  }
}

function renderStatus(state) {
  const dateLabel = document.getElementById('popup-date-label');
  const dayPill = document.getElementById('popup-day-pill');
  const ticketPill = document.getElementById('popup-ticket-pill');
  const savedStepsPill = document.getElementById('popup-saved-steps-pill');
  const mainBadge = document.getElementById('status-main-badge');

  const todayDate = state.todayDate || getStudyDateString();
  const dow = typeof state.dayOfWeek === 'number' ? state.dayOfWeek : 1;

  if (dateLabel) {
    dateLabel.textContent = `${todayDate} • Mốc 05:00 (v${state.extVersion || EXT_VERSION})`;
  }
  if (dayPill) {
    const label = DAY_LABELS[dow] || 'Ngày học';
    const tone = dow === 6 ? 'pill-info' : (dow === 0 ? 'pill-emerald' : '');
    setBadge(dayPill, label, tone);
  }

  const todayLog = state.todayLog || {};
  const active = state.activeSession || null;
  let epProgress = todayLog.episode_progress || null;
  let rawMain = todayLog.main_task || null;
  if (active && active.date) {
    const pinnedLog = (state.allLogs && state.allLogs[active.date]) || (active.date === todayDate ? todayLog : null);
    if (pinnedLog) {
      epProgress =
        (active.episodeId && pinnedLog.episodes_by_id && pinnedLog.episodes_by_id[active.episodeId]) ||
        pinnedLog.episode_progress ||
        null;
      rawMain = pinnedLog.main_task || null;
    } else {
      epProgress = null;
      rawMain = null;
    }
  }
  const matchedMain =
    rawMain && epProgress && (!rawMain.episode_id || rawMain.episode_id === epProgress.episode_id)
      ? rawMain
      : (rawMain && !epProgress && !active ? rawMain : null);
  const mainTask = todayLog.main_task || null;
  const stepCounts = countLvl1SavedSteps(epProgress, matchedMain);
  if (epProgress?.local_media) {
    stepCounts.saved = localCompletedSteps(epProgress, epProgress.level);
    stepCounts.total = lessonSteps(epProgress.level).length;
  }

  if (savedStepsPill) {
    const tone = stepCounts.saved >= stepCounts.total ? 'pill-emerald' : (stepCounts.saved > 0 ? 'pill-info' : '');
    setBadge(savedStepsPill, `Đã lưu: ${stepCounts.saved}/${stepCounts.total} bước`, tone);
  }

  if (ticketPill) {
    const quota = Number.isInteger(state.monthlyTicketQuota)
      ? state.monthlyTicketQuota
      : getMonthlyTicketQuota(todayDate, state.activePlan);
    const used = countMonthlyTicketsUsed(state.allLogs, todayDate);
    setBadge(ticketPill, `Vé tháng: ${used}/${quota}`, used > 0 ? 'pill-warn' : '');
  }

  const weekSummary = state.weekSummary || {};
  if (state.activeSession) {
    const curStep = Number(state.activeSession.currentStep) || 1;
    const level = state.activeSession.level || 1;
    setBadge(mainBadge, `LVL ${level} · Bước ${curStep}/${lessonSteps(level).length}`, 'pill-info');
  } else if (mainTask && mainTask.status === 'COMPLETED') {
    setBadge(mainBadge, 'Đã hoàn thành', 'pill-emerald');
  } else if (mainTask && mainTask.status === 'EXCUSED_TICKET') {
    setBadge(mainBadge, 'Đã dùng Vé bận', 'pill-warn');
  } else if (mainTask && mainTask.status === 'STOPPED_EARLY') {
    setBadge(mainBadge, 'Dừng sớm', 'pill-warn');
  } else if (mainTask && mainTask.status === 'CRASHED') {
    setBadge(mainBadge, 'Gián đoạn', 'pill-danger');
  } else if (dow === 6) {
    setBadge(mainBadge, 'Checkout Thứ 7', 'pill-info');
  } else if (dow === 0) {
    setBadge(
      mainBadge,
      weekSummary.sundayRestUnlocked ? 'Nghỉ ngơi CN' : 'Ôn lại lỗi CN',
      weekSummary.sundayRestUnlocked ? 'pill-emerald' : 'pill-warn'
    );
  } else {
    setBadge(mainBadge, 'Chưa bắt đầu', '');
  }
}

async function refreshPopupState() {
  const res = await sendMessageToBg({ type: 'GET_STATE' });
  if (!res || !res.ok || !res.data) {
    showFeedbackEl('popup-open-feedback', (res && res.error) || 'Không tải được trạng thái.', true);
    return;
  }
  renderStatus(res.data);
  renderYesterdayChunks(res.data);
}

function openExternalUrl(url) {
  if (chrome.tabs && chrome.tabs.create) {
    chrome.tabs.create({ url });
  } else {
    window.open(url, '_blank', 'noopener');
  }
}

function openDashboardTab() {
  const url = chrome.runtime.getURL('dashboard.html');
  if (chrome.tabs && chrome.tabs.create) {
    chrome.tabs.create({ url });
  } else {
    window.open(url, '_blank', 'noopener');
  }
}

async function openSidePanelOrFallback() {
  if (chrome.sidePanel && typeof chrome.sidePanel.open === 'function' && chrome.windows && chrome.windows.getCurrent) {
    try {
      const win = await chrome.windows.getCurrent();
      if (win && typeof win.id === 'number') {
        await chrome.sidePanel.open({ windowId: win.id });
        window.close();
        return;
      }
    } catch {
      // Fallback to full dashboard tab below
    }
  }
  openDashboardTab();
}

function initPopupListeners() {
  const phraseInput = document.getElementById('chill-phrase-input');
  const contextInput = document.getElementById('chill-context-input');
  const btnSave = document.getElementById('btn-save-chill-note');
  const btnYouGlish = document.getElementById('btn-popup-youglish');
  const btnCambridge = document.getElementById('btn-popup-cambridge');
  const btnSidePanel = document.getElementById('btn-open-sidepanel');
  const btnDashboard = document.getElementById('btn-open-dashboard');

  if (btnSidePanel) {
    btnSidePanel.addEventListener('click', () => {
      openSidePanelOrFallback();
    });
  }

  if (btnDashboard) {
    btnDashboard.addEventListener('click', () => {
      openDashboardTab();
    });
  }

  if (btnSave) {
    btnSave.addEventListener('click', async () => {
      const phrase = (phraseInput ? phraseInput.value : '').trim();
      const context = (contextInput ? contextInput.value : '').trim();
      if (!phrase) {
        showFeedbackEl('popup-note-feedback', 'Vui lòng nhập cụm hoặc câu muốn lưu.', true);
        return;
      }
      btnSave.disabled = true;
      const res = await sendMessageToBg({
        type: 'ADD_CHILL_NOTE',
        phrase,
        context
      });
      btnSave.disabled = false;

      if (!res || !res.ok) {
        showFeedbackEl('popup-note-feedback', (res && res.error) || 'Không lưu được cụm.', true);
        return;
      }
      if (phraseInput) phraseInput.value = '';
      if (contextInput) contextInput.value = '';
      showFeedbackEl('popup-note-feedback', 'Đã lưu cụm vào sổ tay hôm nay!');
      await refreshPopupState();
    });
  }

  if (btnYouGlish) {
    btnYouGlish.addEventListener('click', () => {
      const phrase = (phraseInput ? phraseInput.value : '').trim() || 'english';
      openExternalUrl(buildYouGlishUrl(phrase));
    });
  }

  if (btnCambridge) {
    btnCambridge.addEventListener('click', () => {
      const phrase = (phraseInput ? phraseInput.value : '').trim() || 'english';
      openExternalUrl(buildCambridgeUrl(phrase));
    });
  }
}

document.addEventListener('DOMContentLoaded', () => {
  initPopupListeners();
  refreshPopupState();
});
