const b = 33554432;
const y = 8, M = 10;
const h = globalThis.ManagedMediaSource;
function u(n = !1) {
  const e = typeof MediaSource > "u" ? null : MediaSource;
  return n && h ? h : e ?? h ?? null;
}
function p(n, e = !1) {
  return u(e)?.isTypeSupported(n) ?? !1;
}
function m(n = !1) {
  return u(n)?.canConstructInDedicatedWorker === !0;
}
function w() {
  return h !== void 0;
}
function A() {
  return typeof MediaSource > "u" && h !== void 0;
}
class g {
  #e = !0;
  #s = [];
  get open() {
    return this.#e;
  }
  /** Returns whether this changed anything. */
  set(e) {
    return e === this.#e ? !1 : (this.#e = e, e && this.#r(), !0);
  }
  wait() {
    return this.#e ? Promise.resolve() : new Promise((e) => {
      this.#s.push(e);
    });
  }
  /** Let everyone through whatever the state is, for teardown. */
  abandon() {
    this.#r();
  }
  #r() {
    const e = this.#s;
    this.#s = [];
    for (const t of e) t();
  }
}
class S {
  /**
   * Made in the constructor rather than in `open`, because a caller needs
   * something to attach before the codec is known: the worker sends
   * `mediaSource.handle` across the moment a load starts, and `sourceopen`
   * does not fire until the page has put it on the element -- long before the
   * first init fragment.
   */
  mediaSource;
  /**
   * Whether that is a Managed Media Source, which a media element takes in its
   * own way. See the player's `#createSink`.
   */
  managed;
  /** The one the source was made from, and the one that answers for codecs. */
  #e;
  #s;
  #r;
  #t = null;
  /** What the `SourceBuffer` was opened with, or last changed to. */
  #c = "";
  /** A codec to move the `SourceBuffer` to before the next append. */
  #a = null;
  #n = [];
  #g = 0;
  #h = null;
  #o = !1;
  /**
   * Whether a managed source wants data at the moment.
   *
   * True until told otherwise, and always true for an unmanaged source, which
   * takes whatever it is given. A managed one starts out not streaming and
   * asks once it is attached and playing, so waiting for permission before the
   * initialization segment would mean waiting for a player that never starts:
   * this holds the door open until `endstreaming` closes it.
   */
  #E = !0;
  /** The last thing said about there being no room, so it is said once. */
  #S = !1;
  /** Whether everything buffered is waiting to be thrown away; see `reset`. */
  #l = !1;
  /** Which stretch of timeline is being filled. Bumped by every `reset`. */
  #f = 0;
  /** A duration to put on the MediaSource as soon as it will take one. */
  #d = null;
  /** Media times a decoder can start from, in order; see #evict. */
  #p = [];
  /** Whether the playhead has been put where the media starts; see #startAtMedia. */
  #v = !1;
  #k = 0;
  #i = !1;
  #A = !1;
  #b = new g();
  #y = [];
  constructor(e) {
    this.#s = e;
    const t = u(e.preferManaged);
    if (!t) throw new Error("this browser has no Media Source Extensions");
    this.#e = t, this.mediaSource = new t(), this.managed = t === h, this.managed && (this.mediaSource.addEventListener(
      "startstreaming",
      this.#P
    ), this.mediaSource.addEventListener("endstreaming", this.#T)), this.#r = new Promise((i) => {
      this.mediaSource.addEventListener(
        "sourceopen",
        () => {
          e.onMark?.("sourceopen"), i();
        },
        { once: !0 }
      );
    });
  }
  ready() {
    return this.#b.wait();
  }
  /**
   * Open the stream, or -- for the initialization segment a seek brings with
   * it -- re-open the one already running.
   */
  async open(e, t) {
    if (!this.#e.isTypeSupported(e))
      throw new Error(`unsupported codec: ${e}`);
    if (await this.#r, !this.#i) {
      if (this.#t)
        e !== this.#c && (this.#a = e);
      else {
        const i = this.mediaSource.addSourceBuffer(e);
        i.mode = "segments", i.addEventListener("updateend", this.#F), i.addEventListener("error", this.#O), this.#t = i, this.#c = e;
      }
      this.#U({ data: t, init: !0 }), this.#I();
    }
  }
  push(e, t, i) {
    this.#i || (i && this.#p.push(t), this.#U({ data: e, init: !1 }));
  }
  /**
   * How long the whole presentation is.
   *
   * Without this the media element has no timeline to offer a viewer: it is
   * what turns `seekable` into the length of the file rather than the length
   * of what has been converted so far.
   */
  setDuration(e) {
    this.#d = e, this.#I();
  }
  /**
   * Throw away everything buffered and everything queued.
   *
   * A seek lands somewhere the buffer does not reach, and what follows it is
   * a different part of the file: keeping the old media would leave the
   * timeline with a hole in the middle and the eviction bookkeeping describing
   * bytes that are no longer there.
   */
  reset() {
    this.#i || (this.#f++, this.#n = [], this.#g = 0, this.#p = [], this.#v = !1, this.#A = !1, this.#o = !1, this.#L(), this.#t && (this.#l = !0), this.#R(!0), this.#m(), this.#_());
  }
  async finish() {
    if (this.#A = !0, this.#i || !this.#t) return;
    const e = this.#f;
    await new Promise((t) => {
      this.#y.push(t), this.#_();
    }), !(this.#i || this.#f !== e) && this.mediaSource.readyState === "open" && this.mediaSource.endOfStream();
  }
  close() {
    this.#i || (this.#i = !0, this.managed && (this.mediaSource.removeEventListener(
      "startstreaming",
      this.#P
    ), this.mediaSource.removeEventListener(
      "endstreaming",
      this.#T
    )), this.#t?.removeEventListener("updateend", this.#F), this.#t?.removeEventListener("error", this.#O), this.#t = null, this.#n = [], this.#g = 0, this.#p = [], this.#b.abandon(), this.#R(!0));
  }
  /** Tell the sink where playback has got to, so it can evict what is behind. */
  setCurrentTime(e) {
    this.#k = e, this.#H(), this.#m(), this.#_();
  }
  #U(e) {
    this.#n.push(e), this.#g += e.data.byteLength, this.#m(), this.#_();
  }
  #_() {
    const e = this.#t;
    if (this.#i || !e || e.updating || this.#h)
      return;
    if (this.#l) {
      this.#h = { type: "clear" };
      try {
        e.remove(0, Number.POSITIVE_INFINITY);
      } catch (i) {
        this.#h = null, this.#l = !1, this.#M(i);
      }
      return;
    }
    if (this.#o) return;
    const t = this.#n[0];
    if (!t) {
      this.#R(!1);
      return;
    }
    if (this.#a !== null) {
      const i = this.#a;
      this.#a = null;
      try {
        e.changeType(i), this.#c = i;
      } catch (s) {
        this.#M(s);
        return;
      }
    }
    this.#h = { type: "append", pending: t, epoch: this.#f };
    try {
      e.appendBuffer(t.data);
    } catch (i) {
      this.#h = null, i instanceof DOMException && i.name === "QuotaExceededError" ? (this.#o = !0, this.#m(), this.#L(), this.#H()) : this.#M(i);
    }
  }
  #F = () => {
    const e = this.#h;
    if (e?.type === "append") {
      if (e.epoch === this.#f && this.#n[0] === e.pending) {
        const t = this.#n.shift();
        this.#g -= t.data.byteLength, t.init || this.#N();
      }
    } else e?.type === "remove" ? (this.#o = !1, this.#L()) : e?.type === "clear" && (this.#l = !1);
    this.#h = null, this.#I(), this.#H(), this.#m(), this.#_();
  };
  /**
   * The managed source asking for data again, which is the only thing that
   * reopens the door `endstreaming` closed.
   */
  #P = () => {
    this.#E = !0, this.#m(), this.#L();
  };
  /**
   * The managed source saying it has enough.
   *
   * What is already queued still goes in -- it was converted, and a few
   * fragments are cheaper to append than to convert again -- but nothing more
   * is taken until it asks. This is the whole point of the managed source: it
   * knows what the radio and the battery are doing and the page does not.
   */
  #T = () => {
    this.#E = !1, this.#m(), this.#L();
  };
  #O = () => {
    this.#M(new Error("the SourceBuffer rejected what was appended"));
  };
  /**
   * Put the playhead where the media begins, which is not zero.
   *
   * The timeline keeps the distance the transport stream put between the two
   * tracks, so it opens with only the earlier one on it -- audio alone for over
   * 0.7 s where a recording starts mid-GOP, and at least one frame even when
   * they start together, because the muxer needs somewhere to put the first
   * decode time. buffered is the intersection of the two track buffers, so it
   * begins after that, and nothing is ever appended at zero. Chrome moves the
   * playhead into the first buffered range by itself; Firefox waits at zero for
   * data that is not coming.
   */
  #N() {
    const e = this.#t?.buffered;
    this.#v || !e || e.length === 0 || (this.#v = !0, this.#s.onMark?.("appended"), this.#s.seek(e.start(0)));
  }
  /**
   * Put the length of the file on the MediaSource, once it will take one.
   *
   * The setter only exists while the stream is open and nothing is updating,
   * so this runs again after every operation until it finds its moment. A
   * duration shorter than what is already buffered would evict the difference,
   * so what is buffered wins: it is the file speaking for itself.
   */
  #I() {
    const e = this.#d;
    if (e === null || this.#i || this.mediaSource.readyState !== "open" || this.#h || this.#t?.updating) return;
    const t = this.#t?.buffered, i = t && t.length > 0 ? t.end(t.length - 1) : 0;
    this.#d = null;
    try {
      this.mediaSource.duration = Math.max(e, i);
    } catch (s) {
      this.#M(s);
    }
  }
  /**
   * Drop what is behind the playhead, once a browser has said it is out of
   * room.
   *
   * Only some of them say so. Chrome and Safari throw `QuotaExceededError` and
   * hand the decision back; Firefox keeps its own ceiling and evicts by itself,
   * from its own bookkeeping, and does not need help. Removing anyway would
   * only be another chance to remove the wrong thing.
   */
  #H() {
    const e = this.#t;
    if (!this.#o || !e || e.updating || this.#h || this.#l || e.buffered.length === 0) return;
    const t = this.#k - this.#s.keepBehindSeconds;
    let i = 0;
    for (const r of this.#p) {
      if (r > t) break;
      i = r;
    }
    const s = i - 1e-3;
    if (!(s <= 0)) {
      for (; this.#p.length > 0 && this.#p[0] < i; )
        this.#p.shift();
      this.#h = { type: "remove" }, e.remove(0, s);
    }
  }
  /** How far past the playhead the buffer reaches, in seconds. */
  #W() {
    const e = this.#t?.buffered;
    return !e || e.length === 0 ? 0 : e.end(e.length - 1) - this.#k;
  }
  #m() {
    const e = !this.#o && this.#E && this.#W() < this.#s.maxAheadSeconds && this.#g < this.#s.queueHighWaterMark && this.#n.length < 2;
    this.#b.set(e) && this.#s.onReadyChange?.(e);
  }
  /**
   * Say whether conversion is waiting on the buffer, whichever of the two
   * reasons it is: no room left, or a managed source that wants nothing for
   * now. Both look the same from where the conversion sits.
   */
  #L() {
    const e = this.#o || !this.#E;
    e !== this.#S && (this.#S = e, this.#s.onBlocked?.(e));
  }
  /** Wake `finish`, either because everything is appended or because we gave up. */
  #R(e) {
    if (!e && (!this.#A || this.#n.length > 0 || this.#h))
      return;
    const t = this.#y;
    this.#y = [];
    for (const i of t) i();
  }
  #M(e) {
    this.#s.onError?.(
      e instanceof Error ? e : new Error(String(e))
    );
  }
}
const E = "" + new URL("assets/worker-DgI3ybIM.js", import.meta.url).href, v = E, d = 0.1, c = [
  "loadedmetadata",
  "loadeddata",
  "canplay",
  "playing",
  "waiting"
];
function l(n = !1) {
  return m(n);
}
const k = 'video/mp4; codecs="mp4v.61"';
function _(n = !1) {
  return p(k, n);
}
function o(n) {
  return n instanceof Error ? n : new Error(String(n));
}
function a() {
  return performance.timeOrigin + performance.now();
}
class T extends EventTarget {
  video;
  #e;
  #s;
  #r = null;
  /** Which load messages belong to. Bumped by every load and every stop. */
  #t = 0;
  #c = "idle";
  /** The sink, when the page owns the MediaSource. */
  #a = null;
  #n = null;
  /** The `<source>` child a Managed Media Source needs; see #attachManaged. */
  #g = null;
  /** Whether remote playback was turned off here, and so is ours to turn back. */
  #h = !1;
  #o = null;
  #E = null;
  /** How long the input is, when it turned out to be one that can be seeked. */
  #S = null;
  /**
   * Whether the worker was asked to read again and no media of that read has
   * reached the buffer yet. Until then, what `video.buffered` shows is the
   * media the read is about to throw away.
   */
  #l = !1;
  /**
   * Whether the seek behind that read landed in the media it throws away, and
   * so has to be made again once the read's own media is in. See #onFirstMedia.
   */
  #f = !1;
  /** Source video properties indexed by presentation time. */
  #d = [];
  /** What sound the programme last said it was carrying. See `AudioTracks`. */
  #p = null;
  /** When `load()` was called, as epoch milliseconds; every mark counts from it. */
  #v = 0;
  /** When the last mark was, so each one can say what it cost on its own. */
  #k = 0;
  /** Built the first time deinterlacing is turned on, and kept after that. */
  #i = null;
  /** Whether deinterlacing was asked for. */
  #A = !1;
  #b = !1;
  /** See `follow`. Kept here so a load started later takes the same answer. */
  #y;
  constructor(e, t = {}) {
    super(), this.video = e, this.#e = t, this.#y = t.follow ?? !1;
    const i = t.mediaSource ?? "auto";
    this.#s = i === "auto" ? l(t.preferManagedMediaSource) ? "worker" : "main" : i, this.video.addEventListener("seeking", this.#R);
    for (const s of c)
      this.video.addEventListener(s, this.#x);
    t.deinterlace && (this.deinterlace = !0);
  }
  /**
   * Whether the conversion keeps reading an input that is still growing. See
   * `Mpeg2TsPlayerOptions.follow`. Setting it while a load is running takes
   * effect at the next point where the conversion would have ended.
   */
  get follow() {
    return this.#y;
  }
  set follow(e) {
    this.#y = e, this.#r?.postMessage({
      type: "follow",
      id: this.#t,
      follow: e
    });
  }
  get state() {
    return this.#c;
  }
  /**
   * How long the input is, or null while it is a stream that plays as it
   * arrives. The same number reaches the media element as its duration.
   */
  get duration() {
    return this.#S;
  }
  /**
   * What sound the programme is carrying and which of it is being taken, or
   * null before its program map has been read. See `AudioTracks`.
   */
  get audio() {
    return this.#p;
  }
  /**
   * Take the sound from another of the service's streams from here on.
   *
   * From here on, and no further back: the fragments already converted carry
   * the sound they were made with and are in the buffer being played, so the
   * change arrives when the playhead reaches what is being converted now --
   * a few seconds on a live stream, and however far ahead the buffer has run
   * on a recording. Emptying the buffer to make it immediate would take the
   * picture with it.
   *
   * The PID is one of `audio.available`. One the program map has yet to name
   * is remembered until it does, so a page restoring a viewer's choice may
   * call this before the map arrives.
   */
  selectAudio(e) {
    this.#r?.postMessage({
      type: "audio",
      id: this.#t,
      pid: e,
      dualMonoSub: null
    });
  }
  /**
   * The same choice inside a dual-mono stream, where the two services are the
   * two channels of one stream rather than two streams.
   *
   * A bilingual broadcast in Japan is carried either way, and which way is not
   * the viewer's business: `audio.dualMono` says which control to offer. This
   * one describes nothing anew, so the change costs no restart point.
   */
  selectDualMono(e) {
    this.#r?.postMessage({
      type: "audio",
      id: this.#t,
      pid: null,
      dualMonoSub: e
    });
  }
  /** Which side of the wire ended up owning the MediaSource. */
  get mediaSourceOwner() {
    return this.#s;
  }
  /**
   * Whether the picture is being deinterlaced, which is not quite the same as
   * having asked for it: a source that says it is progressive is left alone,
   * and starts being filtered again the moment it says otherwise. Assigning
   * turns it on or off where it stands, so the two can be compared on the
   * frame; a browser that cannot run it stays false.
   */
  get deinterlace() {
    return this.#i?.running ?? !1;
  }
  /** Whether deinterlacing was asked for, whatever the source turned out to be. */
  get deinterlaceWanted() {
    return this.#A;
  }
  /**
   * The deinterlacer itself, once there has been one, for the settings that
   * are its own -- the field order, and whether a picture goes up per field
   * or per frame. Null until `deinterlace` has been turned on.
   */
  get deinterlacer() {
    return this.#i;
  }
  set deinterlace(e) {
    this.#A = e, this.#U();
  }
  /**
   * Run the filter where it is both wanted and called for.
   *
   * A progressive source has one moment per frame and nothing to rebuild, so
   * filtering it can only soften it. Until the source has said which it is --
   * before the first fragment of a load -- what was asked for is what happens,
   * since an interlaced picture left unfiltered is the more visible mistake of
   * the two.
   */
  #U() {
    if (!this.#b)
      try {
        !this.#i && this.#e.deinterlacer && (this.#i = this.#e.deinterlacer(this.video)), this.#i && (this.#i.videoTimeline = this.#d, this.#i.enabled = this.#A);
      } catch (e) {
        this.#u("error", { error: o(e) });
      }
  }
  #_(e, t, i) {
    e <= 0 || t <= 0 || this.#P({ start: i, codedSize: { width: e, height: t } });
  }
  /** Add source metadata now, but apply it only when its picture is shown. */
  #F(e) {
    for (const { start: t, interlaced: i, topFieldFirst: s } of e)
      this.#P({
        start: t,
        scan: { interlaced: i, topFieldFirst: s }
      });
  }
  #P(e) {
    const t = this.#d.at(-1), i = {
      start: e.start,
      codedSize: e.codedSize ?? t?.codedSize,
      scan: e.scan ?? t?.scan
    };
    if (t?.start === i.start) this.#d.pop();
    else if (t?.codedSize?.width === i.codedSize?.width && t?.codedSize?.height === i.codedSize?.height && t?.scan?.interlaced === i.scan?.interlaced && t?.scan?.topFieldFirst === i.scan?.topFieldFirst)
      return;
    if (this.#d.push(i), this.video.buffered.length > 0) {
      const s = this.video.buffered.start(0);
      let r = 0;
      for (; r + 1 < this.#d.length && this.#d[r + 1].start <= s; )
        r++;
      r > 0 && this.#d.splice(0, r);
    }
    this.#i && (this.#i.videoTimeline = this.#d);
  }
  #T() {
    this.#d = [], this.#i && (this.#i.videoTimeline = []);
  }
  load(e) {
    if (this.#b)
      return Promise.reject(new Error("the player has been destroyed"));
    if (this.#s === "worker" && !l(this.#e.preferManagedMediaSource))
      return Promise.reject(
        new Error("this browser cannot construct a MediaSource in a worker")
      );
    this.stop();
    const t = this.#t;
    this.#S = null, this.#T(), this.#U(), this.#v = a(), this.#k = this.#v;
    const i = this.#O(), s = new Promise((r, f) => {
      this.#E = { resolve: r, reject: f };
    });
    return this.#w("loading"), i.postMessage({
      type: "load",
      id: t,
      url: String(e),
      wasmUrl: this.#e.wasmUrl === void 0 ? null : String(this.#e.wasmUrl),
      oversample: this.#e.oversample,
      recoveryInterval: this.#e.recoveryInterval,
      openGopRecovery: this.#e.openGopRecovery,
      splitFieldSamples: this.#e.splitFieldSamples,
      audioGainSteps: this.#e.audioGainSteps ?? 0,
      surroundAudioGainSteps: this.#e.surroundAudioGainSteps ?? this.#e.audioGainSteps ?? 0,
      passthrough: this.#e.passthrough ?? !1,
      follow: this.#y,
      zeroAtFirstVideo: this.#e.zeroAtFirstVideo ?? !1,
      pictureWorkers: this.#e.pictureWorkers,
      serviceId: this.#e.serviceId ?? null,
      sink: this.#s,
      encodedVideo: this.#i?.encodedVideo != null,
      preferManagedMediaSource: this.#e.preferManagedMediaSource ?? !1,
      queueHighWaterMark: this.#e.queueHighWaterMark ?? 33554432,
      maxAheadSeconds: this.#e.maxAheadSeconds ?? 8,
      keepBehindSeconds: this.#e.keepBehindSeconds ?? 10
    }), this.#j(), s;
  }
  /** Abandon the current load. The player stays usable. */
  stop() {
    const e = this.#t;
    this.#t++, this.#r?.postMessage({ type: "stop", id: e }), this.#q(), this.#V(new Error("the load was stopped")), this.#w("idle");
  }
  /** Stop, and give up the worker. The player cannot be loaded again. */
  destroy() {
    if (!this.#b) {
      this.stop(), this.#b = !0, this.video.removeEventListener("seeking", this.#R);
      for (const e of c)
        this.video.removeEventListener(e, this.#x);
      this.#i?.destroy(), this.#i = null, this.#r?.terminate(), this.#r = null;
    }
  }
  addEventListener(e, t, i) {
    super.addEventListener(e, t, i);
  }
  removeEventListener(e, t, i) {
    super.removeEventListener(e, t, i);
  }
  #O() {
    if (!this.#r) {
      const e = new Worker(
        this.#e.workerUrl ?? v,
        {
          type: "module"
        }
      );
      e.onmessage = this.#N, e.onerror = (t) => this.#D(new Error(t.message || "the worker failed")), this.#r = e;
    }
    return this.#r;
  }
  #N = (e) => {
    const t = e.data;
    if (t.id === this.#t)
      switch (t.type) {
        case "handle":
          t.managed && this.#m(), this.video.srcObject = t.handle, this.#B("attached", a());
          break;
        case "open":
          this.#i?.encodedVideo?.append(t.data), this.#I(t.mimeCodec, t.data);
          break;
        case "video-config":
          this.#_(
            t.width,
            t.height,
            t.start
          );
          break;
        case "fragment":
          this.#i?.encodedVideo?.append(t.data), this.#a?.push(
            t.data,
            t.start,
            t.randomAccess
          );
          break;
        case "opened":
          this.#w("converting"), this.#V(null);
          break;
        case "seekable":
          this.#S = t.duration, this.#a?.setDuration(t.duration), this.#u("seekable", { duration: t.duration });
          break;
        case "reset":
          this.#i?.encodedVideo?.reset(), this.#T(), this.#a?.reset();
          break;
        case "scans":
          this.#F(t.scans);
          break;
        case "workers":
          this.#u("workers", {
            pictureWorkers: t.pictureWorkers
          });
          break;
        case "services":
          this.#u("services", t.services);
          break;
        case "audio":
          this.#p = t.audio, this.#u("audio", t.audio);
          break;
        case "private_stream_1":
        case "private_stream_2":
          this.#u(t.type, t.stream);
          break;
        case "mark":
          this.#B(t.name, t.at);
          break;
        case "seek":
          this.#M(t.time);
          break;
        case "progress":
          this.#u("progress", {
            bytesRead: t.bytesRead,
            totalBytes: t.totalBytes
          });
          break;
        case "stats":
          this.#u("stats", t.stats);
          break;
        case "blocked":
          this.#w(t.blocked ? "buffer-full" : "converting");
          break;
        case "finish":
          this.#L();
          break;
        case "completed":
          this.#i?.encodedVideo?.finish(), this.#w("completed"), this.#s === "worker" && this.#G();
          break;
        case "video-data":
          t.data === null ? this.#i?.encodedVideo?.reset() : this.#i?.encodedVideo?.append(t.data);
          break;
        case "error":
          this.#D(new Error(t.message));
          break;
      }
  };
  /** Open a MediaSource here, for browsers that cannot have one in a worker. */
  #I(e, t) {
    const i = this.#t;
    let s;
    try {
      s = this.#a ?? this.#H(i);
    } catch (r) {
      this.#D(o(r));
      return;
    }
    s.open(e, t).then(
      // The worker is waiting on flow to know the open succeeded. Going
      // through ready() rather than saying true covers the case where the
      // append filled the queue on its own.
      () => s.ready().then(() => this.#z(i, { type: "flow", id: i, ready: !0 })),
      (r) => {
        i === this.#t && this.#D(o(r));
      }
    );
  }
  #H(e) {
    const t = new S({
      preferManaged: this.#e.preferManagedMediaSource,
      queueHighWaterMark: this.#e.queueHighWaterMark ?? 33554432,
      maxAheadSeconds: this.#e.maxAheadSeconds ?? 8,
      keepBehindSeconds: this.#e.keepBehindSeconds ?? 10,
      seek: (i) => this.#M(i),
      onMark: (i) => this.#B(i, a()),
      onReadyChange: (i) => this.#z(e, { type: "flow", id: e, ready: i }),
      onBlocked: (i) => {
        e === this.#t && this.#w(i ? "buffer-full" : "converting");
      },
      onError: (i) => {
        e === this.#t && this.#D(i);
      }
    });
    return this.#a = t, this.#n = URL.createObjectURL(t.mediaSource), t.managed ? this.#W(this.#n) : this.video.src = this.#n, this.#B("attached", a()), this.#S !== null && t.setDuration(this.#S), t;
  }
  /**
   * Put a Managed Media Source on the element, which takes more than a `src`.
   *
   * Safari leaves one closed until the element has given up remote playback --
   * AirPlay has nowhere to send a source the page is feeding, so the two are
   * mutually exclusive -- and until the URL is on a `<source>` child rather
   * than the attribute. Neither is optional: miss one and `sourceopen` never
   * arrives and the load waits for a stream that has not begun.
   */
  #W(e) {
    this.video.removeAttribute("src"), this.#m();
    const t = document.createElement("source");
    t.type = "video/mp4", t.src = e, this.video.append(t), this.#g = t, this.video.load();
  }
  /**
   * Rule out AirPlay, which a managed source cannot be sent over and which
   * Safari will not open one until the element has given up. The element
   * belongs to whoever made it, so it is put back on the way out -- unless it
   * was already off, and theirs to keep.
   */
  #m() {
    this.video.disableRemotePlayback || (this.video.disableRemotePlayback = !0, this.#h = !0);
  }
  #L() {
    const e = this.#t, t = this.#a;
    t && t.finish().then(
      () => {
        e === this.#t && this.#G();
      },
      (i) => {
        e === this.#t && this.#D(o(i));
      }
    );
  }
  /**
   * Answer the viewer moving the playhead somewhere the buffer does not reach.
   *
   * Everything inside a buffered range is Media Source Extensions' own affair,
   * including the correction #startAtMedia asks for, so those go no further.
   * What is left is a real seek: the worker throws the buffer away and reads
   * the input again from where the viewer asked to be.
   *
   * While an earlier read has put nothing in the buffer yet, a seek inside a
   * buffered range is a real seek too: that range is about to be thrown away,
   * and nothing would bring the media back.
   */
  #R = () => {
    if (this.#S === null || this.#c === "idle" || this.#c === "error") return;
    const e = this.video.currentTime, t = this.#C(e);
    t && !this.#l || (this.#l = !0, this.#f = t, this.#w("seeking"), this.#T(), this.#j(), this.#r?.postMessage({
      type: "seek",
      id: this.#t,
      time: e
    }));
  };
  /**
   * Take the first media of a read, which starts at `time`: from here the
   * buffer is the read's own.
   *
   * A playhead before the media moves to where it begins; see
   * MseSink#startAtMedia. A seek that landed in the media the read threw away
   * is made again. Chrome 158 leaves a seek whose media was removed midway in
   * `seeking`, even once the same media is appended again, while a new seek to
   * the same time completes (measured by smoke/seek-during-seek.mjs in
   * Rokuban). Only once the time is buffered: otherwise #onSeeking would read
   * again.
   */
  #M(e) {
    this.#l = !1;
    const t = this.#f;
    this.#f = !1;
    const i = this.video.currentTime;
    i < e ? this.video.currentTime = e : t && this.video.seeking && this.#C(i) && (this.video.currentTime = i);
  }
  #x = (e) => {
    this.#c !== "idle" && (this.#B(e.type, a()), e.type === "waiting" && this.#K());
  };
  /**
   * Move the playhead over a hole in the media, where playback has stopped at
   * one.
   *
   * The conversion leaves the media where the source put it, so a recording
   * joined from two takes has a real gap between them rather than one closed up
   * -- closing it would move everything after it, and the captions, which carry
   * the source's own timestamps, would be out by the length of the gap for the
   * rest of the stream. A browser stops at a gap and waits, so somebody has to
   * step over it, and it is this side: it is the one that knows the playhead.
   *
   * Only where media is already buffered past the hole, which is what
   * distinguishes a hole from the ordinary wait for the converter to catch up.
   *
   * Read from the media element rather than from the sink: what stops playback
   * is the element's own view, which is the tracks' ranges taken together, and
   * it is the one reading available whether the `MediaSource` is here or in the
   * worker.
   */
  #K() {
    if (this.video.seeking) return;
    const e = this.video.currentTime, t = this.video.buffered;
    let i = null;
    for (let s = 0; s < t.length; s++) {
      const r = t.start(s);
      if (e >= r - d && e < t.end(s) - d)
        return;
      r > e + d && (i === null || r < i) && (i = r);
    }
    i !== null && (this.video.currentTime = i);
  }
  /**
   * Report where a step of the load fell on the clock `load()` started.
   *
   * The worker's marks arrive as epoch milliseconds because that is the only
   * reading the two contexts share; what a caller wants is how long it waited,
   * which is measured from here.
   */
  #B(e, t) {
    if (this.#v === 0) return;
    const i = t - this.#v, s = Math.max(0, t - this.#k);
    this.#k = Math.max(this.#k, t), this.#u("timing", { name: e, sinceLoad: i, sincePrevious: s });
  }
  #C(e) {
    const t = this.video.buffered;
    for (let i = 0; i < t.length; i++)
      if (e >= t.start(i) && e < t.end(i))
        return !0;
    return !1;
  }
  /**
   * Tell whoever holds the buffer where playback is, so it can drop what is
   * behind. This cannot ride on `timeupdate`: that event stops firing exactly
   * when playback stalls, which is when eviction matters most.
   */
  #Q = () => {
    const e = this.video.currentTime;
    this.#s === "main" ? this.#a?.setCurrentTime(e) : this.#r?.postMessage({
      type: "time",
      id: this.#t,
      currentTime: e
    });
  };
  #z(e, t) {
    e === this.#t && this.#r?.postMessage(t);
  }
  #j() {
    this.#o === null && (this.#o = setInterval(
      this.#Q,
      200
    ));
  }
  #G() {
    this.#o !== null && (clearInterval(this.#o), this.#o = null);
  }
  #q() {
    this.#G(), this.#l = !1, this.#f = !1, this.#i?.encodedVideo?.reset(), this.#T(), this.#a?.close(), this.#a = null, this.#n && URL.revokeObjectURL(this.#n), this.#n = null, this.#g?.remove(), this.#g = null, this.#h && (this.video.disableRemotePlayback = !1, this.#h = !1), this.video.removeAttribute("src"), this.video.srcObject = null, this.video.load();
  }
  #D(e) {
    this.#q(), this.#w("error"), this.#V(e), this.#u("error", { error: e });
  }
  #V(e) {
    const t = this.#E;
    t && (this.#E = null, e ? t.reject(e) : t.resolve());
  }
  #w(e) {
    this.#c !== e && (this.#c = e, this.#u("statechange", { state: e }));
  }
  #u(e, t) {
    this.dispatchEvent(new CustomEvent(e, { detail: t }));
  }
}
export {
  M as DEFAULT_KEEP_BEHIND_SECONDS,
  y as DEFAULT_MAX_AHEAD_SECONDS,
  b as DEFAULT_QUEUE_HIGH_WATER_MARK,
  T as Mpeg2TsPlayer,
  A as requiresManagedMediaSource,
  w as supportsManagedMediaSource,
  _ as supportsPassthrough,
  l as supportsWorkerMediaSource
};
//# sourceMappingURL=index.js.map
