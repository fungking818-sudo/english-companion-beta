import { evaluateCheckoutAnswer } from './utils.js';
import './watch-coverage.js';

export const computePlayedRatio = globalThis.englishCompanionPlayback.computePlayedRatio;
export const watchPlayedVideo = globalThis.englishCompanionPlayback.watchPlayedVideo;
export const WATCH_READY_RATIO = 0.85;

export async function mediaFileKey(file) {
  const first = new Uint8Array(await file.slice(0, 65536).arrayBuffer());
  const last = new Uint8Array(await file.slice(-65536).arrayBuffer());
  const metadata = new TextEncoder().encode(JSON.stringify([file.name, file.size]));
  const data = new Uint8Array(metadata.length + first.length + last.length);
  data.set(metadata);
  data.set(first, metadata.length);
  data.set(last, metadata.length + first.length);
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function watchPass(step) {
  if (step === 'translate') return 'engsub';
  return ['vietsub', 'engsub', 'nosub'].includes(step) ? step : '';
}

export function lessonAdvanceLabel(level, step) {
  const steps = lessonSteps(level);
  const next = steps[steps.indexOf(step) + 1];
  if (step === 'note') return `Done Task (Hoàn thành LVL ${level})`;
  if (step === 'vietsub') return next === 'translate' ? 'Xong Vietsub → Sang Eng-sub & bài dịch' : 'Xong Vietsub → Sang Eng-sub';
  if (step === 'engsub' || step === 'translate') return 'Xong Eng-sub → Sang Không sub';
  if (step === 'nosub' && next === 'dictation') return 'Xong Không sub → Bắt đầu chép chính tả';
  if (step === 'nosub') return 'Xong Không sub → Viết NOTE';
  if (step === 'dictation' && next === 'shadowing') return 'Xong Chép chính tả → Bắt đầu Shadowing';
  if (step === 'dictation') return 'Xong Chép chính tả → Viết NOTE';
  if (step === 'shadowing') return 'Xong Shadowing → Viết NOTE';
  return 'Viết NOTE cuối buổi';
}

export const isLessonLevel = level => [1, 2, 3, 4].includes(Number(level));
const STEP_LABELS = {
  vietsub: 'Vietsub', engsub: 'Eng-sub', translate: 'Eng-sub và dịch',
  nosub: 'Không sub', dictation: 'Chép chính tả', shadowing: 'Shadowing', note: 'NOTE'
};

export function lessonSteps(level) {
  return ['vietsub', Number(level) >= 2 ? 'translate' : 'engsub', 'nosub',
    ...(Number(level) >= 3 ? ['dictation'] : []),
    ...(Number(level) === 4 ? ['shadowing'] : []), 'note'];
}
export const stepLabel = step => STEP_LABELS[step] || '';
export const isSegmentStep = step => ['translate', 'dictation', 'shadowing'].includes(step);

function timeMs(value) {
  const match = /^(\d{2,}):([0-5]\d):([0-5]\d)[,.](\d{3})$/.exec(value);
  if (!match) throw new Error('Mốc phụ đề không hợp lệ.');
  return ((Number(match[1]) * 60 + Number(match[2])) * 60 + Number(match[3])) * 1000 + Number(match[4]);
}

export function parseSrt(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!text || text.length > 350000) throw new Error('Chọn phụ đề SRT có nội dung, tối đa 350 KB.');
  const blocks = text.split(/\n[ \t]*\n+/);
  if (blocks.length > 4000) throw new Error('Phụ đề có quá nhiều mục.');
  return blocks.map((block, index) => {
    const lines = block.trim().split('\n');
    if (/^\d+$/.test(lines[0].trim())) lines.shift();
    const timing = /^\s*(\S+)\s+-->\s+(\S+)(?:\s+.*)?$/.exec(lines.shift() || '');
    if (!timing) throw new Error(`Sai mốc thời gian ở mục phụ đề ${index + 1}.`);
    const start_ms = timeMs(timing[1]);
    const end_ms = timeMs(timing[2]);
    const text = lines.join('\n').replace(/<\/?(?:i|b|u|font)(?:\s[^>]*)?>/gi, '').trim();
    if (!text || end_ms <= start_ms) throw new Error(`Mục phụ đề ${index + 1} có nội dung hoặc mốc kết thúc không hợp lệ.`);
    return { line_id: index + 1, start_ms, end_ms, text };
  });
}

