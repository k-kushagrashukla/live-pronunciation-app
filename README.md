# Pronunciation Coach

A small web app: upload a 30-45 second recording of yourself reading a fixed
passage, get an overall pronunciation score plus word-by-word highlighting of
mistakes.

## How it works (short version)

1. Frontend shows a fixed passage and lets you upload an audio file.
2. Backend checks the duration is 30-45 seconds using ffmpeg.
3. Backend converts the audio to 16kHz mono WAV.
4. Backend sends it to a free **Whisper speech-to-text model on Hugging Face**
   to get a transcript of what was actually said.
5. Backend aligns the transcript against the reference passage word-by-word
   (using a sequence-alignment algorithm) to find matches, substitutions
   (likely mispronunciations), and omissions (skipped words).
6. Everything is sent back to the frontend for highlighting. Temp audio files
   are deleted right after processing — nothing is stored.

See `ARCHITECTURE.md` for the full write-up including DPDP compliance.

## Local setup

### 1. Install dependencies

```bash
npm install
```

### 2. Get a free Hugging Face API token (no card required)

- Go to https://huggingface.co/join and sign up with just an email
- Go to https://huggingface.co/settings/tokens
- Click "New token" -> name it anything -> type "Read" -> Create
- Copy the token (starts with `hf_...`)

### 3. Configure environment variables

```bash
cp .env.example .env
```

Edit `.env`:

```
HF_API_KEY=hf_xxxxxxxxxxxxxxxx
HF_MODEL=openai/whisper-large-v3-turbo
PORT=3000
```

### 4. Run it

```bash
npm start
```

Open http://localhost:3000

### 5. Test

Record yourself reading the on-screen passage for 30-45 seconds (phone voice
recorder, or your computer's mic), export/save the file, then upload it in
the browser.

Note: the first request to a Hugging Face free-tier model can be slow
(~20-30s) if the model is "cold" (not recently used). The server automatically
waits and retries once — this is expected behavior on the free tier, not a bug.

## Deploying (Render)

1. Push this project to a GitHub repo.
2. Go to https://render.com -> New -> Web Service -> connect your repo.
3. Settings:
   - Build command: `npm install`
   - Start command: `npm start`
   - Instance type: Free
4. Add environment variable in the Render dashboard (Environment tab):
   - `HF_API_KEY`
5. Deploy. Render gives you a public URL like `https://your-app.onrender.com`.

Note: Render's free tier also spins down after inactivity, so the first
request after idle time can take ~30-50 seconds to wake up. Combined with a
possibly-cold Hugging Face model, the very first request of the day may be
slow — a documented trade-off of an all-free-tier stack.

## Project structure

```
livo-pronunciation-app/
├── server.js           # Express server + Hugging Face Whisper integration
├── public/
│   └── index.html       # Single-page frontend (no build step needed)
├── package.json
├── .env.example
├── ARCHITECTURE.md      # System design + DPDP compliance doc
└── README.md
```
