// background.js - MV3 service worker (ES module, 100% local-first, zero GitHub network calls, always UTC+7).
// Storage keys (chrome.storage.local): deviceId, active_plan, pending_plan, active_session,
// daily_logs { 'YYYY-MM-DD': log }, recent_chunks[], ai_coach_config, review_requests {},
// episode_reviews {}, weekly_reviews {}.
// Legacy keys gh_config / sync_queue are never exported or sent over the network.

import {
  EXT_VERSION,
  STUDY_DAY_ROLLOVER_HOUR,
  LVL1_MIN_DURATION_MIN,
  getVietnamDateString,
  getVietnamIsoTimestamp,
  getStudyDateString,
  getStudyDayOfWeek,
  getStudyWeekId,
  getMonthlyTicketQuota,
  isValidTimestampMmss,
  deriveEpisodeTitleFromUrl,
  deriveEpisodeId,
  makeCheckoutItemKey,
  getCheckoutReference,
  evaluateCheckoutAnswer,
  buildEpisodeReviewPrompt,
  buildWeeklyReviewPrompt,
  parseJsonFromAiText,
  validateReviewPayload,
  mergeDailyLog,
  createDefaultPlan,
  validatePlanSchema
} from './utils.js';
import {
  isLessonLevel, lessonSteps, isSegmentStep, validateLocalMedia,
  localCompletedSteps, compareDictation, segmentText, formatMediaTime, reviewSegmentWork, missingSegmentPositions,
  WATCH_READY_RATIO
} from './lesson.js';
import { loadRecording } from './audio-store.js';
import { GEMINI_ORIGIN, canonicalYoutubeUrl, geminiUrl, youtubeVideoId } from './web-bridge.js';

const HEARTBEAT_ALARM = 'session_heartbeat';
const FLUSH_ALARM = 'daily_flush';
const STALE_MS = 6 * 3600 * 1000;
const DEFAULT_COACH_CONFIG = {
  geminiChatUrl: 'https://gemini.google.com/app',
  skillName: 'English Companion Coach'
};

const store = chrome.storage.local;

let storageQueue = Promise.resolve();
function withStorageLock(fn) {
  const run = storageQueue.then(() => fn(), () => fn());
  storageQueue = run.then(() => undefined, () => undefined);
  return run;
}

if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}

// ---------- Storage & ID helpers ----------

async function getKey(key, fallback) {
  const o = await store.get(key);
  return o[key] === undefined ? fallback : o[key];
}

function randomHex4() {
  const b = crypto.getRandomValues(new Uint8Array(2));
  return Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
}

