// utils.js - pure helpers (no chrome.* calls, no network, always UTC+7).
// Timezone rule: always format dates in Asia/Ho_Chi_Minh (UTC+7) via Intl.DateTimeFormat.

export const EXT_VERSION = '2.0.0';
export const STUDY_DAY_ROLLOVER_HOUR = 5;
export const LVL1_MIN_DURATION_MIN = 28;
export const LVL1_TOTAL_STEPS = 4;

const VN_TZ = 'Asia/Ho_Chi_Minh';
const WEEK_ID_RE = /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/;

/** Returns a map of Intl parts for the given date in Vietnam time. */
function vnParts(date) {
  const d = date instanceof Date ? date : new Date(date);
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: VN_TZ,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
  const out = {};
  for (const p of fmt.formatToParts(d)) out[p.type] = p.value;
  if (out.hour === '24') out.hour = '00';
  return out;
}

/** "YYYY-MM-DD" in Vietnam wall-clock time. */
export function getVietnamDateString(date = new Date()) {
  const p = vnParts(date);
  return `${p.year}-${p.month}-${p.day}`;
}

/** 0..6 (0=Sun) in Vietnam wall-clock time. */
export function getVietnamDayOfWeek(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const wd = new Intl.DateTimeFormat('en-US', { timeZone: VN_TZ, weekday: 'short' }).format(d);
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(wd);
}

/** "YYYY-MM-DDTHH:mm:ss+07:00" built from Intl parts. */
export function getVietnamIsoTimestamp(date = new Date()) {
  const p = vnParts(date);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}+07:00`;
}

/**
 * Logical study date "YYYY-MM-DD" with 05:00 UTC+7 rollover.
 * 00:00..04:59:59+07:00 belongs to the previous study day.
 */
export function getStudyDateString(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const shifted = new Date(d.getTime() - STUDY_DAY_ROLLOVER_HOUR * 3600 * 1000);
  return getVietnamDateString(shifted);
}

/** Logical study day-of-week 0..6 (0=Sun) with 05:00 UTC+7 rollover. */
export function getStudyDayOfWeek(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const shifted = new Date(d.getTime() - STUDY_DAY_ROLLOVER_HOUR * 3600 * 1000);
  return getVietnamDayOfWeek(shifted);
}

/** ISO-8601 week identifier "YYYY-Www" (e.g. "2026-W49") from logical study date. */
export function getStudyWeekId(dateOrStudyDateStr = new Date()) {
  const studyDateStr =
    typeof dateOrStudyDateStr === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateOrStudyDateStr.trim())
      ? dateOrStudyDateStr.trim()
      : getStudyDateString(dateOrStudyDateStr instanceof Date ? dateOrStudyDateStr : new Date(dateOrStudyDateStr));

  const [year, month, day] = studyDateStr.split('-').map(Number);
  const target = new Date(Date.UTC(year, month - 1, day));
  const dayNr = (target.getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
  target.setUTCDate(target.getUTCDate() - dayNr + 3); // Thursday of same ISO week
  const isoYear = target.getUTCFullYear();

  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4DayNr = (jan4.getUTCDay() + 6) % 7;
  const firstThursday = new Date(Date.UTC(isoYear, 0, 4 - jan4DayNr + 3));
  const weekNo = 1 + Math.round((target.getTime() - firstThursday.getTime()) / (7 * 86400 * 1000));
  return `${isoYear}-W${String(weekNo).padStart(2, '0')}`;
}

/** Counts Mondays (weekday === 1) in a calendar month (returns 4 or 5). */
export function getWeeksInMonth(year, month1Based) {
  const y = Number(year);
  const m = Number(month1Based);
  if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) return 4;
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  let mondays = 0;
  for (let d = 1; d <= daysInMonth; d++) {
    if (new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 1) mondays++;
  }
  return mondays;
}

/** Dynamic monthly ticket quota: fixed integer if mode === 'fixed', else Mondays in studyDateStr's month. */
export function getMonthlyTicketQuota(studyDateStr, plan) {
  if (plan && plan.monthly_tickets_mode === 'fixed' && Number.isInteger(plan.monthly_tickets)) {
    return plan.monthly_tickets;
  }
  const s =
    typeof studyDateStr === 'string' && /^\d{4}-\d{2}/.test(studyDateStr.trim())
      ? studyDateStr.trim()
      : getStudyDateString();
  const [year, month] = s.split('-').map(Number);
  return getWeeksInMonth(year, month);
}

/** Validates timestamp "mm:ss" or "hh:mm:ss" (seconds < 60, minutes < 60 if hh:mm:ss). */
export function isValidTimestampMmss(str) {
  if (typeof str !== 'string') return false;
  const s = str.trim();
  if (!/^\d{1,2}:\d{2}(:\d{2})?$/.test(s)) return false;
  const parts = s.split(':').map(Number);
  if (parts.length === 2) {
    const [mm, ss] = parts;
    return mm >= 0 && ss >= 0 && ss < 60;
  }
  const [hh, mm, ss] = parts;
  return hh >= 0 && mm >= 0 && mm < 60 && ss >= 0 && ss < 60;
}

// ---------- Episode identity & LVL 1 progress ----------

function fnv1aHex6(input) {
  const str = String(input || '');
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0').slice(0, 6);
}

function normalizeEpisodeUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    u.hash = '';
    const host = u.hostname.toLowerCase();
    const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, '') : u.pathname;
    if (host.includes('youtube.com') && u.searchParams.get('v')) {
      return `${u.protocol.toLowerCase()}//${host}${path}?v=${u.searchParams.get('v')}`;
    }
    return `${u.protocol.toLowerCase()}//${host}${path}${u.search}`;
  } catch {
    return raw;
  }
}

