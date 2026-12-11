"""Performance layer for the Lantern narrator.

Turns plain paragraphs into a performed reading:
  * full cast: quoted dialogue is attributed to speakers ("said Fargo", "Morhaime asked", "he said")
    and each speaking character gets a consistent voice matched to their gender;
  * sentence-level delivery: questions/exclamations get more lift, dialogue moves a touch faster,
    dashes and ellipses become real pauses, a little natural variation in pace;
  * studio polish: trims the model's uneven silences and evens out loudness between voices.
"""
import re, hashlib
import numpy as np

SR = 24000

STYLES = {
    "measured": dict(para=.55, sent=.10, dash=.14, ellipsis=.35, heading=1.0, brk=1.4, chapter=1.2,
                     dlg=1.00, ask=1.00, excl=1.00, jitter=.03, head_pace=.95),
    "natural":  dict(para=.62, sent=.16, dash=.20, ellipsis=.45, heading=1.2, brk=1.6, chapter=1.5,
                     dlg=1.04, ask=1.03, excl=1.06, jitter=.07, head_pace=.92),
    "dramatic": dict(para=.82, sent=.24, dash=.28, ellipsis=.70, heading=1.6, brk=2.2, chapter=2.0,
                     dlg=1.06, ask=1.05, excl=1.10, jitter=.11, head_pace=.88),
}

SAY = (r"said|says|asked|asks|told|tells|recalled|recalls|added|adds|replied|replies|whispered|shouted|yelled|"
       r"explained|explains|wrote|writes|remembered|remembers|continued|insisted|admitted|noted|joked|laughed|"
       r"muttered|snapped|cried|called|answered|responded|declared|exclaimed|murmured|sighed|growled|warned|"
       r"agreed|argued|recounted|reflected|quipped|conceded|observed|stated|pleaded|begged|demanded|offered")
NAME = r"([A-Z][a-zA-Z’'\-]+(?:\s+(?:[A-Z][a-zA-Z’'\-]+|de|van|von|da|del)){0,3})"
STOP = set("""The A An But And Then When He She They It I We You This That There His Her Their One In On At As So If
Yes No Oh Well Later Now Still Yet Or Because After Before While Once Even Only Some Many Most Others Everyone
Nobody Somebody Someone Instead Meanwhile Today Tomorrow Yesterday Sometimes Who What Where Why How""".split())
MALE_W = re.compile(r"\b(he|him|his|himself)\b", re.I)
FEMALE_W = re.compile(r"\b(she|her|hers|herself)\b", re.I)
DESC_M = re.compile(r"\b(man|boy|father|dad|husband|brother|son|uncle|grandfather|king|guy|gentleman|actor|waiter)\b", re.I)
DESC_F = re.compile(r"\b(woman|girl|mother|mom|wife|sister|daughter|aunt|grandmother|queen|lady|actress|waitress)\b", re.I)

