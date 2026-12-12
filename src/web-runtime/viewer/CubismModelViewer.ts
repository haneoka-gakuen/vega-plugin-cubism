import {
  AdvCubismModel,
  AdvHarmonicMotionController,
  cubismPlaybackSteps,
  CubismViewerPlaybackState,
  DEFAULT_UNITY_CUBISM_LIGHTING,
  Matrix4,
  UnityTargetFrameClock,
  acquireCubismShaderContext,
  releaseCubismShaderContext,
  type AdvCubismMotionPositionOptions,
  type AdvHarmonicMotionData,
  type CubismDrawableBounds,
  type CubismParameterValue,
  type CubismPartValue,
  type UnityCubismLightingState,
} from "../runtime-bridge";
import {
  resolveCubismOrthographicCaptureMatrix,
  type CubismModelViewerOrthographicCapture,
} from "./CubismCaptureProjection";
import { createOwnedAbortSignal, type OwnedAbortSignal } from "../rendering/cubism/CubismResourceCache";
import { normalizeCubismTextureVariants, type CubismTextureVariant } from "../../runtime/CubismTextureVariant";

const DEFAULT_TARGET_FRAME_RATE = 60;
const VISIBLE_MODEL_FILL = 0.93;
const FOCUS_MAX_SPEED = 40 / 7.5;
const FOCUS_TIME_CONSTANT = 0.15;
const FOCUS_SETTLE_DISTANCE = 1e-5;
const FALLBACK_FOCUS_ANCHOR_HEIGHT_RATIO = 0.75;

interface CubismViewerParameterDefault {
  readonly defaultValue: number;
  readonly minimum: number;
  readonly maximum: number;
}

export interface CubismModelViewerLoadOptions {
  readonly modelUrl: string;
  readonly textureVariants?: readonly CubismTextureVariant[];
  readonly allowLossyTextureVariants?: boolean;
  readonly harmonicMotion?: AdvHarmonicMotionData | null;
  readonly defaultMotionName?: string;
  /**
   * Start and repeat the authored idle automatically. Interactive hosts can
   * disable this and use explicit motion/loop controls instead.
   */
  readonly autoIdleMotion?: boolean;
  readonly defaultExpressionName?: string;
  readonly signal?: AbortSignal;
  readonly physics?: boolean;
  readonly lighting?: UnityCubismLightingState;
  readonly maskBufferSize?: number;
  readonly anisotropy?: number;
}

export interface CubismModelViewerOptions {
  readonly canvas: HTMLCanvasElement;
  /** Host owns the context and submits each manual capture to a framebuffer. */
  readonly sharedContext?: WebGL2RenderingContext;
  readonly targetFrameRate?: number;
  readonly orthographicCapture?: CubismModelViewerOrthographicCapture;
  readonly frameControl?: "automatic" | "manual";
  readonly onFrame?: () => void;
  readonly onContextLost?: () => void;
  readonly onContextRestored?: () => void;
  readonly onError?: (error: unknown) => void;
}

export interface CubismModelViewerTransform {
  readonly offsetX?: number;
  readonly offsetY?: number;
  readonly scale?: number;
}

export interface CubismModelViewerFocusAnchor {
  /** Model-local X coordinate, in the same Unity/Cubism space as drawable vertices. */
  readonly x?: number;
  /** Model-local Y coordinate, in the same Unity/Cubism space as drawable vertices. */
  readonly y?: number;
}

/** Per-call transport restoration policy; explicit values override viewer loop state. */
export type CubismModelViewerMotionPositionOptions = AdvCubismMotionPositionOptions;

/** Scoped playback behavior for an interactive motion request. */
export interface CubismModelViewerMotionPlaybackOptions {
  readonly oneShot?: boolean;
}

function finite(value: unknown, fallback = 0): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function safeDimension(value: unknown): number {
  return Math.max(1, Math.round(finite(value, 1)));
}

function abortError(modelUrl: string): Error {
  const error = new Error(`Cubism model loading was aborted: ${modelUrl}`);
  error.name = "AbortError";
  return error;
}

/**
 * Standalone Three/WebGL2 adapter for the same Cubism model implementation
 * used by the Unity ADV story scene. The class owns the render loop, resize,
 * context recovery and model resources; UI state stays in the Vue host.
 */
