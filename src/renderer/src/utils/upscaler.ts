/**
 * 內建播放器旗艦級 WebGL2 多 Pass 畫質增強引擎。
 *
 * 完整管線：
 *   0. RTX VSR 硬體直通模式（scaler === 'rtx_vsr'）：
 *        隱藏 WebGL 畫布，讓 <video> 直接走 Chromium + NVIDIA 控制面板硬體超分通道。
 *   1. Bilateral Mean 雙邊降噪（VideoDenoise.hlsl）+ 上一幀 FBO 時域防閃爍（3×3 鄰域防鬼影鉗位）
 *   2. 真正預訓練 AI CNN 超解析度（RGBA16F 特徵張量）：
 *        - FSRCNNX x2 (8-0-4-1)：14-Pass 真人影視 2× 超分神經網路
 *        - Anime4K Restore CNN (M)：8-Pass 動畫重建與去模糊神經網路
 *        + 可調 RCAS 自適應銳化
 *   3. Lightroom 風格細節增強（Texture / Clarity / Dehaze）+ Color Grade + Oklab 色彩高光保護（NrCorrection.hlsli）
 *   4. 完整 3-Pass SMAA 抗鋸齒（MIT 預計算 AreaTex + SearchTex，取代 FXAA，不糊文字與細節）
 *   5. TPDF 輸出抖動（HdrColor.hlsli，消除 8-bit 漸層色帶）+ A/B 拖曳分屏對比
 */

import type { CnnPassDef } from '@/utils/cnnModels'
import {
  DEFAULT_FPS_INTERP,
  FRAG_COPY_RESIZE,
  FRAG_FLOW_SMOOTH,
  FRAG_INTERP_FINAL,
  FRAG_WEBGL_FLOW,
  FpsDynamicController,
  getAiInferSize,
  getFpsModeLabel,
  getFpsModeShortLabel,
  isAiInterpMode,
  type FpsInterpParams,
  type FpsRuntimeStats
} from '@/utils/fpsInterpolator'
import type { FpsInterpMode, FpsTargetMode } from '@shared/types'

/** 懶載入大型畫質模組（CNN 權重與 SMAA LUT），避免拖慢首屏啟動 */
let cnnModuleCache: typeof import('@/utils/cnnModels') | null = null
let cnnModulePromise: Promise<typeof import('@/utils/cnnModels')> | null = null
function loadCnnModuleAsync(onLoaded: () => void): typeof import('@/utils/cnnModels') | null {
  if (cnnModuleCache) return cnnModuleCache
  if (!cnnModulePromise) {
    cnnModulePromise = import('@/utils/cnnModels').then((mod) => {
      cnnModuleCache = mod
      return mod
    })
  }
  void cnnModulePromise.then(() => onLoaded())
  return null
}

let smaaModuleCache: typeof import('@/utils/smaaLut') | null = null
let smaaModulePromise: Promise<typeof import('@/utils/smaaLut')> | null = null
function loadSmaaModuleAsync(onLoaded: () => void): typeof import('@/utils/smaaLut') | null {
  if (smaaModuleCache) return smaaModuleCache
  if (!smaaModulePromise) {
    smaaModulePromise = import('@/utils/smaaLut').then((mod) => {
      smaaModuleCache = mod
      return mod
    })
  }
  void smaaModulePromise.then(() => onLoaded())
  return null
}

let artcnnModuleCache: typeof import('@/utils/artcnnModels') | null = null
let artcnnModulePromise: Promise<typeof import('@/utils/artcnnModels')> | null = null
function loadArtCnnModuleAsync(onLoaded: () => void): typeof import('@/utils/artcnnModels') | null {
  if (artcnnModuleCache) return artcnnModuleCache
  if (!artcnnModulePromise) {
    artcnnModulePromise = import('@/utils/artcnnModels').then((mod) => {
      artcnnModuleCache = mod
      return mod
    })
  }
  void artcnnModulePromise.then(() => onLoaded())
  return null
}

export type { FpsInterpParams, FpsRuntimeStats }
export { DEFAULT_FPS_INTERP, getFpsModeLabel, getFpsModeShortLabel, isAiInterpMode }

export type UpscalePresetId =
  | 'off'
  | 'clarity'
  | 'ultra'
  | 'cinema'
  | 'restore'
  | 'anime'
  | 'rtx'
  | 'custom'
export type ScalerAlgorithm =
  | 'none'
  | 'artcnn_c4f16'
  | 'artcnn_c4f32'
  | 'fsrcnnx'
  | 'anime4k_cnn'
  | 'anime4k_artcnn'
  | 'rtx_vsr'

export interface UpscaleParams {
  /** 雙邊均值降噪強度（0..100） */
  denoise: number
  /** 時域防閃爍／去噪（上一幀 FBO EMA + 3×3 鄰域鉗位防鬼影） */
  temporalDenoise: boolean
  /** mpv 級 Deband 去色帶斷層強度（0..100） */
  deband: number
  /** 去振鈴與蚊式雜訊（Edge-Aware Deringing，0..100） */
  dering: number
  /** 超解析度演算法 */
  scaler: ScalerAlgorithm
  /** 抗振鈴高階縮放（Catmull-Rom 16-tap Anti-Ringing） */
  antiRinging: boolean
  /** 亮度導向色度邊緣重建（類 KrigBilateral，消除 4:2:0 色暈） */
  chromaUpscale: boolean
  /** RCAS 銳化強度（0..100） */
  sharpness: number
  /** 細微紋理 Texture（0..100） */
  texture: number
  /** 中間調局部對比 Clarity（0..100） */
  clarity: number
  /** 暗通道去朦朧 Dehaze（0..100） */
  dehaze: number
  /** 類 HDR 動態光影增強（暗部拉升＋高光柔滾降，0..100） */
  hdrEnhance: number
  /** 黑位擴展（Limited 16–235 → Full 0–255，救回發灰片源） */
  expandRange: boolean
  /** 自然飽和度 Vibrance（-50..50） */
  vibrance: number
  /** 對比度 Contrast（-50..50） */
  contrast: number
  /** 曝光補償 Exposure（-50..50，對應 ±0.75 EV） */
  exposure: number
  /** 伽瑪微調 Gamma（-50..50，中間調明暗曲線） */
  gamma: number
  /** 色溫白平衡 Temperature（-50..50，冷藍 ↔ 暖黃） */
  temperature: number
  /** 色調校正 Tint（-50..50，綠 ↔ 洋紅） */
  tint: number
  /** 電影微顆粒 Film Grain（0..30） */
  grain: number
  /** Oklab 感知色彩與高光保護 */
  oklabProtect: boolean
  /** 完整 3-Pass SMAA 抗鋸齒 */
  smaa: boolean
  /** TPDF 輸出抖動（抑色帶） */
  dither: boolean
}

export interface UpscalePreset {
  id: Exclude<UpscalePresetId, 'custom'>
  label: string
  shortLabel: string
  description: string
  params: UpscaleParams
}

export interface UpscaleState {
  presetId: UpscalePresetId
  params: UpscaleParams
  interp: FpsInterpParams
  abCompare: boolean
  abPosition: number
}

export const OFF_PARAMS: UpscaleParams = {
  denoise: 0,
  temporalDenoise: false,
  deband: 0,
  dering: 0,
  scaler: 'none',
  antiRinging: false,
  chromaUpscale: false,
  sharpness: 0,
  texture: 0,
  clarity: 0,
  dehaze: 0,
  hdrEnhance: 0,
  expandRange: false,
  vibrance: 0,
  contrast: 0,
  exposure: 0,
  gamma: 0,
  temperature: 0,
  tint: 0,
  grain: 0,
  oklabProtect: true,
  smaa: false,
  dither: false
}

export const UPSCALE_PRESETS: UpscalePreset[] = [
  {
    id: 'off',
    label: '關閉',
    shortLabel: '畫質',
    description: '原生畫面輸出（零額外 GPU 開銷）',
    params: { ...OFF_PARAMS }
  },
  {
    id: 'clarity',
    label: '清晰影視（ArtCNN）',
    shortLabel: 'ArtCNN',
    description: '主力推薦：ArtCNN 2× 超分 + 雙尺度無光暈細節重建 + 通透光影（不預模糊、不糊細紋）',
    params: {
      denoise: 0,
      temporalDenoise: false,
      deband: 12,
      dering: 0,
      scaler: 'artcnn_c4f16',
      antiRinging: true,
      chromaUpscale: true,
      sharpness: 48,
      texture: 28,
      clarity: 22,
      dehaze: 12,
      hdrEnhance: 26,
      expandRange: false,
      vibrance: 14,
      contrast: 8,
      exposure: 0,
      gamma: 0,
      temperature: 0,
      tint: 0,
      grain: 0,
      oklabProtect: true,
      smaa: false,
      dither: true
    }
  },
  {
    id: 'ultra',
    label: '極致畫質（ArtCNN C4F32）',
    shortLabel: 'ArtCNN 極致',
    description: '32 通道高階 ArtCNN C4F32 超分 + 雙尺度細節重建 + 立體光影（建議獨立顯卡）',
    params: {
      denoise: 0,
      temporalDenoise: false,
      deband: 14,
      dering: 0,
      scaler: 'artcnn_c4f32',
      antiRinging: true,
      chromaUpscale: true,
      sharpness: 52,
      texture: 32,
      clarity: 26,
      dehaze: 14,
      hdrEnhance: 32,
      expandRange: false,
      vibrance: 16,
      contrast: 10,
      exposure: 0,
      gamma: 0,
      temperature: 0,
      tint: 0,
      grain: 0,
      oklabProtect: true,
      smaa: false,
      dither: true
    }
  },
  {
    id: 'cinema',
    label: '電影質感（HDR 影院）',
    shortLabel: '電影 HDR',
    description: 'ArtCNN 2× 超分 + 影院級高動態光影與紮實黑位 + 膚色保護自然鮮豔',
    params: {
      denoise: 0,
      temporalDenoise: false,
      deband: 16,
      dering: 0,
      scaler: 'artcnn_c4f16',
      antiRinging: true,
      chromaUpscale: true,
      sharpness: 38,
      texture: 26,
      clarity: 28,
      dehaze: 22,
      hdrEnhance: 48,
      expandRange: false,
      vibrance: 16,
      contrast: 14,
      exposure: 0,
      gamma: 0,
      temperature: 0,
      tint: 0,
      grain: 6,
      oklabProtect: true,
      smaa: false,
      dither: true
    }
  },
  {
    id: 'restore',
    label: '強效修復（低碼率老片）',
    shortLabel: '強效修復',
    description: '專治低碼率模糊／色塊／蚊式雜訊片源：適度降噪去色帶 + 去振鈴 + ArtCNN 強力重建',
    params: {
      denoise: 28,
      temporalDenoise: true,
      deband: 48,
      dering: 38,
      scaler: 'artcnn_c4f16',
      antiRinging: true,
      chromaUpscale: true,
      sharpness: 58,
      texture: 32,
      clarity: 28,
      dehaze: 20,
      hdrEnhance: 24,
      expandRange: false,
      vibrance: 14,
      contrast: 10,
      exposure: 2,
      gamma: 0,
      temperature: 0,
      tint: 0,
      grain: 4,
      oklabProtect: true,
      smaa: false,
      dither: true
    }
  },
  {
    id: 'anime',
    label: '動畫強化（雙階段 CNN）',
    shortLabel: 'A4K+ArtCNN',
    description: 'Anime4K Restore (M) 去模糊還原 → ArtCNN 2× 超分 + 線條抗鋸齒與去色帶',
    params: {
      denoise: 8,
      temporalDenoise: false,
      deband: 26,
      dering: 20,
      scaler: 'anime4k_artcnn',
      antiRinging: true,
      chromaUpscale: true,
      sharpness: 38,
      texture: 16,
      clarity: 18,
      dehaze: 10,
      hdrEnhance: 18,
      expandRange: false,
      vibrance: 20,
      contrast: 10,
      exposure: 0,
      gamma: 0,
      temperature: 0,
      tint: 0,
      grain: 0,
      oklabProtect: true,
      smaa: true,
      dither: true
    }
  },
  {
    id: 'rtx',
    label: 'RTX VSR 硬體直通',
    shortLabel: 'RTX VSR',
    description: '與「關閉」底層相同（不啟用內建濾鏡，互斥），交由 NVIDIA 驅動於放大／全螢幕時自動超分',
    params: {
      ...OFF_PARAMS,
      scaler: 'rtx_vsr'
    }
  }
]

const STORAGE_KEY = 'tvbox:upscale-state-v3'

export function getPreset(id: UpscalePresetId): UpscalePreset | undefined {
  if (id === 'custom') return undefined
  return UPSCALE_PRESETS.find((p) => p.id === id)
}

export function getPresetDisplayLabel(id: UpscalePresetId): { label: string; shortLabel: string } {
  if (id === 'custom') return { label: '自訂畫質', shortLabel: '自訂' }
  const p = getPreset(id) ?? UPSCALE_PRESETS[0]
  return { label: p.label, shortLabel: p.shortLabel }
}

export function loadUpscaleState(): UpscaleState {
  const fallback: UpscaleState = {
    presetId: 'off',
    params: { ...OFF_PARAMS },
    interp: { ...DEFAULT_FPS_INTERP },
    abCompare: false,
    abPosition: 0.5
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as Partial<UpscaleState>
    const validPreset: UpscalePresetId =
      parsed.presetId === 'off' ||
      parsed.presetId === 'clarity' ||
      parsed.presetId === 'ultra' ||
      parsed.presetId === 'cinema' ||
      parsed.presetId === 'restore' ||
      parsed.presetId === 'anime' ||
      parsed.presetId === 'rtx' ||
      parsed.presetId === 'custom'
        ? parsed.presetId
        : 'off'
    const p = parsed.params
    const clamp = (v: unknown, lo: number, hi: number, def: number): number =>
      typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : def
    const scaler: ScalerAlgorithm =
      p?.scaler === 'artcnn_c4f16' ||
      p?.scaler === 'artcnn_c4f32' ||
      p?.scaler === 'fsrcnnx' ||
      p?.scaler === 'anime4k_cnn' ||
      p?.scaler === 'anime4k_artcnn' ||
      p?.scaler === 'rtx_vsr' ||
      p?.scaler === 'none'
        ? p.scaler
        : 'none'
    const rawInterp = parsed.interp
    const interpMode: FpsInterpMode =
      rawInterp?.mode === 'smooth' ||
      rawInterp?.mode === 'webgl_flow' ||
      rawInterp?.mode === 'ai_low' ||
      rawInterp?.mode === 'ai_high' ||
      rawInterp?.mode === 'off'
        ? rawInterp.mode
        : 'off'
    const interpTarget: FpsTargetMode =
      rawInterp?.target === '60' ||
      rawInterp?.target === '120' ||
      rawInterp?.target === '2x' ||
      rawInterp?.target === 'auto'
        ? rawInterp.target
        : 'auto'
    const presetDef = validPreset !== 'custom' ? getPreset(validPreset) : undefined
    return {
      presetId: validPreset,
      params: presetDef
        ? { ...presetDef.params }
        : {
            denoise: clamp(p?.denoise, 0, 100, 0),
            temporalDenoise: Boolean(p?.temporalDenoise),
            deband: clamp(p?.deband, 0, 100, 0),
            dering: clamp(p?.dering, 0, 100, 0),
            scaler,
            antiRinging: Boolean(p?.antiRinging),
            chromaUpscale: Boolean(p?.chromaUpscale),
            sharpness: clamp(p?.sharpness, 0, 100, 0),
            texture: clamp(p?.texture, 0, 100, 0),
            clarity: clamp(p?.clarity, 0, 100, 0),
            dehaze: clamp(p?.dehaze, 0, 100, 0),
            hdrEnhance: clamp(p?.hdrEnhance, 0, 100, 0),
            expandRange: Boolean(p?.expandRange),
            vibrance: clamp(p?.vibrance, -50, 50, 0),
            contrast: clamp(p?.contrast, -50, 50, 0),
            exposure: clamp(p?.exposure, -50, 50, 0),
            gamma: clamp(p?.gamma, -50, 50, 0),
            temperature: clamp(p?.temperature, -50, 50, 0),
            tint: clamp(p?.tint, -50, 50, 0),
            grain: clamp(p?.grain, 0, 30, 0),
            oklabProtect: p?.oklabProtect !== false,
            smaa: Boolean(p?.smaa),
            dither: Boolean(p?.dither)
          },
      interp: {
        // 自動記憶使用者最後選擇的補幀模式（全新安裝預設為 off）
        mode: interpMode,
        target: interpTarget,
        autoDegrade: rawInterp?.autoDegrade !== false,
        sceneCutGuard: rawInterp?.sceneCutGuard !== false,
        rateBypass: rawInterp?.rateBypass !== false,
        subtitleGuard: rawInterp?.subtitleGuard !== false,
        animeDedup: rawInterp?.animeDedup !== false
      },
      abCompare: Boolean(parsed.abCompare),
      abPosition: clamp(parsed.abPosition, 0.05, 0.95, 0.5)
    }
  } catch {
    return fallback
  }
}

