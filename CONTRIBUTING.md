# Contributing

Thanks for looking. Small, focused pull requests are easiest to review.

## Before you open a pull request

```sh
cd stt && npm install && npm test            # 30 tests, no models needed
cd ../dictionary && python3 -m unittest      # pronunciation learner
cd ../android && ./gradlew testDebugUnitTest # Android logic (needs JDK 17 + Android SDK)
```

If a change affects accuracy or speed, include before-and-after numbers and how you measured them: which clips, how many, what reference text, and which Mac. Numbers measured against another recognizer's output (rather than hand-checked text) are fine; just label them.

## Ground rules

- **Fail open.** A fixer, learner, or lexicon that errors must return the original text. A missing config file means "no change".
- **No transcripts in logs.** Log timings and counts. Learner state may store short spans and counts, not sentences.
- **Local by default.** New features must work without an account or network service. Hosted options are fine as opt-in add-ons that are never called unless configured.
- **No private data.** Do not commit audio, transcripts, personal vocabulary, keys, hostnames, or IP addresses. Use placeholders like `http://<your-mac>:18770`.
- **Keep the default path small.** One Mac, `scripts/setup.sh`, `scripts/start.sh`. Extras go under "Optional add-ons".

## Reporting bugs

Include your Mac model and memory, macOS version, `nemo-speech --version`, the relevant lines from `logs/`, and a short WAV that reproduces the problem if you can share one.

By contributing, you agree that your contribution is licensed under the MIT License in `LICENSE`.