function randomHex8() {
  const b = crypto.getRandomValues(new Uint8Array(4));
  return Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isValidHttpUrl(str) {
  if (typeof str !== 'string') return false;
  try {
    const u = new URL(str.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizeErrorRows(rows, dateStr, episodeId = '') {
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (let idx = 0; idx < rows.length; idx++) {
    const r = rows[idx];
    if (!isPlainObject(r)) continue;
    const mmss = String(r.timestamp_mmss || r.mmss || r.timestamp || r.time || '').trim();
    const heard = String(r.heard || r.heard_text || r.learner_wrote || '').trim();
    const actual = getCheckoutReference(r);
    const issueType = String(r.issue_type || r.error_type || r.type || 'vocab').trim();
    const note = String(r.note || r.question || '').trim();
    const id = String(r.id || `${dateStr}_${episodeId || 'ep'}_${mmss.replace(/:/g, '-') || 'row'}_${idx + 1}`).trim();
    out.push({
      ...r,
      id,
      timestamp_mmss: mmss,
      mmss,
      heard,
      actual,
      target_sentence: actual,
      issue_type: issueType,
      error_type: issueType,
      note
    });
  }
  return out;
}

async function ensureDefaultsUnlocked() {
  const o = await store.get(['deviceId', 'active_plan', 'active_session', 'ai_coach_config']);
  const patch = {};
  if (!o.deviceId) patch.deviceId = `dev_${randomHex8()}`;

  const curPlan = o.active_plan;
  if (
    !curPlan ||
    !isPlainObject(curPlan) ||
    curPlan.plan_version === '2026-W49' ||
    curPlan.plan_version === '2026-W49-v1'
  ) {
    patch.active_plan = createDefaultPlan();
  }

  if (!o.ai_coach_config || !isPlainObject(o.ai_coach_config)) {
    patch.ai_coach_config = { ...DEFAULT_COACH_CONFIG };
  }

  if (isPlainObject(o.active_session)) {
    const s = { ...o.active_session };
    let changed = false;
    if (!s.sessionId) {
      s.sessionId = `sess_${s.startedAtMs || Date.now()}_${randomHex4()}`;
      changed = true;
    }
    const rawUrl = String(s.episodeUrl || s.episode_url || '').trim();
    if (!s.episodeUrl && rawUrl) {
      s.episodeUrl = rawUrl;
      changed = true;
    }
    const studyDate = s.date || getStudyDateString();
    if (!s.date) {
      s.date = studyDate;
      changed = true;
    }
    if (!s.episodeTitle) {
      s.episodeTitle = s.episode_title || deriveEpisodeTitleFromUrl(rawUrl);
      s.episode_title = s.episodeTitle;
      changed = true;
    }
    if (!s.episodeId) {
      s.episodeId = deriveEpisodeId(rawUrl || s.episodeTitle || 'legacy', studyDate);
      changed = true;
    }
    if (!Number.isFinite(Number(s.durationMin)) || Number(s.durationMin) <= 0) {
      s.durationMin = LVL1_MIN_DURATION_MIN;
      changed = true;
    }
    if (!Number.isInteger(s.currentStep) || s.currentStep < 1 || s.currentStep > lessonSteps(s.level || 1).length) {
      s.currentStep = 1;
      changed = true;
    }
    if (changed) patch.active_session = s;
  }

  if (Object.keys(patch).length) await store.set(patch);
}

export function ensureDefaults() {
  return withStorageLock(() => ensureDefaultsUnlocked());
}

async function getLogs() {
  const logs = await getKey('daily_logs', {});
  return isPlainObject(logs) ? logs : {};
}

async function buildMeta(date) {
  const [deviceId, plan] = await Promise.all([
    getKey('deviceId', ''),
    getKey('active_plan', createDefaultPlan())
  ]);
  return { date, deviceId, ext_version: EXT_VERSION, plan_version: plan.plan_version };
}

/** Merge a section into the local daily log for `date` and persist. */
async function saveLocalSection(date, key, data) {
  const logs = await getLogs();
  const meta = await buildMeta(date);
  logs[date] = mergeDailyLog(logs[date] || {}, key, data, meta);
  await store.set({ daily_logs: logs });
  return { log: logs[date], meta };
}

// ---------- Week summary & error notebook aggregation ----------

function findMatchedErrorItem(r, errorItems) {
  if (!r || !Array.isArray(errorItems) || !errorItems.length) return null;
  if (typeof r.item_key === 'string' && r.item_key.trim()) {
    const k = r.item_key.trim();
    const byKey = errorItems.find(it => it.item_key === k);
    if (byKey) return byKey;
  }
  const rDate = String(r.date || '').trim();
  const rEp = String(r.episode_id || r.episodeId || '').trim();
  const rId = String(r.id || r.item_id || '').trim();

  if (rDate && rEp && rId) {
    const exactKey = makeCheckoutItemKey(rDate, rEp, rId);
    const byExact = errorItems.find(it => it.item_key === exactKey);
    if (byExact) return byExact;
  }
  if (rDate || rEp) {
    const matches = errorItems.filter(
      it => (!rDate || it.date === rDate) && (!rEp || it.episode_id === rEp) && it.id === rId
    );
    return matches.length === 1 ? matches[0] : null;
  }
  if (!rId) return null;
  const directKeyMatch = errorItems.find(it => it.item_key === rId);
  if (directKeyMatch) return directKeyMatch;
  const byId = errorItems.filter(it => it.id === rId);
  return byId.length === 1 ? byId[0] : null;
}

function resolveCheckoutResultKey(r, errorItems) {
  if (!isPlainObject(r)) return null;
  if (typeof r.item_key === 'string' && r.item_key.trim()) {
    return r.item_key.trim();
  }
  const matched = findMatchedErrorItem(r, errorItems);
  if (matched) return matched.item_key;

  const rDate = String(r.date || '').trim();
  const rEp = String(r.episode_id || r.episodeId || '').trim();
  const rId = String(r.id || r.item_id || '').trim();

  if (rDate || rEp) {
    const matches = errorItems.filter(
      it => (!rDate || it.date === rDate) && (!rEp || it.episode_id === rEp) && it.id === rId
    );
    if (matches.length > 1) return null;
    return makeCheckoutItemKey(rDate, rEp, rId);
  }
  if (!rId) return null;
  if (errorItems.some(it => it.id === rId)) {
    return null; // Ambiguous bare ID when 2+ error rows share the same raw id
  }
  return `::${rId}`;
}

function expandStoredFailedToKeys(wc, errorItems) {
  if (!isPlainObject(wc)) return [];
  if (Array.isArray(wc.failed_item_keys)) {
    return wc.failed_item_keys.map(String).filter(Boolean);
  }
  if (!Array.isArray(wc.failed_item_ids)) return [];
  const keys = [];
  for (const rawTok of wc.failed_item_ids) {
    const tok = String(rawTok || '').trim();
    if (!tok) continue;
    if (errorItems.some(it => it.item_key === tok)) {
      keys.push(tok);
      continue;
    }
    const matches = errorItems.filter(it => it.id === tok);
    if (matches.length) {
      for (const m of matches) keys.push(m.item_key);
    } else {
      keys.push(`::${tok}`);
    }
  }
  return keys;
}

function formatFailedKeysAsIds(failedKeys, errorItems) {
  const rawIdCounts = new Map();
  for (const it of errorItems) {
    rawIdCounts.set(it.id, (rawIdCounts.get(it.id) || 0) + 1);
  }
  return (Array.isArray(failedKeys) ? failedKeys : []).map((k) => {
    const it = errorItems.find(x => x.item_key === k);
    if (it) {
      return (rawIdCounts.get(it.id) || 0) > 1 ? it.item_key : it.id;
    }
    return k.startsWith('::') ? k.slice(2) : k;
  });
}

function requireCheckoutDay(dayType, expectedStudyDate) {
  const now = new Date();
  const day = getStudyDayOfWeek(now);
  const studyDate = getStudyDateString(now);
  if ((dayType === 'SATURDAY' && day !== 6) || (dayType === 'SUNDAY' && day !== 0) ||
      (expectedStudyDate && expectedStudyDate !== studyDate)) {
    throw new Error('Ngày học đã đổi hoặc đang ở chế độ xem trước. Chỉ lưu vào đúng ngày Checkout, tính từ 05:00.');
  }
  return studyDate;
}

function refreshSavedCheckout(wc, errorItems) {
  if (!wc || !Array.isArray(wc.results)) return wc;
  const results = wc.results.filter(isPlainObject).map(r => {
    const item = findMatchedErrorItem(r, errorItems);
    if (!item?.target_sentence) return { ...r, passed: false, accuracy_pct: null };
    if (typeof r.submitted_text !== 'string') {
      return item.checkout_reference_confirmed ? { ...r, passed: false, accuracy_pct: null } : r;
    }
    const grade = evaluateCheckoutAnswer(r.submitted_text, item.target_sentence);
    return { ...r, passed: r.passed === true && grade.passed, accuracy_pct: grade.accuracyPct };
  });
  return { ...wc, results };
}

export function computeWeekSummary(logs, _activePlan, weeklyReviews, studyDateOrWeekId) {
  const weekId =
    typeof studyDateOrWeekId === 'string' && /^\d{4}-W\d{2}$/.test(studyDateOrWeekId.trim())
      ? studyDateOrWeekId.trim()
      : getStudyWeekId(studyDateOrWeekId || getStudyDateString());
  const allLogs = isPlainObject(logs) ? logs : {};
  const review = isPlainObject(weeklyReviews) ? weeklyReviews[weekId] || null : null;
  const reviewItems = review && Array.isArray(review.items) ? review.items : [];

  const datesInWeek = Object.keys(allLogs)
    .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && getStudyWeekId(d) === weekId)
    .sort((a, b) => a.localeCompare(b));

  const episodes = [];
  const errorItems = [];
  const seenErrKeys = new Set();
  let saturdayCheckout = null;
  let sundayCheckout = null;

  function pushErrorRows(rawRows, dateStr, epId, epTitle, epUrl) {
    if (!Array.isArray(rawRows)) return;
    for (let idx = 0; idx < rawRows.length; idx++) {
      const row = rawRows[idx];
      if (!isPlainObject(row)) continue;
      const ts = String(row.timestamp_mmss || row.mmss || row.timestamp || row.time || '').trim();
      if (!isValidTimestampMmss(ts)) continue;
      const id = String(row.id || `${dateStr}_${epId || 'ep'}_${ts.replace(/:/g, '-')}_${idx}`).trim();
      const dedupeKey = makeCheckoutItemKey(dateStr, epId, id);
      if (seenErrKeys.has(dedupeKey)) continue;
      seenErrKeys.add(dedupeKey);

      const aiMatch = reviewItems.find(
        ri => ri && (
          ri.item_key === dedupeKey ||
          ri.id === dedupeKey ||
          (
            (!ri.date || ri.date === dateStr) &&
            (!ri.episode_id || !epId || ri.episode_id === epId) &&
            (ri.id === id || ri.timestamp_mmss === ts)
          )
        )
      );
      const confirmed = allLogs[dateStr]?.checkout_references?.[dedupeKey];
      const actual = typeof confirmed === 'string' ? confirmed : getCheckoutReference(row);
      const heard = String(row.heard || row.heard_text || row.learner_wrote || '').trim();
      const issueType = String(row.issue_type || row.error_type || row.type || (aiMatch && aiMatch.issue_type) || 'vocab').trim();
      const note = String(row.note || row.question || '').trim();

      errorItems.push({
        ...(aiMatch || {}),
        ...row,
        id,
        item_key: dedupeKey,
        date: dateStr,
        episode_id: epId || row.episode_id || '',
        episode_title: epTitle,
        episode_url: epUrl,
        timestamp_mmss: ts,
        mmss: ts,
        heard,
        actual,
        target_sentence: actual,
        checkout_reference_confirmed: typeof confirmed === 'string',
        issue_type: issueType,
        error_type: issueType,
        type: issueType,
        note
      });
    }
  }

  for (const dateStr of datesInWeek) {
    const log = allLogs[dateStr] || {};
    const epProg = isPlainObject(log.episode_progress) ? log.episode_progress : null;
    const epMap = isPlainObject(log.episodes_by_id) ? log.episodes_by_id : null;
    const mt = isPlainObject(log.main_task) ? log.main_task : null;
    const mtOut = mt && isPlainObject(mt.output) ? mt.output : {};

    const wc = isPlainObject(log.weekend_checkout) ? log.weekend_checkout : null;
    if (wc) {
      const day = getStudyDayOfWeek(`${dateStr}T12:00:00+07:00`);
      if (wc.day_type === 'SATURDAY' && day === 6) saturdayCheckout = wc;
      else if (wc.day_type === 'SUNDAY' && day === 0) sundayCheckout = wc;
    }

    const epEntries = epMap ? Object.entries(epMap).filter(([, val]) => isPlainObject(val)) : [];

    if (epEntries.length > 0) {
      const knownEpIds = new Set();
      for (const [epKey, epItem] of epEntries) {
        const epId = String(epItem.episode_id || epKey).trim();
        if (epId) knownEpIds.add(epId);
        const epTitle = String(epItem.episode_title || epItem.episodeTitle || deriveEpisodeTitleFromUrl(epItem.episode_url || '')).trim();
        const epUrl = String(epItem.episode_url || epItem.episodeUrl || '').trim();
        const epStatus = String(
          epItem.status ||
          (mt && mt.episode_id === epId ? mt.status : '') ||
          (epProg && epProg.episode_id === epId && epProg.status ? epProg.status : '') ||
          (mt && !mt.episode_id && mt.status ? mt.status : 'IN_PROGRESS')
        ).toUpperCase();
        episodes.push({
          ...epItem,
          date: dateStr,
          episode_id: epId,
          episode_title: epTitle,
          episode_url: epUrl,
          status: epStatus,
          notes: log.notes || []
        });
        pushErrorRows(epItem.error_table, dateStr, epId, epTitle, epUrl);
      }
      if (epProg && Array.isArray(epProg.error_table)) {
        const epUrl = String(epProg.episode_url || epProg.episodeUrl || '').trim();
        const epProgId = String(epProg.episode_id || (epUrl ? deriveEpisodeId(epUrl, dateStr) : '')).trim();
        if (epProgId && !knownEpIds.has(epProgId)) {
          const epTitle = String(epProg.episode_title || epProg.episodeTitle || '').trim();
          pushErrorRows(epProg.error_table, dateStr, epProgId, epTitle, epUrl);
        }
      }
      if (Array.isArray(mtOut.error_table)) {
        const mtUrl = String(mt?.episode_url || mt?.episodeUrl || mtOut.episode_url || mtOut.episodeUrl || '').trim();
        const mtEpId = String(mt?.episode_id || (mtUrl ? deriveEpisodeId(mtUrl, dateStr) : '')).trim();
        if (mtEpId && !knownEpIds.has(mtEpId)) {
          pushErrorRows(mtOut.error_table, dateStr, mtEpId, mt?.episode_title || '', mtUrl);
        }
      }
    } else {
      const epTitle = String(
        (epProg && (epProg.episode_title || epProg.episodeTitle)) ||
        (mt && (mt.episode_title || mt.episodeTitle)) ||
        mtOut.episode_title || mtOut.episodeTitle || ''
      ).trim();
      const epUrl = String(
        (epProg && (epProg.episode_url || epProg.episodeUrl)) ||
        (mt && (mt.episode_url || mt.episodeUrl)) ||
        mtOut.episode_url || mtOut.episodeUrl || ''
      ).trim();
      const epId = String(
        (epProg && epProg.episode_id) ||
        (mt && mt.episode_id) ||
        (epUrl ? deriveEpisodeId(epUrl, dateStr) : `v1_${dateStr}`)
      ).trim();

      const isWeekendOnlyTask = mt && (mt.task_id === 'saturday_checkout' || mt.task_id === 'sunday_retest');
      if (epProg || (mt && !isWeekendOnlyTask)) {
        episodes.push({
          ...log,
          date: dateStr,
          episode_id: epId,
          episode_title: epTitle,
          episode_url: epUrl,
          status: mt && mt.status ? mt.status : (epProg ? 'IN_PROGRESS' : 'NONE')
        });
      }

      if (epProg && Array.isArray(epProg.error_table)) {
        pushErrorRows(epProg.error_table, dateStr, epId, epTitle, epUrl);
      }
      if (Array.isArray(mtOut.error_table)) {
        pushErrorRows(mtOut.error_table, dateStr, epId, epTitle, epUrl);
      }
    }
  }

  for (const episode of episodes) {
    episode.rewatched = allLogs[episode.date]?.checkout_rewatch?.[episode.episode_id] === true;
  }
  const rewatchedAll = episodes.length > 0 && episodes.every(episode => episode.rewatched);
  saturdayCheckout = refreshSavedCheckout(saturdayCheckout, errorItems);
  sundayCheckout = refreshSavedCheckout(sundayCheckout, errorItems);
  const allErrorKeys = errorItems.map(x => x.item_key);
  const satPassedKeys = new Set(
    (saturdayCheckout && Array.isArray(saturdayCheckout.results) ? saturdayCheckout.results : [])
      .filter(r => r && r.passed === true)
      .map(r => resolveCheckoutResultKey(r, errorItems))
      .filter(Boolean)
  );
  const satMissingKeys = allErrorKeys.filter(k => !satPassedKeys.has(k));
  const satExplicitFailedKeys = expandStoredFailedToKeys(saturdayCheckout, errorItems);
  const satCombinedFailedKeys = Array.from(new Set([...satExplicitFailedKeys, ...satMissingKeys]));

  const satUnlocked = Boolean(
    saturdayCheckout &&
    saturdayCheckout.rewatched_all === true &&
    Array.isArray(saturdayCheckout.results) &&
    Array.isArray(saturdayCheckout.failed_item_ids) &&
    saturdayCheckout.failed_item_ids.length === 0 &&
    satCombinedFailedKeys.length === 0 &&
    (episodes.length > 0 || errorItems.length > 0)
  );

  let remainingFailedKeys = [];
  if (satUnlocked) {
    remainingFailedKeys = [];
  } else if (saturdayCheckout) {
    const baseFailed = [...satCombinedFailedKeys];
    if (sundayCheckout && Array.isArray(sundayCheckout.results)) {
      const sunPassedKeys = new Set(
        sundayCheckout.results
          .filter(r => r && r.passed === true)
          .map(r => resolveCheckoutResultKey(r, errorItems))
          .filter(Boolean)
      );
      const sunFailedKeys = expandStoredFailedToKeys(sundayCheckout, errorItems);
      const set = new Set(baseFailed.filter(k => !sunPassedKeys.has(k)));
      for (const fk of sunFailedKeys) if (!sunPassedKeys.has(fk)) set.add(fk);
      remainingFailedKeys = Array.from(set);
    } else {
      remainingFailedKeys = baseFailed;
    }
  } else if (sundayCheckout && Array.isArray(sundayCheckout.results)) {
    const sunPassedKeys = new Set(
      sundayCheckout.results
        .filter(r => r && r.passed === true)
        .map(r => resolveCheckoutResultKey(r, errorItems))
        .filter(Boolean)
    );
    const sunFailedKeys = expandStoredFailedToKeys(sundayCheckout, errorItems);
    const set = new Set(allErrorKeys.filter(k => !sunPassedKeys.has(k)));
    for (const fk of sunFailedKeys) if (!sunPassedKeys.has(fk)) set.add(fk);
    remainingFailedKeys = Array.from(set);
  } else {
    remainingFailedKeys = [...allErrorKeys];
  }

  const sunUnlocked = Boolean(
    sundayCheckout &&
    Array.isArray(sundayCheckout.results) &&
    Array.isArray(sundayCheckout.failed_item_ids) &&
    sundayCheckout.failed_item_ids.length === 0 &&
    remainingFailedKeys.length === 0 &&
    (Boolean(sundayCheckout.rewatched_all) || Boolean(saturdayCheckout && saturdayCheckout.rewatched_all)) &&
    (episodes.length > 0 || errorItems.length > 0 || sundayCheckout.results.length > 0)
  );

  const remainingFailedIds = formatFailedKeysAsIds(remainingFailedKeys, errorItems);

  return {
    weekId,
    episodes,
    errorItems,
    saturdayCheckout,
    sundayCheckout,
    rewatchedAll,
    sundayRestUnlocked: satUnlocked || sunUnlocked,
    remainingFailedIds,
    remainingFailedKeys
  };
}

// ---------- Session & alarms ----------

async function recoverStaleSessionUnlocked() {
  const s = await getKey('active_session', null);
  if (!s || !isPlainObject(s)) return false;
  const currentStudyDate = getStudyDateString();
  const isOlderStudyDay = Boolean(s.date) && currentStudyDate > s.date;
  const lastActivity = Number(s.lastActivityMs || s.lastHeartbeatMs || s.startedAtMs || 0);
  const isOverMaxIdle = Date.now() - lastActivity > STALE_MS;
  if (!(isOverMaxIdle && isOlderStudyDay)) return false;

  const studyDate = s.date || currentStudyDate;
  const epUrl = String(s.episodeUrl || s.episode_url || '').trim();
  const epTitle = String(s.episodeTitle || s.episode_title || '').trim() || deriveEpisodeTitleFromUrl(epUrl);
  const episodeId = String(s.episodeId || deriveEpisodeId(epUrl || epTitle, studyDate)).trim();
  const endedAt = getVietnamIsoTimestamp(new Date(lastActivity || Date.now()));
  const durationSecHidden = Math.max(0, Math.round(((lastActivity || Date.now()) - (s.startedAtMs || Date.now())) / 1000));

  const main = {
    task_id: s.taskId || 'lvl1_episode',
    mode: s.mode || 'MOVIE_LVL1',
    status: 'CRASHED',
    episode_id: episodeId,
    started_at: s.startedAtIso,
    ended_at: endedAt,
    duration_sec_hidden: durationSecHidden,
    ...(epUrl ? { episode_url: epUrl } : {}),
    ...(epTitle ? { episode_title: epTitle } : {})
  };

  const logs = await getLogs();
  const existingLog = logs[studyDate] || {};
  const meta = await buildMeta(studyDate);
  let nextLog = existingLog;
  const prevById = isPlainObject(existingLog.episodes_by_id?.[episodeId]) ? existingLog.episodes_by_id[episodeId] : {};
  nextLog = mergeDailyLog(nextLog, 'episodes_by_id', {
    [episodeId]: {
      ...prevById,
      episode_id: episodeId,
      episode_url: epUrl,
      episode_title: epTitle,
      status: prevById.status === 'COMPLETED' ? 'COMPLETED' : 'CRASHED',
      ended_at: endedAt
    }
  }, meta);

  const history = Array.isArray(nextLog.main_task_history) ? [...nextLog.main_task_history, main] : [main];
  nextLog.main_task_history = history;

  if (!(existingLog.main_task && existingLog.main_task.status === 'COMPLETED')) {
    nextLog = mergeDailyLog(nextLog, 'main_task', main, meta);
  }
  logs[studyDate] = nextLog;

  await store.set({ daily_logs: logs, active_session: null });
  await store.remove('active_session').catch(() => {});
  if (chrome.alarms && chrome.alarms.clear) {
    await chrome.alarms.clear(HEARTBEAT_ALARM).catch(() => {});
  }
  return true;
}

export function recoverStaleSession() {
  return withStorageLock(() => recoverStaleSessionUnlocked());
}

/** Schedule daily_flush at next 04:55:00+07:00 Vietnam time (just before 05:00 study day rollover). */
async function scheduleDailyFlush() {
  if (!chrome.alarms || !chrome.alarms.create) return;
  const now = new Date();
  let when = new Date(`${getVietnamDateString(now)}T04:55:00+07:00`).getTime();
  if (when <= now.getTime()) when += 24 * 3600 * 1000;
  await chrome.alarms.create(FLUSH_ALARM, { when, periodInMinutes: 1440 });
}

function lifecycleInit() {
  return withStorageLock(async () => {
    if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
      chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
    }
    await ensureDefaultsUnlocked();
    await recoverStaleSessionUnlocked();
    await scheduleDailyFlush();
    const s = await getKey('active_session', null);
    if (isPlainObject(s) && chrome.alarms && chrome.alarms.create) {
      await chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: 0.5 });
    }
  });
}