MALE_NAMES = set("""aaron adam adrian alan albert alex alexander allen andrew andy anthony arthur austin ben benjamin bill billy
bob bobby brad bradley brandon brendan brett brian bruce bryan carl carlos chad charles charlie chris christopher chuck
clint cody colin craig curtis dan daniel danny darren dave david dean dennis derek don donald doug douglas duane dustin
dylan ed eddie edward eric erich erik evan frank fred gabe gabriel gary gavin geoff geoffrey george glenn gordon graham
greg gregory harold harry henry hunter ian isaac jack jacob jake james jamie jared jason jay jeff jeffrey jeremy jerry
jesse jim jimmy joe joel john johnny jon jonathan jordan jose joseph josh joshua juan justin keith ken kenneth kevin kirk
kyle larry lee leo leonard louis lucas luke marc marcus mark martin matt matthew max michael mike mitch nathan neil nick
nicholas noah oliver omar oscar patrick paul pete peter phil philip ralph randy ray raymond richard rick ricky rob robert
rod roger ron ronald ross roy russell ryan sam samuel scott sean seth shane shawn simon stan stanley stephen steve steven
stu stuart ted terry thomas tim timothy todd tom tommy tony travis trevor tyler victor vince vincent walter wayne will
william zach zachary bobby chet dustin rob sid stu thor""".split())
FEMALE_NAMES = set("""abby abigail alexis alice alicia alison allison amanda amber amy andrea angela anna anne annie april
ashley barbara becky beth betty brenda brianna brittany carol caroline carrie catherine cathy charlotte chelsea cheryl
chloe christina christine cindy claire courtney crystal cynthia dana danielle debbie deborah denise diana diane donna
dorothy elaine elena elizabeth ellen emily emma erica erin eva evelyn faith grace hannah heather helen holly jackie jane
janet jasmine jean jen jennifer jenny jessica jill joan joanna jodi julia julie karen kate katherine kathleen kathy katie
kelly kim kimberly kristen laura lauren leah linda lisa lori louise lucy lynn madison maggie mandy margaret maria marie
marilyn martha mary megan melanie melissa michelle molly monica nancy natalie nicki nicole nina olivia pam pamela patricia
paula rachel rebecca regina rita rose ruth sabrina sally samantha sandra sara sarah shannon sharon shelly sophia stacy
stephanie sue susan tammy tanya tara teresa tiffany tina tracy valerie vanessa veronica victoria wendy whitney yvonne
zoe""".split())

POOL_M = ["am_michael", "bm_george", "am_adam", "bm_daniel", "am_eric", "am_liam", "bm_fable", "am_echo",
          "am_puck", "am_fenrir", "bm_lewis", "am_onyx"]
POOL_F = ["af_bella", "bf_emma", "af_sarah", "bf_alice", "af_jessica", "af_river", "bf_lily", "af_aoede",
          "af_nova", "af_kore", "bf_isabella", "af_heart"]


def _h(s):
    return int(hashlib.md5(s.encode("utf-8")).hexdigest()[:8], 16)


def clean(text):
    t = re.sub(r"https?://\S+|www\.\S+", "", text)
    t = re.sub(r"(?<=\w)\s*\[\d+\]", "", t)  # footnote markers
    t = t.replace("…", "...")
    t = re.sub(r"(\d)\s*–\s*(\d)", r"\1 to \2", t)
    t = re.sub(r"\s+", " ", t).strip()
    return t


# ---------------- dialogue ----------------
def split_quotes(text, open_quote=False):
    """[(is_quote, text)], quote_left_open. Handles “curly” and "straight" quotes and unclosed quotes."""
    segs, buf, inq = [], "", open_quote
    for ch in text:
        if not inq and ch in "“\"":
            if buf.strip():
                segs.append((False, buf))
            buf, inq = "", True
            continue
        if inq and ch in "”\"":
            if buf.strip():
                segs.append((True, buf))
            buf, inq = "", False
            continue
        buf += ch
    if buf.strip():
        segs.append((inq, buf))
    return segs, inq


def is_dialogue(q):
    q = q.strip()
    return len(q.split()) >= 4 or bool(re.search(r"[.,!?—–-]$", q))


def _name(n):
    """Drop leading capitalised non-names ("Then Fargo" -> "Fargo")."""
    toks = n.split()
    while toks and toks[0] in STOP:
        toks.pop(0)
    return " ".join(toks) if toks else None


