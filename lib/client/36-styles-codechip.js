// part: 36-styles-codechip -- shared machine error-code chip (ErrorRow, field errors, needs attention)

    // Shared CodeChip visual (spec B.8): label-caption text on a border-l2
    // capsule. The title attribute carries the full code; long values stay on
    // one line and ellipsize instead of pushing a retry button or action out of
    // the row. This part loads after the base stylesheet and only overrides the
    // pill when it is the shared code chip.
    const CODE_CHIP_CSS = String.raw`
.rem-pillchip[data-code-chip]{display:inline-block;box-sizing:border-box;flex:0 0 auto;align-self:flex-start;height:18px;max-width:100%;min-width:0;padding:0 6px;overflow:hidden;border:0.5px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-caption);font-family:inherit;font-size:var(--dsw-font-xxxs-11-font-size);line-height:var(--dsw-font-xxxs-11-line-height);white-space:nowrap;text-overflow:ellipsis;vertical-align:bottom;cursor:default}
.rem-pillchip[data-code-chip]:hover{background:transparent;color:var(--dsw-alias-label-caption)}
.rem-field-err > [data-code-chip]{margin-left:auto}
.sshR-error-text > [data-code-chip]{margin-top:2px}
.sshR-panel-attention-reasonline{display:flex;align-items:center;gap:4px;max-width:100%;min-width:0}
.sshR-panel-attention-reasonline .sshR-panel-attention-reason{flex:1 1 auto;min-width:0}
.sshR-panel-attention-reasonline [data-code-chip]{flex:0 1 auto;max-width:55%}
`
    addCss(CODE_CHIP_CSS, 'sshR-code-chip')
