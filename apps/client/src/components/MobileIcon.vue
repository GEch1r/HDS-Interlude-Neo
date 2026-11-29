<script setup lang="ts">
const paths = {
  plus: 'M12 3v18M3 12h18',
  back: 'm15 4-8 8 8 8',
  next: 'm9 5 7 7-7 7',
  search: 'M15.5 15.5 21 21M17.5 10.5a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z',
  monitor: 'M4 3h16a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm8 15v3m-5 0h10',
  tray: 'M12 3v10m-4-4 4 4 4-4M4 14v5a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-5',
  minus: 'M5 12h14',
  message: 'M7 3h11a4 4 0 0 1 4 4v8a4 4 0 0 1-4 4h-7l-7 3V7a4 4 0 0 1 3-4Z',
  person: 'M4 22a8 6 0 0 1 16 0M17 8A5 5 0 1 1 7 8a5 5 0 0 1 10 0Z',
  zone: 'M21.6 12a9.6 9.6 0 1 1-9.6-9.6m6 0 1.3 2.7L22 6.4l-2.7 1.3L18 10.4l-1.3-2.7L14 6.4l2.7-1.3Z',
  eye: 'M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12Zm13 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  menu: 'M3 5h18M3 12h18M3 19h18',
  mic: 'M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0Zm-4 6a7 7 0 0 0 14 0m-7 7v4',
  smile: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM8 14s1.5 2.5 4 2.5 4-2.5 4-2.5M8.8 9h.1m6.2 0h.1',
  circlePlus: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Zm-10-5v10m-5-5h10',
  image: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm-2 14 5-5 4 4 4-6 5 5M9 8h.01',
  file: 'M6 2h8l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm8 0v6h5m-10 5h6m-6 4h6',
  camera: 'M3 7h4l2-3h6l2 3h4v13H3Zm12 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  history: 'M3 12a9 9 0 1 1 2.6 6.4M3 5v7h7m2-5v5l3 2',
  refresh: 'M20 7a9 9 0 1 0 1 8m0-11v6h-6',
  bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9m-8 12a2 2 0 0 0 4 0',
  settings: 'm10 2-.7 2.5-2 .9-2.3-1.2-2 2 1.2 2.3-.9 2L1 11v2l2.3.5.9 2L3 17.8l2 2 2.3-1.2 2 .9L10 22h4l.7-2.5 2-.9 2.3 1.2 2-2-1.2-2.3.9-2L23 13v-2l-2.3-.5-.9-2L21 6.2l-2-2-2.3 1.2-2-.9L14 2Zm5 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  heart: 'M20.8 4.6a5.4 5.4 0 0 0-7.6 0L12 5.8l-1.2-1.2a5.4 5.4 0 0 0-7.6 7.6l8.8 8.6 8.8-8.6a5.4 5.4 0 0 0 0-7.6Z',
  edit: 'M12 20H4V4h8m3 1 4 4M9 15l1-4 8-8 3 3-8 8z',
  like: 'M7 11H3v10h4m0-10 4-8a2 2 0 0 1 2 2v4h6a2 2 0 0 1 2 2.5l-1.7 7A2 2 0 0 1 17 21H7z',
  more: 'M4 12h.01M12 12h.01M20 12h.01',
} as const

defineProps<{ name: keyof typeof paths }>()
</script>

<template>
  <svg class="mobile-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path :d="paths[name]" :stroke-width="name === 'more' ? 3 : undefined" />
  </svg>
</template>