/** Derives a short readable episode title from a YouTube or web URL (fallback: 'Tập phim'). */
export function deriveEpisodeTitleFromUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return 'Tập phim';
  let u;
  try {
    u = new URL(raw);
  } catch {
    return 'Tập phim';
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  if (host === 'youtu.be') {
    const vid = u.pathname.replace(/^\/+/, '').split('/')[0];
    return vid ? `YouTube (${vid})` : 'YouTube';
  }
  if (host.endsWith('youtube.com')) {
    const v = u.searchParams.get('v');
    if (v) return `YouTube (${v})`;
    const segs = u.pathname.split('/').filter(Boolean);
    if (segs.length >= 2 && ['shorts', 'embed', 'live'].includes(segs[0])) {
      return `YouTube (${segs[1]})`;
    }
    return 'YouTube';
  }
  const segs = u.pathname.split('/').filter(Boolean);
  for (let i = segs.length - 1; i >= 0; i--) {
    let seg = segs[i];
    try { seg = decodeURIComponent(seg); } catch { /* ignore malformed % */ }
    seg = seg.replace(/\.(html?|php|aspx?|mp4|mkv|m3u8)$/i, '').replace(/[-_+]+/g, ' ').trim();
    if (seg && !/^(watch|play|video|episode|ep)$/i.test(seg)) {
      const cleaned = seg.length > 48 ? `${seg.slice(0, 47).trim()}…` : seg;
      return host ? `${host} • ${cleaned}` : cleaned;
    }
  }
  return host || 'Tập phim';
}

/** Deterministic episode ID: ep_${studyDate}_${fnv1aHex6(normalizedUrl)}. */
export function deriveEpisodeId(url, studyDate) {
  const dateStr =
    typeof studyDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(studyDate.trim())
      ? studyDate.trim()
      : getStudyDateString();
  const normalized = normalizeEpisodeUrl(url);
  return `ep_${dateStr}_${fnv1aHex6(normalized)}`;
}

/** Counts saved LVL 1 steps (0..4 out of 4). */
export function countLvl1SavedSteps(epProgress, mainTask) {
  const ep = epProgress && typeof epProgress === 'object' ? epProgress : {};
  const mt = mainTask && typeof mainTask === 'object' ? mainTask : null;
  const s1 = Boolean(ep.pass1_vietsub_done);
  const s2 = Boolean(ep.pass2_engsub_done);
  const s3 = Boolean(ep.pass3_nosub_done);
  const s4 = Boolean(
    (mt && mt.status === 'COMPLETED') ||
    (ep.step4_saved && String(ep.note || '').trim())
  );
  const saved = [s1, s2, s3, s4].filter(Boolean).length;
  return { saved, total: LVL1_TOTAL_STEPS };
}

/** Canonical composite key identifying an error item across days & episodes: date::episodeId::rowId. */
export function makeCheckoutItemKey(dateStr, episodeId, rowId) {
  const d = String(dateStr || '').trim();
  const ep = String(episodeId || '').trim();
  const id = String(rowId || '').trim();
  return `${d}::${ep}::${id}`;
}

/** Older logs sometimes copied the learner's guess into target_sentence. */
export function getCheckoutReference(row) {
  const actual = [row.actual, row.actual_sentence, row.engsub]
    .map(value => String(value ?? '').trim()).find(Boolean);
  if (actual) return actual;
  const heard = String(row.heard || row.heard_text || row.learner_wrote || '').trim();
  const target = String(row.target_sentence || '').trim();
  return target !== heard ? target : '';
}

// ---------- Gemini Skill Coach Prompts & Review Validation ----------

/** Complete Vietnamese setup instructions for user's Gemini Skill "English Companion Coach". */
export function buildCoachSkillInstructions() {
  return [
    '=== HƯỚNG DẪN TẠO SKILL GEMINI: "English Companion Coach" ===',
    '',
    '1. Vai trò & Giọng điệu:',
    '- Bạn là "English Companion Coach" — gia sư tiếng Anh thân thiện, khích lệ người Việt đang học theo lộ trình LVL 1 (xem phim trọn tập: Vietsub -> Eng-sub -> Không sub -> NOTE).',
    '- Luôn ghi nhận nỗ lực trước, sửa lỗi nhẹ nhàng, thực tế, không phán xét hay trừ điểm khắt khe.',
    '',
    '2. Nguyên tắc chấm & giải thích:',
    '- Chấp nhận câu trả lời/dịch nghĩa tự nhiên, thoát ý (semantic/idiomatic translation), KHÔNG bắt bẻ từng từ nếu người học hiểu đúng ý cảnh phim.',
    '- Với từng mốc lỗi nghe `xy:zt`: phân tích vì sao nghe hụt (slang/idiom, nuốt âm/nối âm elision & linking, nói nhanh), cung cấp `target_sentence` chuẩn, `ipa` chuẩn, `smooth_reading_vi` (mẹo đọc lướt thuận mồm kiểu Việt), `slang_note` và `explanation_vi` ngắn gọn, dễ nhớ.',
    '',
    '3. Quy tắc đầu ra JSON BẮT BUỘC:',
    '- Chỉ trả về DUY NHẤT 1 khối JSON chuẩn (có thể bọc trong ```json ... ```) để Extension nhập trực tiếp.',
    '- Giữ nguyên CHÍNH XÁC `response_type`, `request_id`, `episode_id` (nếu là `episode_review`), và `week_id` từ prompt người học gửi.',
    '- Các trường bắt buộc ở cấp gốc: `response_type`, `request_id`, `week_id`, `episode_id` (khi là episode_review), `overall_strengths` (mảng chuỗi không rỗng), `overall_weaknesses` (mảng chuỗi không rỗng), `missing_vocab` (mảng chuỗi), `items` (mảng các lỗi đã phân tích; có thể là `[]` nếu không có lỗi `xy:zt`).',
    '- Mỗi phần tử trong `items` BẮT BUỘC có: `id` (duy nhất, giữ nguyên `id` từ sổ lỗi nếu có), `timestamp_mmss` (`mm:ss` hoặc `hh:mm:ss`), `target_sentence`, `ipa`, `smooth_reading_vi`, `explanation_vi` (và nên có `issue_type`, `slang_note`).',
    '- TUYỆT ĐỐI KHÔNG tự thêm các trường điều khiển hệ thống như `passed`, `sunday_rest_unlocked`, `weekend_checkout`, `main_task`, `episode_progress`, `episodes_by_id`, `status`, `note`.'
  ].join('\n');
}

