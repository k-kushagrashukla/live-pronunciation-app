require("dotenv").config();
const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const ffmpeg = require("fluent-ffmpeg");
const ffmpegPath = require("ffmpeg-static");
const ffprobePath = require("ffprobe-static").path;

ffmpeg.setFfmpegPath(ffmpegPath);
ffmpeg.setFfprobePath(ffprobePath);

const app = express();
const PORT = process.env.PORT || 3000;

// --- CONFIG ---------------------------------------------------------------

// Fixed passage the user must read. A known reference text is what lets us
// score pronunciation by comparing it to what Whisper heard.
const REFERENCE_TEXT =
  "The quick brown fox jumps over the lazy dog. She sells seashells by the seashore. " +
  "Please call Stella and ask her to bring these things with her from the store.";

const MIN_DURATION_SEC = 28;
const MAX_DURATION_SEC = 47;

const HF_API_KEY = process.env.HF_API_KEY;
const HF_MODEL = process.env.HF_MODEL || "openai/whisper-large-v3-turbo";

if (!HF_API_KEY) {
  console.warn("WARNING: HF_API_KEY is not set. /api/assess will fail until it is configured.");
}

// --- FILE UPLOAD (memory only) ---------------------------------------------

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
});

app.use(express.static(path.join(__dirname, "public")));
app.use(express.json());

// --- HELPERS ---------------------------------------------------------------

function tempPath(ext) {
  return path.join(os.tmpdir(), `${crypto.randomUUID()}.${ext}`);
}

function getDuration(filePath) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(filePath, (err, metadata) => {
      if (err) return reject(err);
      resolve(metadata.format.duration);
    });
  });
}

// Convert any input audio to 16kHz mono WAV, which Whisper expects for best accuracy.
function convertToWav(inputPath, outputPath) {
  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .audioChannels(1)
      .audioFrequency(16000)
      .audioCodec("pcm_s16le")
      .format("wav")
      .on("end", resolve)
      .on("error", reject)
      .save(outputPath);
  });
}

// Calls Hugging Face's Inference Providers API (the current, officially
// supported method — the old raw api-inference.huggingface.co URL is
// deprecated and no longer returns JSON reliably).
async function transcribeWithWhisper(wavPath) {
  const audioBuffer = fs.readFileSync(wavPath);
  const audioBlob = new Blob([audioBuffer], { type: "audio/wav" });

  const res = await fetch(`https://router.huggingface.co/hf-inference/models/${HF_MODEL}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${HF_API_KEY}` },
    body: audioBlob,
  });

  const contentType = res.headers.get("content-type") || "";
  const raw = await res.text();

  if (!res.ok) {
    throw new Error(`Hugging Face error (status ${res.status}): ${raw.slice(0, 500)}`);
  }

  if (!contentType.includes("application/json")) {
    throw new Error(`Unexpected response type from Hugging Face: ${raw.slice(0, 500)}`);
  }

  const output = JSON.parse(raw);
  if (!output || typeof output.text !== "string") {
    throw new Error(`Unexpected response shape from Hugging Face: ${raw.slice(0, 500)}`);
  }

  return output.text;
}

// --- WORD ALIGNMENT (Needleman-Wunsch) --------------------------------------
// Aligns the reference passage against what Whisper actually heard, so we
// can mark each reference word as matched, substituted (likely mispronounced
// or misheard), or omitted (skipped entirely).

function normalizeWord(w) {
  return w.toLowerCase().replace(/[^a-z0-9']/g, "");
}

function levenshtein(a, b) {
  const m = a.length,
    n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (a[i - 1] === b[j - 1]) dp[i][j] = dp[i - 1][j - 1];
      else dp[i][j] = 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
}

function alignWords(refWords, hypWords) {
  const refNorm = refWords.map(normalizeWord);
  const hypNorm = hypWords.map(normalizeWord);
  const m = refNorm.length,
    n = hypNorm.length;

  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = refNorm[i - 1] === hypNorm[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j - 1] + cost,
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1
      );
    }
  }

  const result = [];
  let i = m,
    j = n;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && refNorm[i - 1] === hypNorm[j - 1] && dp[i][j] === dp[i - 1][j - 1]) {
      result.unshift({ word: refWords[i - 1], heard: hypWords[j - 1], type: "match" });
      i--; j--;
    } else if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + 1) {
      result.unshift({ word: refWords[i - 1], heard: hypWords[j - 1], type: "substitution" });
      i--; j--;
    } else if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) {
      result.unshift({ word: refWords[i - 1], heard: null, type: "omission" });
      i--;
    } else {
      j--; // insertion: extra word Whisper heard, not part of the reference
    }
  }
  return result;
}

function scoreAlignment(alignment) {
  return alignment.map((entry) => {
    if (entry.type === "match") {
      return { ...entry, score: 100, errorType: "None" };
    }
    if (entry.type === "omission") {
      return { ...entry, score: 0, errorType: "Omission" };
    }
    const dist = levenshtein(normalizeWord(entry.word), normalizeWord(entry.heard || ""));
    const longer = Math.max(entry.word.length, (entry.heard || "").length, 1);
    const similarity = Math.max(0, 1 - dist / longer);
    return { ...entry, score: Math.round(similarity * 70), errorType: "Mispronunciation" };
  });
}

// --- ROUTES ------------------------------------------------------------

app.get("/api/reference-text", (req, res) => {
  res.json({ referenceText: REFERENCE_TEXT });
});

app.post("/api/assess", upload.single("audio"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No audio file uploaded." });
  }
  if (!req.body.consent || req.body.consent !== "true") {
    return res.status(400).json({ error: "Consent to process audio is required." });
  }
  if (!HF_API_KEY) {
    return res.status(500).json({ error: "Server is not configured with a Hugging Face API key." });
  }

  const rawExt = (path.extname(req.file.originalname) || ".webm").replace(".", "") || "webm";
  const rawPath = tempPath(rawExt);
  const wavPath = tempPath("wav");

  try {
    fs.writeFileSync(rawPath, req.file.buffer);

    const duration = await getDuration(rawPath);
    if (duration < MIN_DURATION_SEC || duration > MAX_DURATION_SEC) {
      return res.status(400).json({
        error: `Recording must be 30-45 seconds. Yours was ${duration.toFixed(1)}s.`,
      });
    }

    await convertToWav(rawPath, wavPath);
    const heardText = await transcribeWithWhisper(wavPath);

    const refWords = REFERENCE_TEXT.split(/\s+/).filter(Boolean);
    const hypWords = heardText.split(/\s+/).filter(Boolean);

    const alignment = alignWords(refWords, hypWords);
    const scored = scoreAlignment(alignment);

    const overallScore = Math.round(
      scored.reduce((sum, w) => sum + w.score, 0) / Math.max(scored.length, 1)
    );

    res.json({
      durationSeconds: Math.round(duration),
      referenceText: REFERENCE_TEXT,
      heardText,
      overall: { pronunciationScore: overallScore },
      words: scored.map((w) => ({
        word: w.word,
        accuracyScore: w.score,
        errorType: w.errorType,
        heard: w.heard,
      })),
    });
  } catch (err) {
    console.error("Assessment error:", err);
    res.status(500).json({ error: err.message || "Failed to process audio." });
  } finally {
    // DPDP-aligned data minimization: delete every temp artifact immediately,
    // success or failure. Nothing persists on disk or in a database.
    [rawPath, wavPath].forEach((p) => fs.unlink(p, () => {}));
  }
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
