/** 群能力与动作执行（HDSI 原生去 QQ 化版）：
 * 能力投影（群/私聊可用动作）、群反应执行、贴纸与原生表情发送。
 */
import { h, Time, type Session } from 'koishi'
import { captureStoryTask } from './task-lifecycle'
import type { ChatActionCapabilities, LocalMediaDraft, NarrativeDecision, StickerAsset, StickerCatalogEntry } from './types'
import { normalizeGroupId, groupIdStorageVariants, isNativePlatform, withTransportTimeout } from './session-platform'
import { calibratedNativeFaceWillingness, normalizeAllowedNativeFaces, normalizeAllowedReactions, normalizeExpressionThreshold, stickerDeliveryUrl, stickerFileUrl } from './chat-artifacts'
import { clip } from './narrative-normalizers'
import { relative, resolve, sep } from 'node:path'
import type { ScriptDeliveryReference } from './script/delivery-ledger'
import type { InterludeStory, GroupMessageContext, NativeFaceSemantic } from './types'
import type { ExecutableMessageReaction } from './service'

export async function groupCooldownActive(svc: any, storyId: string, groupId: string, cooldownSeconds: number) {
  if (cooldownSeconds <= 0) return false
  const rows = await svc.dbGet('interlude_script_entry', {
    storyId,
    kind: { $in: ['character-group-message', 'character-platform-action'] },
    'metadata.groupId': { $in: groupIdStorageVariants(groupId) },
  }, { limit: 1, sort: { occurredAt: 'desc' } })
  const latest = rows.find((entry: any) => ['character-group-message', 'character-platform-action'].includes(entry.kind)
    && normalizeGroupId(String(entry.metadata?.groupId ?? '')) === normalizeGroupId(groupId))
  return !!latest && Date.now() - latest.occurredAt.getTime() < cooldownSeconds * Time.second
}

export function groupChatCapabilities(svc: any, session: Session | undefined, messages: GroupMessageContext[]): ChatActionCapabilities | undefined {
  const config = svc.config.chatActions
  if (!config?.enabled || !session || !isNativePlatform(session.platform)) return undefined
  if (!messages.some(message => !!message.messageRef && !!message.messageId)) return undefined
  const quoteReply = config.quoteReply === true
  const reactions = config.messageReactions === true
    ? normalizeAllowedReactions(config.allowedReactions)
    : []
  const nativeFaces = config.nativeFaces === true ? normalizeAllowedNativeFaces(config.allowedNativeFaces) : []
  if (!quoteReply && !reactions.length && !nativeFaces.length) return undefined
  return { platform: 'hdsi', quoteReply, reactions, nativeFaces, expressionThreshold: normalizeExpressionThreshold(config.expressionThreshold) }
}

export function privateChatCapabilities(svc: any, session: Session | undefined): ChatActionCapabilities | undefined {
  const config = svc.config.chatActions
  if (!config?.enabled || !session || !isNativePlatform(session.platform)) return undefined
  const nativeFaces = config.nativeFaces === true ? normalizeAllowedNativeFaces(config.allowedNativeFaces) : []
  if (!nativeFaces.length) return undefined
  return { platform: 'hdsi', quoteReply: false, reactions: [], nativeFaces, expressionThreshold: normalizeExpressionThreshold(config.expressionThreshold) }
}

