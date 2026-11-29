import {
  isLessonLevel, lessonSteps, stepLabel, isSegmentStep, parseSrt, makeSegments,
  subtitleBatches, automaticGroups, segmentComplete, missingSegmentPositions, localCompletedSteps, segmentText,
  compareDictation, formatMediaTime, lessonAdvanceLabel, watchPass, WATCH_READY_RATIO, watchPlayedVideo, mediaFileKey
} from './lesson.js';
import { parseJsonFromAiText } from './utils.js';
import { loadRecording, saveRecording } from './audio-store.js';
import { YOUTUBE_ORIGIN, grantBridge, youtubeVideoId, canonicalYoutubeUrl, findOrOpenTab, loadTabScript, tabRequest } from './web-bridge.js';
import { catalogEpisodes, catalogSeries, catalogSource } from './youtube-catalog.js';
import './segment-playback.js';
import './appearance.js';
import { mountDifficulty } from './difficulty.js';

const byId = id => document.getElementById(id);
const lessonPage = document.querySelector('.local-page');
const lessonThumb = byId('lesson-thumb');
lessonThumb.addEventListener('error', () => { lessonThumb.hidden = true; });
const video = byId('local-video');
const segmentPlayback = globalThis.englishCompanionSegment.attach(video, byId('local-video-wrap'), { hideNative: true });
const params = new URLSearchParams(location.search);
const demoLocal = params.get('demo') === 'local';
if (demoLocal) byId('player-subtitle-files').open = true;
const requestedLevel = Number(params.get('level'));
const hasRequestedLevel = isLessonLevel(requestedLevel);
let selectedLevel = hasRequestedLevel ? requestedLevel : 1;
const renderDifficulty = mountDifficulty(byId('player-difficulty'), level => {
  selectedLevel = level;
  renderSources();
});

let state;
let session;
let episode;
let step = 'vietsub';
let index = 0;
let attached = null;
let videoUrl;
let audioUrl;
let tracks = [];
let captionMedia;
let readVideo = 0;
let recorder;
let busy = false;
let fullEng = false;
let translatePractice = false;
let coverageKey = '';
let watchRatio = 0;
let subtitlesRemindedFor;
const localCoverage = watchPlayedVideo();
let draftTimer;
let lastReview;
let enText = '';
let cues = [];
let batches = [];
let grouped = new Map();
let youtubeTab;
let youtubeId;
let matchingEpisodes = [];
let savedCatalogEpisodes = [];
const SAVED_CATALOG_KEY = 'youtube_catalog_saved_episodes';
let endingSessionId;

function msg(id, value = '', error = false) {
  const el = byId(id);
  if (el.textContent !== value) el.textContent = value;
  el.classList.toggle('error', error);
}
function element(tag, text, className) {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (className) el.className = className;
  return el;
}
function button(text, fn, primary = false) {
  const el = element('button', text, 'btn ' + (primary ? 'btn-primary' : 'btn-secondary'));
  el.type = 'button';
  el.addEventListener('click', fn);
  return el;
}
function iconButton(icon, title, fn) {
  const el = element('button', icon, 'icon-action');
  el.type = 'button';
  el.title = title;
  el.setAttribute('aria-label', title);
  el.addEventListener('click', fn);
  return el;
}
function labelled(label, control) {
  const wrap = element('label', label);
  wrap.appendChild(control);
  return wrap;
}
async function request(type, params = {}) {
  const reply = await chrome.runtime.sendMessage({ type, ...params });
  if (!reply?.ok) throw new Error(reply?.error || 'Extension chưa phản hồi.');
  return reply.data;
}
function run(fn, status = 'local-work-status') {
  return async () => {
    if (busy) return;
    busy = true;
    msg(status);
    try { await fn(); } catch (error) { msg(status, error.message, true); }
    finally { busy = false; }
  };
}
const currentSegment = () => episode?.local_media?.segments[index];
const submitExercise = () => step === 'dictation' || (step === 'translate' && translatePractice);
const playingYoutube = () => !demoLocal;
function resetDisconnectedYoutube(notice = '') {
  youtubeTab = undefined;
  attached = null;
  fullEng = false;
  renderSources();
  if (notice) msg('youtube-status', notice, true);
}
const youtube = async (method, params = {}) => {
  try {
    return await tabRequest(youtubeTab, 'youtube:' + method, { id: youtubeId, ...params });
  } catch (error) {
    if (error.tabClosed || (playingYoutube() && /tab đã đóng|mất kết nối|no tab with id/i.test(error.message || ''))) {
      resetDisconnectedYoutube('Tab video YouTube đã đóng hoặc mất kết nối. Hãy bấm Kết nối tab YouTube để mở lại.');
    }
    throw error;
  }
};
if (chrome.tabs?.onRemoved?.addListener) {
  chrome.tabs.onRemoved.addListener(tabId => {
    if (tabId !== youtubeTab) return;
    const inSession = Boolean(session && playingYoutube());
    if (!inSession) youtubeId = undefined;
    resetDisconnectedYoutube(
      inSession
        ? 'Tab YouTube đã bị đóng. Hãy bấm Kết nối tab YouTube để mở lại đúng video.'
        : 'Tab YouTube đã đóng. Bạn có thể bấm Kết nối lại hoặc 🎲 Random.'
    );
  });
}

function setTracks() {
  const media = episode?.local_media;
  if (!media || captionMedia === media.key || !attached) return;
  for (const track of tracks) {
    track.mode = 'hidden';
    for (const cue of Array.from(track.cues || [])) track.removeCue(cue);
    track.mode = 'disabled';
  }
  tracks = ['vi', 'en'].map(lang => {
    const existing = Array.from(video.textTracks).find(track => track.language === lang);
    const track = existing || video.addTextTrack('subtitles', lang === 'vi' ? 'Tiếng Việt' : 'English', lang);
    track.mode = 'hidden';
    for (const cue of media[lang]) {
      const safe = cue.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      track.addCue(new VTTCue(cue.start_ms / 1000, cue.end_ms / 1000, safe));
    }
    return track;
  });
  captionMedia = media.key;
}

