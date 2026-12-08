// HeyGen API client for the AI Content Studio: avatar / talking-photo videos.
// Uses the v3 API, with the v2 "generate" endpoint as a fallback for accounts
// where v3 is not available yet.
const axios = require("axios");

const API = "https://api.heygen.com";
const TIMEOUT_MS = 60000;
const VIDEO_ASPECTS = new Set(["16:9", "9:16", "1:1", "4:5"]);
const V2_DIMENSIONS = {
  "16:9": { width: 1280, height: 720 },
  "9:16": { width: 720, height: 1280 },
  "1:1": { width: 720, height: 720 },
  "4:5": { width: 720, height: 900 },
};

const notConfigured = () => {
  const error = new Error("HeyGen is not configured. Add a HeyGen API key in AI Content Studio → Settings.");
  error.status = 400;
  return error;
};

const errorText = (response) => {
  const data = response?.data || {};
  const message =
    data.error?.message || (typeof data.error === "string" ? data.error : "") || data.message || `HTTP ${response?.status}`;
  return String(message).slice(0, 300);
};

const call = async (apiKey, method, path, { params, data } = {}) => {
  if (!apiKey) throw notConfigured();
  return axios({
    method,
    url: `${API}${path}`,
    params,
    data,
    headers: { "X-Api-Key": apiKey, Accept: "application/json", ...(data ? { "Content-Type": "application/json" } : {}) },
    timeout: TIMEOUT_MS,
    maxBodyLength: 40 * 1024 * 1024,
    validateStatus: () => true,
  });
};

const fail = (response, prefix = "HeyGen") => {
  const error = new Error(`${prefix}: ${errorText(response)}`);
  error.status = response.status >= 400 && response.status < 600 ? response.status : 502;
  return error;
};

/** Avatar looks (pass `id` as avatar_id). */
const listAvatars = async (apiKey, { ownership, token, limit = 50 } = {}) => {
  const params = { limit: Math.min(50, Math.max(1, Number(limit) || 50)) };
  if (ownership === "public" || ownership === "private") params.ownership = ownership;
  if (token) params.token = String(token).slice(0, 500);
  const response = await call(apiKey, "get", "/v3/avatars/looks", { params });
  if (response.status >= 400) throw fail(response);
  return {
    avatars: (Array.isArray(response.data?.data) ? response.data.data : []).map((look) => ({
      id: look.id,
      name: look.name || look.id,
      gender: look.gender || null,
      previewImageUrl: look.preview_image_url || null,
      previewVideoUrl: look.preview_video_url || null,
      defaultVoiceId: look.default_voice_id || null,
      type: look.avatar_type || null,
    })),
    nextToken: response.data?.has_more ? response.data?.next_token || null : null,
  };
};

const listVoices = async (apiKey, { type = "public", language, query, token, limit = 50 } = {}) => {
  const params = { type: type === "private" ? "private" : "public", limit: Math.min(50, Math.max(1, Number(limit) || 50)) };
  if (params.type === "public" && language) params.language = String(language).slice(0, 8);
  if (params.type === "public" && query) params.query = String(query).slice(0, 120);
  if (token) params.token = String(token).slice(0, 500);
  const response = await call(apiKey, "get", "/v3/models/audio/voices", { params });
  if (response.status >= 400) throw fail(response);
  return {
    voices: (Array.isArray(response.data?.data) ? response.data.data : [])
      .filter((voice) => voice?.voice_id && (!voice.status || voice.status === "ACTIVE"))
      .map((voice) => ({
        id: voice.voice_id,
        name: voice.name || voice.voice_id,
        language: voice.language || null,
        gender: voice.gender || null,
        previewAudioUrl: voice.preview_audio_url || null,
      })),
    nextToken: response.data?.has_more ? response.data?.next_token || null : null,
  };
};

/**
 * Starts a render. `avatarId` for a HeyGen avatar, or `image` ({ buffer, mimeType })
 * for a talking-photo presenter. Returns { videoId, api }.
 */
const createVideo = async (apiKey, { avatarId, image, script, voiceId, aspectRatio = "9:16", title, captions = false }) => {
  if (!voiceId) {
    const error = new Error("Pick a HeyGen voice for the video.");
    error.status = 400;
    throw error;
  }
  const aspect = VIDEO_ASPECTS.has(aspectRatio) ? aspectRatio : "9:16";
  const body = {
    ...(image
      ? { type: "image", image: { type: "base64", media_type: image.mimeType || "image/png", data: image.buffer.toString("base64") } }
      : { type: "avatar", avatar_id: avatarId }),
    script: String(script || "").slice(0, 4800),
    voice_id: voiceId,
    title: String(title || "Connect AI Studio").slice(0, 120),
    aspect_ratio: aspect,
    resolution: "720p",
    ...(captions ? { caption: { file_format: "srt", style: "default" } } : {}),
  };
  const response = await call(apiKey, "post", "/v3/videos", { data: body });
  if (response.status < 400) {
    const videoId = response.data?.data?.video_id || response.data?.data?.id;
    if (!videoId) throw new Error("HeyGen did not return a video id");
    return { videoId, api: "v3" };
  }
  // v3 route missing on this account: fall back to the v2 generate endpoint (avatars only)
  if ((response.status === 404 || response.status === 405) && !image) {
    const v2 = await call(apiKey, "post", "/v2/video/generate", {
      data: {
        title: body.title,
        caption: Boolean(captions),
        dimension: V2_DIMENSIONS[aspect],
        video_inputs: [
          {
            character: { type: "avatar", avatar_id: avatarId, avatar_style: "normal" },
            voice: { type: "text", input_text: body.script, voice_id: voiceId },
          },
        ],
      },
    });
    if (v2.status < 400 && v2.data?.data?.video_id) return { videoId: v2.data.data.video_id, api: "v2" };
    throw fail(v2);
  }
  throw fail(response);
};

/**
 * Render status: { status: pending|processing|completed|failed, videoUrl, thumbnailUrl, duration, error }.
 */
const getVideo = async (apiKey, videoId, api = "v3") => {
  const response =
    api === "v2"
      ? await call(apiKey, "get", "/v1/video_status.get", { params: { video_id: videoId } })
      : await call(apiKey, "get", `/v3/videos/${encodeURIComponent(videoId)}`);
  if (response.status >= 400) throw fail(response);
  const data = response.data?.data || {};
  const raw = String(data.status || "processing").toLowerCase();
  const status = raw === "completed" || raw === "failed" ? raw : raw === "cancelled" ? "failed" : "processing";
  const error = data.failure_message || data.error?.message || (typeof data.error === "string" ? data.error : "") || "";
  return {
    status,
    videoUrl: data.video_url || null,
    thumbnailUrl: data.thumbnail_url || null,
    duration: Number(data.duration) || null,
    error: status === "failed" ? String(error || "HeyGen could not render the video").slice(0, 300) : "",
  };
};

/** Cheap call that proves the key works. */
const pingHeygen = async (apiKey) => {
  const response = await call(apiKey, "get", "/v3/avatars/looks", { params: { limit: 1 } });
  if (response.status >= 400) throw fail(response);
  return true;
};

module.exports = { listAvatars, listVoices, createVideo, getVideo, pingHeygen, VIDEO_ASPECTS };