function resolvePromptErrorItemId(row, idx, rawIdCounts) {
  const rawId = String(row?.id || `err_${idx + 1}`).trim();
  if ((rawIdCounts.get(rawId) || 0) > 1 && (row?.item_key || row?.date || row?.episode_id || row?.episodeId)) {
    return String(row.item_key || makeCheckoutItemKey(row.date, row.episode_id || row.episodeId, rawId)).trim();
  }
  return rawId;
}

function formatErrorTableLines(errorTable) {
  const rows = Array.isArray(errorTable) ? errorTable : [];
  if (!rows.length) return '- (Không có dòng lỗi xy:zt nào được ghi)';
  const rawIdCounts = new Map();
  rows.forEach((r, idx) => {
    const rawId = String(r?.id || `err_${idx + 1}`).trim();
    rawIdCounts.set(rawId, (rawIdCounts.get(rawId) || 0) + 1);
  });
  return rows.map((r, idx) => {
    const id = resolvePromptErrorItemId(r, idx, rawIdCounts);
    const mmss = String(r?.timestamp_mmss || r?.mmss || '00:00').trim();
    const heard = String(r?.heard || r?.heard_text || '').trim() || '(trống)';
    const actual = String(r?.actual || r?.target_sentence || r?.engsub || '').trim() || '(chưa ghi Eng-sub)';
    const issue = String(r?.issue_type || r?.type || 'vocab').trim();
    const note = String(r?.note || r?.question || '').trim();
    return `- id="${id}" | ${mmss} | nghe="${heard}" | engsub="${actual}" | loại=${issue}${note ? ` | ghi_chú="${note}"` : ''}`;
  }).join('\n');
}

/** Copy-ready Vietnamese prompt for Skill "English Companion Coach" (episode_review). */
export function buildEpisodeReviewPrompt(params = {}) {
  const {
    requestId = '',
    episodeId = '',
    weekId = getStudyWeekId(),
    studyDate = getStudyDateString(),
    episodeTitle = 'Tập phim',
    episodeUrl = '',
    durationMin = LVL1_MIN_DURATION_MIN,
    pass3ComprehensionPct = 0,
    note = '',
    errorTable = [],
    level = 1,
    segmentAnswers = []
  } = params;

  const schemaExample = {
    response_type: 'episode_review',
    request_id: requestId,
    episode_id: episodeId,
    week_id: weekId,
    episode_title: episodeTitle,
    generated_at: getVietnamIsoTimestamp(),
    overall_strengths: ['Điểm mạnh cụ thể từ buổi học'],
    overall_weaknesses: ['Điểm cần cải thiện khi nghe'],
    missing_vocab: ['cum tu moi (nghia tieng Viet)'],
    items: [
      {
        id: (Array.isArray(errorTable) && errorTable[0]?.id) ? String(errorTable[0].id) : 'err_1',
        timestamp_mmss: (Array.isArray(errorTable) && (errorTable[0]?.timestamp_mmss || errorTable[0]?.mmss)) || '04:12',
        target_sentence: 'Câu tiếng Anh chuẩn',
        ipa: '/aɪ piː eɪ/',
        smooth_reading_vi: 'Cách đọc lướt thuận mồm kiểu Việt',
        issue_type: 'elision',
        slang_note: 'Ghi chú slang / nối âm nếu có',
        explanation_vi: 'Giải thích ngắn gọn bằng tiếng Việt'
      }
    ]
  };

  return [
    `Nhờ Skill **English Companion Coach** chấm & phân tích buổi học phim LVL ${level} dưới đây.`,
    '',
    '### Thông tin định danh (GIỮ NGUYÊN CHÍNH XÁC trong JSON)',
    `- response_type: "episode_review"`,
    `- request_id: "${requestId}"`,
    `- episode_id: "${episodeId}"`,
    `- week_id: "${weekId}"`,
    '',
    '### Dữ liệu buổi học',
    `- Ngày học (mốc 05:00): ${studyDate}`,
    `- Tập phim: ${episodeTitle}`,
    `- Link: ${episodeUrl || '(không có)'}`,
    `- Thời lượng tập: ${Number(durationMin).toFixed(1)} phút`,
    `- Tự đánh giá hiểu Pass 3 (Không sub): ${pass3ComprehensionPct}%`,
    `- NOTE cuối buổi của người học: ${String(note || '').trim() || '(trống)'}`,
    '',
    '### Sổ lỗi nghe xy:zt',
    formatErrorTableLines(errorTable),
    ...(segmentAnswers.length ? [
      '',
      '### Bài tập theo đoạn',
      'Chấp nhận bản dịch thoát ý và từ đồng nghĩa nếu đúng ngữ cảnh. Đối chiếu bài chép với nguồn tiếng Anh. Với IPA và nối âm, góp ý dựa trên văn bản; đánh giá giọng nói cần bản thu.',
      'Nếu có left_blank, ghi nhận đoạn đã bỏ trống và chỉ chấm phần đã làm.',
      ...segmentAnswers.map(row => JSON.stringify(row))
    ] : []),
    '',
    '### Yêu cầu định dạng trả về',
    '- Chỉ trả về DUY NHẤT 1 khối ```json ... ``` đúng cấu trúc dưới đây (nếu không có dòng lỗi xy:zt nào thì để `"items": []`).',
    '- Giữ nguyên `response_type`, `request_id`, `episode_id`, `week_id`. Không thêm trường `passed` hay `sunday_rest_unlocked`.',
    '```json',
    JSON.stringify(schemaExample, null, 2),
    '```'
  ].join('\n');
}

