import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = process.cwd()
const read = (file: string): string => readFileSync(join(root, file), 'utf8')
const manifest = (file: string) => JSON.parse(read(file))

describe('native component bundle layout', () => {
  it('keeps one pure bundle with two independent client packages', () => {
    const bundle = manifest('package.json')
    expect(bundle.name).toBe('dsh-smooth-stream')
    expect(bundle.dsh.client).toBeUndefined()
    expect(bundle.exports['./client']).toBeUndefined()
    expect(bundle.dependencies).toMatchObject({
      'dsh-smooth-output': 'file:components/smooth-stream',
      'dsh-smooth-cursor': 'file:components/smooth-cursor',
    })
    for (const [directory, packageName] of [['smooth-stream', 'dsh-smooth-output'], ['smooth-cursor', 'dsh-smooth-cursor']]) {
      const component = manifest(`components/${directory}/package.json`)
      expect(component.name).toBe(packageName)
      expect(component.version).toBe(bundle.version)
      expect(component.dsh.client.platform).toBe('web')
      expect(component.exports['./client'].default).toBe('./lib/client.js')
    }
  })

  it('preserves the existing output row identity and adds one cursor row', () => {
    const patch = read('cordis.patch.yml')
    expect(patch.match(/- id:/g)).toHaveLength(2)
    expect(patch).toMatch(/id: smooth-stream\s+name: dsh-smooth-output/)
    expect(patch).toMatch(/id: smooth-cursor\s+name: dsh-smooth-cursor/)
  })

  it('registers each settings page on its own native row', () => {
    const output = read('components/smooth-stream/src/client/index.ts')
    const cursor = read('components/smooth-cursor/src/client/index.tsx')
    expect(output).toContain("key: 'dsh-smooth-stream#smooth-stream'")
    expect(cursor).toContain("key: 'dsh-smooth-stream#smooth-cursor'")
    expect(output).not.toContain('installSmoothInputCursor')
    expect(cursor).not.toContain('TypewriterAssistant')
    for (const source of [output, cursor]) expect(source).toContain("name: 'plugins.row.config'")
  })

  it('does not import one component implementation from the other', () => {
    for (const [component, other] of [['smooth-stream', 'smooth-cursor'], ['smooth-cursor', 'smooth-stream']]) {
      const directory = `components/${component}/src`
      for (const file of readdirSync(join(root, directory), { recursive: true, encoding: 'utf8' }).filter(file => /\.tsx?$/.test(file))) {
        const imports = read(join(directory, file)).match(/(?:from\s*|import\s*\()['"][^'"]+['"]/g) ?? []
        expect(imports.filter(specifier => specifier.includes(`/${other}/`))).toEqual([])
      }
    }
  })

  it('gives the group and both components distinct Chinese display names', () => {
    expect(manifest('locale/zh.json').meta.title).toBe('流畅体验组件')
    expect(manifest('components/smooth-stream/locale/zh.json').meta.title).toBe('平滑输出')
    expect(manifest('components/smooth-cursor/locale/zh.json').meta.title).toBe('平滑光标')
  })
})
