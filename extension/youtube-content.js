(() => {
  if (globalThis.__englishCompanionYouTube) return;
  globalThis.__englishCompanionYouTube = true;
  let segmentPlayback;
  let overlay;
  let captions = [];
  let watchedVideo;
  let videoId;
  const isAdShowing = () => Boolean(document.querySelector('#movie_player.ad-showing'));
  const coverage = globalThis.englishCompanionPlayback?.watchPlayedVideo(() =>
    isAdShowing() || new URL(location.href).searchParams.get('v') !== videoId);
  let watchKey = '';
  let watchEnabled = false;

  function configureWatch(video, message) {
    if (typeof message.watchKey === 'string') {
      watchKey = message.watchKey;
      watchEnabled = Boolean(watchKey && message.watchEnabled);
    }
    coverage?.configure(video, watchKey, watchEnabled);
  }

  function ready(expected, allowAdWithMeta = false) {
    const id = new URL(location.href).searchParams.get('v');
    if (id !== expected) return { error: 'Tab chưa mở đúng video. Hãy kết nối lại.' };
    const meta = extractPlayerMeta(expected);
    if (meta?.playabilityStatus && !['OK', 'LIVE_STREAM_OFFLINE'].includes(meta.playabilityStatus)) {
      return { error: 'Video YouTube hiện không phát được.', terminal: true };
    }
    const video = document.querySelector('video.html5-main-video');
    const adShowing = isAdShowing();
    const canProbeDuringAd = Boolean(allowAdWithMeta && meta && meta.lengthSeconds > 0);
    if ((!video || video.readyState < 1 || !Number.isFinite(video.duration) || adShowing) && !canProbeDuringAd) {
      return { error: 'Chờ video thật tải xong hoặc hết đoạn quảng cáo.' };
    }
    if (video && (video !== watchedVideo || id !== videoId)) {
      if (watchedVideo) {
        watchedVideo.removeEventListener('timeupdate', tick);
      }
      segmentPlayback?.destroy();
      overlay?.remove();
      overlay = null;
      captions = [];
      watchedVideo = video;
      if (id !== videoId) { watchKey = ''; watchEnabled = false; }
      videoId = id;
      video.addEventListener('timeupdate', tick);
      const player = video.closest('#movie_player') || video.parentElement;
      segmentPlayback = globalThis.englishCompanionSegment.attach(video, player, {
        bottom: '50px',
        canControl: () => !isAdShowing() && new URL(location.href).searchParams.get('v') === videoId,
      });
    }
    return { video, meta, adShowing };
  }

  function tick() {
    if (new URL(location.href).searchParams.get('v') !== videoId) {
      overlay?.remove();
      overlay = null;
      segmentPlayback?.clear();
      coverage?.cut();
      return;
    }
    if (isAdShowing()) {
      if (overlay) overlay.hidden = true;
      coverage?.cut();
      return;
    }
    const seconds = watchedVideo.currentTime;
    if (!overlay) return;
    overlay.textContent = captions.filter(c => c.start_ms <= seconds * 1000 && seconds * 1000 < c.end_ms)
      .map(c => c.text).join('\n');
    overlay.hidden = !overlay.textContent;
  }

  function replaceCaptions(video, entries, nativeLanguage) {
    captions = Array.isArray(entries) ? entries.filter(row => Number.isFinite(row.start_ms) &&
      Number.isFinite(row.end_ms) && typeof row.text === 'string') : [];
    const native = document.querySelector('.ytp-subtitles-button');
    const enableNative = !captions.length && Boolean(nativeLanguage);
    if (native && !native.disabled && (native.getAttribute('aria-pressed') === 'true') !== enableNative) native.click();
    overlay?.remove();
    overlay = null;
    if (captions.length) {
      const root = video.closest('#movie_player');
      if (root) {
        overlay = document.createElement('div');
        overlay.setAttribute('aria-hidden', 'true');
        overlay.style.cssText = 'pointer-events:none;position:absolute;z-index:55;left:8%;right:8%;text-align:center;white-space:pre-wrap;color:white;background:#111d;padding:.35em;font:600 clamp(13px,2vw,24px)/1.3 system-ui;border-radius:.3em';
        overlay.style.bottom = segmentPlayback?.active ? 'max(13%, 88px)' : '13%';
        root.append(overlay);
      }
    }
    tick();
  }

  function extractBalancedObject(source, startIndex) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = startIndex; i < source.length; i++) {
      const ch = source[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) return source.slice(startIndex, i + 1);
      }
    }
    return '';
  }

  function extractPlayerMeta(expectedId) {
    for (const script of document.querySelectorAll('script')) {
      const text = script.textContent || '';
      if (!text.includes('ytInitialPlayerResponse') || !text.includes(`"videoId":"${expectedId}"`)) continue;
      const marker = text.indexOf('ytInitialPlayerResponse');
      const braceStart = text.indexOf('{', marker);
      if (braceStart < 0) continue;
      const jsonSlice = extractBalancedObject(text, braceStart);
      if (!jsonSlice) continue;
      try {
        const parsed = JSON.parse(jsonSlice);
        if (parsed?.videoDetails?.videoId !== expectedId) continue;
        const captionTracks = Array.isArray(parsed?.captions?.playerCaptionsTracklistRenderer?.captionTracks)
          ? parsed.captions.playerCaptionsTracklistRenderer.captionTracks
          : [];
        return {
          playabilityStatus: String(parsed?.playabilityStatus?.status || ''),
          title: String(parsed?.videoDetails?.title || ''),
          lengthSeconds: Number(parsed?.videoDetails?.lengthSeconds || 0),
          captionTracks
        };
      } catch { /* ignore malformed script JSON */ }
    }
    return null;
  }

  function isEnglishCode(code) {
    return /^en(?:-|$)/i.test(String(code || '').trim());
  }

  function probeCaptions(video, meta) {
    const native = document.querySelector('.ytp-subtitles-button');
    const ccButtonVisible = Boolean(
      native && !native.disabled && native.getAttribute('aria-disabled') !== 'true' && native.getClientRects().length
    );
    const hasEnTextTrack = Array.from(video?.textTracks || []).some(t => isEnglishCode(t.language));
    const hasMenuEn = Array.from(document.querySelectorAll('.ytp-menuitem')).some(row =>
      /english|tiếng anh/i.test(row.textContent || ''));
    const hasVisibleTranscript = visibleTranscript(video, meta).length > 0;

    if (meta) {
      const captionLanguages = meta.captionTracks
        .map(t => String(t?.languageCode || '').trim())
        .filter(Boolean);
      const hasEnglishTrack = captionLanguages.some(isEnglishCode) || hasEnTextTrack || hasMenuEn;
      const captionState = hasEnglishTrack
        ? 'english_confirmed'
        : (ccButtonVisible ? 'cc_button_only' : 'none');
      return {
        captionsAvailable: hasEnglishTrack,
        englishCaptions: hasEnglishTrack,
        ccButtonOnly: Boolean(!hasEnglishTrack && ccButtonVisible),
        captionState,
        captionLanguages
      };
    }

    const englishCaptions = hasEnTextTrack || hasMenuEn || hasVisibleTranscript;
    const ccButtonOnly = Boolean(!englishCaptions && ccButtonVisible);
    return {
      captionsAvailable: englishCaptions,
      englishCaptions,
      ccButtonOnly,
      captionState: englishCaptions ? 'english_confirmed' : (ccButtonOnly ? 'cc_button_only' : 'none'),
      captionLanguages: hasEnTextTrack ? ['en'] : []
    };
  }

  function nativeEnglishCaptions(video) {
    const track = Array.from(video?.textTracks || []).find(t => isEnglishCode(t.language) && t.cues?.length);
    return Array.from(track?.cues || [], item => ({
      start_ms: Math.round(item.startTime * 1000), end_ms: Math.round(item.endTime * 1000), text: item.text || ''
    })).filter(row => row.text && row.end_ms > row.start_ms);
  }

  function visibleTranscript(video, meta) {
    const durationMs = meta?.lengthSeconds > 0
      ? Math.floor(meta.lengthSeconds * 1000)
      : Math.floor((video?.duration || 0) * 1000);
    const rows = Array.from(document.querySelectorAll('ytd-transcript-segment-renderer, transcript-segment-view-model'))
      .filter(row => row.getClientRects().length);
    const lines = rows.flatMap(row => {
      const time = row.querySelector('.segment-timestamp, .ytwTranscriptSegmentViewModelTimestamp')?.textContent?.trim() || '';
      const text = row.querySelector('.segment-text, .ytAttributedStringHost')?.textContent?.trim() || '';
      if (!/^\d+(?::[0-5]\d){1,2}$/.test(time) || !text) return [];
      return [{ start_ms: time.split(':').reduce((total, part) => total * 60 + Number(part), 0) * 1000, text }];
    }).filter((line, i, all) => i === 0 || line.start_ms > all[i - 1].start_ms);
    return lines.map((row, i) => ({ ...row, end_ms: lines[i + 1]?.start_ms || Math.min(
      durationMs || row.start_ms + 4500, row.start_ms + 4500) })).filter(row => row.end_ms > row.start_ms);
  }

  async function ensureEnglishTranscript(video, meta) {
    const existing = visibleTranscript(video, meta);
    if (existing.length) return { rows: existing, estimated: true, autoOpened: false };

    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    for (let i = 0; i < 6; i++) {
      const expandBtn = document.querySelector('#description-inline-expander tp-yt-paper-button#expand, tp-yt-paper-button#expand');
      if (expandBtn) {
        expandBtn.click();
        await wait(350);
        break;
      }
      await wait(250);
    }

    let transcriptBtn = null;
    for (let i = 0; i < 8; i++) {
      const candidates = Array.from(document.querySelectorAll(
        'ytd-video-description-transcript-section-renderer button, ytd-structured-description-content-renderer button, button'
      )).filter(btn => {
        if (btn.disabled) return false;
        const label = `${btn.textContent || ''} ${btn.getAttribute('aria-label') || ''}`.trim();
        if (/close|đóng/i.test(label)) return false;
        return /show transcript|hiện bản chép lời|mở bản chép lời/i.test(label) ||
          Boolean(btn.closest('ytd-video-description-transcript-section-renderer'));
      });
      transcriptBtn = candidates.find(btn => btn.getClientRects().length) || candidates[0];
      if (transcriptBtn) break;
      await wait(250);
    }

    if (!transcriptBtn) return { rows: [], estimated: true, autoOpened: false };
    transcriptBtn.click();

    for (let i = 0; i < 15; i++) {
      await new Promise(resolve => setTimeout(resolve, 200));
      const rows = visibleTranscript(video, meta);
      if (rows.length) {
        const footerLabel = document.querySelector(
          'ytd-transcript-footer-renderer #label-text, ytd-transcript-footer-renderer .yt-dropdown-menu'
        )?.textContent?.trim() || '';
        const enOption = Array.from(document.querySelectorAll(
          'ytd-transcript-footer-renderer tp-yt-paper-item, ytd-transcript-footer-renderer [role="option"]'
        )).find(el => /english|tiếng anh/i.test(el.textContent || ''));
        if (enOption && footerLabel && !/english|tiếng anh/i.test(footerLabel)) {
          enOption.click();
          await new Promise(resolve => setTimeout(resolve, 350));
          const updated = visibleTranscript(video, meta);
          if (updated.length) return { rows: updated, estimated: true, autoOpened: true };
        }
        return { rows, estimated: true, autoOpened: true };
      }
    }
    return { rows: [], estimated: true, autoOpened: false };
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id || !message?.bridge?.startsWith('youtube:')) return;
    const allowMeta = ['youtube:probe', 'youtube:captions', 'youtube:progress'].includes(message.bridge);
    const current = ready(message.id, allowMeta);
    if (current.error) { reply({ ok: false, ...current }); return; }
    const video = current.video;
    const meta = current.meta;
    const respond = data => reply({ ok: true, data });
    switch (message.bridge) {
      case 'youtube:probe': {
        const probeMeta = meta || extractPlayerMeta(message.id);
        const cap = probeCaptions(video, probeMeta);
        const loadedDuration = video?.duration;
        const seconds = !current.adShowing && Number.isFinite(loadedDuration) && loadedDuration > 0
          ? loadedDuration : probeMeta?.lengthSeconds || 0;
        respond({
          name: document.querySelector('ytd-watch-metadata h1')?.textContent?.trim() || probeMeta?.title || document.title.replace(/ - YouTube$/, ''),
          durationMs: Math.floor(seconds * 1000),
          adShowing: Boolean(current.adShowing),
          ...cap
        });
        return;
      }
      case 'youtube:captions': {
        const rows = nativeEnglishCaptions(video);
        if (rows.length) {
          respond({ rows, estimated: false, autoOpened: false });
          return;
        }
        ensureEnglishTranscript(video, meta)
          .then(result => respond(result))
          .catch(() => respond({ rows: visibleTranscript(video, meta), estimated: true, autoOpened: false }));
        return true;
      }
      case 'youtube:progress':
        configureWatch(video, message);
        respond({ ratio: coverage?.ratio() ?? 0 });
        return;
      case 'youtube:track':
        configureWatch(video, message);
        if (!segmentPlayback?.active || video.paused) replaceCaptions(video, message.cues, message.language);
        respond({});
        return;
      case 'youtube:pause':
        if (message.keepSegment !== true) segmentPlayback?.clear();
        video.pause();
        respond({});
        return;
      case 'youtube:play': {
        const start = Number(message.start);
        const end = Number(message.end);
        if (!Number.isFinite(start) || start < 0 || start >= video.duration) {
          reply({ ok: false, error: 'Mốc phát nằm ngoài video.' }); return;
        }
        if (message.end !== undefined && !segmentPlayback.setRange(start, end)) {
          reply({ ok: false, error: 'Đoạn phụ đề nằm ngoài video.' }); return;
        }
        if (message.end === undefined) {
          segmentPlayback.clear();
          video.currentTime = start;
        }
        configureWatch(video, message);
        replaceCaptions(video, message.cues, message.language);
        video.play().then(() => respond({})).catch(error => {
          // A seek to the segment end can pause a play request while the video is buffering.
          if (error.name === 'AbortError' && segmentPlayback.active) { respond({}); return; }
          reply({ ok: false, error: 'YouTube chưa cho phát. Chuyển sang tab YouTube, bấm phát rồi thử lại.' });
        });
        return true;
      }
      default:
        reply({ ok: false, error: 'Thao tác phát không hợp lệ.' });
    }
  });
})();