function selectedLanguage() {
  return step === 'vietsub' ? 'vi' : ['engsub', 'translate', 'shadowing'].includes(step) ? 'en' : '';
}

function watchSettings() {
  const watchKey = session && watchPass(step) ? `${session.sessionId}:${step}` : '';
  const watchEnabled = Boolean(watchKey && attached && (step !== 'translate' || !translatePractice));
  if (coverageKey !== watchKey) {
    coverageKey = watchKey;
    watchRatio = 0;
  }
  localCoverage.configure(!playingYoutube() && attached ? video : undefined, watchKey, watchEnabled);
  return { watchKey, watchEnabled };
}

function captionsForStep() {
  const language = selectedLanguage();
  return { cues: episode?.local_media?.[language] || [], language, ...watchSettings() };
}

function updateAdvanceButton() {
  if (!session || !episode) return;
  const pass = watchPass(step);
  const watched = !pass || episode.local_passes?.[pass];
  const workDone = step === 'note' ? Boolean(byId('local-note')?.value.trim())
    : !isSegmentStep(step) || segmentComplete(episode, step);
  byId('local-next-step').disabled = submitExercise() ? false : !watched || !workDone;
  msg('local-watch-hint', !pass ? '' : watched ? 'Đã tự lưu lượt xem.'
    : attached ? `Đã phát ${Math.floor(watchRatio * 100)}% · tự lưu khi đủ ${WATCH_READY_RATIO * 100}%.`
      : 'Kết nối video để tự ghi nhận lượt xem.');
}

async function checkWatch() {
  try {
    if (!busy && session) {
      const settings = watchSettings();
      if (settings.watchEnabled && !episode.local_passes?.[watchPass(step)]) {
        const activeId = session.sessionId;
        const remote = playingYoutube();
        const ratio = remote ? (await youtube('progress', settings)).ratio : localCoverage.ratio();
        if (!busy && session?.sessionId === activeId && settings.watchKey === watchSettings().watchKey) {
          watchRatio = ratio;
          if (ratio >= WATCH_READY_RATIO) {
            busy = true;
            try { await save({ passDone: true }); }
            finally { busy = false; }
          }
          updateAdvanceButton();
        }
      }
    }
  } catch { /* Retry when the video and active tab are available. */ }
  setTimeout(checkWatch, 700);
}

function applyCaptions() {
  const settings = captionsForStep();
  if (playingYoutube()) {
    if (youtubeTab && attached) youtube('track', settings).catch(() => {});
    return;
  }
  Array.from(video.textTracks).forEach(track => {
    track.mode = settings.language && (track.language === settings.language || (settings.language === 'vi' && track.language === 'vie'))
      ? 'showing' : 'disabled';
  });
}

async function refresh() {
  state = await request('GET_STATE');
  const source = demoLocal ? 'local' : 'youtube';
  session = state.activeSession?.source === source ? state.activeSession : null;
  episode = session ? state.allLogs[session.date]?.episodes_by_id?.[session.episodeId] : null;
  const steps = lessonSteps(session?.level || 1);
  step = session ? (steps[session.currentStep - 1] || steps[0]) : 'vietsub';
  index = episode?.segment_positions?.[step] || 0;
  translatePractice = step === 'translate' && Object.hasOwn(episode?.segment_positions || {}, 'translate');
  if (!session) msg('local-sub-reminder');
  watchSettings();
  render();
}

function renderSources() {
  const level = session?.level || selectedLevel;
  const remote = playingYoutube();
  lessonPage.classList.toggle('lesson-active', Boolean(session && remote));
  const title = byId('local-title');
  title.textContent = episode?.episode_title || attached?.name || (demoLocal ? 'Video demo' : 'Kho phim');
  title.title = title.textContent;
  const posterId = remote && session ? youtubeVideoId(session.episodeUrl) : '';
  if (posterId !== (lessonThumb.dataset.video || '')) {
    lessonThumb.dataset.video = posterId;
    lessonThumb.hidden = !posterId;
    if (posterId) lessonThumb.src = `https://i.ytimg.com/vi/${posterId}/mqdefault.jpg`;
    else lessonThumb.removeAttribute('src');
  }
  const back = byId('local-change-episode');
  const backLabel = session ? 'Quay lại kho phim' : 'Quay lại trang học';
  back.setAttribute('aria-label', backLabel);
  back.title = backLabel;
  if (session) back.setAttribute('aria-haspopup', 'dialog');
  else back.removeAttribute('aria-haspopup');
  if (!session) byId('local-progress').textContent = '';
  byId('local-start').disabled = Boolean(state?.activeSession) || !isLessonLevel(selectedLevel);
  byId('local-start').classList.toggle('hidden', Boolean(session));
  renderDifficulty(level, Boolean(session) || hasRequestedLevel);
  byId('study-layout').dataset.level = String(level);
  byId('youtube-source').classList.toggle('hidden', !remote);
  byId('youtube-choices').classList.toggle('hidden', Boolean(session));
  byId('youtube-transcript').classList.toggle('hidden', Boolean(session));
  byId('local-video-label').classList.toggle('hidden', remote);
  byId('local-video-wrap').classList.toggle('hidden', remote);
  byId('study-layout').classList.toggle('youtube-lesson', remote);
  byId('youtube-link').disabled = Boolean(session);
  if (remote && session) byId('youtube-link').value = session.episodeUrl;
  byId('youtube-captions').disabled = Boolean(session) || !youtubeTab;
  byId('youtube-reconnect').classList.toggle('hidden', !remote || !session || Boolean(youtubeTab));
  refreshCatalog();
  byId('player-subtitle-files').classList.toggle('hidden', Boolean(session));
  byId('local-groups').classList.toggle('hidden', Boolean(session) || !cues.length);
  const text = attached
    ? (remote && session ? '' : `Thời lượng ${formatMediaTime(attached.durationMs)}`)
    : session ? remote ? 'Kết nối lại tab YouTube để tiếp tục.' : 'Chọn lại đúng tệp video để tiếp tục ở bước và đoạn đã lưu.' : '';
  msg('local-file-status', text);
  if (state?.activeSession && !session) msg('local-status', 'Đang có phiên khác. Mở trang Học phim để tiếp tục.');
}

