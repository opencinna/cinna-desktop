import { describe, expect, it } from 'vitest'
import { messageMultipart, messageSendError, namesPerson, resolveRecipient } from './messageSend'

const ann = { id: 'u-ann', email: 'ann@x.com', fullName: 'Ann Lee' }
const anna = { id: 'u-anna', email: 'anna@x.com', fullName: 'Anna Berg' }

describe('messageSendError: core’s answers as sentences', () => {
  const at = (status: number, detail?: unknown, retryAfter?: string) => messageSendError({ status, body: detail === undefined ? null : { detail }, retryAfter }, 'Ann Lee')

  it('ends the call only for a client_ref conflict or reuse', () => {
    expect(at(409, 'client_ref_conflict')).toEqual({ terminal: true, sentence: 'An earlier attempt of this send already reached Cinna with different content; check Sent before sending again.' })
    expect(at(409, 'client_ref_used').terminal).toBe(true)
    for (const [status, detail] of [[400, 'recipient_self'], [400, 'reply_recipient_mismatch'], [404, 'recipient_unavailable'], [429, 'rate_limited'], [422, []], [413, undefined], [500, undefined]] as const) {
      expect(at(status, detail).terminal).toBe(false)
    }
  })

  it('says what to do next for each coded refusal', () => {
    expect(at(400, 'recipient_self').sentence).toBe('You can’t message yourself; pick someone else.')
    expect(at(400, 'reply_recipient_mismatch').sentence).toBe('A reply goes back to the person who sent the message.')
    expect(at(404, 'recipient_unavailable').sentence).toBe('Ann Lee can’t receive messages on this Cinna; pick someone else.')
    expect(at(404, 'User not found').sentence).toMatch(/sign in again/)
    expect(at(404, 'Message not found').sentence).toMatch(/no longer on Cinna/)
    expect(at(429, 'rate_limited', '125').sentence).toBe('Too many messages this hour; try again in 3 minutes.')
    expect(at(429, 'rate_limited', '30').sentence).toBe('Too many messages this hour; try again in 1 minute.')
    expect(at(429, 'rate_limited').sentence).toBe('Too many messages this hour; try again later.')
    expect(at(400, 'These files cannot be uploaded: .env').sentence).toBe('These files cannot be uploaded: .env. Remove those files and send again.')
    expect(at(413, 'File too large: a.bin').sentence).toMatch(/^File too large: a\.bin\./)
    expect(at(413).sentence).toMatch(/too large/)
  })

  it('adds the remove-files advice only to file and path refusals', () => {
    expect(at(400, 'Duplicate path (case-insensitive): a.txt').sentence).toBe('Duplicate path (case-insensitive): a.txt. Remove those files and send again.')
    expect(at(400, 'Invalid path: ../x').sentence).toMatch(/Remove those files and send again\.$/)
    expect(at(413, 'Upload is larger than 52428800 bytes').sentence).toBe('Upload is larger than 52428800 bytes. Remove those files and send again.')
    expect(at(400, 'Too many files: 21 (limit 20)').sentence).toMatch(/Remove those files and send again\.$/)
    expect(at(400, 'Something else went wrong.').sentence).toBe('Something else went wrong.')
  })

  it('never repeats a 422’s body, which may echo the message', () => {
    const answer = at(422, [{ loc: ['body'], msg: 'secret text of the brief', input: 'secret text of the brief' }])
    expect(answer.sentence).not.toContain('secret')
    expect(answer.sentence).toBe('Cinna refused the message’s text or form; edit it and send again.')
  })
})

describe('resolveRecipient', () => {
  const found = (...people: typeof ann[]) => async () => ({ ok: true as const, people })

  it('settles on the only person found, or the one whose email or name equals `to`', async () => {
    expect(await resolveRecipient('Ann', found(ann))).toEqual({ recipient: ann, candidates: [], note: null })
    expect((await resolveRecipient('ANN@x.com', found(ann, anna))).recipient).toEqual(ann)
    expect((await resolveRecipient('anna berg', found(ann, anna))).recipient).toEqual(anna)
  })

  it('leaves it to the person when ambiguous, unknown or the search failed', async () => {
    expect(await resolveRecipient('Ann', found(ann, anna))).toEqual({ recipient: null, candidates: [ann, anna], note: 'More than one person matches “Ann”; pick one.' })
    expect(await resolveRecipient('Bob', found(), 'Acme')).toEqual({ recipient: null, candidates: [], note: 'No one on Acme matches “Bob”; search for the person.' })
    expect(await resolveRecipient('Bob', async () => ({ ok: false as const, message: 'offline' }))).toMatchObject({ recipient: null, note: 'Couldn’t look up “Bob”: offline' })
    expect(await resolveRecipient('Bob', async () => { throw new Error('boom') })).toMatchObject({ recipient: null, note: 'Couldn’t look up “Bob”: boom' })
    expect((await resolveRecipient('B', found(ann))).recipient).toBeNull()
  })

  it('names the sender of an opened message by email, name or a part of either', () => {
    const sender = { name: 'Ann Lee', email: 'ann@x.com' }
    expect(namesPerson('Ann', sender)).toBe(true)
    expect(namesPerson('ann@x.com', sender)).toBe(true)
    expect(namesPerson('Bob', sender)).toBe(false)
  })
})

describe('messageMultipart', () => {
  it('sends `payload` as a JSON field and each file as a `files` part named by its relative path', () => {
    const payload = { client_ref: 'ref-1', recipient_id: 'u-ann', title: 'T', summary: 'S', body: 'B' }
    const { data, contentType } = messageMultipart(payload, [{ path: 'reports/a.md', data: Buffer.from('AAA') }, { path: 'b.txt', data: Buffer.from('BB') }])
    const boundary = contentType.split('boundary=')[1]
    const text = data.toString('utf8')
    expect(contentType).toMatch(/^multipart\/form-data; boundary=/)
    expect(text).toContain(`--${boundary}\r\nContent-Disposition: form-data; name="payload"`)
    expect(text).toContain(JSON.stringify(payload))
    expect(text).toContain('name="files"; filename="reports/a.md"\r\nContent-Type: application/octet-stream\r\n\r\nAAA\r\n')
    expect(text).toContain('name="files"; filename="b.txt"\r\nContent-Type: application/octet-stream\r\n\r\nBB\r\n')
    expect(text.endsWith(`--${boundary}--\r\n`)).toBe(true)
  })
})
