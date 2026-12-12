import type { z } from 'zod'
import type { TOOL_SHAPES } from './agentToolShapes.ts'
import * as assets from './assets.ts'
import { dreaminaImage } from './dreamina.ts'
import { env } from './env.ts'
import * as imageGen from './imageGen.ts'
import { rateLimiter } from './rateLimit.ts'

export type ImageToolInput = z.infer<z.ZodObject<typeof TOOL_SHAPES.generate_image>>
type Context = { canvasId: string; ownerId?: string; uploadedBy: string }
const generations = rateLimiter({ limit: env.MCP_GENERATIONS_PER_MIN, windowMs: 60_000 })
const originalLimit = { bytes: 32 * 1024 * 1024, message: () => 'Original image exceeds 32 MB' }
const urlOf = (asset: assets.AssetMeta) => `${env.BETTER_AUTH_URL}/a/${asset.id}.${asset.ext}`

export const IMAGE_TOOL_NOTE =
  'Use provider chatgpt for a subscription-only PNG or dreamina for Seedream 5.5 on the configured workstation. ' +
  'For Dreamina call dreamina.action quote first. Report the request_id, approval_id, prompt, aspect and credits to the owner and stop until workstation approval. ' +
  'Then run with the same request_id, prompt and aspect and set max_credits to the approved amount. Resume with that same ID. Never switch providers on failure. ' +
  'Without an explicit provider, the default image account is used. ' +
  imageGen.IMAGE_PROVIDER_NOTE

/** Both tool surfaces resolve the caller and the canvas before using the same billing and archival path. */
export async function runImageTool(input: ImageToolInput, context: Context) {
  const { prompt, aspect, quality, provider, dreamina, chatgpt_original } = input
  const { ownerId, canvasId, uploadedBy } = context
  if (!generations.take(ownerId ?? uploadedBy)) throw new Error('image generation rate limit — wait a minute')
  if (provider === 'dreamina') {
    if (!dreamina || chatgpt_original) throw new Error('Choose only Dreamina and specify a quote or run request.')
    if (dreamina.action === 'run' && dreamina.max_credits === undefined)
      throw new Error('A Dreamina run requires the approved credit limit.')
    try {
      const result = await dreaminaImage({
        owner: ownerId,
        canvas: canvasId,
        prompt,
        aspect,
        job: dreamina.request_id,
        action: dreamina.action,
        maxCredits: dreamina.max_credits,
      })
      if (result.kind === 'quote')
        return {
          kind: 'quote',
          receipt: { ok: true, provider: 'dreamina', request_id: dreamina.request_id, ...result },
        } as const
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(assets.sniffMime(result.original) ?? ''))
        throw new Error('Invalid Dreamina original.')
      const asset = await assets.createAsset(result.original, context, originalLimit)
      const url = urlOf(asset)
      return {
        kind: 'dreamina',
        receipt: {
          ok: true,
          original_url: url,
          url,
          billed_to: 'Dreamina',
          mime: asset.mime,
          sha256: result.digest,
          credits: result.credits,
          approval_id: result.approval_id,
        },
      } as const
    } catch {
      // A child process error can contain the command, prompt or account data.
      throw new Error(
        'Dreamina request failed. Check workstation access, approval and the saved request before retrying.',
      )
    }
  }
  if (dreamina) throw new Error('Dreamina options require provider dreamina.')
  const image = await imageGen.generateImage(
    ownerId,
    { prompt, aspect, quality },
    provider === 'chatgpt' || chatgpt_original,
  )
  const original = image.original ? await assets.createAsset(image.original, context, originalLimit) : undefined
  const asset = await assets.createAsset(image.buf, context)
  return { kind: 'standard', image, asset, url: urlOf(asset), originalUrl: original && urlOf(original) } as const
}
