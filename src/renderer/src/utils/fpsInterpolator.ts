/**
 * 動態補 FPS 核心引擎（著色器 + 動態狀態機）。
 *
 * 與 upscaler.ts 協作方式（先超分，再補幀）：
 *   1. 原生影片幀抵達（requestVideoFrameCallback）時：
 *        - upscaler.ts 跑完降噪 / CNN 超分 / 細節 / SMAA，輸出至雙幀緩衝（prev / curr）。
 *        - FpsDynamicController 估算原生 FPS、偵測鏡頭切換（Scene Cut）與靜止畫面，
 *          並在 AI 模式下非同步送縮小幀給主程序 DirectML UtilityProcess 計算 RIFE 中間幀／光流。
 *   2. 螢幕刷新（requestAnimationFrame）時：
 *        - 僅執行極輕量的 FRAG_INTERP_COMPOSITE（SmoothMotion / WebGL2 光流 Warp / AI 混合合成）
 *          ＋ TPDF 抖動輸出至螢幕。
 */

import type { FpsInterpMode, FpsTargetMode } from '@shared/types'

export interface FpsInterpParams {
  /** 補幀模式 */
  mode: FpsInterpMode
  /** 目標幀率策略 */
  target: FpsTargetMode
  /** 四段式動態效能保護（超時或掉幀時自動降級，恢復後自動回升） */
  autoDegrade: boolean
  /** 動態鏡頭切換防鬼影 ＋ 靜止畫面自動休眠省電 */
  sceneCutGuard: boolean
  /** 倍速播放（> 1.25×）自動暫停補幀直通 */
  rateBypass: boolean
  /** 字幕防果凍保護遮罩（衰減底部字幕區光流拉扯，保持字幕銳利不變形） */
  subtitleGuard: boolean
  /** 動漫重複幀去重（消滅 2D 動畫拍二／拍三抽搐並省下無謂推論） */
  animeDedup: boolean
}

export const DEFAULT_FPS_INTERP: FpsInterpParams = {
  mode: 'off',
  target: 'auto',
  autoDegrade: true,
  sceneCutGuard: true,
  rateBypass: true,
  subtitleGuard: true,
  animeDedup: true
}

export interface FpsModeMeta {
  id: FpsInterpMode
  label: string
  shortLabel: string
  description: string
  needsModel: boolean
}

export const FPS_MODE_LIST: FpsModeMeta[] = [
  {
    id: 'off',
    label: '關閉',
    shortLabel: '關閉',
    description: '維持影片原生幀率輸出',
    needsModel: false
  },
  {
    id: 'smooth',
    label: 'SmoothMotion',
    shortLabel: '輕量防抖',
    description: '時域平滑混合，消除 24p 在 60Hz 螢幕的 3:2 抖動，內顯零負擔',
    needsModel: false
  },
  {
    id: 'webgl_flow',
    label: 'WebGL2 光流',
    shortLabel: 'WebGL2 光流',
    description: '純 GPU 雙向光流運動補償，免下載模型即可獲得滑順動態',
    needsModel: false
  },
  {
    id: 'ai_low',
    label: 'AI 光流（中）',
    shortLabel: 'AI 中檔',
    description: 'DirectML RIFE 384p 原生推論＋高解析度合成，兼顧內顯／中階卡流暢度',
    needsModel: true
  },
  {
    id: 'ai_high',
    label: 'AI 光流（高）',
    shortLabel: 'AI 高檔',
    description: 'DirectML RIFE 512p 原生推論＋高解析度合成，獨顯最佳動作自然度',
    needsModel: true
  }
]

export function getFpsModeLabel(mode: FpsInterpMode): string {
  return FPS_MODE_LIST.find((m) => m.id === mode)?.label ?? '關閉'
}

export function getFpsModeShortLabel(mode: FpsInterpMode): string {
  return FPS_MODE_LIST.find((m) => m.id === mode)?.shortLabel ?? '補幀'
}

export function isAiInterpMode(mode: FpsInterpMode): boolean {
  return mode === 'ai_low' || mode === 'ai_high'
}

