"""Lantern narrator: a small local text-to-speech service (Kokoro, runs offline).

Started by server.mjs on demand. Listens on 127.0.0.1:52261.
  GET  /health                      -> {"ok": true, "device": "GPU"|"CPU"}
  POST /preview  {voice,speed,text} -> audio/mpeg
  POST /job      {dir}              -> queue the audiobook job in <dir>/job.json
  POST /stop     {dir}              -> stop (or unqueue) that job
Each job writes NN.mp3 per chapter, manifest.json (finished chapters + timings) and status.json.
Finished chapters are kept, so a stopped job resumes where it left off.
"""
import io, json, os, re, sys, threading, time, traceback, queue, hashlib
import urllib.request, urllib.error
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler

import numpy as np
import soundfile as sf
import onnxruntime as ort
from kokoro_onnx import Kokoro
from perform import Performer, sentences

PERF_VERSION = 2

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL = os.path.join(HERE, "models", "kokoro-v1.0.onnx")
VOICES = os.path.join(HERE, "models", "voices-v1.0.bin")
PORT = int(os.environ.get("LANTERN_TTS_PORT", "52261"))
SR = 24000

PAUSE = {"p": 0.45, "h2": 1.1, "h3": 0.85, "brk": 1.3, "title": 1.4}
# Original voices made by blending Kokoro's built-in voices: (parts, pace multiplier, accent, character strength)
# Strength pushes a voice away from the average voice. Tested: it keeps speech fully intelligible but mostly
# shifts pitch, and makes deep voices flatter, so only the light voices get a push.
BLENDS = {
    # serious narrators
    "x_rosalind": ([("bf_isabella", .45), ("bf_lily", .30), ("bf_alice", .25)], .95, "en-gb", 1.25),
    "x_celeste":  ([("af_heart", .50), ("af_jessica", .30), ("af_bella", .20)], .97, "en-us", 1.25),
    "x_ashford":  ([("am_onyx", .60), ("bm_lewis", .40)], .90, "en-gb", 1.0),
    "x_graves":   ([("am_onyx", .70), ("am_fenrir", .30)], .90, "en-us", 1.0),
    # characters
    "x_sage":     ([("am_onyx", .60), ("am_michael", .25), ("bm_lewis", .15)], .84, "en-us", 1.0),
    "x_wizard":   ([("bm_fable", .50), ("bm_lewis", .30), ("bm_daniel", .20)], .86, "en-gb", 1.0),
    "x_hero":     ([("am_fenrir", .55), ("am_adam", .30), ("am_onyx", .15)], .96, "en-us", 1.0),
    "x_hype":     ([("am_puck", .60), ("am_echo", .25), ("am_adam", .15)], 1.12, "en-us", 1.0),
    "x_pixie":    ([("af_jessica", .45), ("af_sky", .30), ("bf_lily", .25)], 1.06, "en-us", 1.2),
}
LANG = {"a": "en-us", "b": "en-gb", "e": "es", "f": "fr-fr", "h": "hi", "i": "it", "j": "ja", "p": "pt-br", "z": "cmn"}


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def load_model():
    try:
        if hasattr(ort, "preload_dlls"):
            ort.preload_dlls()
        if "CUDAExecutionProvider" in ort.get_available_providers():
            s = ort.InferenceSession(MODEL, providers=["CUDAExecutionProvider", "CPUExecutionProvider"])
            if s.get_providers()[0] == "CUDAExecutionProvider":
                k = Kokoro.from_session(s, VOICES)
                k.create("Ready.", voice="af_heart")  # fails fast if the GPU can't run it
                return k, "GPU"
    except Exception as e:
        log("GPU unavailable, using CPU:", e)
    k = Kokoro(MODEL, VOICES)
    return k, "CPU"


ort.set_default_logger_severity(3)
KOKORO, DEVICE = load_model()
log("narrator ready on", DEVICE)
SYNTH = threading.Lock()  # one synthesis at a time; previews slip in between job chunks


_STYLES = {}


_MEAN = None


# ---------------- custom voices (RVC models, converted by voices/voicelab.py) ----------------
VOICE_MODELS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "voices", "models")
LAB = "http://127.0.0.1:52262"


def custom(voice):
    """voice.json for an 'rvc:<id>' voice, else None."""
    if not isinstance(voice, str) or not voice.startswith("rvc:"):
        return None
    vid = voice[4:]
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", vid):
        return None
    cfg = read_json(os.path.join(VOICE_MODELS, vid, "voice.json"))
    if cfg is not None:
        cfg["id"] = vid
        try:
            cfg["_mtime"] = os.path.getmtime(os.path.join(VOICE_MODELS, vid, "model.pth"))
        except OSError:
            cfg["_mtime"] = 0
    return cfg