export function saveUpscaleState(state: UpscaleState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  } catch {
    /* 忽略儲存錯誤 */
  }
}

export function isRtxPassthrough(p: UpscaleParams): boolean {
  return p.scaler === 'rtx_vsr'
}

export function isWebglActive(p: UpscaleParams, interp?: FpsInterpParams): boolean {
  if (p.scaler === 'rtx_vsr') return false
  if (interp && interp.mode !== 'off') return true
  return (
    p.denoise > 0 ||
    p.temporalDenoise ||
    p.deband > 0 ||
    p.dering > 0 ||
    p.scaler !== 'none' ||
    p.chromaUpscale ||
    p.sharpness > 0 ||
    p.texture > 0 ||
    p.clarity > 0 ||
    p.dehaze > 0 ||
    p.hdrEnhance > 0 ||
    p.expandRange ||
    p.vibrance !== 0 ||
    p.contrast !== 0 ||
    p.exposure !== 0 ||
    p.gamma !== 0 ||
    p.temperature !== 0 ||
    p.tint !== 0 ||
    p.grain > 0 ||
    p.smaa ||
    p.dither
  )
}

/* ---------- GLSL ES 3.00 著色器 ---------- */

const VERT_FBO = /* glsl */ `#version 300 es
precision highp float;
in vec2 aPos;
in vec2 aUv;
out vec2 vUv;
void main() {
  vUv = aUv;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`

const GLSL_COMMON = /* glsl */ `
const vec3 LUMA_709 = vec3(0.2126, 0.7152, 0.0722);
float luma709(vec3 c) {
  return dot(c, LUMA_709);
}
vec3 srgbToLinear(vec3 c) {
  return pow(max(c, 0.0), vec3(2.2));
}
vec3 linearToSrgb(vec3 c) {
  return pow(max(c, 0.0), vec3(1.0 / 2.2));
}
`

/**
 * Pass 1a：Bilateral Mean 雙邊均值降噪（移植自 Veyra-NRVideo/shaders/VideoDenoise.hlsl）
 */
const FRAG_DENOISE = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uTex;
uniform vec2 uTexSize;
uniform float uStrength;

${GLSL_COMMON}

void main() {
  vec2 px = 1.0 / max(uTexSize, vec2(1.0));
  vec3 center = srgbToLinear(texture(uTex, vUv).rgb);
  float cLuma = luma709(center);
  float light = abs(cLuma);

  float lumaScale = 1.0 / (0.006 + 0.030 * light);
  float chromaScale = 1.0 / (0.015 + 0.044 * light);
  const float spatial[5] = float[5](0.13533528, 0.60653066, 1.0, 0.60653066, 0.13533528);

  vec3 sum = vec3(0.0);
  float weights = 0.0;
  for (int y = -2; y <= 2; ++y) {
    float wy = spatial[y + 2];
    for (int x = -2; x <= 2; ++x) {
      vec3 s = srgbToLinear(texture(uTex, vUv + vec2(float(x), float(y)) * px).rgb);
      float sLuma = luma709(s);
      vec3 delta = s - center;
      float dLuma = sLuma - cLuma;
      float dy = dLuma * lumaScale;
      vec3 dc = (delta - dLuma) * chromaScale;
      float w = wy * spatial[x + 2] * exp2(-0.7213475 * (dy * dy + dot(dc, dc)));
      sum += w * delta;
      weights += w;
    }
  }
  vec3 change = sum / max(weights, 1e-5);
  float cy = luma709(change);
  float lumaAmt = uStrength * 0.72;
  float chromaAmt = min(1.0, uStrength * 1.15);
  vec3 outLin = center + chromaAmt * (change - cy) + lumaAmt * cy;
  fragColor = vec4(linearToSrgb(clamp(outLin, 0.0, 1.0)), 1.0);
}
`

/**
 * Pass 1b：時域防閃爍／去噪（上一幀 FBO EMA + 3×3 鄰域鉗位防鬼影）
 */
const FRAG_TEMPORAL = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uCurrTex;
uniform sampler2D uPrevTex;
uniform vec2 uTexSize;
uniform int uHasPrev;

${GLSL_COMMON}

void main() {
  vec3 cur = texture(uCurrTex, vUv).rgb;
  if (uHasPrev == 0) {
    fragColor = vec4(cur, 1.0);
    return;
  }

  vec2 px = 1.0 / max(uTexSize, vec2(1.0));
  vec3 mn = cur;
  vec3 mx = cur;
  for (int y = -1; y <= 1; ++y) {
    for (int x = -1; x <= 1; ++x) {
      vec3 n = texture(uCurrTex, vUv + vec2(float(x), float(y)) * px).rgb;
      mn = min(mn, n);
      mx = max(mx, n);
    }
  }

  vec3 prev = texture(uPrevTex, vUv).rgb;
  // 3×3 鄰域鉗位：防止快速移動物體或切鏡產生殘影
  vec3 prevClamped = clamp(prev, mn, mx);
  float diff = abs(luma709(cur) - luma709(prev));
  // 靜態／微抖動區域混合度高，劇烈運動或切鏡自動退回當前幀
  float alpha = mix(0.28, 0.0, smoothstep(0.015, 0.12, diff));
  vec3 outColor = mix(cur, prevClamped, alpha);
  fragColor = vec4(outColor, 1.0);
}
`

/**
 * Pass 1c：mpv 級 Deband 去色帶斷層 ＋ Edge-Aware Deringing 去振鈴／去蚊式雜訊
 * - 去振鈴：專治低碼率 m3u8 強邊緣（字幕／人物輪廓）旁的蚊式髒點與過銳白邊
 * - 去色帶：2 次迭代 × 4 方向隨機抖動取樣＋邊緣保護閾值，消除暗部／天空／動漫色塊斷層
 */
const FRAG_DEBAND = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uTex;
uniform vec2 uTexSize;
uniform float uStrength;
uniform float uDering;
uniform float uSeed;

${GLSL_COMMON}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  vec2 px = 1.0 / max(uTexSize, vec2(1.0));
  vec3 col = texture(uTex, vUv).rgb;

  // 1) Edge-Aware Deringing（去蚊式雜訊與邊緣振鈴）
  if (uDering > 0.001) {
    float cY = luma709(col);
    float mnY = cY;
    float mxY = cY;
    vec3 sameSideAcc = col * 1.25;
    float sameSideW = 1.25;
    float sigma = mix(0.035, 0.085, uDering);
    for (int dy = -1; dy <= 1; ++dy) {
      for (int dx = -1; dx <= 1; ++dx) {
        if (dx == 0 && dy == 0) continue;
        vec3 n = texture(uTex, clamp(vUv + vec2(float(dx), float(dy)) * px, vec2(0.0), vec2(1.0))).rgb;
        float ny = luma709(n);
        mnY = min(mnY, ny);
        mxY = max(mxY, ny);
        float d = ny - cY;
        // 僅混合與中心位於同一亮度側的鄰點，保護強邊緣輪廓不糊
        float w = exp(-(d * d) / max(2.0 * sigma * sigma, 1e-5));
        sameSideAcc += n * w;
        sameSideW += w;
      }
    }
    // 僅在強邊緣附近（局部亮度跨度大）啟動去蚊式雜訊平滑
    float localRange = mxY - mnY;
    float nearStrongEdge = smoothstep(0.10, 0.30, localRange);
    vec3 smoothCol = sameSideAcc / max(sameSideW, 1e-4);
    float ringDiff = length(col - smoothCol);
    // 僅針對振鈴／蚊式雜訊幅度（中小型孤立震盪）做修正，避免抹除大塊紋理
    float ringMask = smoothstep(0.005, 0.025, ringDiff) * (1.0 - smoothstep(0.09, 0.22, ringDiff));
    col = mix(col, smoothCol, nearStrongEdge * ringMask * uDering * 0.85);
  }

  // 2) mpv 級 Deband 去色帶斷層
  if (uStrength > 0.001) {
    float baseThresh = mix(0.012, 0.052, uStrength);
    float baseRadius = mix(6.0, 18.0, uStrength);

    for (int iter = 1; iter <= 2; ++iter) {
      float fi = float(iter);
      float r = baseRadius * fi * (0.55 + 0.45 * hash12(gl_FragCoord.xy + vec2(uSeed * 17.3 + fi * 31.1, fi * 13.7)));
      float ang = 6.2831853 * hash12(gl_FragCoord.xy + vec2(fi * 47.9, uSeed * 23.1 + fi * 11.3));
      vec2 dir = vec2(cos(ang), sin(ang)) * r * px;
      vec2 perp = vec2(-dir.y, dir.x);

      vec3 s1 = texture(uTex, clamp(vUv + dir, vec2(0.0), vec2(1.0))).rgb;
      vec3 s2 = texture(uTex, clamp(vUv - dir, vec2(0.0), vec2(1.0))).rgb;
      vec3 s3 = texture(uTex, clamp(vUv + perp, vec2(0.0), vec2(1.0))).rgb;
      vec3 s4 = texture(uTex, clamp(vUv - perp, vec2(0.0), vec2(1.0))).rgb;
      vec3 avg = 0.25 * (s1 + s2 + s3 + s4);

      vec3 diff = abs(col - avg);
      float maxDiff = max(diff.r, max(diff.g, diff.b));
      float thresh = baseThresh * fi;
      float w = 1.0 - smoothstep(thresh * 0.45, thresh, maxDiff);
      col = mix(col, avg, w * mix(0.55, 0.88, uStrength));
    }
  }
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`

/**
 * CNN 輔助 Pass：抽取 BT.709 亮度供 FSRCNNX / ArtCNN 推論
 */
const FRAG_EXTRACT_LUMA = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uTex;
${GLSL_COMMON}
void main() {
  float y = luma709(texture(uTex, vUv).rgb);
  fragColor = vec4(y, 0.0, 0.0, 1.0);
}
`

/**
 * CNN 輔助 Pass：將 2× 超分亮度與原圖色度合併為全彩 RGB；
 * - uAntiRinging == 1：對高解析度亮度執行 Catmull-Rom 16-tap 抗振鈴縮放（消除雙線性變軟與白邊振鈴）
 * - uChromaGuided == 1：以高解析度亮度邊緣引導 3×3 鄰域做雙邊色度重建（類 KrigBilateral）
 */
const FRAG_MERGE_LUMA = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uColorTex;
uniform sampler2D uHiLumaTex;
uniform vec2 uColorSize;
uniform vec2 uHiLumaSize;
uniform int uChromaGuided;
uniform int uAntiRinging;
${GLSL_COMMON}

vec4 catmullRomWeights(float t) {
  float t2 = t * t;
  float t3 = t2 * t;
  return vec4(
    -0.5 * t + t2 - 0.5 * t3,
     1.0 - 2.5 * t2 + 1.5 * t3,
     0.5 * t + 2.0 * t2 - 1.5 * t3,
    -0.5 * t2 + 0.5 * t3
  );
}

float sampleLumaCatmullRomAR(sampler2D tex, vec2 uv, vec2 texSize) {
  vec2 pos = uv * texSize - 0.5;
  vec2 base = floor(pos);
  vec2 f = pos - base;
  vec4 wx = catmullRomWeights(f.x);
  vec4 wy = catmullRomWeights(f.y);
  vec2 inv = 1.0 / max(texSize, vec2(1.0));

  float acc = 0.0;
  float minY = 1.0;
  float maxY = 0.0;
  for (int j = -1; j <= 2; ++j) {
    float rowSum = 0.0;
    for (int i = -1; i <= 2; ++i) {
      vec2 tc = clamp((base + vec2(float(i), float(j)) + 0.5) * inv, vec2(0.0), vec2(1.0));
      float s = texture(tex, tc).r;
      rowSum += s * wx[i + 1];
      if (i >= 0 && i <= 1 && j >= 0 && j <= 1) {
        minY = min(minY, s);
        maxY = max(maxY, s);
      }
    }
    acc += rowSum * wy[j + 1];
  }
  // 抗振鈴（Anti-Ringing）鉗位：保留 Catmull-Rom 銳利度同時消除負瓣白邊
  float clamped = clamp(acc, minY, maxY);
  return clamp(mix(acc, clamped, 0.85), 0.0, 1.0);
}

void main() {
  vec3 rgb = texture(uColorTex, vUv).rgb;
  float origY = luma709(rgb);
  float hiY = uAntiRinging == 1
    ? sampleLumaCatmullRomAR(uHiLumaTex, vUv, uHiLumaSize)
    : texture(uHiLumaTex, vUv).r;
  if (uChromaGuided == 0) {
    vec3 outRgb = rgb + vec3(hiY - origY);
    fragColor = vec4(clamp(outRgb, 0.0, 1.0), 1.0);
    return;
  }

  vec2 px = 1.0 / max(uColorSize, vec2(1.0));
  vec3 origChroma = rgb - vec3(origY);
  vec3 chromaAcc = origChroma * 1.5;
  float wSum = 1.5;
  vec3 minC = origChroma;
  vec3 maxC = origChroma;
  for (int dy = -1; dy <= 1; ++dy) {
    for (int dx = -1; dx <= 1; ++dx) {
      if (dx == 0 && dy == 0) continue;
      vec3 s = texture(uColorTex, clamp(vUv + vec2(float(dx), float(dy)) * px, vec2(0.0), vec2(1.0))).rgb;
      float sy = luma709(s);
      vec3 sc = s - vec3(sy);
      minC = min(minC, sc);
      maxC = max(maxC, sc);
      float spatialW = (dx == 0 || dy == 0) ? 1.0 : 0.65;
      float dY = sy - hiY;
      // 亮度越接近目標高解析度亮度 hiY 的鄰點，其色度貢獻權重越高
      float rangeW = exp(-dY * dY * 48.0);
      float w = spatialW * rangeW;
      chromaAcc += sc * w;
      wSum += w;
    }
  }
  vec3 guidedChroma = clamp(chromaAcc / max(wSum, 1e-4), minC, maxC);
  vec3 finalChroma = mix(origChroma, guidedChroma, 0.72);
  vec3 outRgb = vec3(hiY) + finalChroma;
  fragColor = vec4(clamp(outRgb, 0.0, 1.0), 1.0);
}
`

/**
 * 雙尺度抗振鈴自適應細節重建（RCAS 1px 微銳利 ＋ 2px 結構清晰度，嚴格受限於局部 3×3 抗振鈴包絡線）
 * 即使在 1080p→1080p（1:1 比例）也能顯著提升主體清晰度與質感，同時徹底杜絕白邊光暈與炸噪點。
 */
const FRAG_RCAS = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uTex;
uniform vec2 uTexSize;
uniform float uSharpness;

${GLSL_COMMON}

void main() {
  vec2 px = 1.0 / max(uTexSize, vec2(1.0));
  vec3 a = texture(uTex, vUv + vec2(-px.x, -px.y)).rgb;
  vec3 b = texture(uTex, vUv + vec2( 0.0,  -px.y)).rgb;
  vec3 c = texture(uTex, vUv + vec2( px.x, -px.y)).rgb;
  vec3 d = texture(uTex, vUv + vec2(-px.x,  0.0 )).rgb;
  vec3 e = texture(uTex, vUv).rgb;
  vec3 f = texture(uTex, vUv + vec2( px.x,  0.0 )).rgb;
  vec3 g = texture(uTex, vUv + vec2(-px.x,  px.y)).rgb;
  vec3 h = texture(uTex, vUv + vec2( 0.0,   px.y)).rgb;
  vec3 i = texture(uTex, vUv + vec2( px.x,  px.y)).rgb;

  float bL = luma709(b), dL = luma709(d), eL = luma709(e), fL = luma709(f), hL = luma709(h);
  float nz = 0.25 * (bL + dL + fL + hL) - eL;
  float maxL = max(max(bL, dL), max(eL, max(fL, hL)));
  float minL = min(min(bL, dL), min(eL, min(fL, hL)));
  float rangeL = maxL - minL;
  // 噪音門檻：極平坦暗部或微弱雜訊區不放大，只在真實紋理與邊緣啟動重建
  float detailGate = smoothstep(0.012, 0.055, rangeL);
  nz = (1.0 - 0.45 * clamp(abs(nz) / max(rangeL, 1e-4), 0.0, 1.0)) * detailGate;

  // 第一尺度：1px AMD RCAS 自適應微銳化
  vec3 mnCross = min(min(b, d), min(f, h));
  vec3 mxCross = max(max(b, d), max(f, h));
  vec3 hitMin = min(mnCross, e) / max(4.0 * mxCross, vec3(1e-4));
  vec3 hitMax = (1.0 - max(mxCross, e)) / max(4.0 * mnCross - 4.0, vec3(-1e-4));
  vec3 lobeRGB = max(-hitMin, hitMax);
  float lobe = max(-0.1875, min(max(lobeRGB.r, max(lobeRGB.g, lobeRGB.b)), 0.0));

  float w = clamp(lobe * mix(0.0, 1.65, uSharpness) * nz, -0.22, 0.0);
  vec3 rcas = (e + w * (b + d + f + h)) / (1.0 + 4.0 * w);

  // 第二尺度：3×3 高斯反銳化遮罩（提升中頻物體輪廓與髮絲／布料立體感）
  vec3 blur3 = (e * 4.0 + (b + d + f + h) * 2.0 + (a + c + g + i)) * (1.0 / 16.0);
  float hiDetail = luma709(e - blur3);
  // 以軟限幅防止強邊緣過度過衝，只在亮度通道加入清晰度避免產生彩邊
  float clampedDetail = tanh(hiDetail * 6.0) * (1.0 / 6.0);
  vec3 boosted = rcas + vec3(clampedDetail * uSharpness * 1.15 * detailGate);

  // 嚴格抗振鈴（Anti-Ringing）包絡線：鉗位在 3×3 鄰域微幅範圍內，絕不產生白邊光暈
  vec3 mn3 = min(min(min(a, c), min(g, i)), min(mnCross, e));
  vec3 mx3 = max(max(max(a, c), max(g, i)), max(mxCross, e));
  vec3 margin = (mx3 - mn3) * 0.06;
  fragColor = vec4(clamp(boosted, max(vec3(0.0), mn3 - margin), min(vec3(1.0), mx3 + margin)), 1.0);
}
`

