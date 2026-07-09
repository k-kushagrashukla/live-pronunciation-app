# Architecture — Pronunciation Coach

## 1. Components and how they connect

```
┌─────────────┐      HTTPS (multipart/form-data)      ┌──────────────────────┐
│   Browser    │ ─────────────────────────────────────▶ │   Node/Express App    │
│ (index.html, │                                        │   (single service)     │
│  vanilla JS) │ ◀───────────────────────────────────── │                        │
└─────────────┘         JSON: score + word list         │  1. multer (upload,    │
                                                          │     in-memory)         │
                                                          │  2. ffmpeg (duration   │
                                                          │     check + convert    │
                                                          │     to 16kHz WAV)      │
                                                          │  3. call Whisper on    │
                                                          │     Hugging Face       │
                                                          │  4. word-alignment     │
                                                          │     scoring (local,    │
                                                          │     in the Node app)   │
                                                          │  5. delete temp files  │
                                                          └───────────┬────────────┘
                                                                      │ HTTPS
                                                                      ▼
                                                          ┌────────────────────────┐
                                                          │  Hugging Face           │
                                                          │  Inference API           │
                                                          │  (openai/whisper-large-v3-turbo)  │
                                                          └────────────────────────┘
```

One Node service serves the static frontend and exposes two routes:
`GET /api/reference-text` and `POST /api/assess`. No database, no queue, no
separate frontend deployment — kept intentionally simple for this scope.

## 2. Models/APIs used, and why over alternatives

**Hugging Face Inference API running `openai/whisper-large-v3-turbo`** is the only
external AI call. It was chosen over a paid, purpose-built pronunciation
API (e.g. Azure Pronunciation Assessment, which returns phoneme-level scores
natively) for one deliberate reason: **it requires no payment method or
subscription to use**, only a free account and an API token. Azure/AWS/GCP
all require card verification even on free tiers, which was ruled out for
this build to keep the whole stack reachable by anyone with just an email
address — a genuine constraint worth stating rather than hiding.

The trade-off: Whisper gives us a plain transcript, not native
phoneme-level accuracy scores. So pronunciation scoring here is done
**ourselves**, by comparing the transcript to the known reference text (see
below), rather than relying on a vendor's built-in scoring model. This is
less precise than a dedicated phoneme-comparison model, but it is fully
transparent, free, and good enough to flag real mistakes (wrong words,
skipped words) for a learner.

**Why a fixed reference passage instead of free speech**: scoring
pronunciation requires knowing what the speaker intended to say. Reading a
known passage lets us directly diff intended vs. heard words — the same
principle real language-learning apps use — rather than only measuring ASR
confidence, which reflects the model's uncertainty, not necessarily the
speaker's pronunciation.

## 3. How scoring and highlighting work

1. Reference passage (3 sentences, ~30-45s reading time) is fixed and shown to the user.
2. Audio is converted to 16kHz mono WAV.
3. Whisper transcribes the audio into plain text ("what was heard").
4. A **Needleman-Wunsch sequence alignment** (the same class of algorithm
   used for DNA/text diffing) aligns the reference words against the heard
   words, word by word, classifying each reference word as:
   - **Match** — heard word equals the reference word → score 100
   - **Substitution** — a different word was heard in that position → scored
     by string similarity between the intended and heard word (closer
     spelling/sound → higher score), tagged "Mispronunciation"
   - **Omission** — no corresponding word was heard at all → score 0
   - (Extra words Whisper heard that aren't in the reference are counted as
     insertions but not shown per-word, since they don't map to a specific
     intended word)
5. Overall score = average of all per-word scores.
6. Frontend colors each reference word: green (≥80), yellow (60-79), red
   (<60, or any omission). Hovering shows the score and, for substitutions,
   what word was actually heard instead — the concrete "what went wrong."

This is a rules-based, fully explainable scoring method — every score can be
traced back to a specific word comparison, which matters for a learner who
wants to understand *why* they got a given score, not just the number.

## 4. DPDP Act, 2023 compliance

