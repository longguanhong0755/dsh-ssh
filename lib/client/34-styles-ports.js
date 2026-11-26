// part: 34-styles-ports -- port forward pane: rule list, cards, dialog and port picker
    // ── port forwards (spec F.4) ───────────────────────────────────────────
    // Only the box model and the weight hierarchy are declared here: colours,
    // radii and fonts are --dsw-alias-* tokens so the sheet follows the host
    // light/dark themes. The rule row is a wrapping flex card, so a narrow pane
    // stacks the actions under the description without a second stylesheet.
    // The 480px add/edit dialog lives inside the shell Modal; these classes only
    // arrange its fields.
    const PORTS_CSS = `
.sshR-ports{min-width:0}
.sshR-ports-list{display:flex;flex-direction:column;gap:8px;min-width:0}
.sshR-ports-note{margin:0;font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-label-tertiary)}

/* ── rule card ─────────────────────────────────────────────────────────── */
.sshR-ports-rule{display:flex;flex-wrap:wrap;align-items:flex-start;gap:8px 12px;min-width:0;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1);padding:10px 12px;transition:border-color .12s ease}
.sshR-ports-rule:hover{border-color:var(--dsw-alias-border-l4)}
.sshR-ports-rule[data-state=error]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent)}
.sshR-ports-main{display:flex;flex:1 1 15rem;min-width:0;flex-direction:column;gap:6px}
.sshR-ports-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}
.sshR-ports-desc{min-width:0;font-family:var(--dsw-font-markdown-code-block-font-family);font-size:var(--dsw-font-xs-13-font-size);line-height:var(--dsw-font-xs-13-line-height);color:var(--dsw-alias-label-primary)}
.sshR-ports-meta{display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px;min-width:0}
.sshR-ports-state{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%}
.sshR-ports-state-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-label-secondary)}
.sshR-ports-state[data-tone=success] .sshR-ports-state-text{color:var(--dsw-alias-state-success-primary)}
.sshR-ports-state[data-tone=warn] .sshR-ports-state-text{color:var(--dsw-alias-state-warn-primary)}
.sshR-ports-state[data-tone=error] .sshR-ports-state-text{color:var(--dsw-alias-state-error-primary)}
.sshR-ports-meta .sshR-check{margin:0;font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-label-secondary)}
.sshR-ports-meta .sshR-check input{width:14px;height:14px}
.sshR-ports-actions{display:flex;flex:none;align-items:center;gap:4px;margin-left:auto}
.sshR-ports-morewrap{position:relative;display:inline-flex}
.sshR-ports-morewrap>.sshR-menu{position:absolute;top:calc(100% + 4px);right:0;z-index:20}
.sshR-ports-rule-error{flex:1 1 100%;margin-top:2px}

/* ── transient feedback / loading ─────────────────────────────────────── */
.sshR-ports-toast{display:flex;align-items:center;gap:6px;min-width:0;border-radius:var(--dsw-radius-md);padding:6px 10px;font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 10%,transparent);color:var(--dsw-alias-label-primary)}
.sshR-ports-toast[data-tone=warn]{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 12%,transparent)}
.sshR-ports-toast[data-tone=success]{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent)}
.sshR-ports-toast[data-tone=error]{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent)}
.sshR-ports-toast>svg{flex:none;width:14px;height:14px}
.sshR-ports-loading{display:flex;align-items:center;gap:8px;padding:8px 0;color:var(--dsw-alias-label-secondary)}

/* ── dialog fields ─────────────────────────────────────────────────────── */
/* The shell Modal maps its width prop onto fixed bands; F.4 asks for 480px, so
   the feature class wins over .rem-primitive-modal-medium by specificity. */
.rem-primitive-modal.sshR-ports-dialog{width:min(480px,100%)}
.sshR-ports-form{display:flex;flex-direction:column;gap:12px;min-width:0}
.sshR-ports-form .sshR-field{margin-bottom:0}
.sshR-ports-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px;min-width:0}
.sshR-ports-tabs{width:100%}
.sshR-ports-tabs .rem-seg-tabs{display:flex;width:100%}
.sshR-ports-tabs .rem-seg-tab{flex:1}
.sshR-ports-pickrow{display:flex;justify-content:flex-start;margin-top:4px}
.rem-modal-foot>.sshR-row{width:100%;justify-content:flex-end}

/* ── remote listening-port picker ─────────────────────────────────────── */
.sshR-ports-portpick{display:flex;flex-direction:column;gap:6px;min-width:0;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);padding:8px}
.sshR-ports-picktitle{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-label-secondary)}
.sshR-ports-portlist{max-height:180px;padding:0}
.sshR-ports-portrow{display:flex;width:100%;align-items:center;gap:8px;min-width:0;border:0;border-bottom:1px solid var(--dsw-alias-border-l2);background:transparent;padding:6px 8px;text-align:left;font-family:inherit;font-size:var(--dsw-font-xs-13-font-size);line-height:var(--dsw-font-xs-13-line-height);color:var(--dsw-alias-label-primary);cursor:pointer;transition:background-color .12s ease}
.sshR-ports-portrow:last-child{border-bottom:0}
.sshR-ports-portrow:hover{background:var(--dsw-alias-interactive-bg-hover)}
.sshR-ports-portrow:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-2px}
.sshR-ports-portnum{flex:none;min-width:3.5em;font-family:var(--dsw-font-markdown-code-block-font-family);font-variant-numeric:tabular-nums}
.sshR-ports-portproc{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);font-size:var(--dsw-font-xxs-12-font-size)}
.sshR-ports-portaddr{flex:none;color:var(--dsw-alias-label-tertiary);font-size:var(--dsw-font-xxs-12-font-size)}

/* A narrow pane (settings side panel) turns the card into a stacked block. The
   panel can be 272px wide while the window stays wide, so repeat the rules for
   the page container; the viewport query still serves the dialog on phones. */
@media (max-width:560px){
  .sshR-ports-actions{margin-left:0;width:100%;justify-content:flex-end}
  .sshR-ports-grid{grid-template-columns:1fr}
  .sshR-ports-desc{white-space:normal;overflow-wrap:anywhere}
}
@container (max-width:560px){
  .sshR-ports-actions{margin-left:0;width:100%;justify-content:flex-end}
  .sshR-ports-grid{grid-template-columns:1fr}
  .sshR-ports-desc{white-space:normal;overflow-wrap:anywhere}
}
`
    addCss(PORTS_CSS, 'sshR-ports')