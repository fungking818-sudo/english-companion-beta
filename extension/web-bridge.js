export const YOUTUBE_ORIGIN = 'https://www.youtube.com/*';
export const GEMINI_ORIGIN = 'https://gemini.google.com/*';

export async function grantBridge(origin) {
  const granted = await chrome.permissions.request({ permissions: ['scripting'], origins: [origin] });
  if (!granted) throw new Error('Quyền chưa được cấp. Bạn vẫn có thể dùng luồng thủ công.');
}

export function youtubeVideoId(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    const id = url.hostname === 'youtu.be' ? url.pathname.split('/')[1]
      : ['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(url.hostname)
        ? (url.pathname === '/watch' ? url.searchParams.get('v') : url.pathname.match(/^\/(?:embed|live)\/([^/]+)\/?$/)?.[1])
        : '';
    return /^[\w-]{11}$/.test(id || '') ? id : '';
  } catch { return ''; }
}

export const canonicalYoutubeUrl = id => `https://www.youtube.com/watch?v=${id}`;

export function geminiUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin === 'https://gemini.google.com' && !url.username && !url.password) return url.href;
  } catch { /* caller shows the manual path */ }
  return '';
}

export async function findOrOpenTab(url, match, active = true) {
  const tabs = await chrome.tabs.query({ url: url.origin + '/*' });
  const tab = tabs.find(tab => match(tab.url));
  if (tab) {
    if (active) await chrome.tabs.update(tab.id, { active: true });
    return tab.id;
  }
  return (await chrome.tabs.create({ url: url.href, active })).id;
}

function isClosedTabError(err) {
  const text = String(err?.message || err || '');
  return /no tab with id|invalid tab id|tabs cannot be edited/i.test(text);
}

export async function loadTabScript(tabId, filename, method, payload, attempts = 25) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const files = Array.isArray(filename) ? filename : [filename];
      await chrome.scripting.executeScript({ target: { tabId }, files });
      return await tabRequest(tabId, method, payload);
    } catch (error) {
      if (isClosedTabError(error)) {
        const closed = new Error('Tab đã đóng hoặc không còn tồn tại.');
        closed.terminal = true;
        closed.tabClosed = true;
        throw closed;
      }
      lastError = error;
      if (error.terminal) throw error;
      await new Promise(resolve => setTimeout(resolve, 450));
    }
  }
  throw new Error(lastError?.message || 'Tab chưa sẵn sàng.');
}

export async function tabRequest(tabId, method, data = {}) {
  let response;
  try {
    response = await chrome.tabs.sendMessage(tabId, { bridge: method, ...data });
  } catch (err) {
    if (isClosedTabError(err) || /receiving end does not exist/i.test(String(err?.message || ''))) {
      const closed = new Error('Tab đã đóng hoặc mất kết nối. Hãy kết nối lại tab.');
      closed.tabClosed = isClosedTabError(err) || !tabId;
      throw closed;
    }
    throw err;
  }
  if (!response?.ok) {
    const error = new Error(response?.error || 'Tab chưa sẵn sàng.');
    error.terminal = Boolean(response?.terminal);
    throw error;
  }
  return response.data;
}