/**
 * Pass 3a：Lightroom 細節增強降採樣（ColorDetailReduce.hlsl）
 */
const FRAG_DETAIL_REDUCE = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uTex;
uniform vec2 uSrcSize;
${GLSL_COMMON}
void main() {
  vec2 px = 1.0 / max(uSrcSize, vec2(1.0));
  float logSum = 0.0;
  float minCh = 1.0;
  for (int y = -1; y <= 1; y += 2) {
    for (int x = -1; x <= 1; x += 2) {
      vec3 c = srgbToLinear(texture(uTex, vUv + vec2(float(x), float(y)) * px * 1.25).rgb);
      logSum += log2(max(luma709(c), 1e-4));
      minCh = min(minCh, min(c.r, min(c.g, c.b)));
    }
  }
  fragColor = vec4(logSum * 0.25, minCh, 0.0, 1.0);
}
`

/**
 * Pass 3b：Lightroom 細節增強模糊（ColorDetailBlur.hlsl）
 */
const FRAG_DETAIL_BLUR = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uTex;
uniform vec2 uTexSize;
uniform vec2 uDir;
void main() {
  vec2 px = uDir / max(uTexSize, vec2(1.0));
  vec2 acc = vec2(0.0);
  const float w[5] = float[5](0.06136, 0.24477, 0.38774, 0.24477, 0.06136);
  for (int i = -2; i <= 2; ++i) {
    acc += texture(uTex, vUv + float(i) * px * 1.75).rg * w[i + 2];
  }
  fragColor = vec4(acc, 0.0, 1.0);
}
`

/**
 * Pass 3c：Texture / Clarity / Dehaze + Color Grade + Oklab 感知色彩高光保護（移植自 NrCorrection.hlsli）
 */
const FRAG_DETAIL_GRADE_OKLAB = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uTex;
uniform sampler2D uLowTex;
uniform vec2 uTexSize;
uniform float uTexture;
uniform float uClarity;
uniform float uDehaze;
uniform float uHdrEnhance;
uniform int uExpandRange;
uniform float uVibrance;
uniform float uContrast;
uniform float uExposure;
uniform float uGamma;
uniform float uTemperature;
uniform float uTint;
uniform int uOklabProtect;

${GLSL_COMMON}

float logLuma(vec3 c) {
  return log2(max(luma709(max(c, 0.0)), 1e-4));
}

// Bjorn Ottosson Oklab（移植自 Veyra-NRVideo/shaders/NrCorrection.hlsli）
vec3 linearToOklab(vec3 c) {
  vec3 lms = vec3(
    dot(c, vec3(0.4122214708, 0.5363325363, 0.0514459929)),
    dot(c, vec3(0.2119034982, 0.6806995451, 0.1073969566)),
    dot(c, vec3(0.0883024619, 0.2817188376, 0.6299787005))
  );
  lms = sign(lms) * pow(abs(lms), vec3(1.0 / 3.0));
  return vec3(
    dot(lms, vec3(0.2104542553, 0.7936177850, -0.0040720468)),
    dot(lms, vec3(1.9779984951, -2.4285922050, 0.4505937099)),
    dot(lms, vec3(0.0259040371, 0.7827717662, -0.8086757660))
  );
}

vec3 oklabToLinear(vec3 lab) {
  vec3 v = vec3(
    lab.x + 0.3963377774 * lab.y + 0.2158037573 * lab.z,
    lab.x - 0.1055613458 * lab.y - 0.0638541728 * lab.z,
    lab.x - 0.0894841775 * lab.y - 1.2914855480 * lab.z
  );
  v = v * v * v;
  return vec3(
    dot(v, vec3( 4.0767416621, -3.3077115913,  0.2309699292)),
    dot(v, vec3(-1.2684380046,  2.6097574011, -0.3413193965)),
    dot(v, vec3(-0.0041960863, -0.7034186147,  1.7076147010))
  );
}

bool inGamut(vec3 rgb) {
  return all(greaterThanEqual(rgb, vec3(-1e-5))) && all(lessThanEqual(rgb, vec3(1.0 + 1e-5)));
}

float highlightShoulder(float target, float orig) {
  float start = clamp(orig, 0.0, 1.0);
  float room = max(1.0 - start, 0.0);
  float knee = start + room * 0.5;
  if (target <= knee) return target;
  float span = room * 0.5;
  return span > 1e-6 ? knee + span * (1.0 - exp(-(target - knee) / span)) : start;
}

vec3 applyOklabProtect(vec3 origLin, vec3 candLin) {
  vec3 o = linearToOklab(max(origLin, 0.0));
  vec3 c = linearToOklab(max(candLin, 0.0));
  vec3 d = c - o;
  // 高光肩部柔滾降（溫和保留高光立體感，不壓悶畫面）
  if (d.x > 0.0) {
    float target = o.x + d.x;
    d.x = mix(target, highlightShoulder(target, o.x), 0.38) - o.x;
  }
  // 16 步色域射線搜尋：避免單通道裁切造成色偏
  vec3 lab = vec3(clamp(o.x + d.x, 0.0, 1.0), o.yz + d.yz);
  vec3 rgb = oklabToLinear(lab);
  if (!inGamut(rgb)) {
    float lo = 0.0;
    float hi = 1.0;
    for (int k = 0; k < 16; ++k) {
      float mid = 0.5 * (lo + hi);
      if (inGamut(oklabToLinear(vec3(lab.x, lab.yz * mid)))) lo = mid;
      else hi = mid;
    }
    rgb = oklabToLinear(vec3(lab.x, lab.yz * lo));
  }
  return clamp(rgb, 0.0, 1.0);
}

void main() {
  vec2 px = 1.0 / max(uTexSize, vec2(1.0));
  vec3 rawRgb = texture(uTex, vUv).rgb;
  // 黑位擴展（Limited 16–235 → Full 0–255）：於 sRGB 訊號域精準展開發灰片源
  if (uExpandRange == 1) {
    rawRgb = clamp((rawRgb - vec3(16.0 / 255.0)) * (255.0 / 219.0), 0.0, 1.0);
  }
  vec3 origLin = srgbToLinear(rawRgb);
  vec3 c = origLin;
  float lum = logLuma(c);
  float delta = 0.0;

  if (uTexture > 0.001) {
    float r = 1.75;
    float s0 = logLuma(srgbToLinear(texture(uTex, vUv + vec2(-r,  0.0) * px).rgb));
    float s1 = logLuma(srgbToLinear(texture(uTex, vUv + vec2( r,  0.0) * px).rgb));
    float s2 = logLuma(srgbToLinear(texture(uTex, vUv + vec2( 0.0, -r) * px).rgb));
    float s3 = logLuma(srgbToLinear(texture(uTex, vUv + vec2( 0.0,  r) * px).rgb));
    float s4 = logLuma(srgbToLinear(texture(uTex, vUv + vec2(-r, -r) * px).rgb));
    float s5 = logLuma(srgbToLinear(texture(uTex, vUv + vec2( r,  r) * px).rgb));
    float s6 = logLuma(srgbToLinear(texture(uTex, vUv + vec2(-r,  r) * px).rgb));
    float s7 = logLuma(srgbToLinear(texture(uTex, vUv + vec2( r, -r) * px).rgb));
    float ringAvg = (s0 + s1 + s2 + s3 + s4 + s5 + s6 + s7) * 0.125;
    float diff = lum - ringAvg;
    // 軟限幅邊緣保護：只強化細膩微紋理（不把強邊緣炸出白邊／黑邊光暈）
    float edgeSoft = tanh(diff * 1.4) * (1.0 / 1.4);
    float microGate = 1.0 - smoothstep(1.2, 3.2, abs(diff));
    delta += uTexture * 0.42 * edgeSoft * microGate;
  }

  vec2 lowBase = vec2(0.0);
  if (uClarity > 0.001 || uDehaze > 0.001) {
    lowBase = texture(uLowTex, vUv).rg;
  }

  if (uClarity > 0.001) {
    float m = clamp((lum + 8.0) / 9.0, 0.0, 1.0);
    float midtone = clamp(1.0 - (2.0 * m - 1.0) * (2.0 * m - 1.0), 0.0, 1.0);
    float localDiff = tanh((lum - lowBase.x) * 0.9) * (1.0 / 0.9);
    delta += uClarity * 0.55 * localDiff * midtone;
  }

  c *= exp2(clamp(delta, -0.75, 0.75));

  if (uDehaze > 0.001) {
    float own = min(c.r, min(c.g, c.b));
    float v = uDehaze * min(0.85 * clamp(lowBase.y, 0.0, 1.0) + 0.025, 0.45 * max(own, 0.0));
    vec3 clipped = min(c, vec3(1.0));
    c = (clipped - v) / max(1.0 - v, 0.18) + (c - clipped);
  }

  // 類 HDR 電影動態光影：紮實黑位防發灰 ＋ 暗部層次浮現 ＋ 高光質感保留（像 OLED／藍光原盤的通透立體感）
  if (uHdrEnhance > 0.001) {
    float y = luma709(max(c, 0.0));
    // 保留深黑底位，避免暗部拉成灰霧；拉開中暗部（0.04..0.35）層次並微提亮高光通透度
    float shadowLift = smoothstep(0.012, 0.12, y) * (1.0 - smoothstep(0.18, 0.52, y));
    float hiSparkle = smoothstep(0.35, 0.85, y) * (1.0 - smoothstep(0.88, 1.0, y));
    float gain = 1.0 + uHdrEnhance * (0.28 * shadowLift + 0.18 * hiSparkle);
    // 紮實極暗部對比（消除網路串流灰黑感）
    float deepCrush = 1.0 - uHdrEnhance * 0.14 * (1.0 - smoothstep(0.0, 0.035, y));
    c *= gain * deepCrush;
    // Filmic 高光柔滾降，防止過曝裁切
    float y2 = luma709(max(c, 0.0));
    if (y2 > 0.78) {
      float excess = y2 - 0.78;
      float rolled = 0.78 + 0.22 * (1.0 - exp(-excess / 0.24));
      c *= mix(1.0, rolled / max(y2, 1e-4), uHdrEnhance * 0.65);
    }
  }

  if (abs(uExposure) > 0.001) {
    c *= exp2(uExposure);
  }

  // 色溫與色調白平衡（亮度守恆，避免調整色溫時畫面整體變暗或過曝）
  if (abs(uTemperature) > 0.001 || abs(uTint) > 0.001) {
    vec3 wb = vec3(
      1.0 + uTemperature * 0.24 + uTint * 0.08,
      1.0 - uTint * 0.16,
      1.0 - uTemperature * 0.24 + uTint * 0.08
    );
    wb = max(wb, vec3(0.25));
    wb /= max(luma709(wb), 0.1);
    c *= wb;
  }

  vec3 srgb = linearToSrgb(clamp(c, 0.0, 1.0));
  if (abs(uGamma) > 0.001) {
    srgb = pow(max(srgb, 0.0), vec3(pow(2.0, -uGamma * 0.45)));
  }
  if (abs(uContrast) > 0.001) {
    // 平滑 S-Curve 對比（保留純黑與純白細節，不生硬裁切）
    vec3 sCurve = srgb * srgb * (3.0 - 2.0 * srgb);
    srgb = mix(srgb, sCurve, clamp(uContrast * 0.85, -0.5, 0.65));
    if (uContrast < 0.0) {
      srgb = (srgb - 0.5) * (1.0 + uContrast * 0.65) + 0.5;
    }
  }
  if (abs(uVibrance) > 0.001) {
    float l = luma709(srgb);
    float mxC = max(srgb.r, max(srgb.g, srgb.b));
    float mnC = min(srgb.r, min(srgb.g, srgb.b));
    float sat = mxC - mnC;
    // 膚色保護遮罩：人臉偏暖膚色區溫和減半增豔，風景／天空／服飾則完整通透鮮豔
    float skinMask = smoothstep(0.04, 0.22, srgb.r - srgb.g) * smoothstep(0.02, 0.18, srgb.g - srgb.b);
    float skinProtect = uVibrance > 0.0 ? mix(1.0, 0.42, clamp(skinMask, 0.0, 1.0)) : 1.0;
    srgb = mix(vec3(l), srgb, 1.0 + uVibrance * 1.45 * (1.0 - clamp(sat, 0.0, 1.0)) * skinProtect);
  }

  if (uOklabProtect == 1) {
    vec3 protectedLin = applyOklabProtect(origLin, srgbToLinear(clamp(srgb, 0.0, 1.0)));
    srgb = linearToSrgb(protectedLin);
  }

  fragColor = vec4(clamp(srgb, 0.0, 1.0), 1.0);
}
`

/**
 * Pass 4a：SMAA Edge Detection（亮度邊緣偵測）
 */
const FRAG_SMAA_EDGES = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uTex;
uniform vec2 uTexSize;

${GLSL_COMMON}

void main() {
  vec2 px = 1.0 / max(uTexSize, vec2(1.0));
  const float threshold = 0.08;

  float L  = luma709(texture(uTex, vUv).rgb);
  float Lleft = luma709(texture(uTex, vUv + vec2(-1.0,  0.0) * px).rgb);
  float Ltop  = luma709(texture(uTex, vUv + vec2( 0.0, -1.0) * px).rgb);

  vec4 delta;
  delta.xy = abs(L - vec2(Lleft, Ltop));
  vec2 edges = step(vec2(threshold), delta.xy);
  if (dot(edges, vec2(1.0)) == 0.0) {
    fragColor = vec4(0.0);
    return;
  }

  float Lright  = luma709(texture(uTex, vUv + vec2( 1.0,  0.0) * px).rgb);
  float Lbottom = luma709(texture(uTex, vUv + vec2( 0.0,  1.0) * px).rgb);
  delta.zw = abs(L - vec2(Lright, Lbottom));

  vec2 maxDelta = max(delta.xy, delta.zw);
  float Lleftleft = luma709(texture(uTex, vUv + vec2(-2.0,  0.0) * px).rgb);
  float Ltoptop   = luma709(texture(uTex, vUv + vec2( 0.0, -2.0) * px).rgb);
  delta.zw = abs(vec2(Lleft, Ltop) - vec2(Lleftleft, Ltoptop));
  maxDelta = max(maxDelta.xy, delta.zw);

  float finalDelta = max(maxDelta.x, maxDelta.y);
  edges.xy *= step(finalDelta, 2.0 * delta.xy);
  fragColor = vec4(edges, 0.0, 1.0);
}
`

/**
 * Pass 4b：SMAA Blending Weight Calculation（MIT 預計算 AreaTex + SearchTex）
 */
const FRAG_SMAA_WEIGHTS = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uEdgesTex;
uniform sampler2D uAreaTex;
uniform sampler2D uSearchTex;
uniform vec2 uTexSize;

const int MAX_SEARCH_STEPS = 16;
const float AREATEX_MAX_DISTANCE = 16.0;
const vec2 AREATEX_PIXEL_SIZE = vec2(1.0 / 160.0, 1.0 / 560.0);
const float AREATEX_SUBTEX_SIZE = 1.0 / 7.0;
const vec2 SEARCHTEX_SIZE = vec2(66.0, 33.0);
const vec2 SEARCHTEX_PACKED_SIZE = vec2(64.0, 16.0);