def attribute(after, before):
    """Who said it, from the narration right after (or before) a quote."""
    a = after[:90]
    b = before[-90:]
    m = re.match(rf"^\W*(?:{SAY})\s+{NAME}", a)
    if m and _name(m.group(1)):
        return ("name", _name(m.group(1)))
    m = re.match(rf"^\W*{NAME},?\s+(?:{SAY})\b", a)
    if m and _name(m.group(1)):
        return ("name", _name(m.group(1)))
    m = re.match(rf"^\W*(he|she)\s+(?:{SAY})\b", a, re.I)
    if m:
        return ("pron", "m" if m.group(1).lower() == "he" else "f")
    m = re.match(rf"^\W*(?:{SAY})\s+(?:a|an|the|one|his|her|another)\s+([\w’'\- ]{{2,50}}?)(?:[,.;:]|$|\s(?:who|at|in|of|from|on)\b)", a)
    if m:
        return ("desc", m.group(1).strip())
    m = re.search(rf"{NAME}\s+(?:{SAY})(?:\s+\w+){{0,3}}[,:]?\s*$", b)
    if m and _name(m.group(1)):
        return ("name", _name(m.group(1)))
    m = re.search(rf"\b(he|she)\s+(?:{SAY})(?:\s+\w+){{0,3}}[,:]?\s*$", b, re.I)
    if m:
        return ("pron", "m" if m.group(1).lower() == "he" else "f")
    return None


def key_of(name):
    return name.split()[-1].strip("’'").lower()