export function getAiInferSize(mode: FpsInterpMode, vw: number, vh: number): { w: number; h: number } {
  const targetW = mode === 'ai_high' ? 512 : 384
  const ratio = vw > 0 && vh > 0 ? vh / vw : 9 / 16
  const w = Math.max(128, Math.round(targetW / 32) * 32)
  const h = Math.max(96, Math.round((w * ratio) / 32) * 32)
  return { w, h }
}

/* ---------- GLSL ES 3.00 補幀專用著色器 ---------- */

/** 簡易雙線性縮放／複製 Pass（用於寫入雙幀緩衝與縮小送 AI／光流分析） */
export const FRAG_COPY_RESIZE = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uTex;
void main() {
  fragColor = texture(uTex, vUv);
}
`

/**
 * 純 WebGL2 雙向區塊比對光流（在低解析度 FBO 執行，例如 160×90）。
 * 輸出 RGBA8：
 *   rg = flow01（從 curr 找回 prev 的位移，編碼 0.5 + flow / maxDisp）
 *   ba = flow10（從 prev 找往 curr 的位移，編碼 0.5 + flow / maxDisp）
 */
export const FRAG_WEBGL_FLOW = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uPrevTex;
uniform sampler2D uCurrTex;
uniform vec2 uTexSize;

float luma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

float patchDiff(sampler2D texA, vec2 uvA, sampler2D texB, vec2 uvB, vec2 px) {
  float err = 0.0;
  for (int dy = -1; dy <= 1; ++dy) {
    for (int dx = -1; dx <= 1; ++dx) {
      vec2 o = vec2(float(dx), float(dy)) * px;
      vec3 a = texture(texA, uvA + o).rgb;
      vec3 b = texture(texB, uvB + o).rgb;
      err += abs(luma(a) - luma(b)) + 0.35 * dot(abs(a - b), vec3(0.3333));
    }
  }
  return err;
}

vec2 searchFlow(sampler2D srcTex, sampler2D refTex, vec2 uv, vec2 px) {
  vec2 best = vec2(0.0);
  float bestCost = patchDiff(srcTex, uv, refTex, uv, px) * 0.96;

  // 第一階段：粗搜尋（步長 2px，半徑 ±6px）
  for (int y = -3; y <= 3; ++y) {
    for (int x = -3; x <= 3; ++x) {
      if (x == 0 && y == 0) continue;
      vec2 d = vec2(float(x * 2), float(y * 2)) * px;
      float c = patchDiff(srcTex, uv, refTex, uv + d, px) + 0.008 * length(vec2(float(x), float(y)));
      if (c < bestCost) {
        bestCost = c;
        best = d;
      }
    }
  }

  // 第二階段：細搜尋（步長 1px，在最佳粗候選周圍 ±1px 微調）
  vec2 coarse = best;
  for (int y = -1; y <= 1; ++y) {
    for (int x = -1; x <= 1; ++x) {
      if (x == 0 && y == 0) continue;
      vec2 d = coarse + vec2(float(x), float(y)) * px;
      float c = patchDiff(srcTex, uv, refTex, uv + d, px) + 0.003 * length(d / px);
      if (c < bestCost) {
        bestCost = c;
        best = d;
      }
    }
  }
  return best;
}

void main() {
  vec2 px = 1.0 / max(uTexSize, vec2(1.0));
  vec2 maxDisp = px * 8.0;

  // flow01：位移向量（prev → curr）；flow10：反向向量（curr → prev）
  vec2 f01 = searchFlow(uPrevTex, uCurrTex, vUv, px);
  vec2 f10 = searchFlow(uCurrTex, uPrevTex, vUv, px);

  // 雙向一致性檢核：收緊門檻抑制動畫快速打鬥的撕裂與重影
  float consist = length((f01 + f10) / max(px, vec2(1e-5)));
  float trust = 1.0 - smoothstep(1.3, 4.2, consist);
  f01 *= trust;
  f10 *= trust;

  vec2 enc01 = clamp(f01 / maxDisp * 0.5 + 0.5, 0.0, 1.0);
  vec2 enc10 = clamp(f10 / maxDisp * 0.5 + 0.5, 0.0, 1.0);
  fragColor = vec4(enc01, enc10);
}
`

