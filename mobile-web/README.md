# Natively Mobile (iPhone web companion)

An installable web app (PWA) that brings Natively's core functions to an iPhone.
It lives apart from the Electron code and shares nothing with it at build time.

Personal, non-commercial use only, under the repository [LICENSE](../LICENSE).

## What it does

| Desktop function | On iPhone |
|---|---|
| Live transcription | Phone microphone to Deepgram (live), Groq Whisper or OpenAI (short chunks), or the browser's own recognition |
| "What should I say?" from the rolling transcript | Same, on tap or automatically when the other side asks a question (last 3 minutes of transcript) |
| Shorter / Recap / Questions to ask / Clarify | Same |
| Manual ask / chat | Ask tab, with the live transcript included |
| Screenshot understanding | Photo from camera or library on the Ask tab |
| Meeting notes | "End + notes" writes notes and saves them with the transcript |
| Providers and your own keys | Claude, OpenAI, Gemini, Groq, OpenRouter, DeepSeek, or any OpenAI-compatible URL |

A demo mode (scripted transcript, canned answers) works with no key.

## What iOS does not allow

- Capturing audio from other apps or calls. The phone listens through its microphone, so place it near the speaker.
- Drawing over other apps. The app must stay open and on screen; listening stops when it is backgrounded or the phone locks.
- Screenshots of other apps. Use a photo instead.

Nothing here hides the app from other people. Tell people when you transcribe a conversation.

## Keys and privacy

Keys are typed into Settings and stored in the browser's localStorage on the phone. They are not in the bundle or the repository. Audio and text go straight from the phone to the provider you chose; there is no server. This works because these providers accept direct browser calls with the user's own key.

## Run

```bash
npm install
npm run dev      # http://127.0.0.1:5190
npm run build    # output in dist/
npm run preview  # http://127.0.0.1:5191, serves dist/ with the service worker
```

`npm run icons` regenerates the icons from `../assets/icon-512.png` (needs the root `npm install`).

## Put it on an iPhone

Host `dist/` on any static HTTPS host. Open the URL in Safari, tap Share, then "Add to Home Screen". iOS only grants the microphone on HTTPS.

## Mac remote (optional)

Keyboard shortcuts on a Mac can drive the phone app:

| Shortcut | Does |
| --- | --- |
| Option+[ | Start / stop listening |
| Option+] | Switch between "They're talking" and "I'm talking" |
| Option+P | Drag out part of the Mac screen and send it to the phone to be answered |
| Option+\ | Send the whole main screen |
| Option+Up / Option+Down | Scroll the answer on the phone |

Three pieces make this work:

- `mac-remote/` is a small menu-bar app that owns the shortcuts. Build it with `node scripts/build-mac-remote.mjs` (needs Xcode) and open `mac-remote/build/Natively Remote.app`. It is macOS only; there is no Windows helper.
- `remote/` is a Cloudflare Worker that forwards each command or screenshot to the phones using the same pairing code. It stores nothing. Deploy it with `wrangler deploy` from that folder, then set `VITE_REMOTE_URL` (phone app) and `NATIVELY_REMOTE_URL` (helper) if your address differs from the default in the source.
- In the phone app, Settings > Mac remote takes the pairing code shown in the helper's menu.

The phone must be unlocked with the app on screen; iOS closes the link otherwise. The first screenshot makes macOS ask for Screen Recording permission for Natively Remote. Anyone who has the pairing code can send commands and images to your phone, so treat it like a password; delete `~/Library/Application Support/NativelyRemote/pairing-code.txt` to get a new one.
