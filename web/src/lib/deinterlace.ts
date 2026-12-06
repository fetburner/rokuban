import type { PlayerDeinterlacer, Scan } from '@mpeg2toh264/player'
import { FRAGMENT_SHADER } from '@rokuban/mesa-deint'

type VideoState = PlayerDeinterlacer['videoTimeline'][number]

// 頂点を持たずに画面全体を覆う三角形 1 枚。
const VERTEX_SHADER = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`

/**
 * scanAt は media 時刻 `seconds` に表示している絵の走査方式を返す。
 * player が知らせる前は null（player は知らせが来るまで解除を求めたとおりに扱う）。
 */
export function scanAt(timeline: readonly VideoState[], seconds: number): Scan | null {
  let scan: Scan | null = null
  for (const state of timeline) {
    if (state.start > seconds) break
    if (state.scan) scan = state.scan
  }
  return scan
}

/**
 * createDeinterlacer は `<video>` の上に WebGL2 の canvas を重ね、インターレースの絵を
 * フレームごとに解除して描く（`@rokuban/mesa-deint` の動き適応型）。
 *
 * `requestVideoFrameCallback` か WebGL2 が無い環境では何もせず（`running` が false）、
 * 素の `<video>` が見える。ここで例外を投げると player が error を出して読み込みごと
 * 失敗するので、作れないときも投げない。
 */
export function createDeinterlacer(video: HTMLVideoElement): PlayerDeinterlacer {
  return new MotionAdaptiveDeinterlacer(video)
}

type GLState = {
  gl: WebGL2RenderingContext
  program: WebGLProgram
  // [0] が今のフレーム、[1] が 1 つ前のフレーム。
  textures: [WebGLTexture, WebGLTexture]
  keep: WebGLUniformLocation | null
  history: WebGLUniformLocation | null
  out: WebGLUniformLocation | null
}

class MotionAdaptiveDeinterlacer implements PlayerDeinterlacer {
  videoTimeline: readonly VideoState[] = []
  readonly #video: HTMLVideoElement
  readonly #canvas: HTMLCanvasElement
  #gl: GLState | null
  #enabled = false
  #frameRequest: number | null = null
  #scan: Scan | null = null
  #hasHistory = false
  // 最後に描いたフレームの presentedFrames。シェーダーは 1 つ前のフレームとの差で動きを見る（Mesa の前提）。
  // 通知が飛んで 2 つ以上前のフレームと比べると、周期的な動きを静止と見て縞を残すので、そのときは履歴を使わない。
  #drawnFrame: number | null = null
  readonly #resize: ResizeObserver | null

  constructor(video: HTMLVideoElement) {
    this.#video = video
    this.#canvas = document.createElement('canvas')
    this.#canvas.setAttribute('aria-hidden', 'true')
    this.#canvas.style.cssText = 'position:absolute;pointer-events:none;visibility:hidden'
    this.#gl = typeof video.requestVideoFrameCallback === 'function' ? setUpGL(this.#canvas) : null
    this.#resize = this.#gl && typeof ResizeObserver === 'function' ? new ResizeObserver(this.#layout) : null
    this.#canvas.addEventListener('webglcontextlost', this.#onContextLost)
    video.addEventListener('seeking', this.#forgetHistory)
    video.addEventListener('emptied', this.#forgetHistory)
    installDiag(this, video)
  }

  diagSize: [number, number] = [0, 0]
  // 検証用（#2504）。本番の差分には入れない。
  diagTextures(): unknown {
    const state = this.#gl
    if (!state) return null
    const { gl, textures } = state
    const [w, h] = this.diagSize
    const fb = gl.createFramebuffer()
    const read = (tex: WebGLTexture) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
      const buf = new Uint8Array(w * h * 4)
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf)
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      return buf
    }
    const cur = read(textures[0])
    const prev = read(textures[1])
    let diffBytes = 0
    let sumAbs = 0
    let evenDiff = 0
    let oddDiff = 0
    for (let i = 0; i < cur.length; i++) {
      const d = Math.abs(cur[i]! - prev[i]!)
      if (d !== 0) {
        diffBytes++
        sumAbs += d
        const row = Math.floor(i / (w * 4))
        if (row % 2 === 0) evenDiff += d
        else oddDiff += d
      }
    }
    let curSum = 0
    for (let i = 0; i < cur.length; i += 4) curSum += cur[i]!
    gl.deleteFramebuffer(fb)
    return { w, h, diffBytes, sumAbs, evenDiff, oddDiff, curMean: curSum / (cur.length / 4), hasHistory: this.#hasHistory, drawnFrame: this.#drawnFrame }
  }

  get running(): boolean {
    return this.#enabled && this.#gl !== null
  }

  get scan(): Scan | null {
    return this.#scan
  }

  get enabled(): boolean {
    return this.#enabled
  }

  set enabled(enabled: boolean) {
    if (enabled === this.#enabled) return
    this.#enabled = enabled
    if (!this.#gl) return
    if (enabled) {
      if (!this.#canvas.isConnected) this.#video.after(this.#canvas)
      this.#resize?.observe(this.#video)
      this.#layout()
      this.#frameRequest ??= this.#video.requestVideoFrameCallback(this.#onFrame)
    } else {
      this.#stop()
    }
  }

  destroy(): void {
    this.#enabled = false
    this.#stop()
    this.#resize?.disconnect()
    this.#video.removeEventListener('seeking', this.#forgetHistory)
    this.#video.removeEventListener('emptied', this.#forgetHistory)
    this.#canvas.removeEventListener('webglcontextlost', this.#onContextLost)
    this.#canvas.remove()
    const state = this.#gl
    this.#gl = null
    if (state) {
      state.gl.deleteTexture(state.textures[0])
      state.gl.deleteTexture(state.textures[1])
      state.gl.deleteProgram(state.program)
      state.gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
  }

  #stop(): void {
    if (this.#frameRequest !== null) this.#video.cancelVideoFrameCallback(this.#frameRequest)
    this.#frameRequest = null
    this.#resize?.disconnect()
    this.#forgetHistory()
    this.#canvas.style.visibility = 'hidden'
  }

  #forgetHistory = () => {
    this.#hasHistory = false
    this.#drawnFrame = null
  }

  #onContextLost = () => {
    this.#gl = null
    this.#stop()
  }

  #layout = () => {
    const video = this.#video
    const style = this.#canvas.style
    style.left = `${video.offsetLeft}px`
    style.top = `${video.offsetTop}px`
    style.width = `${video.offsetWidth}px`
    style.height = `${video.offsetHeight}px`
    const computed = getComputedStyle(video)
    style.objectFit = computed.objectFit
    style.borderRadius = computed.borderRadius
  }

  #onFrame = (_now: number, metadata: VideoFrameCallbackMetadata) => {
    this.#frameRequest = null
    const state = this.#gl
    if (!this.#enabled || !state) return
    this.#frameRequest = this.#video.requestVideoFrameCallback(this.#onFrame)
    const scan = scanAt(this.videoTimeline, metadata.mediaTime)
    this.#scan = scan
    if (scan && !scan.interlaced) {
      this.#forgetHistory()
      this.#canvas.style.visibility = 'hidden'
      return
    }
    if (this.#drawnFrame === null || metadata.presentedFrames !== this.#drawnFrame + 1) this.#hasHistory = false
    this.diagSize = [metadata.width, metadata.height]
    const usedHistory = this.#hasHistory
    const drew = this.#draw(state, scan?.topFieldFirst ?? true)
    if (drew) this.#drawnFrame = metadata.presentedFrames
    diagLog({ k: 'draw', pf: metadata.presentedFrames, mt: metadata.mediaTime, ct: this.#video.currentTime, paused: this.#video.paused, hist: usedHistory, drew, w: metadata.width, h: metadata.height })
  }

  #draw({ gl, program, textures, keep, history, out }: GLState, topFieldFirst: boolean): boolean {
    const video = this.#video
    const width = video.videoWidth
    const height = video.videoHeight
    if (width === 0 || height === 0) return false
    if (this.#canvas.width !== width || this.#canvas.height !== height) {
      this.#canvas.width = width
      this.#canvas.height = height
      this.#hasHistory = false
    }
    textures.reverse()
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, textures[1])
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, textures[0])
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video)
    gl.viewport(0, 0, width, height)
    gl.useProgram(program)
    gl.uniform1i(keep, topFieldFirst ? 0 : 1)
    gl.uniform1i(history, this.#hasHistory ? 1 : 0)
    gl.uniform2f(out, width, height)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    this.#hasHistory = true
    this.#canvas.style.visibility = 'visible'
    return true
  }
}

function setUpGL(canvas: HTMLCanvasElement): GLState | null {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false })
  if (!gl) return null
  const program = gl.createProgram()
  for (const [type, source] of [
    [gl.VERTEX_SHADER, VERTEX_SHADER],
    [gl.FRAGMENT_SHADER, FRAGMENT_SHADER],
  ] as const) {
    const shader = gl.createShader(type)
    if (!shader) return null
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    gl.attachShader(program, shader)
    gl.deleteShader(shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    console.warn('deinterlace: shader link failed', gl.getProgramInfoLog(program))
    return null
  }
  const texture = () => {
    const t = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, t)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return t
  }
  gl.useProgram(program)
  gl.uniform1i(gl.getUniformLocation(program, 'uCur'), 0)
  gl.uniform1i(gl.getUniformLocation(program, 'uPrev'), 1)
  return {
    gl,
    program,
    textures: [texture(), texture()],
    keep: gl.getUniformLocation(program, 'uKeep'),
    history: gl.getUniformLocation(program, 'uHistory'),
    out: gl.getUniformLocation(program, 'uOut'),
  }
}

// 検証用（#2504）。
function diagLog(entry: Record<string, unknown>): void {
  const g = globalThis as unknown as { __deintDiag?: unknown[] }
  ;(g.__deintDiag ??= []).push({ t: Math.round(performance.now()), ...entry })
}

function installDiag(self: MotionAdaptiveDeinterlacer, video: HTMLVideoElement): void {
  ;(globalThis as unknown as { __deint?: unknown }).__deint = self
  for (const name of ['play', 'playing', 'pause', 'seeking', 'seeked', 'emptied', 'waiting', 'stalled', 'canplay', 'ended', 'error', 'loadeddata']) {
    video.addEventListener(name, () => diagLog({ k: 'ev', name, ct: video.currentTime }))
  }
  if (typeof video.requestVideoFrameCallback === 'function') {
    const probe = (_now: number, m: VideoFrameCallbackMetadata) => {
      diagLog({ k: 'probe', pf: m.presentedFrames, mt: m.mediaTime, ct: video.currentTime, paused: video.paused })
      video.requestVideoFrameCallback(probe)
    }
    video.requestVideoFrameCallback(probe)
  }
}
