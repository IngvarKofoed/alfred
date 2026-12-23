// The icon artwork, drawn once and reused at every size. viewBox 0 0 512 512.
// Everything sits inside the maskable safe zone: a circle of radius 205 around the centre.
const MOUSTACHE_R = 'M256 198 C284 168 338 170 372 204 C392 214 414 200 410 170 C418 176 424 196 416 214 C404 238 376 244 344 240 C306 238 278 228 256 216 Z';
const BOW_R = 'M276 292 L352 264 Q366 259 366 274 L366 342 Q366 357 352 352 L276 324 Z';
const moustache = f => `<g fill="${f}"><path d="${MOUSTACHE_R}"/><path d="${MOUSTACHE_R}" transform="translate(512 0) scale(-1 1)"/></g>`;
const bow = (wing, knot) => `<g fill="${wing}"><path d="${BOW_R}"/><path d="${BOW_R}" transform="translate(512 0) scale(-1 1)"/></g><rect x="234" y="284" width="44" height="48" rx="10" fill="${knot}"/>`;

const VARIANTS = {
  a: { name: 'Night', bg: '#16181d', note: 'Night: the app\'s own dark background (#16181d), an ivory moustache and a gold bow tie. The theme colour stays #16181d, so the manifest and index.html keep their colours.',
       art: () => moustache('#f3efe6') + bow('#c9a24a', '#a8842f') },
};

const iconSvg = (v, opts = {}) =>
  `<svg viewBox="0 0 512 512" xmlns="http://www.w3.org/2000/svg">` +
  (opts.transparent ? '' : `<rect width="512" height="512" fill="${VARIANTS[v].bg}"/>`) +
  `<g transform="translate(256 256) scale(1.06) translate(-256 -256)">${VARIANTS[v].art()}</g>` + (opts.safe ? '<circle cx="256" cy="256" r="205" fill="none" stroke="#6ea8fe" stroke-width="3" stroke-dasharray="10 8"/>' : '') +
  `</svg>`;

const badgeSvg = () => `<svg viewBox="80 120 352 260" xmlns="http://www.w3.org/2000/svg">${moustache('#fff')}${bow('#fff', '#fff')}</svg>`;
const faviconUrl = v => 'data:image/svg+xml,' + encodeURIComponent(iconSvg(v));
