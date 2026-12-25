<script lang="ts">
import { createUploadHook } from "longshore/vue";
import type { Uploads } from "./uploads.gen";

const useUpload = createUploadHook<Uploads>({
  endpoint: import.meta.env.VITE_UPLOAD_ENDPOINT ?? "http://localhost:8080/api/upload",
  headers: { Authorization: "Bearer demo" },
});
</script>

<script setup lang="ts">
import { computed, ref } from "vue";

const props = defineProps<{ projectId: string }>();
const { upload, progress, status, error, pause, resume, cancel } = useUpload("video");
const fileId = ref<string>();
const running = computed(() => ["uploading", "paused", "finishing"].includes(status.value));

async function onPick(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";

  if (!file) return;

  fileId.value = undefined;

  try {
    fileId.value = (await upload(file, { projectId: props.projectId })).fileId;
  } catch {
    // `error` already holds the reason.
  }
}
</script>

<template>
  <p>
    <label>
      MP4 or MOV, up to 500 MB
      <input type="file" accept="video/mp4,video/quicktime" :disabled="running" @change="onPick" />
    </label>
  </p>
  <progress v-if="status !== 'idle'" :value="progress" aria-label="Upload progress" />
  <p role="status">{{ status }}{{ fileId && `: ${fileId}` }}</p>
  <p v-if="error" role="alert">{{ error.message }}</p>
  <button v-if="status === 'uploading'" @click="pause">Pause</button>
  <button v-if="status === 'paused'" @click="resume">Resume</button>
  <button v-if="running" @click="cancel">Cancel</button>
</template>