/** 光流場 3×3 空間平滑 Pass，消除區塊狀邊界與孤立雜訊向量 */
export const FRAG_FLOW_SMOOTH = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uFlowTex;
uniform vec2 uTexSize;

void main() {
  vec2 px = 1.0 / max(uTexSize, vec2(1.0));
  vec4 center = texture(uFlowTex, vUv);
  vec4 acc = center * 4.0;
  float wSum = 4.0;
  const vec2 offs[8] = vec2[8](
    vec2(-1.0,  0.0), vec2(1.0,  0.0), vec2(0.0, -1.0), vec2(0.0, 1.0),
    vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0), vec2(1.0, 1.0)
  );
  for (int i = 0; i < 8; ++i) {
    vec4 s = texture(uFlowTex, vUv + offs[i] * px);
    float diff = length(s.rg - center.rg) + length(s.ba - center.ba);
    float w = (i < 4 ? 2.0 : 1.0) * exp(-diff * 10.0);
    acc += s * w;
    wSum += w;
  }
  fragColor = acc / max(wSum, 1e-4);
}
`

/**
 * 最終螢幕合成 Pass（整合動態補幀 + TPDF 抖動 + A/B 分屏對比）。
 * uInterpKind：
 *   0 = 直通（直接輸出 uCurrTex）
 *   1 = SmoothMotion（平滑時域混合）
 *   2 = 雙向光流 Warp（純 WebGL2 光流 或 DirectML AI 光流場）
 *   3 = DirectML RIFE AI 中間幀混合高解析度細節合成
 */
export const FRAG_INTERP_FINAL = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uPrevTex;
uniform sampler2D uCurrTex;
uniform sampler2D uOriginalTex;
uniform sampler2D uFlowTex;
uniform sampler2D uAiMidTex;
uniform vec2 uFlowMaxDisp;
uniform int uInterpKind;
uniform float uAlpha;
uniform int uSubtitleGuard;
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
  float n2 = hash12(fragCoord + vec2(17.13, 31.71));
  float tri = (n1 - n2) / 255.0;
  return clamp(c + tri, 0.0, 1.0);
}

vec3 applyFilmGrain(vec3 c, vec2 fragCoord, float strength, float seed) {
  float n1 = hash12(fragCoord + vec2(seed * 13.7, seed * 29.3));
  float n2 = hash12(fragCoord + vec2(seed * 41.1 + 19.3, seed * 7.9 + 53.7));
  float g = (n1 + n2 - 1.0);
  float y = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float midWeight = clamp(4.0 * y * (1.0 - y) * 0.85 + 0.15, 0.0, 1.0);
  return clamp(c + vec3(g * strength * 0.11 * midWeight), 0.0, 1.0);
}

/**
 * 字幕防果凍保護遮罩（底部 20% 字幕區）：
 * 偵測高對比文字區域（白／黃字或深色描邊高反差），衰減光流拉扯幅度以防硬字幕扭曲變形。
 */
float computeSubtitleMask(vec2 uv) {
  if (uSubtitleGuard == 0 || uv.y < 0.76) return 0.0;
  float band = smoothstep(0.76, 0.83, uv.y);
  vec2 px = vec2(1.0 / 640.0, 1.0 / 360.0);
  vec3 c = texture(uCurrTex, uv).rgb;
  vec3 l = texture(uCurrTex, uv + vec2(-px.x, 0.0)).rgb;
  vec3 r = texture(uCurrTex, uv + vec2( px.x, 0.0)).rgb;
  vec3 u = texture(uCurrTex, uv + vec2(0.0, -px.y)).rgb;
  vec3 d = texture(uCurrTex, uv + vec2(0.0,  px.y)).rgb;
  float cY = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float grad = max(max(length(c - l), length(c - r)), max(length(c - u), length(c - d)));
  float brightText = smoothstep(0.62, 0.88, cY) * smoothstep(0.18, 0.50, grad);
  float edgeText = smoothstep(0.32, 0.70, grad);
  return clamp(band * max(brightText, edgeText * 0.75), 0.0, 1.0);
}

vec3 sampleFlowWarp(vec2 uv, float alpha, float subMask) {
  vec4 enc = texture(uFlowTex, uv);
  float flowScale = 1.0 - subMask * 0.88;
  vec2 f01 = (enc.rg * 2.0 - 1.0) * uFlowMaxDisp * flowScale;
  vec2 f10 = (enc.ba * 2.0 - 1.0) * uFlowMaxDisp * flowScale;

  // 在 t = alpha 位置，分別沿反向與正向回溯取樣高解析度 prev / curr
  vec2 uvPrev = clamp(uv - f01 * alpha, vec2(0.001), vec2(0.999));
  vec2 uvCurr = clamp(uv - f10 * (1.0 - alpha), vec2(0.001), vec2(0.999));

  vec3 cPrev = texture(uPrevTex, uvPrev).rgb;
  vec3 cCurr = texture(uCurrTex, uvCurr).rgb;

  // 光度一致性遮罩：強化動畫快速打鬥遮蔽區保護，色差大時偏向時間較近的一幀防重影
  float photoErr = length(cPrev - cCurr);
  float occBias = smoothstep(0.14, 0.45, photoErr);
  float nearCurr = step(0.5, alpha);
  float wCurr = mix(alpha, mix(alpha, nearCurr, 0.72), max(occBias, subMask * 0.85));
  return mix(cPrev, cCurr, wCurr);
}

vec3 sampleAiMidHybrid(vec2 uv, float alpha, float subMask) {
  // 多時間點 120Hz/144Hz 順滑合成：結合 RIFE AI 中點幀與雙向光流微位移，避免 0.25/0.75 處重影淡入淡出
  vec4 enc = texture(uFlowTex, uv);
  float flowScale = 1.0 - subMask * 0.88;
  vec2 f01 = (enc.rg * 2.0 - 1.0) * uFlowMaxDisp * flowScale;
  vec2 f10 = (enc.ba * 2.0 - 1.0) * uFlowMaxDisp * flowScale;

  vec3 warpHi = sampleFlowWarp(uv, alpha, subMask);
  vec3 aiMid = texture(uAiMidTex, uv).rgb;
  vec3 prevCol = texture(uPrevTex, uv).rgb;
  vec3 currCol = texture(uCurrTex, uv).rgb;

  // 高解析度微細節融合至 RIFE 中點幀
  vec3 warpMid = sampleFlowWarp(uv, 0.5, subMask);
  vec3 hiDetail = clamp(warpMid - mix(prevCol, currCol, 0.5), vec3(-0.07), vec3(0.07));
  vec3 aiMidSharp = clamp(aiMid + hiDetail * 0.42, 0.0, 1.0);

  // 分段光流對齊插值：[0, 0.5] 在 prev ↔ aiMid 之間沿光流微對齊；[0.5, 1.0] 在 aiMid ↔ curr 之間沿光流微對齊
  vec3 piecewise;
  if (alpha < 0.5) {
    float t = clamp(alpha * 2.0, 0.0, 1.0);
    vec3 pWarped = texture(uPrevTex, clamp(uv - f01 * (alpha * 0.75), vec2(0.001), vec2(0.999))).rgb;
    vec3 mWarped = texture(uAiMidTex, clamp(uv + f01 * ((0.5 - alpha) * 0.5), vec2(0.001), vec2(0.999))).rgb;
    mWarped = clamp(mWarped + hiDetail * 0.42, 0.0, 1.0);
    piecewise = mix(pWarped, mWarped, smoothstep(0.0, 1.0, t));
  } else {
    float t = clamp((alpha - 0.5) * 2.0, 0.0, 1.0);
    vec3 mWarped = texture(uAiMidTex, clamp(uv - f10 * ((alpha - 0.5) * 0.5), vec2(0.001), vec2(0.999))).rgb;
    mWarped = clamp(mWarped + hiDetail * 0.42, 0.0, 1.0);
    vec3 cWarped = texture(uCurrTex, clamp(uv - f10 * ((1.0 - alpha) * 0.75), vec2(0.001), vec2(0.999))).rgb;
    piecewise = mix(mWarped, cWarped, smoothstep(0.0, 1.0, t));
  }

  float midWeight = 1.0 - abs(alpha * 2.0 - 1.0);
  vec3 outCol = mix(warpHi, piecewise, clamp(midWeight * 0.85 + 0.15, 0.0, 1.0));
  // 字幕區強烈保護：直接以最近原生幀穩固顯示字幕
  if (subMask > 0.01) {
    vec3 crispSub = alpha < 0.5 ? prevCol : currCol;
    outCol = mix(outCol, crispSub, subMask * 0.9);
  }
  return outCol;
}

void main() {
  // 畫面座標垂直翻轉（FBO 紋理 Y 軸與 HTML <video> 方向一致）
  vec2 uv = vec2(vUv.x, 1.0 - vUv.y);
  vec3 col;

  if (uAbCompare == 1 && uv.x < uAbPos) {
    col = texture(uOriginalTex, uv).rgb;
  } else {
    float a = clamp(uAlpha, 0.0, 1.0);
    float subMask = computeSubtitleMask(uv);
    if (uInterpKind == 1) {
      float s = smoothstep(0.0, 1.0, a);
      col = mix(texture(uPrevTex, uv).rgb, texture(uCurrTex, uv).rgb, s);
    } else if (uInterpKind == 2) {
      col = sampleFlowWarp(uv, a, subMask);
    } else if (uInterpKind == 3) {
      col = sampleAiMidHybrid(uv, a, subMask);
    } else {
      col = texture(uCurrTex, uv).rgb;
    }
    if (uGrain > 0.001) {
      col = applyFilmGrain(col, gl_FragCoord.xy, uGrain, uGrainSeed);
    }
    if (uDither == 1) {
      col = tpdfDither(col, gl_FragCoord.xy);
    }
  }
  fragColor = vec4(col, 1.0);
}
`