if (chrome.runtime && chrome.runtime.onInstalled && chrome.runtime.onInstalled.addListener) {
  chrome.runtime.onInstalled.addListener(() => { lifecycleInit().catch(() => {}); });
}
if (chrome.runtime && chrome.runtime.onStartup && chrome.runtime.onStartup.addListener) {
  chrome.runtime.onStartup.addListener(() => { lifecycleInit().catch(() => {}); });
}
if (chrome.alarms && chrome.alarms.onAlarm && chrome.alarms.onAlarm.addListener) {
  chrome.alarms.onAlarm.addListener(async (alarm) => {
    try {
      await withStorageLock(async () => {
        if (alarm && alarm.name === HEARTBEAT_ALARM) {
          if (await recoverStaleSessionUnlocked()) return;
          const s = await getKey('active_session', null);
          if (!isPlainObject(s) && chrome.alarms.clear) {
            await chrome.alarms.clear(HEARTBEAT_ALARM);
          }
        } else if (alarm && alarm.name === FLUSH_ALARM) {
          await recoverStaleSessionUnlocked();
        }
      });
    } catch { /* alarms must never throw */ }
  });
}

// ---------- Review request helpers ----------

function prepareEpisodeReviewRequest(existingReviewRequests, { episodeId, weekId, studyDate, episodeTitle, episodeUrl, durationMin, pass3ComprehensionPct, note, errorTable, level, segmentAnswers }) {
  const reviewRequests = isPlainObject(existingReviewRequests) ? { ...existingReviewRequests } : {};
  const now = new Date();
  const nowIso = getVietnamIsoTimestamp(now);

  for (const [rid, req] of Object.entries(reviewRequests)) {
    if (isPlainObject(req) && req.request_type === 'episode_review' && req.episode_id === episodeId && req.status === 'PENDING') {
      reviewRequests[rid] = { ...req, status: 'SUPERSEDED', superseded_at: nowIso };
    }
  }

  const requestId = `req_${Date.now()}_${randomHex4()}`;
  const resolvedWeekId = String(weekId || getStudyWeekId(studyDate)).trim();
  const requestRecord = {
    request_id: requestId,
    request_type: 'episode_review',
    episode_id: episodeId,
    week_id: resolvedWeekId,
    study_date: studyDate,
    episode_title: episodeTitle,
    status: 'PENDING',
    created_at: nowIso
  };
  reviewRequests[requestId] = requestRecord;

  const promptText = buildEpisodeReviewPrompt({
    requestId,
    episodeId,
    weekId: resolvedWeekId,
    studyDate,
    episodeTitle,
    episodeUrl,
    durationMin,
    pass3ComprehensionPct,
    note,
    errorTable,
    level,
    segmentAnswers
  });

  return { nextReviewRequests: reviewRequests, requestRecord, promptText };
}

function findEpisodeById(logs, episodeId) {
  const dates = Object.keys(logs).sort((a, b) => b.localeCompare(a));
  for (const dateStr of dates) {
    const log = logs[dateStr];
    if (!isPlainObject(log)) continue;
    if (isPlainObject(log.episodes_by_id) && isPlainObject(log.episodes_by_id[episodeId])) {
      return { dateStr, ep: log.episodes_by_id[episodeId] };
    }
    if (isPlainObject(log.episode_progress)) {
      const ep = log.episode_progress;
      const derivedId = ep.episode_id || (ep.episode_url ? deriveEpisodeId(ep.episode_url, dateStr) : '');
      if (derivedId === episodeId) {
        return { dateStr, ep };
      }
    }
  }
  return null;
}

