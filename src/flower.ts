// The Social Backup forget-me-not (ui/icon.svg), with IDs that cannot clash with X's page.
export const FLOWER =
  // 18.75px like X's own action icons; an inline size so page styles cannot change it.
  '<svg viewBox="0 0 512 512" aria-hidden="true" style="flex:none;width:18.75px;height:18.75px;display:block">' +
  '<defs><linearGradient id="sb-tip-petal" x1="96" y1="96" x2="416" y2="416" gradientUnits="userSpaceOnUse">' +
  '<stop offset="0" stop-color="#9ad8ff"/><stop offset="1" stop-color="#4f7dff"/></linearGradient>' +
  '<mask id="sb-tip-cuts" maskUnits="userSpaceOnUse" x="0" y="0" width="512" height="512"><rect width="512" height="512" fill="#fff"/>' +
  '<path fill="none" stroke="#000" stroke-linecap="round" stroke-width="10" d="M256 256l77.6-106.8M256 256l125.5 40.8M256 256v132M256 256l-125.5 40.8M256 256l-77.6-106.8"/>' +
  '<circle cx="256" cy="256" r="56"/></mask></defs>' +
  '<g transform="translate(256 256) scale(1.44) translate(-256 -246.5)"><g fill="url(#sb-tip-petal)" mask="url(#sb-tip-cuts)">' +
  '<circle cx="256" cy="156" r="76"/><circle cx="351.1" cy="225.1" r="76"/><circle cx="314.8" cy="336.9" r="76"/>' +
  '<circle cx="197.2" cy="336.9" r="76"/><circle cx="160.9" cy="225.1" r="76"/></g>' +
  '<circle cx="256" cy="256" r="38" fill="#ffd66e"/></g></svg>';