/* ---------- 動態狀態控制器（FPS 估算、場景切換、四段自動降級） ---------- */

const DEGRADE_LADDER: FpsInterpMode[] = ['ai_high', 'ai_low', 'webgl_flow', 'smooth']

const STANDARD_FPS = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60]

function snapFps(raw: number): number {
  for (const s of STANDARD_FPS) {
    if (Math.abs(raw - s) <= 0.65) return s
  }
  return Math.round(raw * 10) / 10
}

export interface FpsRuntimeStats {
  nativeFps: number
  monitorHz: number
  targetFps: number
  effectiveMode: FpsInterpMode
  bypassReason: string | null
  isSceneCut: boolean
  isStatic: boolean
  lastInferMs: number
}

export class FpsDynamicController {
  private nativeFps = 24
  private nativeFpsReady = false
  private lastMediaTime = -1
  private lastNativePerfMs = 0

  private monitorHz = 60
  private lastRafMs = 0
  private lastPresentedRafMs = 0

  private effectiveMode: FpsInterpMode = 'off'
  private requestedMode: FpsInterpMode = 'off'
  private overloadStreak = 0
  private recoverSinceMs = 0
  private lastInferMs = 0

  private prevThumbLuma: Uint8Array | null = null
  private prevThumbHist = new Float32Array(8)
  private isSceneCut = false
  private isStatic = false