class Cast:
    """Finds the book's speaking characters and gives each a consistent voice."""

    def __init__(self, paragraphs, narrator_parts):
        self.lines, self.names, self.desc_gender, self.scenes = {}, {}, {}, {}
        for pi, p in enumerate(paragraphs):
            segs, _ = split_quotes(p)
            for i, (q, t) in enumerate(segs):
                if not q or not is_dialogue(t):
                    continue
                after = segs[i + 1][1] if i + 1 < len(segs) and not segs[i + 1][0] else ""
                before = segs[i - 1][1] if i > 0 and not segs[i - 1][0] else ""
                who = attribute(after, before)
                if who and who[0] == "name":
                    k = key_of(who[1])
                    self.lines[k] = self.lines.get(k, 0) + 1
                    self.scenes.setdefault(k, set()).add(pi // 25)
                    if len(who[1]) > len(self.names.get(k, "")):
                        self.names[k] = who[1]
        self.gender = {k: self._guess_gender(k, paragraphs) or self._name_gender(self.names[k]) for k in self.lines}
        exclude = set(narrator_parts)
        pools = {"m": [v for v in POOL_M if v not in exclude], "f": [v for v in POOL_F if v not in exclude]}
        # Most prominent speakers choose first; each picks the voice least used by characters
        # who share scenes with them, so people talking to each other sound different.
        self.voice, uses = {}, {}
        for k in sorted(self.lines, key=lambda k: (-self.lines[k], k)):
            g = self.gender[k]
            if g not in pools or not pools[g]:
                continue
            def clash(v):
                return sum(len(self.scenes[k] & self.scenes[o]) for o, ov in self.voice.items() if ov == v)
            best = min(pools[g], key=lambda v: (clash(v), uses.get(v, 0), pools[g].index(v)))
            self.voice[k] = best
            uses[best] = uses.get(best, 0) + 1
        self.pools = pools

    @staticmethod
    def _name_gender(name):
        first = name.split()[0].lower() if len(name.split()) > 1 else ""
        return "m" if first in MALE_NAMES else "f" if first in FEMALE_NAMES else None

    @staticmethod
    def _guess_gender(k, paragraphs):
        m = f = 0
        pat = re.compile(rf"\b{re.escape(k)}\b", re.I)
        for p in paragraphs:
            hit = pat.search(p)
            if not hit:
                continue
            tail = p[hit.end(): hit.end() + 240]
            m += len(MALE_W.findall(tail)); f += len(FEMALE_W.findall(tail))
        if m >= 2 and m >= 2.5 * f:
            return "m"
        if f >= 2 and f >= 2.5 * m:
            return "f"
        return None

    def voice_for_desc(self, desc):
        g = "f" if DESC_F.search(desc) else "m" if DESC_M.search(desc) else None
        if not g or not self.pools.get(g):
            return None, g
        pool = self.pools[g]
        return pool[_h(desc) % len(pool)], g

    def summary(self, voice_name=lambda v: v):
        return [{"name": self.names[k], "voice": self.voice[k], "voiceName": voice_name(self.voice[k]),
                 "lines": self.lines[k], "gender": self.gender[k]}
                for k in sorted(self.voice, key=lambda k: -self.lines[k])]


# ---------------- sentences ----------------
def sentences(text):
    parts = re.split(r"(?<=[.!?])[”\"’)]{0,3}\s+(?=[“\"‘(]{0,3}[A-Z0-9])", text)
    # re.split drops the closing quote char that matched inside the lookbehind group; reattach by re-scanning
    out, pos = [], 0
    for p in parts:
        i = text.find(p, pos)
        if i < 0:
            out.append(p); continue
        j = i + len(p)
        while j < len(text) and text[j] in "”\"’)":
            j += 1
        out.append(text[i:j]); pos = j
    merged = []
    for s in out:
        s = s.strip()
        if not s:
            continue
        if merged and (len(merged[-1].split()) < 3 or len(s.split()) < 2):
            merged[-1] += " " + s
        else:
            merged.append(s)
    # keep each piece a comfortable size for the model
    final = []
    for s in merged:
        while len(s) > 400:
            cut = max(s.rfind(", ", 0, 400), s.rfind("; ", 0, 400))
            if cut < 120:
                cut = s.rfind(" ", 0, 400)
            final.append(s[:cut + 1].strip()); s = s[cut + 1:].strip()
        final.append(s)
    return [s for s in final if re.search(r"\w", s)]


def phrases(sentence):
    """Split at interrupting dashes and ellipses: [(text, pause_kind_after)]."""
    out = []
    for piece in re.split(r"(\s*(?:—|–|--)\s*|\s*\.\.\.\s*)", sentence):
        if not piece:
            continue
        if re.fullmatch(r"\s*(?:—|–|--)\s*", piece):
            if out: out[-1] = (out[-1][0], "dash")
            continue
        if re.fullmatch(r"\s*\.\.\.\s*", piece):
            if out: out[-1] = (out[-1][0] + "...", "ellipsis")
            continue
        out.append((piece.strip(), None))
    # don't strand tiny fragments: glue anything under 3 words onto a neighbour with a comma
    glued = []
    for t, k in out:
        if glued and (len(t.split()) < 3 or len(glued[-1][0].split()) < 3) and glued[-1][1] == "dash":
            glued[-1] = (glued[-1][0] + ", " + t, k)
        else:
            glued.append((t, k))
    return [(t, k) for t, k in glued if re.search(r"\w", t)]


# ---------------- audio polish ----------------
def trim(a, thr=0.012, keep=0.035):
    idx = np.flatnonzero(np.abs(a) > thr)
    if not len(idx):
        return a[:0]
    k = int(keep * SR)
    return a[max(0, idx[0] - k): min(len(a), idx[-1] + k)]


def level(a, target=0.075):
    act = a[np.abs(a) > 0.01]
    if len(act) < SR // 20:
        return a
    rms = float(np.sqrt(np.mean(act ** 2)))
    g = np.clip(target / max(rms, 1e-4), 0.5, 2.5)
    a = a * g
    peak = float(np.abs(a).max())
    return a * (0.95 / peak) if peak > 0.95 else a


def silence(sec):
    return np.zeros(max(0, int(SR * sec)), np.float32)


# ---------------- the performer ----------------
class Performer:
    def __init__(self, speak, narrator, narrator_parts, pace=1.0, style="natural", full_cast=True,
                 paragraphs=(), voice_name=lambda v: v):
        """speak(text, voice, pace) -> float32 audio. narrator: voice id understood by speak()."""
        self.speak, self.narrator, self.pace = speak, narrator, float(pace)
        self.S = STYLES.get(style, STYLES["natural"])
        self.full_cast = full_cast
        self.marks = []  # set by block(): [(word index, sample offset)] per phrase
        self.cast = Cast(paragraphs, narrator_parts) if full_cast else None
        self.voice_name = voice_name
        self.open_quote = False
        self.recent = []  # recent speakers [(para_no, key, voice, gender)]
        self.para_no = 0

    def _jit(self, s):
        j = self.S["jitter"]
        return 1 + j * ((_h(s) % 1000) / 1000 - 0.5)

    def _say(self, text, voice, pace):
        a = self.speak(text, voice, pace)
        return level(trim(a.astype(np.float32)))

    def _speaker_voice(self, who, para_speaker):
        if not self.cast:
            return None, None
        if who:
            kind, val = who
            if kind == "name":
                k = key_of(val)
                return self.cast.voice.get(k), k
            if kind == "pron":
                for _, k, v, g in reversed(self.recent[-6:]):
                    if g == val and v:
                        return v, k
                return None, None
            if kind == "desc":
                v, _ = self.cast.voice_for_desc(val)
                return v, "desc:" + val
        if para_speaker:
            return para_speaker
        # unattributed back-and-forth: the other recent speaker
        recent = [(n, k, v) for n, k, v, _ in self.recent if self.para_no - n <= 2 and v]
        if len(recent) >= 2 and recent[-1][1] != recent[-2][1] and self.para_no - recent[-1][0] == 1:
            return recent[-2][2], recent[-2][1]
        return None, None

    def block(self, text, kind):
        """Audio for one block (paragraph/heading/scene break), ending with its pause."""
        S = self.S
        if kind == "brk":
            self.open_quote = False
            return silence(S["brk"])
        text = clean(text)
        if not text:
            return silence(0)
        if kind in ("h2", "h3"):
            self.open_quote = False
            a = self._say(text, self.narrator, self.pace * S["head_pace"])
            return np.concatenate([a, silence(S["heading"])])

        self.para_no += 1
        segs, self.open_quote = split_quotes(text, self.open_quote)
        # mark which quotes are real dialogue and who says them
        plan, para_speaker = [], None
        for i, (q, t) in enumerate(segs):
            if q and is_dialogue(t):
                after = segs[i + 1][1] if i + 1 < len(segs) and not segs[i + 1][0] else ""
                before = segs[i - 1][1] if i > 0 and not segs[i - 1][0] else ""
                v, k = self._speaker_voice(attribute(after, before), para_speaker)
                if v:
                    para_speaker = (v, k)
                    g = self.cast.gender.get(k) if k in self.cast.gender else None
                    self.recent.append((self.para_no, k, v, g))
                plan.append(("q", t.strip(), v))
            else:
                plan.append(("n", (f"“{t.strip()}”" if q else t).strip(), None))
        # a second, unattributed quote in the same paragraph belongs to that paragraph's speaker
        if para_speaker:
            plan = [(k, t, v or (para_speaker[0] if k == "q" else None)) for k, t, v in plan]

        out, self.marks, nw, ns = [], [], 0, 0
        for kind_, t, v in plan:
            voice = v or self.narrator
            for s in sentences(t):
                pace = self.pace * self._jit(s)
                if kind_ == "q":
                    pace *= S["dlg"]
                end = s.rstrip("”\"’) ")[-1:]
                pace *= S["ask"] if end == "?" else S["excl"] if end == "!" else 1
                for ph, pause in phrases(s):
                    # (words spoken before this phrase, sample offset) lets a clicked word find its time
                    self.marks.append((nw, ns))
                    a = self._say(ph, voice, pace)
                    out.append(a); ns += len(a); nw += len(ph.split())
                    ns += int(SR * (S["dash"] if pause == "dash" else S["ellipsis"] if pause == "ellipsis" else 0))
                    out.append(silence(S["dash"] if pause == "dash" else S["ellipsis"] if pause == "ellipsis" else 0))
                out.append(silence(S["sent"] * (1.4 if end in "?!" else 1))); ns += len(out[-1])
        if out:
            out[-1] = silence(S["para"] * self._jit(text[:40]))
        return np.concatenate(out) if out else silence(0)
