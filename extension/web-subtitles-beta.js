(() => {
  if (globalThis.englishCompanionBetaSubtitles) return;
  globalThis.englishCompanionBetaSubtitles = true;
  let current;

  function playerVideos(doc = document, outerFrame = null) {
    const videos = [...doc.querySelectorAll('video')].map(video => ({
      video,
      anchor: outerFrame || video.closest('.art-video-player, .plyr, .jwplayer, .dplayer, .video-js') ||
        (video.parentElement === doc.body ? video : video.parentElement)
    }));
    for (const frame of doc.querySelectorAll('iframe')) {
      if (frame.contentDocument) videos.push(...playerVideos(frame.contentDocument, outerFrame || frame));
    }
    return videos;
  }

  const languageIs = (track, language) => {
    const label = track.label || '';
    return track.language.toLowerCase().split(/[-_]/)[0] === language ||
      (language === 'vi' ? /vietnamese|vietsub|tiếng việt/i : /english|tiếng anh/i).test(label);
  };

  function make(tag, text) {
    const element = document.createElement(tag);
    if (text) element.textContent = text;
    return element;
  }

  function createBar({ video, anchor }, rows) {
    const bar = make('section');
    bar.id = 'english-companion-beta-caption-bar';
    bar.setAttribute('aria-label', 'Dải phụ đề English Companion Beta');
    bar.style.cssText = 'position:relative;display:block;box-sizing:border-box;isolation:isolate;background:#102f25;color:#f0fff6;border:1px solid #37755c;border-radius:10px;padding:10px 12px;margin:6px 0 12px;font:14px/1.5 system-ui,sans-serif;text-align:center;white-space:normal;';
    anchor.after(bar);

    const line = make('p');
    line.style.cssText = 'margin:0;min-height:1.5em;white-space:pre-line;overflow-wrap:anywhere';
    const actions = make('div');
    actions.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;justify-content:center;margin-top:6px;';
    bar.append(line, actions);

    function button(text, id, callback) {
      const field = make('button', text);
      field.type = 'button';
      field.id = id;
      field.style.cssText = 'border:1px solid #61947e;border-radius:6px;padding:4px 8px;background:#eaf9f0;color:#123b2b;font:inherit;cursor:pointer;';
      field.addEventListener('click', callback);
      actions.append(field);
      return field;
    }

    const originals = new Map();
    let english;
    let closed = false;
    let mask;
    const tracks = () => Array.from(video.textTracks).filter(track => ['captions', 'subtitles'].includes(track.kind));
    function setTrack(track, mode) {
      if (!originals.has(track)) originals.set(track, track.mode);
      if (track.mode !== mode) track.mode = mode;
    }

    const toggleVi = button('Tắt Vietsub', 'ec-beta-toggle-vi', () => {
      const vietnamese = tracks().filter(track => languageIs(track, 'vi'));
      const shown = vietnamese.some(track => track.mode === 'showing');
      for (const track of vietnamese) setTrack(track, shown ? 'hidden' : 'showing');
      update();
    });

    function placeMask() {
      if (!mask) return;
      const box = video.getBoundingClientRect();
      let left = box.left;
      let top = box.top;
      for (let win = video.ownerDocument.defaultView; win !== window; win = win.parent) {
        const frame = win.frameElement.getBoundingClientRect();
        left += frame.left;
        top += frame.top;
      }
      mask.style.left = (left + box.width * 0.10) + 'px';
      mask.style.top = (top + box.height * Number(maskPosition.value) / 100) + 'px';
      mask.style.width = (box.width * 0.80) + 'px';
      mask.style.height = Math.max(10, box.height * 0.085) + 'px';
    }
    const toggleMask = button('Che chữ dính hình', 'ec-beta-toggle-mask', () => {
      if (mask) { mask.remove(); mask = null; }
      else {
        mask = make('div');
        mask.setAttribute('aria-hidden', 'true');
        mask.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;border-radius:4px;background:#101010;';
        document.body.append(mask);
      }
      toggleMask.setAttribute('aria-pressed', String(Boolean(mask)));
      maskPosition.hidden = !mask;
      placeMask();
    });
    toggleMask.setAttribute('aria-pressed', 'false');
    const maskPosition = make('input');
    maskPosition.type = 'range';
    maskPosition.min = '50';
    maskPosition.max = '91';
    maskPosition.value = '81';
    maskPosition.hidden = true;
    maskPosition.setAttribute('aria-label', 'Vị trí thanh che Vietsub');
    maskPosition.addEventListener('input', placeMask);
    actions.append(maskPosition);

    const exit = () => {
      if (closed) return;
      closed = true;
      bar.remove();
      mask?.remove();
      for (const [track, original] of originals) track.mode = original;
      english?.removeEventListener('cuechange', update);
      video.removeEventListener('timeupdate', update);
      video.removeEventListener('seeked', update);
      video.textTracks.removeEventListener('addtrack', update);
      video.textTracks.removeEventListener('change', update);
      window.removeEventListener('resize', placeMask);
      window.removeEventListener('scroll', placeMask, true);
      window.removeEventListener('pagehide', exit);
      if (current?.video === video) current = null;
    };
    button('Đóng dải', 'ec-beta-close', exit);

    function update() {
      if (closed) return;
      if (!video.isConnected || !bar.isConnected) { exit(); return; }
      const availableTracks = tracks();
      const vietnamese = availableTracks.filter(track => languageIs(track, 'vi'));
      toggleVi.disabled = !vietnamese.length;
      toggleVi.textContent = vietnamese.some(track => track.mode === 'showing') ? 'Tắt Vietsub' : 'Hiện Vietsub';
      let value;
      if (rows.length) {
        const ms = video.currentTime * 1000;
        value = rows.filter(row => row.start_ms <= ms && ms < row.end_ms).map(row => row.text).join('\n');
      } else {
        const detected = availableTracks.find(track => languageIs(track, 'en'));
        if (detected !== english) {
          english?.removeEventListener('cuechange', update);
          english = detected;
          english?.addEventListener('cuechange', update);
        }
        if (english) {
          setTrack(english, 'hidden');
          value = Array.from(english.activeCues || [], cue => cue.text).join('\n');
        }
      }
      line.textContent = rows.length || english ? value || ' ' : 'Chưa có phụ đề Anh. Nạp .srt đúng tập từ Side Panel.';
      placeMask();
    }
    video.addEventListener('timeupdate', update);
    video.addEventListener('seeked', update);
    video.textTracks.addEventListener('addtrack', update);
    video.textTracks.addEventListener('change', update);
    window.addEventListener('resize', placeMask);
    window.addEventListener('scroll', placeMask, true);
    window.addEventListener('pagehide', exit, { once: true });
    current = { video, exit };
    update();
    return {
      english: rows.length > 0 || Boolean(english),
      vietnamese: tracks().some(track => languageIs(track, 'vi'))
    };
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id || message?.bridge !== 'web-subs:attach') return;
    const candidates = playerVideos().filter(({ video, anchor }) => {
      const box = anchor.getBoundingClientRect();
      return box.width >= 160 && box.height >= 70 && video.readyState >= 1 &&
        Number.isFinite(video.duration) && video.duration > 0;
    });
    candidates.sort((a, b) => b.video.duration - a.video.duration);
    if (!candidates.length) {
      reply({ ok: false, terminal: true, error: 'Chưa đọc được video trên trang. Mở đúng tập và phát phim rồi thử lại. Một số trình phát nhúng có thể không hỗ trợ beta.' });
      return;
    }
    current?.exit();
    const rows = Array.isArray(message.rows) ? message.rows : [];
    reply({ ok: true, data: createBar(candidates[0], rows) });
  });
})();
