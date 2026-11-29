const levels = [
  { title: 'Easy', color: '#9ddb9d', ink: '#20563a', wash: '#f0fae9' },
  { title: 'Medium', color: '#f4c45e', ink: '#69470e', wash: '#fff5d6' },
  { title: 'Hard', color: '#ed8c52', ink: '#74351e', wash: '#ffe9d9' },
  { title: 'Hell', color: '#d44850', ink: '#61192b', wash: '#ffe4e7' },
];
const distance = 100;
const lastIndex = levels.length - 1;
const arrowDirection = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 };

function element(tag, className) {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}

function decorations(className, count) {
  return Array.from({ length: count }, () => element('i', className));
}

export function mountDifficulty(root, onSelect) {
  root.classList.add('difficulty-control');
  const group = element('fieldset', 'difficulty-stage');
  group.setAttribute('aria-label', 'Độ khó');

  const landscape = element('div', 'difficulty-landscape');
  landscape.setAttribute('aria-hidden', 'true');
  const worlds = ['meadow', 'field', 'rocks', 'inferno'].map(scene =>
    element('div', `difficulty-world difficulty-${scene}`));
  const [meadow, field, rocks, inferno] = worlds;
  meadow.append(...decorations('difficulty-grass', 3));
  field.append(...decorations('difficulty-grass', 3), ...decorations('difficulty-fleck', 4));
  rocks.append(...decorations('difficulty-fleck', 4));
  inferno.append(...decorations('difficulty-flame', 3));
  landscape.append(...worlds);

  const labelAxis = element('div', 'difficulty-label-axis');
  labelAxis.setAttribute('aria-hidden', 'true');
  const label = element('span', 'difficulty-label');
  labelAxis.append(label);
  const rail = element('div', 'difficulty-rail');
  rail.setAttribute('aria-hidden', 'true');
  const veins = element('div', 'difficulty-veins');
  veins.append(...decorations('difficulty-fissure', 3));
  const stops = element('div', 'difficulty-stops');
  stops.append(...decorations('difficulty-stop', levels.length));
  rail.append(element('div', 'difficulty-shine'), veins, stops);
  const shards = element('div', 'difficulty-shards');
  shards.setAttribute('aria-hidden', 'true');
  shards.append(...decorations('difficulty-shard', 4));

  const slider = element('input', 'difficulty-slider');
  slider.type = 'range';
  slider.min = '0';
  slider.max = String(lastIndex * distance);
  slider.step = '1';
  slider.value = slider.min;
  slider.setAttribute('aria-label', 'Chọn độ khó');
  const badge = element('span', 'difficulty-badge');
  badge.hidden = true;
  group.append(landscape, labelAxis, rail, shards, slider);
  root.replaceChildren(badge, group);

  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let selected = 0;
  let locked = false;
  let previewing = false;
  let effectTimeout;

  function clearEffect() {
    clearTimeout(effectTimeout);
    delete group.dataset.effect;
  }

  function paint(value) {
    const position = value / distance;
    const nearest = Math.round(position);
    const lower = Math.floor(position);
    const upper = Math.min(lower + 1, lastIndex);
    const mix = (position - lower) * 100;
    const title = levels[nearest].title;
    group.style.setProperty('--difficulty-position', `${position / lastIndex * 100}%`);
    for (const [property, key] of [['--difficulty-color', 'color'], ['--difficulty-ink', 'ink'], ['--difficulty-wash', 'wash']]) {
      group.style.setProperty(property,
        `color-mix(in oklab, ${levels[lower][key]}, ${levels[upper][key]} ${mix}%)`);
    }
    group.dataset.preview = String(nearest + 1);
    if (label.textContent !== title) {
      label.textContent = title;
      slider.setAttribute('aria-valuetext', `${title}, mức ${nearest + 1} trên ${levels.length}`);
    }
    worlds.forEach((world, index) => {
      world.style.opacity = String(Math.max(0, 1 - Math.abs(index - position)));
    });
  }

  function snap(index) {
    selected = index;
    slider.value = String(selected * distance);
    group.dataset.committed = String(selected + 1);
    paint(slider.valueAsNumber);
  }

  function commit(index) {
    if (locked) return;
    previewing = false;
    const changed = index !== selected;
    snap(index);
    if (!changed) return;
    clearEffect();
    onSelect(selected + 1);
    if (selected && !locked && !reducedMotion.matches) {
      group.dataset.effect = String(selected + 1);
      effectTimeout = setTimeout(clearEffect, 450);
    }
  }

  slider.addEventListener('input', () => {
    if (locked) return;
    previewing = true;
    if (Math.round(slider.valueAsNumber / distance) !== selected) clearEffect();
    paint(slider.valueAsNumber);
  });
  slider.addEventListener('change', () => commit(Math.round(slider.valueAsNumber / distance)));
  slider.addEventListener('pointercancel', () => {
    previewing = false;
    snap(selected);
  });
  slider.addEventListener('keydown', event => {
    let index;
    if (event.key === 'Home') index = 0;
    else if (event.key === 'End') index = lastIndex;
    else if (Object.hasOwn(arrowDirection, event.key)) {
      index = Math.min(lastIndex, Math.max(0, selected + arrowDirection[event.key]));
    } else return;
    event.preventDefault();
    commit(index);
  });
  snap(0);

  return (value, lock = false) => {
    const index = levels[value - 1] ? value - 1 : 0;
    locked = lock;
    group.hidden = lock;
    badge.hidden = !lock;
    if (lock) {
      badge.dataset.level = String(index + 1);
      badge.textContent = `${levels[index].title} · LVL ${index + 1}`;
      clearEffect();
    }
    if (previewing && !lock && index === selected) return;
    previewing = false;
    if (index !== selected) clearEffect();
    snap(index);
  };
}