function render() {
  renderSources();
  byId('local-study').classList.toggle('hidden', !session);
  if (!session) return;
  setTracks();
  applyCaptions();
  renderWork();
}

function renderWork() {
  const local = byId('local-work');
  local.replaceChildren();
  const steps = lessonSteps(session.level);
  const stepNumber = steps.indexOf(step);
  const progress = localCompletedSteps(episode, session.level);
  byId('local-progress').textContent = `Đã lưu ${progress}/${steps.length} bước`;
  byId('local-steps').replaceChildren(...steps.map(name => {
    const item = element('span');
    item.setAttribute('aria-label', stepLabel(name));
    if (name === step) item.setAttribute('aria-current', 'step');
    return item;
  }));
  byId('local-step-title').textContent = `${stepNumber + 1}. ${stepLabel(step)}`;
  byId('local-prev-step').disabled = stepNumber <= 0;
  byId('local-next-step').textContent = submitExercise() && !segmentComplete(episode, step)
    ? (step === 'translate' ? 'Nộp bài dịch' : 'Nộp bài chép') : lessonAdvanceLabel(session.level, step);
  if (step === 'translate') {
    const actions = element('div', '', 'btn-row');
    actions.append(button('Xem trọn tập Eng-sub', run(async () => {
      if (translatePractice) {
        clearTimeout(draftTimer);
        await saveCurrentSegment();
      }
      translatePractice = false;
      renderWork();
      await playFull();
    })));
    if (!translatePractice) actions.append(button('Bắt đầu bài dịch', run(async () => {
      requireVideo();
      await save({ position: index });
      translatePractice = true;
      renderWork();
      await openCurrentSegment();
    }), true));
    local.append(actions);
    if (translatePractice) renderSegment(local);
  } else if (isSegmentStep(step)) renderSegment(local);
  else if (step === 'note') {
    const note = element('textarea');
    note.id = 'local-note';
    note.rows = 5;
    note.maxLength = 10000;
    note.value = episode.note || '';
    local.append(labelled('Ghi chú cuối buổi', note));
    note.addEventListener('input', () => {
      queueDraft({ note: note.value });
      updateAdvanceButton();
    });
    if (session.level === 4) {
      const link = element('a', 'Mở Checkout cuối tuần', 'btn btn-secondary');
      link.href = 'dashboard.html?view=checkout';
      local.appendChild(link);
    }
  } else {
    if (step === 'vietsub' && !episode.local_media.vi.length) {
      local.append(element('p', 'Nếu video chưa có Vietsub, xem lượt này bằng bản có phụ đề tiếng Việt.', 'local-help'));
    }
    local.append(button('Phát từ đầu tập', run(playFull), true));
    if (step === 'nosub') {
      const value = element('input');
      value.type = 'number';
      value.min = 0;
      value.max = 100;
      value.value = episode.pass3_comprehension_pct ?? 70;
      local.append(labelled('Tự đánh giá mức hiểu (%)', value));
      value.addEventListener('change', run(async () => { await save({ comprehension: Number(value.value) }); }));
      local.appendChild(renderErrorNotebook());
    }
  }
  updateAdvanceButton();
}

function renderErrorNotebook() {
  const previous = byId('local-notebook');
  const details = element('details', '', 'local-stop');
  details.id = 'local-notebook';
  details.open = previous?.open || false;
  details.append(element('summary', `Sổ lỗi xy:zt · ${episode.error_table?.length || 0}`));
  const time = element('input');
  time.placeholder = '04:12';
  const heard = element('input');
  const actual = element('input');
  const add = button('Lưu mốc lỗi', run(async () => {
    await save({ errorEntry: { timestamp_mmss: time.value, heard: heard.value, actual: actual.value } });
    renderWork();
    byId('local-notebook').open = true;
    msg('local-work-status', 'Đã lưu mốc lỗi.');
  }));
  details.append(labelled('Mốc nghe hụt', time), labelled('Bạn nghe ra gì', heard),
    labelled('Câu Eng-sub, nếu đã đối chiếu', actual), add);
  for (const row of episode.error_table || []) {
    const item = element('div', '', 'local-caption-lines');
    item.append(element('p', `${row.timestamp_mmss} · ${row.actual || row.heard}`), button('Xóa mục', run(async () => {
      await save({ removeErrorId: row.id });
      renderWork();
      byId('local-notebook').open = true;
    })));
    details.appendChild(item);
  }
  return details;
}