/** Copy-ready Vietnamese prompt for Skill "English Companion Coach" (weekly_review). */
export function buildWeeklyReviewPrompt(params = {}) {
  const {
    requestId = '',
    weekId = getStudyWeekId(),
    episodes = [],
    errorItems = [],
    notes = []
  } = params;

  const epLines = Array.isArray(episodes) && episodes.length
    ? episodes.map(e => `- ${e.date || '?'} [${e.status || '?'}] ${e.episode_title || 'Tập phim'} (${e.episode_id || '-'}) — ${e.episode_url || ''}`).join('\n')
    : '- (Chưa có tập phim nào trong tuần)';

  const noteLines = Array.isArray(notes) && notes.length
    ? notes.slice(-15).map(n => `- ${n.phrase || ''}${n.context ? ` (${n.context})` : ''}`).join('\n')
    : '- (Chưa có chill note)';

  const errList = Array.isArray(errorItems) ? errorItems : [];
  const weeklyIdCounts = new Map();
  errList.forEach((r, idx) => {
    const rawId = String(r?.id || `err_${idx + 1}`).trim();
    weeklyIdCounts.set(rawId, (weeklyIdCounts.get(rawId) || 0) + 1);
  });
  const firstPromptErrId = errList.length
    ? resolvePromptErrorItemId(errList[0], 0, weeklyIdCounts)
    : 'err_1';

  const schemaExample = {
    response_type: 'weekly_review',
    request_id: requestId,
    week_id: weekId,
    generated_at: getVietnamIsoTimestamp(),
    overall_strengths: ['Điểm mạnh nổi bật trong tuần'],
    overall_weaknesses: ['Thói quen nghe còn yếu cần chú ý'],
    missing_vocab: ['cum tu / thanh ngu hay gap trong tuan'],
    items: [
      {
        id: firstPromptErrId,
        timestamp_mmss: (errList[0]?.timestamp_mmss || errList[0]?.mmss) || '04:12',
        target_sentence: 'Câu tiếng Anh chuẩn',
        ipa: '/aɪ piː eɪ/',
        smooth_reading_vi: 'Cách đọc lướt thuận mồm kiểu Việt',
        issue_type: 'elision',
        slang_note: 'Ghi chú slang / nối âm',
        explanation_vi: 'Giải thích ngắn gọn bằng tiếng Việt'
      }
    ]
  };

  return [
    `Nhờ Skill **English Companion Coach** tổng kết tuần ${weekId} dựa trên dữ liệu học dưới đây.`,
    '',
    '### Thông tin định danh (GIỮ NGUYÊN CHÍNH XÁC trong JSON)',
    '- response_type: "weekly_review"',
    `- request_id: "${requestId}"`,
    `- week_id: "${weekId}"`,
    '',
    '### Các tập phim trong tuần',
    epLines,
    '',
    '### Sổ lỗi nghe xy:zt trong tuần',
    formatErrorTableLines(errorItems),
    '',
    '### Cụm từ / Chill Notes đã lưu',
    noteLines,
    '',
    '### Yêu cầu định dạng trả về',
    '- Chỉ trả về DUY NHẤT 1 khối ```json ... ``` đúng cấu trúc dưới đây (nếu không có lỗi xy:zt nào thì để `"items": []`).',
    '- Giữ nguyên `response_type`, `request_id`, `week_id`. Không thêm trường `passed` hay `sunday_rest_unlocked`.',
    '```json',
    JSON.stringify(schemaExample, null, 2),
    '```'
  ].join('\n');
}

