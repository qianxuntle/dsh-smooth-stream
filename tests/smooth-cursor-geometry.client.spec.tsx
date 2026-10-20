import { afterEach, expect, it, vi } from 'vitest'
import { measurePosition } from '../src/client/smoothCursorGeometry.ts'
import { glyphSampleFor } from '../src/client/smoothCursorMetrics.ts'

afterEach(()=>{vi.restoreAllMocks();document.body.replaceChildren();window.getSelection()?.removeAllRanges()})

it('reuses a pre-read contenteditable box instead of reading the field a second time',()=>{
  const field=document.createElement('div')
  field.setAttribute('data-composer-input','')
  field.setAttribute('contenteditable','true')
  field.style.cssText='font-size:16px;line-height:24px'
  field.textContent='hello'
  document.body.append(field)
  const range=document.createRange();range.setStart(field.firstChild!,2);range.collapse(true)
  Object.defineProperty(range,'getClientRects',{value:()=>[{left:120,top:240,width:0,height:20,right:120,bottom:260}]})
  const selection=window.getSelection()!;selection.removeAllRanges();selection.addRange(range)
  const read=vi.spyOn(field,'getBoundingClientRect').mockImplementation(()=>{throw new Error('duplicate field layout read')})
  const box={left:100,top:200,right:500,bottom:300,width:400,height:100,x:100,y:200,toJSON:()=>({})} as DOMRect
  const position=measurePosition(field,box)
  expect(position?.x).toBe(120)
  expect(position?.y).toBeGreaterThanOrEqual(240)
  expect(read).not.toHaveBeenCalled()
})

it('keeps CJK sample detection and password privacy without copying whitespace away',()=>{
  const field=document.createElement('textarea')
  field.value=' \n\t'.repeat(10000)+'中'
  expect(glyphSampleFor(field)).toBe('国')
  field.value='  hello  '
  expect(glyphSampleFor(field)).toBe('H')
  field.value='';field.placeholder='请输入'
  expect(glyphSampleFor(field)).toBe('国')
  const password=document.createElement('input');password.type='password';password.value='中文'
  expect(glyphSampleFor(password)).toBe('H')
})
