import { createHash } from 'node:crypto'
import { CINNA_LOGO_OUTLINES } from '../../shared/cinnaLogo'

// The browser follows its own colour scheme, not the app's theme, so the page
// carries its colours: the app's neutral surfaces and the icon's copper.
const STYLE = `
:root { color-scheme: light dark; --bg: #f5f5f5; --card: #fff; --border: #d4d4d4; --text: #1a1a1a; --muted: #555; }
@media (prefers-color-scheme: dark) {
  :root { --bg: #0f0f0f; --card: #1a1a1a; --border: #333; --text: #e0e0e0; --muted: #999; }
}
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
  background: var(--bg); color: var(--text);
  font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
main { width: 100%; max-width: 400px; padding: 40px 32px; text-align: center;
  background: var(--card); border: 1px solid var(--border); border-radius: 16px; }
svg { display: block; width: 112px; height: auto; margin: 0 auto 28px; }
h1 { margin: 0 0 8px; font-size: 20px; line-height: 1.3; font-weight: 600; }
p { margin: 0; color: var(--muted); }
`

/** Nothing loads or runs on the page: its one inline style is allowed by hash. */
export const OAUTH_CALLBACK_CSP =
  `default-src 'none'; style-src 'sha256-${createHash('sha256').update(STYLE).digest('base64')}'; frame-ancestors 'none'`

/** Fixed, so nothing from the callback reaches it, and neutral: the token exchange has not happened yet. */
export const OAUTH_CALLBACK_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Return to Cinna</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<svg viewBox="0 0 352 216" aria-hidden="true">
<defs><linearGradient id="copper" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#d97a4a"/><stop offset="1" stop-color="#a34d1f"/></linearGradient></defs>
<path fill="url(#copper)" fill-rule="evenodd" d="${CINNA_LOGO_OUTLINES.join('')}"/>
</svg>
<h1>Return to Cinna</h1>
<p>Continue in the app to check the authorization result. You can close this tab.</p>
</main>
</body>
</html>`