/** Strips Markdown ```json ... ``` fences if present and parses JSON; throws clear Vietnamese Error. */
export function parseJsonFromAiText(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    throw new Error('Chưa có nội dung JSON để phân tích.');
  }
  const trimmed = rawText.trim();
  const jsonFenceMatch = trimmed.match(/```json\s*([\s\S]*?)```/i);
  const genericFenceMatch = !jsonFenceMatch ? trimmed.match(/```\s*([\s\S]*?)```/) : null;
  const fenceMatch = jsonFenceMatch || genericFenceMatch;
  let candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;

  if (fenceMatch && !(candidate.startsWith('{') && candidate.endsWith('}'))) {
    const first = candidate.indexOf('{');
    const last = candidate.lastIndexOf('}');
    if (first !== -1 && last > first) {
      candidate = candidate.slice(first, last + 1);
    }
  }

  try {
    return JSON.parse(candidate);
  } catch (err) {
    throw new Error(`JSON từ AI không hợp lệ (${err.message}). Hãy copy nguyên khối JSON từ Gemini.`);
  }
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/** Validates & sanitizes an AI Review payload against the active requestRecord & expectedContext. */
export function validateReviewPayload(payload, requestRecord, expectedContext = {}) {
  if (!isPlainObject(payload)) {
    return { valid: false, error: 'Phản hồi AI phải là một JSON object { ... }.' };
  }

  const responseType = typeof payload.response_type === 'string' ? payload.response_type.trim() : '';
  if (!['episode_review', 'weekly_review'].includes(responseType)) {
    return {
      valid: false,
      error: "Thiếu hoặc sai 'response_type' (phải là 'episode_review' hoặc 'weekly_review')."
    };
  }

  const reqId = typeof payload.request_id === 'string' ? payload.request_id.trim() : '';
  if (!reqId) {
    return { valid: false, error: "Thiếu 'request_id' trong phản hồi AI." };
  }

  if (!isPlainObject(requestRecord)) {
    return {
      valid: false,
      error: 'Không tìm thấy request_id hợp lệ trong lịch sử yêu cầu của Extension.'
    };
  }
  if (requestRecord.status === 'IMPORTED') {
    return {
      valid: false,
      error: 'Phản hồi cho request_id này đã được nhập trước đó (chặn nhập lặp).'
    };
  }
  if (requestRecord.status === 'SUPERSEDED') {
    return {
      valid: false,
      error: 'request_id này thuộc yêu cầu cũ đã bị thay thế (chặn phản hồi cũ).'
    };
  }
  if (requestRecord.status && requestRecord.status !== 'PENDING') {
    return {
      valid: false,
      error: `Trạng thái yêu cầu (${requestRecord.status}) không hợp lệ để nhập Review.`
    };
  }
  if (reqId !== String(requestRecord.request_id || '').trim()) {
    return {
      valid: false,
      error: `request_id không khớp với yêu cầu đang chờ (${reqId} ≠ ${requestRecord.request_id}).`
    };
  }
  if (responseType !== requestRecord.request_type) {
    return {
      valid: false,
      error: `Loại phản hồi không khớp yêu cầu ('${responseType}' ≠ '${requestRecord.request_type}').`
    };
  }

  const ctx = isPlainObject(expectedContext) ? expectedContext : {};
  if (ctx.expectedType && responseType !== ctx.expectedType) {
    return {
      valid: false,
      error: `Ngữ cảnh đang chọn '${ctx.expectedType}', nhưng JSON trả về '${responseType}'.`
    };
  }

  if (responseType === 'episode_review') {
    const epId = typeof payload.episode_id === 'string' ? payload.episode_id.trim() : '';
    if (!epId || epId !== String(requestRecord.episode_id || '').trim()) {
      return {
        valid: false,
        error: `episode_id không khớp với tập phim của yêu cầu (${epId || 'trống'} ≠ ${requestRecord.episode_id}).`
      };
    }
    if (ctx.episodeId && epId !== String(ctx.episodeId).trim()) {
      return {
        valid: false,
        error: `episode_id không khớp với tập đang chọn (${epId} ≠ ${ctx.episodeId}).`
      };
    }
    if (payload.week_id !== undefined && payload.week_id !== null && String(payload.week_id).trim() !== '') {
      const wid = String(payload.week_id).trim();
      if (!WEEK_ID_RE.test(wid)) {
        return { valid: false, error: `week_id không đúng định dạng YYYY-Www ('${wid}').` };
      }
      if (requestRecord.week_id && wid !== String(requestRecord.week_id).trim()) {
        return {
          valid: false,
          error: `week_id không khớp với yêu cầu (${wid} ≠ ${requestRecord.week_id}).`
        };
      }
    }
  } else {
    const wid = typeof payload.week_id === 'string' ? payload.week_id.trim() : '';
    if (!WEEK_ID_RE.test(wid)) {
      return { valid: false, error: `week_id phải có dạng YYYY-Www với tuần 01..53 (hiện tại: '${wid || 'trống'}').` };
    }
    if (wid !== String(requestRecord.week_id || '').trim()) {
      return {
        valid: false,
        error: `week_id không khớp với yêu cầu tuần (${wid} ≠ ${requestRecord.week_id}).`
      };
    }
    if (ctx.weekId && wid !== String(ctx.weekId).trim()) {
      return {
        valid: false,
        error: `week_id không khớp với tuần đang chọn (${wid} ≠ ${ctx.weekId}).`
      };
    }
  }

  if (
    !Array.isArray(payload.overall_strengths) ||
    payload.overall_strengths.length === 0 ||
    payload.overall_strengths.some(s => typeof s !== 'string' || !s.trim())
  ) {
    return { valid: false, error: "'overall_strengths' phải là mảng không rỗng gồm các chuỗi có nội dung." };
  }
  if (
    !Array.isArray(payload.overall_weaknesses) ||
    payload.overall_weaknesses.length === 0 ||
    payload.overall_weaknesses.some(s => typeof s !== 'string' || !s.trim())
  ) {
    return { valid: false, error: "'overall_weaknesses' phải là mảng không rỗng gồm các chuỗi có nội dung." };
  }
  if (!Array.isArray(payload.missing_vocab) || payload.missing_vocab.some(s => typeof s !== 'string')) {
    return { valid: false, error: "'missing_vocab' phải là mảng các chuỗi." };
  }
  if (!Array.isArray(payload.items)) {
    return { valid: false, error: "'items' phải là mảng (có thể rỗng [])." };
  }

  const seenIds = new Set();
  const cleanItems = [];
  for (let i = 0; i < payload.items.length; i++) {
    const item = payload.items[i];
    if (!isPlainObject(item)) {
      return { valid: false, error: `items[${i}] phải là object.` };
    }
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id) {
      return { valid: false, error: `items[${i}] thiếu 'id' không rỗng.` };
    }
    if (seenIds.has(id)) {
      return { valid: false, error: `items[${i}] có 'id' bị trùng ('${id}').` };
    }
    seenIds.add(id);

    const mmss = typeof item.timestamp_mmss === 'string' ? item.timestamp_mmss.trim() : '';
    if (!isValidTimestampMmss(mmss)) {
      return { valid: false, error: `items[${i}].timestamp_mmss không hợp lệ ('${mmss}').` };
    }
    for (const reqField of ['target_sentence', 'ipa', 'smooth_reading_vi', 'explanation_vi']) {
      if (typeof item[reqField] !== 'string' || !item[reqField].trim()) {
        return { valid: false, error: `items[${i}] thiếu chuỗi không rỗng '${reqField}'.` };
      }
    }

    const sanitizedItem = {
      id,
      timestamp_mmss: mmss,
      target_sentence: item.target_sentence.trim(),
      ipa: item.ipa.trim(),
      smooth_reading_vi: item.smooth_reading_vi.trim(),
      explanation_vi: item.explanation_vi.trim()
    };
    if (typeof item.date === 'string' && item.date.trim()) sanitizedItem.date = item.date.trim();
    if (typeof item.episode_title === 'string' && item.episode_title.trim()) sanitizedItem.episode_title = item.episode_title.trim();
    if (typeof item.issue_type === 'string' && item.issue_type.trim()) sanitizedItem.issue_type = item.issue_type.trim();
    if (typeof item.error_type === 'string' && item.error_type.trim()) sanitizedItem.error_type = item.error_type.trim();
    if (typeof item.slang_note === 'string' && item.slang_note.trim()) sanitizedItem.slang_note = item.slang_note.trim();
    cleanItems.push(sanitizedItem);
  }

  const sanitized = {
    response_type: responseType,
    request_id: reqId,
    overall_strengths: payload.overall_strengths.map(s => s.trim()),
    overall_weaknesses: payload.overall_weaknesses.map(s => s.trim()),
    missing_vocab: payload.missing_vocab.map(s => s.trim()).filter(Boolean),
    items: cleanItems
  };
  if (responseType === 'episode_review') {
    sanitized.episode_id = payload.episode_id.trim();
  }
  if (typeof payload.episode_title === 'string' && payload.episode_title.trim()) {
    sanitized.episode_title = payload.episode_title.trim();
  }
  if (payload.week_id !== undefined && payload.week_id !== null && String(payload.week_id).trim()) {
    sanitized.week_id = String(payload.week_id).trim();
  }
  if (typeof payload.generated_at === 'string' && payload.generated_at.trim()) {
    sanitized.generated_at = payload.generated_at.trim();
  }
  if (typeof payload.plan_version === 'string' && payload.plan_version.trim()) {
    sanitized.plan_version = payload.plan_version.trim();
  }

  return { valid: true, review: sanitized };
}