  private onTierChange?: (effective: FpsInterpMode, requested: FpsInterpMode, degraded: boolean) => void

  constructor(opts?: {
    onTierChange?: (effective: FpsInterpMode, requested: FpsInterpMode, degraded: boolean) => void
  }) {
    this.onTierChange = opts?.onTierChange
  }

  setRequestedMode(mode: FpsInterpMode): void {
    this.requestedMode = mode
    this.effectiveMode = mode
    this.overloadStreak = 0
    this.recoverSinceMs = 0
  }

  resetStream(): void {
    this.lastMediaTime = -1
    this.lastNativePerfMs = 0
    this.nativeFpsReady = false
    this.prevThumbLuma = null
    this.isSceneCut = false
    this.isStatic = false
    this.overloadStreak = 0
    this.recoverSinceMs = 0
  }

  /** 在 requestVideoFrameCallback 呼叫，更新原生 FPS 估算 */
  onNativeVideoFrame(mediaTime: number, nowMs: number): boolean {
    if (this.lastMediaTime >= 0) {
      const dtMedia = mediaTime - this.lastMediaTime
      // 忽略重複回呼或 seek 造成的跳躍
      if (dtMedia <= 0.002) return false
      if (dtMedia > 0.008 && dtMedia < 0.25) {
        const instFps = 1 / dtMedia
        this.nativeFps = this.nativeFpsReady ? this.nativeFps * 0.82 + instFps * 0.18 : instFps
        this.nativeFpsReady = true
      }
    }
    this.lastMediaTime = mediaTime
    this.lastNativePerfMs = nowMs
    return true
  }

