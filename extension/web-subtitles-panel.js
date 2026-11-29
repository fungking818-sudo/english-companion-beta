import { parseSrt } from './lesson.js';
import { grantBridge, loadTabScript } from './web-bridge.js';

const attach = document.getElementById('web-subs-attach');
const status = document.getElementById('web-subs-status');

attach.addEventListener('click', async () => {
  const origin = document.getElementById('web-subs-site').value;
  attach.disabled = true;
  status.textContent = 'Đang kết nối với tab phim…';
  try {
    await grantBridge(origin);
    const tabs = await chrome.tabs.query({ url: origin, currentWindow: true });
    const tab = tabs.find(candidate => candidate.active) || (tabs.length === 1 ? tabs[0] : null);
    if (!tab) throw new Error('Mở đúng tập trên trang đã chọn, rồi quay lại nút này.');
    const file = document.getElementById('web-subs-file').files[0];
    const rows = file ? parseSrt(await file.text()) : [];
    if (file && !rows.length) throw new Error('Tệp .srt chưa có dòng phụ đề hợp lệ.');
    const data = await loadTabScript(tab.id, 'web-subtitles-beta.js', 'web-subs:attach', { rows }, 1);
    const english = data.english ? 'Đã nhận phụ đề Anh.' : 'Có thể nạp .srt tiếng Anh.';
    const vietnamese = data.vietnamese ? 'Có nút bật/tắt track Việt.' : 'Trang chưa cung cấp track Việt có thể tắt.';
    status.textContent = 'Đã hiện dải dưới video. ' + english + ' ' + vietnamese;
  } catch (error) {
    status.textContent = error.message;
  } finally {
    attach.disabled = false;
  }
});
