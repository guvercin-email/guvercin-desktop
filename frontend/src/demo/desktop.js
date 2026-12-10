// What `guvercin:bootstrap` and `guvercin:demo-badge` resolve to in the desktop
// build: nothing to install and no badge to draw. vite.config.js swaps in
// src/demo/install.js and src/demo/DemoBadge.jsx for `vite --mode demo`.

export default function NoDemoBadge() {
  return null
}