  /** 在 requestAnimationFrame 呼叫，估算螢幕更新率 */
  onDisplayRaf(nowMs: number): void {
    if (this.lastRafMs > 0) {
      const dt = nowMs - this.lastRafMs
      if (dt >= 3.5 && dt <= 35) {
        const hz = 1000 / dt
        this.monitorHz = this.monitorHz * 0.92 + hz * 0.08
      }
    }
    this.lastRafMs = nowMs
  }

  /**
   * 場景切換（Scene Cut）與靜止畫面偵測。
   * 接受低解析度 RGBA8 陣列（以步長取樣至 ~1000 像素，耗時 < 0.05ms）。
   */
  analyzeFramePair(rgba: Uint8Array, w: number, h: number, enabled: boolean): { sceneCut: boolean; staticFrame: boolean } {
    if (!enabled || w <= 0 || h <= 0) {
      this.isSceneCut = false
      this.isStatic = false
      return { sceneCut: false, staticFrame: false }
    }

    const totalPx = w * h
    const step = Math.max(1, Math.floor(totalPx / 960))
    const sampleCount = Math.ceil(totalPx / step)
    const currLuma = new Uint8Array(sampleCount)
    const currHist = new Float32Array(8)

    let idx = 0
    for (let p = 0; p < totalPx && idx < sampleCount; p += step, idx++) {
      const o = p * 4
      const y = (rgba[o] * 54 + rgba[o + 1] * 183 + rgba[o + 2] * 19) >> 8
      currLuma[idx] = y
      currHist[y >> 5] += 1
    }

    const invN = 1 / Math.max(1, idx)
    for (let b = 0; b < 8; b++) currHist[b] *= invN

    if (!this.prevThumbLuma || this.prevThumbLuma.length !== currLuma.length) {
      this.prevThumbLuma = currLuma
      this.prevThumbHist.set(currHist)
      this.isSceneCut = false
      this.isStatic = false
      return { sceneCut: false, staticFrame: false }
    }

    let sad = 0
    for (let i = 0; i < idx; i++) {
      sad += Math.abs(currLuma[i] - this.prevThumbLuma[i])
    }
    const mad = sad * invN

    let histDiff = 0
    for (let b = 0; b < 8; b++) {
      histDiff += Math.abs(currHist[b] - this.prevThumbHist[b])
    }

    this.prevThumbLuma = currLuma
    this.prevThumbHist.set(currHist)

    this.isSceneCut = mad > 29 || histDiff > 0.38
    this.isStatic = mad < 0.65
    return { sceneCut: this.isSceneCut, staticFrame: this.isStatic }
  }