float searchLength(vec2 e, float offset) {
  vec2 scale = SEARCHTEX_SIZE * vec2(0.5, -1.0);
  vec2 bias = SEARCHTEX_SIZE * vec2(offset, 1.0);
  scale += vec2(-1.0, 1.0);
  bias += vec2(0.5, -0.5);
  scale *= 1.0 / SEARCHTEX_PACKED_SIZE;
  bias *= 1.0 / SEARCHTEX_PACKED_SIZE;
  return texture(uSearchTex, scale * e + bias).r;
}

float searchXLeft(vec2 texcoord, float end, vec2 px) {
  vec2 e = vec2(0.0, 1.0);
  for (int i = 0; i < MAX_SEARCH_STEPS; ++i) {
    if (!(texcoord.x > end && e.g > 0.8281 && e.r == 0.0)) break;
    e = texture(uEdgesTex, texcoord).rg;
    texcoord -= vec2(2.0, 0.0) * px;
  }
  float offset = -(255.0 / 127.0) * searchLength(e, 0.0) + 3.25;
  return texcoord.x + px.x * offset;
}

float searchXRight(vec2 texcoord, float end, vec2 px) {
  vec2 e = vec2(0.0, 1.0);
  for (int i = 0; i < MAX_SEARCH_STEPS; ++i) {
    if (!(texcoord.x < end && e.g > 0.8281 && e.r == 0.0)) break;
    e = texture(uEdgesTex, texcoord).rg;
    texcoord += vec2(2.0, 0.0) * px;
  }
  float offset = -(255.0 / 127.0) * searchLength(e, 0.5) + 3.25;
  return texcoord.x - px.x * offset;
}

float searchYUp(vec2 texcoord, float end, vec2 px) {
  vec2 e = vec2(1.0, 0.0);
  for (int i = 0; i < MAX_SEARCH_STEPS; ++i) {
    if (!(texcoord.y > end && e.r > 0.8281 && e.g == 0.0)) break;
    e = texture(uEdgesTex, texcoord).rg;
    texcoord -= vec2(0.0, 2.0) * px;
  }
  float offset = -(255.0 / 127.0) * searchLength(e.gr, 0.0) + 3.25;
  return texcoord.y + px.y * offset;
}

float searchYDown(vec2 texcoord, float end, vec2 px) {
  vec2 e = vec2(1.0, 0.0);
  for (int i = 0; i < MAX_SEARCH_STEPS; ++i) {
    if (!(texcoord.y < end && e.r > 0.8281 && e.g == 0.0)) break;
    e = texture(uEdgesTex, texcoord).rg;
    texcoord += vec2(0.0, 2.0) * px;
  }
  float offset = -(255.0 / 127.0) * searchLength(e.gr, 0.5) + 3.25;
  return texcoord.y - px.y * offset;
}

vec2 sampleArea(vec2 dist, float e1, float e2) {
  vec2 texcoord = vec2(AREATEX_MAX_DISTANCE) * round(4.0 * vec2(e1, e2)) + dist;
  texcoord = AREATEX_PIXEL_SIZE * texcoord + 0.5 * AREATEX_PIXEL_SIZE;
  return texture(uAreaTex, texcoord).rg;
}

void main() {
  vec2 px = 1.0 / max(uTexSize, vec2(1.0));
  vec4 weights = vec4(0.0);
  vec2 e = texture(uEdgesTex, vUv).rg;

  if (e.g > 0.0) {
    vec2 d;
    vec3 coords;
    coords.x = searchXLeft(vUv + vec2(-0.25, -0.125) * px, vUv.x - float(MAX_SEARCH_STEPS) * 2.0 * px.x, px);
    coords.y = vUv.y - 0.25 * px.y;
    d.x = coords.x;
    float e1 = texture(uEdgesTex, coords.xy).r;

    coords.z = searchXRight(vUv + vec2(1.25, -0.125) * px, vUv.x + float(MAX_SEARCH_STEPS) * 2.0 * px.x, px);
    d.y = coords.z;
    d = abs(round(uTexSize.x * (d - vUv.x)));
    vec2 sqrtD = sqrt(d);
    float e2 = texture(uEdgesTex, vec2(coords.z + px.x, coords.y)).r;
    weights.rg = sampleArea(sqrtD, e1, e2);
  }

  if (e.r > 0.0) {
    vec2 d;
    vec3 coords;
    coords.y = searchYUp(vUv + vec2(-0.125, -0.25) * px, vUv.y - float(MAX_SEARCH_STEPS) * 2.0 * px.y, px);
    coords.x = vUv.x - 0.25 * px.x;
    d.x = coords.y;
    float e1 = texture(uEdgesTex, coords.xy).g;

    coords.z = searchYDown(vUv + vec2(-0.125, 1.25) * px, vUv.y + float(MAX_SEARCH_STEPS) * 2.0 * px.y, px);
    d.y = coords.z;
    d = abs(round(uTexSize.y * (d - vUv.y)));
    vec2 sqrtD = sqrt(d);
    float e2 = texture(uEdgesTex, vec2(coords.x, coords.z + px.y)).g;
    weights.ba = sampleArea(sqrtD, e1, e2);
  }

  fragColor = weights;
}
`

/**
 * Pass 4c：SMAA Neighborhood Blending（子像素混合，保護細紋與字幕不糊）
 */
const FRAG_SMAA_BLEND = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uColorTex;
uniform sampler2D uBlendTex;
uniform vec2 uTexSize;

void main() {
  vec2 px = 1.0 / max(uTexSize, vec2(1.0));
  vec4 a;
  a.x = texture(uBlendTex, vUv + vec2(1.0, 0.0) * px).a;
  a.y = texture(uBlendTex, vUv + vec2(0.0, 1.0) * px).g;
  a.wz = texture(uBlendTex, vUv).xz;

  if (dot(a, vec4(1.0)) < 1e-5) {
    fragColor = texture(uColorTex, vUv);
    return;
  }

  bool h = max(a.x, a.z) > max(a.y, a.w);
  vec4 blendingOffset = vec4(0.0, a.y, 0.0, a.w);
  vec2 blendingWeight = a.yw;
  if (h) {
    blendingOffset = vec4(a.x, 0.0, a.z, 0.0);
    blendingWeight = a.xz;
  }
  blendingWeight /= max(dot(blendingWeight, vec2(1.0)), 1e-5);

  vec4 c1 = texture(uColorTex, vUv + blendingOffset.xy * px);
  vec4 c2 = texture(uColorTex, vUv - blendingOffset.zw * px);
  fragColor = blendingWeight.x * c1 + blendingWeight.y * c2;
}
`

/**
 * Pass 5 (Final)：電影微顆粒 + TPDF 輸出抖動（HdrColor.hlsli OutputDither）+ A/B 分屏輸出
 */
const FRAG_FINAL = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uEnhancedTex;
uniform sampler2D uOriginalTex;
uniform int uDither;
uniform float uGrain;
uniform float uGrainSeed;
uniform int uAbCompare;
uniform float uAbPos;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec3 tpdfDither(vec3 c, vec2 fragCoord) {
  float n1 = hash12(fragCoord);
  float n2 = hash12(fragCoord + vec2(47.3, 19.7));
  return clamp(c + vec3((n1 - n2) / 255.0), 0.0, 1.0);
}

vec3 applyFilmGrain(vec3 c, vec2 fragCoord, float strength, float seed) {
  float n1 = hash12(fragCoord + vec2(seed * 13.7, seed * 29.3));
  float n2 = hash12(fragCoord + vec2(seed * 41.1 + 19.3, seed * 7.9 + 53.7));
  float g = (n1 + n2 - 1.0);
  float y = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float midWeight = clamp(4.0 * y * (1.0 - y) * 0.85 + 0.15, 0.0, 1.0);
  return clamp(c + vec3(g * strength * 0.11 * midWeight), 0.0, 1.0);
}