// ---------- Pronunciation & Connected Speech Hints ----------

const REDUCTION_RULES = [
  { re: /\b(want\s+to|wanna)\b/i, hint: '"want to" -> wanna /ˈwɑːnə/ (đọc lướt thuận mồm: "quan-nờ")' },
  { re: /\b(going\s+to|gonna)\b/i, hint: '"going to" -> gonna /ˈɡɔːnə/ (đọc lướt thuận mồm: "gơn-nờ")' },
  { re: /\b(got\s+to|gotta)\b/i, hint: '"got to" -> gotta /ˈɡɑːtə/ (đọc lướt thuận mồm: "gót-tờ")' },
  { re: /\b(kind\s+of|kinda)\b/i, hint: '"kind of" -> kinda /ˈkaɪndə/ (nối & giảm âm: "khai-đờ")' },
  { re: /\b(out\s+of|outta)\b/i, hint: '"out of" -> outta /ˈaʊtə/ (nối flap-t: "ao-tờ")' },
  { re: /\b(let\s+me|lemme)\b/i, hint: '"let me" -> lemme /ˈlemi/ (nuốt /t/: "lem-mi")' },
  { re: /\b(give\s+me|gimme)\b/i, hint: '"give me" -> gimme /ˈɡɪmi/ (nuốt /v/: "gim-mi")' },
  { re: /\b(don'?t\s+know|dunno)\b/i, hint: '"don\'t know" -> dunno /dəˈnoʊ/ (nuốt /t/: "đơ-nâu")' },
  { re: /\b(did\s+you|didja)\b/i, hint: '"did you" -> didja /ˈdɪdʒə/ (nối /d/ + /j/: "đít-chờ")' },
  { re: /\b(what\s+(?:are|do)\s+you|whatcha)\b/i, hint: '"what are you" -> whatcha /ˈwʌtʃə/ (nối âm: "quát-chờ")' },
  { re: /\b(could\s+have|coulda)\b/i, hint: '"could have" -> coulda /ˈkʊdə/ (giảm "have" -> /ə/: "khút-đờ")' },
  { re: /\b(should\s+have|shoulda)\b/i, hint: '"should have" -> shoulda /ˈʃʊdə/ (giảm "have" -> /ə/: "sút-đờ")' },
  { re: /\b(would\s+have|woulda)\b/i, hint: '"would have" -> woulda /ˈwʊdə/ (giảm "have" -> /ə/: "quút-đờ")' }
];

function endsWithConsonantSound(word) {
  const w = word.toLowerCase().replace(/'+/g, '');
  if (!w) return false;
  if (w.length >= 3 && /[bcdfghjklmnpqrstvwxz]e$/.test(w)) return true;
  return /[bcdfghjklmnpqrstvwxz]$/.test(w);
}

/** Returns concise Vietnamese-friendly connected speech / elision hints found in `text`. */
export function buildPronunciationHint(text) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const hints = [];
  for (const rule of REDUCTION_RULES) {
    if (rule.re.test(raw)) hints.push(rule.hint);
  }
  const words = raw.match(/[A-Za-z']+/g) || [];
  const links = [];
  const seenLinks = new Set();
  for (let i = 0; i < words.length - 1; i++) {
    const w1 = words[i];
    const w2 = words[i + 1];
    if (endsWithConsonantSound(w1) && /^[aeiouAEIOU]/.test(w2)) {
      const pair = `${w1.toLowerCase()}_${w2.toLowerCase()}`;
      if (!seenLinks.has(pair)) {
        seenLinks.add(pair);
        links.push(`${w1}‿${w2}`);
      }
    }
  }
  if (links.length) {
    hints.push(`Nối âm phụ âm -> nguyên âm: ${links.slice(0, 4).join(', ')} (đọc liền hơi không ngắt)`);
  }
  return hints;
}

// ---------- Word diff & Checkout evaluation ----------

function normWord(w) {
  return String(w).toLowerCase().replace(/[^\p{L}\p{N}']+/gu, '').replace(/^'+|'+$/g, '');
}

function tokenize(text) {
  return String(text || '').split(/\s+/).filter(Boolean)
    .map(raw => ({ raw, norm: normWord(raw) })).filter(t => t.norm);
}

/**
 * LCS-based diff. Reference words are the truth.
 * tokens: submitted words marked match/wrong, plus reference words missing from submission.
 */
export function computeWordDiff(submittedText, referenceText) {
  const sub = tokenize(submittedText);
  const ref = tokenize(referenceText);
  const refWordCount = ref.length;
  if (!sub.length || !refWordCount) {
    return {
      accuracyPct: 0, matchedCount: 0, refWordCount,
      tokens: ref.map(r => ({ word: r.raw, status: 'missing' }))
    };
  }
  const n = sub.length, m = ref.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = sub[i].norm === ref[j].norm ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (sub[i].norm === ref[j].norm) { ops.push({ t: 'match', s: sub[i], r: ref[j] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ t: 'sub', s: sub[i++] }); }
    else { ops.push({ t: 'ref', r: ref[j++] }); }
  }
  while (i < n) ops.push({ t: 'sub', s: sub[i++] });
  while (j < m) ops.push({ t: 'ref', r: ref[j++] });

  const tokens = [];
  let matchedCount = 0;
  for (let k = 0; k < ops.length; k++) {
    const op = ops[k];
    if (op.t === 'match') { matchedCount++; tokens.push({ word: op.s.raw, status: 'match' }); }
    else if (op.t === 'sub') {
      let q = k + 1;
      while (q < ops.length && ops[q].t === 'sub') q++;
      if (q < ops.length && ops[q].t === 'ref' && !ops[q].used) {
        ops[q].used = true;
        tokens.push({ word: op.s.raw, status: 'wrong', expected: ops[q].r.raw });
      } else {
        tokens.push({ word: op.s.raw, status: 'wrong' });
      }
    } else if (!op.used) {
      tokens.push({ word: op.r.raw, status: 'missing' });
    }
  }
  return { accuracyPct: Math.round((matchedCount / refWordCount) * 1000) / 10, matchedCount, refWordCount, tokens };
}

/** Evaluates a Saturday/Sunday checkout answer against target sentence via LCS diff. */
export function evaluateCheckoutAnswer(submittedText, targetText, thresholdPct = 85) {
  const res = computeWordDiff(submittedText, targetText);
  return {
    passed: res.refWordCount > 0 && res.accuracyPct >= thresholdPct,
    accuracyPct: res.accuracyPct,
    matchedCount: res.matchedCount,
    refWordCount: res.refWordCount,
    tokens: res.tokens
  };
}

// ---------- Daily log merge ----------

const SECTION_KEYS = ['anki', 'main_task', 'episode_progress', 'episodes_by_id', 'weekend_checkout', 'notes', 'ticket'];

/** Pure: returns a new log with only sectionKey + top-level metadata changed. */
export function mergeDailyLog(existingLog, sectionKey, sectionData, meta) {
  const base = isPlainObject(existingLog) ? existingLog : {};
  const out = { ...base };
  const m = meta || {};
  if (m.date) out.date = m.date;
  out.timezone = 'UTC+7';
  if (m.deviceId !== undefined) out.deviceId = m.deviceId;
  out.ext_version = m.ext_version || EXT_VERSION;
  if (m.plan_version !== undefined) out.plan_version = m.plan_version;

  if (!SECTION_KEYS.includes(sectionKey)) return out;
  if (sectionKey === 'notes') {
    const prev = Array.isArray(base.notes) ? base.notes : [];
    if (Array.isArray(sectionData)) {
      const seen = new Set(prev.map(n => `${n && n.phrase}|${n && n.saved_at}`));
      const extra = sectionData.filter(n => !seen.has(`${n && n.phrase}|${n && n.saved_at}`));
      out.notes = [...prev, ...extra];
    } else if (isPlainObject(sectionData) && 'append' in sectionData) {
      out.notes = [...prev, sectionData.append];
    } else {
      out.notes = [...prev];
    }
  } else if (sectionKey === 'episodes_by_id') {
    const prevMap = isPlainObject(base.episodes_by_id) ? base.episodes_by_id : {};
    const incoming = isPlainObject(sectionData) ? sectionData : {};
    out.episodes_by_id = { ...prevMap, ...incoming };
  } else if (isPlainObject(sectionData)) {
    out[sectionKey] = { ...sectionData };
  } else {
    out[sectionKey] = sectionData;
  }
  return out;
}

// ---------- Weekly summary ----------

export function generateWeeklySummaryMarkdown(logsArray, plan) {
  const logs = (Array.isArray(logsArray) ? logsArray : []).filter(l => l && l.date)
    .sort((a, b) => a.date.localeCompare(b.date));
  const L = [];
  const range = logs.length ? `${logs[0].date} -> ${logs[logs.length - 1].date}` : 'no data';
  L.push(`# Weekly Summary (${range})`, '');

  const ankiDays = logs.filter(l => l.anki && l.anki.status === 'COMPLETED').length;
  if (ankiDays > 0 || (plan && plan.daily_anki_required === true)) {
    L.push(`- Anki completed: ${ankiDays}/${logs.length} logged days`);
  }

  const counts = { COMPLETED: 0, STOPPED_EARLY: 0, CRASHED: 0, EXCUSED_TICKET: 0 };
  for (const l of logs) {
    if (l.main_task && counts[l.main_task.status] !== undefined) counts[l.main_task.status]++;
  }

  const refDate = logs.length ? logs[logs.length - 1].date : getStudyDateString();
  const quota = plan
    ? (plan.monthly_tickets_mode === 'auto_weeks'
        ? getMonthlyTicketQuota(refDate, plan)
        : (Number.isInteger(plan.monthly_tickets) ? plan.monthly_tickets : getMonthlyTicketQuota(refDate, plan)))
    : getMonthlyTicketQuota(refDate, null);
  const monthPrefix = refDate.slice(0, 7);
  const usedInMonth = logs.filter(
    l => l.date.startsWith(monthPrefix) && l.main_task && l.main_task.status === 'EXCUSED_TICKET'
  ).length;

  L.push(
    '## Main tasks',
    `- COMPLETED: ${counts.COMPLETED}`,
    `- STOPPED_EARLY: ${counts.STOPPED_EARLY}`,
    `- CRASHED: ${counts.CRASHED}`,
    `- EXCUSED_TICKET: ${counts.EXCUSED_TICKET} (${usedInMonth}/${quota}, monthly tickets: ${quota})`
  );

  let epCount = 0;
  let xyztTotal = 0;
  const epNames = [];
  let satStatus = null;
  let sunStatus = null;

  for (const l of logs) {
    const byId = isPlainObject(l.episodes_by_id) ? Object.values(l.episodes_by_id).filter(isPlainObject) : [];
    const ep = l.episode_progress;
    const mt = l.main_task;
    if (byId.length > 0) {
      for (const item of byId) {
        epCount++;
        const errLen = Array.isArray(item.error_table) ? item.error_table.length : 0;
        xyztTotal += errLen;
        const title = item.episode_title || item.episodeTitle || l.date;
        epNames.push(`${l.date}: ${title} (${errLen} lỗi xy:zt)`);
      }
    } else {
      const isEp = Boolean(ep || (mt && ['episode_6step', 'lvl1_episode'].includes(mt.task_id)) || (mt && ['MOVIE_6_STEP', 'MOVIE_LVL1'].includes(mt.mode)));
      if (isEp) {
        epCount++;
        const errLen = ep && Array.isArray(ep.error_table) ? ep.error_table.length : 0;
        xyztTotal += errLen;
        const title = (ep && ep.episode_title) || (mt && mt.episode_title) || l.date;
        epNames.push(`${l.date}: ${title} (${errLen} lỗi xy:zt)`);
      } else if (ep && Array.isArray(ep.error_table)) {
        xyztTotal += ep.error_table.length;
      }
    }
    const wc = l.weekend_checkout;
    if (wc && wc.day_type === 'SATURDAY') {
      satStatus = `T7 ${wc.sunday_rest_unlocked ? 'UNLOCKED CN' : `còn ${(wc.failed_item_ids || []).length} lỗi`}`;
    } else if (wc && wc.day_type === 'SUNDAY') {
      sunStatus = `CN ${wc.sunday_rest_unlocked ? 'PASS 100%' : `còn ${(wc.failed_item_ids || []).length} lỗi`}`;
    }
  }

  L.push(
    `- Movie episodes: ${epCount} tập | Tổng lỗi xy:zt: ${xyztTotal}${epNames.length ? ` (${epNames.slice(-3).join('; ')})` : ''}`,
    `- Weekend checkout: ${[satStatus, sunStatus].filter(Boolean).join(' | ') || 'none'}`
  );

  const dict = logs
    .filter(l => l.main_task && l.main_task.dictation && l.main_task.dictation.accuracyPct !== undefined)
    .map(l => `${l.date}: ${l.main_task.dictation.accuracyPct}%`);
  if (dict.length) {
    L.push('', '## Dictation', `- ${dict.join(' | ')}`);
  }

  const stuck = [];
  for (const l of logs) {
    const o = l.main_task && l.main_task.output;
    if (o && (o.stuck_points || o.stuck || o.stuck_point)) {
      stuck.push(`${l.date}: ${String(o.stuck_points || o.stuck || o.stuck_point)}`);
    }
  }
  if (stuck.length) {
    L.push('', '## Speaking stuck points', `- ${stuck.slice(-3).join(' | ')}`);
  }

  const chunks = [];
  for (const l of logs) {
    if (Array.isArray(l.notes)) for (const n of l.notes) if (n && n.phrase) chunks.push(n.phrase);
  }
  L.push('', '## Recent chunks', chunks.length ? chunks.slice(-6).map(c => `- ${c}`).join('\n') : '- none');
  return L.join('\n') + '\n';
}

// ---------- URLs ----------

export function buildYouGlishUrl(phrase) {
  return `https://youglish.com/pronounce/${encodeURIComponent(String(phrase || '').trim())}/english`;
}

export function buildCambridgeUrl(word) {
  return `https://dictionary.cambridge.org/dictionary/english/${encodeURIComponent(String(word || '').trim())}`;
}

// ---------- Plan ----------

export function createDefaultPlan() {
  return {
    plan_version: '2026-W49-v2',
    user: 'A',
    start_date: '2026-12-01',
    workflow_mode: 'MOVIE_LVL1',
    min_episode_minutes: LVL1_MIN_DURATION_MIN,
    day_rollover_hour: STUDY_DAY_ROLLOVER_HOUR,
    monthly_tickets: 4,
    monthly_tickets_mode: 'auto_weeks',
    reset_day: 1,
    daily_anki_required: false,
    weekly_tasks: [
      {
        id: 'lvl1_episode',
        title: 'LVL 1 • Xem phim trọn tập (≥ 28p)',
        mode: 'MOVIE_LVL1',
        target: {
          min_duration_min: LVL1_MIN_DURATION_MIN,
          note: 'Vietsub -> Eng-sub -> Không sub -> NOTE'
        }
      }
    ]
  };
}

export function validatePlanSchema(plan) {
  if (!isPlainObject(plan)) return { valid: false, error: 'Plan must be an object' };
  if (typeof plan.plan_version !== 'string' || !plan.plan_version) return { valid: false, error: 'plan_version missing' };
  if (typeof plan.user !== 'string') return { valid: false, error: 'user missing' };
  if (typeof plan.start_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(plan.start_date)) return { valid: false, error: 'start_date must be YYYY-MM-DD' };
  if (!Number.isInteger(plan.monthly_tickets) || plan.monthly_tickets < 0) return { valid: false, error: 'monthly_tickets must be a non-negative integer' };
  if (plan.monthly_tickets_mode !== undefined && !['auto_weeks', 'fixed'].includes(plan.monthly_tickets_mode)) {
    return { valid: false, error: 'monthly_tickets_mode must be auto_weeks or fixed' };
  }
  if (plan.day_rollover_hour !== undefined && (!Number.isInteger(plan.day_rollover_hour) || plan.day_rollover_hour < 0 || plan.day_rollover_hour > 12)) {
    return { valid: false, error: 'day_rollover_hour must be 0..12' };
  }
  if (plan.min_episode_minutes !== undefined && (!Number.isInteger(plan.min_episode_minutes) || plan.min_episode_minutes < 1)) {
    return { valid: false, error: 'min_episode_minutes must be an integer >= 1' };
  }
  if (!Number.isInteger(plan.reset_day) || plan.reset_day < 1 || plan.reset_day > 31) return { valid: false, error: 'reset_day must be 1..31' };
  if (typeof plan.daily_anki_required !== 'boolean') return { valid: false, error: 'daily_anki_required must be boolean' };
  if (!Array.isArray(plan.weekly_tasks) || !plan.weekly_tasks.length) return { valid: false, error: 'weekly_tasks must be a non-empty array' };
  for (const t of plan.weekly_tasks) {
    if (!t || typeof t.id !== 'string' || !t.id) return { valid: false, error: 'each weekly task needs an id' };
    if (typeof t.mode !== 'string' || !t.mode) return { valid: false, error: `task ${t.id}: mode missing` };
  }
  return { valid: true };
}