  /** 回報一次推論／渲染耗時，驅動四段式動態效能降級與自動回升 */
  reportPerf(costMs: number, autoDegrade: boolean, nowMs: number): void {
    this.lastInferMs = costMs
    if (!autoDegrade || this.requestedMode === 'off') return

    const frameBudgetMs = 1000 / Math.max(15, this.getSnappedNativeFps())
    const overloaded = costMs > frameBudgetMs * 0.92

    if (overloaded) {
      this.overloadStreak++
      this.recoverSinceMs = 0
      if (this.overloadStreak >= 3) {
        this.overloadStreak = 0
        const curIdx = DEGRADE_LADDER.indexOf(this.effectiveMode)
        if (curIdx >= 0 && curIdx < DEGRADE_LADDER.length - 1) {
          this.effectiveMode = DEGRADE_LADDER[curIdx + 1]
          this.onTierChange?.(this.effectiveMode, this.requestedMode, true)
        }
      }
      return
    }

    this.overloadStreak = 0
    // 若處於降級狀態且連續 8 秒負載低於 55%，自動回升一階
    if (this.effectiveMode !== this.requestedMode && costMs < frameBudgetMs * 0.55) {
      if (this.recoverSinceMs === 0) {
        this.recoverSinceMs = nowMs
      } else if (nowMs - this.recoverSinceMs >= 8000) {
        this.recoverSinceMs = 0
        const curIdx = DEGRADE_LADDER.indexOf(this.effectiveMode)
        const reqIdx = DEGRADE_LADDER.indexOf(this.requestedMode)
        if (curIdx > reqIdx && curIdx > 0) {
          this.effectiveMode = DEGRADE_LADDER[curIdx - 1]
          this.onTierChange?.(this.effectiveMode, this.requestedMode, false)
        }
      }
    } else {
      this.recoverSinceMs = 0
    }
  }

  /** 強制立即降級（例如 AI 模型未就緒或 DirectML 推論失敗時） */
  fallbackFromAi(): void {
    if (isAiInterpMode(this.effectiveMode)) {
      this.effectiveMode = 'webgl_flow'
      this.overloadStreak = 0
      this.recoverSinceMs = 0
    }
  }

  getSnappedNativeFps(): number {
    return snapFps(this.nativeFps)
  }

  getTargetFps(target: FpsTargetMode): number {
    const mon = Math.max(30, Math.round(this.monitorHz))
    const nat = this.getSnappedNativeFps()
    if (target === '60') return Math.min(60, mon)
    if (target === '120') return Math.min(120, mon)
    if (target === '2x') return Math.min(Math.round(nat * 2), mon)
    return mon
  }

  /** 決定這次螢幕刷新是否需要重繪（遵守使用者指定的 60 / 2× 上限） */
  shouldPresentDisplay(nowMs: number, target: FpsTargetMode): boolean {
    const targetFps = this.getTargetFps(target)
    const minInterval = (1000 / Math.max(24, targetFps)) * 0.88
    if (this.lastPresentedRafMs > 0 && nowMs - this.lastPresentedRafMs < minInterval) {
      return false
    }
    this.lastPresentedRafMs = nowMs
    return true
  }

  /** 計算目前螢幕刷新落在 prev(0) → curr(1) 之間的相位 alpha */
  computeAlpha(nowMs: number, playbackRate: number): number {
    if (this.lastNativePerfMs <= 0) return 1
    const effNative = Math.max(12, this.nativeFps * Math.max(0.25, playbackRate))
    const intervalMs = 1000 / effNative
    const elapsed = nowMs - this.lastNativePerfMs
    return Math.min(1, Math.max(0, elapsed / intervalMs))
  }

  evaluateBypass(params: FpsInterpParams, video: HTMLVideoElement): string | null {
    if (params.mode === 'off' || this.effectiveMode === 'off') return 'off'
    if (video.paused || video.ended) return 'paused'
    if (params.rateBypass && video.playbackRate > 1.25) return 'playbackRate'
    const targetFps = this.getTargetFps(params.target)
    if (this.nativeFpsReady && this.getSnappedNativeFps() >= targetFps - 1.5) return 'nativeHighFps'
    if (params.sceneCutGuard && this.isSceneCut) return 'sceneCut'
    if (params.sceneCutGuard && this.isStatic) return 'static'
    return null
  }

  getEffectiveMode(): FpsInterpMode {
    return this.effectiveMode
  }

  getStats(params: FpsInterpParams, video: HTMLVideoElement): FpsRuntimeStats {
    return {
      nativeFps: this.getSnappedNativeFps(),
      monitorHz: Math.round(this.monitorHz),
      targetFps: this.getTargetFps(params.target),
      effectiveMode: this.effectiveMode,
      bypassReason: this.evaluateBypass(params, video),
      isSceneCut: this.isSceneCut,
      isStatic: this.isStatic,
      lastInferMs: this.lastInferMs
    }
  }
}
