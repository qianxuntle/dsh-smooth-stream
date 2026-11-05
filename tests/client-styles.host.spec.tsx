import { resolve } from 'node:path'
import { transform } from 'lightningcss'
import { expect, it } from 'vitest'
import { compileClientStyles } from '../build/client-styles.ts'

const filename = 'TypewriterAssistantNodeView.module.css'
const source = Buffer.from('.disclosureContent { display: grid } .disclosureContent[data-collapsed] { content-visibility: hidden }')

it('keeps already mounted monolithic message classes styled after a component hot reload', () => {
  const result = compileClientStyles('dsh-smooth-output', resolve('components/smooth-stream/src/client', filename), source)
  const legacy = transform({ filename: resolve('src/client', filename), code: source, cssModules: { pattern: '[hash]_[local]' } })
  const oldClass = legacy.exports!.disclosureContent!.name
  expect(result.classMap.disclosureContent).not.toBe(oldClass)
  expect(result.css).toContain(`.${oldClass}[data-collapsed]`)
  expect(result.css).toContain(`.${result.classMap.disclosureContent}[data-collapsed]`)
  expect(result.css.match(/content-visibility:hidden/g)).toHaveLength(2)
})

it('does not give the independent cursor component legacy output styles', () => {
  const result = compileClientStyles('dsh-smooth-cursor', resolve('components/smooth-cursor/src/client', filename), source)
  expect(result.css.match(/content-visibility:hidden/g)).toHaveLength(1)
})