void main() {
  vec2 uv = vec2(vUv.x, 1.0 - vUv.y);
  vec3 color;
  if (uAbCompare == 1 && vUv.x < uAbPos) {
    color = texture(uOriginalTex, uv).rgb;
  } else {
    color = texture(uEnhancedTex, uv).rgb;
    if (uGrain > 0.001) {
      color = applyFilmGrain(color, gl_FragCoord.xy, uGrain, uGrainSeed);
    }
    if (uDither == 1) {
      color = tpdfDither(color, gl_FragCoord.xy);
    }
  }
  fragColor = vec4(color, 1.0);
}
`

/* ---------- WebGL2 工具與 FBO / CNN 執行管理 ---------- */

interface FboTarget {
  fbo: WebGLFramebuffer
  tex: WebGLTexture
  w: number
  h: number
  isFloat: boolean
}

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type)
  if (!shader) return null
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    console.warn('[upscaler] shader 編譯失敗：', gl.getShaderInfoLog(shader))
    gl.deleteShader(shader)
    return null
  }
  return shader
}

function createProgram(gl: WebGL2RenderingContext, fragSource: string): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_FBO)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSource)
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs)
    if (fs) gl.deleteShader(fs)
    return null
  }
  const prog = gl.createProgram()
  if (!prog) {
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    return null
  }
  gl.attachShader(prog, vs)
  gl.attachShader(prog, fs)
  gl.linkProgram(prog)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    console.warn('[upscaler] program 連結失敗：', gl.getProgramInfoLog(prog))
    gl.deleteProgram(prog)
    return null
  }
  return prog
}

function createFbo(gl: WebGL2RenderingContext, w: number, h: number, isFloat: boolean): FboTarget | null {
  const tex = gl.createTexture()
  const fbo = gl.createFramebuffer()
  if (!tex || !fbo) {
    if (tex) gl.deleteTexture(tex)
    if (fbo) gl.deleteFramebuffer(fbo)
    return null
  }
  gl.bindTexture(gl.TEXTURE_2D, tex)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  if (isFloat) {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null)
  } else {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  return { fbo, tex, w, h, isFloat }
}

function ensureFbo(
  gl: WebGL2RenderingContext,
  current: FboTarget | null,
  w: number,
  h: number,
  isFloat = false
): FboTarget | null {
  const tw = Math.max(1, Math.round(w))
  const th = Math.max(1, Math.round(h))
  if (current && current.w === tw && current.h === th && current.isFloat === isFloat) return current
  if (current) {
    gl.deleteFramebuffer(current.fbo)
    gl.deleteTexture(current.tex)
  }
  return createFbo(gl, tw, th, isFloat)
}

function destroyFbo(gl: WebGL2RenderingContext, target: FboTarget | null): void {
  if (!target) return
  gl.deleteFramebuffer(target.fbo)
  gl.deleteTexture(target.tex)
}

interface CompiledCnnPass {
  def: CnnPassDef
  prog: WebGLProgram
}

/* ---------- 控制器 ---------- */

export interface UpscalerController {
  getState(): UpscaleState
  setPreset(id: Exclude<UpscalePresetId, 'custom'>): void
  updateParams(patch: Partial<UpscaleParams>): void
  updateInterp(patch: Partial<FpsInterpParams>): void
  getFpsStats(): FpsRuntimeStats
  setAbCompare(enabled: boolean): void
  setAbPosition(pos: number): void
  /** 僅重設畫質增強參數（不動動態補幀） */
  /** 擷取目前 WebGL2 畫質增強後的 PNG DataURL（未啟用 WebGL2 時回傳 null） */
  capturePngDataUrl(): string | null
  resetUpscale(): void
  /** 僅重設動態補幀參數（不動畫質增強） */
  resetInterp(): void
  reset(): void
  destroy(): void
}

interface AttachOptions {
  video: HTMLVideoElement
  initialState?: UpscaleState
  /** 直播源預設關閉補幀（仍可手動開啟，且不覆蓋點播偏好） */
  live?: boolean
  onStateChange?: (state: UpscaleState) => void
  onNotice?: (message: string) => void
  onCorsBlocked?: () => void
  onUnsupported?: () => void
}

type VideoWithRVFC = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: (now: DOMHighResTimeStamp, meta?: { mediaTime?: number }) => void) => number
  cancelVideoFrameCallback?: (handle: number) => void
}

export function attachUpscaler(opts: AttachOptions): UpscalerController {
  const video = opts.video as VideoWithRVFC
  const parent = video.parentElement
  const baseState = opts.initialState
    ? {
        ...opts.initialState,
        params: { ...opts.initialState.params },
        interp: { ...opts.initialState.interp }
      }
    : loadUpscaleState()
  // 直播模式預設關閉動態補幀，避免直播訊號不穩放大抖動
  let state: UpscaleState = opts.live
    ? { ...baseState, interp: { ...baseState.interp, mode: 'off' } }
    : baseState
  let destroyed = false
  let corsBlocked = false
  let unsupported = false
  let hasPrevFrame = false

  const fpsCtrl = new FpsDynamicController({
    onTierChange: (effective, _requested, degraded) => {
      const label = getFpsModeLabel(effective)
      opts.onNotice?.(
        degraded
          ? `動態補幀負載過高，已自動降級至「${label}」`
          : `GPU 餘裕恢復，動態補幀已自動回升至「${label}」`
      )
    }
  })
  fpsCtrl.setRequestedMode(state.interp.mode)

  const canvas = document.createElement('canvas')
  canvas.style.position = 'absolute'
  canvas.style.pointerEvents = 'none'
  canvas.style.display = 'none'
  // ArtPlayer 的 .art-video 是 z-index: 10，字幕是 20，控制列是 40+；
  // 畫布設在 12 才能蓋過原生 <video> 且不遮擋字幕與控制列。
  canvas.style.zIndex = '12'
  canvas.style.left = '0'
  canvas.style.top = '0'
  canvas.style.width = '100%'
  canvas.style.height = '100%'
  if (parent) parent.appendChild(canvas)

  // A/B 分屏拖曳線與標籤
  const splitLayer = document.createElement('div')
  splitLayer.style.position = 'absolute'
  splitLayer.style.display = 'none'
  splitLayer.style.zIndex = '15'
  splitLayer.style.pointerEvents = 'none'

  const splitLine = document.createElement('div')
  splitLine.style.position = 'absolute'
  splitLine.style.top = '0'
  splitLine.style.bottom = '0'
  splitLine.style.width = '2px'
  splitLine.style.marginLeft = '-1px'
  splitLine.style.background = 'rgba(255, 255, 255, 0.92)'
  splitLine.style.boxShadow = '0 0 8px rgba(0, 0, 0, 0.55)'
  splitLine.style.pointerEvents = 'auto'
  splitLine.style.cursor = 'ew-resize'

  const splitHandle = document.createElement('div')
  splitHandle.style.position = 'absolute'
  splitHandle.style.top = '50%'
  splitHandle.style.left = '50%'
  splitHandle.style.transform = 'translate(-50%, -50%)'
  splitHandle.style.width = '28px'
  splitHandle.style.height = '28px'
  splitHandle.style.borderRadius = '999px'
  splitHandle.style.background = 'rgba(15, 23, 42, 0.82)'
  splitHandle.style.border = '1.5px solid rgba(255, 255, 255, 0.92)'
  splitHandle.style.boxShadow = '0 2px 10px rgba(0, 0, 0, 0.45)'
  splitHandle.style.display = 'flex'
  splitHandle.style.alignItems = 'center'
  splitHandle.style.justifyContent = 'center'
  splitHandle.style.color = '#fff'
  splitHandle.style.fontSize = '11px'
  splitHandle.style.fontWeight = '700'
  splitHandle.style.userSelect = 'none'
  splitHandle.textContent = '⇄'
  splitLine.appendChild(splitHandle)

  const makeTag = (text: string, side: 'left' | 'right'): HTMLDivElement => {
    const tag = document.createElement('div')
    tag.textContent = text
    tag.style.position = 'absolute'
    tag.style.top = '12px'
    tag.style[side] = '14px'
    tag.style.padding = '3px 9px'
    tag.style.borderRadius = '999px'
    tag.style.background = 'rgba(15, 23, 42, 0.68)'
    tag.style.backdropFilter = 'blur(6px)'
    tag.style.border = '1px solid rgba(255, 255, 255, 0.18)'
    tag.style.color = '#fff'
    tag.style.fontSize = '11.5px'
    tag.style.fontWeight = '600'
    tag.style.pointerEvents = 'none'
    return tag
  }
  const leftTag = makeTag('原圖', 'left')
  const rightTag = makeTag('增強', 'right')
  splitLayer.appendChild(splitLine)
  splitLayer.appendChild(leftTag)
  splitLayer.appendChild(rightTag)
  if (parent) parent.appendChild(splitLayer)

  // 右上角雙獨立狀態標籤（參考 NVIDIA RTX Overlay 低亮度半透明風格，看片不刺眼）
  const badgeBar = document.createElement('div')
  badgeBar.style.position = 'absolute'
  badgeBar.style.top = '10px'
  badgeBar.style.right = '12px'
  badgeBar.style.zIndex = '25'
  badgeBar.style.pointerEvents = 'none'
  badgeBar.style.display = 'none'
  badgeBar.style.alignItems = 'center'
  badgeBar.style.gap = '5px'
  badgeBar.style.opacity = '0.78'

  const makePill = (dotColor: string): { pill: HTMLDivElement; text: HTMLSpanElement } => {
    const pill = document.createElement('div')
    pill.style.display = 'none'
    pill.style.alignItems = 'center'
    pill.style.gap = '5px'
    pill.style.padding = '2px 7px'
    pill.style.borderRadius = '4px'
    pill.style.background = 'rgba(0, 0, 0, 0.42)'
    pill.style.backdropFilter = 'blur(4px)'
    pill.style.color = 'rgba(226, 232, 240, 0.78)'
    pill.style.fontSize = '10.5px'
    pill.style.fontWeight = '500'
    pill.style.letterSpacing = '0.03em'
    pill.style.lineHeight = '1.35'
    pill.style.fontVariantNumeric = 'tabular-nums'
    pill.style.border = '1px solid rgba(255, 255, 255, 0.08)'
    const d = document.createElement('span')
    d.style.width = '5px'
    d.style.height = '5px'
    d.style.borderRadius = '999px'
    d.style.background = dotColor
    d.style.opacity = '0.85'
    const text = document.createElement('span')
    pill.appendChild(d)
    pill.appendChild(text)
    return { pill, text }
  }

  const upscaleBadge = makePill('#76B900')
  const interpBadge = makePill('#76B900')
  badgeBar.appendChild(upscaleBadge.pill)
  badgeBar.appendChild(interpBadge.pill)
  if (parent) parent.appendChild(badgeBar)

  let draggingSplit = false
  const onSplitPointerDown = (e: PointerEvent): void => {
    e.stopPropagation()
    e.preventDefault()
    draggingSplit = true
    splitLine.setPointerCapture?.(e.pointerId)
  }
  const onSplitPointerMove = (e: PointerEvent): void => {
    if (!draggingSplit) return
    e.stopPropagation()
    const rect = splitLayer.getBoundingClientRect()
    if (rect.width <= 0) return
    setAbPosition(Math.min(0.95, Math.max(0.05, (e.clientX - rect.left) / rect.width)))
  }
  const onSplitPointerUp = (e: PointerEvent): void => {
    if (!draggingSplit) return
    draggingSplit = false
    splitLine.releasePointerCapture?.(e.pointerId)
  }
  splitLine.addEventListener('pointerdown', onSplitPointerDown)
  window.addEventListener('pointermove', onSplitPointerMove)
  window.addEventListener('pointerup', onSplitPointerUp)

  // 即時輸出 FPS 統計（每 450ms 更新一次右上角標籤，避免頻繁 DOM 寫入）
  let fpsFrameCount = 0
  let fpsWindowStart = 0
  let measuredOutFps = 0
  let lowFpsStreak = 0
  let perfWarnedForScaler: ScalerAlgorithm | '' = ''

  function resetFpsMeter(): void {
    fpsFrameCount = 0
    fpsWindowStart = 0
    measuredOutFps = 0
    lowFpsStreak = 0
  }

  function recordPresentedFrame(nowMs: number): void {
    if (video.paused || video.ended) {
      if (measuredOutFps !== 0) {
        resetFpsMeter()
        updateOverlays()
      }
      return
    }
    if (fpsWindowStart === 0) {
      fpsWindowStart = nowMs
      fpsFrameCount = 1
      return
    }
    fpsFrameCount++
    const elapsed = nowMs - fpsWindowStart
    if (elapsed >= 450) {
      const nextFps = Math.round((fpsFrameCount * 1000) / elapsed)
      fpsWindowStart = nowMs
      fpsFrameCount = 0
      if (nextFps !== measuredOutFps) {
        measuredOutFps = nextFps
        updateOverlays()
      }
      // 畫質效能警示（僅提示、不自動降檔）：高階超分連續 ~4.5 秒低於 18fps 時輕量提醒
      const heavyScaler =
        state.params.scaler === 'artcnn_c4f32' || state.params.scaler === 'anime4k_artcnn'
      if (heavyScaler && video.readyState >= 3 && nextFps > 0 && nextFps < 18) {
        lowFpsStreak++
        if (lowFpsStreak >= 10 && perfWarnedForScaler !== state.params.scaler) {
          perfWarnedForScaler = state.params.scaler
          opts.onNotice?.(
            `目前畫質負載較高（約 ${nextFps} FPS），如感覺掉幀可於畫質面板改用 ArtCNN C4F16`
          )
        }
      } else {
        lowFpsStreak = 0
      }
    }
  }

  function updateOverlays(): void {
    if (destroyed) {
      badgeBar.style.display = 'none'
      splitLayer.style.display = 'none'
      return
    }
    if (isRtxPassthrough(state.params)) {
      // RTX VSR 依賴 Chromium DirectComposition 硬體覆蓋層（Hardware Overlay）：
      // 不能在 <video> 上方疊加帶 backdrop-filter 的元素，否則會迫使瀏覽器退回軟體合成導致 VSR 不觸發。
      splitLayer.style.display = 'none'
      badgeBar.style.display = 'none'
      return
    }
    const upscaleOn = !corsBlocked && isWebglActive(state.params)
    const interpOn = !corsBlocked && state.interp.mode !== 'off'
    if (!upscaleOn && !interpOn) {
      badgeBar.style.display = 'none'
      splitLayer.style.display = 'none'
      return
    }

    const { label: upscaleLabel } = getPresetDisplayLabel(state.presetId)

    if (state.abCompare) {
      badgeBar.style.display = 'none'
      splitLayer.style.display = 'block'
      splitLine.style.left = `${(state.abPosition * 100).toFixed(2)}%`
      rightTag.textContent = upscaleOn ? upscaleLabel : getFpsModeLabel(fpsCtrl.getEffectiveMode())
      return
    }

    splitLayer.style.display = 'none'
    badgeBar.style.display = 'inline-flex'

    if (upscaleOn) {
      const fpsTail = !interpOn && measuredOutFps > 0 ? ` · ${measuredOutFps} FPS` : ''
      upscaleBadge.text.textContent = `${upscaleLabel}${fpsTail}`
      upscaleBadge.pill.style.display = 'inline-flex'
    } else {
      upscaleBadge.pill.style.display = 'none'
    }

    if (interpOn) {
      const modeName = getFpsModeLabel(fpsCtrl.getEffectiveMode())
      let fpsPart = ''
      if (measuredOutFps > 0) {
        const nat = Math.round(fpsCtrl.getSnappedNativeFps())
        fpsPart = measuredOutFps > nat + 2 ? ` · ${nat}→${measuredOutFps} FPS` : ` · ${measuredOutFps} FPS`
      }
      interpBadge.text.textContent = `${modeName}${fpsPart}`
      interpBadge.pill.style.display = 'inline-flex'
    } else {
      interpBadge.pill.style.display = 'none'
    }
  }

  let gl: WebGL2RenderingContext | null = null
  let floatFboSupported = false
  let vao: WebGLVertexArrayObject | null = null
  let posBuf: WebGLBuffer | null = null
  let uvBuf: WebGLBuffer | null = null
  let srcTex: WebGLTexture | null = null
  let smaaAreaTex: WebGLTexture | null = null
  let smaaSearchTex: WebGLTexture | null = null

  let fboSrcPing: FboTarget | null = null
  let fboTempCurr: FboTarget | null = null
  let fboTempPrev: FboTarget | null = null
  let fboDeband: FboTarget | null = null
  let fboLuma: FboTarget | null = null
  let fboHiLuma: FboTarget | null = null
  let fboOutA: FboTarget | null = null
  let fboOutB: FboTarget | null = null
  let fboLowA: FboTarget | null = null
  let fboLowB: FboTarget | null = null
  let fboSmaaEdges: FboTarget | null = null
  let fboSmaaWeights: FboTarget | null = null
  let frameSeed = 0

  // 動態補 FPS 專用雙幀緩衝與光流／AI 貼圖
  let fboInterpPrev: FboTarget | null = null
  let fboInterpCurr: FboTarget | null = null
  let fboFlowPrev: FboTarget | null = null
  let fboFlowCurr: FboTarget | null = null
  let fboFlowRaw: FboTarget | null = null
  let fboFlowSmooth: FboTarget | null = null
  let fboAiDown: FboTarget | null = null
  let aiMidTex: WebGLTexture | null = null
  let aiFlowTex: WebGLTexture | null = null

  let hasInterpPrev = false
  let hasWebglFlow = false
  let hasAiMid = false
  let hasAiFlow = false
  let aiFlowMaxDispX = 0.125
  let aiFlowMaxDispY = 0.125
  let aiSeq = 0
  let aiInFlight = false
  let aiErrorNotified = false
  let prevSmallRgba: Uint8Array | null = null
  let prevSmallW = 0
  let prevSmallH = 0

  // CNN 具名中間張量 FBO 池
  const cnnFbos = new Map<string, FboTarget>()
  let fsrcnnxCompiled: CompiledCnnPass[] | null = null
  let anime4kCompiled: CompiledCnnPass[] | null = null
  let artcnn16Compiled: CompiledCnnPass[] | null = null
  let artcnn32Compiled: CompiledCnnPass[] | null = null
  let artcnn16Compiling = false
  let artcnn32Compiling = false

  const programs: Partial<
    Record<
      | 'denoise'
      | 'temporal'
      | 'deband'
      | 'extractLuma'
      | 'mergeLuma'
      | 'rcas'
      | 'detailReduce'
      | 'detailBlur'
      | 'detailGrade'
      | 'smaaEdges'
      | 'smaaWeights'
      | 'smaaBlend'
      | 'final'
      | 'copyResize'
      | 'webglFlow'
      | 'flowSmooth'
      | 'interpFinal',
      WebGLProgram
    >
  > = {}

  function initGL(): boolean {
    if (gl) return true
    if (unsupported) return false
    const ctx = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance'
    })
    if (!ctx) {
      unsupported = true
      opts.onUnsupported?.()
      return false
    }
    gl = ctx
    floatFboSupported = Boolean(
      gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float')
    )
    gl.getExtension('OES_texture_half_float_linear')
    gl.getExtension('OES_texture_float_linear')

    programs.denoise = createProgram(gl, FRAG_DENOISE) ?? undefined
    programs.temporal = createProgram(gl, FRAG_TEMPORAL) ?? undefined
    programs.deband = createProgram(gl, FRAG_DEBAND) ?? undefined
    programs.extractLuma = createProgram(gl, FRAG_EXTRACT_LUMA) ?? undefined
    programs.mergeLuma = createProgram(gl, FRAG_MERGE_LUMA) ?? undefined
    programs.rcas = createProgram(gl, FRAG_RCAS) ?? undefined
    programs.detailReduce = createProgram(gl, FRAG_DETAIL_REDUCE) ?? undefined
    programs.detailBlur = createProgram(gl, FRAG_DETAIL_BLUR) ?? undefined
    programs.detailGrade = createProgram(gl, FRAG_DETAIL_GRADE_OKLAB) ?? undefined
    programs.smaaEdges = createProgram(gl, FRAG_SMAA_EDGES) ?? undefined
    programs.smaaWeights = createProgram(gl, FRAG_SMAA_WEIGHTS) ?? undefined
    programs.smaaBlend = createProgram(gl, FRAG_SMAA_BLEND) ?? undefined
    programs.final = createProgram(gl, FRAG_FINAL) ?? undefined
    programs.copyResize = createProgram(gl, FRAG_COPY_RESIZE) ?? undefined
    programs.webglFlow = createProgram(gl, FRAG_WEBGL_FLOW) ?? undefined
    programs.flowSmooth = createProgram(gl, FRAG_FLOW_SMOOTH) ?? undefined
    programs.interpFinal = createProgram(gl, FRAG_INTERP_FINAL) ?? undefined

    if (!programs.final) {
      unsupported = true
      opts.onUnsupported?.()
      return false
    }

    vao = gl.createVertexArray()
    gl.bindVertexArray(vao)
    posBuf = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)

    uvBuf = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0)
    gl.bindVertexArray(null)

    srcTex = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, srcTex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)

    const createLinearTex = (): WebGLTexture | null => {
      if (!gl) return null
      const t = gl.createTexture()
      if (!t) return null
      gl.bindTexture(gl.TEXTURE_2D, t)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
      return t
    }
    aiMidTex = createLinearTex()
    aiFlowTex = createLinearTex()

    return true
  }

  /** 延遲上傳 SMAA LUT 查表紋理（僅在啟用 SMAA 時動態載入 smaaLut 模組） */
  function ensureSmaaTextures(): boolean {
    if (!gl) return false
    if (smaaAreaTex && smaaSearchTex) return true
    const mod = loadSmaaModuleAsync(() => {
      if (!destroyed && isWebglActive(state.params, state.interp)) renderFrame()
    })
    if (!mod) return false

    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    smaaAreaTex = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, smaaAreaTex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RG8,
      mod.SMAA_AREA_W,
      mod.SMAA_AREA_H,
      0,
      gl.RG,
      gl.UNSIGNED_BYTE,
      mod.getSmaaAreaBytes()
    )

    smaaSearchTex = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, smaaSearchTex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.R8,
      mod.SMAA_SEARCH_W,
      mod.SMAA_SEARCH_H,
      0,
      gl.RED,
      gl.UNSIGNED_BYTE,
      mod.getSmaaSearchBytes()
    )
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4)
    return Boolean(smaaAreaTex && smaaSearchTex)
  }

  /** 分幀非同步編譯大型 ArtCNN 著色器，避免切換畫質時主執行緒凍結數秒 */
  function startIncrementalArtCnnCompile(kind: 'artcnn_c4f16' | 'artcnn_c4f32', defs: CnnPassDef[]): void {
    if (!gl || destroyed) return
    if (kind === 'artcnn_c4f16') {
      if (artcnn16Compiled || artcnn16Compiling) return
      artcnn16Compiling = true
    } else {
      if (artcnn32Compiled || artcnn32Compiling) return
      artcnn32Compiling = true
      opts.onNotice?.('正在背景編譯 ArtCNN C4F32 高階模型（首次約需 5–7 秒，期間先以細節增強播放）…')
    }
    const list: CompiledCnnPass[] = []
    let idx = 0
    const step = (): void => {
      if (destroyed || !gl) {
        for (const c of list) gl?.deleteProgram(c.prog)
        if (kind === 'artcnn_c4f16') artcnn16Compiling = false
        else artcnn32Compiling = false
        return
      }
      const def = defs[idx]
      const prog = createProgram(gl, def.frag)
      if (!prog) {
        for (const c of list) gl.deleteProgram(c.prog)
        if (kind === 'artcnn_c4f16') artcnn16Compiling = false
        else artcnn32Compiling = false
        return
      }
      list.push({ def, prog })
      idx++
      if (idx < defs.length) {
        window.setTimeout(step, 16)
      } else {
        if (kind === 'artcnn_c4f16') {
          artcnn16Compiled = list
          artcnn16Compiling = false
        } else {
          artcnn32Compiled = list
          artcnn32Compiling = false
          opts.onNotice?.('ArtCNN C4F32 高階超分模型已就緒')
        }
        if (!destroyed && isWebglActive(state.params, state.interp)) renderFrame()
      }
    }
    window.setTimeout(step, 0)
  }

  /** 延遲編譯 CNN 著色器，避免未啟用時拖慢首幀啟動 */
  function ensureCnnCompiled(
    kind: 'fsrcnnx' | 'anime4k_cnn' | 'artcnn_c4f16' | 'artcnn_c4f32'
  ): CompiledCnnPass[] | null {
    if (!gl) return null
    if (kind === 'artcnn_c4f16' || kind === 'artcnn_c4f32') {
      const artMod = loadArtCnnModuleAsync(() => {
        if (!destroyed && isWebglActive(state.params, state.interp)) renderFrame()
      })
      if (!artMod) return null
      if (kind === 'artcnn_c4f16') {
        if (artcnn16Compiled) return artcnn16Compiled
        startIncrementalArtCnnCompile('artcnn_c4f16', artMod.ARTCNN_C4F16_PASSES)
        return null
      } else {
        if (artcnn32Compiled) return artcnn32Compiled
        startIncrementalArtCnnCompile('artcnn_c4f32', artMod.ARTCNN_C4F32_PASSES)
        return null
      }
    }

    const mod = loadCnnModuleAsync(() => {
      if (!destroyed && isWebglActive(state.params, state.interp)) renderFrame()
    })
    if (!mod) return null
    if (kind === 'fsrcnnx') {
      if (fsrcnnxCompiled) return fsrcnnxCompiled
      const list: CompiledCnnPass[] = []
      for (const def of mod.FSRCNNX_PASSES) {
        const prog = createProgram(gl, def.frag)
        if (!prog) return null
        list.push({ def, prog })
      }
      fsrcnnxCompiled = list
      return list
    } else {
      if (anime4kCompiled) return anime4kCompiled
      const list: CompiledCnnPass[] = []
      for (const def of mod.ANIME4K_CNN_PASSES) {
        const prog = createProgram(gl, def.frag)
        if (!prog) return null
        list.push({ def, prog })
      }
      anime4kCompiled = list
      return list
    }
  }

  function getOrCreateCnnFbo(key: string, w: number, h: number): FboTarget | null {
    if (!gl) return null
    const existing = cnnFbos.get(key) ?? null
    const next = ensureFbo(gl, existing, w, h, floatFboSupported)
    if (next) cnnFbos.set(key, next)
    return next
  }

  function bindProgram(prog: WebGLProgram): void {
    if (!gl || !vao) return
    gl.useProgram(prog)
    gl.bindVertexArray(vao)
    const aPos = gl.getAttribLocation(prog, 'aPos')
    const aUv = gl.getAttribLocation(prog, 'aUv')
    if (aPos >= 0 && posBuf) {
      gl.bindBuffer(gl.ARRAY_BUFFER, posBuf)
      gl.enableVertexAttribArray(aPos)
      gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0)
    }
    if (aUv >= 0 && uvBuf) {
      gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf)
      gl.enableVertexAttribArray(aUv)
      gl.vertexAttribPointer(aUv, 2, gl.FLOAT, false, 0, 0)
    }
  }

  function bindTex(unit: number, tex: WebGLTexture, uniform: WebGLUniformLocation | null): void {
    if (!gl) return
    gl.activeTexture(gl.TEXTURE0 + unit)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    if (uniform) gl.uniform1i(uniform, unit)
  }

  /** 執行多 Pass CNN 圖（自動避免讀寫同一張 FBO 造成 feedback loop） */
  function runCnnGraph(
    passes: CompiledCnnPass[],
    inputName: string,
    inputTex: WebGLTexture,
    baseW: number,
    baseH: number,
    finalTarget: FboTarget
  ): FboTarget | null {
    if (!gl) return null
    const slots = new Map<string, { tex: WebGLTexture; w: number; h: number }>()
    slots.set(inputName, { tex: inputTex, w: baseW, h: baseH })

    for (let i = 0; i < passes.length; i++) {
      const { def, prog } = passes[i]
      const isLast = i === passes.length - 1
      const tw = Math.round(baseW * (def.scaleX ?? def.scale))
      const th = Math.round(baseH * (def.scaleY ?? def.scale))

      let dst: FboTarget | null
      if (isLast) {
        dst = finalTarget
      } else {
        // 若目標槽位名稱與本次輸入重名，用獨立 key 避免 feedback loop
        const slotKey = def.binds.includes(def.save) ? `${def.save}__pass${i}` : def.save
        dst = getOrCreateCnnFbo(slotKey, tw, th)
      }
      if (!dst) return null

      gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo)
      gl.viewport(0, 0, dst.w, dst.h)
      bindProgram(prog)

      for (let bIdx = 0; bIdx < def.binds.length; bIdx++) {
        const bName = def.binds[bIdx]
        const src = slots.get(bName)
        if (!src) continue
        bindTex(bIdx, src.tex, gl.getUniformLocation(prog, `u_${bName}`))
        gl.uniform2f(gl.getUniformLocation(prog, `u_${bName}_size`), src.w, src.h)
      }

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      slots.set(def.save, { tex: dst.tex, w: dst.w, h: dst.h })
    }
    return finalTarget
  }

  function syncCanvasSize(): boolean {
    if (!parent) return false
    const pRect = parent.getBoundingClientRect()
    const vRect = video.getBoundingClientRect()
    const w = Math.max(1, Math.round(vRect.width))
    const h = Math.max(1, Math.round(vRect.height))
    const dpr = Math.min(window.devicePixelRatio || 1, 2)

    const vw = video.videoWidth
    const vh = video.videoHeight
    if (!vw || !vh) return false

    const videoRatio = vw / vh
    const boxRatio = w / h
    let renderW = w
    let renderH = h
    if (videoRatio > boxRatio) renderH = w / videoRatio
    else renderW = h * videoRatio

    const offsetX = Math.round((w - renderW) / 2)
    const offsetY = Math.round((h - renderH) / 2)
    const cssW = Math.max(1, Math.round(renderW))
    const cssH = Math.max(1, Math.round(renderH))

    const left = Math.round(vRect.left - pRect.left) + offsetX
    const top = Math.round(vRect.top - pRect.top) + offsetY
    const stylePos = { left: `${left}px`, top: `${top}px`, width: `${cssW}px`, height: `${cssH}px` }
    Object.assign(canvas.style, stylePos)
    Object.assign(splitLayer.style, stylePos)

    const targetW = Math.max(1, Math.round(cssW * dpr))
    const targetH = Math.max(1, Math.round(cssH * dpr))
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW
      canvas.height = targetH
    }
    return true
  }

  function renderFrame(meta?: { mediaTime?: number }): void {
    const p = state.params
    const interpEnabled = state.interp.mode !== 'off' && !isRtxPassthrough(p)
    if (destroyed || corsBlocked || !isWebglActive(p, state.interp)) return
    if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return
    if (!initGL() || !gl || !srcTex || !programs.final) return
    if (!syncCanvasSize()) return

    const nowMs = performance.now()
    const vw = video.videoWidth
    const vh = video.videoHeight
    const ow = canvas.width
    const oh = canvas.height

    if (interpEnabled) {
      const mTime = typeof meta?.mediaTime === 'number' ? meta.mediaTime : video.currentTime
      fpsCtrl.onNativeVideoFrame(mTime, nowMs)
    }

    try {
      gl.bindTexture(gl.TEXTURE_2D, srcTex)
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video)
    } catch {
      corsBlocked = true
      canvas.style.display = 'none'
      video.style.opacity = ''
      updateOverlays()
      stopLoop()
      opts.onCorsBlocked?.()
      return
    }

    let curTex: WebGLTexture = srcTex
    let curW = vw
    let curH = vh

    // --- Pass 1a: Bilateral Mean 空間雙邊降噪（支援時自動走 16-bit 浮點精度） ---
    if (p.denoise > 0 && programs.denoise) {
      fboSrcPing = ensureFbo(gl, fboSrcPing, vw, vh, floatFboSupported)
      if (fboSrcPing) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, fboSrcPing.fbo)
        gl.viewport(0, 0, vw, vh)
        bindProgram(programs.denoise)
        bindTex(0, curTex, gl.getUniformLocation(programs.denoise, 'uTex'))
        gl.uniform2f(gl.getUniformLocation(programs.denoise, 'uTexSize'), vw, vh)
        gl.uniform1f(gl.getUniformLocation(programs.denoise, 'uStrength'), p.denoise / 100)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        curTex = fboSrcPing.tex
      }
    }

    // --- Pass 1b: 時域防閃爍（上一幀 FBO EMA + 3×3 鄰域防鬼影鉗位） ---
    if (p.temporalDenoise && programs.temporal) {
      const prevChanged = !fboTempPrev || fboTempPrev.w !== vw || fboTempPrev.h !== vh
      if (prevChanged) hasPrevFrame = false
      fboTempCurr = ensureFbo(gl, fboTempCurr, vw, vh, floatFboSupported)
      fboTempPrev = ensureFbo(gl, fboTempPrev, vw, vh, floatFboSupported)
      if (fboTempCurr && fboTempPrev) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, fboTempCurr.fbo)
        gl.viewport(0, 0, vw, vh)
        bindProgram(programs.temporal)
        bindTex(0, curTex, gl.getUniformLocation(programs.temporal, 'uCurrTex'))
        bindTex(1, fboTempPrev.tex, gl.getUniformLocation(programs.temporal, 'uPrevTex'))
        gl.uniform2f(gl.getUniformLocation(programs.temporal, 'uTexSize'), vw, vh)
        gl.uniform1i(gl.getUniformLocation(programs.temporal, 'uHasPrev'), hasPrevFrame ? 1 : 0)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        curTex = fboTempCurr.tex
        // 交換歷史幀指標
        const tmp = fboTempPrev
        fboTempPrev = fboTempCurr
        fboTempCurr = tmp
        hasPrevFrame = true
      }
    } else {
      hasPrevFrame = false
    }

    frameSeed = (frameSeed + 1) % 4096

    // --- Pass 1c: mpv 級 Deband 去色帶斷層 ＋ Edge-Aware Deringing 去蚊式雜訊 ---
    if ((p.deband > 0 || p.dering > 0) && programs.deband) {
      fboDeband = ensureFbo(gl, fboDeband, vw, vh, floatFboSupported)
      if (fboDeband) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, fboDeband.fbo)
        gl.viewport(0, 0, vw, vh)
        bindProgram(programs.deband)
        bindTex(0, curTex, gl.getUniformLocation(programs.deband, 'uTex'))
        gl.uniform2f(gl.getUniformLocation(programs.deband, 'uTexSize'), vw, vh)
        gl.uniform1f(gl.getUniformLocation(programs.deband, 'uStrength'), p.deband / 100)
        gl.uniform1f(gl.getUniformLocation(programs.deband, 'uDering'), p.dering / 100)
        gl.uniform1f(gl.getUniformLocation(programs.deband, 'uSeed'), frameSeed)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        curTex = fboDeband.tex
      }
    }

    // 準備輸出解析度 ping-pong FBO（自動啟用 RGBA16F 16-bit 浮點精度消除多 Pass 量化斷層）
    fboOutA = ensureFbo(gl, fboOutA, ow, oh, floatFboSupported)
    fboOutB = ensureFbo(gl, fboOutB, ow, oh, floatFboSupported)
    if (!fboOutA || !fboOutB) return

    let outWrite: FboTarget = fboOutA
    let outRead: FboTarget = fboOutB
    const swapOut = (): void => {
      curTex = outWrite.tex
      curW = outWrite.w
      curH = outWrite.h
      const tmp = outWrite
      outWrite = outRead
      outRead = tmp
    }

    // --- Pass 2: 真正 AI CNN 超解析度（ArtCNN C4F16/C4F32 / FSRCNNX / Anime4K / 雙階段動畫） ---
    let chromaMerged = false
    if (p.scaler === 'anime4k_artcnn') {
      // 階段一：Anime4K Restore CNN (M) 消除動畫壓縮模糊與重建乾淨線條（安全上限 1280 寬保 60fps）
      const a4kCompiled = ensureCnnCompiled('anime4k_cnn')
      const cnnScale = vw > 1280 ? 1280 / vw : 1
      const cw = Math.max(16, Math.round(vw * cnnScale))
      const ch = Math.max(16, Math.round(vh * cnnScale))
      if (a4kCompiled) {
        const dst = getOrCreateCnnFbo('__a4k_out__', cw, ch)
        if (dst) {
          const restored = runCnnGraph(a4kCompiled, 'MAIN', curTex, cw, ch, dst)
          if (restored) {
            curTex = restored.tex
            curW = restored.w
            curH = restored.h
          }
        }
      }
      // 階段二：串聯 ArtCNN C4F16 執行 2× 銳利亮度超分＋抗振鈴縮放＋亮度導向色度重建
      if (programs.extractLuma && programs.mergeLuma) {
        const artCompiled = ensureCnnCompiled('artcnn_c4f16')
        fboLuma = ensureFbo(gl, fboLuma, curW, curH, floatFboSupported)
        fboHiLuma = ensureFbo(gl, fboHiLuma, curW * 2, curH * 2, floatFboSupported)
        if (artCompiled && fboLuma && fboHiLuma) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, fboLuma.fbo)
          gl.viewport(0, 0, curW, curH)
          bindProgram(programs.extractLuma)
          bindTex(0, curTex, gl.getUniformLocation(programs.extractLuma, 'uTex'))
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

          const hi = runCnnGraph(artCompiled, 'LUMA', fboLuma.tex, curW, curH, fboHiLuma)
          if (hi) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, outWrite.fbo)
            gl.viewport(0, 0, ow, oh)
            bindProgram(programs.mergeLuma)
            bindTex(0, curTex, gl.getUniformLocation(programs.mergeLuma, 'uColorTex'))
            bindTex(1, hi.tex, gl.getUniformLocation(programs.mergeLuma, 'uHiLumaTex'))
            gl.uniform2f(gl.getUniformLocation(programs.mergeLuma, 'uColorSize'), curW, curH)
            gl.uniform2f(gl.getUniformLocation(programs.mergeLuma, 'uHiLumaSize'), hi.w, hi.h)
            gl.uniform1i(gl.getUniformLocation(programs.mergeLuma, 'uChromaGuided'), p.chromaUpscale ? 1 : 0)
            gl.uniform1i(gl.getUniformLocation(programs.mergeLuma, 'uAntiRinging'), p.antiRinging ? 1 : 0)
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
            swapOut()
            chromaMerged = true
          }
        }
      }
    } else if (
      (p.scaler === 'artcnn_c4f16' || p.scaler === 'artcnn_c4f32' || p.scaler === 'fsrcnnx') &&
      programs.extractLuma &&
      programs.mergeLuma
    ) {
      const compiled = ensureCnnCompiled(p.scaler)
      // ArtCNN C4F32 32 通道運算量較大，安全上限 1280 寬；其餘上限 1920 寬以確保高幀率流暢
      const maxCnnW = p.scaler === 'artcnn_c4f32' ? 1280 : 1920
      const cnnScale = vw > maxCnnW ? maxCnnW / vw : 1
      const cw = Math.max(16, Math.round(vw * cnnScale))
      const ch = Math.max(16, Math.round(vh * cnnScale))
      fboLuma = ensureFbo(gl, fboLuma, cw, ch, floatFboSupported)
      fboHiLuma = ensureFbo(gl, fboHiLuma, cw * 2, ch * 2, floatFboSupported)

      if (compiled && fboLuma && fboHiLuma) {
        // 2a: 抽亮度
        gl.bindFramebuffer(gl.FRAMEBUFFER, fboLuma.fbo)
        gl.viewport(0, 0, cw, ch)
        bindProgram(programs.extractLuma)
        bindTex(0, curTex, gl.getUniformLocation(programs.extractLuma, 'uTex'))
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

        // 2b: CNN 2× 神經網路推論
        const hi = runCnnGraph(compiled, 'LUMA', fboLuma.tex, cw, ch, fboHiLuma)
        if (hi) {
          // 2c: 2× 高解析度亮度與色度合併（支援 Catmull-Rom 抗振鈴縮放＋亮度導向色度重建）
          gl.bindFramebuffer(gl.FRAMEBUFFER, outWrite.fbo)
          gl.viewport(0, 0, ow, oh)
          bindProgram(programs.mergeLuma)
          bindTex(0, curTex, gl.getUniformLocation(programs.mergeLuma, 'uColorTex'))
          bindTex(1, hi.tex, gl.getUniformLocation(programs.mergeLuma, 'uHiLumaTex'))
          gl.uniform2f(gl.getUniformLocation(programs.mergeLuma, 'uColorSize'), curW, curH)
          gl.uniform2f(gl.getUniformLocation(programs.mergeLuma, 'uHiLumaSize'), hi.w, hi.h)
          gl.uniform1i(gl.getUniformLocation(programs.mergeLuma, 'uChromaGuided'), p.chromaUpscale ? 1 : 0)
          gl.uniform1i(gl.getUniformLocation(programs.mergeLuma, 'uAntiRinging'), p.antiRinging ? 1 : 0)
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
          swapOut()
          chromaMerged = true
        }
      }
    } else if (p.scaler === 'anime4k_cnn') {
      const compiled = ensureCnnCompiled('anime4k_cnn')
      const cnnScale = vw > 1920 ? 1920 / vw : 1
      const cw = Math.max(16, Math.round(vw * cnnScale))
      const ch = Math.max(16, Math.round(vh * cnnScale))
      if (compiled) {
        const dst = getOrCreateCnnFbo('__a4k_out__', cw, ch)
        if (dst) {
          const restored = runCnnGraph(compiled, 'MAIN', curTex, cw, ch, dst)
          if (restored) {
            curTex = restored.tex
            curW = restored.w
            curH = restored.h
          }
        }
      }
    }

    // 若啟用色度邊緣重建但未使用 2× Luma CNN（如 Anime4K 單階段或僅開啟色度重建），以當前亮度引導色度收斂
    if (p.chromaUpscale && !chromaMerged && programs.extractLuma && programs.mergeLuma) {
      fboLuma = ensureFbo(gl, fboLuma, curW, curH, floatFboSupported)
      if (fboLuma) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, fboLuma.fbo)
        gl.viewport(0, 0, curW, curH)
        bindProgram(programs.extractLuma)
        bindTex(0, curTex, gl.getUniformLocation(programs.extractLuma, 'uTex'))
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

        gl.bindFramebuffer(gl.FRAMEBUFFER, outWrite.fbo)
        gl.viewport(0, 0, ow, oh)
        bindProgram(programs.mergeLuma)
        bindTex(0, curTex, gl.getUniformLocation(programs.mergeLuma, 'uColorTex'))
        bindTex(1, fboLuma.tex, gl.getUniformLocation(programs.mergeLuma, 'uHiLumaTex'))
        gl.uniform2f(gl.getUniformLocation(programs.mergeLuma, 'uColorSize'), curW, curH)
        gl.uniform2f(gl.getUniformLocation(programs.mergeLuma, 'uHiLumaSize'), curW, curH)
        gl.uniform1i(gl.getUniformLocation(programs.mergeLuma, 'uChromaGuided'), 1)
        gl.uniform1i(gl.getUniformLocation(programs.mergeLuma, 'uAntiRinging'), p.antiRinging ? 1 : 0)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        swapOut()
      }
    }

    // RCAS 自適應銳化（在目標解析度執行）
    if (p.sharpness > 0 && programs.rcas) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, outWrite.fbo)
      gl.viewport(0, 0, ow, oh)
      bindProgram(programs.rcas)
      bindTex(0, curTex, gl.getUniformLocation(programs.rcas, 'uTex'))
      gl.uniform2f(gl.getUniformLocation(programs.rcas, 'uTexSize'), curW, curH)
      gl.uniform1f(gl.getUniformLocation(programs.rcas, 'uSharpness'), p.sharpness / 100)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      swapOut()
    }

    // --- Pass 3: Lightroom 細節增強 + 類 HDR 光影增強 + 黑位／色彩校準 + Oklab 保護 ---
    const needDetailLow = p.clarity > 0 || p.dehaze > 0
    const needDetailOrGrade =
      p.texture > 0 ||
      needDetailLow ||
      p.hdrEnhance > 0 ||
      p.expandRange ||
      p.vibrance !== 0 ||
      p.contrast !== 0 ||
      p.exposure !== 0 ||
      p.gamma !== 0 ||
      p.temperature !== 0 ||
      p.tint !== 0

    if (needDetailOrGrade && programs.detailGrade) {
      let lowTex: WebGLTexture = curTex
      if (needDetailLow && programs.detailReduce && programs.detailBlur) {
        const lw = Math.max(8, Math.round(ow / 4))
        const lh = Math.max(8, Math.round(oh / 4))
        fboLowA = ensureFbo(gl, fboLowA, lw, lh, floatFboSupported)
        fboLowB = ensureFbo(gl, fboLowB, lw, lh, floatFboSupported)
        if (fboLowA && fboLowB) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, fboLowA.fbo)
          gl.viewport(0, 0, lw, lh)
          bindProgram(programs.detailReduce)
          bindTex(0, curTex, gl.getUniformLocation(programs.detailReduce, 'uTex'))
          gl.uniform2f(gl.getUniformLocation(programs.detailReduce, 'uSrcSize'), curW, curH)
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

          gl.bindFramebuffer(gl.FRAMEBUFFER, fboLowB.fbo)
          gl.viewport(0, 0, lw, lh)
          bindProgram(programs.detailBlur)
          bindTex(0, fboLowA.tex, gl.getUniformLocation(programs.detailBlur, 'uTex'))
          gl.uniform2f(gl.getUniformLocation(programs.detailBlur, 'uTexSize'), lw, lh)
          gl.uniform2f(gl.getUniformLocation(programs.detailBlur, 'uDir'), 1, 0)
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

          gl.bindFramebuffer(gl.FRAMEBUFFER, fboLowA.fbo)
          gl.viewport(0, 0, lw, lh)
          bindTex(0, fboLowB.tex, gl.getUniformLocation(programs.detailBlur, 'uTex'))
          gl.uniform2f(gl.getUniformLocation(programs.detailBlur, 'uDir'), 0, 1)
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

          lowTex = fboLowA.tex
        }
      }

      gl.bindFramebuffer(gl.FRAMEBUFFER, outWrite.fbo)
      gl.viewport(0, 0, ow, oh)
      bindProgram(programs.detailGrade)
      bindTex(0, curTex, gl.getUniformLocation(programs.detailGrade, 'uTex'))
      bindTex(1, lowTex, gl.getUniformLocation(programs.detailGrade, 'uLowTex'))
      gl.uniform2f(gl.getUniformLocation(programs.detailGrade, 'uTexSize'), curW, curH)
      gl.uniform1f(gl.getUniformLocation(programs.detailGrade, 'uTexture'), p.texture / 100)
      gl.uniform1f(gl.getUniformLocation(programs.detailGrade, 'uClarity'), p.clarity / 100)
      gl.uniform1f(gl.getUniformLocation(programs.detailGrade, 'uDehaze'), p.dehaze / 100)
      gl.uniform1f(gl.getUniformLocation(programs.detailGrade, 'uHdrEnhance'), p.hdrEnhance / 100)
      gl.uniform1i(gl.getUniformLocation(programs.detailGrade, 'uExpandRange'), p.expandRange ? 1 : 0)
      gl.uniform1f(gl.getUniformLocation(programs.detailGrade, 'uVibrance'), p.vibrance / 100)
      gl.uniform1f(gl.getUniformLocation(programs.detailGrade, 'uContrast'), p.contrast / 100)
      gl.uniform1f(gl.getUniformLocation(programs.detailGrade, 'uExposure'), (p.exposure / 50) * 0.75)
      gl.uniform1f(gl.getUniformLocation(programs.detailGrade, 'uGamma'), p.gamma / 50)
      gl.uniform1f(gl.getUniformLocation(programs.detailGrade, 'uTemperature'), p.temperature / 50)
      gl.uniform1f(gl.getUniformLocation(programs.detailGrade, 'uTint'), p.tint / 50)
      gl.uniform1i(gl.getUniformLocation(programs.detailGrade, 'uOklabProtect'), p.oklabProtect ? 1 : 0)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      swapOut()
    }

    // --- Pass 4: 完整 3-Pass SMAA 抗鋸齒 ---
    if (
      p.smaa &&
      programs.smaaEdges &&
      programs.smaaWeights &&
      programs.smaaBlend &&
      ensureSmaaTextures() &&
      smaaAreaTex &&
      smaaSearchTex
    ) {
      fboSmaaEdges = ensureFbo(gl, fboSmaaEdges, ow, oh, false)
      fboSmaaWeights = ensureFbo(gl, fboSmaaWeights, ow, oh, false)
      if (fboSmaaEdges && fboSmaaWeights) {
        // 4a: Edge Detection
        gl.bindFramebuffer(gl.FRAMEBUFFER, fboSmaaEdges.fbo)
        gl.viewport(0, 0, ow, oh)
        bindProgram(programs.smaaEdges)
        bindTex(0, curTex, gl.getUniformLocation(programs.smaaEdges, 'uTex'))
        gl.uniform2f(gl.getUniformLocation(programs.smaaEdges, 'uTexSize'), ow, oh)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

        // 4b: Blending Weights
        gl.bindFramebuffer(gl.FRAMEBUFFER, fboSmaaWeights.fbo)
        gl.viewport(0, 0, ow, oh)
        bindProgram(programs.smaaWeights)
        bindTex(0, fboSmaaEdges.tex, gl.getUniformLocation(programs.smaaWeights, 'uEdgesTex'))
        bindTex(1, smaaAreaTex, gl.getUniformLocation(programs.smaaWeights, 'uAreaTex'))
        bindTex(2, smaaSearchTex, gl.getUniformLocation(programs.smaaWeights, 'uSearchTex'))
        gl.uniform2f(gl.getUniformLocation(programs.smaaWeights, 'uTexSize'), ow, oh)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

        // 4c: Neighborhood Blending
        gl.bindFramebuffer(gl.FRAMEBUFFER, outWrite.fbo)
        gl.viewport(0, 0, ow, oh)
        bindProgram(programs.smaaBlend)
        bindTex(0, curTex, gl.getUniformLocation(programs.smaaBlend, 'uColorTex'))
        bindTex(1, fboSmaaWeights.tex, gl.getUniformLocation(programs.smaaBlend, 'uBlendTex'))
        gl.uniform2f(gl.getUniformLocation(programs.smaaBlend, 'uTexSize'), ow, oh)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        swapOut()
      }
    }

    // --- Pass 5 (Final): 若未啟用補幀，直接輸出至螢幕；若啟用補幀，存入雙幀緩衝並更新光流／AI ---
    if (interpEnabled && programs.copyResize && programs.interpFinal) {
      const sizeChanged = !fboInterpCurr || fboInterpCurr.w !== ow || fboInterpCurr.h !== oh
      if (sizeChanged) {
        hasInterpPrev = false
        hasWebglFlow = false
        hasAiMid = false
        hasAiFlow = false
        prevSmallRgba = null
      }
      fboInterpPrev = ensureFbo(gl, fboInterpPrev, ow, oh, false)
      fboInterpCurr = ensureFbo(gl, fboInterpCurr, ow, oh, false)
      if (fboInterpPrev && fboInterpCurr) {
        // 交換歷史雙幀指標，將最新超分結果寫入 fboInterpCurr
        const tmpFbo = fboInterpPrev
        fboInterpPrev = fboInterpCurr
        fboInterpCurr = tmpFbo

        gl.bindFramebuffer(gl.FRAMEBUFFER, fboInterpCurr.fbo)
        gl.viewport(0, 0, ow, oh)
        bindProgram(programs.copyResize)
        bindTex(0, curTex, gl.getUniformLocation(programs.copyResize, 'uTex'))
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

        if (!sizeChanged) {
          hasInterpPrev = true
        }
        hasAiMid = false
        hasAiFlow = false

        const effMode = fpsCtrl.getEffectiveMode()
        const flowW = 160
        const flowH = Math.max(64, Math.round((flowW * oh) / Math.max(1, ow)))
        const flowSizeChanged = !fboFlowCurr || fboFlowCurr.w !== flowW || fboFlowCurr.h !== flowH
        fboFlowPrev = ensureFbo(gl, fboFlowPrev, flowW, flowH, false)
        fboFlowCurr = ensureFbo(gl, fboFlowCurr, flowW, flowH, false)

        if (fboFlowPrev && fboFlowCurr) {
          const tmpFlow = fboFlowPrev
          fboFlowPrev = fboFlowCurr
          fboFlowCurr = tmpFlow

          gl.bindFramebuffer(gl.FRAMEBUFFER, fboFlowCurr.fbo)
          gl.viewport(0, 0, flowW, flowH)
          bindProgram(programs.copyResize)
          bindTex(0, fboInterpCurr.tex, gl.getUniformLocation(programs.copyResize, 'uTex'))
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

          // 場景切換、靜止畫面與動漫重複幀（拍二／拍三）偵測
          let isDupFrame = false
          if (state.interp.sceneCutGuard || state.interp.animeDedup) {
            const thumbBuf = new Uint8Array(flowW * flowH * 4)
            gl.readPixels(0, 0, flowW, flowH, gl.RGBA, gl.UNSIGNED_BYTE, thumbBuf)
            const pair = fpsCtrl.analyzeFramePair(thumbBuf, flowW, flowH, true)
            isDupFrame = state.interp.animeDedup && pair.staticFrame
          } else {
            fpsCtrl.analyzeFramePair(new Uint8Array(0), 0, 0, false)
          }

          const bypassReason = fpsCtrl.evaluateBypass(state.interp, video)

          // 純 WebGL2 光流計算（重複幀直接略過省 GPU 算力）
          if (
            !bypassReason &&
            !isDupFrame &&
            hasInterpPrev &&
            !flowSizeChanged &&
            (effMode === 'webgl_flow' || isAiInterpMode(effMode)) &&
            programs.webglFlow &&
            programs.flowSmooth
          ) {
            const tFlowStart = performance.now()
            fboFlowRaw = ensureFbo(gl, fboFlowRaw, flowW, flowH, false)
            fboFlowSmooth = ensureFbo(gl, fboFlowSmooth, flowW, flowH, false)
            if (fboFlowRaw && fboFlowSmooth) {
              gl.bindFramebuffer(gl.FRAMEBUFFER, fboFlowRaw.fbo)
              gl.viewport(0, 0, flowW, flowH)
              bindProgram(programs.webglFlow)
              bindTex(0, fboFlowPrev.tex, gl.getUniformLocation(programs.webglFlow, 'uPrevTex'))
              bindTex(1, fboFlowCurr.tex, gl.getUniformLocation(programs.webglFlow, 'uCurrTex'))
              gl.uniform2f(gl.getUniformLocation(programs.webglFlow, 'uTexSize'), flowW, flowH)
              gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

              gl.bindFramebuffer(gl.FRAMEBUFFER, fboFlowSmooth.fbo)
              gl.viewport(0, 0, flowW, flowH)
              bindProgram(programs.flowSmooth)
              bindTex(0, fboFlowRaw.tex, gl.getUniformLocation(programs.flowSmooth, 'uFlowTex'))
              gl.uniform2f(gl.getUniformLocation(programs.flowSmooth, 'uTexSize'), flowW, flowH)
              gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
              hasWebglFlow = true

              if (effMode === 'webgl_flow') {
                fpsCtrl.reportPerf(performance.now() - tFlowStart, state.interp.autoDegrade, nowMs)
              }
            }
          } else {
            hasWebglFlow = false
          }

          // 原生 DirectML AI 光流／RIFE 推論（重複幀直接略過省顯卡資源與延遲）
          if (!bypassReason && !isDupFrame && isAiInterpMode(effMode) && window.api?.fps) {
            const { w: aiW, h: aiH } = getAiInferSize(effMode, ow, oh)
            fboAiDown = ensureFbo(gl, fboAiDown, aiW, aiH, false)
            if (fboAiDown) {
              gl.bindFramebuffer(gl.FRAMEBUFFER, fboAiDown.fbo)
              gl.viewport(0, 0, aiW, aiH)
              bindProgram(programs.copyResize)
              bindTex(0, fboInterpCurr.tex, gl.getUniformLocation(programs.copyResize, 'uTex'))
              gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

              const currRgba = new Uint8Array(aiW * aiH * 4)
              gl.readPixels(0, 0, aiW, aiH, gl.RGBA, gl.UNSIGNED_BYTE, currRgba)

              if (
                prevSmallRgba &&
                prevSmallW === aiW &&
                prevSmallH === aiH &&
                !aiInFlight
              ) {
                const seq = ++aiSeq
                aiInFlight = true
                const reqPrev = prevSmallRgba
                const reqCurr = currRgba
                void window.api.fps
                  .infer({
                    seq,
                    width: aiW,
                    height: aiH,
                    timestep: 0.5,
                    prevRgba: reqPrev,
                    currRgba: reqCurr
                  })
                  .then((res) => {
                    aiInFlight = false
                    if (destroyed || !gl) return
                    if (!res.ok) {
                      if (res.error !== 'dropped') {
                        fpsCtrl.fallbackFromAi()
                        if (!aiErrorNotified) {
                          aiErrorNotified = true
                          opts.onNotice?.(
                            `AI 補幀暫時無法使用（${res.error ?? '推論失敗'}），已自動切換為 WebGL2 光流`
                          )
                        }
                        updateOverlays()
                      }
                      return
                    }
                    aiErrorNotified = false
                    fpsCtrl.reportPerf(res.ms, state.interp.autoDegrade, performance.now())
                    if (seq !== aiSeq || !res.rgba) return

                    if (res.kind === 'flow' && aiFlowTex) {
                      gl.bindTexture(gl.TEXTURE_2D, aiFlowTex)
                      gl.texImage2D(
                        gl.TEXTURE_2D,
                        0,
                        gl.RGBA,
                        res.width,
                        res.height,
                        0,
                        gl.RGBA,
                        gl.UNSIGNED_BYTE,
                        res.rgba
                      )
                      aiFlowMaxDispX = Math.max(8, Math.ceil(res.width / 64) * 64 * 0.125) / res.width
                      aiFlowMaxDispY = Math.max(8, Math.ceil(res.height / 64) * 64 * 0.125) / res.height
                      hasAiFlow = true
                      hasAiMid = false
                    } else if (res.kind === 'rgb' && aiMidTex) {
                      gl.bindTexture(gl.TEXTURE_2D, aiMidTex)
                      gl.texImage2D(
                        gl.TEXTURE_2D,
                        0,
                        gl.RGBA,
                        res.width,
                        res.height,
                        0,
                        gl.RGBA,
                        gl.UNSIGNED_BYTE,
                        res.rgba
                      )
                      hasAiMid = true
                      hasAiFlow = false
                    }
                  })
                  .catch(() => {
                    aiInFlight = false
                  })
              }

              prevSmallRgba = currRgba
              prevSmallW = aiW
              prevSmallH = aiH
            }
          }
        }

        compositeDisplayFrame(nowMs, true)
      }
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      gl.viewport(0, 0, ow, oh)
      bindProgram(programs.final)
      bindTex(0, curTex, gl.getUniformLocation(programs.final, 'uEnhancedTex'))
      bindTex(1, srcTex, gl.getUniformLocation(programs.final, 'uOriginalTex'))
      gl.uniform1i(gl.getUniformLocation(programs.final, 'uDither'), p.dither ? 1 : 0)
      gl.uniform1f(gl.getUniformLocation(programs.final, 'uGrain'), p.grain / 100)
      gl.uniform1f(gl.getUniformLocation(programs.final, 'uGrainSeed'), frameSeed)
      gl.uniform1i(gl.getUniformLocation(programs.final, 'uAbCompare'), state.abCompare ? 1 : 0)
      gl.uniform1f(gl.getUniformLocation(programs.final, 'uAbPos'), state.abPosition)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      recordPresentedFrame(nowMs)
    }

    if (canvas.style.display !== 'block') {
      canvas.style.display = 'block'
    }
    if (video.style.opacity !== '0') {
      video.style.opacity = '0'
    }
    updateOverlays()
  }

  /** 在螢幕更新率（60 / 120 / 144Hz）執行的輕量補幀合成 Pass */
  function compositeDisplayFrame(nowMs: number, forcePresent = false): void {
    if (destroyed || corsBlocked || !gl || !programs.interpFinal || !srcTex) return
    if (!fboInterpCurr || !fboInterpPrev) return
    if (!forcePresent && !fpsCtrl.shouldPresentDisplay(nowMs, state.interp.target)) return

    const ow = canvas.width
    const oh = canvas.height
    const p = state.params
    const bypass = fpsCtrl.evaluateBypass(state.interp, video)
    const effMode = fpsCtrl.getEffectiveMode()
    const alpha = fpsCtrl.computeAlpha(nowMs, video.playbackRate)

    let interpKind = 0
    let flowTex: WebGLTexture = fboFlowSmooth?.tex ?? srcTex
    let flowDispX = fboFlowSmooth ? 8 / fboFlowSmooth.w : 0.05
    let flowDispY = fboFlowSmooth ? 8 / fboFlowSmooth.h : 0.05

    if (!bypass && hasInterpPrev) {
      if (effMode === 'smooth') {
        interpKind = 1
      } else if (isAiInterpMode(effMode)) {
        if (hasAiFlow && aiFlowTex) {
          interpKind = 2
          flowTex = aiFlowTex
          flowDispX = aiFlowMaxDispX
          flowDispY = aiFlowMaxDispY
        } else if (hasAiMid && aiMidTex) {
          interpKind = 3
        } else if (hasWebglFlow && fboFlowSmooth) {
          interpKind = 2
        } else {
          interpKind = 1
        }
      } else if (effMode === 'webgl_flow') {
        interpKind = hasWebglFlow && fboFlowSmooth ? 2 : 1
      }
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, ow, oh)
    bindProgram(programs.interpFinal)
    bindTex(0, fboInterpPrev.tex, gl.getUniformLocation(programs.interpFinal, 'uPrevTex'))
    bindTex(1, fboInterpCurr.tex, gl.getUniformLocation(programs.interpFinal, 'uCurrTex'))
    bindTex(2, srcTex, gl.getUniformLocation(programs.interpFinal, 'uOriginalTex'))
    bindTex(3, flowTex, gl.getUniformLocation(programs.interpFinal, 'uFlowTex'))
    bindTex(4, aiMidTex ?? fboInterpCurr.tex, gl.getUniformLocation(programs.interpFinal, 'uAiMidTex'))
    gl.uniform2f(gl.getUniformLocation(programs.interpFinal, 'uFlowMaxDisp'), flowDispX, flowDispY)
    gl.uniform1i(gl.getUniformLocation(programs.interpFinal, 'uInterpKind'), interpKind)
    gl.uniform1f(gl.getUniformLocation(programs.interpFinal, 'uAlpha'), alpha)
    gl.uniform1i(
      gl.getUniformLocation(programs.interpFinal, 'uSubtitleGuard'),
      state.interp.subtitleGuard ? 1 : 0
    )
    gl.uniform1i(gl.getUniformLocation(programs.interpFinal, 'uDither'), p.dither ? 1 : 0)
    gl.uniform1f(gl.getUniformLocation(programs.interpFinal, 'uGrain'), p.grain / 100)
    gl.uniform1f(gl.getUniformLocation(programs.interpFinal, 'uGrainSeed'), (nowMs * 0.06) % 4096)
    gl.uniform1i(gl.getUniformLocation(programs.interpFinal, 'uAbCompare'), state.abCompare ? 1 : 0)
    gl.uniform1f(gl.getUniformLocation(programs.interpFinal, 'uAbPos'), state.abPosition)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    recordPresentedFrame(nowMs)
  }

  let rvfcId: number | null = null
  let rafId: number | null = null
  let displayRafId: number | null = null
  let running = false

  function stopLoop(): void {
    running = false
    resetFpsMeter()
    if (rvfcId !== null && video.cancelVideoFrameCallback) {
      video.cancelVideoFrameCallback(rvfcId)
      rvfcId = null
    }
    if (rafId !== null) {
      cancelAnimationFrame(rafId)
      rafId = null
    }
    if (displayRafId !== null) {
      cancelAnimationFrame(displayRafId)
      displayRafId = null
    }
  }

  function scheduleDisplayRaf(): void {
    if (!running || destroyed || corsBlocked || state.interp.mode === 'off' || isRtxPassthrough(state.params)) {
      displayRafId = null
      return
    }
    displayRafId = requestAnimationFrame((nowMs) => {
      displayRafId = null
      if (!running || destroyed) return
      fpsCtrl.onDisplayRaf(nowMs)
      if (!video.paused && !video.ended && hasInterpPrev) {
        compositeDisplayFrame(nowMs, false)
      }
      scheduleDisplayRaf()
    })
  }

  function scheduleNext(): void {
    if (!running || destroyed || corsBlocked || !isWebglActive(state.params, state.interp)) return
    if (video.requestVideoFrameCallback) {
      rvfcId = video.requestVideoFrameCallback((_now, meta) => {
        rvfcId = null
        renderFrame(meta)
        scheduleNext()
      })
    } else {
      rafId = requestAnimationFrame(() => {
        rafId = null
        renderFrame()
        scheduleNext()
      })
    }
  }

  function startLoop(): void {
    if (running || destroyed || corsBlocked || !isWebglActive(state.params, state.interp)) return
    running = true
    renderFrame()
    scheduleNext()
    if (state.interp.mode !== 'off' && !isRtxPassthrough(state.params)) {
      scheduleDisplayRaf()
    }
  }

  function persistState(): void {
    if (opts.live) {
      // 直播頁手動調整補幀時，不覆蓋點播頁儲存的補幀模式
      const saved = loadUpscaleState()
      saveUpscaleState({ ...state, interp: saved.interp })
    } else {
      saveUpscaleState(state)
    }
  }

  function applyAndNotify(): void {
    persistState()
    opts.onStateChange?.({ ...state, params: { ...state.params }, interp: { ...state.interp } })

    if (isRtxPassthrough(state.params) || !isWebglActive(state.params, state.interp)) {
      stopLoop()
      hasPrevFrame = false
      hasInterpPrev = false
      hasWebglFlow = false
      hasAiMid = false
      hasAiFlow = false
      prevSmallRgba = null
      fpsCtrl.resetStream()
      canvas.style.display = 'none'
      video.style.opacity = ''
      updateOverlays()
      return
    }
    if (corsBlocked) {
      canvas.style.display = 'none'
      video.style.opacity = ''
      updateOverlays()
      opts.onCorsBlocked?.()
      return
    }
    if (!initGL()) {
      canvas.style.display = 'none'
      video.style.opacity = ''
      updateOverlays()
      return
    }
    updateOverlays()
    if (!running) {
      startLoop()
    } else {
      if (state.interp.mode !== 'off' && displayRafId === null) {
        scheduleDisplayRaf()
      } else if (state.interp.mode === 'off' && displayRafId !== null) {
        cancelAnimationFrame(displayRafId)
        displayRafId = null
      }
      renderFrame()
    }
  }

  const onResize = (): void => {
    if (isWebglActive(state.params, state.interp) && !corsBlocked && !destroyed) renderFrame()
  }
  const onSeekedOrLoaded = (): void => {
    hasPrevFrame = false
    hasInterpPrev = false
    hasWebglFlow = false
    hasAiMid = false
    hasAiFlow = false
    prevSmallRgba = null
    fpsCtrl.resetStream()
    if (isWebglActive(state.params, state.interp) && !corsBlocked && !destroyed) renderFrame()
  }

  const ro = new ResizeObserver(onResize)
  if (parent) ro.observe(parent)
  ro.observe(video)
  video.addEventListener('loadeddata', onSeekedOrLoaded)
  video.addEventListener('seeked', onSeekedOrLoaded)
  video.addEventListener('resize', onSeekedOrLoaded)

  function setPreset(id: Exclude<UpscalePresetId, 'custom'>): void {
    if (destroyed) return
    const preset = getPreset(id) ?? UPSCALE_PRESETS[0]
    let nextInterp = state.interp
    if (preset.params.scaler === 'rtx_vsr' && state.interp.mode !== 'off') {
      nextInterp = { ...state.interp, mode: 'off' }
      fpsCtrl.setRequestedMode('off')
      opts.onNotice?.('已啟用 RTX VSR 硬體直通，動態補幀已自動關閉（兩者互斥）')
    }
    state = { ...state, presetId: preset.id, params: { ...preset.params }, interp: nextInterp }
    applyAndNotify()
  }

  function updateParams(patch: Partial<UpscaleParams>): void {
    if (destroyed) return
    const nextParams = { ...state.params, ...patch }
    // 切換成 RTX VSR 硬體直通時，停用 A/B 分屏與動態補幀避免互斥
    const isRtx = nextParams.scaler === 'rtx_vsr'
    const nextAb = isRtx ? false : state.abCompare
    let nextInterp = state.interp
    if (isRtx && state.interp.mode !== 'off') {
      nextInterp = { ...state.interp, mode: 'off' }
      fpsCtrl.setRequestedMode('off')
      opts.onNotice?.('已啟用 RTX VSR 硬體直通，動態補幀已自動關閉（兩者互斥）')
    }
    state = {
      ...state,
      presetId: isRtx ? 'rtx' : 'custom',
      params: nextParams,
      interp: nextInterp,
      abCompare: nextAb
    }
    applyAndNotify()
  }

  function updateInterp(patch: Partial<FpsInterpParams>): void {
    if (destroyed) return
    const nextInterp: FpsInterpParams = { ...state.interp, ...patch }
    let nextParams = state.params
    let nextPreset = state.presetId
    if (nextInterp.mode !== 'off' && isRtxPassthrough(state.params)) {
      nextParams = { ...state.params, scaler: 'none' }
      nextPreset = 'custom'
      opts.onNotice?.('已啟用動態補幀，已自動退出 RTX VSR 硬體直通模式')
    }
    if (patch.mode !== undefined) {
      aiErrorNotified = false
      fpsCtrl.setRequestedMode(nextInterp.mode)
    }
    state = {
      ...state,
      presetId: nextPreset,
      params: nextParams,
      interp: nextInterp
    }
    applyAndNotify()
  }

  function setAbCompare(enabled: boolean): void {
    if (destroyed || isRtxPassthrough(state.params)) return
    state = { ...state, abCompare: enabled }
    persistState()
    opts.onStateChange?.({ ...state, params: { ...state.params }, interp: { ...state.interp } })
    updateOverlays()
    if (isWebglActive(state.params, state.interp) && !corsBlocked) renderFrame()
  }

  function setAbPosition(pos: number): void {
    if (destroyed) return
    state = { ...state, abPosition: Math.min(0.95, Math.max(0.05, pos)) }
    persistState()
    updateOverlays()
    if (isWebglActive(state.params, state.interp) && !corsBlocked) renderFrame()
  }

  function resetUpscale(): void {
    state = {
      ...state,
      presetId: 'off',
      params: { ...OFF_PARAMS },
      abCompare: false,
      abPosition: 0.5
    }
    applyAndNotify()
  }

  function resetInterp(): void {
    fpsCtrl.setRequestedMode('off')
    state = {
      ...state,
      interp: { ...DEFAULT_FPS_INTERP }
    }
    applyAndNotify()
  }

  function reset(): void {
    fpsCtrl.setRequestedMode('off')
    state = {
      presetId: 'off',
      params: { ...OFF_PARAMS },
      interp: { ...DEFAULT_FPS_INTERP },
      abCompare: false,
      abPosition: 0.5
    }
    applyAndNotify()
  }

  if (isRtxPassthrough(state.params)) {
    updateOverlays()
  } else if (isWebglActive(state.params, state.interp)) {
    updateOverlays()
    if (video.readyState >= 2) startLoop()
    else {
      video.addEventListener(
        'canplay',
        () => {
          if (isWebglActive(state.params, state.interp) && !destroyed) startLoop()
        },
        { once: true }
      )
    }
  }

  function capturePngDataUrl(): string | null {
    if (destroyed || corsBlocked || isRtxPassthrough(state.params) || !isWebglActive(state.params, state.interp)) {
      return null
    }
    if (!gl || canvas.width <= 0 || canvas.height <= 0) return null
    try {
      renderFrame()
      return canvas.toDataURL('image/png')
    } catch {
      return null
    }
  }

  return {
    getState: () => ({ ...state, params: { ...state.params }, interp: { ...state.interp } }),
    setPreset,
    updateParams,
    updateInterp,
    getFpsStats: () => fpsCtrl.getStats(state.interp, video),
    setAbCompare,
    setAbPosition,
    capturePngDataUrl,
    resetUpscale,
    resetInterp,
    reset,
    destroy: () => {
      destroyed = true
      stopLoop()
      ro.disconnect()
      splitLine.removeEventListener('pointerdown', onSplitPointerDown)
      window.removeEventListener('pointermove', onSplitPointerMove)
      window.removeEventListener('pointerup', onSplitPointerUp)
      video.removeEventListener('loadeddata', onSeekedOrLoaded)
      video.removeEventListener('seeked', onSeekedOrLoaded)
      video.removeEventListener('resize', onSeekedOrLoaded)
      if (gl) {
        for (const prog of Object.values(programs)) {
          if (prog) gl.deleteProgram(prog)
        }
        if (fsrcnnxCompiled) {
          for (const c of fsrcnnxCompiled) gl.deleteProgram(c.prog)
          fsrcnnxCompiled = null
        }
        if (anime4kCompiled) {
          for (const c of anime4kCompiled) gl.deleteProgram(c.prog)
          anime4kCompiled = null
        }
        if (artcnn16Compiled) {
          for (const c of artcnn16Compiled) gl.deleteProgram(c.prog)
          artcnn16Compiled = null
        }
        if (artcnn32Compiled) {
          for (const c of artcnn32Compiled) gl.deleteProgram(c.prog)
          artcnn32Compiled = null
        }
        for (const f of cnnFbos.values()) destroyFbo(gl, f)
        cnnFbos.clear()
        destroyFbo(gl, fboSrcPing)
        destroyFbo(gl, fboTempCurr)
        destroyFbo(gl, fboTempPrev)
        destroyFbo(gl, fboDeband)
        destroyFbo(gl, fboLuma)
        destroyFbo(gl, fboHiLuma)
        destroyFbo(gl, fboOutA)
        destroyFbo(gl, fboOutB)
        destroyFbo(gl, fboLowA)
        destroyFbo(gl, fboLowB)
        destroyFbo(gl, fboSmaaEdges)
        destroyFbo(gl, fboSmaaWeights)
        destroyFbo(gl, fboInterpPrev)
        destroyFbo(gl, fboInterpCurr)
        destroyFbo(gl, fboFlowPrev)
        destroyFbo(gl, fboFlowCurr)
        destroyFbo(gl, fboFlowRaw)
        destroyFbo(gl, fboFlowSmooth)
        destroyFbo(gl, fboAiDown)
        if (srcTex) gl.deleteTexture(srcTex)
        if (aiMidTex) gl.deleteTexture(aiMidTex)
        if (aiFlowTex) gl.deleteTexture(aiFlowTex)
        if (smaaAreaTex) gl.deleteTexture(smaaAreaTex)
        if (smaaSearchTex) gl.deleteTexture(smaaSearchTex)
        if (posBuf) gl.deleteBuffer(posBuf)
        if (uvBuf) gl.deleteBuffer(uvBuf)
        if (vao) gl.deleteVertexArray(vao)
        gl = null
      }
      canvas.remove()
      splitLayer.remove()
      badgeBar.remove()
      video.style.opacity = ''
    }
  }
}