function renderSegment(local) {
  const segment = currentSegment();
  if (!segment) return;
  local.append(element('p', `Đoạn ${index + 1}/${episode.local_media.segments.length} · ${formatMediaTime(segment.start_ms)} → ${formatMediaTime(segment.end_ms)}`, 'local-segment-meta'));
  if (episode.segment_submissions?.[step]?.includes(segment.segment_id) &&
      missingSegmentPositions(episode, step).includes(index)) {
    local.append(element('p', 'Đã nộp với đoạn này để trống.', 'local-help'));
  }
  if (step === 'translate' || step === 'shadowing') {
    const lines = segment.lines.map(line => line.speaker === 'Chưa rõ' ? line.text : `${line.speaker}: ${line.text}`);
    local.append(element('p', lines.join('\n'), 'local-caption-lines'));
  }
  if (step !== 'shadowing') {
    const input = element('textarea');
    input.id = 'local-answer';
    input.maxLength = 6000;
    input.rows = 4;
    input.value = episode.segment_work?.[step]?.[segment.segment_id]?.text || '';
    local.append(labelled(step === 'translate' ? 'Bản dịch tiếng Việt' : 'Câu tiếng Anh bạn nghe được', input));
    input.addEventListener('input', () => {
      queueDraft({ position: index, answer: input.value });
    });
    if (step === 'dictation') {
      const feedback = element('p', '', 'local-help');
      const addError = button('Lưu vào sổ lỗi', run(async () => {
        await save({ position: index, answer: input.value, saveError: true });
        msg('local-work-status', 'Đã lưu vào sổ lỗi xy:zt.');
      }));
      addError.classList.add('hidden');
      local.append(button('Đối chiếu', () => {
        if (!input.value.trim()) { msg('local-work-status', 'Nhập câu nghe được trước khi đối chiếu.', true); return; }
        const grade = compareDictation(input.value, segment);
        feedback.textContent = `${grade.accuracyPct}% · Câu gốc: ${segmentText(segment)}`;
        addError.classList.toggle('hidden', grade.passed);
      }), feedback, addError);
      input.addEventListener('input', () => {
        feedback.textContent = '';
        addError.classList.add('hidden');
      });
    }
  } else {
    const audio = element('audio');
    audio.controls = true;
    audio.classList.add('hidden');
    const download = element('a', 'Tải bản thu', 'btn btn-secondary hidden');
    const audioControls = element('div', '', 'btn-row');
    const record = button('Thu âm', async () => {
      if (recorder?.state === 'recording') { recorder.stop(); return; }
      if (busy) return;
      busy = true;
      try { await recordSegment(segment, record, audio, download); }
      catch (error) { msg('local-work-status', error.message, true); }
      finally { busy = false; }
    });
    record.id = 'local-record';
    const syncAudio = async blob => {
      if (!blob?.size || !audio.isConnected) return;
      if (audioUrl) URL.revokeObjectURL(audioUrl);
      audioUrl = URL.createObjectURL(blob);
      audio.src = audioUrl;
      download.href = audioUrl;
      download.download = segment.segment_id + (blob.type.includes('ogg') ? '.ogg' : '.webm');
      audio.classList.remove('hidden');
      download.classList.remove('hidden');
      record.textContent = 'Thu lại';
    };
    record.refreshAudio = syncAudio;
    loadRecording(session.episodeId, segment.segment_id).then(syncAudio).catch(error => msg('local-work-status', error.message, true));
    audioControls.append(record, download);
    local.append(audioControls, audio);
  }
  const nav = element('div', '', 'btn-row local-step-nav');
  const previous = iconButton('←', 'Đoạn trước', run(() => moveSegment(-1)));
  previous.disabled = index === 0;
  const last = index === episode.local_media.segments.length - 1;
  const next = button(last ? 'Lưu đoạn cuối' : 'Tiếp theo ▶', run(() => moveSegment(last ? 0 : 1)), true);
  nav.append(previous);
  if (playingYoutube()) {
    nav.append(iconButton('↻', 'Phát lại đoạn trên YouTube', run(playSegment)));
  }
  nav.append(next);
  local.appendChild(nav);
}

function requireVideo() {
  if (!attached) throw new Error(playingYoutube() ? 'Kết nối tab YouTube trước khi phát.' : 'Chọn lại đúng video trước khi phát.');
}
async function playFull() {
  requireVideo();
  if (recorder) throw new Error('Dừng thu âm trước khi phát.');
  segmentPlayback.clear();
  fullEng = step === 'translate';
  if (playingYoutube()) {
    await youtube('play', { start: 0, ...captionsForStep() });
    return;
  }
  watchSettings();
  applyCaptions();
  video.currentTime = 0;
  await video.play();
}
async function playSegment() {
  requireVideo();
  if (recorder) throw new Error('Dừng thu âm trước khi phát.');
  const segment = currentSegment();
  if (!segment) throw new Error('Tập chưa có đoạn phụ đề để luyện.');
  fullEng = false;
  const start = segment.start_ms / 1000;
  const end = segment.end_ms / 1000;
  if (playingYoutube()) {
    await youtube('play', { start, end, ...captionsForStep() });
    return;
  }
  watchSettings();
  applyCaptions();
  if (!segmentPlayback.setRange(start, end)) throw new Error('Đoạn phụ đề nằm ngoài video.');
  await video.play();
}

async function openCurrentSegment() {
  byId(step === 'shadowing' ? 'local-record' : 'local-answer')?.focus();
  if (attached) await playSegment();
}

video.addEventListener('play', () => {
  if (recorder) { video.pause(); return; }
  if (isSegmentStep(step) && (step !== 'translate' || translatePractice) && !fullEng && !segmentPlayback.active) {
    playSegment().catch(error => msg('local-work-status', error.message, true));
  }
});

