import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { systemPrompt } from '../src/narrator'

// The same six rendering paths cover the HDSI Native wording, Moments evidence,
// channel selection, and feature gating across the full and lite contracts.

type Vars = Partial<Record<'phase' | 'mainPrompt' | 'formatPrompt' | 'fixedPrompt' | 'baseStyle' | 'storyStyle'
  | 'refreshContinuity' | 'alter' | 'agency' | 'perspective' | 'recovery' | 'capabilities' | 'hasQuote'
  | 'stickerCatalog' | 'preplan' | 'streaming' | 'cacheFirst' | 'groupTurn' | 'writingOptions' | 'specialty'
  | 'proactive' | 'channelSelection' | 'longHorizon' | 'features' | 'platformWording', any>>

const build = (v: Vars) => systemPrompt(
  v.phase ?? 'user-message', v.mainPrompt ?? '', v.formatPrompt ?? '', v.fixedPrompt ?? '', v.baseStyle ?? '', v.storyStyle ?? '',
  v.refreshContinuity ?? false, v.alter ?? false, v.agency ?? false, v.perspective ?? false, v.recovery ?? false,
  v.capabilities, v.hasQuote ?? false, v.stickerCatalog, v.preplan ?? false, v.streaming ?? false,
  v.cacheFirst ?? false, v.groupTurn ?? false, v.writingOptions, v.specialty, v.proactive,
  v.channelSelection ?? false, v.longHorizon, v.features, v.platformWording)

const sha = (value: string) => createHash('sha256').update(value).digest('hex')
const caps = { quoteReply: true, reactions: [] as string[], nativeFaces: ['smile'], expressionThreshold: 0.7 } as any

const BASELINE: Record<string, { length: number, sha256: string }> = {
  single: { length: 27368, sha256: '7f9bddeb0917ed8b23be24112ccb62997e0ada0c63cd0450970f93976222d09e' },
  dual: { length: 28266, sha256: 'bc7a89d681c201f2af1d5304abbf33bcfb0e90497ab62cef32856759d5638d80' },
  dualCacheFirst: { length: 29125, sha256: '46d53bb98cbd50a8a9f023ad29cc13cf009d915cfa653c8033181356a152956b' },
  dualSelection: { length: 29161, sha256: '0a8fefbf4c9575d8f6fde4fb9b5f192179a2a54d59f870c327c8f0467ff81f16' },
  withFaces: { length: 29087, sha256: 'b45d2fc64cd7ffb36f7a7c94c5381f364dd1447a06048715c57d91add4d525e1' },
  liteDual: { length: 9798, sha256: 'd30627265c5ab928837ed059c1d163f088f5d25cf5ae538165995af05ac65a03' },
}

const scenarios: Record<string, string> = {
  single: build({ features: { multiPlatform: false } }),
  dual: build({ features: {} }),
  dualCacheFirst: build({ cacheFirst: true, features: {} }),
  dualSelection: build({ channelSelection: true, features: {} }),
  withFaces: build({ capabilities: caps, features: {} }),
  liteDual: build({ specialty: { tier: 'lite', family: 'generic' } as any, features: {} }),
}

test('D2.5 合约快照：六个场景与当前合约基线逐字节一致', () => {
  const actual = Object.fromEntries(Object.entries(scenarios)
    .map(([name, prompt]) => [name, { length: prompt.length, sha256: sha(prompt) }]))
  assert.deepEqual(actual, BASELINE)
})

test('D2.5 六段平台措辞的注入点全部生效（HDSI 字面量为默认）', () => {
  assert.ok(scenarios.single.includes('a host-generated tag such as [HDSI·私] or [HDSI·群] records'))
  assert.ok(scenarios.liteDual.includes('The protagonist may use HDSI and external channels; a friend appearing on both'))
  assert.ok(scenarios.dual.includes('may simultaneously use HDSI and external channels.'))
  assert.ok(scenarios.dual.includes('The user ID inside it is the stable identity'))
  assert.ok(scenarios.dualSelection.includes('this story currently has usable HDSI and external channels endpoints'))
  assert.ok(scenarios.withFaces.includes('For a subtle native emoji expression, return nativeFace'))
})

test('D2.5 词汇注入：自定义 wording 只替换对应措辞，其余文本不变', () => {
  const custom = build({
    features: {},
    channelSelection: true,
    capabilities: caps,
    platformWording: {
      faceTerm: 'native Telegram emoji',
      stableIdTerm: 'Telegram user id',
      platformPair: 'Telegram and Discord',
      tagListDual: '[TG·私], [DC·私], [TG·群] or [DC·群]',
      tagListSingle: '[TG·私] or [TG·群]',
    },
  })
  assert.ok(custom.includes('For a subtle native Telegram emoji, return nativeFace'))
  assert.ok(custom.includes('may simultaneously use Telegram and Discord.'))
  assert.ok(custom.includes('The Telegram user id inside it is the stable identity'))
  assert.ok(custom.includes('usable Telegram and Discord endpoints'))
  assert.ok(custom.includes('[TG·私], [DC·私], [TG·群] or [DC·群]'))
  // Each override replaces the corresponding native phrase.
  assert.ok(!custom.includes('HDSI and external channels'), '自定义平台对不应再出现默认 HDSI 字面量')
  assert.ok(!custom.includes('native emoji expression'), '表情措辞应被替换')
})


test('world and social records do not establish character perception in any contract tier', () => {
  for (const tier of ['full', 'standard', 'lite']) {
    const specialty = { tier, family: 'generic' }
    const prompt = build({ specialty, features: { worldEvents: true, moments: true } })
    assert.match(prompt, /A weather snapshot establishes conditions at the observation time; it does not establish when they began, how long they lasted, or whether she noticed them/)
    assert.match(prompt, /\[好友动态\] records a moment post published by the user.*not that she saw an instant popup/)
    assert.match(prompt, /Let her awareness arise naturally from her current scene/)
    assert.doesNotMatch(prompt, /feed activity she has noticed/)
    assert.doesNotMatch(build({ specialty, features: { moments: false } }), /SOCIAL SPACE/)
  }
})

test('private reply examples follow split settings without leaking into group or advance turns', () => {
  for (const tier of ['full', 'standard', 'lite']) {
    const specialty = { tier, family: 'generic' }
    const buildSend = (v: Vars) => build({ specialty, ...v }).split('\n').find(line => line.startsWith('SENT BY NOW:'))
    assert.match(buildSend({ writingOptions: { messageSeparator: '[bubble]' } })!, /"mode":"immediate","content":"行\[bubble\]几点啊？"/)
    assert.match(buildSend({ writingOptions: { splitReplyMessages: false } })!, /"mode":"immediate","content":"行"/)
    assert.match(buildSend({ phase: 'conversation-follow-up' })!, /"seen":false/)
    assert.equal(buildSend({ groupTurn: true }), undefined)
    assert.equal(buildSend({ phase: 'advance' }), undefined)
  }
  const streaming = build({ streaming: true })
  assert.match(streaming, /SCRIPT-FIRST TRANSPORT MIRROR/)
  assert.match(streaming, /SENT BY NOW:.*"mode":"immediate"/)
})
