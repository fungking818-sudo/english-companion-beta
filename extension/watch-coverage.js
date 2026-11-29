// Loaded as an ES module dependency in player.html and as an isolated script on YouTube.
(() => {
  if (globalThis.englishCompanionPlayback) return;

  function mergeRanges(ranges, duration) {
    if (!Number.isFinite(duration) || duration <= 0) return [];
    const sorted = [];
    for (const range of ranges) {
      if (!Array.isArray(range)) continue;
      const [start, end] = range;
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      const clipped = [Math.max(0, start), Math.min(end, duration)];
      if (clipped[1] > clipped[0]) sorted.push(clipped);
    }
    sorted.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const [start, end] of sorted) {
      const prior = merged.at(-1);
      if (prior && start <= prior[1]) prior[1] = Math.max(prior[1], end);
      else merged.push([start, end]);
    }
    return merged;
  }

  function computePlayedRatio(ranges, duration) {
    if (!Number.isFinite(duration) || duration <= 0) return 0;
    return mergeRanges(ranges, duration).reduce((sum, [start, end]) => sum + end - start, 0) / duration;
  }

  function watchPlayedVideo(excluded = () => false, now = () => performance.now()) {
    let media;
    let lap;
    let enabled = false;
    let last;
    let duration = 0;
    let ranges = [];
    const cut = () => { last = undefined; };

    function sample(event) {
      if (!enabled || !media || media.seeking || excluded(media)) {
        cut();
        return;
      }
      if (Number.isFinite(media.duration) && media.duration > 0) duration = media.duration;
      const current = media.currentTime;
      const stamp = now();
      const playing = !media.paused && !media.ended;
      if (last && duration > 0 && (playing || ['pause', 'ended'].includes(event?.type))) {
        const delta = current - last.mediaTime;
        // Seeking events usually cut the sample. This also rejects discontinuous clocks.
        const limit = (stamp - last.stamp) / 1000 * last.rate * 1.25 + 0.18;
        if (delta > 0 && delta <= limit) {
          const played = media.played;
          const confirmed = [];
          for (let i = 0; i < played.length; i++) {
            const start = Math.max(last.mediaTime, played.start(i));
            const end = Math.min(current, played.end(i));
            if (end > start) confirmed.push([start, end]);
          }
          if (confirmed.length) ranges = mergeRanges([...ranges, ...confirmed], duration);
        }
      }
      last = playing ? { mediaTime: current, stamp, rate: media.playbackRate || 1 } : undefined;
    }

    const listeners = {
      playing: sample, timeupdate: sample, ratechange: sample, pause: sample, ended: sample,
      seeking: cut, seeked: sample, emptied: cut, waiting: cut,
    };

    function configure(video, key, track) {
      if (media === video && lap === key && enabled === track) return;
      if (media !== video || lap !== key) {
        for (const [name, handler] of Object.entries(listeners)) media?.removeEventListener(name, handler);
        if (lap !== key) { ranges = []; duration = 0; }
        media = video;
        lap = key;
        for (const [name, handler] of Object.entries(listeners)) media?.addEventListener(name, handler);
      }
      enabled = track;
      cut();
      sample();
    }

    return { configure, cut, ratio: () => computePlayedRatio(ranges, duration) };
  }

  globalThis.englishCompanionPlayback = Object.freeze({ computePlayedRatio, watchPlayedVideo });
})();