async function save(patch = {}) {
  const reply = await request('SAVE_LOCAL_LESSON', { sessionId: session.sessionId, step, ...patch });
  episode = reply.episodeProgress;
  byId('local-progress').textContent = `Đã lưu ${localCompletedSteps(episode, session.level)}/${lessonSteps(session.level).length} bước`;
  updateAdvanceButton();
}
function queueDraft(patch) {
  clearTimeout(draftTimer);
  const draftStep = step;
  const sid = session.sessionId;
  draftTimer = setTimeout(async () => {
    try {
      const reply = await request('SAVE_LOCAL_LESSON', { sessionId: sid, step: draftStep, ...patch });
      if (session?.sessionId === sid) {
        episode = reply.episodeProgress;
        updateAdvanceButton();
      }
    } catch (error) { msg('local-work-status', error.message, true); }
  }, 450);
}
function stopPlayback() {
  video.pause();
  const paused = playingYoutube() && youtubeTab ? youtube('pause').catch(() => {}) : undefined;
  segmentPlayback.clear();
  fullEng = false;
  watchSettings();
  return paused;
}
async function saveCurrentSegment() {
  const answer = byId('local-answer');
  if (answer) await save({ position: index, answer: answer.value });
}
async function moveSegment(delta) {
  if (recorder) throw new Error('Dừng thu âm trước khi chuyển đoạn.');
  if (delta === 0 && submitExercise()) return moveStep(1);
  clearTimeout(draftTimer);
  await stopPlayback();
  await saveCurrentSegment();
  const target = index + delta;
  await save({ position: target });
  index = target;
  renderWork();
  if (delta === 0) msg('local-work-status', 'Đã lưu đoạn cuối.');
  else await openCurrentSegment();
}
async function moveStep(delta, submitMissing = false) {
  if (recorder) throw new Error('Dừng thu âm trước khi chuyển bước.');
  clearTimeout(draftTimer);
  const steps = lessonSteps(session.level);
  if (step === 'note') {
    await stopPlayback();
    await save({ note: byId('local-note').value });
    if (delta > 0) return finish('COMPLETED');
  }
  if (isSegmentStep(step) && step !== 'shadowing' && (step !== 'translate' || translatePractice)) {
    await saveCurrentSegment();
  }
  if (delta > 0) {
    if (isSegmentStep(step) && !segmentComplete(episode, step)) {
      if (!submitExercise()) throw new Error('Hãy thu âm các đoạn còn thiếu trước khi chuyển bước.');
      if (!submitMissing) {
        video.pause();
        if (playingYoutube() && youtubeTab) await youtube('pause', { keepSegment: true }).catch(() => {});
        showMissingSegments();
        return;
      }
      await save({ submitMissing: true });
    }
    const passKey = watchPass(step);
    if (passKey && !episode.local_passes?.[passKey]) {
      renderWork();
      if (submitMissing) {
        msg('local-work-status', 'Đã lưu bài. Xem đủ lượt Eng-sub để sang bước tiếp theo.');
        return;
      }
      throw new Error('Lượt xem này chưa ghi nhận đủ để chuyển bước.');
    }
  }
  const current = steps.indexOf(step);
  const prior = step;
  const next = steps[current + delta];
  if (!next) return;
  await stopPlayback();
  await save({ step: next });
  step = next;
  index = episode.segment_positions?.[step] || 0;
  translatePractice = delta < 0 && step === 'translate';
  watchSettings();
  applyCaptions();
  renderWork();
  if (delta < 0) return;
  if (prior === 'vietsub' && playingYoutube() && subtitlesRemindedFor !== session.sessionId) {
    subtitlesRemindedFor = session.sessionId;
    msg('local-sub-reminder', 'Nếu dùng Sider, Language Reactor hoặc Immersive Translate, hãy ẩn lớp dịch Việt trước lượt tiếp theo.');
  } else {
    msg('local-sub-reminder');
  }
  if (step === 'note') byId('local-note')?.focus();
  else if (isSegmentStep(step) && step !== 'translate') await openCurrentSegment();
  else if (attached) await playFull();
}

const submitDialog = byId('local-submit-dialog');
function showMissingSegments() {
  const missing = missingSegmentPositions(episode, step);
  byId('local-submit-summary').textContent = `Còn ${missing.length} đoạn trống. Bạn có thể quay lại hoặc nộp phần đã điền.`;
  byId('local-missing-segments').replaceChildren(...missing.map(target => {
    const segment = episode.local_media.segments[target];
    const row = element('li');
    row.append(button(`Đoạn ${target + 1} · ${formatMediaTime(segment.start_ms)}–${formatMediaTime(segment.end_ms)}`,
      run(async () => jumpToMissing(target), 'local-submit-status')));
    return row;
  }));
  byId('local-return-missing').onclick = run(() => jumpToMissing(missing[0]), 'local-submit-status');
  byId('local-submit-partial').onclick = run(async () => {
    submitDialog.close();
    await moveStep(1, true);
  });
  msg('local-submit-status');
  submitDialog.showModal();
}

async function jumpToMissing(target) {
  await save({ position: target });
  index = target;
  submitDialog.close();
  renderWork();
  await openCurrentSegment();
}
async function finish(status) {
  endingSessionId = session.sessionId;
  const level = session.level;
  try {
    const result = await request('END_SESSION', {
      sessionId: endingSessionId, status, stopReason: byId('local-stop-reason').value.trim()
    });
    if (result.reviewRequest) {
      lastReview = result.reviewRequest;
      byId('local-review').classList.remove('hidden');
      byId('local-done-title').textContent = `Đã hoàn thành LVL ${level}`;
    }
    await refresh();
    msg('local-status', status === 'COMPLETED' ? 'Đã lưu tập và tạo yêu cầu Review.' : 'Đã lưu tiến độ. Chọn tập khác để tiếp tục.');
  } finally {
    endingSessionId = undefined;
  }
}
async function recordSegment(segment, record, audio) {
  requireVideo();
  await stopPlayback();
  audio.pause();
  if (!navigator.mediaDevices?.getUserMedia || !globalThis.MediaRecorder) {
    throw new Error('Trình duyệt chưa cho phép thu âm. Hãy cấp quyền micro cho tab Extension.');
  }
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch { throw new Error('Hãy cấp quyền micro cho tab Extension rồi bấm thu âm lại.'); }
  const active = session.sessionId;
  const epId = session.episodeId;
  const pos = index;
  const chunks = [];
  let failed = false;
  try {
    recorder = new MediaRecorder(stream);
    recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    recorder.onerror = () => { failed = true; };
    recorder.onstop = async () => {
      const blob = new Blob(chunks, { type: recorder.mimeType });
      stream.getTracks().forEach(track => track.stop());
      recorder = null;
      busy = true;
      try {
        if (failed) throw new Error('Lỗi thu âm. Hãy thu lại đoạn này.');
        await saveRecording(epId, segment.segment_id, blob);
        if (session?.sessionId === active && step === 'shadowing') {
          const reply = await request('SAVE_LOCAL_LESSON', {
            sessionId: active, step: 'shadowing', position: pos, answer: true
          });
          episode = reply.episodeProgress;
          updateAdvanceButton();
        }
        await record.refreshAudio(blob);
        msg('local-work-status', 'Đã lưu bản thu.');
      } catch (error) {
        record.textContent = 'Thu lại';
        msg('local-work-status', error.message, true);
      } finally {
        busy = false;
      }
    };
    recorder.start();
    record.textContent = 'Dừng và lưu';
    msg('local-work-status', 'Đang thu âm');
  } catch (error) {
    recorder = null;
    stream.getTracks().forEach(track => track.stop());
    throw error;
  }
}

