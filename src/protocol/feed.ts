import type { LiveUpdate } from 'latkit'
export type Packet =
  | { kind: 'frames'; recording: string; seq: string; bytes: Uint8Array }
  | { kind: 'published'; recording: string; seq: string; archived: string[][]; final?: true }

export function pack(update: LiveUpdate): Packet {
  const base = { recording: update.recording, seq: String(update.seq) }
  return update.kind === 'frames'
    ? { ...base, kind: 'frames', bytes: update.bytes }
    : {
        ...base,
        kind: 'published',
        archived: update.archived.map((a) => a.map(String)),
        final: update.final,
      }
}
export function unpack(packet: Packet): LiveUpdate {
  const seq = BigInt(packet.seq)
  return packet.kind === 'frames'
    ? { ...packet, seq }
    : { ...packet, seq, archived: packet.archived.map((a) => a.map(BigInt)) }
}
