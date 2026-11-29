const storageKey = 'display_theme';
const palettes = {
  default: { from: '#e9f5ee', to: '#f6f9f7', angle: '180' },
  ocean: { from: '#6da6d9', to: '#8edfdb', angle: '135' },
  lavender: { from: '#9a82dc', to: '#f3b9dd', angle: '135' },
  peach: { from: '#e99971', to: '#f7d389', angle: '135' },
};
const initial = { preset: 'default', ...palettes.default };
const root = document.documentElement;
const form = document.getElementById('theme-form');
const field = key => document.getElementById('theme-' + key);

function valid(value) {
  return value && (value.preset === 'custom' || Object.hasOwn(palettes, value.preset)) &&
    [value.from, value.to].every(color => typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color)) &&
    ['90', '135', '180'].includes(value.angle);
}

function paint(theme) {
  root.toggleAttribute('data-custom-theme', theme.preset !== 'default');
  root.style.setProperty('--theme-from', theme.from);
  root.style.setProperty('--theme-to', theme.to);
  root.style.setProperty('--theme-angle', theme.angle + 'deg');
}

function showSaved(theme) {
  const current = valid(theme) ? theme : initial;
  paint(current);
  if (form) {
    for (const key of ['preset', 'from', 'to', 'angle']) field(key).value = current[key];
  }
}

if (form) {
  const current = () => ({
    preset: field('preset').value,
    from: field('from').value,
    to: field('to').value,
    angle: field('angle').value,
  });
  field('preset').addEventListener('change', () => {
    const preset = field('preset').value;
    showSaved(Object.hasOwn(palettes, preset) ? { preset, ...palettes[preset] } : current());
    field('status').textContent = '';
  });
  for (const key of ['from', 'to', 'angle']) {
    field(key).addEventListener('input', () => {
      field('preset').value = 'custom';
      paint(current());
      field('status').textContent = '';
    });
  }
  async function save(theme) {
    try {
      await chrome.storage.local.set({ [storageKey]: theme });
      field('status').textContent = theme.preset === 'default' ? 'Đã dùng màu mặc định.' : 'Đã lưu màu giao diện.';
    } catch {
      field('status').textContent = 'Lưu màu chưa thành công. Hãy thử lại.';
    }
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    save(current());
  });
  field('reset').addEventListener('click', () => {
    showSaved(initial);
    save(initial);
  });
}

chrome.storage.local.get(storageKey).then(value => showSaved(value[storageKey])).catch(() => {});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[storageKey]) showSaved(changes[storageKey].newValue);
});