byId('local-file').addEventListener('change', async event => {
  const file = event.target.files[0];
  if (!file) return;
  const requestId = ++readVideo;
  try {
    const key = await mediaFileKey(file);
    if (requestId !== readVideo) return;
    if (episode?.local_media && episode.local_media.key !== key) throw new Error('Đây là tệp khác. Chọn đúng video của phiên đang học.');
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    attached = null;
    segmentPlayback.clear();
    videoUrl = URL.createObjectURL(file);
    const durationMs = await new Promise((resolve, reject) => {
      video.onloadedmetadata = () => resolve(Math.floor(video.duration * 1000));
      video.onerror = () => reject(new Error('Trình duyệt không phát được tệp này.'));
      video.src = videoUrl;
    });
    if (requestId !== readVideo) return;
    if (!Number.isSafeInteger(durationMs) || !durationMs) throw new Error('Không đọc được thời lượng video.');
    attached = { key, name: file.name, durationMs };
    captionMedia = null;
    render();
  } catch (error) {
    if (requestId === readVideo) msg('local-file-status', error.message, true);
  }
});
function setEnglishText(text) {
  enText = '';
  grouped = new Map();
  cues = [];
  batches = [];
  renderSources();
  if (!text) return;
  enText = text;
  cues = parseSrt(enText);
  batches = subtitleBatches(cues);
  byId('local-batch').replaceChildren(...batches.map((part, i) => {
    const option = element('option', `${part.first}–${part.last}`);
    option.value = i;
    return option;
  }));
  msg('local-group-status', '');
  renderSources();
}

function refreshCatalog() {
  const lower = byId('catalog-min');
  const upper = byId('catalog-max');
  const min = Number(lower.value);
  const max = Number(upper.value);
  lower.parentElement.style.setProperty('--lower', `${min / 60 * 100}%`);
  lower.parentElement.style.setProperty('--upper', `${max / 60 * 100}%`);
  lower.style.zIndex = min === max && min === 60 ? '2' : '';
  byId('catalog-range').value = `${min} – ${max === 60 ? '60+' : max} phút`;
  matchingEpisodes = catalogEpisodes({
    min, max, series: byId('catalog-series').value, search: byId('catalog-search').value, saved: savedCatalogEpisodes
  });
  const field = byId('catalog-episode');
  const previous = field.value;
  field.replaceChildren(new Option(matchingEpisodes.length ? 'Chọn tập' : 'Không có tập khớp', ''),
    ...matchingEpisodes.map(ep => new Option(`${ep.series} · ${ep.title} (${formatMediaTime(ep.seconds * 1000)})`, ep.id)));
  if (matchingEpisodes.some(ep => ep.id === previous)) field.value = previous;
  for (const id of ['catalog-series', 'catalog-search', 'catalog-min', 'catalog-max', 'catalog-episode']) {
    byId(id).disabled = Boolean(session);
  }
  showCatalogChoice();
}

function showCatalogChoice() {
  const episode = matchingEpisodes.find(ep => ep.id === byId('catalog-episode').value);
  const series = byId('catalog-series').value;
  const source = byId('catalog-source');
  const url = catalogSource(series || episode?.series);
  source.classList.toggle('hidden', !url);
  if (url) source.href = url;
  else source.removeAttribute('href');
  const save = byId('catalog-save');
  save.disabled = Boolean(session) || !series || !youtubeId || !attached?.durationMs;
  save.textContent = series ? `Lưu vào ${series}` : 'Lưu tập vào bộ đang chọn';
  byId('catalog-preview').disabled = Boolean(session) || !episode;
  byId('youtube-random').disabled = Boolean(session) || !matchingEpisodes.length;
  const captions = episode?.englishCaptions === false ? ' · Cần .srt tiếng Anh'
    : episode?.englishCaptions === true ? ' · Có CC tiếng Anh' : '';
  msg('catalog-result', episode ? `Đã chọn ${episode.series} · ${episode.title}${captions}`
    : (series && url && !matchingEpisodes.length ? 'Thử nới bộ lọc hoặc mở nguồn để thêm tập.' : ''));
}

function updateSavedCatalog(entries) {
  savedCatalogEpisodes = Array.isArray(entries) ? entries : [];
  refreshCatalog();
}

async function youtubeKey(id) {
  const value = new TextEncoder().encode(canonicalYoutubeUrl(id));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', value)), n => n.toString(16).padStart(2, '0')).join('');
}