export async function executeGroupReactions(
  svc: any,
  story: InterludeStory,
  _session: Session,
  groupId: string,
  reactions: ExecutableMessageReaction[],
  referenceFor?: (reaction: ExecutableMessageReaction) => ScriptDeliveryReference | undefined,
) {
  const task = captureStoryTask(svc, story.id)
  if (!task.taskCurrent()) return 0
  let completed = 0
  for (const reaction of reactions.slice(0, 1)) {
    const reference = referenceFor?.(reaction)
    let platformDelivered = false
    try {
      const gateway = svc.nativeGateway
      if (!gateway) {
        if (reference && task.contentCurrent()) await svc.recordPlatformDeliveryOutcome(story.id, reference, 'cancelled', 'reaction-api-unavailable')
        continue
      }
      const ok = await gateway.addBotReaction(`group:${groupId}`, reaction.messageId, reaction.reaction)
      if (!ok) {
        if (reference && task.contentCurrent()) await svc.recordPlatformDeliveryOutcome(story.id, reference, 'failed', 'target-message-not-found')
        continue
      }
      platformDelivered = true
      const completedAt = new Date()
      await svc.serial(story.id, async () => {
        if (!task.contentCurrent()) return
        await svc.appendEntry(story.id, {
          kind: 'character-platform-action',
          actor: 'character',
          content: `主角给群消息 ${reaction.messageRef} 添加了 ${reaction.reaction} 表情回应。`,
          occurredAt: completedAt.toISOString(),
          metadata: {
            platform: 'hdsi',
            action: 'message-reaction',
            groupId,
            messageRef: reaction.messageRef,
            reaction: reaction.reaction,
            ...(reference ? { ...reference, deliverySegmentIndex: reference.segmentIndex } : {}),
          },
        }, completedAt)
        if (reference && task.contentCurrent()) await svc.updateScriptDeliveryOutcome(story.id, reference, 'delivered', completedAt)
      })
      completed += 1
      svc.reportOperation('standard', 'info', story, 'user-message', '聊天动作完成 类型=消息表情 群=%s 目标=%s 表情=%s', groupId, reaction.messageRef, reaction.reaction)
    } catch (error) {
      if (reference && task.contentCurrent()) await svc.recordPlatformDeliveryOutcome(
        story.id, reference, platformDelivered ? 'delivered' : 'failed', platformDelivered ? undefined : clip(String(error), 500),
      )
      if (platformDelivered) {
        completed += 1
        svc.report('warn', story, 'user-message', '聊天动作已完成但结果记录不完整 类型=消息表情 群=%s 目标=%s 错误=%s', groupId, reaction.messageRef, error)
      } else {
        svc.report('warn', story, 'user-message', '聊天动作失败 类型=消息表情 群=%s 目标=%s 错误=%s', groupId, reaction.messageRef, error)
      }
    }
  }
  return completed
}

export function resolveSticker(svc: any, draft: LocalMediaDraft | undefined, catalog: StickerCatalogEntry[]) {
  if (!draft || typeof draft.assetId !== 'string' || typeof draft.willingness !== 'number' || !catalog.some(item => item.assetId === draft.assetId)) return undefined
  if (normalizeExpressionThreshold(draft.willingness) < svc.expressionThreshold) return undefined
  return svc.stickerById.get(draft.assetId)
}

export function resolveNativeFace(svc: any, decision: NarrativeDecision, capabilities: ChatActionCapabilities | undefined) {
  const allowed = new Set(capabilities?.nativeFaces ?? [])
  if (!allowed.size) return undefined
  const draft = decision.nativeFace
  const replyContent = decision.groupReply?.content ?? decision.interaction?.reply?.content ?? ''
  if (draft && allowed.has(draft.semantic) && calibratedNativeFaceWillingness(draft.semantic, draft.willingness, replyContent) >= (capabilities?.expressionThreshold ?? svc.expressionThreshold)) {
    return draft.semantic
  }
  return undefined
}

