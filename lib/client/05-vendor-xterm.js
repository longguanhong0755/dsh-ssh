// part: 05-vendor-xterm -- vendored xterm.js UMD core + fit addon (bodies injected by the build)
    // ── vendored terminal engine ───────────────────────────────────────────
    // The client is a classic browser script: there is no package resolution at
    // runtime, so `npm run build:client` inlines the UMD builds of the packages
    // the terminal UI needs. Each marker line below is build metadata: the build
    // replaces it with an IIFE that evaluates that UMD bundle against a private
    // `module`/`exports` pair (and a `self` alias of `globalThis`), so nothing
    // ever leaks onto `window`.
    //
    // Versions are pinned in package.json (devDependencies); the build verifies
    // the installed version against that pin and records it in a comment. Re-run
    // `npm run build:client` after changing the pin.
    //
    // Public part-scope names for the rest of the client:
    //   XTerm    -- @xterm/xterm's `Terminal` class
    //   FitAddon -- @xterm/addon-fit's `FitAddon` class
    // @vendor: @xterm/xterm lib/xterm.js as __vendorXterm
    // @vendor: @xterm/addon-fit lib/addon-fit.js as __vendorFit
    const XTerm = __vendorXterm.Terminal
    const FitAddon = __vendorFit.FitAddon