function findLatestEpisode(logs, studyDate) {
  const todayLog = logs[studyDate];
  if (isPlainObject(todayLog)) {
    if (isPlainObject(todayLog.episodes_by_id)) {
      const entries = Object.values(todayLog.episodes_by_id).filter(isPlainObject);
      const completed = entries.find(e => e.status === 'COMPLETED');
      if (completed) return { dateStr: studyDate, ep: completed };
      if (entries.length) return { dateStr: studyDate, ep: entries[entries.length - 1] };
    }
    if (isPlainObject(todayLog.episode_progress)) {
      return { dateStr: studyDate, ep: todayLog.episode_progress };
    }
  }
  const dates = Object.keys(logs).sort((a, b) => b.localeCompare(a));
  for (const d of dates) {
    const log = logs[d];
    if (!isPlainObject(log)) continue;
    if (isPlainObject(log.episodes_by_id)) {
      const entries = Object.values(log.episodes_by_id).filter(isPlainObject);
      if (entries.length) return { dateStr: d, ep: entries[entries.length - 1] };
    }
    if (isPlainObject(log.episode_progress)) {
      return { dateStr: d, ep: log.episode_progress };
    }
  }
  return null;
}

function pickLatestRequest(reviewRequests, requestType, weekId) {
  const list = Object.values(reviewRequests || {}).filter(
    r => isPlainObject(r) && r.request_type === requestType && r.status !== 'SUPERSEDED'
  );
  if (!list.length) return null;
  if (requestType === 'weekly_review' && weekId) {
    const sameWeek = list.filter(r => r.week_id === weekId);
    if (sameWeek.length) {
      sameWeek.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
      return sameWeek[0];
    }
  }
  list.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  return list[0];
}

// ---------- Message handlers ----------

async function recentChunksBeforeToday(studyDate) {
  const chunks = await getKey('recent_chunks', []);
  return (Array.isArray(chunks) ? chunks : []).filter(c => c && c.date && c.date < studyDate).slice(0, 5);
}

