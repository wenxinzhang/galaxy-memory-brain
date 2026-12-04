// regions.js — 舞台底部脑区图例条（脑区模式开启时常驻可见）
import { REGIONS } from '../regions.js';

export function mountRegionStrip(stage, { onFocus } = {}) {
  const el = document.createElement('div');
  el.id = 'region-strip';
  el.hidden = true;
  el.setAttribute('aria-label', '脑区图例');
  el.innerHTML = REGIONS.map(
    (r) => `<button type="button" class="rchip" data-region="${r.key}" style="--rc:${r.color}" title="${r.role}"><i></i>${r.short}<em data-rc="${r.key}"></em></button>`
  ).join('');
  stage.appendChild(el);

  el.querySelectorAll('.rchip').forEach((b) => {
    b.addEventListener('click', () => onFocus?.(b.dataset.region));
  });

  return {
    setState(mode, focus) {
      el.hidden = mode !== 'region';
      el.querySelectorAll('.rchip').forEach((b) => {
        b.classList.toggle('is-active', b.dataset.region === focus);
      });
    },
    setCounts(counts) {
      el.querySelectorAll('[data-rc]').forEach((e) => {
        e.textContent = counts?.[e.dataset.rc] || 0;
      });
    },
    dispose() { el.remove(); },
  };
}
