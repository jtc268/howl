# Howl for Android

Android only. Needs Android 10 or newer and the Howl stack running on your Mac (see the main README).

## Build and install

```sh
export ANDROID_HOME=$HOME/Library/Android/sdk   # or wherever your SDK is
./gradlew testDebugUnitTest assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

JDK 17 is required. The Gradle wrapper downloads Gradle 8.4 on first run.

## On the Mac

The phone needs to reach the speech proxy and voice server, so start them on your network with a key:

```sh
export VOICE_STACK_KEY=$(openssl rand -hex 24)
LISTEN_HOST=0.0.0.0 scripts/start.sh
```

For Jarvis, any OpenAI-compatible chat endpoint works. With Ollama on the same Mac: `ollama pull qwen3:8b`, then make Ollama listen on your network (`launchctl setenv OLLAMA_HOST 0.0.0.0` and restart Ollama). Ollama has no password, so do this only on a trusted network.

## On the phone

1. Open Howl and fill in:
   - Speech server: `http://<your-mac>:18770`
   - Reply voice: `http://<your-mac>:18780`
   - API key: the `VOICE_STACK_KEY` value
   - Jarvis endpoint and model, if you want Jarvis
2. Tap **Allow microphone and notifications**.
3. Tap **Turn on Howl typing** and enable Howl in Accessibility. This lets Howl type into the focused field and detect the DJI receiver button. It does not read or store screen content.
4. Tap **Make Howl the digital assistant** and pick Howl. On Samsung phones, also set Settings > Advanced features > Side button > Press and hold to "Wake digital assistant".

## Using it

- **Side key:** long-press to start, press again to stop. The text appears at the cursor.
- **DJI Mic Mini:** plug the USB-C receiver into the phone. The mic's button starts and stops dictation, and the receiver acts as the microphone.
- **No text field:** the text goes to the clipboard.
- **Jarvis hour:** with either button, say "start Jarvis for two hours" (or "turn on Jarvis mode for 30 minutes"). Until the timer ends, that button talks to Jarvis and the answer is spoken; the other button keeps dictating. "Jarvis off" ends it on that device; "turn off Jarvis mode on all devices" ends both. The app screen has the same switches.
- **Fallback:** if the live connection drops, Howl resends the whole recording as a file when you stop.

## Files

| File | What it does |
|---|---|
| `DictationService.kt` | Records 16 kHz audio, streams it, decides between typing and Jarvis |
| `StreamClient.kt` | WebSocket client for the two-pass proxy |
| `HowlVoiceInteractionService.kt`, `AssistActivity.kt` | Side key as the digital assistant |
| `HowlAccessibilityService.kt` | Types at the cursor; DJI receiver button |
| `MicRouter.kt` | Picks the receiver or the phone mic to match the button |
| `JarvisWalkieTimer.kt` | Jarvis hour, one timer per device |
| `JarvisClient.kt`, `ReplyPlayer.kt` | Chat request and spoken answer |
| `MainActivity.kt` | Setup screen |

Not included: my private build also reads the DJI mic's direct Bluetooth stream. That needs DJI's proprietary LC3 decoder library, which I cannot redistribute.