export class CubismModelViewer {
  private readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext;
  private readonly shared: boolean;
  private targetFrameRate: number;
  private readonly orthographicCapture?: CubismModelViewerOrthographicCapture;
  private readonly automaticFrameControl: boolean;
  private readonly frameClock = new UnityTargetFrameClock();
  private readonly harmonicMotion = new AdvHarmonicMotionController();
  private readonly mvp = new Matrix4();
  private readonly onFrame?: () => void;
  private readonly onContextLostCallback?: () => void;
  private readonly onContextRestoredCallback?: () => void;
  private readonly onError?: (error: unknown) => void;
  private model: AdvCubismModel | null = null;
  private loadOptions: CubismModelViewerLoadOptions | null = null;
  private currentModelBounds: CubismDrawableBounds | null = null;
  private readonly partOpacityOverrides = new Map<string, number>();
  private parameterOverrides: Readonly<Record<string, number>> = {};
  private effectiveParameterOverrides: Readonly<Record<string, number>> = {};
  private readonly viewerParameterDefaults = new Map<string, CubismViewerParameterDefault>();
  private eyeBlinkParameterIds: readonly string[] = [];
  private standardBreathParameterId: string | null = null;
  private focusTargetX = 0;
  private focusTargetY = 0;
  private focusX = 0;
  private focusY = 0;
  private loopMotionName = "";
  private width = 1;
  private height = 1;
  private offsetX = 0;
  private offsetY = 0;
  private modelScale = 1;
  private breathEnabled = true;
  private eyeBlinkEnabled = true;
  private poseFrozen = false;
  private posePhysics = false;
  private readonly customMotions = new Map<string, { data: unknown; fadeIn?: number; fadeOut?: number }>();
  private partCanvas?: HTMLCanvasElement;
  private clearColor: readonly [number, number, number, number] = [0, 0, 0, 0];
  private readonly playback = new CubismViewerPlaybackState();
  private paused = false;
  private contextLost = false;
  private shaderContext: ReturnType<typeof acquireCubismShaderContext> | null = null;
  private renderFaulted = false;
  private destroyed = false;
  private animationFrame = 0;
  private previousFrameTime = 0;
  private loadGeneration = 0;
  private loadAbort: OwnedAbortSignal | null = null;
  private oneShotMotionPreview: {
    readonly loopMotionName: string;
  } | null = null;
  private autoIdleMotion = true;
  private recoveryState: {
    readonly parameters: Readonly<Record<string, number>>;
    readonly parts: readonly CubismPartValue[];
    readonly loopMotionName: string;
    readonly motions: Map<string, { data: unknown; fadeIn?: number; fadeOut?: number }>;
    readonly playback: ReturnType<CubismModelViewer["motionPlayback"]>;
    readonly pose: {
      readonly parameters: readonly CubismParameterValue[];
      readonly parts: readonly CubismPartValue[];
    } | null;
  } | null = null;

  constructor(options: CubismModelViewerOptions) {
    this.canvas = options.canvas;
    this.shared = !!options.sharedContext;
    if (this.shared && (options.frameControl !== "manual" || options.sharedContext!.canvas !== this.canvas))
      throw new Error("Shared Cubism rendering requires manual frames on the host canvas");
    this.targetFrameRate = Math.max(1, finite(options.targetFrameRate, DEFAULT_TARGET_FRAME_RATE));
    this.orthographicCapture = options.orthographicCapture;
    this.automaticFrameControl = options.frameControl !== "manual";
    this.onFrame = options.onFrame;
    this.onContextLostCallback = options.onContextLost;
    this.onContextRestoredCallback = options.onContextRestored;
    this.onError = options.onError;

    const context =
      options.sharedContext ??
      this.canvas.getContext("webgl2", {
        alpha: true,
        antialias: true,
        depth: false,
        premultipliedAlpha: true,
        powerPreference: "high-performance",
        preserveDrawingBuffer: false,
        stencil: false,
      });
    if (!context) throw new Error("The Live2D model viewer requires WebGL2");
    this.gl = context;
    if (!this.shared) this.gl.clearColor(0, 0, 0, 0);
    this.acquireShaderContext();
    this.canvas.addEventListener("webglcontextlost", this.handleContextLost, false);
    this.canvas.addEventListener("webglcontextrestored", this.handleContextRestored, false);
    this.previousFrameTime = performance.now();
    if (this.automaticFrameControl) this.animationFrame = requestAnimationFrame(this.animate);
  }

  get ready(): boolean {
    return Boolean(this.model) && !this.contextLost && !this.renderFaulted && !this.destroyed;
  }

  get isMotionPlaying(): boolean {
    return this.model?.isMotionPlaying ?? false;
  }

  /** True while the requested motion is still loading or playing. */
  get isMotionBusy(): boolean {
    return this.model?.isMotionBusy ?? false;
  }

  get motionNames(): readonly string[] {
    return this.model ? [...this.model.motions.keys()] : [];
  }

  get expressionNames(): readonly string[] {
    return this.model ? [...this.model.expressions.keys()] : [];
  }

  /** Stable load-time bounds used by hosts to compose a multi-model stage. */
  get modelBounds(): CubismDrawableBounds | null {
    return this.currentModelBounds;
  }