export function automaticGroups(cues) {
  const groups = [];
  let first = 0;
  for (let i = 0; i < cues.length; i++) {
    const next = cues[i + 1];
    const cue = cues[i];
    const length = cue.end_ms - cues[first].start_ms;
    if (!next || next.start_ms - cue.end_ms >= 1100 || length >= 18000 ||
        i - first >= 7 || (length >= 7500 && /[.!?][”"'’)]*$/.test(cue.text))) {
      groups.push({ line_ids: cues.slice(first, i + 1).map(c => c.line_id) });
      first = i + 1;
    }
  }
  return groups;
}

export function makeSegments(cues, groups, first = 1, last = cues.length) {
  if (!Array.isArray(groups) || !groups.length) throw new Error('Thiếu danh sách nhóm phụ đề.');
  let expected = first;
  const segments = groups.map(group => {
    const ids = group?.line_ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > 80) throw new Error('Mỗi nhóm cần danh sách line_ids.');
    const lines = ids.map(id => {
      if (id !== expected || id > last) {
        throw new Error(`Cần đúng thứ tự dòng ${expected}, mỗi dòng xuất hiện một lần.`);
      }
      expected++;
      const cue = cues[id - 1];
      const speaker = group.speakers?.[id];
      return { ...cue, speaker: typeof speaker === 'string' && speaker.trim() ? speaker.trim().slice(0, 60) : 'Chưa rõ' };
    });
    return {
      segment_id: `seg_${ids[0]}_${ids.at(-1)}`,
      start_ms: Math.min(...lines.map(line => line.start_ms)),
      end_ms: Math.max(...lines.map(line => line.end_ms)),
      lines
    };
  });
  if (expected !== last + 1) throw new Error(`Chưa phủ đủ đến dòng ${last}.`);
  return segments;
}

export function subtitleBatches(cues, size = 60) {
  const parts = [];
  for (let i = 0; i < cues.length; i += size) {
    const part = cues.slice(i, i + size);
    parts.push({ first: part[0].line_id, last: part.at(-1).line_id, cues: part });
  }
  return parts;
}

export function validateLocalMedia(input, level) {
  if (!input || !/^[a-f0-9]{64}$/.test(input.key) || typeof input.name !== 'string' || !input.name.trim()) {
    throw new Error('Chọn lại tệp video để nhận diện tập.');
  }
  const durationMs = Number(input.durationMs);
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) {
    throw new Error('Chưa đọc được thời lượng video.');
  }
  const en = input.enText ? parseSrt(input.enText) : [];
  const vi = input.viText ? parseSrt(input.viText) : [];
  if (level >= 2 && !en.length) throw new Error('LVL 2–4 cần phụ đề tiếng Anh .srt.');
  if ([...en, ...vi].some(cue => cue.start_ms >= durationMs || cue.end_ms > durationMs + 1000)) {
    throw new Error('Có mục phụ đề nằm ngoài video. Kiểm tra đúng tập và đúng bản phụ đề.');
  }
  const segments = en.length ? makeSegments(en, input.groups || automaticGroups(en)) : [];
  return { key: input.key, name: input.name.trim().slice(0, 200), durationMs, en, vi, segments };
}

export function missingSegmentPositions(episode, step) {
  const segments = episode?.local_media?.segments || [];
  const answers = episode?.segment_work?.[step] || {};
  return segments.flatMap(({ segment_id }, index) => {
    const answered = step === 'shadowing' ? answers[segment_id] === true : Boolean(answers[segment_id]?.text?.trim());
    return answered ? [] : [index];
  });
}

export function segmentComplete(episode, step) {
  const segments = episode?.local_media?.segments || [];
  const skipped = new Set(episode?.segment_submissions?.[step] || []);
  return Boolean(segments.length) && missingSegmentPositions(episode, step)
    .every(index => skipped.has(segments[index].segment_id));
}

export function localCompletedSteps(episode, level) {
  const passes = episode?.local_passes || {};
  return lessonSteps(level).filter(step => {
    if (step === 'note') return Boolean(episode?.note?.trim());
    if (step === 'translate') return passes.engsub === true && segmentComplete(episode, step);
    if (isSegmentStep(step)) return segmentComplete(episode, step);
    return passes[step] === true;
  }).length;
}

export function segmentText(segment) {
  return segment.lines.map(line => line.text.replace(/^\s*[-–]\s*/, '')).join(' ');
}
export const compareDictation = (text, segment) => evaluateCheckoutAnswer(text, segmentText(segment));

export function reviewSegmentWork(episode) {
  if (!episode?.local_media) return [];
  const work = episode.segment_work || {};
  return episode.local_media.segments.flatMap(segment => {
    const translation = work.translate?.[segment.segment_id]?.text;
    const dictation = work.dictation?.[segment.segment_id];
    const skipped = ['translate', 'dictation'].filter(step => !work[step]?.[segment.segment_id]?.text?.trim() &&
      episode.segment_submissions?.[step]?.includes(segment.segment_id));
    if (!translation && (!dictation || dictation.accuracy === 100) && !skipped.length) return [];
    return [{
      segment_id: segment.segment_id,
      timestamp: formatMediaTime(segment.start_ms),
      source: segmentText(segment),
      ...(translation ? { translation } : {}),
      ...(dictation && dictation.accuracy !== 100 ? { dictation: dictation.text } : {}),
      ...(skipped.length ? { left_blank: skipped } : {}),
    }];
  });
}

export function formatMediaTime(ms) {
  const total = Math.floor(Number(ms) / 1000);
  const sec = String(total % 60).padStart(2, '0');
  const min = String(Math.floor(total / 60) % 60).padStart(2, '0');
  return total >= 3600 ? `${Math.floor(total / 3600)}:${min}:${sec}` : `${min}:${sec}`;
}
