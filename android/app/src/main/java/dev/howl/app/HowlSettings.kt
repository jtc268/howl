package dev.howl.app

import android.content.Context

/**
 * Everything the app needs to reach your own machines. Nothing is preset: the app talks only to the
 * addresses you enter here. Stored in private app preferences on the phone.
 */
class HowlSettings(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences("howl", Context.MODE_PRIVATE)

    /** Two-pass STT proxy, e.g. http://192.168.1.20:18770 (stt/server.mjs). */
    var speechUrl: String
        get() = prefs.getString("speech_url", "").orEmpty().trim().trimEnd('/')
        set(v) = prefs.edit().putString("speech_url", v.trim()).apply()

    /** Reply voice, e.g. http://192.168.1.20:18780 (tts/server.py). Blank = Android's built-in voice. */
    var voiceUrl: String
        get() = prefs.getString("voice_url", "").orEmpty().trim().trimEnd('/')
        set(v) = prefs.edit().putString("voice_url", v.trim()).apply()

    /** VOICE_STACK_KEY from the Mac. Sent as a bearer token to the speech and voice servers. */
    var apiKey: String
        get() = prefs.getString("api_key", "").orEmpty().trim()
        set(v) = prefs.edit().putString("api_key", v.trim()).apply()

    /** Any OpenAI-compatible chat completions URL for Jarvis, e.g. http://192.168.1.20:11434/v1/chat/completions. */
    var assistantUrl: String
        get() = prefs.getString("assistant_url", "").orEmpty().trim()
        set(v) = prefs.edit().putString("assistant_url", v.trim()).apply()

    var assistantModel: String
        get() = prefs.getString("assistant_model", "qwen3:8b").orEmpty().trim()
        set(v) = prefs.edit().putString("assistant_model", v.trim()).apply()

    var assistantKey: String
        get() = prefs.getString("assistant_key", "").orEmpty().trim()
        set(v) = prefs.edit().putString("assistant_key", v.trim()).apply()

    /** Comma-separated names sent to the recognizer as session hints. */
    var vocabulary: String
        get() = prefs.getString("vocabulary", "").orEmpty()
        set(v) = prefs.edit().putString("vocabulary", v).apply()

    fun vocabularyList(): List<String> =
        vocabulary.split(',', '\n').map { it.trim() }.filter { it.isNotEmpty() }.distinct().take(100)

    fun streamUrl(): String? = streamUrlFor(speechUrl)

    companion object {
        /** http://host:18770 -> ws://host:18770/v1/audio/transcriptions/realtime (https -> wss). */
        fun streamUrlFor(base: String): String? {
            val b = base.trim().trimEnd('/')
            if (b.isEmpty()) return null
            val ws = when {
                b.startsWith("https://") -> "wss://" + b.removePrefix("https://")
                b.startsWith("http://") -> "ws://" + b.removePrefix("http://")
                b.startsWith("ws://") || b.startsWith("wss://") -> b
                else -> "ws://$b"
            }
            return if (ws.contains("/v1/")) ws else "$ws/v1/audio/transcriptions/realtime"
        }
    }
}
