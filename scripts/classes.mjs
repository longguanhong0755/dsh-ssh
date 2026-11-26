// Every `rem-`/`sshR-` class the client builds must have a rule in the stylesheet.
//
// The CSS lives in one injected sheet and the markup is spread across parts, so a
// class that gets renamed on one side only has no compiler to complain: the
// element simply loses its box. This walks the parts, collects the class names
// that appear in a `className`, and diffs them against the selectors.
//
// The stylesheet is assembled from every `NN-styles*.js` part (30-styles.js plus
// the 31/32/... supplement parts design work adds), so a rule added in a
// supplement counts. Two kinds of part are not part of the plugin's own class
// contract and are skipped:
//   * 31-styles-vendor.js -- its CSS is the vendored xterm.css, injected by
//     `scripts/build-client.mjs`; it only styles the `.xterm*` widget tree;
//   * 05-vendor-xterm.js -- the vendored xterm.js UMD body, no plugin markup.
//
// Names ending in `-` are template prefixes (`rem-badge-${tone}`), which the
// splitter reduces to a stub; they are skipped on purpose.

import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const clientDir = join(here, '..', 'lib', 'client')

const CLASS = /^(?:rem|sshR)-[a-zA-Z0-9-]+$/u
const PART = /^\d\d-[a-z0-9-]+\.js$/u
const STYLE_PART = /^\d\d-styles(?:-[a-z0-9-]+)?\.js$/u
export const VENDOR_JS_PART = '05-vendor-xterm.js'
export const VENDOR_CSS_PART = '31-styles-vendor.js'

/** All ordered client parts (`NN-*.js`) in `dir`, which the build would concatenate. */
export function partNames(dir = clientDir) {
  return readdirSync(dir)
    .filter((name) => PART.test(name))
    .sort()
}

/** Every part that contributes CSS rules: 30-styles.js plus the NN-styles-*.js supplements. */
export function stylePartNames(dir = clientDir) {
  return partNames(dir).filter((name) => STYLE_PART.test(name))
}

/**
 * @returns {{ used: Map<string, Set<string>>, styled: Set<string>, missing: string[] }}
 */
export function auditClasses(dir = clientDir) {
  const styleFiles = stylePartNames(dir)
  if (styleFiles.length === 0) {
    throw new Error(`no "NN-styles*.js" part found in ${dir} -- did the stylesheet move?`)
  }
  const styled = new Set()
  for (const file of styleFiles) {
    // The vendored sheet does not follow the plugin's `rem-`/`sshR-` naming and
    // is injected from node_modules, so it is not part of this contract.
    if (file === VENDOR_CSS_PART) continue
    const source = readFileSync(join(dir, file), 'utf8')
    for (const match of source.matchAll(/\.((?:rem|sshR)-[a-zA-Z0-9-]+)/gu)) styled.add(match[1])
  }
  const used = new Map()
  for (const file of partNames(dir)) {
    if (styleFiles.includes(file) || file === VENDOR_JS_PART) continue
    const source = readFileSync(join(dir, file), 'utf8')
    for (const match of source.matchAll(/className:\s*(?:`([^`]*)`|'([^']*)'|"([^"]*)")/gu)) {
      const raw = match[1] ?? match[2] ?? match[3] ?? ''
      for (const token of raw.split(/[\s${}?:]+/u)) {
        const name = token.trim()
        if (!CLASS.test(name) || name.endsWith('-')) continue
        if (!used.has(name)) used.set(name, new Set())
        used.get(name).add(file)
      }
    }
  }
  const missing = [...used.keys()].filter((name) => !styled.has(name)).sort()
  return { used, styled, missing }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { used, styled, missing } = auditClasses()
  for (const name of missing) console.log(`unstyled class: ${name}`)
  const styles = stylePartNames()
  console.log(
    `classes: ${used.size} used, ${styled.size} styled across ${styles.length} stylesheet part(s), ` +
      `${missing.length} without a rule`
  )
  process.exitCode = missing.length > 0 ? 1 : 0
}