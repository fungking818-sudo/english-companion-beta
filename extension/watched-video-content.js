(() => {
  if (globalThis.englishCompanionWatchedVideo) return;
  globalThis.englishCompanionWatchedVideo = true;
  let expectedUrl;
  const coverage = globalThis.englishCompanionPlayback.watchPlayedVideo(() => location.href.split('#')[0] !== expectedUrl);
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id || message?.bridge !== 'watch:progress') return;
    if (location.href.split('#')[0] !== message.url) {
      reply({ ok: false, terminal: true, error: 'Tab đã chuyển sang trang khác.' });
      return;
    }
    const videos = Array.from(document.querySelectorAll('video')).filter(video =>
      Number.isFinite(video.duration) && video.duration > 0 && video.getBoundingClientRect().width > 0);
    videos.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);
    if (!videos.length) {
      reply({ ok: false, error: 'Chưa đọc được trình phát trên trang. Hãy mở video, rồi thử lại nếu cần.' });
      return;
    }
    expectedUrl = message.url;
    coverage.configure(videos[0], message.watchKey, true);
    reply({ ok: true, data: { ratio: coverage.ratio() } });
  });
})();
