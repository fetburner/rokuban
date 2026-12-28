const b = 33554432;
const M = 8, w = 10;
const o = globalThis.ManagedMediaSource;
function u(n = !1) {
  const e = typeof MediaSource > "u" ? null : MediaSource;
  return n && o ? o : e ?? o ?? null;
}
function p(n, e = !1) {
  return u(e)?.isTypeSupported(n) ?? !1;
}
function m(n = !1) {
  return u(n)?.canConstructInDedicatedWorker === !0;
}
function A() {
  return o !== void 0;
}
function T() {
  return typeof MediaSource > "u" && o !== void 0;
}
class g {
  #e = !0;
  #s = [];
  get open() {
    return this.#e;
  }
  /** Returns whether this changed anything. */
  set(e) {
    return e === this.#e ? !1 : (this.#e = e, e && this.#n(), !0);
  }
  wait() {
    return this.#e ? Promise.resolve() : new Promise((e) => {
      this.#s.push(e);
    });
  }
  /** Let everyone through whatever the state is, for teardown. */
  abandon() {
    this.#n();
  }
  #n() {
    const e = this.#s;
    this.#s = [];
    for (const t of e) t();
  }
}
class v {
  constructor(e, t) {
    this.sourceBuffer = e, this.mimeCodec = t;
  }
  sourceBuffer;
  mimeCodec;
  operation = null;
  queue = [];
  /** Whether the browser last refused an append for want of room. */
  full = !1;
  /** Whether everything buffered is waiting to be thrown away; see `reset`. */
  clearing = !1;
  /** Up to where what is buffered is waiting to be; see MseSink#evict. */
  removeEnd = null;
  get busy() {
    return this.operation !== null || this.sourceBuffer.updating;
  }
}
class E {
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
  #n;
  #t = null;
  #o = null;
  /**
   * Whether a managed source wants data at the moment.
   *
   * True until told otherwise, and always true for an unmanaged source, which
   * takes whatever it is given. A managed one starts out not streaming and
   * asks once it is attached and playing, so waiting for permission before the
   * initialization segment would mean waiting for a player that never starts:
   * this holds the door open until `endstreaming` closes it.
   */
  #h = !0;
  /** The last thing said about there being no room, so it is said once. */
  #m = !1;
  /** Which stretch of timeline is being filled. Bumped by every `reset`. */
  #g = 0;
  /** A duration to put on the MediaSource as soon as it will take one. */
  #v = null;
  /** Media times a decoder can start from, in order; see #evict. */
  #d = [];
  /** Whether the playhead has been put where the media starts; see #startAtMedia. */
  #y = !1;
  #f = 0;
  #r = !1;
  #E = !1;
  #p = new g();
  #u = [];
  constructor(e) {
    this.#s = e;
    const t = u(e.preferManaged);
    if (!t) throw new Error("this browser has no Media Source Extensions");
    this.#e = t, this.mediaSource = new t(), this.managed = t === o, this.managed && (this.mediaSource.addEventListener(
      "startstreaming",
      this.#b
    ), this.mediaSource.addEventListener("endstreaming", this.#M)), this.#n = new Promise((i) => {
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
    return this.#p.wait();
  }
  /**
   * Open the stream, or -- for the initialization segment a seek brings with
   * it -- re-open the one already running.
   */
  async open(e, t) {
    for (const i of t ? [e, t] : [e])
      if (!this.#e.isTypeSupported(i.mimeCodec))
        throw new Error(`unsupported codec: ${i.mimeCodec}`);
    await this.#n, !this.#r && (this.#t ??= this.#L(e.mimeCodec), t && (this.#o ??= this.#L(t.mimeCodec)), this.#t.queue.push(e), t && this.#o.queue.push(t), this.#T(), this.#l());
  }
  push(e, t, i, s) {
    this.#r || (s && this.#d.push(i), e && this.#t?.queue.push({ data: e, mimeCodec: null }), t && this.#o?.queue.push({ data: t, mimeCodec: null }), this.#l());
  }
  replaceSound(e) {
    this.#r || !this.#o || (e.forEach(({ init: t, data: i }, s) => {
      t && this.#o?.queue.push(t), this.#o?.queue.push({
        data: i,
        mimeCodec: null,
        replaced: s === e.length - 1
      });
    }), this.#l());
  }
  #L(e) {
    const t = this.mediaSource.addSourceBuffer(e);
    t.mode = "segments";
    const i = new v(t, e);
    return t.addEventListener("updateend", () => this.#I(i)), t.addEventListener("error", this.#C), i;
  }
  get #a() {
    return [this.#t, this.#o].filter((e) => e !== null);
  }
  /**
   * How long the whole presentation is.
   *
   * Without this the media element has no timeline to offer a viewer: it is
   * what turns `seekable` into the length of the file rather than the length
   * of what has been converted so far.
   */
  setDuration(e) {
    this.#v = e, this.#T();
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
    if (!this.#r) {
      this.#g++, this.#d = [], this.#y = !1, this.#E = !1;
      for (const e of this.#a)
        e.queue = [], e.full = !1, e.removeEnd = null, e.clearing = !0;
      this.#w(), this.#P(!0), this.#l();
    }
  }
  async finish() {
    if (this.#E = !0, this.#r || !this.#t) return;
    const e = this.#g;
    await new Promise((t) => {
      this.#u.push(t), this.#l();
    }), !(this.#r || this.#g !== e) && this.mediaSource.readyState === "open" && this.mediaSource.endOfStream();
  }
  close() {
    this.#r || (this.#r = !0, this.managed && (this.mediaSource.removeEventListener(
      "startstreaming",
      this.#b
    ), this.mediaSource.removeEventListener(
      "endstreaming",
      this.#M
    )), this.#t = null, this.#o = null, this.#d = [], this.#p.abandon(), this.#P(!0));
  }
  /** Tell the sink where playback has got to, so it can evict what is behind. */
  setCurrentTime(e) {
    this.#f = e, this.#S(), this.#l();
  }
  /** Start whatever can be started, and say whether there is room for more. */
  #l() {
    this.#_();
    for (const e of this.#a) this.#i(e);
    this.#P(!1);
  }
  #i(e) {
    if (this.#r || e.busy || this.#v !== null && this.#D() && (this.#T(), this.#v !== null))
      return;
    const { sourceBuffer: t } = e;
    if (e.clearing) {
      e.operation = { type: "clear" };
      try {
        t.remove(0, Number.POSITIVE_INFINITY);
      } catch (s) {
        e.operation = null, e.clearing = !1, this.#A(s);
      }
      return;
    }
    if (e.removeEnd !== null) {
      const s = e.removeEnd;
      e.removeEnd = null, e.operation = { type: "remove" }, t.remove(0, s);
      return;
    }
    if (e.full) return;
    const i = e.queue[0];
    if (i) {
      if (i.mimeCodec !== null && i.mimeCodec !== e.mimeCodec)
        try {
          t.changeType(i.mimeCodec), e.mimeCodec = i.mimeCodec;
        } catch (s) {
          this.#A(s);
          return;
        }
      e.operation = { type: "append", pending: i, epoch: this.#g };
      try {
        t.appendBuffer(i.data);
      } catch (s) {
        e.operation = null, s instanceof DOMException && s.name === "QuotaExceededError" ? (e.full = !0, this.#_(), this.#w(), this.#S()) : this.#A(s);
      }
    }
  }
  #I(e) {
    if (this.#r) return;
    const { operation: t } = e;
    e.operation = null, t?.type === "append" ? t.epoch === this.#g && e.queue[0] === t.pending && (e.queue.shift(), t.pending.mimeCodec === null && this.#N(), t.pending.replaced && this.#s.onSoundReplaced?.()) : t?.type === "remove" ? (e.full = !1, this.#w()) : t?.type === "clear" && (e.clearing = !1), this.#T(), this.#S(), this.#l();
  }
  /**
   * The managed source asking for data again, which is the only thing that
   * reopens the door `endstreaming` closed.
   */
  #b = () => {
    this.#h = !0, this.#_(), this.#w();
  };
  /**
   * The managed source saying it has enough.
   *
   * What is already queued still goes in -- it was converted, and a few
   * fragments are cheaper to append than to convert again -- but nothing more
   * is taken until it asks. This is the whole point of the managed source: it
   * knows what the radio and the battery are doing and the page does not.
   */
  #M = () => {
    this.#h = !1, this.#_(), this.#w();
  };
  #C = () => {
    this.#r || this.#A(new Error("the SourceBuffer rejected what was appended"));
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
    const e = this.#B()?.start;
    this.#y || e === void 0 || (this.#y = !0, this.#s.onMark?.("appended"), this.#s.seek(e));
  }
  /** The ends of what is there of every track, as the media element has it. */
  #B() {
    let e = 0, t = Number.POSITIVE_INFINITY;
    for (const { sourceBuffer: i } of this.#a) {
      const { buffered: s } = i;
      if (s.length === 0) return null;
      e = Math.max(e, s.start(0)), t = Math.min(t, s.end(s.length - 1));
    }
    return e < t && t < Number.POSITIVE_INFINITY ? { start: e, end: t } : null;
  }
  /**
   * Put the length of the file on the MediaSource, once it will take one.
   *
   * The setter only exists while the stream is open and nothing is updating,
   * so this runs again after every operation until it finds its moment. A
   * duration shorter than what is already buffered would evict the difference,
   * so what is buffered wins: it is the file speaking for itself.
   */
  #T() {
    const e = this.#v;
    if (e === null || !this.#D() || this.#a.some((i) => i.busy)) return;
    let t = 0;
    for (const { sourceBuffer: i } of this.#a) {
      const { buffered: s } = i;
      s.length > 0 && (t = Math.max(t, s.end(s.length - 1)));
    }
    this.#v = null;
    try {
      this.mediaSource.duration = Math.max(e, t);
    } catch (i) {
      this.#A(i);
    }
  }
  #D() {
    return !this.#r && this.mediaSource.readyState === "open";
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
  #S() {
    const e = this.#a;
    if (!e.some((r) => r.full) || e.some(
      (r) => r.clearing || r.removeEnd !== null || r.operation?.type === "remove"
    ))
      return;
    const t = this.#f - this.#s.keepBehindSeconds;
    let i = 0;
    for (const r of this.#d) {
      if (r > t) break;
      i = r;
    }
    const s = i - 1e-3;
    if (!(s <= 0)) {
      for (; this.#d.length > 0 && this.#d[0] < i; )
        this.#d.shift();
      for (const r of e)
        r.removeEnd = s, this.#i(r);
    }
  }
  /** How far past the playhead the buffer reaches, in seconds. */
  #F() {
    const e = this.#B()?.end;
    return e === void 0 ? 0 : e - this.#f;
  }
  #_() {
    const e = this.#a, t = e.flatMap((s) => s.queue).reduce((s, { data: r }) => s + r.byteLength, 0), i = !e.some((s) => s.full) && this.#h && this.#F() < this.#s.maxAheadSeconds && t < this.#s.queueHighWaterMark && e.every((s) => s.queue.length < 2);
    this.#p.set(i) && this.#s.onReadyChange?.(i);
  }
  /**
   * Say whether conversion is waiting on the buffer, whichever of the two
   * reasons it is: no room left, or a managed source that wants nothing for
   * now. Both look the same from where the conversion sits.
   */
  #w() {
    const e = this.#a.some((t) => t.full) || !this.#h;
    e !== this.#m && (this.#m = e, this.#s.onBlocked?.(e));
  }
  /** Wake `finish`, either because everything is appended or because we gave up. */
  #P(e) {
    if (!e && (!this.#E || this.#a.some((i) => i.queue.length > 0 || i.busy)))
      return;
    const t = this.#u;
    this.#u = [];
    for (const i of t) i();
  }
  #A(e) {
    this.#s.onError?.(
      e instanceof Error ? e : new Error(String(e))
    );
  }
}
const S = "" + new URL("assets/worker-DIURC4Ye.js", import.meta.url).href, k = S, d = 0.1, l = [
  "loadedmetadata",
  "loadeddata",
  "canplay",
  "playing",
  "waiting"
];
function c(n = !1) {
  return m(n);
}
const y = 'video/mp4; codecs="mp4v.61"';
function _(n = !1) {
  return p(y, n);
}
function a(n) {
  return n instanceof Error ? n : new Error(String(n));
}
function h() {
  return performance.timeOrigin + performance.now();
}
class R extends EventTarget {
  video;
  #e;
  #s;
  #n = null;
  /** Which load messages belong to. Bumped by every load and every stop. */
  #t = 0;
  #o = "idle";
  /** The sink, when the page owns the MediaSource. */
  #h = null;
  #m = null;
  /** The `<source>` child a Managed Media Source needs; see #attachManaged. */
  #g = null;
  /** Whether remote playback was turned off here, and so is ours to turn back. */
  #v = !1;
  #d = null;
  #y = null;
  /** How long the input is, when it turned out to be one that can be seeked. */
  #f = null;
  /**
   * Whether the worker was asked to read again and no media of that read has
   * reached the buffer yet. Until then, what `video.buffered` shows is the
   * media the read is about to throw away.
   */
  #r = !1;
  /** How often playback has run dry since the last seek; see #onSoundReplaced. */
  #E = 0;
  /**
   * Whether the seek behind that read may have landed in the media it throws
   * away, and so has to be made again once the read's own media is in. See
   * #landAgain.
   */
  #p = !1;
  /** Source video properties indexed by presentation time. */
  #u = [];
  /** What sound the programme last said it was carrying. See `AudioTracks`. */
  #L = null;
  /** When `load()` was called, as epoch milliseconds; every mark counts from it. */
  #a = 0;
  /** When the last mark was, so each one can say what it cost on its own. */
  #l = 0;
  /** Built the first time deinterlacing is turned on, and kept after that. */
  #i = null;
  /** Whether deinterlacing was asked for. */
  #I = !1;
  #b = !1;
  /** See `follow`. Kept here so a load started later takes the same answer. */
  #M;
  constructor(e, t = {}) {
    super(), this.video = e, this.#e = t, this.#M = t.follow ?? !1;
    const i = t.mediaSource ?? "auto";
    this.#s = i === "auto" ? c(t.preferManagedMediaSource) ? "worker" : "main" : i, this.video.addEventListener("seeking", this.#V), this.video.addEventListener("seeked", this.#z);
    for (const s of l)
      this.video.addEventListener(s, this.#K);
    t.deinterlace && (this.deinterlace = !0);
  }
  /**
   * Whether the conversion keeps reading an input that is still growing. See
   * `Mpeg2TsPlayerOptions.follow`. Setting it while a load is running takes
   * effect at the next point where the conversion would have ended.
   */
  get follow() {
    return this.#M;
  }
  set follow(e) {
    this.#M = e, this.#n?.postMessage({
      type: "follow",
      id: this.#t,
      follow: e
    });
  }
  get state() {
    return this.#o;
  }
  /**
   * How long the input is, or null while it is a stream that plays as it
   * arrives. The same number reaches the media element as its duration.
   */
  get duration() {
    return this.#f;
  }
  /**
   * What sound the programme is carrying and which of it is being taken, or
   * null before its program map has been read. See `AudioTracks`.
   */
  get audio() {
    return this.#L;
  }
  /**
   * Take the sound from another of the service's streams.
   *
   * What is already converted is gone back over, so the change is heard at the
   * playhead rather than where the conversion had got to, and seeking back into
   * the buffer does not bring the old sound with it. The picture is left alone
   * and nothing is fetched again. What the browser had already taken from the
   * buffer to play next is still the old sound, a few tenths of a second of it.
   * It takes more each time playback runs dry, and from the second time on the
   * playhead is put back where it stands for it to let go of that: a `seeking`
   * and a `seeked` the viewer did not ask for.
   *
   * A stream whose sample rate is not that of the one playing takes over from
   * what is converted next, as does one this service has only now begun to
   * carry from where it begins.
   *
   * The PID is one of `audio.available`. One the program map has yet to name
   * is remembered until it does, so a page restoring a viewer's choice may
   * call this before the map arrives.
   */
  selectAudio(e) {
    this.#C(e, null);
  }
  /**
   * The same choice inside a dual-mono stream, where the two services are the
   * two channels of one stream rather than two streams.
   *
   * A bilingual broadcast in Japan is carried either way, and which way is not
   * the viewer's business: `audio.dualMono` says which control to offer.
   */
  selectDualMono(e) {
    this.#C(null, e);
  }
  #C(e, t) {
    const { buffered: i } = this.video;
    this.#n?.postMessage({
      type: "audio",
      id: this.#t,
      pid: e,
      dualMonoSub: t,
      from: i.length > 0 ? i.start(0) : 0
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
    return this.#I;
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
    this.#I = e, this.#N();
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
  #N() {
    if (!this.#b)
      try {
        !this.#i && this.#e.deinterlacer && (this.#i = this.#e.deinterlacer(this.video)), this.#i && (this.#i.videoTimeline = this.#u, this.#i.enabled = this.#I);
      } catch (e) {
        this.#c("error", { error: a(e) });
      }
  }
  #B(e, t, i) {
    e <= 0 || t <= 0 || this.#D({ start: i, codedSize: { width: e, height: t } });
  }
  /** Add source metadata now, but apply it only when its picture is shown. */
  #T(e) {
    for (const { start: t, interlaced: i, topFieldFirst: s } of e)
      this.#D({
        start: t,
        scan: { interlaced: i, topFieldFirst: s }
      });
  }
  #D(e) {
    const t = this.#u.at(-1), i = {
      start: e.start,
      codedSize: e.codedSize ?? t?.codedSize,
      scan: e.scan ?? t?.scan
    };
    if (t?.start === i.start) this.#u.pop();
    else if (t?.codedSize?.width === i.codedSize?.width && t?.codedSize?.height === i.codedSize?.height && t?.scan?.interlaced === i.scan?.interlaced && t?.scan?.topFieldFirst === i.scan?.topFieldFirst)
      return;
    if (this.#u.push(i), this.video.buffered.length > 0) {
      const s = this.video.buffered.start(0);
      let r = 0;
      for (; r + 1 < this.#u.length && this.#u[r + 1].start <= s; )
        r++;
      r > 0 && this.#u.splice(0, r);
    }
    this.#i && (this.#i.videoTimeline = this.#u);
  }
  #S() {
    this.#u = [], this.#i && (this.#i.videoTimeline = []);
  }
  load(e) {
    if (this.#b)
      return Promise.reject(new Error("the player has been destroyed"));
    if (this.#s === "worker" && !c(this.#e.preferManagedMediaSource))
      return Promise.reject(
        new Error("this browser cannot construct a MediaSource in a worker")
      );
    this.stop();
    const t = this.#t;
    this.#f = null, this.#S(), this.#N(), this.#a = h(), this.#l = this.#a;
    const i = this.#F(), s = new Promise((r, f) => {
      this.#y = { resolve: r, reject: f };
    });
    return this.#k("loading"), i.postMessage({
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
      follow: this.#M,
      zeroAtFirstVideo: this.#e.zeroAtFirstVideo ?? !1,
      pictureWorkers: this.#e.pictureWorkers,
      serviceId: this.#e.serviceId ?? null,
      sink: this.#s,
      encodedVideo: this.#i?.encodedVideo != null,
      preferManagedMediaSource: this.#e.preferManagedMediaSource ?? !1,
      queueHighWaterMark: this.#e.queueHighWaterMark ?? 33554432,
      maxAheadSeconds: this.#e.maxAheadSeconds ?? 8,
      keepBehindSeconds: this.#e.keepBehindSeconds ?? 10
    }), this.#Y(), s;
  }
  /** Abandon the current load. The player stays usable. */
  stop() {
    const e = this.#t;
    this.#t++, this.#n?.postMessage({ type: "stop", id: e }), this.#X(), this.#W(new Error("the load was stopped")), this.#k("idle");
  }
  /** Stop, and give up the worker. The player cannot be loaded again. */
  destroy() {
    if (!this.#b) {
      this.stop(), this.#b = !0, this.video.removeEventListener("seeking", this.#V), this.video.removeEventListener("seeked", this.#z);
      for (const e of l)
        this.video.removeEventListener(e, this.#K);
      this.#i?.destroy(), this.#i = null, this.#n?.terminate(), this.#n = null;
    }
  }
  addEventListener(e, t, i) {
    super.addEventListener(e, t, i);
  }
  removeEventListener(e, t, i) {
    super.removeEventListener(e, t, i);
  }
  #F() {
    if (!this.#n) {
      const e = new Worker(
        this.#e.workerUrl ?? k,
        {
          type: "module"
        }
      );
      e.onmessage = this.#_, e.onerror = (t) => this.#R(new Error(t.message || "the worker failed")), this.#n = e;
    }
    return this.#n;
  }
  #_ = (e) => {
    const t = e.data;
    if (t.id === this.#t)
      switch (t.type) {
        case "handle":
          t.managed && this.#q(), this.video.srcObject = t.handle, this.#U("attached", h());
          break;
        case "open":
          this.#i?.encodedVideo?.append(t.picture.data), this.#w(t.picture, t.sound);
          break;
        case "video-config":
          this.#B(
            t.width,
            t.height,
            t.start
          );
          break;
        case "fragment":
          t.picture && this.#i?.encodedVideo?.append(t.picture), this.#h?.push(
            t.picture,
            t.sound,
            t.start,
            t.randomAccess
          );
          break;
        case "replace-sound":
          this.#h?.replaceSound(t.segments);
          break;
        case "sound-replaced":
          this.#j();
          break;
        case "opened":
          this.#k("converting"), this.#W(null);
          break;
        case "seekable":
          this.#f = t.duration, this.#h?.setDuration(t.duration), this.#c("seekable", { duration: t.duration });
          break;
        case "reset":
          this.#i?.encodedVideo?.reset(), this.#S(), this.#h?.reset();
          break;
        case "scans":
          this.#T(t.scans);
          break;
        case "workers":
          this.#c("workers", {
            pictureWorkers: t.pictureWorkers
          });
          break;
        case "services":
          this.#c("services", t.services);
          break;
        case "audio":
          this.#L = t.audio, this.#c("audio", t.audio);
          break;
        case "private_stream_1":
        case "private_stream_2":
          this.#c(t.type, t.stream);
          break;
        case "mark":
          this.#U(t.name, t.at);
          break;
        case "seek":
          this.#G(t.time);
          break;
        case "progress":
          this.#c("progress", {
            bytesRead: t.bytesRead,
            totalBytes: t.totalBytes
          });
          break;
        case "stats":
          this.#c("stats", t.stats);
          break;
        case "blocked":
          this.#k(t.blocked ? "buffer-full" : "converting");
          break;
        case "finish":
          this.#$();
          break;
        case "completed":
          this.#i?.encodedVideo?.finish(), this.#k("completed"), this.#s === "worker" && this.#O();
          break;
        case "video-data":
          t.data === null ? this.#i?.encodedVideo?.reset() : this.#i?.encodedVideo?.append(t.data);
          break;
        case "error":
          this.#R(new Error(t.message));
          break;
      }
  };
  /** Open a MediaSource here, for browsers that cannot have one in a worker. */
  #w(e, t) {
    const i = this.#t;
    let s;
    try {
      s = this.#h ?? this.#P(i);
    } catch (r) {
      this.#R(a(r));
      return;
    }
    s.open(e, t).then(
      // The worker is waiting on flow to know the open succeeded. Going
      // through ready() rather than saying true covers the case where the
      // append filled the queue on its own.
      () => s.ready().then(() => this.#Q(i, { type: "flow", id: i, ready: !0 })),
      (r) => {
        i === this.#t && this.#R(a(r));
      }
    );
  }
  #P(e) {
    const t = new E({
      preferManaged: this.#e.preferManagedMediaSource,
      queueHighWaterMark: this.#e.queueHighWaterMark ?? 33554432,
      maxAheadSeconds: this.#e.maxAheadSeconds ?? 8,
      keepBehindSeconds: this.#e.keepBehindSeconds ?? 10,
      seek: (i) => this.#G(i),
      onSoundReplaced: () => {
        e === this.#t && this.#j();
      },
      onMark: (i) => this.#U(i, h()),
      onReadyChange: (i) => this.#Q(e, { type: "flow", id: e, ready: i }),
      onBlocked: (i) => {
        e === this.#t && this.#k(i ? "buffer-full" : "converting");
      },
      onError: (i) => {
        e === this.#t && this.#R(i);
      }
    });
    return this.#h = t, this.#m = URL.createObjectURL(t.mediaSource), t.managed ? this.#A(this.#m) : this.video.src = this.#m, this.#U("attached", h()), this.#f !== null && t.setDuration(this.#f), t;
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
  #A(e) {
    this.video.removeAttribute("src"), this.#q();
    const t = document.createElement("source");
    t.type = "video/mp4", t.src = e, this.video.append(t), this.#g = t, this.video.load();
  }
  /**
   * Rule out AirPlay, which a managed source cannot be sent over and which
   * Safari will not open one until the element has given up. The element
   * belongs to whoever made it, so it is put back on the way out -- unless it
   * was already off, and theirs to keep.
   */
  #q() {
    this.video.disableRemotePlayback || (this.video.disableRemotePlayback = !0, this.#v = !0);
  }
  #$() {
    const e = this.#t, t = this.#h;
    t && t.finish().then(
      () => {
        e === this.#t && this.#O();
      },
      (i) => {
        e === this.#t && this.#R(a(i));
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
  #V = () => {
    if (this.#E = 0, this.#f === null || this.#o === "idle" || this.#o === "error") return;
    const e = this.video.currentTime;
    if (this.#H(e) && !this.#r) {
      this.#p = !1;
      return;
    }
    this.#r = !0, this.#p = !0, this.#k("seeking"), this.#S(), this.#Y(), this.#n?.postMessage({
      type: "seek",
      id: this.#t,
      time: e
    });
  };
  /**
   * Take the first media of a read, which starts at `time`: from here the
   * buffer is the read's own.
   *
   * A playhead before the media moves to where it begins; see
   * MseSink#startAtMedia.
   */
  #G(e) {
    this.#r = !1, this.video.currentTime < e ? this.video.currentTime = e : this.#x();
  }
  /**
   * Make the seek a read was for again, now that the read's own media is there
   * to land in.
   *
   * The conversion goes on filling the buffer until the read begins, and may
   * have reached the time the viewer asked for by then. Chrome 158 loses its
   * place when media is removed from under it: a seek still under way stays in
   * `seeking`, and one that had landed plays the few frames it had decoded and
   * waits, however much is appended again. A new seek to the same time goes
   * through (measured by smoke/seek-during-seek.mjs in Rokuban). Only once the
   * time is buffered, though: otherwise #onSeeking would read again.
   */
  #x() {
    if (!this.#p || this.#r) return;
    const { currentTime: e } = this.video;
    this.#H(e) && (this.#p = !1, this.video.currentTime = e);
  }
  /** A seek that lands once the read's own media is in has landed for good. */
  #z = () => {
    this.#r || (this.#p = !1);
  };
  /**
   * Have the browser let go of the sound it has taken out of the buffer, where
   * that has grown to more than a viewer should wait through.
   *
   * Chrome decodes ahead of the playhead, and further each time playback runs
   * dry. A choice of sound was heard 0.29 s later on a stream that never had,
   * 0.89 s later on one that had once, and 1.7 s and 3.1 s later on ones that
   * had again (measured on Chromium 158). A seek empties that and starts it
   * over, and one to where the playhead stands stays inside the buffer: nothing
   * is read again. It stops playback for as long as the browser takes to decode
   * up to there, though, so a stream that has run dry only once keeps the wait.
   */
  #j() {
    if (this.#E < 2 || this.#r) return;
    const { currentTime: e, seeking: t, ended: i } = this.video;
    t || i || !this.#H(e) || (this.video.currentTime = e);
  }
  #K = (e) => {
    this.#o !== "idle" && (this.#U(e.type, h()), e.type === "waiting" && (!this.video.seeking && this.video.played.length > 0 && this.#E++, this.#J()));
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
  #J() {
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
  #U(e, t) {
    if (this.#a === 0) return;
    const i = t - this.#a, s = Math.max(0, t - this.#l);
    this.#l = Math.max(this.#l, t), this.#c("timing", { name: e, sinceLoad: i, sincePrevious: s });
  }
  #H(e) {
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
  #Z = () => {
    this.#x();
    const e = this.video.currentTime;
    this.#s === "main" ? this.#h?.setCurrentTime(e) : this.#n?.postMessage({
      type: "time",
      id: this.#t,
      currentTime: e
    });
  };
  #Q(e, t) {
    e === this.#t && this.#n?.postMessage(t);
  }
  #Y() {
    this.#d === null && (this.#d = setInterval(
      this.#Z,
      200
    ));
  }
  #O() {
    this.#d !== null && (clearInterval(this.#d), this.#d = null);
  }
  #X() {
    this.#O(), this.#r = !1, this.#E = 0, this.#p = !1, this.#i?.encodedVideo?.reset(), this.#S(), this.#h?.close(), this.#h = null, this.#m && URL.revokeObjectURL(this.#m), this.#m = null, this.#g?.remove(), this.#g = null, this.#v && (this.video.disableRemotePlayback = !1, this.#v = !1), this.video.removeAttribute("src"), this.video.srcObject = null, this.video.load();
  }
  #R(e) {
    this.#X(), this.#k("error"), this.#W(e), this.#c("error", { error: e });
  }
  #W(e) {
    const t = this.#y;
    t && (this.#y = null, e ? t.reject(e) : t.resolve());
  }
  #k(e) {
    this.#o !== e && (this.#o = e, this.#c("statechange", { state: e }));
  }
  #c(e, t) {
    this.dispatchEvent(new CustomEvent(e, { detail: t }));
  }
}
export {
  w as DEFAULT_KEEP_BEHIND_SECONDS,
  M as DEFAULT_MAX_AHEAD_SECONDS,
  b as DEFAULT_QUEUE_HIGH_WATER_MARK,
  R as Mpeg2TsPlayer,
  T as requiresManagedMediaSource,
  A as supportsManagedMediaSource,
  _ as supportsPassthrough,
  c as supportsWorkerMediaSource
};
//# sourceMappingURL=index.js.map
