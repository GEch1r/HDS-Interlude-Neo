<script setup lang="ts">
import { nextTick, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { decodeNativePairingCode, type NativePairingPayload } from '@hdsi/protocol'

interface QrDetector {
  detect(source: HTMLVideoElement | ImageBitmap): Promise<{ rawValue: string }[]>
}

const emit = defineEmits<{ pair: [payload: NativePairingPayload] }>()
const Detector = (globalThis as typeof globalThis & {
  BarcodeDetector?: new (options: { formats: string[] }) => QrDetector
}).BarcodeDetector

const pairingCode = ref('')
const error = ref('')
const scanning = ref(false)
const video = ref<HTMLVideoElement>()
const imageInput = ref<HTMLInputElement>()
const detector = shallowRef<QrDetector>()
let camera: MediaStream | undefined
let scanTimer: ReturnType<typeof setTimeout> | undefined
let revision = 0

try {
  if (Detector) detector.value = new Detector({ formats: ['qr_code'] })
} catch {}

function stopCamera() {
  revision += 1
  clearTimeout(scanTimer)
  camera?.getTracks().forEach(track => track.stop())
  camera = undefined
  if (video.value) video.value.srcObject = null
  scanning.value = false
}

function applyCode(code: string) {
  const payload = decodeNativePairingCode(code)
  if (!payload) {
    error.value = '配对码无效，请从 Koishi 工作台重新复制。'
    return false
  }
  stopCamera()
  error.value = ''
  pairingCode.value = ''
  emit('pair', payload)
  return true
}

async function readClipboard() {
  try {
    applyCode(await navigator.clipboard.readText())
  } catch {
    error.value = '无法读取剪贴板，请在输入框中粘贴配对码。'
  }
}

async function scanImage(file?: File) {
  const scanner = detector.value
  if (!scanner || !file) return
  stopCamera()
  const scanRevision = revision
  error.value = ''
  try {
    const bitmap = await createImageBitmap(file)
    try {
      const codes = await scanner.detect(bitmap)
      if (scanRevision !== revision) return
      if (!codes.some(code => applyCode(code.rawValue))) {
        error.value = '图片中没有可用的 HDSI 配对二维码。'
      }
    } finally {
      bitmap.close()
    }
  } catch {
    if (scanRevision === revision) error.value = '无法扫描图片，请尝试粘贴配对码。'
  }
}

async function startCamera() {
  const scanner = detector.value
  if (!scanner || scanning.value) return
  const scanRevision = ++revision
  scanning.value = true
  error.value = ''
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } } })
    if (scanRevision !== revision) {
      stream.getTracks().forEach(track => track.stop())
      return
    }
    camera = stream
    await nextTick()
    const preview = video.value
    if (scanRevision !== revision || !preview) return
    preview.srcObject = stream
    await preview.play()

    async function poll() {
      if (scanRevision !== revision || !scanner || !preview) return
      try {
        const codes = await scanner.detect(preview)
        if (scanRevision !== revision || codes.some(code => applyCode(code.rawValue))) return
        scanTimer = setTimeout(poll, 250)
      } catch {
        if (scanRevision !== revision) return
        stopCamera()
        error.value = '无法扫描摄像头画面，请选择二维码图片或粘贴配对码。'
      }
    }

    void poll()
  } catch {
    if (scanRevision !== revision) return
    stopCamera()
    error.value = '无法打开摄像头，请选择二维码图片或粘贴配对码。'
  }
}

watch(pairingCode, () => { error.value = '' }, { flush: 'sync' })
onScopeDispose(stopCamera)
</script>

<template>
  <section class="quick-pairing" @dragover.prevent @drop.prevent="scanImage($event.dataTransfer?.files[0])">
    <h3>扫码或粘贴配对码</h3>
    <label>
      <span>Koishi 工作台配对码</span>
      <input v-model="pairingCode" type="password" placeholder="hdsi://pair?d=…" autocomplete="off"
        @keydown.enter.prevent="applyCode(pairingCode)" />
    </label>
    <div class="pairing-actions">
      <button type="button" class="btn-primary" :disabled="!pairingCode.trim()" @click="applyCode(pairingCode)">配对并连接</button>
      <button type="button" class="btn-secondary" @click="readClipboard">从剪贴板连接</button>
      <template v-if="detector">
        <button type="button" class="btn-secondary" @click="scanning ? stopCamera() : startCamera()">{{ scanning ? '关闭摄像头' : '扫码' }}</button>
        <button type="button" class="btn-secondary" @click="imageInput?.click()">选择二维码图片</button>
        <input ref="imageInput" type="file" accept="image/*" hidden
          @change="scanImage(imageInput?.files?.[0]); imageInput && (imageInput.value = '')" />
      </template>
    </div>
    <video v-if="scanning" ref="video" autoplay playsinline muted aria-label="二维码扫描预览" />
    <p v-if="!detector">当前浏览器不支持扫码，请粘贴工作台生成的配对码。</p>
    <p v-else>也可将二维码截图拖入此区域。</p>
    <p v-if="error" role="alert">{{ error }}</p>
  </section>
</template>

<style scoped>
.quick-pairing {
  display: grid;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--qq-border);
  border-radius: 10px;
}
h3, p { margin: 0; }
h3 { font-size: 15px; }
label { display: grid; gap: 4px; }
input {
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid var(--qq-border);
  border-radius: 6px;
  color: inherit;
  background: transparent;
}
.pairing-actions { display: flex; flex-wrap: wrap; gap: 6px; }
p { color: var(--qq-text-muted, #b4b4b4); }
[role="alert"] { color: var(--qq-danger); }
video { width: 100%; max-height: 180px; object-fit: contain; }
</style>
