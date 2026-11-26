// part: 37-styles-dialogs -- shared dialog shell + SSH config import + known-hosts dialogs (C.3/C.4)

    // 0.5.0 C.3/C.4 supplemental sheet. The dialog chrome is shared by the
    // import dialog and the known-hosts dialog (one overlay/card, one header,
    // one fixed footer, one toast host); the two dialogs only add their body
    // internals. Colours stay on --dsw-* tokens and motion is limited to the
    // 120 ms hover transition that the design base uses.
    const DIALOG_CSS = String.raw`
/* ── shared dialog shell ─────────────────────────────────────────────────── */
.sshR-dialog-overlay{position:fixed;inset:0;z-index:1210;display:flex;align-items:center;justify-content:center;padding:16px;background:var(--dsw-alias-bg-mask-1);-webkit-backdrop-filter:var(--dsw-mask-blur);backdrop-filter:var(--dsw-mask-blur)}
.sshR-dialog-card{display:flex;max-height:84vh;flex-direction:column;overflow:hidden;border-radius:var(--dsw-radius-lg);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-prominent);font-family:var(--dsw-font-family);font-size:var(--dsw-font-s-14-font-size);line-height:var(--dsw-font-s-14-line-height);outline:none}
.sshR-dialog-card:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.sshR-dialog-head{display:flex;flex:none;align-items:flex-start;gap:12px;padding:16px 20px 12px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.sshR-dialog-head-main{display:flex;min-width:0;flex:1;flex-direction:column;gap:2px}
.sshR-dialog-title{margin:0;font-size:var(--dsw-font-base-16-font-size);font-weight:600;line-height:var(--dsw-font-base-16-line-height);color:var(--dsw-alias-label-primary)}
.sshR-dialog-subtitle{margin:0;font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-label-tertiary)}
.sshR-dialog-head-actions{display:flex;flex:none;align-items:center;gap:8px}
.sshR-dialog-body{display:flex;min-height:0;flex:1;flex-direction:column;gap:12px;padding:14px 20px 0}
.sshR-dialog-foot{display:flex;flex:none;align-items:center;justify-content:space-between;gap:12px;padding:12px 20px;border-top:1px solid var(--dsw-alias-border-l1)}
.sshR-dialog-foot-left{display:flex;min-width:0;align-items:center;gap:10px;overflow:hidden}
.sshR-dialog-foot-actions{display:flex;flex:none;align-items:center;gap:8px;margin-left:auto}
.sshR-dialog-count{font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);font-weight:500;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.sshR-dialog-hint{display:flex;min-width:0;align-items:center;gap:6px;font-size:var(--dsw-font-xxxs-11-font-size);line-height:var(--dsw-font-xxxs-11-line-height);color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sshR-dialog-busy{display:flex;flex:none;align-items:center;gap:6px;font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-label-secondary)}
.sshR-dialog-card[data-busy=true] .sshR-dialog-body{pointer-events:none;opacity:.7}
.sshR-dialog-state{display:flex;min-height:0;flex:1;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:28px 16px;text-align:center;color:var(--dsw-alias-label-secondary)}
.sshR-dialog-state-text{font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-label-tertiary)}
.sshR-dialog-state-actions{display:flex;align-items:center;gap:8px;margin-top:4px}
.sshR-dialog-focuswrap{display:inline-flex}
.sshR-dialog-confirm{display:flex;flex-direction:column;gap:10px;padding-bottom:4px}
.sshR-dialog-confirm-text{margin:0;font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-label-secondary)}
.sshR-dialog-confirm-note{margin:0;font-size:var(--dsw-font-xxxs-11-font-size);line-height:var(--dsw-font-xxxs-11-line-height);color:var(--dsw-alias-label-tertiary)}
.sshR-dialog-toast-host{position:fixed;right:24px;bottom:24px;z-index:1260;display:flex;width:min(24rem,calc(100vw - 48px));flex-direction:column;gap:8px}
.sshR-dialog-toast{display:flex;align-items:flex-start;gap:8px;border-radius:var(--dsw-radius-md);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-overlay);padding:10px 12px;color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-panel);font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height)}
.sshR-dialog-toast-icon{display:flex;flex:none;margin-top:1px;color:var(--dsw-alias-state-success)}
.sshR-dialog-toast[data-tone=warn] .sshR-dialog-toast-icon{color:var(--dsw-alias-state-warn)}
.sshR-dialog-toast[data-tone=error] .sshR-dialog-toast-icon{color:var(--dsw-alias-state-error)}
.sshR-dialog-toast-text{min-width:0;flex:1;overflow-wrap:anywhere}

/* ── SSH config import dialog (C.3) ─────────────────────────────────────── */
.sshR-import-stack{display:flex;min-height:0;flex:1;flex-direction:column;gap:10px;overflow:hidden}
.sshR-import{display:flex;min-height:0;flex:1;flex-direction:column;gap:10px}
.sshR-import-tabs{align-self:flex-start}
.sshR-import-modehint{margin:0;font-size:var(--dsw-font-xxxs-11-font-size);line-height:var(--dsw-font-xxxs-11-line-height);color:var(--dsw-alias-label-tertiary)}
.sshR-import-toolbar{display:flex;flex:none;align-items:center;justify-content:space-between;gap:8px}
.sshR-import-searchwrap{position:relative;display:flex;min-width:0;flex:1;align-items:center}
.sshR-import-search{flex:1;min-width:0}
.sshR-import-tools{display:flex;flex:none;align-items:center;gap:4px}
.sshR-import-main{display:flex;min-height:0;flex:1;gap:14px}
.sshR-import-listcol{display:flex;min-width:0;min-height:0;flex:1;flex-direction:column;gap:8px;border-right:1px solid var(--dsw-alias-border-l1);padding-right:14px}
.sshR-import-listwrap{display:flex;min-height:0;flex:1;flex-direction:column;outline:none}
.sshR-import-listwrap:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px;border-radius:var(--dsw-radius-sm)}
.sshR-import-list{min-height:0;flex:1;overflow-x:hidden;overflow-y:auto;padding-bottom:12px}
.sshR-import-row{display:flex;align-items:flex-start;gap:8px;border-radius:var(--dsw-radius-sm);border:1px solid transparent;padding:7px 8px;cursor:pointer;transition:background-color 120ms ease,border-color 120ms ease}
.sshR-import-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.sshR-import-row[data-active=true]{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l2)}
.sshR-import-row[data-selected=true]{background:var(--dsw-alias-interactive-bg-active)}
.sshR-import-row[data-disabled=true]{cursor:default}
.sshR-import-row[data-disabled=true] .sshR-import-row-title{color:var(--dsw-alias-label-tertiary)}
.sshR-import-row-main{display:flex;min-width:0;flex:1;flex-direction:column;gap:1px}
.sshR-import-row-title{overflow:hidden;font-family:var(--dsw-font-markdown-code-block-font-family);font-size:var(--dsw-font-xs-13-font-size);line-height:var(--dsw-font-xs-13-line-height);color:var(--dsw-alias-label-primary);text-overflow:ellipsis;white-space:nowrap}
.sshR-import-row-sub{overflow:hidden;font-family:var(--dsw-font-markdown-code-block-font-family);font-size:var(--dsw-font-xxxs-11-font-size);line-height:var(--dsw-font-xxxs-11-line-height);color:var(--dsw-alias-label-tertiary);text-overflow:ellipsis;white-space:nowrap}
.sshR-import-row-tags{display:flex;max-width:46%;flex:none;flex-wrap:wrap;justify-content:flex-end;gap:4px}
.sshR-import-check{display:flex;flex:none;align-items:center;padding-top:2px}
.sshR-import-detail{display:flex;width:320px;min-height:0;flex:none;flex-direction:column;gap:10px;overflow-y:auto;padding-bottom:12px}
.sshR-import-detail-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}
.sshR-import-detail-name{min-width:0;overflow-wrap:anywhere;font-family:var(--dsw-font-markdown-code-block-font-family);font-size:var(--dsw-font-s-14-font-size);line-height:var(--dsw-font-s-14-line-height);font-weight:600;color:var(--dsw-alias-label-primary)}
.sshR-import-detail-grid{display:flex;flex-direction:column;gap:6px;margin:0}
.sshR-import-detail-row{display:flex;flex-direction:column;gap:1px;margin:0}
.sshR-import-detail-key{font-size:var(--dsw-font-xxxs-11-font-size);line-height:var(--dsw-font-xxxs-11-line-height);color:var(--dsw-alias-label-tertiary)}
.sshR-import-detail-value{overflow-wrap:anywhere;font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-label-secondary)}
.sshR-import-detail-value[data-mono=true]{font-family:var(--dsw-font-markdown-code-block-font-family)}
.sshR-import-detail-action{display:flex;align-items:center;gap:6px}
.sshR-import-errors{display:flex;flex-direction:column;gap:4px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:8px}
.sshR-import-errors-head{display:flex;width:100%;align-items:center;gap:6px;border:0;background:transparent;padding:2px 0;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);text-align:left;cursor:pointer}
.sshR-import-errors-head:hover{color:var(--dsw-alias-label-primary)}
.sshR-import-errors-head:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.sshR-import-errors-list{display:flex;flex-direction:column;gap:4px;margin:0;padding:0;list-style:none}
.sshR-import-error-item{overflow-wrap:anywhere;font-family:var(--dsw-font-markdown-code-block-font-family);font-size:var(--dsw-font-xxxs-11-font-size);line-height:var(--dsw-font-xxxs-11-line-height);color:var(--dsw-alias-label-tertiary)}
.sshR-import-files{overflow:hidden;padding-bottom:10px;font-size:var(--dsw-font-xxxs-11-font-size);line-height:var(--dsw-font-xxxs-11-line-height);color:var(--dsw-alias-label-tertiary);text-overflow:ellipsis;white-space:nowrap}
.sshR-import-skeleton{display:flex;width:min(520px,100%);flex-direction:column;gap:8px;padding:4px}
.sshR-import-skeleton-row{display:flex;align-items:center;gap:8px}
.sshR-import-skeleton-check{width:14px;height:14px;flex:none;border-radius:var(--dsw-radius-xs);background:var(--dsw-alias-bg-layer-1)}
.sshR-import-skeleton-bar{height:32px;flex:1;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1)}
.sshR-import-result{display:flex;min-height:0;flex:1;flex-direction:column;gap:10px;overflow-y:auto;padding-bottom:12px}
.sshR-import-result-summary{margin:0;font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-label-secondary)}
.sshR-import-result-group{display:flex;flex-direction:column;gap:5px;border-radius:var(--dsw-radius-md);border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);padding:10px 12px}
.sshR-import-result-head{display:flex;align-items:center;gap:6px;font-size:var(--dsw-font-xxs-12-font-size);font-weight:600;line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-label-secondary)}
.sshR-import-result-list{display:flex;flex-direction:column;gap:2px;margin:0;padding:0;list-style:none}
.sshR-import-result-row{display:flex;align-items:baseline;gap:8px;overflow-wrap:anywhere;font-size:var(--dsw-font-xxxs-11-font-size);line-height:var(--dsw-font-xxxs-11-line-height);color:var(--dsw-alias-label-tertiary)}
.sshR-import-result-alias{flex:none;font-family:var(--dsw-font-markdown-code-block-font-family);color:var(--dsw-alias-label-secondary)}
.sshR-import-result-reason{min-width:0;color:var(--dsw-alias-label-tertiary)}
.sshR-import-result-empty{margin:0;font-size:var(--dsw-font-xxxs-11-font-size);line-height:var(--dsw-font-xxxs-11-line-height);color:var(--dsw-alias-label-tertiary)}

/* The C.3 layout asks for a stacked list/detail pair once the card is narrow. */
.sshR-dialog-card[data-narrow=true] .sshR-import-main{flex-direction:column;gap:10px;overflow-y:auto}
.sshR-dialog-card[data-narrow=true] .sshR-import-listcol{min-height:160px;max-height:38vh;border-right:0;padding-right:0}
.sshR-dialog-card[data-narrow=true] .sshR-import-detail{width:auto;flex:none;border-top:1px solid var(--dsw-alias-border-l1);padding-top:10px;overflow:visible}

/* ── known-hosts dialog (C.4) ───────────────────────────────────────────── */
.sshR-known{display:flex;min-height:0;flex:1;flex-direction:column;gap:10px}
.sshR-known-toolbar{display:flex;flex:none;align-items:center;gap:8px}
.sshR-known-searchwrap{position:relative;display:flex;min-width:0;flex:1;align-items:center}
.sshR-known-search{flex:1;min-width:0}
.sshR-known-count{flex:none;font-size:var(--dsw-font-xxxs-11-font-size);line-height:var(--dsw-font-xxxs-11-line-height);color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.sshR-known-listwrap{display:flex;min-height:0;flex:1;flex-direction:column;outline:none}
.sshR-known-listwrap:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px;border-radius:var(--dsw-radius-sm)}
.sshR-known-list{min-height:0;flex:1;overflow-x:hidden;overflow-y:auto;padding-bottom:12px}
.sshR-known-head{position:sticky;top:0;z-index:1;display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,1.6fr) minmax(0,.7fr) minmax(0,.75fr) minmax(0,.75fr) minmax(0,.8fr) auto;align-items:center;gap:10px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);padding:6px 10px;font-size:var(--dsw-font-xxxs-11-font-size);line-height:var(--dsw-font-xxxs-11-line-height);color:var(--dsw-alias-label-tertiary)}
.sshR-known-row{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,1.6fr) minmax(0,.7fr) minmax(0,.75fr) minmax(0,.75fr) minmax(0,.8fr) auto;align-items:center;gap:10px;border-bottom:1px solid var(--dsw-alias-border-l1);padding:8px 10px;transition:background-color 120ms ease}
.sshR-known-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.sshR-known-cell{min-width:0;display:flex;flex-direction:column;gap:1px}
.sshR-known-addr{overflow:hidden;font-family:var(--dsw-font-markdown-code-block-font-family);font-size:var(--dsw-font-xs-13-font-size);line-height:var(--dsw-font-xs-13-line-height);color:var(--dsw-alias-label-primary);text-overflow:ellipsis;white-space:nowrap}
.sshR-known-addrsub{display:none;overflow:hidden;font-size:var(--dsw-font-xxxs-11-font-size);line-height:var(--dsw-font-xxxs-11-line-height);color:var(--dsw-alias-label-tertiary);text-overflow:ellipsis;white-space:nowrap}
.sshR-known-fp{display:flex;min-width:0;align-items:center;gap:4px}
.sshR-known-fp-text{min-width:0;overflow:hidden;font-family:var(--dsw-font-markdown-code-block-font-family);font-size:var(--dsw-font-xxxs-11-font-size);line-height:var(--dsw-font-xxxs-11-line-height);color:var(--dsw-alias-label-secondary);text-overflow:ellipsis;white-space:nowrap}
.sshR-known-copied{flex:none;font-size:var(--dsw-font-xxxs-11-font-size);color:var(--dsw-alias-state-success)}
.sshR-known-algo{overflow:hidden;font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-label-secondary);text-overflow:ellipsis;white-space:nowrap}
.sshR-known-time{overflow:hidden;font-size:var(--dsw-font-xxxs-11-font-size);line-height:var(--dsw-font-xxxs-11-line-height);color:var(--dsw-alias-label-tertiary);text-overflow:ellipsis;white-space:nowrap}
.sshR-known-nohost{font-size:var(--dsw-font-xxxs-11-font-size);line-height:var(--dsw-font-xxxs-11-line-height);color:var(--dsw-alias-label-tertiary)}
.sshR-known-times{display:flex;flex-direction:column;gap:1px;font-size:var(--dsw-font-xxxs-11-font-size);line-height:var(--dsw-font-xxxs-11-line-height);color:var(--dsw-alias-label-tertiary)}
.sshR-known-times span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sshR-known-hosts{display:flex;min-width:0;flex-wrap:wrap;gap:3px}
.sshR-known-actions{display:flex;flex:none;align-items:center;justify-content:flex-end;gap:6px}
.sshR-known-actions .rem-primitive-icon-btn:hover:not(:disabled){color:var(--dsw-alias-state-error)}
.sshR-known-limit{margin:0;font-size:var(--dsw-font-xxxs-11-font-size);line-height:var(--dsw-font-xxxs-11-line-height);color:var(--dsw-alias-label-tertiary)}
.sshR-known-error{margin:0}
.sshR-known-row[data-busy=true]{opacity:.6;pointer-events:none}

/* 272px/narrow screens: each row becomes a two-line card (C.4). */
.sshR-dialog-card[data-narrow=true] .sshR-known-head{display:none}
.sshR-dialog-card[data-narrow=true] .sshR-known-row{display:flex;flex-direction:column;align-items:stretch;gap:5px;padding:10px 8px}
.sshR-dialog-card[data-narrow=true] .sshR-known-addrsub{display:block}
.sshR-dialog-card[data-narrow=true] .sshR-known-algo,.sshR-dialog-card[data-narrow=true] .sshR-known-time,.sshR-dialog-card[data-narrow=true] .sshR-known-times{display:none}
.sshR-dialog-card[data-narrow=true] .sshR-known-actions{justify-content:flex-start}
`
    addCss(DIALOG_CSS, 'sshR-dialogs')