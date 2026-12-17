/**
 * Plantilla HTML de las páginas propias (remoto y panel local, ADR-142): sobria, con los colores del
 * logo; claro y oscuro. Sin scripts externos.
 */

export function esc(s: string) {
    return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export const REPO_URL = "https://github.com/changazo/udesa-mcp";
const CAFECITO_URL = "https://cafecito.app/changazo";
/** Marca de GitHub (octicon mark-github, 16×16). */
const GITHUB_ICON = `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16"><path fill="currentColor" d="M8 0c4.42 0 8 3.58 8 8a8.01 8.01 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>`;

/** Plantilla de las páginas del remoto y el panel local: sobria, con los colores del logo; claro y oscuro. */
export function page(title: string, body: string, extraHead = "") {
    return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><link rel="icon" type="image/png" href="/favicon.png"><link rel="apple-touch-icon" href="/apple-touch-icon.png">${extraHead}
<style>
:root{--green:#329C32;--blue:#014A94;--blue-btn:#014A94;--blue-soft:#edf4fc;--blue-ink:#0c3c72;--blue-border:#3b82c4;--pink:#C887B9;--ink:#1d2433;--muted:#5b6475;--bg:#f4f6f9;--bg-soft:#f9fafc;--card:#fff;--line:#e3e6eb;--line-strong:#cbd2dc;--code:#eef1f4;--shadow:0 1px 3px rgba(15,23,42,.05),0 10px 28px rgba(15,23,42,.045)}
@media (prefers-color-scheme:dark){:root{--ink:#e8eaee;--muted:#9aa3b2;--bg:#0f1115;--bg-soft:#1a1e26;--card:#15181e;--line:#2a2f38;--line-strong:#3c4350;--code:#232831;--blue:#6aa6e8;--blue-btn:#1f62ab;--blue-soft:#132338;--blue-ink:#b9d7f6;--blue-border:#5b9be0;--shadow:none}}
*{box-sizing:border-box}
body{font:15px/1.55 system-ui,"Segoe UI",sans-serif;margin:0;padding:40px 16px;color:var(--ink);background:var(--bg)}
body:has(.panel-grid){padding:24px 20px}
main{max-width:640px;margin:0 auto;background:var(--card);border:1px solid var(--line);border-top:4px solid var(--green);border-radius:14px;padding:26px 30px;box-shadow:var(--shadow)}
main:has(.panel-grid){max-width:1060px}
header{display:flex;align-items:center;gap:14px;margin-bottom:10px}
.logo{width:46px;height:46px;flex:none}
h1{font-size:1.3rem;line-height:1.25;margin:0;color:var(--blue);letter-spacing:-.01em}
h2{font-size:1.06rem;line-height:1.3;margin:16px 0 8px;color:var(--ink);letter-spacing:-.005em}
p{margin:8px 0}
a{color:var(--blue)}
.warn,.ok,.err,.info{border-left:4px solid transparent;padding:10px 14px;border-radius:8px;margin:12px 0;font-size:.94rem;line-height:1.48}
.warn{background:#fff5e6;color:#4a3200;border-left-color:#e59417}
.ok{background:#edf7ed;color:#1b4d1b;border-left-color:var(--green)}
.err{background:#fdecea;color:#681b16;border-left-color:#d32f2f}
.info{background:var(--blue-soft);color:var(--blue-ink);border-left-color:var(--blue-border)}
@media (prefers-color-scheme:dark){.warn{background:#332714;color:#ffdca8}.ok{background:#152c18;color:#b7e4bc}.err{background:#331817;color:#f7b6b2}}
button{font:inherit;font-size:.93rem;font-weight:500;padding:9px 16px;border-radius:8px;border:1px solid transparent;background:var(--blue-btn);color:#fff;cursor:pointer;transition:background .12s ease,border-color .12s ease,filter .12s ease}
button:hover{filter:brightness(1.08)}
button.secondary{background:transparent;color:var(--ink);border-color:var(--line-strong)}
button.secondary:hover{filter:none;background:var(--bg-soft);border-color:var(--muted)}
button.copy-btn{padding:6px 12px;font-size:.84rem;border-radius:6px;background:var(--blue-btn);color:#fff;white-space:nowrap;flex:none}
button:focus-visible,a:focus-visible,summary:focus-visible,input:focus-visible{outline:2px solid var(--blue);outline-offset:2px}
code{background:var(--code);padding:1px 5px;border-radius:4px;font-size:.88em}
.otp-input{font:inherit;font-size:1.35rem;font-variant-numeric:tabular-nums;letter-spacing:.24em;padding:9px 12px;width:9.5em;margin-top:6px;border:1px solid var(--line-strong);border-radius:8px;background:var(--card);color:var(--ink)}
.panel-topbar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding-bottom:14px;border-bottom:1px solid var(--line);margin-bottom:4px}
.panel-subtitle{font-size:.84rem;color:var(--muted);margin:0}
.panel-grid{display:grid;grid-template-columns:1fr;gap:20px;margin-top:16px;align-items:start}
@media (min-width:860px){.panel-grid{grid-template-columns:minmax(330px,41%) minmax(0,1fr);gap:24px}}
.panel-status{border:1px solid var(--line);border-radius:12px;padding:16px 18px;background:var(--bg-soft)}
.panel-status h2{margin:0 0 12px;font-size:.78rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);font-weight:700}
.status-list{display:flex;flex-direction:column;margin:0}
.status-sep{font-size:.73rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);font-weight:700;padding:12px 0 6px;margin-top:4px;border-top:1px dashed var(--line-strong)}
.status-row{display:flex;flex-direction:column;gap:2px;padding:8px 0;border-top:1px solid var(--line)}
.status-row:first-child,.status-sep+.status-row{border-top:0;padding-top:0}
.status-row:last-child{padding-bottom:0}
.status-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.status-label{font-weight:600;font-size:.9rem}
.status-detail{font-size:.8rem;color:var(--muted);line-height:1.38}
.badge{display:inline-flex;align-items:center;gap:6px;padding:2px 9px;border-radius:999px;font-size:.78rem;font-weight:600;line-height:1.45;white-space:nowrap}
.badge::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}
.badge-ok{background:#e3f3e3;color:#1b5e20}
.badge-err{background:#fdecea;color:#8c1d18}
.badge-warn{background:#fff3db;color:#7a4b00}
.badge-info{background:var(--blue-soft);color:var(--blue-ink)}
.badge-muted{background:var(--code);color:var(--muted)}
.badge-muted::before{opacity:.55}
@media (prefers-color-scheme:dark){.badge-ok{background:#152c18;color:#a8dfa8}.badge-err{background:#331817;color:#f7b6b2}.badge-warn{background:#332714;color:#ffdca8}}
.panel-action{min-width:0;border:1px solid var(--line);border-radius:12px;padding:20px 22px;background:var(--card)}
.panel-action>h2:first-child{margin-top:0;font-size:1.12rem}
.panel-action form,.step-card form{margin-top:12px}
.panel-action .btn-row form,.step-card .btn-row form{margin-top:0}
.sub-action{margin-top:20px;padding-top:16px;border-top:1px solid var(--line)}
.sub-action h2{margin-top:0;font-size:.98rem}
details.more-actions{margin-top:20px;padding-top:14px;border-top:1px solid var(--line)}
details.more-actions summary{cursor:pointer;font-size:.88rem;font-weight:600;color:var(--muted)}
details.more-actions summary:hover{color:var(--ink)}
details.more-actions[open] summary{color:var(--ink);margin-bottom:6px}
.cmd-row{display:flex;align-items:center;gap:10px;background:var(--code);padding:9px 12px;border-radius:8px;margin:10px 0;border:1px solid var(--line)}
.cmd-row code{background:transparent;padding:0;flex:1 1 auto;min-width:0;overflow-x:auto;white-space:nowrap;font-family:ui-monospace,Consolas,monospace;font-size:.86em}
.step-card{border:1px solid var(--line);border-radius:10px;padding:16px 18px;margin:12px 0;background:var(--bg-soft)}
.step-nav{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:10px 0}
.step-pill{display:inline-block;padding:4px 10px;border-radius:999px;border:1px solid var(--line);text-decoration:none;font-size:.84rem;color:var(--muted);background:var(--card)}
.step-pill:hover{border-color:var(--muted);color:var(--ink)}
.step-pill.active{background:var(--blue-btn);border-color:var(--blue-btn);color:#fff;font-weight:600}
.step-fail{margin-top:10px;padding-top:8px;border-top:1px solid var(--line);font-size:.9rem}
.step-pager{display:flex;justify-content:space-between;gap:10px;margin-top:14px;padding-top:10px;border-top:1px solid var(--line);font-size:.9rem}
.btn-row{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-top:16px}
.panel-footer{margin-top:18px;padding-top:12px;border-top:1px solid var(--line)}
.meta{color:var(--muted);font-size:.84rem;line-height:1.45}
footer{max-width:640px;margin:14px auto 0;display:flex;gap:10px;justify-content:center;flex-wrap:wrap;font-size:.86rem}
body:has(.panel-grid) footer{max-width:1060px}
footer a{display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border:1px solid var(--line);border-radius:999px;background:var(--card);color:var(--muted);text-decoration:none}
footer a:hover{color:var(--ink);border-color:var(--muted)}
</style>
</head><body><main><header><img class="logo" src="/logo.png" alt="" width="48" height="48"><h1>${esc(title)}</h1></header>${body}</main>
<footer><a href="${REPO_URL}" rel="noopener">${GITHUB_ICON}GitHub</a><a href="${CAFECITO_URL}" rel="noopener">☕ Invitame un cafecito</a></footer></body></html>`;
}