**What personal data is involved**: the uploaded voice recording is
personal data (voice can identify a person). The app minimizes what it
touches:

- **Consent**: the user must explicitly check a consent box before the
  upload button is enabled, stating the audio is used only for scoring and
  deleted right after. No processing happens without this affirmative step
  (Section 6 notice-and-consent).
- **Purpose limitation**: audio is used only to generate a transcript for
  scoring. It is never logged, reused, or used to train any model on our
  side. (See below for the third-party processor caveat.)
- **Storage & retention**: the file is held in memory (multer
  memoryStorage) for the request, briefly written to a temp file only
  because ffmpeg needs a file path, and deleted in a `finally` block
  immediately after the response — success or failure. Effective retention:
  seconds, scoped to a single request.
- **Data residency — an honest limitation**: the Hugging Face Inference API
  used here does **not** guarantee processing within an India-based data
  center on the free tier. This is a real compliance gap for a production
  system under the DPDP Act, which favors (and in some categories,
  mandates) data localization. It's flagged here explicitly rather than
  glossed over: a production version would need either (a) Hugging Face's
  paid Inference Endpoints with a selectable region, (b) a self-hosted
  Whisper model on India-based infrastructure, or (c) a vendor with a
  contractual India-residency guarantee. For this scoped assignment, the
  free/no-card constraint was prioritized over data residency, and that
  trade-off is documented rather than hidden.
- **Deletion**: since nothing is persisted, there is no "delete my data"
  request to build — there's nothing left after a request completes.
- **Data Principal rights**: because no data is retained, most
  retention/access/correction obligations are satisfied by design. A real
  product with accounts/history would need proper export/delete endpoints
  and a published retention policy.
- **Third-party processor**: Hugging Face acts as a data processor for the
  transcription step. A real deployment would name this in a privacy
  policy and, ideally, use a paid tier with a data processing agreement and
  a specified region, rather than the best-effort free Inference API.

## 5. Trade-offs made

- **Free Hugging Face API vs. a paid, purpose-built pronunciation API**:
  chosen so the whole project needs zero payment information from anyone
  running it, at the cost of (a) less precise, DIY scoring instead of
  native phoneme-level scores, and (b) an open data-residency question (see
  above).
- **Fixed passage vs. free speech**: chosen for scoring reliability; the
  cost is realism (a learner in the wild usually isn't reading a script).
- **Single Node service** instead of separate frontend/backend deployments:
  faster to ship, at the cost of scaling frontend and API together.
- **No database**: no history or accounts — deliberately out of scope here.
- **Free-tier cold starts** (both Render and Hugging Face) mean the very
  first request after inactivity can take 30-50+ seconds. Acceptable for an
  assignment; would need paid/always-on tiers for production.
- **Model selection required live trial-and-error**: Hugging Face's free
  `hf-inference` provider only serves a specific, changing subset of models
  at any time. Several reasonable Whisper variants either weren't mapped to
  the provider at all or timed out under load; `openai/whisper-large-v3-turbo`
  was confirmed working by checking Hugging Face's own current
  provider-mapping documentation rather than assuming. A production build
  would pin this to a paid, dedicated endpoint to avoid depending on which
  models the free tier happens to be serving on a given day.

## 6. What I'd build next with another week

- Migrate the STT call to a properly region-pinned, paid provider (or
  self-hosted Whisper on Indian infrastructure) to close the data-residency
  gap identified above.
- User accounts + history to track improvement over time, with a real
  retention policy and a deletion endpoint per DPDP.
- Client-side in-browser recording (not just file upload) for smoother UX.
- Phoneme-level feedback instead of whole-word substitution scoring, for
  more precise "which sound went wrong" guidance.
- A free-speech mode (no fixed passage) using an LLM as a judge over the
  Whisper transcript, once the scripted-mode scoring is validated with real
  users.
- Automated tests around the duration check and the alignment/scoring logic,
  plus a fallback transcription path if Hugging Face's free tier is
  rate-limited or unavailable.
