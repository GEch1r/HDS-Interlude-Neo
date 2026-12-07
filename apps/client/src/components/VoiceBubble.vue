<script setup lang="ts">
import { computed, ref } from 'vue'

const props = defineProps<{ src: string; durationMs?: number }>()
const emit = defineEmits<{ play: [audio: HTMLAudioElement] }>()
const audio = ref<HTMLAudioElement>()
const playing = ref(false)
const position = ref(0)
const metadataDuration = ref(0)
const failed = ref(false)
const heights = [6, 10, 15, 9, 19, 13, 22, 15, 10, 17, 11, 6]

const duration = computed(() => props.durationMs && props.durationMs > 0
  ? props.durationMs / 1000 : metadataDuration.value)
const progress = computed(() => duration.value ? position.value / duration.value : 0)
const label = computed(() => {
  if (!duration.value) return '–:–'
  const seconds = Math.max(1, Math.round(duration.value))
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0') + '"'
})

async function toggle() {
  const player = audio.value
  if (!player) return
  if (!player.paused) {
    player.pause()
    return
  }
  emit('play', player)
  failed.value = false
  try {
    await player.play()
  } catch (cause) {
    if (!(cause instanceof DOMException && cause.name === 'AbortError')) failed.value = true
  }
}

function readDuration() {
  const seconds = audio.value?.duration ?? 0
  if (Number.isFinite(seconds)) metadataDuration.value = seconds
}
</script>

<template>
  <div>
    <audio ref="audio" :src="src" preload="metadata" @loadedmetadata="readDuration"
      @durationchange="readDuration" @timeupdate="position = audio?.currentTime ?? 0"
      @playing="playing = true" @pause="playing = false" @ended="playing = false; position = 0"
      @error="failed = true" />
    <button type="button" class="voice-pill" :class="{ playing }" :aria-label="playing ? '暂停语音' : '播放语音 ' + label" @click="toggle">
      <span class="voice-icon" aria-hidden="true">{{ playing ? '❚❚' : '▶' }}</span>
      <span class="voice-wave" aria-hidden="true">
        <i v-for="(height, index) in heights" :key="index"
          :class="{ elapsed: progress >= (index + 1) / heights.length }"
          :style="{ height: height + 'px', animationDelay: index * 55 + 'ms' }" />
      </span>
      <span class="voice-time">{{ label }}</span>
    </button>
    <small v-if="failed" role="status">无法播放语音</small>
  </div>
</template>

<style scoped>
.voice-pill {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  min-height: 38px;
  background: color-mix(in srgb, var(--qq-accent, #64b6fc) 16%, transparent);
  color: inherit;
  border: 0;
  border-radius: 22px;
  padding: 6px 12px;
  cursor: pointer;
}
.voice-icon { width: 16px; }
.voice-wave { display: flex; align-items: center; gap: 3px; }
.voice-wave i {
  width: 3px;
  background: currentColor;
  opacity: .4;
  border-radius: 3px;
}
.voice-wave i.elapsed { opacity: 1; }
.voice-time { font-variant-numeric: tabular-nums; }
.playing .voice-wave i { animation: voice-wave .65s ease-in-out alternate infinite; }
@keyframes voice-wave { to { transform: scaleY(.45); } }
@media (prefers-reduced-motion: reduce) {
  .playing .voice-wave i { animation: none; }
}
</style>
