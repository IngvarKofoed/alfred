# App icon is now the moustache and bow tie butler

The PWA icon (`icon.svg`, `icon-512.png`, `icon-192.png`, `apple-touch-icon.png`) is the moustache-and-bow-tie butler mark on `#16181d`, the app's own background, so the theme colour is unchanged.
Android push notifications now carry a white `badge.png` for the status bar (`sw.js` passes `badge: '/badge.png'`).

## Detail
- Artwork source is the mockup's 'Night' variant in `docs/mockups/new-wpa-icon-41d457/icon.js` (`iconSvg('a')`); `icon.svg` is its static output, no safe-zone circle.
- Icons, run in `frontend/public`:
  - `magick -background none -density 384 icon.svg -resize 512x512 -depth 8 PNG32:icon-512.png`
  - `magick -background none -density 288 icon.svg -resize 192x192 -depth 8 PNG32:icon-192.png`
  - `magick -background none -density 288 icon.svg -resize 180x180 -depth 8 PNG32:apple-touch-icon.png`
- Badge: a temporary `/tmp/badge.svg`, not kept in the repo, made from the mockup's `badgeSvg()` with a square `viewBox="80 86 352 352"`, every fill `#fff` (moustache, wings, knot), no background rect and no 1.06 scale group. Then `magick -background none -density 384 /tmp/badge.svg -resize 96x96 -depth 8 PNG32:badge.png`.
- Installed PWAs may keep the old icon until reinstalled. File names are deliberately unchanged, with no cache-busting.
- The 16px non-retina tab icon shows only a light-over-gold smudge. Accepted.
- Black tie and Ivory colourways were considered and dropped; Ivory would have changed the theme colour.
- No re-render script and no build-time generation, by choice: the PNGs are committed outputs of the commands above.