export async function sendSticker(
  svc: any,
  story: InterludeStory,
  session: Session,
  channelId: string,
  asset: StickerAsset,
  groupId?: string,
  reference?: ScriptDeliveryReference,
) {
  const task = captureStoryTask(svc, story.id)
  if (!task.taskCurrent()) return false
  const root = resolve(svc.ctx.baseDir, svc.stickerConfig.directory)
  const file = resolve(root, asset.filePath)
  const relativePath = relative(root, file)
  if (!relativePath || relativePath === '..' || relativePath.startsWith(`..${sep}`) || relativePath.includes(':')) {
    if (reference && task.contentCurrent()) await svc.recordPlatformDeliveryOutcome(story.id, reference, 'cancelled', 'invalid-sticker-path')
    return false
  }
  let platformDelivered = false
  try {
    if (!svc.stickerRouteActive) {
      const fileSrc = stickerFileUrl(file)
      await withTransportTimeout(session.bot.sendMessage(channelId, h('img', { src: fileSrc })), 'sticker-file-send')
    } else {
      const src = stickerDeliveryUrl(svc.stickerDeliveryBase(), asset.assetId)
      await withTransportTimeout(session.bot.sendMessage(channelId, h('img', { src })), 'sticker-url-send')
    }
    platformDelivered = true
    const now = new Date()
    await svc.serial(story.id, async () => {
      if (!task.contentCurrent()) return
      await svc.appendEntry(story.id, {
        kind: 'character-platform-action',
        actor: 'character',
        content: `主角发送了本地表情包：${asset.description}`,
        occurredAt: now.toISOString(),
        metadata: {
          platform: session.platform,
          action: 'local-sticker',
          assetId: asset.assetId,
          group: asset.group,
          animated: asset.animated,
          ...(groupId ? { groupId } : {}),
          ...(reference ? { ...reference, deliverySegmentIndex: reference.segmentIndex } : {}),
        },
      }, now)
      if (reference && task.contentCurrent()) await svc.updateScriptDeliveryOutcome(story.id, reference, 'delivered', now)
    })
    svc.reportOperation('standard', 'info', story, 'user-message', '聊天动作完成 类型=本地表情包 素材=%s', asset.assetId)
    return true
  } catch (error) {
    if (reference && task.contentCurrent()) await svc.recordPlatformDeliveryOutcome(
      story.id, reference, platformDelivered ? 'delivered' : 'failed',
      platformDelivered ? undefined : clip(String(error), 500),
    )
    svc.report('warn', story, 'user-message', '聊天动作失败 类型=本地表情包 素材=%s 错误=%s', asset.assetId, error)
    return false
  }
}

export async function sendNativeFace(
  svc: any,
  story: InterludeStory,
  session: Session,
  channelId: string,
  semantic: NativeFaceSemantic,
  groupId?: string,
  reference?: ScriptDeliveryReference,
) {
  const task = captureStoryTask(svc, story.id)
  if (!task.taskCurrent()) return false
  let platformDelivered = false
  try {
    await withTransportTimeout(session.bot.sendMessage(channelId, h('face', { semantic, id: semantic })), 'native-face-send')
    platformDelivered = true
    const now = new Date()
    await svc.serial(story.id, async () => {
      if (!task.contentCurrent()) return
      await svc.appendEntry(story.id, {
        kind: 'character-platform-action',
        actor: 'character',
        content: `主角发送了 ${semantic} 原生表情。`,
        occurredAt: now.toISOString(),
        metadata: {
          platform: session.platform,
          action: 'native-face',
          semantic,
          ...(groupId ? { groupId } : {}),
          ...(reference ? { ...reference, deliverySegmentIndex: reference.segmentIndex } : {}),
        },
      }, now)
      if (reference && task.contentCurrent()) await svc.updateScriptDeliveryOutcome(story.id, reference, 'delivered', now)
    })
    svc.reportOperation('standard', 'info', story, 'user-message', '聊天动作完成 类型=原生表情 语义=%s', semantic)
    return true
  } catch (error) {
    if (reference && task.contentCurrent()) await svc.recordPlatformDeliveryOutcome(
      story.id, reference, platformDelivered ? 'delivered' : 'failed',
      platformDelivered ? undefined : clip(String(error), 500),
    )
    svc.report('warn', story, 'user-message', '聊天动作失败 类型=原生表情 语义=%s 错误=%s', semantic, error)
    return false
  }
}
