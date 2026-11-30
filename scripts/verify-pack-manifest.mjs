/**
 * Parse the `npm pack --dry-run --json` manifest across npm CLI output formats.
 * npm 11 emits a one-item array; npm 12 emits an object keyed by package name.
 */
export function parsePackManifest(json, expectedName) {
  let parsed
  try {
    parsed = JSON.parse(json)
  } catch (error) {
    throw new Error(`npm pack returned invalid JSON: ${error.message}`, { cause: error })
  }

  let manifests
  if (Array.isArray(parsed)) {
    manifests = parsed
  } else if (parsed && typeof parsed === 'object') {
    manifests = Object.entries(parsed).map(([name, manifest]) => ({
      ...manifest,
      // npm 12's key is the package identity even if the value omits `name`.
      name: manifest && typeof manifest === 'object' && manifest.name ? manifest.name : name
    }))
  } else {
    throw new Error('npm pack JSON must be a one-package array or package-name object')
  }

  if (manifests.length !== 1) {
    throw new Error(`npm pack JSON must contain exactly one package manifest; received ${manifests.length}`)
  }
  const manifest = manifests[0]
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('npm pack JSON package manifest must be an object')
  }
  if (manifest.name !== expectedName) {
    throw new Error(`npm pack JSON package name ${JSON.stringify(manifest.name)} does not match ${JSON.stringify(expectedName)}`)
  }
  if (!Array.isArray(manifest.files)) {
    throw new Error('npm pack JSON package manifest must contain a files array')
  }
  return manifest
}
