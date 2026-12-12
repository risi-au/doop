/** Local Doop provider. The caller can request a quote, never grant itself credits. */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const ratios = { square: '1:1', portrait: '3:4', landscape: '4:3' }
type Input = {
  owner?: string
  canvas: string
  prompt: string
  aspect?: keyof typeof ratios
  job: string
  action: 'quote' | 'run'
  maxCredits?: number
}

let busy = false
export async function dreaminaImage(input: Input) {
  const bridge = process.env.DOOP_DREAMINA_BRIDGE
  const config = process.env.DOOP_DREAMINA_WORKSTATION
  if (!bridge || !config || !isAbsolute(bridge) || !isAbsolute(config) || !input.owner) {
    throw new Error('Dreamina is not connected on this Doop workstation.')
  }
  if (busy) throw new Error('Another Dreamina request is in progress. Resume with the same request ID.')
  busy = true
  try {
    const info = await stat(config)
    if (!info.isFile() || info.mode & 0o077 || info.uid !== process.getuid?.())
      throw new Error('Private settings required.')
    const settings = JSON.parse(await readFile(config, 'utf8'))
    if (settings.doop_owner !== input.owner || settings.canvas !== input.canvas) {
      throw new Error('This account and canvas do not have access to Dreamina.')
    }
    if (!input.prompt.trim() || input.prompt.length > 4000) throw new Error('Invalid image brief.')
    const ratio = ratios[input.aspect ?? 'square']
    const id = createHash('sha256')
      .update(JSON.stringify(['seedream_5.5', input.owner, input.canvas, input.job, input.prompt, ratio, '2K']))
      .digest('hex')
      .slice(0, 32)
    const request = 'doop-' + id
    const args = [bridge, input.action, '--request-id', request]
    if (input.action === 'quote') {
      args.push('--prompt=' + input.prompt, '--ratio', ratio, '--resolution', '2K')
    } else {
      const approved = settings.approved_jobs?.[id]
      const max = input.maxCredits
      if (
        max === undefined ||
        !Number.isSafeInteger(max) ||
        max < 0 ||
        !Number.isSafeInteger(approved) ||
        max > approved
      ) {
        throw new Error('The current Dreamina quote needs workstation approval.')
      }
      args.push('--approve-credits', String(max))
    }
    const state = join(dirname(config), 'doop-dreamina')
    const { stdout } = await run('/usr/bin/python3', args, {
      timeout: 900000,
      env: { HOME: process.env.HOME, PATH: process.env.PATH, DREAMINA_OPENMOTION_STATE: state },
    })
    const reply = JSON.parse(stdout)
    if (
      reply.ok !== true ||
      reply.data?.requestId !== request ||
      !Number.isSafeInteger(reply.data.credits) ||
      reply.data.credits < 0
    ) {
      throw new Error('Invalid Dreamina receipt.')
    }
    const credits: number = reply.data.credits
    if (input.action === 'quote') {
      if (reply.data.model !== 'seedream_5.5') throw new Error('Unexpected image model.')
      return { kind: 'quote', approval_id: id, credits, model: reply.data.model } as const
    }
    const original = await readFile(reply.data.file)
    const digest = createHash('sha256').update(original).digest('hex')
    if (credits > input.maxCredits! || (reply.data.sha256 && reply.data.sha256 !== digest)) {
      throw new Error('Check the Dreamina download and billing receipt.')
    }
    return { kind: 'image', approval_id: id, credits, original, digest } as const
  } finally {
    busy = false
  }
}