export const handlers = {
  async GET_STATE() {
    return withStorageLock(async () => {
      await ensureDefaultsUnlocked();
      const now = new Date();
      const studyDate = getStudyDateString(now);
      const yesterdayDate = getStudyDateString(new Date(now.getTime() - 24 * 3600 * 1000));
      const studyWeekId = getStudyWeekId(studyDate);
      const logs = await getLogs();
      const o = await store.get([
        'deviceId',
        'active_session',
        'active_plan',
        'pending_plan',
        'ai_coach_config',
        'review_requests',
        'episode_reviews',
        'weekly_reviews'
      ]);
      const activePlan = o.active_plan || createDefaultPlan();
      const aiCoachConfig = isPlainObject(o.ai_coach_config) ? o.ai_coach_config : { ...DEFAULT_COACH_CONFIG };
      const reviewRequests = isPlainObject(o.review_requests) ? o.review_requests : {};
      const episodeReviews = isPlainObject(o.episode_reviews) ? o.episode_reviews : {};
      const weeklyReviews = isPlainObject(o.weekly_reviews) ? o.weekly_reviews : {};
      const before = await recentChunksBeforeToday(studyDate);
      const weekSummary = computeWeekSummary(logs, activePlan, weeklyReviews, studyDate);

      return {
        deviceId: o.deviceId || '',
        extVersion: EXT_VERSION,
        todayDate: studyDate,
        wallClockDate: getVietnamDateString(now),
        rolloverHour: STUDY_DAY_ROLLOVER_HOUR,
        dayOfWeek: getStudyDayOfWeek(now),
        studyWeekId,
        monthlyTicketQuota: getMonthlyTicketQuota(studyDate, activePlan),
        activeSession: isPlainObject(o.active_session) ? o.active_session : null,
        todayLog: logs[studyDate] || null,
        yesterdayNotes: before,
        recentChunks: before,
        yesterdayDate,
        activePlan,
        pendingPlan: o.pending_plan || null,
        allLogs: logs,
        aiCoachConfig,
        reviewRequests,
        latestEpisodeRequest: pickLatestRequest(reviewRequests, 'episode_review'),
        latestWeeklyRequest: pickLatestRequest(reviewRequests, 'weekly_review', studyWeekId),
        episodeReviews,
        weeklyReview: weeklyReviews[studyWeekId] || null,
        weeklyReviews,
        weekSummary
      };
    });
  },

  async START_SESSION(arg = {}) {
    return withStorageLock(async () => {
      await ensureDefaultsUnlocked();
      await recoverStaleSessionUnlocked();

      const existingSession = await getKey('active_session', null);
      if (existingSession && isPlainObject(existingSession)) {
        throw new Error('Đang có phiên học đang mở. Hãy Hoàn thành hoặc Dừng sớm trước khi mở tập mới!');
      }

      const level = Number(arg.level ?? 1);
      if (!isLessonLevel(level)) throw new Error('Chọn LVL 1–4.');
      const source = ['local', 'youtube'].includes(arg.source) ? arg.source : 'link';
      const local = source !== 'link';
      if (!local && level !== 1) throw new Error('LVL 2–4 cần video/YouTube và phụ đề tiếng Anh .srt.');
      const providedUrl = String(arg.episodeUrl || arg.episode_url || '').trim();
      const youtubeId = source === 'youtube' ? youtubeVideoId(providedUrl) : '';
      if (source === 'youtube' && !youtubeId) throw new Error('Link video YouTube không hợp lệ.');
      const rawUrl = youtubeId ? canonicalYoutubeUrl(youtubeId) : (local ? '' : providedUrl);
      if (!local && !isValidHttpUrl(rawUrl)) {
        throw new Error('Vui lòng nhập link tập phim hợp lệ (http:// hoặc https://)!');
      }

      const media = local ? validateLocalMedia(arg.localMedia, level) : null;
      const rawDur = media ? media.durationMs / 60000 : (arg.durationMin ?? arg.duration_min ?? arg.episodeDurationMin);
      if (rawDur === undefined || rawDur === null || String(rawDur).trim() === '') {
        throw new Error('Vui lòng xác nhận thời lượng tập phim!');
      }
      const durationMin = Number(rawDur);
      if (!Number.isFinite(durationMin) || durationMin <= 0) {
        throw new Error(`Thời lượng tập phim phải lớn hơn 0 phút.`);
      }

      const nowMs = Date.now();
      const nowDate = new Date(nowMs);
      const studyDate = getStudyDateString(nowDate);
      const epTitle = media?.name || String(arg.episodeTitle || arg.episode_title || '').trim() || deriveEpisodeTitleFromUrl(rawUrl);
      const episodeId = deriveEpisodeId(source === 'local' ? `https://local.invalid/${media.key}` : rawUrl, studyDate);

      const logs = await getLogs();
      const existingLog = logs[studyDate] || {};
      const prevById = isPlainObject(existingLog.episodes_by_id?.[episodeId]) ? existingLog.episodes_by_id[episodeId] : {};
      const legacyMainUrl = String(existingLog.main_task?.episode_url || existingLog.main_task?.output?.episode_url || '').trim();
      const legacyEpUrl = String(existingLog.episode_progress?.episode_url || '').trim();
      const alreadyCompletedSameEp = Boolean(
        prevById.status === 'COMPLETED' ||
        (
          existingLog.main_task?.status === 'COMPLETED' &&
          (
            existingLog.main_task.episode_id === episodeId ||
            (legacyMainUrl && deriveEpisodeId(legacyMainUrl, studyDate) === episodeId) ||
            (existingLog.episode_progress?.episode_id === episodeId) ||
            (legacyEpUrl && deriveEpisodeId(legacyEpUrl, studyDate) === episodeId)
          )
        )
      );
      if (alreadyCompletedSameEp) {
        throw new Error('Tập phim này đã hoàn thành trong ngày học hôm nay. Hãy nhập link tập mới để bắt đầu phiên tiếp theo!');
      }
      if (prevById.level && prevById.level !== level) {
        throw new Error(`Tập đang dở ở LVL ${prevById.level}. Chọn lại level đó để tiếp tục.`);
      }

      const resumeStep =
        Number.isInteger(prevById.current_step) && prevById.current_step >= 1 && prevById.current_step <= lessonSteps(level).length
          ? prevById.current_step
          : 1;

      const sessionId = `sess_${nowMs}_${randomHex4()}`;
      const taskId = `lvl${level}_episode`;
      const mode = `MOVIE_LVL${level}`;
      const verification = source === 'youtube' ? 'youtube_media_metadata'
        : media ? 'local_media_metadata' : 'learner_self_reported';

      const session = {
        sessionId,
        taskId,
        mode,
        level,
        source,
        date: studyDate,
        episodeId,
        episodeUrl: rawUrl,
        episode_url: rawUrl,
        episodeTitle: epTitle,
        episode_title: epTitle,
        durationMin,
        verification_source: verification,
        currentStep: resumeStep,
        startedAtIso: getVietnamIsoTimestamp(nowDate),
        startedAtMs: nowMs,
        lastActivityMs: nowMs,
        lastHeartbeatMs: nowMs
      };

      const epRecord = {
        ...prevById,
        level,
        source,
        ...(media ? { local_media: prevById.local_media || media } : {}),
        episode_id: episodeId,
        episode_title: epTitle,
        episode_url: rawUrl,
        duration_min_self_reported: durationMin,
        verification_source: verification,
        current_step: resumeStep,
        status: 'IN_PROGRESS',
        updated_at: getVietnamIsoTimestamp(nowDate)
      };

      const meta = await buildMeta(studyDate);
      let nextLog = mergeDailyLog(existingLog, 'episodes_by_id', { [episodeId]: epRecord }, meta);
      nextLog = mergeDailyLog(nextLog, 'episode_progress', epRecord, meta);
      logs[studyDate] = nextLog;

      await store.set({ active_session: session, daily_logs: logs });
      if (chrome.alarms && chrome.alarms.create) {
        await chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: 0.5 });
      }

      return { activeSession: session, episodeId, studyDate };
    });
  },

  async SAVE_EPISODE_DRAFT(arg = {}) {
    return withStorageLock(async () => {
      const activeSession = await getKey('active_session', null);
      if (['local', 'youtube'].includes(activeSession?.source)) throw new Error('Hãy tiếp tục trong trình phát của Extension.');
      const reqSid = arg.sessionId !== undefined && arg.sessionId !== null ? String(arg.sessionId).trim() : '';
      if (activeSession && isPlainObject(activeSession)) {
        if (!reqSid || reqSid !== activeSession.sessionId) {
          throw new Error('Phiên học đã thay đổi hoặc thiếu sessionId hợp lệ. Vui lòng tải lại.');
        }
      } else if (reqSid) {
        throw new Error('Phiên học đã kết thúc (sessionId không còn hiệu lực). Vui lòng tải lại.');
      }

      const studyDate = activeSession && activeSession.date ? activeSession.date : getStudyDateString();
      const rawDraft = isPlainObject(arg.draft) ? arg.draft : {};
      const safeDraft = { ...rawDraft };
      delete safeDraft.status;
      delete safeDraft.verification_source;
      delete safeDraft.duration_min_self_reported;
      delete safeDraft.durationMin;

      const logs = await getLogs();
      const existingLog = logs[studyDate] || {};

      const epUrl = String(
        safeDraft.episode_url || safeDraft.episodeUrl ||
        (activeSession && (activeSession.episodeUrl || activeSession.episode_url)) ||
        (existingLog.episode_progress && existingLog.episode_progress.episode_url) || ''
      ).trim();

      const episodeId = String(
        safeDraft.episode_id || safeDraft.episodeId ||
        (activeSession && activeSession.episodeId) ||
        (existingLog.episode_progress && existingLog.episode_progress.episode_id) ||
        (epUrl ? deriveEpisodeId(epUrl, studyDate) : '')
      ).trim();

      const prevById = episodeId && isPlainObject(existingLog.episodes_by_id?.[episodeId])
        ? existingLog.episodes_by_id[episodeId]
        : {};
      const prevEp = (isPlainObject(existingLog.episode_progress) &&
        (!episodeId || !existingLog.episode_progress.episode_id || existingLog.episode_progress.episode_id === episodeId))
        ? existingLog.episode_progress
        : {};

      const epTitle = String(
        safeDraft.episode_title || safeDraft.episodeTitle ||
        (activeSession && (activeSession.episodeTitle || activeSession.episode_title)) ||
        prevById.episode_title || prevEp.episode_title ||
        (epUrl ? deriveEpisodeTitleFromUrl(epUrl) : '')
      ).trim();

      const rawStep = arg.currentStep ?? safeDraft.current_step ?? safeDraft.currentStep ?? activeSession?.currentStep ?? prevById.current_step ?? prevEp.current_step ?? 1;
      const stepNum = Number(rawStep);
      const currentStep = Number.isInteger(stepNum) && stepNum >= 1 && stepNum <= 4 ? stepNum : 1;

      const mergedNote = safeDraft.note !== undefined ? String(safeDraft.note) : String(prevById.note ?? prevEp.note ?? '');
      const step4Saved = safeDraft.step4_saved !== undefined
        ? Boolean(safeDraft.step4_saved)
        : Boolean(prevById.step4_saved || prevEp.step4_saved || mergedNote.trim());

      const rawErrors = safeDraft.error_table !== undefined ? safeDraft.error_table : (prevById.error_table ?? prevEp.error_table ?? []);
      const errorTable = normalizeErrorRows(rawErrors, studyDate, episodeId);
      const nowIso = getVietnamIsoTimestamp();
      const lockedDur = activeSession && Number.isFinite(Number(activeSession.durationMin))
        ? Number(activeSession.durationMin)
        : Number(prevById.duration_min_self_reported ?? prevEp.duration_min_self_reported ?? LVL1_MIN_DURATION_MIN);

      const episodeProgress = {
        ...prevEp,
        ...prevById,
        ...safeDraft,
        ...(episodeId ? { episode_id: episodeId } : {}),
        episode_title: epTitle,
        episode_url: epUrl,
        duration_min_self_reported: lockedDur,
        verification_source: 'learner_self_reported',
        status: prevById.status === 'COMPLETED' ? 'COMPLETED' : 'IN_PROGRESS',
        current_step: currentStep,
        note: mergedNote,
        step4_saved: step4Saved,
        error_table: errorTable,
        updated_at: nowIso
      };

      const meta = await buildMeta(studyDate);
      let nextLog = mergeDailyLog(existingLog, 'episode_progress', episodeProgress, meta);
      if (episodeId) {
        nextLog = mergeDailyLog(nextLog, 'episodes_by_id', { [episodeId]: episodeProgress }, meta);
      }
      logs[studyDate] = nextLog;

      const storePatch = { daily_logs: logs };
      if (activeSession && isPlainObject(activeSession)) {
        const nowMs = Date.now();
        storePatch.active_session = {
          ...activeSession,
          currentStep,
          lastActivityMs: nowMs,
          lastHeartbeatMs: nowMs
        };
      }
      await store.set(storePatch);

      return {
        episodeProgress: nextLog.episode_progress,
        episodeId,
        studyDate,
        currentStep
      };
    });
  },

  async SAVE_LOCAL_LESSON({ sessionId, step, position, passDone, note, comprehension, answer, submitMissing, saveError, errorEntry, removeErrorId } = {}) {
    return withStorageLock(async () => {
      const session = await getKey('active_session', null);
      if (!session || !['local', 'youtube'].includes(session.source) || sessionId !== session.sessionId) {
        throw new Error('Phiên trình phát đã thay đổi.');
      }
      const { date, episodeId, level } = session;
      const logs = await getLogs();
      const log = logs[date];
      const old = log?.episodes_by_id?.[episodeId];
      if (!old?.local_media) throw new Error('Không tìm thấy dữ liệu video.');
      const steps = lessonSteps(level);
      if (!steps.includes(step)) throw new Error('Bước không thuộc level đang học.');
      const next = { ...old, current_step: steps.indexOf(step) + 1 };
      const segments = old.local_media.segments;
      if (position !== undefined) {
        if (!isSegmentStep(step) || !Number.isInteger(position) || position < 0 || position >= segments.length) {
          throw new Error('Đoạn không hợp lệ.');
        }
        next.current_segment_index = position;
        next.segment_positions = { ...old.segment_positions, [step]: position };
      }
      if (typeof passDone === 'boolean' && ['vietsub', 'engsub', 'translate', 'nosub'].includes(step)) {
        next.local_passes = { ...old.local_passes, [step === 'translate' ? 'engsub' : step]: passDone };
      }
      if (typeof note === 'string' && step === 'note') next.note = note.slice(0, 10000);
      if (Number.isFinite(comprehension) && step === 'nosub') {
        next.pass3_comprehension_pct = Math.min(100, Math.max(0, comprehension));
      }
      if (errorEntry && step === 'nosub') {
        const time = String(errorEntry.timestamp_mmss || '').trim();
        const heard = String(errorEntry.heard || '').trim().slice(0, 1000);
        const actual = String(errorEntry.actual || '').trim().slice(0, 1000);
        if (!isValidTimestampMmss(time) || (!heard && !actual)) {
          throw new Error('Nhập mốc mm:ss và phần nghe được hoặc câu Eng-sub.');
        }
        const row = { id: `local_${Date.now()}_${randomHex4()}`, timestamp_mmss: time, heard, actual,
          issue_type: String(errorEntry.issue_type || 'vocab').slice(0, 24) };
        next.error_table = normalizeErrorRows([...(old.error_table || []), row], date, episodeId);
      }
      if (removeErrorId && step === 'nosub') {
        next.error_table = (old.error_table || []).filter(row => row.id !== removeErrorId);
      }
      if (answer !== undefined) {
        const segment = segments[position];
        if (!isSegmentStep(step) || !segment) throw new Error('Chọn đoạn trước khi lưu bài.');
        const sid = segment.segment_id;
        let entry;
        if (step === 'shadowing') {
          const recording = await loadRecording(episodeId, sid);
          if (!recording?.size) throw new Error('Hãy thu âm đoạn này trước.');
          entry = true;
        } else {
          const text = typeof answer === 'string' ? answer.trim().slice(0, 6000) : '';
          if (text) entry = step === 'dictation' ? { text, accuracy: compareDictation(text, segment).accuracyPct } : { text };
        }
        const answers = { ...old.segment_work?.[step] };
        if (entry) answers[sid] = entry;
        else delete answers[sid];
        next.segment_work = { ...old.segment_work, [step]: answers };
        if (step === 'dictation' && saveError && entry && entry.accuracy < 85) {
          const id = `dictation_${sid}`;
          const rows = (old.error_table || []).filter(row => row.id !== id);
          rows.push({ id, timestamp_mmss: formatMediaTime(segment.start_ms), heard: entry.text,
            actual: segmentText(segment), issue_type: 'speed', note: 'Chép chính tả theo đoạn' });
          next.error_table = normalizeErrorRows(rows, date, episodeId);
        }
      }
      if (submitMissing === true && ['translate', 'dictation'].includes(step)) {
        next.segment_submissions = {
          ...old.segment_submissions,
          [step]: missingSegmentPositions(next, step).map(index => segments[index].segment_id),
        };
      }
      next.updated_at = getVietnamIsoTimestamp();
      const meta = await buildMeta(date);
      let nextLog = mergeDailyLog(log, 'episodes_by_id', { [episodeId]: next }, meta);
      nextLog = mergeDailyLog(nextLog, 'episode_progress', next, meta);
      logs[date] = nextLog;
      await store.set({ daily_logs: logs, active_session: { ...session, currentStep: next.current_step, lastActivityMs: Date.now() } });
      return { episodeProgress: next };
    });
  },

  async END_SESSION(arg = {}) {
    return withStorageLock(async () => {
      const s = await getKey('active_session', null);
      if (!s || !isPlainObject(s)) {
        throw new Error('Không có phiên học đang mở.');
      }
      const reqSid = arg.sessionId !== undefined && arg.sessionId !== null ? String(arg.sessionId).trim() : '';
      if (!reqSid || reqSid !== s.sessionId) {
        throw new Error('Phiên học đã thay đổi hoặc thiếu sessionId hợp lệ. Vui lòng tải lại.');
      }

      const studyDate = s.date || getStudyDateString();
      const st = arg.status === 'STOPPED_EARLY' ? 'STOPPED_EARLY' : 'COMPLETED';
      const local = ['local', 'youtube'].includes(s.source);
      const level = s.level || 1;
      const stepCount = lessonSteps(level).length;
      const outArg = !local && isPlainObject(arg.outputData) ? arg.outputData : {};
      const draftArg = !local && isPlainObject(arg.draft) ? arg.draft : {};

      const reason = String(
        arg.stopReason ?? arg.stop_reason ?? outArg.stop_reason ?? outArg.stopReason ?? ''
      ).trim();
      if (st === 'STOPPED_EARLY' && reason.length < 5) {
        throw new Error('Bắt buộc nhập lý do dừng sớm (tối thiểu 5 ký tự)!');
      }

      const [logs, rawReqs] = await Promise.all([
        getLogs(),
        st === 'COMPLETED' ? getKey('review_requests', {}) : Promise.resolve(null)
      ]);
      const existingLog = logs[studyDate] || {};
      const epUrl = String(s.episodeUrl || s.episode_url || outArg.episode_url || outArg.episodeUrl || '').trim();
      const epTitle = String(s.episodeTitle || s.episode_title || outArg.episode_title || outArg.episodeTitle || deriveEpisodeTitleFromUrl(epUrl)).trim();
      const episodeId = String(s.episodeId || arg.episodeId || deriveEpisodeId(epUrl || epTitle, studyDate)).trim();

      const prevById = isPlainObject(existingLog.episodes_by_id?.[episodeId]) ? existingLog.episodes_by_id[episodeId] : {};
      const prevEp = (isPlainObject(existingLog.episode_progress) &&
        (!existingLog.episode_progress.episode_id || existingLog.episode_progress.episode_id === episodeId))
        ? existingLog.episode_progress
        : {};

      const sessionDur = Number(s.durationMin);
      const candidateDur = Number(
        arg.durationMin ?? outArg.duration_min_self_reported ?? draftArg.duration_min_self_reported ??
        prevById.duration_min_self_reported ?? prevEp.duration_min_self_reported ?? sessionDur ?? 0
      );
      const durationMin = local ? sessionDur : Number.isFinite(sessionDur) && sessionDur > 0
        ? (Number.isFinite(candidateDur) && candidateDur > sessionDur ? candidateDur : sessionDur)
        : candidateDur;
      const pass1Done = local ? prevById.local_passes?.vietsub === true : Boolean(
        arg.pass1_vietsub_done ?? outArg.pass1_vietsub_done ?? draftArg.pass1_vietsub_done ??
        prevById.pass1_vietsub_done ?? prevEp.pass1_vietsub_done
      );
      const pass2Done = local ? prevById.local_passes?.engsub === true : Boolean(
        arg.pass2_engsub_done ?? outArg.pass2_engsub_done ?? draftArg.pass2_engsub_done ??
        prevById.pass2_engsub_done ?? prevEp.pass2_engsub_done
      );
      const pass3Done = local ? prevById.local_passes?.nosub === true : Boolean(
        arg.pass3_nosub_done ?? outArg.pass3_nosub_done ?? draftArg.pass3_nosub_done ??
        prevById.pass3_nosub_done ?? prevEp.pass3_nosub_done
      );
      const note = String(
        (local ? prevById.note : (arg.note ?? outArg.note ?? draftArg.note ?? prevById.note ?? prevEp.note)) ?? ''
      ).trim();

      if (st === 'COMPLETED') {
        if (!Number.isFinite(durationMin) || durationMin <= 0) {
          throw new Error(`Thiếu thời lượng hợp lệ của tập phim.`);
        }
        if (!pass1Done) throw new Error('Lượt Vietsub chưa ghi nhận đủ thời lượng xem.');
        if (!pass2Done) throw new Error('Lượt Eng-sub chưa ghi nhận đủ thời lượng xem.');
        if (!pass3Done) throw new Error('Lượt không phụ đề chưa ghi nhận đủ thời lượng xem.');
        if (!note) {
          throw new Error('Bắt buộc viết NOTE cuối buổi ở Bước 4 trước khi Done Task!');
        }
        if (local && localCompletedSteps(prevById, level) !== stepCount) {
          throw new Error('Hãy lưu bài đầy đủ cho mọi đoạn trước khi kết thúc tập.');
        }
        if (local && level === 4) {
          for (const segment of prevById.local_media.segments) {
            if (!(await loadRecording(episodeId, segment.segment_id))?.size) {
              throw new Error('Có đoạn thiếu bản thu âm. Hãy thu lại trước khi kết thúc.');
            }
          }
        }
      }

      const nowIso = getVietnamIsoTimestamp();
      const durationSecHidden = Math.max(0, Math.round((Date.now() - Number(s.startedAtMs || Date.now())) / 1000));
      const pass2Tool = String(arg.pass2_tool ?? outArg.pass2_tool ?? draftArg.pass2_tool ?? prevById.pass2_tool ?? prevEp.pass2_tool ?? 'Eng-sub gốc');
      const pass3Pct = Number(
        arg.pass3_comprehension_pct ?? outArg.pass3_comprehension_pct ?? draftArg.pass3_comprehension_pct ??
        prevById.pass3_comprehension_pct ?? prevEp.pass3_comprehension_pct ?? prevEp.pass3_comprehension ?? 0
      );
      const errorTable = normalizeErrorRows(
        arg.error_table ?? outArg.error_table ?? draftArg.error_table ?? prevById.error_table ?? prevEp.error_table ?? [],
        studyDate,
        episodeId
      );

      let reviewRequest = null;
      let nextReviewRequests = null;
      if (st === 'COMPLETED') {
        const reqRes = prepareEpisodeReviewRequest(rawReqs, {
          episodeId,
          weekId: getStudyWeekId(studyDate),
          studyDate,
          episodeTitle: epTitle,
          episodeUrl: epUrl,
          durationMin,
          pass3ComprehensionPct: pass3Pct,
          note,
          errorTable,
          level,
          segmentAnswers: reviewSegmentWork(prevById)
        });
        reviewRequest = reqRes.requestRecord;
        nextReviewRequests = reqRes.nextReviewRequests;
      }

      const epFinal = {
        ...prevEp,
        ...prevById,
        ...draftArg,
        episode_id: episodeId,
        episode_title: epTitle,
        episode_url: epUrl,
        duration_min_self_reported: durationMin,
        verification_source: s.verification_source || 'learner_self_reported',
        pass1_vietsub_done: pass1Done,
        pass2_engsub_done: pass2Done,
        pass2_tool: pass2Tool,
        pass3_nosub_done: pass3Done,
        pass3_comprehension_pct: pass3Pct,
        note,
        step4_saved: st === 'COMPLETED' ? true : Boolean(note),
        error_table: errorTable,
        current_step: st === 'COMPLETED' ? stepCount : (s.currentStep || prevById.current_step || 1),
        status: st,
        ...(st === 'STOPPED_EARLY' ? { stop_reason: reason } : {}),
        ...(reviewRequest ? { lastReviewRequestId: reviewRequest.request_id, last_review_request_id: reviewRequest.request_id } : {}),
        started_at: s.startedAtIso,
        ended_at: nowIso,
        duration_sec_hidden: durationSecHidden,
        updated_at: nowIso
      };

      const mergedOutput = {
        ...outArg,
        episode_id: episodeId,
        episode_url: epUrl,
        episode_title: epTitle,
        duration_min_self_reported: durationMin,
        verification_source: s.verification_source || 'learner_self_reported',
        note,
        error_table: errorTable,
        ...(st === 'STOPPED_EARLY' ? { stop_reason: reason } : {})
      };

      const main = {
        task_id: s.taskId || 'lvl1_episode',
        mode: s.mode || 'MOVIE_LVL1',
        status: st,
        episode_id: episodeId,
        episode_url: epUrl,
        episode_title: epTitle,
        duration_min_self_reported: durationMin,
        verification_source: s.verification_source || 'learner_self_reported',
        level,
        started_at: s.startedAtIso,
        ended_at: nowIso,
        duration_sec_hidden: durationSecHidden,
        ...(st === 'STOPPED_EARLY' ? { stop_reason: reason } : {}),
        ...(reviewRequest ? { lastReviewRequestId: reviewRequest.request_id } : {}),
        output: mergedOutput
      };

      const meta = await buildMeta(studyDate);
      const preservedCompletedEp = prevById.status === 'COMPLETED' && st !== 'COMPLETED' ? prevById : epFinal;
      let nextLog = mergeDailyLog(existingLog, 'episodes_by_id', { [episodeId]: preservedCompletedEp }, meta);

      const prevMain = existingLog.main_task;
      const preserveCompletedMain = Boolean(prevMain && prevMain.status === 'COMPLETED' && st === 'STOPPED_EARLY');

      if (!preserveCompletedMain) {
        nextLog = mergeDailyLog(nextLog, 'episode_progress', preservedCompletedEp, meta);
        nextLog = mergeDailyLog(nextLog, 'main_task', main, meta);
      } else if (prevMain.episode_id && isPlainObject(existingLog.episodes_by_id?.[prevMain.episode_id])) {
        nextLog = mergeDailyLog(nextLog, 'episode_progress', existingLog.episodes_by_id[prevMain.episode_id], meta);
      }

      const prevHistory = Array.isArray(existingLog.main_task_history)
        ? existingLog.main_task_history
        : (prevMain ? [prevMain] : []);
      nextLog.main_task_history = [...prevHistory, main];

      logs[studyDate] = nextLog;

      await store.set({
        daily_logs: logs,
        active_session: null,
        ...(nextReviewRequests ? { review_requests: nextReviewRequests } : {})
      });
      await store.remove('active_session').catch(() => {});
      if (chrome.alarms && chrome.alarms.clear) {
        await chrome.alarms.clear(HEARTBEAT_ALARM).catch(() => {});
      }

      return {
        mainTask: nextLog.main_task,
        episodeProgress: preservedCompletedEp,
        reviewRequest
      };
    });
  },

  async ADD_CHILL_NOTE({ phrase, context } = {}) {
    return withStorageLock(async () => {
      const cleanPhrase = String(phrase || '').trim();
      if (!cleanPhrase) {
        throw new Error('Vui lòng nhập cụm từ cần ghi nhớ.');
      }
      const date = getStudyDateString();
      const note = {
        phrase: cleanPhrase,
        context: String(context || '').trim(),
        saved_at: getVietnamIsoTimestamp(),
        date
      };
      const [prevChunks, logs, meta] = await Promise.all([
        getKey('recent_chunks', []),
        getLogs(),
        buildMeta(date)
      ]);
      const chunks = [note, ...(Array.isArray(prevChunks) ? prevChunks : [])].slice(0, 30);
      logs[date] = mergeDailyLog(logs[date] || {}, 'notes', { append: note }, meta);
      await store.set({ recent_chunks: chunks, daily_logs: logs });
      return { note, notes: logs[date].notes };
    });
  },

  async SAVE_EXCUSED_TICKET({ reason } = {}) {
    return withStorageLock(async () => {
      await recoverStaleSessionUnlocked();
      const activeSession = await getKey('active_session', null);
      if (activeSession && isPlainObject(activeSession)) {
        throw new Error('Đang có phiên học mở, hãy Hoàn thành hoặc Dừng sớm trước khi dùng Vé nghỉ.');
      }
      const cleanReason = String(reason || '').trim();
      if (!cleanReason) {
        throw new Error('Bắt buộc nhập lý do trước khi dùng vé nghỉ phép.');
      }
      const studyDate = getStudyDateString();
      const logs = await getLogs();
      const existingLog = logs[studyDate] || {};
      const main = {
        task_id: 'excused_ticket',
        mode: 'EXCUSED_TICKET',
        status: 'EXCUSED_TICKET',
        ticket_used: true,
        ticket_reason: cleanReason,
        ended_at: getVietnamIsoTimestamp()
      };
      const meta = await buildMeta(studyDate);
      let nextLog = mergeDailyLog(existingLog, 'main_task', main, meta);
      if (isPlainObject(existingLog.main_task)) {
        const prevHistory = Array.isArray(existingLog.main_task_history) ? existingLog.main_task_history : [existingLog.main_task];
        nextLog.main_task_history = [...prevHistory, main];
      }
      logs[studyDate] = nextLog;
      await store.set({ daily_logs: logs });
      return { mainTask: main };
    });
  },

  async SAVE_AI_COACH_CONFIG({ geminiChatUrl, skillName } = {}) {
    return withStorageLock(async () => {
      const url = String(geminiChatUrl || '').trim();
      if (!isValidHttpUrl(url)) {
        throw new Error('Link chat Gemini phải bắt đầu bằng http:// hoặc https://.');
      }
      const aiCoachConfig = {
        geminiChatUrl: url,
        skillName: String(skillName || DEFAULT_COACH_CONFIG.skillName).trim() || DEFAULT_COACH_CONFIG.skillName,
        updatedAt: getVietnamIsoTimestamp()
      };
      await store.set({ ai_coach_config: aiCoachConfig });
      return { aiCoachConfig };
    });
  },

  async CREATE_REVIEW_REQUEST({ requestType, episodeId, weekId } = {}) {
    return withStorageLock(async () => {
      const reqType = requestType === 'weekly_review' ? 'weekly_review' : 'episode_review';
      const [logs, activePlan, weeklyReviews, rawReqs] = await Promise.all([
        getLogs(),
        getKey('active_plan', createDefaultPlan()),
        getKey('weekly_reviews', {}),
        getKey('review_requests', {})
      ]);
      const todayDate = getStudyDateString();

      if (reqType === 'episode_review') {
        let found = episodeId ? findEpisodeById(logs, String(episodeId).trim()) : null;
        if (!found && !episodeId) {
          found = findLatestEpisode(logs, todayDate);
        }
        if (!found) {
          throw new Error('Không tìm thấy tập phim phù hợp để tạo Prompt Review.');
        }
        const { dateStr, ep } = found;
        const resolvedEpId = String(ep.episode_id || episodeId || deriveEpisodeId(ep.episode_url || ep.episode_title || '', dateStr)).trim();
        const resolvedTitle = String(ep.episode_title || deriveEpisodeTitleFromUrl(ep.episode_url || '')).trim();
        const { nextReviewRequests, requestRecord, promptText } = prepareEpisodeReviewRequest(rawReqs, {
          episodeId: resolvedEpId,
          weekId: weekId || getStudyWeekId(dateStr),
          studyDate: dateStr,
          episodeTitle: resolvedTitle,
          episodeUrl: String(ep.episode_url || '').trim(),
          durationMin: Number(ep.duration_min_self_reported || LVL1_MIN_DURATION_MIN),
          pass3ComprehensionPct: Number(ep.pass3_comprehension_pct ?? ep.pass3_comprehension ?? 0),
          note: String(ep.note || '').trim(),
          errorTable: Array.isArray(ep.error_table) ? ep.error_table : [],
          level: ep.level,
          segmentAnswers: reviewSegmentWork(ep)
        });

        const log = logs[dateStr];
        if (isPlainObject(log)) {
          if (isPlainObject(log.episodes_by_id?.[resolvedEpId])) {
            log.episodes_by_id[resolvedEpId].lastReviewRequestId = requestRecord.request_id;
          }
          if (isPlainObject(log.episode_progress) && (!log.episode_progress.episode_id || log.episode_progress.episode_id === resolvedEpId)) {
            log.episode_progress.lastReviewRequestId = requestRecord.request_id;
          }
          await store.set({ review_requests: nextReviewRequests, daily_logs: logs });
        } else {
          await store.set({ review_requests: nextReviewRequests });
        }
        return { requestRecord, promptText };
      }

      const targetWeekId = String(weekId || getStudyWeekId(todayDate)).trim();
      if (!/^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/.test(targetWeekId)) {
        throw new Error(`weekId không hợp lệ ('${targetWeekId}', cần YYYY-Www).`);
      }

      const reviewRequests = isPlainObject(rawReqs) ? { ...rawReqs } : {};
      const nowIso = getVietnamIsoTimestamp();
      for (const [rid, req] of Object.entries(reviewRequests)) {
        if (isPlainObject(req) && req.request_type === 'weekly_review' && req.week_id === targetWeekId && req.status === 'PENDING') {
          reviewRequests[rid] = { ...req, status: 'SUPERSEDED', superseded_at: nowIso };
        }
      }

      const requestId = `req_${Date.now()}_${randomHex4()}`;
      const requestRecord = {
        request_id: requestId,
        request_type: 'weekly_review',
        week_id: targetWeekId,
        status: 'PENDING',
        created_at: nowIso
      };
      reviewRequests[requestId] = requestRecord;
      await store.set({ review_requests: reviewRequests });

      const weekSummary = computeWeekSummary(logs, activePlan, weeklyReviews, targetWeekId);
      const weekNotes = [];
      for (const d of Object.keys(logs).sort()) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(d) && getStudyWeekId(d) === targetWeekId && Array.isArray(logs[d]?.notes)) {
          weekNotes.push(...logs[d].notes);
        }
      }

      const promptText = buildWeeklyReviewPrompt({
        requestId,
        weekId: targetWeekId,
        episodes: weekSummary.episodes,
        errorItems: weekSummary.errorItems,
        notes: weekNotes
      });

      return { requestRecord, promptText };
    });
  },

  async IMPORT_AI_REVIEW({ rawText, parsedJson, expectedContext } = {}, sender = {}) {
    if (sender && (sender.tab || (sender.url && !String(sender.url).startsWith('chrome-extension://')))) {
      throw new Error('IMPORT_AI_REVIEW chỉ nhận dữ liệu từ giao diện Extension.');
    }
    return withStorageLock(async () => {
      const payload = isPlainObject(parsedJson) ? parsedJson : parseJsonFromAiText(rawText);
      const reqId = payload && typeof payload.request_id === 'string' ? payload.request_id.trim() : '';

      const rawReqs = await getKey('review_requests', {});
      const reviewRequests = isPlainObject(rawReqs) ? { ...rawReqs } : {};
      const requestRecord = reqId && isPlainObject(reviewRequests[reqId]) ? reviewRequests[reqId] : null;

      const check = validateReviewPayload(payload, requestRecord, expectedContext || {});
      if (!check.valid) {
        throw new Error(check.error);
      }

      const cleanReview = check.review;
      const nowIso = getVietnamIsoTimestamp();
      cleanReview.imported_at = nowIso;

      if (cleanReview.response_type === 'episode_review') {
        const epReviews = await getKey('episode_reviews', {});
        const nextEpReviews = isPlainObject(epReviews) ? { ...epReviews } : {};
        nextEpReviews[cleanReview.episode_id] = cleanReview;
        reviewRequests[reqId] = { ...requestRecord, status: 'IMPORTED', imported_at: nowIso };
        await store.set({ episode_reviews: nextEpReviews, review_requests: reviewRequests });
      } else {
        const wkReviews = await getKey('weekly_reviews', {});
        const nextWkReviews = isPlainObject(wkReviews) ? { ...wkReviews } : {};
        nextWkReviews[cleanReview.week_id] = cleanReview;
        reviewRequests[reqId] = { ...requestRecord, status: 'IMPORTED', imported_at: nowIso };
        await store.set({ weekly_reviews: nextWkReviews, review_requests: reviewRequests });
      }

      return {
        review: cleanReview,
        requestRecord: reviewRequests[reqId]
      };
    });
  },

  async IMPORT_GEMINI_REVIEW({ rawText, expectedContext } = {}, sender = {}) {
    if (sender.id !== chrome.runtime.id || !geminiUrl(sender.url) ||
        !(await chrome.permissions?.contains({ origins: [GEMINI_ORIGIN] }))) {
      throw new Error('Cầu nối chỉ nhận dữ liệu từ tab Gemini đã được cấp quyền.');
    }
    const parsed = parseJsonFromAiText(rawText);
    if (!isPlainObject(parsed)) {
      throw new Error('Phản hồi từ Gemini phải là JSON object hợp lệ.');
    }
    if (!expectedContext?.requestId || parsed.request_id !== expectedContext.requestId ||
        parsed.response_type !== expectedContext.requestType || parsed.week_id !== expectedContext.weekId ||
        (expectedContext.episodeId && parsed.episode_id !== expectedContext.episodeId)) {
      throw new Error('JSON không khớp yêu cầu Review đã mở ở Gemini.');
    }
    return handlers.IMPORT_AI_REVIEW({ parsedJson: parsed, expectedContext: {
      expectedType: expectedContext.requestType, episodeId: expectedContext.episodeId, weekId: expectedContext.weekId
    } });
  },

  async SAVE_CHECKOUT_REFERENCE({ dayType, studyDate: expectedStudyDate, itemKey, reference } = {}) {
    return withStorageLock(async () => {
      if (dayType !== 'SATURDAY' && dayType !== 'SUNDAY') throw new Error('Ngày Checkout không hợp lệ.');
      const studyDate = requireCheckoutDay(dayType, expectedStudyDate);
      const text = typeof reference === 'string' ? reference.trim() : '';
      if (!text || text.length > 1000 || !evaluateCheckoutAnswer(text, text).passed) {
        throw new Error('Nhập câu tiếng Anh chuẩn, tối đa 1000 ký tự.');
      }
      const logs = await getLogs();
      const weekSummary = computeWeekSummary(logs, null, null, studyDate);
      const item = weekSummary.errorItems.find(row => row.item_key === itemKey);
      if (!item) throw new Error('Mục lỗi không còn trong tuần hiện tại.');
      const log = logs[item.date];
      if (item.target_sentence) {
        if (item.target_sentence === text) return { itemKey };
        throw new Error('Mục này đã có câu gốc. Tải lại để trả bài.');
      }
      logs[item.date] = {
        ...log,
        checkout_references: { ...log.checkout_references, [itemKey]: text }
      };
      await store.set({ daily_logs: logs });
      return { itemKey };
    });
  },

  async SAVE_CHECKOUT_REWATCH({ date, episodeId, ratio } = {}) {
    return withStorageLock(async () => {
      if (!Number.isFinite(ratio) || ratio < WATCH_READY_RATIO || ratio > 1) {
        throw new Error('Chưa phát đủ tập để ghi nhận xem lại.');
      }
      const logs = await getLogs();
      const summary = computeWeekSummary(logs, null, null, getStudyDateString());
      if (!summary.episodes.some(episode => episode.date === date && episode.episode_id === episodeId)) {
        throw new Error('Tập này không thuộc tuần học hiện tại.');
      }
      const log = logs[date];
      logs[date] = { ...log, checkout_rewatch: { ...log.checkout_rewatch, [episodeId]: true } };
      await store.set({ daily_logs: logs });
      return { rewatched: true };
    });
  },

  async SAVE_WEEKEND_CHECKOUT(arg = {}) {
    return withStorageLock(async () => {
      const dt = String(arg.dayType || arg.day_type || '').trim().toUpperCase();
      if (dt !== 'SATURDAY' && dt !== 'SUNDAY') {
        throw new Error('dayType phải là SATURDAY hoặc SUNDAY');
      }

      const studyDate = requireCheckoutDay(dt, arg.studyDate);
      const [logs, activePlan, weeklyReviews] = await Promise.all([
        getLogs(),
        getKey('active_plan', createDefaultPlan()),
        getKey('weekly_reviews', {})
      ]);
      const preSummary = computeWeekSummary(logs, activePlan, weeklyReviews, studyDate);

      const byKey = new Map();
      const existingCheckout = dt === 'SATURDAY' ? preSummary.saturdayCheckout : preSummary.sundayCheckout;
      for (const old of existingCheckout?.results || []) {
        const item = findMatchedErrorItem(old, preSummary.errorItems);
        if (item) byKey.set(item.item_key, old);
      }
      for (const r of Array.isArray(arg.results) ? arg.results : []) {
        const item = findMatchedErrorItem(r, preSummary.errorItems);
        if (!item) continue;
        const submittedText = typeof r.submitted_text === 'string' ? r.submitted_text.trim() : '';
        const grade = evaluateCheckoutAnswer(submittedText, item.target_sentence);
        byKey.set(item.item_key, {
          item_key: item.item_key,
          date: item.date,
          episode_id: item.episode_id,
          id: item.id,
          passed: grade.passed,
          accuracy_pct: grade.refWordCount ? grade.accuracyPct : null,
          submitted_text: submittedText
        });
      }
      const mergedResults = Array.from(byKey.values());

      const passedKeys = new Set(
        mergedResults
          .filter(r => r.passed === true)
          .map(r => resolveCheckoutResultKey(r, preSummary.errorItems))
          .filter(Boolean)
      );
      const failedKeySet = new Set(
        mergedResults
          .filter(r => r.passed !== true)
          .map(r => resolveCheckoutResultKey(r, preSummary.errorItems))
          .filter(Boolean)
      );

      if (dt === 'SATURDAY') {
        for (const item of preSummary.errorItems) {
          if (!passedKeys.has(item.item_key)) {
            failedKeySet.add(item.item_key);
          }
        }
      } else {
        const requiredKeys =
          (preSummary.saturdayCheckout || (Array.isArray(preSummary.remainingFailedKeys) && preSummary.remainingFailedKeys.length > 0))
            ? preSummary.remainingFailedKeys.map(String)
            : preSummary.errorItems.map(x => x.item_key);
        for (const k of requiredKeys) {
          if (!passedKeys.has(k)) {
            failedKeySet.add(k);
          }
        }
      }

      const failed_item_keys = Array.from(failedKeySet);
      const failed_item_ids = formatFailedKeysAsIds(failed_item_keys, preSummary.errorItems);
      const passed_count = passedKeys.size;
      const total_count = dt === 'SATURDAY'
        ? Math.max(preSummary.errorItems.length, mergedResults.length, failed_item_keys.length + passed_count)
        : Math.max(mergedResults.length, failed_item_keys.length + passed_count);

      const priorCheckout = dt === 'SATURDAY' ? preSummary.saturdayCheckout : preSummary.sundayCheckout;
      const rewatchedAll = arg.rewatchedAll ?? arg.rewatched_all;
      const rewatched_all = rewatchedAll === undefined
        ? (preSummary.rewatchedAll || Boolean(priorCheckout?.rewatched_all))
        : Boolean(rewatchedAll);
      const sunday_rest_unlocked =
        dt === 'SATURDAY'
          ? Boolean(
              rewatched_all === true &&
              failed_item_keys.length === 0 &&
              (preSummary.episodes.length > 0 || preSummary.errorItems.length > 0)
            )
          : Boolean(
              failed_item_keys.length === 0 &&
              (rewatched_all || Boolean(preSummary.saturdayCheckout && preSummary.saturdayCheckout.rewatched_all)) &&
              (preSummary.episodes.length > 0 || preSummary.errorItems.length > 0 || mergedResults.length > 0)
            );

      const nowIso = getVietnamIsoTimestamp();
      const weekendCheckout = {
        day_type: dt,
        rewatched_all,
        results: mergedResults,
        failed_item_ids,
        failed_item_keys,
        passed_count,
        total_count,
        sunday_rest_unlocked,
        notes: String(arg.notes || ''),
        submitted_at: nowIso
      };

      const taskStatus = sunday_rest_unlocked ? 'COMPLETED' : 'IN_PROGRESS';

      const mainTask = {
        task_id: dt === 'SATURDAY' ? 'saturday_checkout' : 'sunday_retest',
        mode: 'WEEKEND_CHECKOUT',
        status: taskStatus,
        ended_at: nowIso,
        output: {
          day_type: dt,
          rewatched_all,
          passed_count,
          total_count,
          failed_item_ids,
          failed_item_keys,
          sunday_rest_unlocked,
          notes: String(arg.notes || '')
        }
      };

      const meta = await buildMeta(studyDate);
      let nextLog = mergeDailyLog(logs[studyDate] || {}, 'weekend_checkout', weekendCheckout, meta);
      const previousTask = logs[studyDate]?.main_task;
      if (!(previousTask?.status === 'COMPLETED' &&
          (previousTask.mode !== 'WEEKEND_CHECKOUT' || taskStatus !== 'COMPLETED'))) {
        nextLog = mergeDailyLog(nextLog, 'main_task', mainTask, meta);
      }
      logs[studyDate] = nextLog;
      await store.set({ daily_logs: logs });

      const weekSummary = computeWeekSummary(logs, activePlan, weeklyReviews, studyDate);

      return {
        weekendCheckout,
        mainTask,
        weekSummary
      };
    });
  },

  async CONFIRM_PENDING_PLAN() {
    return withStorageLock(async () => {
      const p = await getKey('pending_plan', null);
      if (!p) throw new Error('No pending plan');
      await store.set({ active_plan: p, pending_plan: null });
      await store.remove('pending_plan').catch(() => {});
      return { activePlan: p };
    });
  },

  async DISMISS_PENDING_PLAN() {
    return withStorageLock(async () => {
      await store.remove('pending_plan');
      return {};
    });
  },

  async IMPORT_LOCAL_PLAN({ plan } = {}) {
    return withStorageLock(async () => {
      const v = validatePlanSchema(plan);
      if (!v.valid) throw new Error(v.error);
      await store.set({ active_plan: plan });
      return { activePlan: plan };
    });
  },

  async EXPORT_ALL_LOGS() {
    return withStorageLock(async () => {
      // Local backup only: never export legacy gh_config / PAT or sync_queue.
      return {
        exported_at: getVietnamIsoTimestamp(),
        ext_version: EXT_VERSION,
        logs: await getLogs(),
        recent_chunks: await getKey('recent_chunks', []),
        episode_reviews: await getKey('episode_reviews', {}),
        weekly_reviews: await getKey('weekly_reviews', {}),
        review_requests: await getKey('review_requests', {})
      };
    });
  },

  async RESET_LOCAL_DATA({ scope } = {}) {
    return withStorageLock(async () => {
      const sc = scope || 'logs';
      if (sc === 'session') {
        await store.remove('active_session');
        if (chrome.alarms && chrome.alarms.clear) {
          await chrome.alarms.clear(HEARTBEAT_ALARM).catch(() => {});
        }
      } else if (sc === 'logs') {
        await store.remove(['daily_logs', 'recent_chunks', 'active_session']);
        if (chrome.alarms && chrome.alarms.clear) {
          await chrome.alarms.clear(HEARTBEAT_ALARM).catch(() => {});
        }
      } else if (sc === 'all_data') {
        await store.remove([
          'daily_logs',
          'recent_chunks',
          'active_session',
          'pending_plan',
          'active_plan',
          'weekly_reviews',
          'episode_reviews',
          'review_requests',
          'ai_coach_config'
        ]);
        if (chrome.alarms && chrome.alarms.clear) {
          await chrome.alarms.clear(HEARTBEAT_ALARM).catch(() => {});
        }
        await ensureDefaultsUnlocked();
      } else {
        throw new Error('Unknown reset scope');
      }
      return { scope: sc };
    });
  }
};

if (chrome.runtime && chrome.runtime.onMessage && chrome.runtime.onMessage.addListener) {
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    const h = msg && handlers[msg.type];
    if (!h) {
      sendResponse({ ok: false, error: 'Unknown message type' });
      return false;
    }
    Promise.resolve()
      .then(() => h(msg.payload && typeof msg.payload === 'object' ? { ...msg.payload, ...msg } : msg, _sender))
      .then(data => sendResponse({ ok: true, data }))
      .catch(e => sendResponse({ ok: false, error: e && e.message ? String(e.message) : 'Error' }));
    return true;
  });
}
