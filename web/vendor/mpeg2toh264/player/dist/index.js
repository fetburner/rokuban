const S = 33554432;
const k = 8, b = 10;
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
function M() {
  return typeof MediaSource > "u" && h !== void 0;
}
class g {
  #t = !0;
  #i = [];
  get open() {
    return this.#t;
  }
  /** Returns whether this changed anything. */
  set(e) {
    return e === this.#t ? !1 : (this.#t = e, e && this.#s(), !0);
  }
  wait() {
    return this.#t ? Promise.resolve() : new Promise((e) => {
      this.#i.push(e);
    });
  }
  /** Let everyone through whatever the state is, for teardown. */
  abandon() {
    this.#s();
  }
  #s() {
    const e = this.#i;
    this.#i = [];
    for (const t of e) t();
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
  #t;
  #i;
  #s;
  #e = null;
  /** What the `SourceBuffer` was opened with, or last changed to. */
  #p = "";
  /** A codec to move the `SourceBuffer` to before the next append. */
  #a = null;
  #o = [];
  #g = 0;
  #r = null;
  #u = !1;
  /**
   * Whether a managed source wants data at the moment.
   *
   * True until told otherwise, and always true for an unmanaged source, which
   * takes whatever it is given. A managed one starts out not streaming and
   * asks once it is attached and playing, so waiting for permission before the
   * initialization segment would mean waiting for a player that never starts:
   * this holds the door open until `endstreaming` closes it.
   */
  #v = !0;
  /** The last thing said about there being no room, so it is said once. */
  #E = !1;
  /** Whether everything buffered is waiting to be thrown away; see `reset`. */
  #h = !1;
  /** Which stretch of timeline is being filled. Bumped by every `reset`. */
  #A = 0;
  /** A duration to put on the MediaSource as soon as it will take one. */
  #S = null;
  /** Media times a decoder can start from, in order; see #evict. */
  #c = [];
  /** Whether the playhead has been put where the media starts; see #startAtMedia. */
  #n = !1;
  #k = 0;
  #d = !1;
  #b = !1;
  #T = new g();
  #D = [];
  constructor(e) {
    this.#i = e;
    const t = u(e.preferManaged);
    if (!t) throw new Error("this browser has no Media Source Extensions");
    this.#t = t, this.mediaSource = new t(), this.managed = t === h, this.managed && (this.mediaSource.addEventListener(
      "startstreaming",
      this.#B
    ), this.mediaSource.addEventListener("endstreaming", this.#H)), this.#s = new Promise((i) => {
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
    return this.#T.wait();
  }
  /**
   * Open the stream, or -- for the initialization segment a seek brings with
   * it -- re-open the one already running.
   */
  async open(e, t) {
    if (!this.#t.isTypeSupported(e))
      throw new Error(`unsupported codec: ${e}`);
    if (await this.#s, !this.#d) {
      if (this.#e)
        e !== this.#p && (this.#a = e);
      else {
        const i = this.mediaSource.addSourceBuffer(e);
        i.mode = "segments", i.addEventListener("updateend", this.#_), i.addEventListener("error", this.#O), this.#e = i, this.#p = e;
      }
      this.#I({ data: t, init: !0 }), this.#P();
    }
  }
  push(e, t, i) {
    this.#d || (i && this.#c.push(t), this.#I({ data: e, init: !1 }));
  }
  /**
   * How long the whole presentation is.
   *
   * Without this the media element has no timeline to offer a viewer: it is
   * what turns `seekable` into the length of the file rather than the length
   * of what has been converted so far.
   */
  setDuration(e) {
    this.#S = e, this.#P();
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
    this.#d || (this.#A++, this.#o = [], this.#g = 0, this.#c = [], this.#n = !1, this.#b = !1, this.#u = !1, this.#M(), this.#e && (this.#h = !0), this.#U(!0), this.#m(), this.#w());
  }
  async finish() {
    if (this.#b = !0, this.#d || !this.#e) return;
    const e = this.#A;
    await new Promise((t) => {
      this.#D.push(t), this.#w();
    }), !(this.#d || this.#A !== e) && this.mediaSource.readyState === "open" && this.mediaSource.endOfStream();
  }
  close() {
    this.#d || (this.#d = !0, this.managed && (this.mediaSource.removeEventListener(
      "startstreaming",
      this.#B
    ), this.mediaSource.removeEventListener(
      "endstreaming",
      this.#H
    )), this.#e?.removeEventListener("updateend", this.#_), this.#e?.removeEventListener("error", this.#O), this.#e = null, this.#o = [], this.#g = 0, this.#c = [], this.#T.abandon(), this.#U(!0));
  }
  /** Tell the sink where playback has got to, so it can evict what is behind. */
  setCurrentTime(e) {
    this.#k = e, this.#L(), this.#m(), this.#w();
  }
  #I(e) {
    this.#o.push(e), this.#g += e.data.byteLength, this.#m(), this.#w();
  }
  #w() {
    const e = this.#e;
    if (this.#d || !e || e.updating || this.#r)
      return;
    if (this.#h) {
      this.#r = "clear";
      try {
        e.remove(0, Number.POSITIVE_INFINITY);
      } catch (i) {
        this.#r = null, this.#h = !1, this.#l(i);
      }
      return;
    }
    if (this.#u) return;
    const t = this.#o[0];
    if (!t) {
      this.#U(!1);
      return;
    }
    if (this.#a !== null) {
      const i = this.#a;
      this.#a = null;
      try {
        e.changeType(i), this.#p = i;
      } catch (s) {
        this.#l(s);
        return;
      }
    }
    this.#r = "append";
    try {
      e.appendBuffer(t.data);
    } catch (i) {
      this.#r = null, i instanceof DOMException && i.name === "QuotaExceededError" ? (this.#u = !0, this.#m(), this.#M(), this.#L()) : this.#l(i);
    }
  }
  #_ = () => {
    if (this.#r === "append") {
      const e = this.#o.shift();
      e && (this.#g -= e.data.byteLength, e.init || this.#N());
    } else this.#r === "remove" ? (this.#u = !1, this.#M()) : this.#r === "clear" && (this.#h = !1);
    this.#r = null, this.#P(), this.#L(), this.#m(), this.#w();
  };
  /**
   * The managed source asking for data again, which is the only thing that
   * reopens the door `endstreaming` closed.
   */
  #B = () => {
    this.#v = !0, this.#m(), this.#M();
  };
  /**
   * The managed source saying it has enough.
   *
   * What is already queued still goes in -- it was converted, and a few
   * fragments are cheaper to append than to convert again -- but nothing more
   * is taken until it asks. This is the whole point of the managed source: it
   * knows what the radio and the battery are doing and the page does not.
   */
  #H = () => {
    this.#v = !1, this.#m(), this.#M();
  };
  #O = () => {
    this.#l(new Error("the SourceBuffer rejected what was appended"));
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
    const e = this.#e?.buffered;
    this.#n || !e || e.length === 0 || (this.#n = !0, this.#i.onMark?.("appended"), this.#i.seek(e.start(0)));
  }
  /**
   * Put the length of the file on the MediaSource, once it will take one.
   *
   * The setter only exists while the stream is open and nothing is updating,
   * so this runs again after every operation until it finds its moment. A
   * duration shorter than what is already buffered would evict the difference,
   * so what is buffered wins: it is the file speaking for itself.
   */
  #P() {
    const e = this.#S;
    if (e === null || this.#d || this.mediaSource.readyState !== "open" || this.#r || this.#e?.updating) return;
    const t = this.#e?.buffered, i = t && t.length > 0 ? t.end(t.length - 1) : 0;
    this.#S = null;
    try {
      this.mediaSource.duration = Math.max(e, i);
    } catch (s) {
      this.#l(s);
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
  #L() {
    const e = this.#e;
    if (!this.#u || !e || e.updating || this.#r || this.#h || e.buffered.length === 0) return;
    const t = this.#k - this.#i.keepBehindSeconds;
    let i = 0;
    for (const r of this.#c) {
      if (r > t) break;
      i = r;
    }
    const s = i - 1e-3;
    if (!(s <= 0)) {
      for (; this.#c.length > 0 && this.#c[0] < i; )
        this.#c.shift();
      this.#r = "remove", e.remove(0, s);
    }
  }
  /** How far past the playhead the buffer reaches, in seconds. */
  #F() {
    const e = this.#e?.buffered;
    return !e || e.length === 0 ? 0 : e.end(e.length - 1) - this.#k;
  }
  #m() {
    const e = !this.#u && this.#v && this.#F() < this.#i.maxAheadSeconds && this.#g < this.#i.queueHighWaterMark && this.#o.length < 2;
    this.#T.set(e) && this.#i.onReadyChange?.(e);
  }
  /**
   * Say whether conversion is waiting on the buffer, whichever of the two
   * reasons it is: no room left, or a managed source that wants nothing for
   * now. Both look the same from where the conversion sits.
   */
  #M() {
    const e = this.#u || !this.#v;
    e !== this.#E && (this.#E = e, this.#i.onBlocked?.(e));
  }
  /** Wake `finish`, either because everything is appended or because we gave up. */
  #U(e) {
    if (!e && (!this.#b || this.#o.length > 0 || this.#r))
      return;
    const t = this.#D;
    this.#D = [];
    for (const i of t) i();
  }
  #l(e) {
    this.#i.onError?.(
      e instanceof Error ? e : new Error(String(e))
    );
  }
}
const d = 0.1, c = [
  "loadedmetadata",
  "loadeddata",
  "canplay",
  "playing",
  "waiting"
];
function l(n = !1) {
  return m(n);
}
const v = 'video/mp4; codecs="mp4v.61"';
function y(n = !1) {
  return p(v, n);
}
function o(n) {
  return n instanceof Error ? n : new Error(String(n));
}
function a() {
  return performance.timeOrigin + performance.now();
}
class _ extends EventTarget {
  video;
  #t;
  #i;
  #s = null;
  /** Which load messages belong to. Bumped by every load and every stop. */
  #e = 0;
  #p = "idle";
  /** The sink, when the page owns the MediaSource. */
  #a = null;
  #o = null;
  /** The `<source>` child a Managed Media Source needs; see #attachManaged. */
  #g = null;
  /** Whether remote playback was turned off here, and so is ours to turn back. */
  #r = !1;
  #u = null;
  #v = null;
  /** How long the input is, when it turned out to be one that can be seeked. */
  #E = null;
  /** Source video properties indexed by presentation time. */
  #h = [];
  /** What sound the programme last said it was carrying. See `AudioTracks`. */
  #A = null;
  /** When `load()` was called, as epoch milliseconds; every mark counts from it. */
  #S = 0;
  /** When the last mark was, so each one can say what it cost on its own. */
  #c = 0;
  /** Built the first time deinterlacing is turned on, and kept after that. */
  #n = null;
  /** Whether deinterlacing was asked for. */
  #k = !1;
  #d = !1;
  /** See `follow`. Kept here so a load started later takes the same answer. */
  #b;
  constructor(e, t = {}) {
    super(), this.video = e, this.#t = t, this.#b = t.follow ?? !1;
    const i = t.mediaSource ?? "auto";
    this.#i = i === "auto" ? l(t.preferManagedMediaSource) ? "worker" : "main" : i, this.video.addEventListener("seeking", this.#m);
    for (const s of c)
      this.video.addEventListener(s, this.#M);
    t.deinterlace && (this.deinterlace = !0);
  }
  /**
   * Whether the conversion keeps reading an input that is still growing. See
   * `Mpeg2TsPlayerOptions.follow`. Setting it while a load is running takes
   * effect at the next point where the conversion would have ended.
   */
  get follow() {
    return this.#b;
  }
  set follow(e) {
    this.#b = e, this.#s?.postMessage({
      type: "follow",
      id: this.#e,
      follow: e
    });
  }
  get state() {
    return this.#p;
  }
  /**
   * How long the input is, or null while it is a stream that plays as it
   * arrives. The same number reaches the media element as its duration.
   */
  get duration() {
    return this.#E;
  }
  /**
   * What sound the programme is carrying and which of it is being taken, or
   * null before its program map has been read. See `AudioTracks`.
   */
  get audio() {
    return this.#A;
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
    this.#s?.postMessage({
      type: "audio",
      id: this.#e,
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
    this.#s?.postMessage({
      type: "audio",
      id: this.#e,
      pid: null,
      dualMonoSub: e
    });
  }
  /** Which side of the wire ended up owning the MediaSource. */
  get mediaSourceOwner() {
    return this.#i;
  }
  /**
   * Whether the picture is being deinterlaced, which is not quite the same as
   * having asked for it: a source that says it is progressive is left alone,
   * and starts being filtered again the moment it says otherwise. Assigning
   * turns it on or off where it stands, so the two can be compared on the
   * frame; a browser that cannot run it stays false.
   */
  get deinterlace() {
    return this.#n?.running ?? !1;
  }
  /** Whether deinterlacing was asked for, whatever the source turned out to be. */
  get deinterlaceWanted() {
    return this.#k;
  }
  /**
   * The deinterlacer itself, once there has been one, for the settings that
   * are its own -- the field order, and whether a picture goes up per field
   * or per frame. Null until `deinterlace` has been turned on.
   */
  get deinterlacer() {
    return this.#n;
  }
  set deinterlace(e) {
    this.#k = e, this.#T();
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
  #T() {
    if (!this.#d)
      try {
        this.#k && !this.#n && this.#t.deinterlacer && (this.#n = this.#t.deinterlacer(this.video)), this.#n && (this.#n.videoTimeline = this.#h, this.#n.enabled = this.#k);
      } catch (e) {
        this.#f("error", { error: o(e) });
      }
  }
  #D(e, t, i) {
    e <= 0 || t <= 0 || this.#w({ start: i, codedSize: { width: e, height: t } });
  }
  /** Add source metadata now, but apply it only when its picture is shown. */
  #I(e) {
    for (const { start: t, interlaced: i, topFieldFirst: s } of e)
      this.#w({
        start: t,
        scan: { interlaced: i, topFieldFirst: s }
      });
  }
  #w(e) {
    const t = this.#h.at(-1), i = {
      start: e.start,
      codedSize: e.codedSize ?? t?.codedSize,
      scan: e.scan ?? t?.scan
    };
    if (t?.start === i.start) this.#h.pop();
    else if (t?.codedSize?.width === i.codedSize?.width && t?.codedSize?.height === i.codedSize?.height && t?.scan?.interlaced === i.scan?.interlaced && t?.scan?.topFieldFirst === i.scan?.topFieldFirst)
      return;
    if (this.#h.push(i), this.video.buffered.length > 0) {
      const s = this.video.buffered.start(0);
      let r = 0;
      for (; r + 1 < this.#h.length && this.#h[r + 1].start <= s; )
        r++;
      r > 0 && this.#h.splice(0, r);
    }
    this.#n && (this.#n.videoTimeline = this.#h);
  }
  #_() {
    this.#h = [], this.#n && (this.#n.videoTimeline = []);
  }
  load(e) {
    if (this.#d)
      return Promise.reject(new Error("the player has been destroyed"));
    if (this.#i === "worker" && !l(this.#t.preferManagedMediaSource))
      return Promise.reject(
        new Error("this browser cannot construct a MediaSource in a worker")
      );
    this.stop();
    const t = this.#e;
    this.#E = null, this.#_(), this.#T(), this.#S = a(), this.#c = this.#S;
    const i = this.#B(), s = new Promise((r, f) => {
      this.#v = { resolve: r, reject: f };
    });
    return this.#y("loading"), i.postMessage({
      type: "load",
      id: t,
      url: String(e),
      wasmUrl: this.#t.wasmUrl === void 0 ? null : String(this.#t.wasmUrl),
      oversample: this.#t.oversample,
      recoveryInterval: this.#t.recoveryInterval,
      openGopRecovery: this.#t.openGopRecovery,
      splitFieldSamples: this.#t.splitFieldSamples,
      passthrough: this.#t.passthrough ?? !1,
      follow: this.#b,
      pictureWorkers: this.#t.pictureWorkers,
      serviceId: this.#t.serviceId ?? null,
      sink: this.#i,
      preferManagedMediaSource: this.#t.preferManagedMediaSource ?? !1,
      queueHighWaterMark: this.#t.queueHighWaterMark ?? 33554432,
      maxAheadSeconds: this.#t.maxAheadSeconds ?? 8,
      keepBehindSeconds: this.#t.keepBehindSeconds ?? 10
    }), this.#G(), s;
  }
  /** Abandon the current load. The player stays usable. */
  stop() {
    const e = this.#e;
    this.#e++, this.#s?.postMessage({ type: "stop", id: e }), this.#j(), this.#x(new Error("the load was stopped")), this.#y("idle");
  }
  /** Stop, and give up the worker. The player cannot be loaded again. */
  destroy() {
    if (!this.#d) {
      this.stop(), this.#d = !0, this.video.removeEventListener("seeking", this.#m);
      for (const e of c)
        this.video.removeEventListener(e, this.#M);
      this.#n?.destroy(), this.#n = null, this.#s?.terminate(), this.#s = null;
    }
  }
  addEventListener(e, t, i) {
    super.addEventListener(e, t, i);
  }
  removeEventListener(e, t, i) {
    super.removeEventListener(e, t, i);
  }
  #B() {
    if (!this.#s) {
      const e = new Worker(new URL(
        /* @vite-ignore */
        "" + new URL("assets/worker-BsMr1wxJ.js", import.meta.url).href,
        import.meta.url
      ), {
        type: "module"
      });
      e.onmessage = this.#H, e.onerror = (t) => this.#R(new Error(t.message || "the worker failed")), this.#s = e;
    }
    return this.#s;
  }
  #H = (e) => {
    const t = e.data;
    if (t.id === this.#e)
      switch (t.type) {
        case "handle":
          t.managed && this.#L(), this.video.srcObject = t.handle, this.#l("attached", a());
          break;
        case "open":
          this.#O(t.mimeCodec, t.data);
          break;
        case "video-config":
          this.#D(
            t.width,
            t.height,
            t.start
          );
          break;
        case "fragment":
          this.#a?.push(
            t.data,
            t.start,
            t.randomAccess
          );
          break;
        case "opened":
          this.#y("converting"), this.#x(null);
          break;
        case "seekable":
          this.#E = t.duration, this.#a?.setDuration(t.duration), this.#f("seekable", { duration: t.duration });
          break;
        case "reset":
          this.#_(), this.#a?.reset();
          break;
        case "scans":
          this.#I(t.scans);
          break;
        case "workers":
          this.#f("workers", {
            pictureWorkers: t.pictureWorkers
          });
          break;
        case "services":
          this.#f("services", t.services);
          break;
        case "audio":
          this.#A = t.audio, this.#f("audio", t.audio);
          break;
        case "private_stream_1":
        case "private_stream_2":
          this.#f(t.type, t.stream);
          break;
        case "mark":
          this.#l(t.name, t.at);
          break;
        case "seek":
          this.video.currentTime < t.time && (this.video.currentTime = t.time);
          break;
        case "progress":
          this.#f("progress", {
            bytesRead: t.bytesRead,
            totalBytes: t.totalBytes
          });
          break;
        case "stats":
          this.#f("stats", t.stats);
          break;
        case "blocked":
          this.#y(t.blocked ? "buffer-full" : "converting");
          break;
        case "finish":
          this.#F();
          break;
        case "completed":
          this.#y("completed"), this.#i === "worker" && this.#W();
          break;
        case "error":
          this.#R(new Error(t.message));
          break;
      }
  };
  /** Open a MediaSource here, for browsers that cannot have one in a worker. */
  #O(e, t) {
    const i = this.#e;
    let s;
    try {
      s = this.#a ?? this.#N(i);
    } catch (r) {
      this.#R(o(r));
      return;
    }
    s.open(e, t).then(
      // The worker is waiting on flow to know the open succeeded. Going
      // through ready() rather than saying true covers the case where the
      // append filled the queue on its own.
      () => s.ready().then(() => this.#C(i, { type: "flow", id: i, ready: !0 })),
      (r) => {
        i === this.#e && this.#R(o(r));
      }
    );
  }
  #N(e) {
    const t = new E({
      preferManaged: this.#t.preferManagedMediaSource,
      queueHighWaterMark: this.#t.queueHighWaterMark ?? 33554432,
      maxAheadSeconds: this.#t.maxAheadSeconds ?? 8,
      keepBehindSeconds: this.#t.keepBehindSeconds ?? 10,
      seek: (i) => {
        this.video.currentTime < i && (this.video.currentTime = i);
      },
      onMark: (i) => this.#l(i, a()),
      onReadyChange: (i) => this.#C(e, { type: "flow", id: e, ready: i }),
      onBlocked: (i) => {
        e === this.#e && this.#y(i ? "buffer-full" : "converting");
      },
      onError: (i) => {
        e === this.#e && this.#R(i);
      }
    });
    return this.#a = t, this.#o = URL.createObjectURL(t.mediaSource), t.managed ? this.#P(this.#o) : this.video.src = this.#o, this.#l("attached", a()), this.#E !== null && t.setDuration(this.#E), t;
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
  #P(e) {
    this.video.removeAttribute("src"), this.#L();
    const t = document.createElement("source");
    t.type = "video/mp4", t.src = e, this.video.append(t), this.#g = t, this.video.load();
  }
  /**
   * Rule out AirPlay, which a managed source cannot be sent over and which
   * Safari will not open one until the element has given up. The element
   * belongs to whoever made it, so it is put back on the way out -- unless it
   * was already off, and theirs to keep.
   */
  #L() {
    this.video.disableRemotePlayback || (this.video.disableRemotePlayback = !0, this.#r = !0);
  }
  #F() {
    const e = this.#e, t = this.#a;
    t && t.finish().then(
      () => {
        e === this.#e && this.#W();
      },
      (i) => {
        e === this.#e && this.#R(o(i));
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
   */
  #m = () => {
    if (this.#E === null || this.#p === "idle" || this.#p === "error") return;
    const e = this.video.currentTime;
    this.#q(e) || (this.#y("seeking"), this.#_(), this.#G(), this.#s?.postMessage({
      type: "seek",
      id: this.#e,
      time: e
    }));
  };
  #M = (e) => {
    this.#p !== "idle" && (this.#l(e.type, a()), e.type === "waiting" && this.#U());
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
  #U() {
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
  #l(e, t) {
    if (this.#S === 0) return;
    const i = t - this.#S, s = Math.max(0, t - this.#c);
    this.#c = Math.max(this.#c, t), this.#f("timing", { name: e, sinceLoad: i, sincePrevious: s });
  }
  #q(e) {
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
  #z = () => {
    const e = this.video.currentTime;
    this.#i === "main" ? this.#a?.setCurrentTime(e) : this.#s?.postMessage({
      type: "time",
      id: this.#e,
      currentTime: e
    });
  };
  #C(e, t) {
    e === this.#e && this.#s?.postMessage(t);
  }
  #G() {
    this.#u === null && (this.#u = setInterval(
      this.#z,
      200
    ));
  }
  #W() {
    this.#u !== null && (clearInterval(this.#u), this.#u = null);
  }
  #j() {
    this.#W(), this.#_(), this.#a?.close(), this.#a = null, this.#o && URL.revokeObjectURL(this.#o), this.#o = null, this.#g?.remove(), this.#g = null, this.#r && (this.video.disableRemotePlayback = !1, this.#r = !1), this.video.removeAttribute("src"), this.video.srcObject = null, this.video.load();
  }
  #R(e) {
    this.#j(), this.#y("error"), this.#x(e), this.#f("error", { error: e });
  }
  #x(e) {
    const t = this.#v;
    t && (this.#v = null, e ? t.reject(e) : t.resolve());
  }
  #y(e) {
    this.#p !== e && (this.#p = e, this.#f("statechange", { state: e }));
  }
  #f(e, t) {
    this.dispatchEvent(new CustomEvent(e, { detail: t }));
  }
}
export {
  b as DEFAULT_KEEP_BEHIND_SECONDS,
  k as DEFAULT_MAX_AHEAD_SECONDS,
  S as DEFAULT_QUEUE_HIGH_WATER_MARK,
  _ as Mpeg2TsPlayer,
  M as requiresManagedMediaSource,
  w as supportsManagedMediaSource,
  y as supportsPassthrough,
  l as supportsWorkerMediaSource
};
//# sourceMappingURL=index.js.map
