// part: 32-styles-terminal -- terminal tab shell, status bar and scrollbar chrome
    // ── terminal ────────────────────────────────────────────────────────────
    // Spec D.5. `sshR-terminal` is the tab body (a flex column so the status bar
    // can take the bottom strip only while the session is not live); the xterm
    // widget tree itself is styled by the vendored xterm.css and is not touched.
    // The body is content-box so FitAddon's computed parent width/height excludes
    // its 8px padding; otherwise cols/rows overshoot and a scrollbar appears.
    // Colours stay on --dsw-alias-* tokens so dark/light follow the host; the
    // ANSI palette lives in 63 as JS constants because xterm takes it as data.
    const TERMINAL_CSS = `
.sshR-terminal{display:flex;height:100%;min-height:0;flex-direction:column;background:var(--dsw-alias-bg-base)}
.sshR-terminal-body{box-sizing:content-box;flex:1;min-height:0;padding:8px;overflow:hidden}
.sshR-terminal-body .xterm{height:100%}
.sshR-terminal-status{display:flex;flex:none;min-height:24px;align-items:center;gap:8px;padding:0 8px;border-top:1px solid var(--dsw-alias-border-l1);font:var(--dsw-font-xs-13);color:var(--dsw-alias-label-secondary)}
.sshR-terminal-status-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sshR-terminal-status-actions{display:flex;flex:none;align-items:center;gap:6px;margin-left:auto}
.sshR-terminal-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sshR-terminal-menu{position:fixed;z-index:1200}
/* The scrollbar keeps the host's thin-token treatment instead of xterm's
   default square thumb: scrollbar-width/-color cover the modern engines and
   the webkit pseudo elements the rest. */
.sshR-terminal-body .xterm-viewport{scrollbar-width:thin;scrollbar-color:var(--dsw-alias-scrollbar-bg-l2) transparent}
.sshR-terminal-body .xterm-viewport::-webkit-scrollbar{width:8px;height:8px}
.sshR-terminal-body .xterm-viewport::-webkit-scrollbar-track{background:transparent}
.sshR-terminal-body .xterm-viewport::-webkit-scrollbar-thumb{border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-scrollbar-bg-l2)}
.sshR-terminal-body .xterm-viewport::-webkit-scrollbar-thumb:hover{background:var(--dsw-alias-scrollbar-hover-l2)}
`
    addCss(TERMINAL_CSS, 'sshR-terminal')