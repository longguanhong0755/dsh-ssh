// part: 31-styles-vendor -- vendored @xterm/xterm stylesheet (body injected by the build)
    // ── vendored terminal stylesheet ───────────────────────────────────────
    // `npm run build:client` replaces the placeholder below with the contents of
    // node_modules/@xterm/xterm/css/xterm.css. String.raw keeps the CSS text
    // byte-for-byte (the build itself escapes backticks/`${` if a future version
    // ever contains them). The sheet only styles the `.xterm*` widget tree, which
    // is why this part is exempt from the plugin class/colour audits; the
    // plugin's own rules live in the other 3x-styles-* parts.
    // @vendor-css: @xterm/xterm css/xterm.css
    const VENDOR_CSS = String.raw`__XTERM_CSS_BODY__`
    // `addCss` is declared by 30-styles.js, which the bundle evaluates before
    // this part. The typeof guard only matters for a hot-swapped bundle that lost
    // that part: it must not throw while loading.
    typeof addCss === 'function' && addCss(VENDOR_CSS)