def lab_convert(vid, audio):
    req = urllib.request.Request(f"{LAB}/convert?voice={vid}", data=audio.astype(np.float32).tobytes(), method="POST",
                                 headers={"Content-Type": "application/octet-stream"})
    for attempt in range(40):  # the voice lab may still be starting
        try:
            with urllib.request.urlopen(req, timeout=300) as r:
                return np.frombuffer(r.read(), dtype=np.float32).copy()
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"voice conversion failed: {e.read()[:200]!r}")
        except OSError:
            time.sleep(3)
    raise RuntimeError("the voice lab is not running")


def voice_args(voice):
    """Returns (voice name or blended style, pace multiplier, accent)."""
    global _MEAN
    c = custom(voice)
    if c is not None:
        return voice_args(c.get("base") or "am_michael")
    if voice in BLENDS:
        parts, mult, lang, ex = BLENDS[voice]
        if voice not in _STYLES:
            total = sum(w for _, w in parts)
            style = sum(w * KOKORO.get_voice_style(v) for v, w in parts) / total
            if ex != 1.0:
                if _MEAN is None:
                    eng = [v for v in KOKORO.get_voices() if v[:2] in ("af", "am", "bf", "bm")]
                    _MEAN = np.mean([KOKORO.get_voice_style(v) for v in eng], axis=0)
                style = _MEAN + ex * (style - _MEAN)
            _STYLES[voice] = style.astype(np.float32)
        return _STYLES[voice], mult, lang
    if voice not in KOKORO.get_voices():
        voice = "af_heart"
    return voice, 1.0, LANG.get(voice[:1], "en-us")


def narrator_parts(voice):
    c = custom(voice)
    if c is not None:
        return narrator_parts(c.get("base") or "am_michael")
    return [v for v, _ in BLENDS[voice][0]] if voice in BLENDS else [voice]


def base_name(v):
    return v.split("_", 1)[-1].capitalize()


def make_performer(job_or_opts, paragraphs):
    o = job_or_opts
    return Performer(speak, o.get("voice", "af_heart"), narrator_parts(o.get("voice", "af_heart")),
                     pace=o.get("speed", 1), style=o.get("style", "natural"), full_cast=o.get("cast", True),
                     paragraphs=paragraphs, voice_name=base_name)


def speak(text, voice, speed):
    style, mult, lang = voice_args(voice)
    pace = max(0.5, min(2.0, float(speed) * mult))
    with SYNTH:
        audio, _ = KOKORO.create(text, voice=style, speed=pace, lang=lang)
    audio = audio.astype(np.float32)
    c = custom(voice)
    if c is not None and len(audio):
        audio = lab_convert(c["id"], audio)
    return audio


def to_mp3(audio):
    buf = io.BytesIO()
    sf.write(buf, audio, SR, format="MP3", subtype="MPEG_LAYER_III")
    return buf.getvalue()


def read_json(path, default=None):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def write_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False)
    os.replace(tmp, path)


# ---------------- jobs ----------------
JOBS = queue.Queue()
QUEUED = set()
STOP = set()
LOCK = threading.Lock()


def job_sig(job):
    c = custom(job["voice"])  # a custom voice's settings or a retrained model mean new audio
    cv = [c.get(k) for k in ("base", "pitch", "indexRate", "protect", "mix", "_mtime")] if c else None
    return hashlib.sha1(json.dumps([job["voice"], job["speed"], job.get("style", "natural"), job.get("cast", True),
                                    PERF_VERSION] + ([cv] if cv else [])).encode()).hexdigest()[:10]


def chapter_sig(ch):
    return hashlib.sha1(json.dumps([[b["text"], b["kind"]] for b in ch["blocks"]], ensure_ascii=False).encode()).hexdigest()[:10]


