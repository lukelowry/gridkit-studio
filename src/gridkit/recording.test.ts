import { describe, expect, it } from 'vitest'

import { Case } from '../model/case.js'
import { catalog } from './definition.js'
import { recordingOf } from './recording.js'

const source = `{
 "buses": [
  {"class":"Bus","number":42,"name":"Forty-two","params":{"kv":230.000}},
  {"class":"Bus","number":7,"name":"Seven","params":{"kv":115.0},"mon":["Va"]}
 ],
 "devices":[
  {"class":"Branch","id":"line","ports":{"bus1":42,"bus2":7},"mon":["P1"]}
 ]
}`

describe("a case's recording", () => {
  it('counts the outputs each type lists', async () => {
    const recording = await recordingOf(await Case.parse(new TextEncoder().encode(source), catalog))
    expect(recording.listed.Bus).toEqual({ Va: 1 })
  })

  it('counts what any class lists as recorded, as GridKit records it', async () => {
    const listless = source.replace(/,"mon":\["(Va|P1)"\]/g, '')
    expect(
      (await recordingOf(await Case.parse(new TextEncoder().encode(listless), catalog))).anything,
    ).toBe(false)
    const future = listless.replace(
      '"devices":[',
      '"devices":[{"class":"Future","id":"next","mon":["out"]},',
    )
    expect(
      await recordingOf(await Case.parse(new TextEncoder().encode(future), catalog)),
    ).toMatchObject({
      listed: {},
      anything: true,
    })
  })

  it('counts an element once for an output its list names twice', async () => {
    const twice = source.replace('"mon":["Va"]', '"mon":["Va","Va"]')
    expect(
      (await recordingOf(await Case.parse(new TextEncoder().encode(twice), catalog))).listed.Bus,
    ).toEqual({ Va: 1 })
  })

  it("reads a bus's list in any case, as GridKit does, and a device's as written", async () => {
    // The branch lists P1, which GridKit does not match to p1 because device outputs match exactly.
    const text = source.replace('"mon":["Va"]', '"mon":["va"]')
    const kase = await Case.parse(new TextEncoder().encode(text), catalog)
    expect((await recordingOf(kase)).listed).toEqual({ Bus: { Va: 1 } })
  })
})
