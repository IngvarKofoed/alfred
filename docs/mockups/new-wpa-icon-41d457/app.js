const OTHERS = [['Mail', '#2d6cdf', '✉'], ['Maps', '#2f9e55', '➤'], ['Notes', '#e5b800', '✎'], ['Music', '#e0435a', '♪'], ['Photos', '#8a5cf6', '✿'], ['Clock', '#222', '◷'], ['Camera', '#555', '◉']];

function render(v) {
  document.getElementById('note').textContent = VARIANTS[v].note;
  document.getElementById('big').innerHTML = iconSvg(v);
  document.getElementById('masked').innerHTML = iconSvg(v, { safe: true });
  document.getElementById('apple').innerHTML = iconSvg(v);
  document.getElementById('sizes').innerHTML = [16, 32, 48, 72, 120, 192].map(s =>
    `<figure><div style="width:${s}px;height:${s}px" class="${s >= 48 ? 'round' : ''}">${iconSvg(v)}</div><figcaption>${s}px</figcaption></figure>`).join('');
  document.getElementById('fav').href = faviconUrl(v);
  document.getElementById('tabicon').src = faviconUrl(v);
  const apps = OTHERS.map(([n, c, g]) => `<div class="app"><div class="app-icon" style="background:${c}">${g}</div><span>${n}</span></div>`);
  apps.splice(4, 0, `<div class="app"><div class="app-icon alfred">${iconSvg(v)}</div><span>Alfred</span></div>`);
  document.getElementById('home').innerHTML = apps.join('');
  document.getElementById('nicon').innerHTML = iconSvg(v);
}

for (const id of ['badgeBig', 'badgeSmall', 'sbadge', 'nbadge']) document.getElementById(id).innerHTML = badgeSvg();
render('a');
