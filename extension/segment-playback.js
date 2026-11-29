(() => {
  if (globalThis.englishCompanionSegment) return;

  const styles = new CSSStyleSheet();
  styles.replaceSync(`
    :host { position:absolute; inset:0; z-index:54; pointer-events:none; }
    :host([data-below-video]) { bottom:32px; }
    button, label { pointer-events:auto; color:#fff; background:#10221de8; }
    button {
      position:absolute; top:50%; left:50%; transform:translate(-50%,-50%);
      width:56px; height:56px; padding:0; border:0; border-radius:50%;
      font:26px/1 system-ui,sans-serif; cursor:pointer;
    }
    button[data-playing]:not(:hover):not(:focus-visible) { opacity:0; }
    button:focus-visible, input:focus-visible { outline:2px solid #aaf1d2; outline-offset:3px; }
    label {
      position:absolute; inset-inline:4%; bottom:var(--ec-segment-bottom, 8px);
      display:grid; grid-template-columns:auto minmax(0,1fr) auto; align-items:center;
      gap:8px; padding:0 9px; border-radius:8px;
      font:500 12px/1 system-ui,sans-serif; font-variant-numeric:tabular-nums;
    }
    :host([data-below-video]) label { inset-inline:0; bottom:-32px; border-radius:0; }
    input { min-width:0; width:100%; height:32px; margin:0; accent-color:#aaf1d2; cursor:pointer; }
  `);

  function timeLabel(seconds) {
    const total = Math.floor(seconds + 0.0001);
    const minutes = String(Math.floor(total / 60)).padStart(2, '0');
    return minutes + ':' + String(total % 60).padStart(2, '0');
  }

  function attach(video, player, { canControl = () => true, hideNative = false, bottom } = {}) {
    const overlay = document.createElement('div');
    overlay.className = 'english-companion-segment-controls';
    overlay.hidden = true;
    if (hideNative) overlay.setAttribute('data-below-video', '');
    if (bottom) overlay.style.setProperty('--ec-segment-bottom', bottom);
    const shadow = overlay.attachShadow({ mode: 'open' });
    shadow.adoptedStyleSheets = [styles];
    const button = document.createElement('button');
    button.type = 'button';
    const icon = document.createElement('span');
    icon.setAttribute('aria-hidden', 'true');
    button.append(icon);
    const timeline = document.createElement('label');
    const now = document.createElement('span');
    const endTime = document.createElement('span');
    const seek = document.createElement('input');
    seek.type = 'range';
    seek.step = 'any';
    seek.setAttribute('aria-label', 'Tua trong đoạn');
    timeline.append(now, seek, endTime);
    shadow.append(button, timeline);
    player.append(overlay);

    const listeners = new AbortController();
    let range;
    let frame;
    let nativeWasVisible;
    const active = () => range && canControl();
    const atEnd = () => video.currentTime >= range[1] - 0.001;

    function render() {
      overlay.hidden = !active();
      if (overlay.hidden) return;
      const [start, end] = range;
      const current = Math.min(end, Math.max(start, video.currentTime));
      seek.value = current;
      now.textContent = timeLabel(current);
      endTime.textContent = timeLabel(end);
      seek.setAttribute('aria-valuetext', now.textContent + ' / ' + endTime.textContent);
      const paused = video.paused;
      const finished = atEnd();
      button.toggleAttribute('data-playing', !paused);
      button.setAttribute('aria-label', !paused ? 'Tạm dừng' : finished ? 'Phát lại đoạn' : 'Phát đoạn');
      icon.textContent = !paused ? 'Ⅱ' : finished ? '↻' : '▶';
    }

    function seekWithinRange(seconds) {
      const [start, end] = range;
      const target = Math.min(end, Math.max(start, seconds));
      if (target >= end) video.pause();
      if (video.currentTime !== target) video.currentTime = target;
      render();
    }

    function tick() {
      if (active() && atEnd()) seekWithinRange(range[1]);
      else render();
    }

    function cancelFrame() {
      if (frame !== undefined) video.cancelVideoFrameCallback?.(frame);
      frame = undefined;
    }

    function scheduleFrame() {
      if (!video.requestVideoFrameCallback || frame !== undefined || !range || video.paused) return;
      frame = video.requestVideoFrameCallback(() => {
        frame = undefined;
        tick();
        scheduleFrame();
      });
    }

    function clear() {
      if (range && hideNative) video.controls = nativeWasVisible;
      if (hideNative) player.classList.remove('has-segment-controls');
      range = undefined;
      cancelFrame();
      render();
    }

    function setRange(start, end) {
      clear();
      const finish = Math.min(video.duration, end);
      if (!Number.isFinite(start) || start < 0 || !Number.isFinite(finish) || finish <= start) return false;
      range = [start, finish];
      seek.min = start;
      seek.max = finish;
      if (hideNative) {
        nativeWasVisible = video.controls;
        video.controls = false;
        player.classList.add('has-segment-controls');
      }
      seekWithinRange(start);
      scheduleFrame();
      return true;
    }

    const on = (element, event, listener) => element.addEventListener(event, listener, { signal: listeners.signal });
    on(video, 'timeupdate', tick);
    on(video, 'seeking', () => {
      if (active()) seekWithinRange(video.currentTime);
    });
    on(video, 'play', () => {
      if (active() && atEnd()) seekWithinRange(range[0]);
      render();
      scheduleFrame();
    });
    on(video, 'pause', () => { cancelFrame(); render(); });
    on(seek, 'input', () => { if (active()) seekWithinRange(seek.valueAsNumber); });
    on(seek, 'keydown', event => {
      if (!active()) return;
      event.stopPropagation();
      if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        seekWithinRange(range[event.key === 'Home' ? 0 : 1]);
      }
    });
    on(button, 'click', () => {
      if (!active()) return;
      if (!video.paused) { video.pause(); return; }
      if (atEnd()) seekWithinRange(range[0]);
      video.play().catch(render);
    });

    return {
      setRange, clear,
      get active() { return Boolean(range); },
      destroy() {
        clear();
        listeners.abort();
        overlay.remove();
      }
    };
  }

  globalThis.englishCompanionSegment = { attach };
})();
