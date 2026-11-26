// part: 33-styles-device -- device detail blocks: health cards, service grid, multi-line routes
    // B.6 / G.4 visuals for 45-device-ops. The section skeleton and the action
    // button skins come from 31-styles-base; this part only adds the card grid,
    // the sparkline and the route rows. Every colour is a --dsw-* token.
    const DEVICE_OPS_CSS = String.raw`
/* ── health cards ──────────────────────────────────────────────────────── */
.sshR-health-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px}
.sshR-health-card{display:flex;flex-direction:column;gap:2px;min-width:0;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2)}
.sshR-health-label{font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sshR-health-value{font-size:var(--dsw-font-s-14-font-size);line-height:var(--dsw-font-s-14-line-height);font-weight:600;color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sshR-health-caption{font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sshR-health-card[data-tone="warn"] .sshR-health-value{color:var(--dsw-alias-state-warn-primary)}
.sshR-health-card[data-tone="error"] .sshR-health-value{color:var(--dsw-alias-state-error-primary)}
.sshR-health-spark{display:block;width:100%;height:20px;margin-top:2px;overflow:visible}
.sshR-health-spark-line{fill:none;stroke:var(--dsw-alias-state-business-primary);stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round;vector-effect:non-scaling-stroke}
.sshR-health-spark-line[data-tone="warn"]{stroke:var(--dsw-alias-state-warn-primary)}
.sshR-health-spark-line[data-tone="error"]{stroke:var(--dsw-alias-state-error-primary)}
.sshR-health-stale{display:inline-flex;align-items:center;gap:4px;font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-state-warn-label)}
.sshR-health-stale-note{margin:8px 0 0;font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-state-warn-label);word-break:break-word}

/* ── service block ─────────────────────────────────────────────────────── */
.sshR-device-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px 12px}
.sshR-device-field{display:flex;flex-direction:column;gap:2px;min-width:0}
.sshR-device-label{font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-label-tertiary)}
.sshR-device-value{min-width:0;font-size:var(--dsw-font-xs-13-font-size);line-height:var(--dsw-font-xs-13-line-height);color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sshR-device-progress{display:flex;align-items:center;gap:8px;min-width:0;margin-top:8px;padding:6px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-label-secondary)}
.sshR-device-progress-text{flex:0 0 auto;color:var(--dsw-alias-label-secondary)}
.sshR-device-progress-line{flex:1 1 auto;min-width:0;color:var(--dsw-alias-label-tertiary)}

/* ── routes ────────────────────────────────────────────────────────────── */
.sshR-device-route-list{display:flex;flex-direction:column;margin:0;padding:0;list-style:none;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);overflow:hidden}
.sshR-device-route{display:flex;align-items:flex-start;gap:8px;min-width:0;padding:8px 10px;border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);transition:background 120ms ease}
.sshR-device-route:first-child{border-top:0}
.sshR-device-route:hover{background:var(--dsw-alias-interactive-bg-hover)}
.sshR-device-route[data-current="true"]{background:var(--dsw-alias-interactive-bg-active)}
.sshR-device-route-main{display:flex;flex:1 1 auto;flex-direction:column;gap:2px;min-width:0}
.sshR-device-route-name{font-size:var(--dsw-font-xs-13-font-size);line-height:var(--dsw-font-xs-13-line-height);font-weight:600;color:var(--dsw-alias-label-primary)}
.sshR-device-route-addr{font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-label-tertiary)}
.sshR-device-route-meta{display:flex;flex-wrap:wrap;gap:2px 8px;min-width:0;color:var(--dsw-alias-label-tertiary)}
.sshR-device-route-fail{color:var(--dsw-alias-state-warn-label)}
.sshR-device-route-actions{display:flex;flex:0 0 auto;align-items:center;gap:4px}
.sshR-device-notice{display:flex;align-items:center;gap:8px;min-width:0;margin-top:8px;padding:6px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height)}
.sshR-device-notice-text{flex:1 1 auto;min-width:0;color:var(--dsw-alias-label-secondary)}
.sshR-device-note{margin:8px 0 0;font-size:var(--dsw-font-xxs-12-font-size);line-height:var(--dsw-font-xxs-12-line-height);color:var(--dsw-alias-label-tertiary)}
.sshR-device-form{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px 12px;margin-bottom:8px}
.sshR-device-dialog-text{margin:0 0 4px;font-size:var(--dsw-font-xs-13-font-size);line-height:var(--dsw-font-xs-13-line-height);color:var(--dsw-alias-label-secondary);word-break:break-word}

@media (prefers-reduced-motion:reduce){
.sshR-device-route{transition:none}
}
`
    addCss(DEVICE_OPS_CSS, 'sshR-device-ops')