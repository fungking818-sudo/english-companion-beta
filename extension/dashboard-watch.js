import { YOUTUBE_ORIGIN, canonicalYoutubeUrl, findOrOpenTab, grantBridge, loadTabScript, tabRequest, youtubeVideoId } from './web-bridge.js';

const supportedSites = new Set(['https://animevsub.co.uk', 'https://animevietsub.zone']);

function watchSource(link) {
  const id = youtubeVideoId(link);
  if (id) return { id, url: new URL(canonicalYoutubeUrl(id)), origin: YOUTUBE_ORIGIN };
  try {
    const url = new URL(link);
    if (!supportedSites.has(url.origin) || url.username || url.password) return null;
    url.hash = '';
    return { url, origin: url.origin + '/*' };
  } catch { return null; }
}

export const canWatchLink = link => Boolean(watchSource(link));

export async function openTrackedWatch(link, watchKey) {
  const source = watchSource(link);
  if (!source) throw new Error('Extension chưa đọc được lượt xem trên trang này. Chọn YouTube hoặc video trên máy.');
  await grantBridge(source.origin);
  const { id, url } = source;
  const tab = await findOrOpenTab(url, candidate => id ? youtubeVideoId(candidate) === id : candidate?.split('#')[0] === url.href);
  const method = id ? 'youtube:progress' : 'watch:progress';
  const args = id ? { id, watchKey, watchEnabled: true } : { url: url.href, watchKey };
  const files = id ? ['watch-coverage.js', 'segment-playback.js', 'youtube-content.js']
    : ['watch-coverage.js', 'watched-video-content.js'];
  await loadTabScript(tab, files, method, args, 40);
  return () => tabRequest(tab, method, args).then(({ ratio }) => ratio);
}