  async load(options: CubismModelViewerLoadOptions): Promise<void> {
    if (this.destroyed) throw new Error("A destroyed Cubism model viewer cannot load a model");
    if (options.signal?.aborted) throw abortError(options.modelUrl);
    const generation = ++this.loadGeneration;
    this.loadAbort?.abort();
    const loadAbort = createOwnedAbortSignal(options.signal);
    this.loadAbort = loadAbort;
    this.recoveryState = null;
    this.loadOptions = {
      ...options,
      ...(options.textureVariants ? { textureVariants: normalizeCubismTextureVariants(options.textureVariants) } : {}),
    };
    this.autoIdleMotion = options.autoIdleMotion ?? true;
    this.renderFaulted = false;
    this.releaseModel();
    this.harmonicMotion.configure(options.harmonicMotion);
    this.frameClock.reset();
    this.loopMotionName = "";

    const model = await AdvCubismModel.create({
      gl: this.gl,
      modelUrl: options.modelUrl,
      textureVariants: this.loadOptions.textureVariants,
      allowLossyTextureVariants: options.allowLossyTextureVariants === true,
      defaultMotionName: options.defaultMotionName,
      maskBufferSize: options.maskBufferSize,
      anisotropy: options.anisotropy,
      physics: options.physics ?? true,
      breath: false,
      lighting: options.lighting ?? DEFAULT_UNITY_CUBISM_LIGHTING,
      signal: loadAbort.signal,
    });
    if (this.destroyed || generation !== this.loadGeneration || this.contextLost || options.signal?.aborted) {
      model.release();
      return;
    }

    this.model = model;
    this.cacheViewerChannelDefaults(model);
    model.setDefaultMotionRestartSuppressed(!this.autoIdleMotion);
    this.playback.apply(model);
    model.setEyeBlinkEnabled(this.eyeBlinkEnabled);
    model.setFrozenPhysics(this.posePhysics);
    model.setMotionClockFrozen(this.poseFrozen);
    model.setAnimationTimeFrozen(this.poseFrozen || this.paused);
    model.setPaused(this.paused);
    this.harmonicMotion.setPaused(this.paused || this.poseFrozen);
    if (this.autoIdleMotion && options.defaultMotionName) model.playMotion(options.defaultMotionName);
    if (options.defaultExpressionName) model.playExpression(options.defaultExpressionName);
    model.primeInitialFrame({
      overrides: this.effectiveParameterOverrides,
      blends: this.breathEnabled ? this.harmonicMotion.current(model) : [],
    });
    this.currentModelBounds = model.drawableBounds(true) ?? model.drawableBounds(false) ?? model.canvasBounds();
    this.updateProjection();
    this.render();
  }

  unload(): void {
    this.loadGeneration += 1;
    this.loadAbort?.abort();
    this.loadAbort = null;
    this.loadOptions = null;
    this.recoveryState = null;
    this.releaseModel();
    if (!this.shared) this.clear();
  }

  setSize(pixelWidth: number, pixelHeight: number): void {
    const width = safeDimension(pixelWidth);
    const height = safeDimension(pixelHeight);
    if (this.width === width && this.height === height) return;
    this.width = width;
    this.height = height;
    if (this.shared) {
      this.updateProjection();
      return;
    }
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    this.gl.viewport(0, 0, width, height);
    this.updateProjection();
    this.render();
  }

  setTransform(transform: CubismModelViewerTransform): void {
    this.offsetX = finite(transform.offsetX, this.offsetX);
    this.offsetY = finite(transform.offsetY, this.offsetY);
    this.modelScale = Math.max(0.001, finite(transform.scale, this.modelScale));
    this.updateProjection();
    this.render();
  }

  setPaused(paused: boolean): void {
    const next = Boolean(paused);
    if (this.paused === next) return;
    this.paused = next;
    if (next) {
      this.model?.setAnimationTimeFrozen(true);
      this.model?.setPaused(true);
      this.harmonicMotion.setPaused(true);
    } else {
      // Native Resume restarts harmonic channel zero before expression reset
      // and dispatch of the pause-time motion/expression slots.
      if (!this.poseFrozen) this.harmonicMotion.setPaused(false);
      this.model?.setPaused(false);
      this.model?.setAnimationTimeFrozen(this.poseFrozen);
    }
    this.frameClock.reset();
    this.previousFrameTime = performance.now();
  }

  /** Change the Unity-equivalent model update cadence without rebuilding it. */
  setTargetFrameRate(rate: number): void {
    const next = Math.max(1, finite(rate, DEFAULT_TARGET_FRAME_RATE));
    if (this.targetFrameRate === next) return;
    this.targetFrameRate = next;
    this.frameClock.reset();
    this.previousFrameTime = performance.now();
  }

  /** Set authored motion and auto-blink speed without changing render cadence. */
  setPlaybackSpeed(rate: number): void {
    if (!this.playback.set(rate, this.model)) return;
    this.frameClock.reset();
    this.previousFrameTime = performance.now();
  }

  setBreathEnabled(enabled: boolean): void {
    this.breathEnabled = Boolean(enabled);
    this.refreshEffectiveParameterOverrides();
    this.evaluateWithoutAdvancing();
  }

  setEyeBlinkEnabled(enabled: boolean): void {
    this.eyeBlinkEnabled = Boolean(enabled);
    this.model?.setEyeBlinkEnabled(this.eyeBlinkEnabled);
    this.refreshEffectiveParameterOverrides();
    this.evaluateWithoutAdvancing();
  }

