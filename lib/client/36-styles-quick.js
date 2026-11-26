// part: 36-styles-quick -- quick connect palette (search box, groups, rows, hint row)
    // 0.5.0 H chapter supplemental sheet. The palette lives on the shell overlay
    // layer as a fixed, centered search card: it draws its own mask (H.1 asks for
    // one instead of a Modal, so opening it cannot steal focus from the wizard).
    // Every colour/radius/font comes from a --dsw-* token; the mask keeps the
    // shell's own mask token so light/dark follow the host theme. Box sizing keeps
    // the card inside a 272px-wide sidebar window (248px of usable width) and the
    // list scrolls on its own, never the page.
    const QUICK_CSS = String.raw`
/* ── quick connect palette ───────────────────────────────────────────────── */
.sshR-quick-overlay{position:fixed;inset:0;z-index:1215;display:flex;align-items:flex-start;justify-content:center;padding:12vh 12px 16px;background:var(--dsw-alias-bg-mask-1);-webkit-backdrop-filter:var(--dsw-mask-blur);backdrop-filter:var(--dsw-mask-blur)}
.sshR-quick{box-sizing:border-box;display:flex;width:min(560px,calc(100vw - 24px));max-height:min(480px,70vh);flex-direction:column;overflow:hidden;border-radius:var(--dsw-radius-lg);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-prominent);font-family:var(--dsw-font-family);font-size:var(--dsw-font-s-14-font-size);line-height:var(--dsw-font-s-14-line-height)}
.sshR-quick-head{display:flex;flex:none;align-items:center;gap:8px;padding:10px 14px;border-bottom:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-tertiary)}
.sshR-quick-searchwrap{display:flex;min-width:0;flex:1;align-items:center}
.sshR-quick-search{width:100%;box-sizing:border-box;border:0;background:transparent;outline:none;font-family:inherit;font-size:var(--dsw-font-base-16-font-size);line-height:var(--dsw-font-base-16-line-height);color:var(--dsw-alias-label-primary)}
.sshR-quick-search::placeholder{color:var(--dsw-alias-label-tertiary)}
.sshR-quick-search:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.sshR-quick-body{display:flex;min-height:0;flex:1;flex-direction:column;gap:2px;overflow-y:auto;overscroll-behavior:contain;padding:6px 6px 12px;outline:none}
.sshR-quick-body:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-2px}
.sshR-quick-body::-webkit-scrollbar{width:10px}
.sshR-quick-body::-webkit-scrollbar-thumb{border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-scrollbar-bg-l2)}
.sshR-quick-group{display:flex;flex-direction:column;gap:2px}
.sshR-quick-group-head{padding:6px 8px 2px;font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);font-weight:600;color:var(--dsw-alias-label-tertiary);text-align:left}
.sshR-quick-item{box-sizing:border-box;display:flex;width:100%;min-height:34px;align-items:center;gap:8px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;padding:7px 8px;color:inherit;font:inherit;text-align:left;cursor:pointer;transition:background-color 120ms ease}
.sshR-quick-item:hover{background:var(--dsw-alias-interactive-bg-hover)}
.sshR-quick-item[data-active=true]{background:var(--dsw-alias-interactive-bg-active)}
.sshR-quick-item:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-2px}
.sshR-quick-item[data-disabled=true]{opacity:.45;cursor:default}
.sshR-quick-item[data-disabled=true]:hover{background:transparent}
.sshR-quick-item-main{display:flex;min-width:0;flex:1;flex-direction:column;gap:1px}
.sshR-quick-item-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
.sshR-quick-item-sub{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-label-tertiary)}
.sshR-quick-item-side{display:flex;flex:none;align-items:center;gap:6px;font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-label-tertiary)}
.sshR-quick-item-side-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sshR-quick-loading{display:flex;align-items:center;gap:8px;padding:8px;font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-label-secondary)}
.sshR-quick-foot{display:flex;flex:none;align-items:center;gap:12px;overflow:hidden;padding:6px 14px;border-top:1px solid var(--dsw-alias-border-l1)}
.sshR-quick-hint{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--dsw-font-xxxs-11-font-size);line-height:var(--dsw-font-xxxs-11-line-height);color:var(--dsw-alias-label-tertiary)}

/* 272px sidebar: the row keeps the title/subtitle but drops the trailing label
   so the address never pushes the row over the card (H.4.4). */
@media (max-width:340px){
  .sshR-quick-overlay{padding-top:6vh}
  .sshR-quick-item-side-text{display:none}
}

@media (prefers-reduced-motion:reduce){
  .sshR-quick-item{transition:none}
}
`
    addCss(QUICK_CSS, 'sshR-quick')