async function connectYoutube(id) {
  const url = new URL(canonicalYoutubeUrl(id));
  const tab = await findOrOpenTab(url, candidate => youtubeVideoId(candidate) === id);
  const data = await loadTabScript(tab, ['watch-coverage.js', 'segment-playback.js', 'youtube-content.js'], 'youtube:probe', { id }, 75);
  const hasEnglish = Boolean(data.englishCaptions ?? data.captionsAvailable);
  youtubeTab = tab;
  youtubeId = id;
  const key = await youtubeKey(id);
  if (episode?.local_media && episode.local_media.key !== key) throw new Error('Kết nối đúng link của phiên đang học.');
  attached = { key, name: data.name || 'YouTube', durationMs: data.durationMs, englishCaptions: hasEnglish };
  byId('youtube-link').value = url.href;
  render();
  if (session) {
    msg('youtube-status', data.adShowing ? 'Đang kết nối. Có thể học khi quảng cáo kết thúc.' : '');
    return;
  }

  let autoLoadedCount = 0;
  if (!enText && hasEnglish) {
    try {
      const cap = await youtube('captions');
      if (cap?.rows?.length) {
        const text = cap.rows.map((row, idx) =>
          `${idx + 1}\n${srtTime(row.start_ms)} --> ${srtTime(row.end_ms)}\n${row.text}`).join('\n\n');
        setEnglishText(text);
        autoLoadedCount = cues.length;
      }
    } catch { /* fallback message below guides manual transcript or .srt */ }
  }

  const adNote = data.adShowing ? ' (Lưu ý: tab YouTube đang phát quảng cáo đầu video).' : '';
  if (autoLoadedCount > 0) {
    msg('youtube-status', `Đã kết nối & tự nạp ${autoLoadedCount} dòng phụ đề tiếng Anh.${adNote}`);
  } else if (hasEnglish) {
    msg('youtube-status', `Đã kết nối (có phụ đề tiếng Anh). Bấm "Lấy transcript tiếng Anh đang mở" hoặc nạp tệp .srt.${adNote}`);
  } else if (data.ccButtonOnly) {
    msg('youtube-status', 'Chỉ nhận diện được nút CC của YouTube, chưa xác nhận được phụ đề tiếng Anh. Kiểm tra ngôn ngữ CC trong tab video hoặc nạp tệp .srt.', true);
  } else {
    msg('youtube-status', 'Đã kết nối video nhưng chưa thấy phụ đề tiếng Anh. Bạn có thể nạp tệp .srt riêng.', true);
  }
}

function srtTime(ms) {
  const time = formatMediaTime(ms);
  return (time.length === 5 ? '00:' : time.length === 7 ? '0' : '') + time + ',' + String(ms % 1000).padStart(3, '0');
}