def run_job(d):
    job = read_json(os.path.join(d, "job.json"))
    if not job:
        return
    sig = job_sig(job)
    every = job["chapters"]
    chapters = [c for c in every if not c.get("skip")]
    manifest = read_json(os.path.join(d, "manifest.json"), {}) or {}
    if manifest.get("sig") != sig:
        manifest = {"sig": sig, "chapters": {}}
    manifest.update({"title": job.get("title"), "voice": job["voice"], "speed": job["speed"],
                     "hideRepeats": job.get("hideRepeats", True), "order": [c["id"] for c in chapters]})
    words_total = sum(len(b["text"].split()) for c in chapters for b in c["blocks"]) or 1
    status = {"state": "running", "device": DEVICE, "total": len(chapters), "done": 0,
              "current": None, "started": time.time(), "eta": None, "pct": 0}

    def words_done():
        return sum(len(b["text"].split()) for c in chapters if c["id"] in manifest["chapters"] for b in c["blocks"])

    perf = make_performer(job, [b["text"] for c in every for b in c["blocks"] if b["kind"] == "p"])
    if perf.cast:
        manifest["cast"] = perf.cast.summary(base_name)
        write_json(os.path.join(d, "manifest.json"), manifest)
    t0, w0 = time.time(), None
    for i, ch in enumerate(chapters):
        if d in STOP:
            break
        csig = chapter_sig(ch)
        have = manifest["chapters"].get(ch["id"])
        fname = f"{i + 1:02d}.mp3"
        if have and have.get("sig") == csig and os.path.exists(os.path.join(d, have["file"])):
            continue
        if w0 is None:
            w0 = words_done(); t0 = time.time()
        status.update(current=ch["title"], currentIndex=i, done=len(manifest["chapters"]))
        write_json(os.path.join(d, "status.json"), status)
        log("narrating", os.path.basename(d), f"[{i + 1}/{len(chapters)}]", ch["title"])

        parts, segs, t = [], [], 0.0
        chapter_words = 0
        stopped = False
        for bi, b in enumerate(ch["blocks"]):
            if d in STOP:
                stopped = True; break
            start = t
            perf.marks = []
            a = perf.block(b["text"], b["kind"])
            if len(a):
                parts.append(a); t += len(a) / SR
            if b["kind"] != "brk" and b["text"].strip():
                seg = {"t": round(start, 2), "b": b.get("b"), "p": b.get("page")}
                if len(perf.marks) > 1:  # phrase starts: [word index, seconds into the paragraph]
                    seg["w"] = [[w, round(n / SR, 2)] for w, n in perf.marks]
                segs.append(seg)
            chapter_words += len(b["text"].split())
            # live progress + ETA
            done_w = words_done() + chapter_words
            rate = (done_w - w0) / max(1e-3, time.time() - t0)
            status["pct"] = round(done_w / words_total, 4)
            status["eta"] = round((words_total - done_w) / rate) if rate > 0 else None
            status["chapterPct"] = round((bi + 1) / len(ch["blocks"]), 3)
            if bi % 4 == 0:
                write_json(os.path.join(d, "status.json"), status)
        if stopped:
            break
        if not parts:
            continue
        audio = np.concatenate(parts)
        tmp = os.path.join(d, fname + ".part")
        with open(tmp, "wb") as f:
            f.write(to_mp3(audio))
        os.replace(tmp, os.path.join(d, fname))
        manifest["chapters"][ch["id"]] = {"sig": csig, "file": fname, "title": ch["title"], "page": ch["page"],
                                          "duration": round(len(audio) / SR, 2), "segs": segs}
        write_json(os.path.join(d, "manifest.json"), manifest)

    done = all(c["id"] in manifest["chapters"] for c in chapters)
    status.update(state="done" if done else "stopped", current=None, done=len(manifest["chapters"]),
                  pct=1 if done else status["pct"], eta=None, finished=time.time())
    write_json(os.path.join(d, "manifest.json"), manifest)
    write_json(os.path.join(d, "status.json"), status)
    log("finished" if done else "stopped", os.path.basename(d))


def worker():
    while True:
        d = JOBS.get()
        with LOCK:
            QUEUED.discard(d)
        if d in STOP:
            STOP.discard(d)
            st = read_json(os.path.join(d, "status.json"), {}) or {}
            st["state"] = "stopped"; write_json(os.path.join(d, "status.json"), st)
            continue
        try:
            run_job(d)
        except Exception as e:
            traceback.print_exc()
            st = read_json(os.path.join(d, "status.json"), {}) or {}
            st.update(state="error", error=str(e)); write_json(os.path.join(d, "status.json"), st)
        STOP.discard(d)


threading.Thread(target=worker, daemon=True).start()


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"{}")

    def reply(self, code, data, ctype="application/json"):
        if not isinstance(data, (bytes, bytearray)):
            data = json.dumps(data).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.startswith("/health"):
            return self.reply(200, {"ok": True, "device": DEVICE, "queued": len(QUEUED)})
        self.reply(404, {"error": "not found"})

    def do_POST(self):
        try:
            b = self.body()
            if self.path == "/preview":
                text = (b.get("text") or "This is how I will sound reading your book.")[:900]
                paras = [p for p in text.splitlines() if p.strip()] or [text]
                perf = make_performer(b, paras)
                audio = np.concatenate([perf.block(p, "p") for p in paras])
                return self.reply(200, to_mp3(audio), "audio/mpeg")
            if self.path == "/job":
                d = os.path.abspath(b["dir"])
                STOP.discard(d)
                with LOCK:
                    if d not in QUEUED:
                        QUEUED.add(d); JOBS.put(d)
                st = read_json(os.path.join(d, "status.json"), {}) or {}
                if st.get("state") != "running":
                    st.update(state="queued", device=DEVICE); write_json(os.path.join(d, "status.json"), st)
                return self.reply(200, {"ok": True})
            if self.path == "/stop":
                STOP.add(os.path.abspath(b["dir"]))
                return self.reply(200, {"ok": True})
            self.reply(404, {"error": "not found"})
        except Exception as e:
            traceback.print_exc()
            self.reply(500, {"error": str(e)})


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
