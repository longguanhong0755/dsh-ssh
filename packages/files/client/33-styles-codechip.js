// part: 33-styles-codechip -- shared error-code chip rules for the files ErrorRow (36 subset)
//
// These three rules are copied verbatim from the aggregate
// lib/client/36-styles-codechip.js. The files UI renders CodeChip inside
// ErrorRow only, so the aggregate-only field-error and attention-reasonline
// rules are intentionally not copied here.
    const CSS_CODECHIP = `
.rem-pillchip[data-code-chip]{display:inline-block;box-sizing:border-box;flex:0 0 auto;align-self:flex-start;height:18px;max-width:100%;min-width:0;padding:0 6px;overflow:hidden;border:0.5px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-caption);font-family:inherit;font-size:var(--dsw-font-xxxs-11-font-size);line-height:var(--dsw-font-xxxs-11-line-height);white-space:nowrap;text-overflow:ellipsis;vertical-align:bottom;cursor:default}
.rem-pillchip[data-code-chip]:hover{background:transparent;color:var(--dsw-alias-label-caption)}
.sshR-error-text > [data-code-chip]{margin-top:2px}
`