byId('catalog-series').append(...catalogSeries.map(series => new Option(series, series)));
chrome.storage.local.get(SAVED_CATALOG_KEY).then(values => updateSavedCatalog(values[SAVED_CATALOG_KEY]))
  .catch(error => msg('catalog-save-status', error.message, true));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[SAVED_CATALOG_KEY]) updateSavedCatalog(changes[SAVED_CATALOG_KEY].newValue);
});
for (const id of ['catalog-series', 'catalog-search']) byId(id).addEventListener('input', refreshCatalog);
for (const [id, otherId, restrict] of [['catalog-min', 'catalog-max', Math.min], ['catalog-max', 'catalog-min', Math.max]]) {
  byId(id).addEventListener('input', ({ currentTarget }) => {
    currentTarget.value = restrict(Number(currentTarget.value), Number(byId(otherId).value));
    refreshCatalog();
  });
}
byId('catalog-episode').addEventListener('change', showCatalogChoice);
byId('youtube-link').addEventListener('input', () => {
  if (!session && youtubeVideoId(byId('youtube-link').value) !== youtubeId) {
    attached = null;
    youtubeId = undefined;
    youtubeTab = undefined;
    byId('local-en').value = '';
    byId('local-vi').value = '';
    setEnglishText('');
    renderSources();
  }
});
const connectSelectedYoutube = run(async () => {
  const id = youtubeVideoId(byId('youtube-link').value);
  if (!id) throw new Error('Nhập link video YouTube hợp lệ.');
  await grantBridge(YOUTUBE_ORIGIN);
  await connectYoutube(id);
}, 'youtube-status');
byId('youtube-connect').addEventListener('click', connectSelectedYoutube);
byId('youtube-reconnect').addEventListener('click', connectSelectedYoutube);
byId('catalog-save').addEventListener('click', run(async () => {
  const series = byId('catalog-series').value;
  const seconds = Math.round(attached?.durationMs / 1000);
  if (session || !catalogSeries.includes(series) || !youtubeId || !seconds) return;
  const entry = { id: youtubeId, title: attached.name, seconds, series, englishCaptions: attached.englishCaptions };
  await navigator.locks.request(SAVED_CATALOG_KEY, async () => {
    const values = await chrome.storage.local.get(SAVED_CATALOG_KEY);
    const list = Array.isArray(values[SAVED_CATALOG_KEY]) ? values[SAVED_CATALOG_KEY] : [];
    const existing = catalogEpisodes({ saved: list }).find(ep => ep.id === entry.id);
    if (existing) throw new Error(`Tập này đã có trong ${existing.series}.`);
    const updated = [...list, entry];
    await chrome.storage.local.set({ [SAVED_CATALOG_KEY]: updated });
    updateSavedCatalog(updated);
  });
  byId('catalog-episode').value = entry.id;
  showCatalogChoice();
  msg('catalog-save-status', `Đã lưu vào ${series}.`);
}, 'catalog-save-status'));
byId('youtube-random').addEventListener('click', () => {
  const field = byId('catalog-episode');
  const alternatives = matchingEpisodes.filter(ep => ep.id !== field.value);
  const choices = alternatives.length ? alternatives : matchingEpisodes;
  if (!choices.length) return;
  field.value = choices[Math.floor(Math.random() * choices.length)].id;
  showCatalogChoice();
});
byId('catalog-preview').addEventListener('click', run(async () => {
  const id = byId('catalog-episode').value;
  if (!id) return;
  await grantBridge(YOUTUBE_ORIGIN);
  attached = null;
  youtubeId = undefined;
  youtubeTab = undefined;
  byId('local-en').value = '';
  byId('local-vi').value = '';
  setEnglishText('');
  msg('youtube-status', 'Đang mở tập đã chọn…');
  await connectYoutube(id);
}, 'youtube-status'));
byId('youtube-captions').addEventListener('click', run(async () => {
  const result = await youtube('captions');
  if (!result.rows.length) throw new Error('Không mở được transcript tiếng Anh từ YouTube. Hãy bật Bản chép lời tiếng Anh trong tab video hoặc chọn tệp .srt.');
  const text = result.rows.map((row, index) =>
    `${index + 1}\n${srtTime(row.start_ms)} --> ${srtTime(row.end_ms)}\n${row.text}`).join('\n\n');
  setEnglishText(text);
  msg('youtube-status', `Đã nạp ${cues.length} dòng. ${result.estimated ? 'Mốc kết thúc suy từ dòng kế tiếp của transcript.' : 'Mốc lấy từ track phụ đề.'}`);
}, 'youtube-status'));
byId('local-en').addEventListener('change', run(async () => {
  const file = byId('local-en').files[0];
  setEnglishText(file ? await file.text() : '');
}, 'local-status'));
byId('local-copy-group').addEventListener('click', run(async () => {
  const batch = batches[Number(byId('local-batch').value)];
  if (!batch) return;
  const text = 'Gom dòng liên tiếp thành các đoạn luyện nghe. Trả JSON duy nhất dạng {"first":' + batch.first +
    ',"last":' + batch.last + ',"groups":[{"line_ids":[...],"speakers":{"ID":"Tên hoặc Chưa rõ"}}]}. ' +
    'Phủ đủ từng ID đúng thứ tự, mỗi dòng một lần. Giữ nguyên lời thoại và dùng Chưa rõ nếu thiếu căn cứ.\n' +
    batch.cues.map(cue => cue.line_id + ' | ' + cue.text).join('\n');
  try { await navigator.clipboard.writeText(text); }
  catch { byId('local-group-json').value = text; }
  msg('local-group-status', 'Yêu cầu đã sẵn sàng.');
}, 'local-group-status'));
byId('local-import-group').addEventListener('click', run(async () => {
  const idx = Number(byId('local-batch').value);
  const batch = batches[idx];
  const reply = parseJsonFromAiText(byId('local-group-json').value);
  if (!batch || reply.first !== batch.first || reply.last !== batch.last) throw new Error('JSON không khớp cụm đang chọn.');
  makeSegments(cues, reply.groups, batch.first, batch.last);
  grouped.set(idx, reply.groups);
  byId('local-group-json').value = '';
  msg('local-group-status', `Đã nạp ${grouped.size}/${batches.length} cụm. Các cụm còn lại dùng chia tự động.`);
}, 'local-group-status'));
byId('local-start').addEventListener('click', run(async () => {
  requireVideo();
  const level = selectedLevel;
  if (!isLessonLevel(level)) throw new Error('Chọn level trước khi bắt đầu.');
  const viText = await byId('local-vi').files[0]?.text() || '';
  const groups = grouped.size ? batches.flatMap((part, i) => grouped.get(i) || automaticGroups(part.cues)) : null;
  const source = playingYoutube() ? 'youtube' : 'local';
  await request('START_SESSION', { level, source, episodeUrl: source === 'youtube' ? canonicalYoutubeUrl(youtubeId) : '',
    localMedia: { ...attached, enText, viText, groups } });
  byId('local-review').classList.add('hidden');
  msg('youtube-status');
  await refresh();
}, 'local-status'));
byId('local-prev-step').addEventListener('click', run(() => moveStep(-1)));
byId('local-next-step').addEventListener('click', run(() => moveStep(1)));
const stopDialog = byId('local-stop-dialog');
const stopForm = byId('local-stop-form');
byId('local-change-episode').addEventListener('click', () => {
  if (!session) {
    location.assign(isLessonLevel(selectedLevel) ? `dashboard.html?level=${selectedLevel}` : 'dashboard.html');
    return;
  }
  if (stopDialog.open) return;
  stopForm.reset();
  msg('local-stop-status');
  stopDialog.showModal();
});
byId('local-stop-cancel').addEventListener('click', () => stopDialog.close());
const stopAndChoose = run(async () => {
  if (!session) throw new Error('Phiên học đã thay đổi. Hãy tải lại để tiếp tục.');
  const reason = byId('local-stop-reason').value.trim();
  if (reason.length < 5) throw new Error('Lý do dừng sớm phải có tối thiểu 5 ký tự.');
  if (recorder) throw new Error('Dừng thu âm trước khi kết thúc phiên.');
  clearTimeout(draftTimer);
  await stopPlayback();
  if (step === 'note') await save({ note: byId('local-note').value });
  else if (step !== 'shadowing') await saveCurrentSegment();
  await finish('STOPPED_EARLY');
  stopDialog.close();
  submitDialog.close();
  stopForm.reset();
  byId(playingYoutube() ? 'catalog-series' : 'local-file').focus();
}, 'local-stop-status');
stopForm.addEventListener('submit', event => {
  event.preventDefault();
  stopAndChoose();
});
chrome.storage.onChanged.addListener((changes, area) => {
  const active = changes.active_session;
  if (area !== 'local' || !active || !session ||
    session.sessionId === endingSessionId || active.oldValue?.sessionId !== session.sessionId ||
    active.newValue?.sessionId === session.sessionId) return;
  clearTimeout(draftTimer);
  stopPlayback();
  stopDialog.close();
  refresh().then(() => msg('local-status', 'Phiên trước đã được lưu từ màn hình khác.')).catch(error => msg('local-status', error.message, true));
});
byId('local-copy-review').addEventListener('click', run(async () => {
  const reply = await request('CREATE_REVIEW_REQUEST', { requestType: 'episode_review', episodeId: lastReview.episode_id, weekId: lastReview.week_id });
  try { await navigator.clipboard.writeText(reply.promptText); msg('local-status', 'Đã sao chép prompt Review.'); }
  catch { location.href = 'dashboard.html?view=review'; }
}, 'local-status'));
refresh().catch(error => msg('local-status', error.message, true));
checkWatch();
