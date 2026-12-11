import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT_DIR = resolve(import.meta.dirname, '..')

interface PackageManifest {
  name?: string
  version?: string
  private?: boolean
  main?: string
  types?: string
  bin?: Record<string, string>
  exports?: Record<string, string | { default?: string; types?: string }>
  files?: string[]
  engines?: Record<string, string>
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  dsh?: {
    bundle?: {
      patch?: string | string[]
    }
  }
}

function readJson(relPath: string): PackageManifest {
  return JSON.parse(readFileSync(join(ROOT_DIR, relPath), 'utf8')) as PackageManifest
}

describe('Root OpenPals DSH Bundle Packaging Contract', () => {
  const rootPkg = readJson('package.json')

  it('declares an installable public DSH bundle at the repository root without a prepare build hook', () => {
    expect(rootPkg.name).toBe('openpals')
    expect(rootPkg.private).not.toBe(true)
    expect(rootPkg.engines?.['dsh']).toBeTruthy()
    expect(rootPkg.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    expect(rootPkg.scripts?.['prepare']).toBeUndefined()

    const patchPath = join(ROOT_DIR, 'cordis.patch.yml')
    expect(existsSync(patchPath)).toBe(true)
    const patchContent = readFileSync(patchPath, 'utf8')
    expect(patchContent).toContain("name: 'openpals-host'")
    expect(patchContent).toContain("name: 'openpals-client-ui'")

    expect(rootPkg.main).toBeTruthy()
    expect(existsSync(join(ROOT_DIR, rootPkg.main!))).toBe(true)
    expect(rootPkg.types).toBeTruthy()
    expect(existsSync(join(ROOT_DIR, rootPkg.types!))).toBe(true)
    expect(rootPkg.bin?.['openpals']).toBeTruthy()
    expect(existsSync(join(ROOT_DIR, rootPkg.bin!['openpals']!))).toBe(true)

    for (const entry of rootPkg.files ?? []) {
      expect(existsSync(join(ROOT_DIR, entry)), `missing files entry "${entry}"`).toBe(true)
    }
  })

  it('keeps all 5 published package versions aligned and avoids workspace:* in root dependencies for git installs', () => {
    const version = rootPkg.version
    expect(version).toMatch(/^\d+\.\d+\.\d+/)

    const subpackages = [
      'packages/protocol/package.json',
      'packages/host/package.json',
      'packages/client-ui/package.json',
      'packages/relay/package.json',
    ]
    for (const rel of subpackages) {
      const pkg = readJson(rel)
      expect(pkg.version, `${rel} version must match root openpals@${version}`).toBe(version)
    }

    expect(rootPkg.dependencies?.['openpals-host']).toBe(version)
    expect(rootPkg.dependencies?.['openpals-client-ui']).toBe(version)
    for (const [dep, spec] of Object.entries(rootPkg.dependencies ?? {})) {
      expect(spec.startsWith('workspace:'), `root dependency "${dep}" must not use workspace: protocol`).toBe(false)
    }

    const wsConfig = readFileSync(join(ROOT_DIR, 'pnpm-workspace.yaml'), 'utf8')
    expect(wsConfig).toMatch(/linkWorkspacePackages:\s*true/)
  })
})