  /**
   * Pose mode: hold every authored and procedural animation channel still,
   * including physics, Cubism pose fades, blink, harmonic sway, and focus
   * integration. The stage continues drawing the same frozen frame.
   */
  setPoseFrozen(frozen: boolean, options: { physics?: boolean } = {}): void {
    const next = Boolean(frozen);
    const physics = next && options.physics === true;
    if (this.poseFrozen === next && this.posePhysics === physics) return;
    this.posePhysics = physics;
    this.model?.setFrozenPhysics(physics);
    this.poseFrozen = next;
    this.harmonicMotion.setPaused(next || this.paused);
    this.model?.setMotionClockFrozen(next);
    this.model?.setAnimationTimeFrozen(next || this.paused);
    if (!next) {
      this.frameClock.reset();
      this.previousFrameTime = performance.now();
    }
    this.evaluateWithoutAdvancing();
  }

  /** Opaque flat backdrop; null restores the transparent stage. */
  setBackgroundColor(color: { r: number; g: number; b: number } | null): void {
    if (!color) {
      this.clearColor = [0, 0, 0, 0];
    } else {
      this.clearColor = [color.r, color.g, color.b, 1];
    }
    this.render();
  }

  setParameterOverrides(values: Readonly<Record<string, number>>): void {
    this.parameterOverrides = { ...values };
    this.refreshEffectiveParameterOverrides();
    this.evaluateWithoutAdvancing();
  }

  setLookPosition(x: number | null, y: number | null = x): void {
    this.focusTargetX = x == null ? 0 : Math.max(-1, Math.min(1, finite(x)));
    this.focusTargetY = y == null ? 0 : Math.max(-1, Math.min(1, finite(y)));
    // Pointer events can arrive faster and less regularly than animation
    // frames. Keep the RAF loop as the sole owner of focus integration and
    // model evaluation so mouse polling rate cannot alter the time step.
  }

  /**
   * Points the model from its projected head anchor towards a viewport client
   * position. The cached load-time drawable bounds keep the normalization
   * stable while motions deform individual drawables.
   */
  setLookAtClientPosition(clientX: number, clientY: number, anchor: CubismModelViewerFocusAnchor | null = null): void {
    const bounds = this.modelBounds;
    const rect = this.canvas.getBoundingClientRect();
    if (!bounds || !Number.isFinite(clientX) || !Number.isFinite(clientY) || rect.width <= 0 || rect.height <= 0) {
      this.setLookPosition(null);
      return;
    }

    const modelX = finite(anchor?.x, bounds.x + bounds.width * 0.5);
    const modelY = finite(anchor?.y, bounds.y + bounds.height * FALLBACK_FOCUS_ANCHOR_HEIGHT_RATIO);
    const elements = this.mvp.elements;
    const projectedX = elements[0] * modelX + elements[4] * modelY + elements[12];
    const projectedY = elements[1] * modelX + elements[5] * modelY + elements[13];
    const anchorClientX = rect.left + ((projectedX + 1) * rect.width) / 2;
    const anchorClientY = rect.top + ((1 - projectedY) * rect.height) / 2;

    // Normalize in the displayed model's own horizontal/vertical scale, then
    // clamp radially to preserve the cursor direction at and beyond full turn.
    const horizontalRange = Math.max(1, (Math.abs(elements[0]) * bounds.width * rect.width) / 4);
    const verticalRange = Math.max(1, (Math.abs(elements[5]) * bounds.height * rect.height) / 4);
    let targetX = (clientX - anchorClientX) / horizontalRange;
    let targetY = (anchorClientY - clientY) / verticalRange;
    const magnitude = Math.hypot(targetX, targetY);
    if (magnitude > 1) {
      targetX /= magnitude;
      targetY /= magnitude;
    }
    this.setLookPosition(targetX, targetY);
  }

  parameters(): CubismParameterValue[] {
    return this.model?.parameterValues() ?? [];
  }

  parts(): CubismPartValue[] {
    return this.model?.partValues() ?? [];
  }

  setPartOpacity(id: string, opacity: number): void {
    this.setPartOpacities({ [id]: opacity });
  }

  setPartOpacities(values: Readonly<Record<string, number>>): void {
    if (!this.model || this.contextLost || this.renderFaulted) return;
    let changed = false;
    for (const [id, value] of Object.entries(values)) {
      if (!Number.isFinite(value)) continue;
      const opacity = Math.max(0, Math.min(1, value));
      if (this.partOpacityOverrides.get(id) === opacity) continue;
      this.partOpacityOverrides.set(id, opacity);
      this.model.setPartOpacity(id, opacity);
      changed = true;
    }
    if (changed) this.evaluateWithoutAdvancing();
  }

