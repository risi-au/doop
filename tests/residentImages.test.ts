import { afterEach, expect, it, vi } from 'vitest'
import { resolveActor } from '../server/actions.ts'
import * as assets from '../server/assets.ts'
import * as dreamina from '../server/dreamina.ts'
import * as imageGen from '../server/imageGen.ts'
import { execTool, newRunState, RESIDENT_TOOLS } from '../server/resident.ts'
import { store } from '../server/store.ts'

vi.mock('../server/db/persist.ts', () => ({ saveCanvas: () => {}, saveFrame: () => {}, saveActivity: () => {} }))
vi.mock('../server/dreamina.ts', () => ({ dreaminaImage: vi.fn() }))
vi.mock('../server/imageGen.ts', async (original) => ({
  ...(await original<typeof import('../server/imageGen.ts')>()),
  generateImage: vi.fn(),
}))

const actor = resolveActor({ name: 'Studio', kind: 'agent' })
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const quote = { provider: 'dreamina', dreamina: { action: 'quote', request_id: 'coffee' } }
const run = { provider: 'dreamina', dreamina: { action: 'run', request_id: 'coffee', max_credits: 4 } }
function job(owner: string) {
  const canvas = store.createCanvas('Post', owner)
  const state = newRunState({ payerId: owner, requesterId: owner })
  const call = (options: object, current = state) =>
    execTool(
      {
        type: 'tool_use',
        id: 'image',
        name: 'generate_image',
        input: { prompt: 'coffee', aspect: 'portrait', ...options },
      },
      canvas.id,
      actor,
      current,
    )
  const create = vi
    .spyOn(assets, 'createAsset')
    .mockResolvedValue({ id: 'original', ext: 'png', mime: 'image/png', size: png.length })
  return { canvas, state, call, create }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

it('offers both providers and passes the owner, canvas and unchanged brief through the approval gate', async () => {
  expect(RESIDENT_TOOLS.find((t) => t.name === 'generate_image')?.description).toContain('Dreamina')
  const { canvas, state, call, create } = job('owner')
  const bridge = vi.mocked(dreamina.dreaminaImage)
  bridge.mockResolvedValueOnce({ kind: 'quote', model: 'seedream_5.5', approval_id: 'brief', credits: 4 })
  const estimate = await call(quote)
  expect(estimate.content).toContain('"credits":4')
  expect(bridge).toHaveBeenCalledWith(
    expect.objectContaining({ action: 'quote', owner: 'owner', canvas: canvas.id, job: 'coffee' }),
  )
  expect(state.imagesGenerated).toBe(0)
  expect(create).not.toHaveBeenCalled()

  bridge.mockRejectedValueOnce(new Error('private child process diagnostics'))
  const denied = await call(run)
  expect(denied.is_error).toBe(true)
  expect(denied.content).not.toContain('private child process diagnostics')
  expect(create).not.toHaveBeenCalled()
  expect(state.imagesGenerated).toBe(0)

  bridge.mockResolvedValueOnce({ kind: 'image', original: png, digest: 'digest', approval_id: 'brief', credits: 4 })
  const image = await call(run)
  expect(image.content).toContain('/a/original.png')
  expect(bridge).toHaveBeenLastCalledWith({
    action: 'run',
    owner: 'owner',
    canvas: canvas.id,
    job: 'coffee',
    prompt: 'coffee',
    aspect: 'portrait',
    maxCredits: 4,
  })
  expect(create).toHaveBeenCalledWith(
    png,
    { canvasId: canvas.id, ownerId: 'owner', uploadedBy: actor.name },
    expect.any(Object),
  )
  expect(imageGen.generateImage).not.toHaveBeenCalled()
  expect(state.imagesGenerated).toBe(1)
})

it('refuses unrelated requests, invalid mixes, and automated or unattributed runs without falling back', async () => {
  const { call, create } = job('author')
  for (const overrides of [
    { requesterId: 'editor', payerId: 'author' },
    { requesterId: 'editor', payerId: 'editor' },
    { requesterId: 'author', payerId: 'editor' },
    { payerId: 'author' },
    { requesterId: 'author', payerId: 'author', automated: true },
    { requesterId: 'author', payerId: 'author', imagesGenerated: 4 },
  ])
    expect((await call(run, newRunState(overrides))).is_error).toBe(true)
  expect(
    (await call({ provider: 'chatgpt' }, newRunState({ payerId: 'author', requesterId: 'editor' }))).is_error,
  ).toBe(true)
  for (const options of [
    { provider: 'dreamina' },
    { ...run, provider: 'chatgpt' },
    { ...run, chatgpt_original: true },
    { ...run, dreamina: { ...run.dreamina, max_credits: -1 } },
    { ...run, dreamina: { ...run.dreamina, request_id: '../bad' } },
    { ...run, dreamina: { action: 'run', request_id: 'coffee' } },
  ])
    expect((await call(options)).is_error).toBe(true)
  expect(create).not.toHaveBeenCalled()
  expect(dreamina.dreaminaImage).not.toHaveBeenCalled()
  expect(imageGen.generateImage).not.toHaveBeenCalled()
})

it('requires subscription billing and returns the untouched PNG alongside the frame asset for ChatGPT', async () => {
  const { state, call, create } = job('artist')
  const webp = Buffer.from('webp')
  vi.mocked(imageGen.generateImage).mockResolvedValueOnce({
    buf: webp,
    original: png,
    width: 20,
    height: 30,
    mime: 'image/webp',
    billedTo: 'ChatGPT',
    preview: { data: '', mime: 'image/jpeg' },
  })
  create
    .mockResolvedValueOnce({ id: 'archive', ext: 'png', mime: 'image/png', size: png.length })
    .mockResolvedValueOnce({ id: 'embed', ext: 'webp', mime: 'image/webp', size: webp.length })
  const image = await call({ provider: 'chatgpt', quality: 'high' })
  expect(imageGen.generateImage).toHaveBeenCalledWith(
    'artist',
    { prompt: 'coffee', aspect: 'portrait', quality: 'high' },
    true,
  )
  expect(create.mock.calls.map(([buf]) => buf)).toEqual([png, webp])
  expect(JSON.stringify(image.content)).toContain('/a/archive.png')
  expect(JSON.stringify(image.content)).toContain('/a/embed.webp')
  expect(state.imagesGenerated).toBe(1)
  expect(dreamina.dreaminaImage).not.toHaveBeenCalled()
})
