# Meeting Copilot

Personal desktop & mobile companion copilot for meetings, live coding, and study sessions. Captures dual-channel audio (`[User]` microphone + `[Speaker]` system/call audio) and on-demand screen snapshots, streaming ultra-concise **ES6+ JavaScript** solutions (with inline comments and Time/Space complexity) and bilingual **English + Tanglish** concept summaries.

Outputs to either a **click-through floating Desktop HUD** (top-center pill + expandable dark card) or a **Mobile Companion web app** over local Wi-Fi.

Built with Electron · React · TypeScript · Tailwind CSS v4 · Vite · Deepgram Nova-3 · OpenAI-compatible LLMs (Gemini, OpenAI, OpenRouter, Groq).

---

## Quick Setup (macOS & Windows 10/11)

Requires **Node.js 20+** (Node 22 recommended).

### 1. Clone & install

```bash
git clone <your-repo-url> meeting-copilot
cd meeting-copilot
npm install
```

### 2. Configure `.env`

Copy `.env.example` to `.env` (`.env` is gitignored so API keys are never committed):

**macOS / Linux:**
```bash
cp .env.example .env
```

**Windows PowerShell:**
```powershell
Copy-Item .env.example .env
```

**Windows Command Prompt (CMD):**
```cmd
copy .env.example .env
```

Fill in your **Deepgram** and **Gemini** (or other OpenAI-compatible) keys in `.env`:

```env
# Speech-to-text (Deepgram Nova-3, dual-channel streaming + speaker diarization)
DEEPGRAM_API_KEY=your_deepgram_api_key
DEEPGRAM_LANGUAGE=en-IN
# Optional comma-separated terms/names to boost accuracy
DEEPGRAM_KEYTERMS=Kubernetes,PostgreSQL,TypeScript,Next.js
# Seconds of buffered transcript sent by Cmd/Ctrl+Shift+A (default: 60)
AUDIO_WINDOW_SECONDS=60

# LLM — Example using Google Gemini OpenAI-compatible endpoint
LLM_API_KEY=your_gemini_api_key
LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai
LLM_MODEL=gemini-2.5-flash
LLM_VISION_MODEL=gemini-2.5-flash
```

*(You can also use OpenAI `https://api.openai.com/v1`, OpenRouter, or Groq.)*

### 3. Run in dev mode

`npm run dev` uses `cross-env` so it works identically in **Windows PowerShell/CMD** and **macOS/Linux** terminals:

```bash
npm run dev
```

Other scripts:
- `npm run typecheck` — run TypeScript checks across main, preload, and renderer
- `npm run build` — typecheck and build production bundles (`dist/` and `dist-electron/`)
- `npm run preview` — launch the production Electron build (`electron .`)

---

## OS Permissions & Audio Setup

### macOS
On first launch, grant these permissions to **Electron** (or the packaged app) in **System Settings → Privacy & Security**, then restart `npm run dev`:
- **Microphone** — required for the `[User]` channel.
- **Screen & System Audio Recording** — required for screen snapshots (`⌘⇧S` / `⌘⇧2`) and system loopback audio (`[Speaker]`).
- **Optional virtual audio device:** If `[Speaker]` call audio stays silent on older macOS versions, install [BlackHole](https://github.com/ExistentialAudio/BlackHole), route call audio through a Multi-Output Device, and set `SYSTEM_AUDIO_DEVICE=BlackHole 2ch` in `.env`.
- **Local Network:** Allow incoming connections when prompted so Mobile Companion Mode can reach port `3456`.

### Windows 10 / 11
- **System / Call Audio (`[Speaker]`):** Captured automatically via **WASAPI loopback** (`audio: 'loopback'` via `setDisplayMediaRequestHandler`) with no virtual audio cable required. (If you prefer a virtual cable such as VB-Audio Cable or Stereo Mix, set `SYSTEM_AUDIO_DEVICE` in `.env`.)
- **Microphone (`[User]`):** Ensure **Settings → Privacy & security → Microphone** allows desktop apps to access your microphone.
- **Windows Firewall (Mobile Companion Mode):** The first time you switch to Mobile Companion Mode (`Ctrl+Shift+M`), Windows Defender Firewall may prompt you to allow Electron/Node on **Private networks** (your home/office Wi-Fi). Allow it—otherwise your phone on the same Wi-Fi will time out reaching `http://<LAN-IP>:3456`. If you missed the prompt, allow port `3456` TCP inbound on Private networks in Windows Defender Firewall.

---

## Keyboard Shortcuts

The floating HUD stays **click-through by default** so it never blocks underlying windows.

| Action | macOS | Windows |
| --- | --- | --- |
| Start / Stop listening (`[User]` mic + `[Speaker]` call/video) | `⌘⇧V` | `Ctrl+Shift+V` |
| Quick Ask / Focus input (auto-unlocks & focuses) | `⌘⇧I` | `Ctrl+Shift+I` |
| Submit typed question & restore click-through | `Enter` | `Enter` |
| One-key **Refine / Shorter JS** on last answer | `⌘⇧R` or `Alt+Enter` | `Ctrl+Shift+R` or `Alt+Enter` |
| Cancel input & restore click-through | `Esc` | `Esc` |
| Screen snapshot → JS / English + Tanglish answer | `⌘⇧S` or `⌘⇧2` | `Ctrl+Shift+S` or `Ctrl+Shift+2` |
| Analyze last 60s (`AUDIO_WINDOW_SECONDS`) of `[Speaker N]` + `[User]` audio | `⌘⇧A` | `Ctrl+Shift+A` |
| Toggle Desktop HUD ↔ Mobile Companion LAN Mode | `⌘⇧M` | `Ctrl+Shift+M` |
| Master Active / Standby toggle (pause & hide) | `⌘⇧X` | `Ctrl+Shift+X` |
| Toggle click-through lock manually | `⌘⇧L` | `Ctrl+Shift+L` |
| Clear all history & hide HUD | `⌘⇧H` | `Ctrl+Shift+H` |
| Clear all history (synced with Mobile) | `⌘⇧⌫` | `Ctrl+Shift+Backspace` |
| Hard Quit (stops server, STT, & exits) | `⌘⌥Q` | `Ctrl+Alt+Q` |

Custom shortcuts are stored in your Electron `userData` folder (`shortcuts.json`, accessible from tray menu → **Edit shortcuts…**).

---

## Mobile Companion Mode

1. Press `⌘⇧M` (macOS) or `Ctrl+Shift+M` (Windows).
2. A local Express + WebSocket server starts on your LAN IP (default port `3456`) and displays an 8-second pairing QR modal.
3. Scan the QR code with your phone on the **same Wi-Fi or hotspot**. Once paired, the desktop HUD hides automatically and responses sync live to your phone (surviving browser refreshes via `localStorage` + session cookie).
4. Press `⌘⇧M` / `Ctrl+Shift+M` again to return to Desktop HUD Mode while keeping your session history.