  /**
   * Re-render the stage at an integer supersampling factor, let the caller copy
   * the enlarged drawing buffer synchronously, then restore the live size. The
   * WebGL buffer is only readable inside the callback.
   */
  captureSupersampled(scale: number, copy: (canvas: HTMLCanvasElement) => void): boolean {
    if (this.shared) return false;
    if (!this.model || this.contextLost || this.renderFaulted || this.destroyed) return false;
    const restoreWidth = this.width;
    const restoreHeight = this.height;
    const factor = Math.max(1, finite(scale, 1));
    const maximum = Math.max(1, Number(this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE)) || 4096);
    const bounded = Math.min(factor, maximum / Math.max(restoreWidth, restoreHeight));
    try {
      this.setSize(Math.round(restoreWidth * bounded), Math.round(restoreHeight * bounded));
      try {
        copy(this.canvas);
      } catch {
        // The canvas belongs to the caller. A failed read/copy is a capture
        // failure, not evidence that this viewer's renderer is unusable.
        return false;
      }
      return true;
    } catch (error) {
      this.renderFaulted = true;
      this.onError?.(error);
      return false;
    } finally {
      try {
        this.setSize(restoreWidth, restoreHeight);
      } catch (error) {
        // If restoring the live canvas itself fails, that is an internal
        // renderer fault even when the caller's copy also failed.
        this.renderFaulted = true;
        this.onError?.(error);
      }
    }
  }

  playMotion(
    name: string,
    fadeInSecondsOrOptions?: number | CubismModelViewerMotionPlaybackOptions,
    options: CubismModelViewerMotionPlaybackOptions = {},
  ): boolean {
    const fadeInSeconds = typeof fadeInSecondsOrOptions === "number" ? fadeInSecondsOrOptions : undefined;
    const playbackOptions =
      typeof fadeInSecondsOrOptions === "object" && fadeInSecondsOrOptions ? fadeInSecondsOrOptions : options;
    if (playbackOptions.oneShot) {
      if (!this.oneShotMotionPreview) {
        this.oneShotMotionPreview = {
          loopMotionName: this.loopMotionName,
        };
      }
      // A pose override is an absolute late write. Remove it for this scoped
      // request so the authored motion can actually reach the renderer.
      this.parameterOverrides = {};
      this.refreshEffectiveParameterOverrides();
      this.loopMotionName = "";
      this.model?.setDefaultMotionRestartSuppressed(true);
    }
    return this.model?.playMotion(name, fadeInSeconds) ?? false;
  }

  /** Complete a scoped one-shot after its final frame has been observed. */
  finishMotionPreview(): void {
    const preview = this.oneShotMotionPreview;
    if (!preview) return;
    this.oneShotMotionPreview = null;
    this.model?.setDefaultMotionRestartSuppressed(!this.autoIdleMotion);
    // The host has captured the final parameter values and installed them as
    // the new pose before calling this method. Restore transport settings only;
    // restoring the old parameter map here would overwrite that final pose.
    this.loopMotionName = preview.loopMotionName;
  }

  /** Restore an authored motion after host transport seek/retry. */
  playMotionAt(
    name: string,
    positionSeconds: number,
    fadeInSeconds?: number,
    options?: CubismModelViewerMotionPositionOptions,
  ): boolean {
    return (
      this.model?.playMotionAt(name, positionSeconds, fadeInSeconds, {
        loop: options?.loop ?? this.loopMotionName === name,
      }) ?? false
    );
  }

  motionPlayback() {
    const current = this.model?.viewerMotionPlayback(false);
    if (!current) return null;
    return { ...current, loop: this.loopMotionName === current.name };
  }

  seekMotion(seconds: number): boolean {
    const current = this.motionPlayback();
    if (!current || !this.model || !this.ready) return false;
    return this.seekLoadedMotion(current.name, seconds, current.loop);
  }

  private seekLoadedMotion(name: string, seconds: number, loop: boolean): boolean {
    if (
      !this.model?.seekViewerMotion(name, seconds, loop, {
        focusX: this.focusX,
        focusY: this.focusY,
        overrides: this.effectiveParameterOverrides,
        blends: this.breathEnabled && !this.poseFrozen ? this.harmonicMotion.current(this.model) : [],
      })
    )
      return false;
    this.frameClock.reset();
    this.previousFrameTime = performance.now();
    return this.captureFrame();
  }

  playMotionData(
    name: string,
    motion3: unknown,
    options: { loop?: boolean; fadeInSeconds?: number; fadeOutSeconds?: number } = {},
  ): boolean {
    if (!this.ready || !this.model) return false;
    const data = structuredClone(motion3);
    if (!this.model.registerViewerMotion(name, data, options.fadeInSeconds, options.fadeOutSeconds)) return false;
    this.customMotions.set(name, { data, fadeIn: options.fadeInSeconds, fadeOut: options.fadeOutSeconds });
    const loop = options.loop ?? Boolean((data as { Meta?: { Loop?: boolean } }).Meta?.Loop);
    this.setLoopMotion(loop ? name : null);
    if (this.paused || this.poseFrozen) return this.seekLoadedMotion(name, 0, loop);
    return this.model.playMotion(name, options.fadeInSeconds);
  }

  eyePositions(): number[] {
    const matrix = this.mvp.elements;
    return (
      this.model
        ?.viewerEyeCenters()
        .flatMap((point) =>
          point
            ? [
                (matrix[0] * point.x + matrix[4] * point.y + matrix[12] + 1) / 2,
                (1 - matrix[1] * point.x - matrix[5] * point.y - matrix[13]) / 2,
              ]
            : [-2, -2],
        ) ?? [-2, -2, -2, -2]
    );
  }

  capturePart(id: string, size: number): HTMLCanvasElement | null {
    if (this.shared) return null;
    const model = this.model;
    if (!model || !this.ready) return null;
    const outputSize = Math.min(1024, safeDimension(size));
    const side = Math.min(outputSize, this.width, this.height);
    try {
      return model.withViewerPart(id, (bounds) => {
        const canvas = (this.partCanvas ??= this.canvas.ownerDocument.createElement("canvas"));
        if (canvas.width !== outputSize) canvas.width = outputSize;
        if (canvas.height !== outputSize) canvas.height = outputSize;
        const context = canvas.getContext("2d");
        if (!context) return null;
        const scale = 1.86 / Math.max(bounds.width, bounds.height);
        const matrix = new Matrix4();
        matrix.set(
          scale,
          0,
          0,
          -(bounds.x + bounds.width / 2) * scale,
          0,
          scale,
          0,
          -(bounds.y + bounds.height / 2) * scale,
          0,
          0,
          1,
          0,
          0,
          0,
          0,
          1,
        );
        const gl = this.gl;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.disable(gl.SCISSOR_TEST);
        gl.colorMask(true, true, true, true);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.viewport(0, 0, side, side);
        gl.bindVertexArray(null);
        model.draw(matrix, null, [0, 0, side, side], [1, 1, 1, 1]);
        context.clearRect(0, 0, outputSize, outputSize);
        context.drawImage(this.canvas, 0, this.height - side, side, side, 0, 0, outputSize, outputSize);
        return canvas;
      });
    } finally {
      this.gl.viewport(0, 0, this.width, this.height);
      this.render();
    }
  }

  prepareMotion(name: string): Promise<boolean> {
    return this.model?.prepareMotion(name) ?? Promise.resolve(false);
  }

  stopMotions(): void {
    if (this.oneShotMotionPreview) this.finishMotionPreview();
    this.loopMotionName = "";
    this.model?.stopMotions();
  }

  setLoopMotion(name: string | null): void {
    // Motions are loaded lazily, so checking only the populated motion cache
    // rejects the first loop request.  The model catalog is already available
    // from model3.json and is the authoritative existence check.
    this.loopMotionName = name && this.model?.hasMotion(name) ? name : "";
  }

  playExpression(name: string): boolean {
    return this.model?.playExpression(name) ?? false;
  }

  /** Advance model state without drawing, allowing a host to batch several viewers. */
  advanceFrame(elapsedSeconds: number): boolean {
    if (this.destroyed) return false;
    const elapsed = Math.max(0, finite(elapsedSeconds));
    const focusChanged = this.poseFrozen ? false : this.advanceFocus(elapsed);
    const deltaSeconds = this.shared ? elapsed || null : this.frameClock.advance(elapsed, this.targetFrameRate);
    if (this.contextLost || this.renderFaulted) return false;
    try {
      if (this.model && deltaSeconds != null) {
        this.updateModel(deltaSeconds);
        if (
          !this.paused &&
          !this.poseFrozen &&
          !this.oneShotMotionPreview &&
          this.loopMotionName &&
          !this.model.isMotionPlaying
        )
          this.model.playMotion(this.loopMotionName);
        return true;
      }
      if (this.model && focusChanged) {
        this.updateModel(0);
        return true;
      }
    } catch (error) {
      this.renderFaulted = true;
      this.onError?.(error);
    }
    return false;
  }

  /** Draw the current model state after a host-controlled batch update. */
  captureFrame(notify = true, framebuffer?: WebGLFramebuffer): boolean {
    if (this.shared !== !!framebuffer) return false;
    if (!this.model || this.contextLost || this.renderFaulted || this.destroyed) return false;
    try {
      this.render(framebuffer);
      if (notify) this.onFrame?.();
      return true;
    } catch (error) {
      this.renderFaulted = true;
      this.onError?.(error);
      return false;
    }
  }

  renderNow(): void {
    this.evaluateWithoutAdvancing();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.loadGeneration += 1;
    this.loadAbort?.abort();
    this.loadAbort = null;
    this.recoveryState = null;
    if (this.animationFrame) cancelAnimationFrame(this.animationFrame);
    this.animationFrame = 0;
    this.canvas.removeEventListener("webglcontextlost", this.handleContextLost, false);
    this.canvas.removeEventListener("webglcontextrestored", this.handleContextRestored, false);
    this.releaseModel();
    this.releaseShaderContext();
    // The viewer owns this context. Relinquish it eagerly so repeated editor
    // previews do not accumulate browser WebGL contexts.
    if (!this.shared) this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }

  private manualFrames = false;

  /** Temporarily hand frame pacing to an encoder. The host must release it in finally. */
  beginManualFrames(): () => void {
    if (this.manualFrames) throw new Error("A capture is already active");
    this.manualFrames = true;
    this.frameClock.reset();
    return () => {
      this.manualFrames = false;
      this.frameClock.reset();
      this.previousFrameTime = performance.now();
    };
  }

  private readonly animate = (time: number): void => {
    if (this.destroyed) return;
    const elapsedSeconds = Math.max(0, (time - this.previousFrameTime) / 1000);
    this.previousFrameTime = time;
    if (!this.manualFrames && this.advanceFrame(elapsedSeconds)) this.captureFrame();
    this.animationFrame = requestAnimationFrame(this.animate);
  };

  private updateModel(deltaSeconds: number): void {
    const model = this.model;
    if (!model) return;
    const overrides = this.effectiveParameterOverrides;
    const steps = cubismPlaybackSteps(deltaSeconds, this.playback.rate);
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!;
      // A pose is a temporal snapshot. Do not let physics, Cubism pose fades,
      // blink, or any other model-owned clock move while it is displayed.
      const effectiveStep = this.poseFrozen && !this.posePhysics ? 0 : step;
      const blends = this.breathEnabled && !this.poseFrozen ? this.harmonicMotion.advance(effectiveStep, model) : [];
      model.update(
        effectiveStep,
        {
          focusX: this.focusX,
          focusY: this.focusY,
          overrides,
          blends,
        },
        i === steps.length - 1,
      );
    }
  }

  private evaluateWithoutAdvancing(): void {
    const model = this.model;
    if (!model || this.contextLost || this.renderFaulted) return;
    const blends = this.breathEnabled && !this.poseFrozen ? this.harmonicMotion.current(model) : [];
    model.update(0, {
      focusX: this.focusX,
      focusY: this.focusY,
      overrides: this.effectiveParameterOverrides,
      blends,
    });
    this.render();
    this.onFrame?.();
  }

  /** Analytic monotone smoothing with the existing focus speed and elapsed cap. */
  private advanceFocus(elapsedSeconds: number): boolean {
    const beforeX = this.focusX;
    const beforeY = this.focusY;
    const elapsed = Math.max(0, Math.min(0.1, finite(elapsedSeconds)));
    if (elapsed === 0) return false;
    const dx = this.focusTargetX - this.focusX;
    const dy = this.focusTargetY - this.focusY;
    const distance = Math.hypot(dx, dy);
    if (distance === 0) return false;

    const threshold = FOCUS_MAX_SPEED * FOCUS_TIME_CONSTANT;
    const linearTime = (distance - threshold) / FOCUS_MAX_SPEED;
    let remainingDistance =
      distance <= threshold
        ? distance * Math.exp(-elapsed / FOCUS_TIME_CONSTANT)
        : elapsed <= linearTime
          ? distance - FOCUS_MAX_SPEED * elapsed
          : threshold * Math.exp(-(elapsed - linearTime) / FOCUS_TIME_CONSTANT);
    // Finish the subpixel tail so skipped model-clock frames stop evaluating
    // an already settled focus. Retain the speed bound for tiny time steps.
    if (remainingDistance <= FOCUS_SETTLE_DISTANCE) {
      remainingDistance = Math.max(0, distance - FOCUS_MAX_SPEED * elapsed);
    }
    if (remainingDistance === 0) {
      this.focusX = this.focusTargetX;
      this.focusY = this.focusTargetY;
      return beforeX !== this.focusX || beforeY !== this.focusY;
    }
    const displacement = Math.max(0, Math.min(distance, distance - remainingDistance));
    const fraction = displacement / distance;
    this.focusX = beforeX + dx * fraction;
    this.focusY = beforeY + dy * fraction;
    return beforeX !== this.focusX || beforeY !== this.focusY;
  }

  private updateProjection(): void {
    if (this.orthographicCapture) {
      const capture = resolveCubismOrthographicCaptureMatrix(this.width, this.height, this.orthographicCapture);
      this.mvp.set(
        capture.scaleX,
        0,
        0,
        capture.offsetX,
        0,
        capture.scaleY,
        0,
        capture.offsetY,
        0,
        0,
        capture.scaleZ,
        capture.offsetZ,
        0,
        0,
        0,
        1,
      );
      return;
    }
    const bounds = this.currentModelBounds;
    if (!bounds) return;
    const fillScale = Math.min(this.width / bounds.width, this.height / bounds.height) * VISIBLE_MODEL_FILL;
    const pixelScale = fillScale * this.modelScale;
    const scaleX = (2 * pixelScale) / this.width;
    const scaleY = (2 * pixelScale) / this.height;
    const centerX = bounds.x + bounds.width * 0.5;
    const centerY = bounds.y + bounds.height * 0.5;
    this.mvp.set(
      scaleX,
      0,
      0,
      -centerX * scaleX + this.offsetX,
      0,
      scaleY,
      0,
      -centerY * scaleY - this.offsetY,
      0,
      0,
      1,
      0,
      0,
      0,
      0,
      1,
    );
  }

  private render(framebuffer: WebGLFramebuffer | null = null): void {
    if (this.shared && !framebuffer) return;
    const model = this.model;
    if (!model || this.contextLost || this.gl.isContextLost()) return;
    this.clear(framebuffer);
    this.gl.bindVertexArray(null);
    model.draw(this.mvp, framebuffer, [0, 0, this.width, this.height], [1, 1, 1, 1]);
  }

  private clear(framebuffer: WebGLFramebuffer | null = null): void {
    if (this.contextLost || this.gl.isContextLost()) return;
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, framebuffer);
    this.gl.disable(this.gl.SCISSOR_TEST);
    this.gl.colorMask(true, true, true, true);
    const [red, green, blue, alpha] = this.clearColor;
    this.gl.clearColor(red, green, blue, alpha);
    this.gl.clear(this.gl.COLOR_BUFFER_BIT);
  }

  private releaseModel(): void {
    this.model?.release();
    this.customMotions.clear();
    this.partCanvas = undefined;
    this.model = null;
    this.currentModelBounds = null;
    this.parameterOverrides = {};
    this.partOpacityOverrides.clear();
    this.effectiveParameterOverrides = {};
    this.viewerParameterDefaults.clear();
    this.eyeBlinkParameterIds = [];
    this.standardBreathParameterId = null;
    this.oneShotMotionPreview = null;
  }

  private cacheViewerChannelDefaults(model: AdvCubismModel): void {
    const metadata = model.viewerChannelMetadata();
    this.eyeBlinkParameterIds = metadata.eyeBlinkParameterIds;
    this.standardBreathParameterId = metadata.standardBreathParameterId;
    this.viewerParameterDefaults.clear();
    const relevantIds = new Set(this.eyeBlinkParameterIds);
    if (this.standardBreathParameterId) relevantIds.add(this.standardBreathParameterId);
    for (const parameter of model.parameterValues()) {
      if (!relevantIds.has(parameter.id)) continue;
      const minimum = Math.min(parameter.minimum, parameter.maximum);
      const maximum = Math.max(parameter.minimum, parameter.maximum);
      const defaultValue = Math.max(minimum, Math.min(maximum, finite(parameter.defaultValue, minimum)));
      this.viewerParameterDefaults.set(parameter.id, { defaultValue, minimum, maximum });
    }
    this.refreshEffectiveParameterOverrides();
  }

  private refreshEffectiveParameterOverrides(): void {
    const disabled: Record<string, number> = {};
    if (!this.eyeBlinkEnabled) {
      for (const id of this.eyeBlinkParameterIds) {
        const parameter = this.viewerParameterDefaults.get(id);
        if (parameter) disabled[id] = parameter.defaultValue;
      }
    }
    if (!this.breathEnabled && this.standardBreathParameterId) {
      const parameter = this.viewerParameterDefaults.get(this.standardBreathParameterId);
      if (parameter) disabled[this.standardBreathParameterId] = parameter.defaultValue;
    }
    this.effectiveParameterOverrides = Object.keys(disabled).length
      ? { ...disabled, ...this.parameterOverrides }
      : this.parameterOverrides;
  }

  private acquireShaderContext(): void {
    if (this.shaderContext && !this.shaderContext.isContextInvalidated) return;
    this.shaderContext = acquireCubismShaderContext(this.gl);
  }

  private releaseShaderContext(): void {
    if (!this.shaderContext) return;
    releaseCubismShaderContext(this.gl, this.shaderContext);
    this.shaderContext = null;
  }

  private readonly handleContextLost = (event: Event): void => {
    event.preventDefault();
    this.recoveryState = {
      motions: new Map(this.customMotions),
      playback: this.motionPlayback(),
      parameters: { ...this.parameterOverrides },
      parts: this.parts().filter((part) => this.partOpacityOverrides.has(part.id)),
      loopMotionName: this.loopMotionName,
      pose: this.poseFrozen || this.paused ? { parameters: this.parameters(), parts: this.parts() } : null,
    };
    this.contextLost = true;
    this.renderFaulted = false;
    this.loadGeneration += 1;
    this.loadAbort?.abort();
    this.loadAbort = null;
    this.releaseModel();
    this.releaseShaderContext();
    this.frameClock.reset();
    this.onContextLostCallback?.();
  };

  private readonly handleContextRestored = (): void => {
    if (this.destroyed) return;
    this.acquireShaderContext();
    this.contextLost = false;
    this.renderFaulted = false;
    this.previousFrameTime = performance.now();
    this.frameClock.reset();
    const options = this.loadOptions;
    if (!options) return;
    const recovery = this.recoveryState;
    this.recoveryState = null;
    const loading = this.load(options);
    const generation = this.loadGeneration;
    void loading
      .then(() => {
        if (this.destroyed || this.contextLost || generation !== this.loadGeneration) return;
        if (recovery && this.model) {
          if ((this.poseFrozen || this.paused) && recovery.pose) this.model.setAnimationTimeFrozen(true, recovery.pose);
          this.setParameterOverrides(recovery.parameters);
          for (const part of recovery.parts) {
            this.partOpacityOverrides.set(part.id, part.opacity);
            this.model.setPartOpacity(part.id, part.opacity);
          }
          for (const [name, motion] of recovery.motions) {
            this.model.registerViewerMotion(name, motion.data, motion.fadeIn, motion.fadeOut);
            this.customMotions.set(name, motion);
          }
          this.setLoopMotion(recovery.loopMotionName);
          if (recovery.playback) {
            const { name, position, loop } = recovery.playback;
            void this.prepareMotion(name).then((ready) => {
              if (ready && generation === this.loadGeneration && !this.destroyed)
                this.seekLoadedMotion(name, position, loop);
            });
          }
          this.evaluateWithoutAdvancing();
        }
        this.onContextRestoredCallback?.();
      })
      .catch((error: unknown) => {
        if (!this.destroyed && generation === this.loadGeneration) this.onError?.(error);
      });
  };
}
