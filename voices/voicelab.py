"""Lantern voice lab: RVC voice conversion + training, backed by Applio.

Runs in voices/applio/venv. Listens on 127.0.0.1:52262.
  GET  /health
  GET  /voices                      -> [voice.json ...]
  POST /convert?voice=<id>          body: float32 PCM @24 kHz -> float32 PCM @24 kHz
  POST /train?voice=<id>            {"epochs": n}   (dataset already in models/<id>/dataset)
  POST /train/stop?voice=<id>
Each voice lives in voices/models/<id>/: voice.json, model.pth, model.index (optional),
dataset/ (training audio), train.json (training progress).
"""
import json, os, re, sys, threading, time, glob, shutil, subprocess, traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

HERE = os.path.dirname(os.path.abspath(__file__))
APPLIO = os.path.join(HERE, "applio")
MODELS = os.path.join(HERE, "models")
PY = os.path.join(APPLIO, "venv", "Scripts", "python.exe")
os.makedirs(MODELS, exist_ok=True)
os.chdir(APPLIO)                      # Applio resolves its model paths relative to its folder
sys.path.insert(0, APPLIO)

import numpy as np
import torch
import soxr

SR = 24000
LOCK = threading.Lock()               # one GPU conversion at a time
TRAINING = {}                         # id -> Popen of the running step
STOPPED = set()
ACTIVE = set()                        # ids with a training job in progress


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def read_json(p, default=None):
    try:
        with open(p, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def write_json(p, data):
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    os.replace(tmp, p)


def vdir(vid):
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", vid or ""):
        raise ValueError("bad voice id")
    return os.path.join(MODELS, vid)


# ---------------- conversion ----------------
class Converter:
    def __init__(self):
        from rvc.infer.infer import VoiceConverter
        import rvc.infer.pipeline as pipeline_mod
        # Applio re-reads the FAISS index on every call; narration converts thousands of phrases,
        # so keep each index (and its reconstructed vectors) in memory.
        real_read = pipeline_mod.faiss.read_index
        cache = {}

        class Cached:
            def __init__(self, idx):
                self.idx, self.ntotal, self.big = idx, idx.ntotal, None

            def reconstruct_n(self, a, b):
                if self.big is None:
                    self.big = self.idx.reconstruct_n(a, b)
                return self.big

            def __getattr__(self, n):
                return getattr(self.idx, n)

        class FaissShim:
            def __getattr__(self, n):
                return getattr(pipeline_mod.faiss_real, n)

            @staticmethod
            def read_index(path):
                key = (path, os.path.getmtime(path))
                if key not in cache:
                    cache.clear(); cache[key] = Cached(real_read(path))
                return cache[key]

        pipeline_mod.faiss_real = pipeline_mod.faiss
        pipeline_mod.faiss = FaissShim()
        self.vc = VoiceConverter()
        self.vc.load_hubert("contentvec")
        self.current = None

    def convert(self, vid, audio24, cfg):
        d = vdir(vid)
        pth = os.path.join(d, "model.pth")
        if self.current != (pth, os.path.getmtime(pth)):
            log("loading voice", vid)
            self.vc.get_vc(pth, 0)
            self.current = (pth, os.path.getmtime(pth))
        index = os.path.join(d, "model.index")
        x = soxr.resample(audio24.astype(np.float64), SR, 16000)
        peak = np.abs(x).max() / 0.95
        if peak > 1:
            x = x / peak
        n_in = len(audio24)
        # a little padding gives the model context at the edges of short phrases
        pad = int(0.25 * 16000)
        x = np.pad(x, (pad, pad))
        out = self.vc.vc.pipeline(
            model=self.vc.hubert_model, net_g=self.vc.net_g, sid=0, audio=x,
            pitch=int(cfg.get("pitch", 0)), f0_method="rmvpe",
            file_index=index if os.path.exists(index) else "",
            index_rate=float(cfg.get("indexRate", 0.6)), pitch_guidance=self.vc.use_f0,
            volume_envelope=1.0, version=self.vc.version, protect=float(cfg.get("protect", 0.4)),
            f0_autotune=False, f0_autotune_strength=1, proposed_pitch=False, proposed_pitch_threshold=155.0)
        tsr = self.vc.tgt_sr
        cut = int(0.25 * tsr)
        out = np.asarray(out, dtype=np.float64)[cut:len(out) - cut]
        y = soxr.resample(out, tsr, SR).astype(np.float32)
        # keep the original length so narration timing stays exact
        y = y[:n_in] if len(y) >= n_in else np.pad(y, (0, n_in - len(y)))
        mix = float(cfg.get("mix", 1.0))   # 1 = fully converted
        if mix < 1:
            y = mix * y + (1 - mix) * audio24.astype(np.float32)
        return y


CONV = None


def converter():
    global CONV
    if CONV is None:
        CONV = Converter()
    return CONV


# ---------------- training ----------------
STEPS = [("prepare", "Preparing your recordings"), ("features", "Learning how the voice sounds"),
         ("train", "Training the voice"), ("index", "Finishing up")]


def train_job(vid, epochs):
    d = vdir(vid)
    name = "lantern_" + vid
    st = {"state": "running", "step": "prepare", "label": STEPS[0][1], "epoch": 0, "epochs": epochs,
          "started": time.time(), "error": None}
    write_json(os.path.join(d, "train.json"), st)
    logf = open(os.path.join(d, "train.log"), "a", encoding="utf-8", errors="replace")

    logs = os.path.join(APPLIO, "logs", name)

    def run(step, args, expect=None):
        st.update(step=step, label=dict(STEPS)[step]); write_json(os.path.join(d, "train.json"), st)
        log("train", vid, step)
        p = subprocess.Popen([PY, "core.py"] + args, cwd=APPLIO, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                             text=True, encoding="utf-8", errors="replace", creationflags=0x08000000,
                             env={**os.environ, "PYTHONUNBUFFERED": "1"})
        TRAINING[vid] = p
        for line in p.stdout:
            logf.write(line); logf.flush()
            m = re.search(r"\| epoch=(\d+)", line) or re.search(r"Epoch (\d+)/", line) or re.search(r"epoch[ =:]+(\d+)", line, re.I)
            if step == "train" and m:
                st["epoch"] = min(epochs, int(m.group(1)))
                el = time.time() - st.setdefault("trainStart", time.time())
                if st["epoch"] > 0:
                    st["eta"] = round(el / st["epoch"] * (epochs - st["epoch"]))
                write_json(os.path.join(d, "train.json"), st)
        p.wait()
        TRAINING.pop(vid, None)
        if vid in STOPPED:
            raise RuntimeError("stopped")
        # Applio exits 0 even when a step fails, so check for what the step should have made
        if p.returncode != 0 or (expect and not expect()):
            raise RuntimeError(f"{dict(STEPS)[step]} failed — see train.log")

    try:
        # every worker loads PyTorch; more than a few at once runs Windows out of memory
        cores = str(max(1, min(4, (os.cpu_count() or 4) - 2)))
        shutil.rmtree(logs, ignore_errors=True)  # start clean
        run("prepare", ["preprocess", "--model-name", name, "--dataset-path", os.path.join(d, "dataset"),
                        "--sample-rate", "40000", "--cpu-cores", cores, "--cut-preprocess", "Automatic",
                        "--normalization-mode", "post"],
            expect=lambda: glob.glob(os.path.join(logs, "sliced_audios", "*.wav")))
        run("features", ["extract", "--model-name", name, "--f0-method", "rmvpe", "--cpu-cores", cores,
                         "--gpu", "0", "--sample-rate", "40000", "--embedder-model", "contentvec", "--include-mutes", "2"],
            expect=lambda: os.path.exists(os.path.join(logs, "config.json")))
        st["trainStart"] = time.time()
        run("train", ["train", "--model-name", name, "--vocoder", "HiFi-GAN", "--save-every-epoch", "25",
                      "--save-only-latest", "--total-epoch", str(epochs), "--sample-rate", "40000",
                      "--batch-size", "8", "--gpu", "0", "--pretrained", "--index-algorithm", "Auto"],
            expect=lambda: glob.glob(os.path.join(logs, f"{name}_*e_*s.pth")))
        run("index", ["index", "--model-name", name, "--index-algorithm", "Auto"])
        # collect the result
        weights = sorted(glob.glob(os.path.join(logs, f"{name}_*e_*s.pth")) + glob.glob(os.path.join(APPLIO, "logs", f"{name}_*e_*s.pth")),
                         key=os.path.getmtime)
        if not weights:
            raise RuntimeError("training finished but no voice file was written — see train.log")
        shutil.copyfile(weights[-1], os.path.join(d, "model.pth"))
        idx = sorted(glob.glob(os.path.join(logs, "*.index")), key=os.path.getmtime)
        idx = [i for i in idx if "trained" not in os.path.basename(i)] or idx
        if idx:
            shutil.copyfile(idx[-1], os.path.join(d, "model.index"))
        # the working files (sliced audio, features, checkpoints) are ~1-2 GB; retraining starts fresh anyway
        shutil.rmtree(logs, ignore_errors=True)
        meta = read_json(os.path.join(d, "voice.json"), {})
        meta.update(ready=True, trainedEpochs=epochs, updated=time.time())
        write_json(os.path.join(d, "voice.json"), meta)
        st.update(state="done", step="done", label="Ready", epoch=epochs, eta=0)
        log("train", vid, "done")
    except Exception as e:
        st.update(state="stopped" if vid in STOPPED else "error", error=str(e))
        log("train", vid, "error", e)
        traceback.print_exc()
    finally:
        STOPPED.discard(vid); ACTIVE.discard(vid)
        write_json(os.path.join(d, "train.json"), st)
        logf.close()


# ---------------- http ----------------
class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def reply(self, code, body, ctype="application/json"):
        if not isinstance(body, (bytes, bytearray)):
            body = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    def do_GET(self):
        u = urlparse(self.path)
        if u.path == "/health":
            return self.reply(200, {"ok": True, "device": "GPU" if torch.cuda.is_available() else "CPU",
                                    "training": sorted(ACTIVE)})
        self.reply(404, {"error": "not found"})

    def do_POST(self):
        u = urlparse(self.path); q = {k: v[0] for k, v in parse_qs(u.query).items()}
        try:
            if u.path == "/convert":
                vid = q["voice"]; cfg = read_json(os.path.join(vdir(vid), "voice.json"), {})
                audio = np.frombuffer(self.body(), dtype=np.float32)
                if not len(audio):
                    return self.reply(200, b"", "application/octet-stream")
                with LOCK:
                    y = converter().convert(vid, audio, cfg)
                return self.reply(200, y.tobytes(), "application/octet-stream")
            if u.path == "/train":
                vid = q["voice"]; d = vdir(vid)
                if vid in ACTIVE:
                    return self.reply(409, {"error": "already training"})
                ACTIVE.add(vid)
                epochs = max(10, min(1000, int(json.loads(self.body() or b"{}").get("epochs", 200))))
                threading.Thread(target=train_job, args=(vid, epochs), daemon=True).start()
                return self.reply(200, {"ok": True})
            if u.path == "/train/stop":
                vid = q["voice"]; STOPPED.add(vid)
                p = TRAINING.get(vid)
                if p:
                    subprocess.run(["taskkill", "/PID", str(p.pid), "/T", "/F"], capture_output=True)
                return self.reply(200, {"ok": True})
        except Exception as e:
            traceback.print_exc()
            return self.reply(500, {"error": str(e)})
        self.reply(404, {"error": "not found"})


if __name__ == "__main__":
    # a training that was cut off by a restart can't continue: mark it
    for f in glob.glob(os.path.join(MODELS, "*", "train.json")):
        s = read_json(f, {})
        if s.get("state") == "running":
            s.update(state="stopped", error="Lantern was closed during training"); write_json(f, s)
    log("voice lab ready on", "GPU" if torch.cuda.is_available() else "CPU")
    ThreadingHTTPServer(("127.0.0.1", 52262), H).serve_forever()
